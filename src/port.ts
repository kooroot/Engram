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
import type { NodeRow, EdgeRow, EventRow } from './types/index.js';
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

export function exportNamespace(core: EngramCore, opts: ExportOptions = {}): ExportBundle {
  const ns = core.config.namespace;
  const includeArchived = opts.includeArchived ?? true;
  const includeEvents = opts.includeEvents ?? true;
  const includeHistory = opts.includeHistory ?? true;

  const nodeRows = core.db
    .prepare(
      includeArchived
        ? 'SELECT * FROM nodes WHERE namespace = ? ORDER BY created_at'
        : 'SELECT * FROM nodes WHERE namespace = ? AND archived = 0 ORDER BY created_at'
    )
    .all(ns) as NodeRow[];

  const includedNodeIds = new Set(nodeRows.map(row => row.id));

  const edgeRows = (core.db
    .prepare(
      includeArchived
        ? 'SELECT * FROM edges WHERE namespace = ? ORDER BY created_at'
        : 'SELECT * FROM edges WHERE namespace = ? AND archived = 0 ORDER BY created_at'
    )
    .all(ns) as EdgeRow[]).filter(
      row => includedNodeIds.has(row.source_id) && includedNodeIds.has(row.target_id)
    );

  const eventRows = includeEvents
    ? (core.db
        .prepare('SELECT * FROM events WHERE namespace = ? ORDER BY id')
        .all(ns) as EventRow[])
    : [];

  const historyRows = includeHistory
    ? (core.db
        .prepare('SELECT * FROM node_history WHERE namespace = ? ORDER BY node_id, version')
        .all(ns) as Array<{
          node_id: string;
          version: number;
          properties: string;
          changed_by: number | null;
          timestamp: string;
          source_agent?: string | null;
        }>)
    : [];

  const filteredHistoryRows = historyRows.filter(row => includedNodeIds.has(row.node_id));

  return {
    version: EXPORT_VERSION,
    namespace: ns,
    exported_at: new Date().toISOString(),
    nodes: nodeRows.map(nodeFromRow),
    edges: edgeRows.map(edgeFromRow),
    events: eventRows.map(eventFromRow),
    history: filteredHistoryRows.map(r => ({
      node_id: r.node_id,
      version: r.version,
      properties: safeJsonParse(r.properties),
      changed_by: r.changed_by,
      timestamp: r.timestamp,
      ...(r.source_agent !== undefined ? { source_agent: r.source_agent } : {}),
    })),
  };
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
const MAX_IMPORT_ROWS = 100_000;
const idSchema = z.string().min(1).max(128);
const importBundleSchema = z.object({
  version: z.literal(EXPORT_VERSION),
  namespace: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_\-.:]+$/),
  exported_at: z.string().min(1).max(64),
  nodes: z.array(z.object({
    id: idSchema, type: z.string().min(1).max(64), name: z.string().min(1).max(512),
  }).passthrough()).max(MAX_IMPORT_ROWS),
  edges: z.array(z.object({
    id: idSchema, source_id: idSchema, target_id: idSchema,
    predicate: z.string().min(1).max(128),
  }).passthrough()).max(MAX_IMPORT_ROWS),
  events: z.array(z.object({
    id: z.number().int().positive(), timestamp: z.string().min(1).max(64),
    type: z.string().min(1).max(64), source: z.string().min(1).max(64),
    content: z.record(z.unknown()),
  }).passthrough()).max(MAX_IMPORT_ROWS),
  history: z.array(z.object({
    node_id: idSchema, version: z.number().int().positive(),
    properties: z.record(z.unknown()), timestamp: z.string().min(1).max(64),
  }).passthrough()).max(MAX_IMPORT_ROWS),
}).strict();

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
  if (!parsed.success) throw new Error(`Invalid export bundle: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`);

  const targetNs = opts.targetNamespace ?? bundle.namespace;
  const strategy = opts.conflictStrategy ?? 'skip';
  if (!VALID_IMPORT_STRATEGIES.has(strategy)) {
    throw new Error(
      `Invalid import strategy '${String(strategy)}'. Expected one of: skip, overwrite, merge, reassign`,
    );
  }
  if (!/^[a-zA-Z0-9_\-.:]+$/.test(targetNs)) {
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
  const insertEvent = core.db.prepare(`
    INSERT INTO events
      (timestamp, type, source, session_id, content, state_ref, checksum, namespace, agent_id, role, task_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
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
    const existingEvents = core.db
      .prepare(`SELECT id, timestamp, type, source, session_id, content, state_ref,
                       checksum, agent_id, role, task_id
                FROM events WHERE namespace = ? ORDER BY id ASC`)
      .all(targetNs) as Array<{
        id: number;
        timestamp: string;
        type: string;
        source: string;
        session_id: string | null;
        content: string;
        state_ref: string | null;
        checksum: string | null;
        agent_id: string | null;
        role: string | null;
        task_id: string | null;
      }>;

    let prevChecksum = existingEvents.length > 0
      ? (existingEvents[existingEvents.length - 1]!.checksum ?? '')
      : '';
    const eventSignature = (event: {
      timestamp: string; type: string; source: string; session_id?: string | null;
      content: string; state_ref?: string | null; agent_id?: string | null;
      role?: string | null; task_id?: string | null;
    }) => JSON.stringify([
      event.timestamp, event.type, event.source, event.session_id ?? null,
      event.content, event.state_ref ?? null, event.agent_id ?? null,
      event.role ?? null, event.task_id ?? null,
    ]);
    const existingEventSig = new Map<string, number[]>();
    for (const ev of existingEvents) {
      const sig = eventSignature(ev);
      const ids = existingEventSig.get(sig);
      if (ids) ids.push(ev.id);
      else existingEventSig.set(sig, [ev.id]);
    }

    const eventIdMap = new Map<number, number>();
    const consumedEventSigs = new Map<string, number>();
    for (const event of bundle.events) {
      const contentStr = JSON.stringify(event.content);
      const stateRefStr = event.state_ref ? JSON.stringify(event.state_ref) : null;
      const sig = eventSignature({
        ...event,
        content: contentStr,
        state_ref: stateRefStr,
      });
      const occurrence = consumedEventSigs.get(sig) ?? 0;
      consumedEventSigs.set(sig, occurrence + 1);
      const existingEvId = existingEventSig.get(sig)?.[occurrence];
      if (existingEvId !== undefined) {
        if (typeof event.id === 'number') eventIdMap.set(event.id, existingEvId);
        continue;
      }

      const chainedChecksum = createHash('sha256')
        .update(prevChecksum + contentStr)
        .digest('hex');

      const info = insertEvent.run(
        event.timestamp, event.type, event.source, event.session_id ?? null,
        contentStr,
        stateRefStr,
        chainedChecksum, targetNs,
        event.agent_id ?? null,
        event.role ?? null,
        event.task_id ?? null,
      );
      const newId = Number(info.lastInsertRowid);
      prevChecksum = chainedChecksum;
      if (typeof event.id === 'number') {
        eventIdMap.set(event.id, newId);
      }
      result.importedEvents++;
    }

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
  core.stateTree.notifyExternalMutation([...affectedNodeIds]);
  return result;
}
