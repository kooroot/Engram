import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { EventLog } from '../db/event-log.js';
import { authorizeCaller } from '../policy/index.js';
import {
  extractAttribution,
  formatToolError,
  resolveWriteCore,
  type ToolRuntimeContext,
} from './context.js';

const logEventInputSchema = {
  type: z.enum(['observation', 'action', 'mutation', 'query', 'system']).describe('Event type'),
  source: z.enum(['user', 'agent', 'system']).default('agent').describe('Event source'),
  session_id: z.string().optional().describe('Session identifier to group related events'),
  content: z.record(z.unknown())
    .refine(val => JSON.stringify(val).length <= 100_000,
      { message: 'Content payload must be under 100KB' })
    .describe('Event payload as JSON object (max 100KB)'),
  namespace: z.string().max(64).optional().describe('Optional target scope/namespace'),
  task_id: z.string().max(128).optional().describe('Optional task ID attribution'),
  role: z.string().max(64).optional().describe('Optional role attribution'),
  idempotency_key: z.string().max(128).optional().describe('Optional deduplication key for safe retries'),
};

export function registerLogEventV2(server: McpServer, ctx: ToolRuntimeContext): void {
  server.registerTool('log_event', {
    description: 'Append an event to the immutable event log. Use for recording observations, actions, or system events.',
    inputSchema: logEventInputSchema,
  }, async (input) => {
    try {
      const { scopedCore, namespace, caller } = resolveWriteCore(ctx, input.namespace);
      await authorizeCaller(ctx.policy, caller, 'log_event', {
        ...input,
        namespace,
      });

      const attr = extractAttribution(caller, { task_id: input.task_id, role: input.role });
      const { value: response, replayed } = await ctx.core.idempotencyStore.run(
        input.idempotency_key,
        namespace,
        'log_event',
        () => {
          const event = scopedCore.eventLog.append({
            type: input.type,
            source: input.source,
            session_id: input.session_id,
            content: input.content,
            agent_id: attr.source_agent,
            role: attr.role,
            task_id: attr.task_id,
          });
          return { event_id: event.id, timestamp: event.timestamp, namespace };
        },
        { type: input.type, source: input.source, session_id: input.session_id, content: input.content },
      );

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify(replayed ? { ...response, idempotent_replay: true } : response),
        }],
      };
    } catch (err) {
      return formatToolError(err);
    }
  });
}

export function registerLogEvent(server: McpServer, eventLog: EventLog): void {
  server.registerTool('log_event', {
    description: 'Append an event to the immutable event log. Use for recording observations, actions, or system events.',
    inputSchema: logEventInputSchema,
  }, async ({ type, source, session_id, content, task_id, role }) => {
    const event = eventLog.append({
      type,
      source,
      session_id,
      content,
      task_id: task_id ?? null,
      role: role ?? null,
    });
    return {
      content: [{
        type: 'text' as const,
        text: JSON.stringify({ event_id: event.id, timestamp: event.timestamp }),
      }],
    };
  });
}
