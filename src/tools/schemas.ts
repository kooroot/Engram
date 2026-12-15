import { z } from 'zod';

export const MAX_PROPERTY_KEYS = 100;
export const MAX_PROPERTY_VALUE_CHARS = 4096;

function isValueWithinLimit(v: unknown): boolean {
  const str = typeof v === 'string' ? v : JSON.stringify(v) ?? '';
  return str.length <= MAX_PROPERTY_VALUE_CHARS;
}

export const propertiesSchema = z.record(z.unknown()).optional()
  .refine(val => !val || Object.keys(val).length <= MAX_PROPERTY_KEYS,
    { message: `Properties must have at most ${MAX_PROPERTY_KEYS} keys` })
  .refine(val => !val || Object.values(val).every(isValueWithinLimit),
    { message: `Each property value must be ≤ ${MAX_PROPERTY_VALUE_CHARS} chars when stringified` });

// Validate the entire batch before executing any item. A flat operation is
// parsed through the same schema, which also strips transport-only fields.
function batch<T extends z.ZodTypeAny>(operation: T) {
  return z.preprocess(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const body = value as Record<string, unknown>;
    return body.operations === undefined ? { ...body, operations: [body] } : body;
  }, z.object({
    operations: z.array(operation).min(1).max(50),
    task_id: z.string().max(128).optional(),
    namespace: z.string().max(64).optional(),
    idempotency_key: z.string().min(1).max(128).optional(),
  }));
}

const createOp = z.object({
  op: z.literal('create'),
  type: z.string().max(64).regex(/\S/, 'type must not be blank').describe('Node type (person, project, concept, rule, fact)'),
  name: z.string().max(512).regex(/\S/, 'name must not be blank').describe('Canonical name of the entity'),
  properties: propertiesSchema.describe('Key-value attributes'),
  summary: z.string().max(2000).optional().describe('Compact text summary for context injection'),
  confidence: z.number().min(0).max(1).optional().describe('Confidence score (0-1)'),
});

const updateOp = z.object({
  op: z.literal('update'),
  node_id: z.string().min(1).max(128).describe('ID of the node to update'),
  expected_version: z.number().int().positive().optional().describe('Reject if the stored version has changed'),
  set: propertiesSchema.describe('Properties to set or merge'),
  unset: z.array(z.string().max(128)).max(100).optional().describe('Property keys to remove'),
  name: z.string().max(512).regex(/\S/, 'name must not be blank').optional().describe('New name'),
  summary: z.string().max(2000).optional().describe('Updated summary'),
  confidence: z.number().min(0).max(1).optional().describe('Updated confidence'),
});

const deleteOp = z.object({
  op: z.literal('delete'),
  node_id: z.string().min(1).max(128).describe('ID of the node to delete'),
  expected_version: z.number().int().positive().optional().describe('Reject if the stored version has changed'),
});

const unarchiveOp = z.object({
  op: z.literal('unarchive'),
  node_id: z.string().min(1).max(128).describe('ID of the archived node to restore'),
  expected_version: z.number().int().positive().optional().describe('Reject if the stored version has changed'),
  confidence: z.number().min(0.3).max(1).optional()
    .describe('Restored confidence floor (default 0.5)'),
});

export const opSchema = z.union([createOp, updateOp, deleteOp, unarchiveOp]);

export const mutationBatch = batch(opSchema);

const createLinkOp = z.object({
  op: z.literal('create'),
  source_id: z.string().min(1).max(128).describe('Source node ID'),
  predicate: z.string().max(128).regex(/\S/, 'predicate must not be blank').describe('Relationship type (e.g., works_on, knows, is_a)'),
  target_id: z.string().min(1).max(128).describe('Target node ID'),
  properties: propertiesSchema.describe('Edge metadata'),
  confidence: z.number().min(0).max(1).optional(),
});

const updateLinkOp = z.object({
  op: z.literal('update'),
  edge_id: z.string().min(1).max(128).optional().describe('Edge ID (alternative to triplet)'),
  source_id: z.string().min(1).max(128).optional(),
  predicate: z.string().max(128).regex(/\S/, 'predicate must not be blank').optional(),
  target_id: z.string().min(1).max(128).optional(),
  set: propertiesSchema.describe('Properties to merge'),
  confidence: z.number().min(0).max(1).optional(),
});

const deleteLinkOp = z.object({
  op: z.literal('delete'),
  edge_id: z.string().min(1).max(128).optional(),
  source_id: z.string().min(1).max(128).optional(),
  predicate: z.string().max(128).regex(/\S/, 'predicate must not be blank').optional(),
  target_id: z.string().min(1).max(128).optional(),
});

export const linkOpSchema = z.union([createLinkOp, updateLinkOp, deleteLinkOp]);

export const linkBatch = batch(linkOpSchema);
