/**
 * Import/Export for namespace-scoped memory.
 *
 * JSON format:
 * {
 *   version: 1,
 *   namespace: string,
 *   exported_at: ISO timestamp,
 *   nodes:  Node[]   (includes archived unless excludeArchived)
 *   edges:  Edge[]
 *   events: Event[]
 *   history: HistoryEntry[]
 * }
 */
import { createHash } from 'node:crypto';
import type { EngramCore } from './service.js';
import { ulid } from 'ulid';
import type { Node, Edge, Event } from './types/index.js';
import { nodeFromRow, edgeFromRow, eventFromRow } from './types/index.js';
import { eventRows } from './db/event-integrity.js';
import { safeJsonParse } from './utils.js';
import { z } from 'zod';

export const EXPORT_VERSION = 1;

export interface ExportBundle {
  version: number;
  namespace: string;
  exported_at: string;
  nodes: Node[];
  edges: Edge[];
  events: Event[];
  history: Array<{
    node_id: string;
    version: number;
    properties: Record<string, unknown>;
    changed_by: number | null;
    timestamp: string;
    source_agent?: string | null;
  }>;
}

export interface ExportOptions {
  includeArchived?: boolean;
  includeEvents?: boolean;
  includeHistory?: boolean;
}

type ExportSource = Pick<EngramCore, 'db' | 'config'>;

export const BUNDLE_SECTIONS = ['nodes', 'edges', 'events', 'history'] as const;
export type BundleSection = typeof BUNDLE_SECTIONS[number];
export type TransferRows = Omit<ExportBundle, BundleSection> & {
  [K in BundleSection]: Iterable<ExportBundle[K][number]>;
};

/** The caller keeps a read transaction open while consuming these cursors. */
export function exportRows(core: ExportSource, opts: ExportOptions): TransferRows {
  const { db, config: { namespace } } = core;
  const active = opts.includeArchived === false;
  function* mapped<T, R>(sql: string, convert: (row: T) => R) {
    for (const row of db.prepare(sql).iterate(namespace)) yield convert(row as T);
  }
  function* events() {
    if (opts.includeEvents === false) return;
    for (const event of eventRows(db, namespace)) yield eventFromRow(event);
  }
  type HistoryRow = Omit<ExportBundle['history'][number], 'properties'> & { properties: string };
  return {
    version: EXPORT_VERSION,
    namespace,
    exported_at: new Date().toISOString(),
    nodes: mapped(`SELECT * FROM nodes WHERE namespace = ? ${active ? 'AND archived = 0' : ''} ORDER BY created_at, id`, nodeFromRow),
    edges: mapped(`
      SELECT e.* FROM edges e
      JOIN nodes s ON s.id = e.source_id AND s.namespace = e.namespace
      JOIN nodes t ON t.id = e.target_id AND t.namespace = e.namespace
      WHERE e.namespace = ? ${active ? 'AND e.archived = 0 AND s.archived = 0 AND t.archived = 0' : ''}
      ORDER BY e.created_at, e.id
    `, edgeFromRow),
    events: events(),
    history: opts.includeHistory === false ? [] : mapped(`
      SELECT h.* FROM node_history h JOIN nodes n ON n.id = h.node_id AND n.namespace = h.namespace
      WHERE h.namespace = ? ${active ? 'AND n.archived = 0' : ''}
      ORDER BY h.node_id, h.version
    `, (row: HistoryRow) => ({
      node_id: row.node_id, version: row.version, properties: safeJsonParse(row.properties),
      changed_by: row.changed_by, timestamp: row.timestamp,
      ...(row.source_agent !== undefined ? { source_agent: row.source_agent } : {}),
    })),
  };
}

export function exportNamespace(core: ExportSource, opts: ExportOptions = {}): ExportBundle {
  return core.db.transaction(() => {
    const rows = exportRows(core, opts);
    return {
      ...rows, nodes: [...rows.nodes], edges: [...rows.edges],
      events: [...rows.events], history: [...rows.history],
    };
  })();
}

export interface ImportOptions {
  /** Namespace to import into. If omitted, uses bundle.namespace. */
  targetNamespace?: string;
  /** Strategy when a node with same ID already exists:
   *  - 'skip' (default): leave existing node, skip imported
   *  - 'overwrite': replace existing with imported
   *  - 'merge': keep higher version, merge properties
   *  - 'reassign': generate new IDs for all imported nodes (preserve structure)
   */
  conflictStrategy?: 'skip' | 'overwrite' | 'merge' | 'reassign';
}

export interface ImportResult {
  importedNodes: number;
  importedEdges: number;
  importedEvents: number;
  skipped: number;
  renamed: number;
  targetNamespace: string;
}

const VALID_IMPORT_STRATEGIES = new Set(['skip', 'overwrite', 'merge', 'reassign']);
const idSchema = z.string().min(1).max(128);
const timestamp = z.string().min(1).max(64);
const properties = z.record(z.unknown());
const stateFields = {
  id: idSchema, properties, confidence: z.number().finite(), version: z.number().int().positive(),
  created_at: timestamp, updated_at: timestamp, archived: z.boolean(), event_id: z.number().int().nullable(),
  source_agent: z.string().nullish(), task_id: z.string().nullish(),
};
const rowSchemas = {
  nodes: z.object({ ...stateFields, type: z.string(), name: z.string(), summary: z.string().nullable() }),
  edges: z.object({ ...stateFields, source_id: idSchema, target_id: idSchema, predicate: z.string() }),
  events: z.object({
    id: z.number().int().positive(), timestamp, type: z.enum(['observation', 'action', 'mutation', 'query', 'system']),
    source: z.enum(['user', 'agent', 'system']), content: properties, state_ref: z.array(z.string()).nullish(),
    session_id: z.string().nullish(), agent_id: z.string().nullish(), role: z.string().nullish(), task_id: z.string().nullish(),
  }),
  history: z.object({
    node_id: idSchema, version: z.number().int().positive(), properties, timestamp,
    changed_by: z.number().int().nullish(), source_agent: z.string().nullish(),
  }),
};
const rows = z.custom<unknown[]>(Array.isArray);
export const importBundleSchema = z.object({
  version: z.literal(EXPORT_VERSION),
  namespace: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_\-.:]+$/),
  exported_at: timestamp,
  nodes: rows, edges: rows, events: rows, history: rows,
}).strict();

// Both JSON transports validate one row at a time before the first write.
export function validateImportRow(section: BundleSection, index: number, row: unknown): void {
  const result = rowSchemas[section].safeParse(row);
  if (!result.success) throw new Error(`Invalid export bundle: ${section}[${index}] ${result.error.issues[0]?.message}`);
}

/**
 * Import a previously-exported bundle into a namespace.
 * - Uses ON CONFLICT DO UPDATE (never INSERT OR REPLACE) so existing edges and
 *   FTS5 rowid sync are preserved on overwrite/merge.
 * - Deduplicates events/history and chains imported event SHA-256 checksums onto
 *   the target namespace tail so EventLog.verifyIntegrity() remains valid.
 * - Preserves v2 attribution columns (source_agent, task_id, agent_id, role).
 */
export function importBundle(
  core: EngramCore,
  bundle: ExportBundle,
  opts: ImportOptions = {},
): ImportResult {
  const parsed = importBundleSchema.safeParse(bundle);
  if (!parsed.success) throw new Error(`Invalid export bundle: ${parsed.error.issues[0]?.message}`);
  for (const section of BUNDLE_SECTIONS) {
    for (const [index, row] of bundle[section].entries()) validateImportRow(section, index, row);
  }
  return importValidatedRows(core, bundle, opts);
}

/** Apply validated, ordered records in one transaction, regardless of input transport. */
export function importValidatedRows(core: EngramCore, bundle: TransferRows, opts: ImportOptions): ImportResult {
  const targetNs = opts.targetNamespace ?? bundle.namespace;
  const strategy = opts.conflictStrategy ?? 'skip';
  if (!VALID_IMPORT_STRATEGIES.has(strategy)) {
    throw new Error(
      `Invalid import strategy '${String(strategy)}'. Expected one of: skip, overwrite, merge, reassign`,
    );
  }
  if (targetNs.length > 64 || !/^[a-zA-Z0-9_\-.:]+$/.test(targetNs)) {
    throw new Error(`Invalid target namespace format: ${targetNs}`);
  }

  const result: ImportResult = {
    importedNodes: 0,
    importedEdges: 0,
    importedEvents: 0,
    skipped: 0,
    renamed: 0,
    targetNamespace: targetNs,
  };

  // ID remapping for reassign strategy
  const idMap = new Map<string, string>();

  const upsertNode = core.db.prepare(`
    INSERT INTO nodes
      (id, type, name, properties, summary, confidence, created_at, updated_at, version, archived, event_id, namespace, source_agent, task_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      type = excluded.type,
      name = excluded.name,
      properties = excluded.properties,
      summary = excluded.summary,
      confidence = excluded.confidence,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      version = excluded.version,
      archived = excluded.archived,
      event_id = excluded.event_id,
      source_agent = excluded.source_agent,
      task_id = excluded.task_id
  `);
  const existsNode = core.db.prepare(
    'SELECT version, properties FROM nodes WHERE id = ? AND namespace = ?'
  );
  // C-A1: detect cross-namespace collision before any write
  const findNodeAnywhere = core.db.prepare(
    'SELECT namespace FROM nodes WHERE id = ?'
  );
  const insertEdgeIgnore = core.db.prepare(`
    INSERT OR IGNORE INTO edges
      (id, source_id, predicate, target_id, properties, confidence, created_at, updated_at, version, archived, event_id, namespace, source_agent, task_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const upsertEdge = core.db.prepare(`
    INSERT INTO edges
      (id, source_id, predicate, target_id, properties, confidence, created_at, updated_at, version, archived, event_id, namespace, source_agent, task_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      source_id = excluded.source_id,
      predicate = excluded.predicate,
      target_id = excluded.target_id,
      properties = excluded.properties,
      confidence = excluded.confidence,
      updated_at = excluded.updated_at,
      version = excluded.version,
      archived = excluded.archived,
      event_id = excluded.event_id,
      source_agent = excluded.source_agent,
      task_id = excluded.task_id
  `);
  const target = core.forNamespace(targetNs);
  const insertHistory = core.db.prepare(`
    INSERT INTO node_history (node_id, version, properties, changed_by, namespace, timestamp, source_agent)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const historyExists = core.db.prepare(
    'SELECT 1 FROM node_history WHERE node_id = ? AND version = ? AND namespace = ? LIMIT 1'
  );

  const affectedNodeIds = new Set<string>();

  const txn = core.db.transaction(() => {
    // Pass 1: events FIRST so nodes/edges/history can remap event_id cleanly
    // under PRAGMA foreign_keys = ON even when importing into a brand-new DB.
    // Deduplicate existing events and chain checksums onto the namespace tail.
    const eventSignature = (event: {
      timestamp: string; type: string; source: string; session_id?: string | null;
      content: string; state_ref?: string | null; agent_id?: string | null;
      role?: string | null; task_id?: string | null;
    }) => createHash('sha256').update(JSON.stringify([
      event.timestamp, event.type, event.source, event.session_id ?? null,
      event.content, event.state_ref ?? null, event.agent_id ?? null,
      event.role ?? null, event.task_id ?? null,
    ])).digest('hex');
    const eventIdMap = new Map<number, number>();
    function existingEvents() {
      // Keep only fixed-size digests and IDs. Popping a reversed list consumes
      // duplicate occurrences in order, including events with equal timestamps.
      const existing = new Map<string, number[]>();
      for (const row of eventRows(core.db, targetNs)) {
        const sig = eventSignature(row);
        const ids = existing.get(sig);
        if (ids) ids.push(row.id);
        else existing.set(sig, [row.id]);
      }
      for (const ids of existing.values()) ids.reverse();
      return existing;
    }
    function* newEvents(): Generator<Event> {
      let existing: Map<string, number[]> | undefined;
      for (const event of bundle.events) {
        existing ??= existingEvents();
        if (existing.size) {
          const sig = eventSignature({
            ...event, content: JSON.stringify(event.content),
            state_ref: event.state_ref ? JSON.stringify(event.state_ref) : null,
          });
          const ids = existing.get(sig);
          const id = ids?.pop();
          if (ids && !ids.length) existing.delete(sig);
          if (id !== undefined) {
            eventIdMap.set(event.id, id);
            continue;
          }
        }
        yield event;
      }
    }
    result.importedEvents = target.eventLog.appendImported(newEvents(), eventIdMap);

    const resolveEventId = (origId: number | null | undefined): number | null => {
      if (origId == null) return null;
      const mapped = eventIdMap.get(origId);
      if (mapped !== undefined) return mapped;
      return null;
    };

    // Pass 2: nodes
    for (const node of bundle.nodes) {
      let destId = node.id;
      if (strategy === 'reassign') {
        destId = ulid();
        idMap.set(node.id, destId);
        result.renamed++;
      }

      // C-A1: refuse to clobber a node belonging to a different namespace
      const elsewhere = findNodeAnywhere.get(destId) as { namespace: string } | undefined;
      if (elsewhere && elsewhere.namespace !== targetNs) {
        throw new Error(
          `Import aborted: node ${destId} already exists in namespace '${elsewhere.namespace}' ` +
          `(importing into '${targetNs}'). Use strategy 'reassign' to generate new IDs.`
        );
      }

      const existing = existsNode.get(destId, targetNs) as { version: number; properties: string } | undefined;
      if (existing && strategy === 'skip') {
        result.skipped++;
        continue;
      }
      if (strategy === 'merge' && existing && existing.version >= node.version) {
        result.skipped++;
        continue;
      }

      const mergedProps = (strategy === 'merge' && existing)
        ? { ...safeJsonParse(existing.properties), ...(node.properties ?? {}) }
        : (node.properties ?? {});

      upsertNode.run(
        destId, node.type, node.name, JSON.stringify(mergedProps), node.summary ?? null,
        node.confidence, node.created_at, node.updated_at, node.version,
        node.archived ? 1 : 0, resolveEventId(node.event_id), targetNs,
        node.source_agent ?? null,
        node.task_id ?? null,
      );
      result.importedNodes++;
      affectedNodeIds.add(destId);
    }

    // Pass 3: edges (remap source/target if reassigned)
    const findEdgeAnywhere = core.db.prepare('SELECT namespace FROM edges WHERE id = ?');
    const findEdgeTriplet = core.db.prepare(
      'SELECT id FROM edges WHERE source_id = ? AND predicate = ? AND target_id = ? AND namespace = ?'
    );
    const updateExistingTriplet = core.db.prepare(`
      UPDATE edges SET properties = ?, confidence = ?, updated_at = ?, version = ?,
        archived = ?, event_id = ?, source_agent = ?, task_id = ?
      WHERE id = ? AND namespace = ?
    `);
    for (const edge of bundle.edges) {
      const srcId = idMap.get(edge.source_id) ?? edge.source_id;
      const tgtId = idMap.get(edge.target_id) ?? edge.target_id;
      if (!existsNode.get(srcId, targetNs) || !existsNode.get(tgtId, targetNs)) {
        throw new Error(`Invalid export bundle: edge ${edge.id} has an endpoint outside ${targetNs}`);
      }
      const edgeId = strategy === 'reassign' ? ulid() : edge.id;

      // C-A1 (edges): refuse cross-namespace edge ID collisions
      if (strategy !== 'reassign') {
        const elsewhere = findEdgeAnywhere.get(edgeId) as { namespace: string } | undefined;
        if (elsewhere && elsewhere.namespace !== targetNs) {
          throw new Error(
            `Import aborted: edge ${edgeId} already exists in namespace '${elsewhere.namespace}'. Use 'reassign'.`
          );
        }
      }

      const triplet = findEdgeTriplet.get(srcId, edge.predicate, tgtId, targetNs) as { id: string } | undefined;
      if (strategy === 'overwrite' && triplet && triplet.id !== edgeId) {
        const edgeRun = updateExistingTriplet.run(
          JSON.stringify(edge.properties ?? {}), edge.confidence, edge.updated_at,
          edge.version, edge.archived ? 1 : 0, resolveEventId(edge.event_id),
          edge.source_agent ?? null, edge.task_id ?? null, triplet.id, targetNs,
        );
        if (edgeRun.changes > 0) result.importedEdges++;
        affectedNodeIds.add(srcId);
        affectedNodeIds.add(tgtId);
        continue;
      }

      const edgeStmt = strategy === 'overwrite' ? upsertEdge : insertEdgeIgnore;
      const edgeRun = edgeStmt.run(
        edgeId, srcId, edge.predicate, tgtId,
        JSON.stringify(edge.properties ?? {}), edge.confidence,
        edge.created_at, edge.updated_at, edge.version,
        edge.archived ? 1 : 0, resolveEventId(edge.event_id), targetNs,
        edge.source_agent ?? null,
        edge.task_id ?? null,
      );
      if (edgeRun.changes > 0) result.importedEdges++;
      affectedNodeIds.add(srcId);
      affectedNodeIds.add(tgtId);
    }

    // Pass 4: history (deduplicated by node_id + version + namespace)
    for (const h of bundle.history) {
      const nodeId = idMap.get(h.node_id) ?? h.node_id;
      if (!existsNode.get(nodeId, targetNs)) throw new Error(`Invalid export bundle: history for unknown node ${nodeId}`);
      if (historyExists.get(nodeId, h.version, targetNs)) continue;
      insertHistory.run(
        nodeId, h.version, JSON.stringify(h.properties ?? {}),
        resolveEventId(h.changed_by), targetNs, h.timestamp,
        h.source_agent ?? null,
      );
    }
  });

  txn.immediate();
  core.cache.invalidateNamespace(targetNs);
  target.stateTree.notifyExternalMutation([...affectedNodeIds]);
  return result;
}
