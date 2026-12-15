import { mutate } from '../service/commands.js';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { authorizeCaller } from '../policy/index.js';
import { propertiesSchema, opSchema, mutationBatch } from './schemas.js';
import {
  formatToolError,
  resolveWriteCore,
  type ToolRuntimeContext,
} from './context.js';

const mutateInputSchema = {
  operations: z.array(opSchema).max(50).optional()
    .describe('Array of mutation operations (max 50). When omitted, a flat single op may be passed at the top level.'),
  op: z.enum(['create', 'update', 'delete', 'unarchive']).optional()
    .describe('(flat single-op) Mutation kind. Use this with the matching shape fields below instead of `operations`.'),
  type: z.string().max(64).optional().describe('(flat create) Node type'),
  name: z.string().max(512).optional().describe('(flat create/update) Node name'),
  properties: propertiesSchema.describe('(flat create) Properties'),
  summary: z.string().max(2000).optional().describe('(flat create/update) Summary'),
  confidence: z.number().min(0).max(1).optional().describe('(flat) Confidence'),
  expected_version: z.number().int().positive().optional()
    .describe('For update/delete/unarchive, use the version read from query_engram. A mismatch rejects the entire batch.'),
  node_id: z.string().max(128).optional().describe('(flat update/delete/unarchive) Target node id'),
  set: propertiesSchema.describe('(flat update) Properties to set'),
  unset: z.array(z.string().max(128)).max(100).optional().describe('(flat update) Properties to remove'),
  namespace: z.string().max(64).optional().describe('Optional target scope/namespace'),
  task_id: z.string().max(128).optional().describe('Optional task ID attribution'),
  idempotency_key: z.string().min(1).max(128).optional().describe('Optional deduplication key for safe retries'),
};

export function registerMutateState(server: McpServer, ctx: ToolRuntimeContext): void {
  server.registerTool('mutate_state', {
    description:
      'Create, update, delete, or unarchive nodes in the Cognitive State Tree. ' +
      'Pass `operations: [{op:"create"|"update"|"delete"|"unarchive", ...}]` for one or more atomic mutations. ' +
      'A single flat operation (no `operations` wrapper) is also accepted and auto-wrapped.',
    inputSchema: mutateInputSchema,
  }, async (input) => {
    try {
      const { operations: ops } = mutationBatch.parse(input);
      const { scopedCore, namespace, caller } = resolveWriteCore(ctx, input.namespace);
      await authorizeCaller(ctx.policy, caller, 'mutate_state', {
        ...input,
        namespace,
        operations: ops,
      });

      const { value: result, replayed } = await mutate(scopedCore, caller, { task_id: input.task_id, idempotency_key: input.idempotency_key, operations: ops });

      const warnings = result.results.filter(r => r.auto_merged)
        .map(r => `Merged with existing node ${r.node_id} (${r.matched_by}).`);
      const response = warnings.length ? { ...result, warnings } : result;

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
