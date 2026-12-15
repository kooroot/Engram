import { logEvent } from '../service/commands.js';
import { EVENT_TYPES } from '../types/event.js';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { authorizeCaller } from '../policy/index.js';
import {
  formatToolError,
  resolveWriteCore,
  type ToolRuntimeContext,
} from './context.js';

const logEventInputSchema = {
  type: z.enum(EVENT_TYPES).describe('Event type'),
  source: z.enum(['user', 'agent', 'system']).default('agent').describe('Event source'),
  session_id: z.string().min(1).max(256).optional().describe('Session identifier to group related events'),
  content: z.record(z.unknown())
    .refine(val => JSON.stringify(val).length <= 100_000,
      { message: 'Content payload must be under 100KB' })
    .describe('Event payload as JSON object (max 100KB)'),
  namespace: z.string().max(64).optional().describe('Optional target scope/namespace'),
  task_id: z.string().max(128).optional().describe('Optional task ID attribution'),
  role: z.string().max(64).optional().describe('Optional role attribution'),
  idempotency_key: z.string().min(1).max(128).optional().describe('Optional deduplication key for safe retries'),
};

export function registerLogEvent(server: McpServer, ctx: ToolRuntimeContext): void {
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

      const { value: event, replayed } = await logEvent(scopedCore, caller, input);
      const response = { event_id: event.id, timestamp: event.timestamp, namespace };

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
