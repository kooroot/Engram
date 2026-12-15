import { handoff } from '../service/commands.js';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { authorizeCaller } from '../policy/index.js';
import {
  formatToolError,
  resolveReadScopes,
  resolveWriteCore,
  type ToolRuntimeContext,
} from './context.js';

export function registerHandoffPack(server: McpServer, ctx: ToolRuntimeContext): void {
  server.registerTool('engram_handoff_pack', {
    description:
      'Write or read structured cross-agent task handoff packets (status, summary, artifacts, open_issues). ' +
      'Enables seamless work transfer across heterogeneous agents (lead -> coder -> reviewer).',
    inputSchema: {
      mode: z.enum(['write', 'read']).describe('"write" to record a handoff packet, "read" to fetch packets for a task'),
      task_id: z.string().min(1).max(128).describe('Task identifier shared across collaborating agents'),
      namespace: z.string().max(64).optional().describe('Target scope/namespace (defaults to caller default namespace)'),
      read_scopes: z.array(z.string().max(64)).max(16).optional().describe('(read mode) Scopes to query'),
      status: z.enum(['in_progress', 'handoff', 'review', 'completed', 'failed']).optional()
        .describe('(write mode) Task status (default: "handoff")'),
      summary: z.string().max(4000).optional().describe('(write mode) Concise summary of progress and next steps'),
      artifacts: z.array(z.unknown()).max(50).optional().describe('(write mode) Produced files, commits, URLs, or node IDs'),
      open_issues: z.array(z.unknown()).max(50).optional().describe('(write mode) Remaining blockers, questions, or risks'),
      from_role: z.string().max(64).optional().describe('(write mode) Sender role override'),
      to_role: z.string().max(64).optional().describe('(write mode) Intended recipient role'),
      limit: z.number().min(1).max(50).default(5).describe('(read mode) Max packets to return (newest first)'),
      idempotency_key: z.string().min(1).max(128).optional().describe('(write mode) Deduplication key for safe retries'),
    },
  }, async (input) => {
    try {
      if (input.mode === 'write') {
        if (!input.summary || !input.summary.trim()) {
          return {
            content: [{ type: 'text' as const, text: 'Error: `summary` is required when mode="write".' }],
            isError: true,
          };
        }
        const { scopedCore, namespace, caller } = resolveWriteCore(ctx, input.namespace);
        await authorizeCaller(ctx.policy, caller, 'engram_handoff_pack', {
          ...input,
          namespace,
        });

        const { value: packet, replayed } = await handoff(scopedCore, caller, { ...input, summary: input.summary });

        return {
          content: [{
            type: 'text' as const,
            text: JSON.stringify(replayed ? { handoff: packet, idempotent_replay: true } : { handoff: packet }),
          }],
        };
      }

      // Read mode
      const { scopes, caller } = resolveReadScopes(ctx, {
        namespace: input.namespace,
        read_scopes: input.read_scopes,
      });
      await authorizeCaller(ctx.policy, caller, 'engram_handoff_pack', {
        ...input,
        read_scopes: scopes,
      });

      const handoffs = ctx.core.handoffStore.listByTask(input.task_id, scopes, input.limit);
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            task_id: input.task_id,
            latest: handoffs[0] ?? null,
            handoffs,
            count: handoffs.length,
          }),
        }],
      };
    } catch (err) {
      return formatToolError(err);
    }
  });
}
