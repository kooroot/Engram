import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StateTree } from '../db/state-tree.js';
import type { EngineCache } from '../engine/cache.js';
import { authorizeCaller } from '../policy/index.js';
import {
  extractAttribution,
  formatToolError,
  resolveWriteCore,
  type ToolRuntimeContext,
} from './context.js';

const mergeNodesInputSchema = {
  source_id: z.string().describe('ID of the node to be merged away (archived)'),
  target_id: z.string().describe('ID of the node that will survive as the canonical entity'),
  namespace: z.string().max(64).optional().describe('Optional target scope/namespace'),
  task_id: z.string().max(128).optional().describe('Optional task ID attribution'),
  idempotency_key: z.string().max(128).optional().describe('Optional deduplication key for safe retries'),
};

export function registerMergeNodesV2(server: McpServer, ctx: ToolRuntimeContext): void {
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

      const { value: result, replayed } = await ctx.core.idempotencyStore.run(
        input.idempotency_key,
        namespace,
        'merge_nodes',
        () => {
          const res = scopedCore.stateTree.mergeNodes(
            input.source_id,
            input.target_id,
            extractAttribution(caller, { task_id: input.task_id }),
          );
          ctx.core.cache.invalidateNode(input.source_id);
          ctx.core.cache.invalidateNode(input.target_id);
          ctx.core.cache.invalidateNamespace(namespace);
          return { ...res, namespace };
        },
      );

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

export function registerMergeNodes(
  server: McpServer,
  stateTree: StateTree,
  cache: EngineCache,
): void {
  server.registerTool('merge_nodes', {
    description: 'Merge two duplicate nodes. Re-points all edges from source to target, merges properties (target wins on conflict), and archives source. Use when you detect duplicates that should be unified.',
    inputSchema: mergeNodesInputSchema,
  }, async ({ source_id, target_id, task_id }) => {
    try {
      const result = stateTree.mergeNodes(source_id, target_id, task_id ? { task_id } : undefined);
      cache.invalidateNode(source_id);
      cache.invalidateNode(target_id);
      cache.invalidateNamespace(stateTree.ns);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result) }],
      };
    } catch (err) {
      return formatToolError(err);
    }
  });
}
