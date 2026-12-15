import { link } from '../service/commands.js';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { authorizeCaller } from '../policy/index.js';
import { propertiesSchema, linkOpSchema, linkBatch } from './schemas.js';
import {
  formatToolError,
  resolveWriteCore,
  type ToolRuntimeContext,
} from './context.js';

const linkInputSchema = {
  operations: z.array(linkOpSchema).max(50).optional()
    .describe('Array of link operations (max 50). When omitted, a flat single op may be passed at the top level.'),
  op: z.enum(['create', 'update', 'delete']).optional()
    .describe('(flat single-op) Operation kind. Use with the matching shape fields below instead of `operations`.'),
  source_id: z.string().optional().describe('(flat) Source node id'),
  predicate: z.string().max(128).optional().describe('(flat) Edge predicate'),
  target_id: z.string().optional().describe('(flat) Target node id'),
  properties: propertiesSchema.describe('(flat create) Edge metadata'),
  confidence: z.number().min(0).max(1).optional(),
  edge_id: z.string().optional().describe('(flat update/delete) Edge id'),
  set: propertiesSchema.describe('(flat update) Properties to set'),
  namespace: z.string().max(64).optional().describe('Optional target scope/namespace'),
  task_id: z.string().max(128).optional().describe('Optional task ID attribution'),
  idempotency_key: z.string().min(1).max(128).optional().describe('Optional deduplication key for safe retries'),
};

export function registerLinkEntities(server: McpServer, ctx: ToolRuntimeContext): void {
  server.registerTool('link_entities', {
    description:
      'Create, update, or delete edges (relationships) between nodes. ' +
      'Pass `operations: [{op:"create", source_id, predicate, target_id, ...}]`. ' +
      'A flat single-op (no `operations` wrapper) is also accepted and auto-wrapped. ' +
      'Duplicate triplets on create are upserted.',
    inputSchema: linkInputSchema,
  }, async (input) => {
    try {
      const { operations: ops } = linkBatch.parse(input);
      const { scopedCore, namespace, caller } = resolveWriteCore(ctx, input.namespace);
      await authorizeCaller(ctx.policy, caller, 'link_entities', {
        ...input,
        namespace,
        operations: ops,
      });

      const { value: result, replayed } = await link(scopedCore, caller, { ...input, operations: ops });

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
