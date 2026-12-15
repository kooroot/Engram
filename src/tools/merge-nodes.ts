import { merge } from '../service/commands.js';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { authorizeCaller } from '../policy/index.js';
import {
  formatToolError,
  resolveWriteCore,
  type ToolRuntimeContext,
} from './context.js';

const mergeNodesInputSchema = {
  source_id: z.string().min(1).max(128).describe('ID of the node to be merged away (archived)'),
  target_id: z.string().min(1).max(128).describe('ID of the node that will survive as the canonical entity'),
  namespace: z.string().max(64).optional().describe('Optional target scope/namespace'),
  task_id: z.string().max(128).optional().describe('Optional task ID attribution'),
  idempotency_key: z.string().min(1).max(128).optional().describe('Optional deduplication key for safe retries'),
};

export function registerMergeNodes(server: McpServer, ctx: ToolRuntimeContext): void {
  server.registerTool('merge_nodes', {
    description:
      'Merge two duplicate nodes. Re-points all edges from source to target, merges properties (target wins on conflict), and archives source. Use when you detect duplicates that should be unified.',
    inputSchema: mergeNodesInputSchema,
  }, async (input) => {
    try {
      const { scopedCore, namespace, caller } = resolveWriteCore(ctx, input.namespace);
      await authorizeCaller(ctx.policy, caller, 'merge_nodes', {
        ...input,
        namespace,
      });

      const { value: result, replayed } = await merge(scopedCore, caller, input);

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify(replayed ? { ...result, idempotent_replay: true } : result),
        }],
      };
    } catch (err) {
      return formatToolError(err);
    }
  });
}
