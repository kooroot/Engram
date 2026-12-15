import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StateTree } from '../db/state-tree.js';
import type { EngineCache } from '../engine/cache.js';
import type { MutationOp } from '../types/index.js';
import { detectDuplicates } from '../engine/conflict-resolver.js';
import { authorizeCaller } from '../policy/index.js';
import { propertiesSchema } from './schemas.js';
import {
  extractAttribution,
  formatToolError,
  resolveWriteCore,
  type ToolRuntimeContext,
} from './context.js';

const createOp = z.object({
  op: z.literal('create'),
  type: z.string().max(64).describe('Node type (person, project, concept, rule, fact)'),
  name: z.string().max(512).describe('Canonical name of the entity'),
  properties: propertiesSchema.describe('Key-value attributes'),
  summary: z.string().max(2000).optional().describe('Compact text summary for context injection'),
  confidence: z.number().min(0).max(1).optional().describe('Confidence score (0-1)'),
}).passthrough();

const updateOp = z.object({
  op: z.literal('update'),
  node_id: z.string().describe('ID of the node to update'),
  set: propertiesSchema.describe('Properties to set or merge'),
  unset: z.array(z.string().max(128)).max(100).optional().describe('Property keys to remove'),
  name: z.string().max(512).optional().describe('New name'),
  summary: z.string().max(2000).optional().describe('Updated summary'),
  confidence: z.number().min(0).max(1).optional().describe('Updated confidence'),
}).passthrough();

const deleteOp = z.object({
  op: z.literal('delete'),
  node_id: z.string().describe('ID of the node to delete'),
}).passthrough();

const opSchema = z.union([createOp, updateOp, deleteOp]);

/** Shared Zod schema for validating normalized mutation operations (MCP + REST). */
export const mutateOpsArraySchema = z.array(opSchema).min(1).max(50);

const mutateInputSchema = {
  operations: z.array(opSchema).max(50).optional()
    .describe('Array of mutation operations (max 50). When omitted, a flat single op may be passed at the top level.'),
  op: z.enum(['create', 'update', 'delete']).optional()
    .describe('(flat single-op) Mutation kind. Use this with the matching shape fields below instead of `operations`.'),
  type: z.string().max(64).optional().describe('(flat create) Node type'),
  name: z.string().max(512).optional().describe('(flat create/update) Node name'),
  properties: propertiesSchema.describe('(flat create) Properties'),
  summary: z.string().max(2000).optional().describe('(flat create/update) Summary'),
  confidence: z.number().min(0).max(1).optional().describe('(flat) Confidence'),
  node_id: z.string().optional().describe('(flat update/delete) Target node id'),
  set: propertiesSchema.describe('(flat update) Properties to set'),
  unset: z.array(z.string().max(128)).max(100).optional().describe('(flat update) Properties to remove'),
  namespace: z.string().max(64).optional().describe('Optional target scope/namespace'),
  task_id: z.string().max(128).optional().describe('Optional task ID attribution'),
  idempotency_key: z.string().max(128).optional().describe('Optional deduplication key for safe retries'),
};

export function registerMutateStateV2(server: McpServer, ctx: ToolRuntimeContext): void {
  server.registerTool('mutate_state', {
    description:
      'Create, update, or delete nodes in the Cognitive State Tree. ' +
      'Pass `operations: [{op:"create"|"update"|"delete", ...}]` for one or more atomic mutations. ' +
      'A single flat operation (no `operations` wrapper) is also accepted and auto-wrapped.',
    inputSchema: mutateInputSchema,
  }, async (input) => {
    try {
      const ops = normalizeOperations(input);
      if (ops.length === 0) {
        return {
          content: [{ type: 'text' as const, text: 'Error: provide `operations` array, or flat single-op fields with `op`.' }],
          isError: true,
        };
      }

      const { scopedCore, namespace, caller } = resolveWriteCore(ctx, input.namespace);
      await authorizeCaller(ctx.policy, caller, 'mutate_state', {
        ...input,
        namespace,
        operations: ops,
      });

      const { value: response, replayed } = await ctx.core.idempotencyStore.run(
        input.idempotency_key,
        namespace,
        'mutate_state',
        () => {
          const warnings: string[] = [];
          for (const op of ops) {
            if (op.op === 'create') {
              const dupes = detectDuplicates(scopedCore.stateTree, op.type, op.name);
              if (dupes.length > 0) {
                const existing = dupes[0].existing;
                warnings.push(
                  `Warning: "${op.name}" (${op.type}) already exists as node ${existing.id}. Consider updating instead.`,
                );
              }
            }
          }

          const result = scopedCore.stateTree.mutate(
            ops,
            extractAttribution(caller, { task_id: input.task_id }),
          );

          for (const r of result.results) {
            ctx.core.cache.invalidateNode(r.node_id);
          }
          ctx.core.cache.invalidateNamespace(namespace);

          const payload: Record<string, unknown> = { ...result, namespace };
          if (warnings.length > 0) payload['warnings'] = warnings;
          return payload;
        },
        { ops },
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

export function registerMutateState(server: McpServer, stateTree: StateTree, cache: EngineCache): void {
  server.registerTool('mutate_state', {
    description:
      'Create, update, or delete nodes in the Cognitive State Tree. ' +
      'Pass `operations: [{op:"create"|"update"|"delete", ...}]` for one or more atomic mutations. ' +
      'A single flat operation (no `operations` wrapper) is also accepted and auto-wrapped.',
    inputSchema: mutateInputSchema,
  }, async (input) => {
    try {
      const ops = normalizeOperations(input);
      if (ops.length === 0) {
        return {
          content: [{ type: 'text' as const, text: 'Error: provide `operations` array, or flat single-op fields with `op`.' }],
          isError: true,
        };
      }

      const warnings: string[] = [];
      for (const op of ops) {
        if (op.op === 'create') {
          const dupes = detectDuplicates(stateTree, op.type, op.name);
          if (dupes.length > 0) {
            const existing = dupes[0].existing;
            warnings.push(
              `Warning: "${op.name}" (${op.type}) already exists as node ${existing.id}. Consider updating instead.`,
            );
          }
        }
      }

      const result = stateTree.mutate(ops, input.task_id ? { task_id: input.task_id } : undefined);

      for (const r of result.results) {
        cache.invalidateNode(r.node_id);
      }
      cache.invalidateNamespace(stateTree.ns);

      const response: Record<string, unknown> = { ...result };
      if (warnings.length > 0) response['warnings'] = warnings;

      return {
        content: [{ type: 'text' as const, text: JSON.stringify(response) }],
      };
    } catch (err) {
      return formatToolError(err);
    }
  });
}

export function normalizeOperations(input: Record<string, unknown>): MutationOp[] {
  const list = Array.isArray(input['operations']) && input['operations'].length > 0
    ? input['operations'] as Record<string, unknown>[]
    : (input['op'] ? [input as Record<string, unknown>] : []);
  return list.map(stripExtras).filter(Boolean) as MutationOp[];
}

function stripExtras(raw: Record<string, unknown>): MutationOp | null {
  const op = raw['op'];
  if (op === 'create') {
    return {
      op: 'create',
      type: raw['type'] as string,
      name: raw['name'] as string,
      properties: (raw['properties'] as Record<string, unknown> | undefined) ?? {},
      summary: raw['summary'] as string | undefined,
      confidence: raw['confidence'] as number | undefined,
    };
  }
  if (op === 'update') {
    return {
      op: 'update',
      node_id: raw['node_id'] as string,
      set: (raw['set'] as Record<string, unknown> | undefined) ?? {},
      unset: raw['unset'] as string[] | undefined,
      name: raw['name'] as string | undefined,
      summary: raw['summary'] as string | undefined,
      confidence: raw['confidence'] as number | undefined,
    };
  }
  if (op === 'delete') {
    return {
      op: 'delete',
      node_id: raw['node_id'] as string,
    };
  }
  return null;
}
