import type { DbAdapter, DbStatement } from './driver.js';
import { ulid } from 'ulid';
import type {
  Node,
  Edge,
  NodeRow,
  EdgeRow,
  MutationOp,
  MutationResult,
  MutationAttribution,
  LinkOp,
  LinkResult,
} from '../types/index.js';
import { nodeFromRow, edgeFromRow } from '../types/index.js';
import { safeJsonParse } from '../utils.js';
import { metrics, startTimer, safeNamespaceLabel } from '../metrics.js';
import { normalizeName, makeProbeCached, matchProbes, type MatchReason } from '../engine/dedup.js';
import { HISTORY_PRUNE_SQL } from '../engine/maintenance.js';
import { resolveScopedNodes } from '../engine/scopes.js';
import type { EventLog } from './event-log.js';

type Stmt = DbStatement;

/** Upper bound on serialized node properties JSON (storage-19: prevents unbounded merge bloat). */
const MAX_PROPERTIES_JSON_BYTES = 256 * 1024;

function serializeBoundedProperties(props: Record<string, unknown>): string {
  const json = JSON.stringify(props);
  if (Buffer.byteLength(json, 'utf8') > MAX_PROPERTIES_JSON_BYTES) {
    throw new Error(`Node properties exceed maximum serialized size (${MAX_PROPERTIES_JSON_BYTES} bytes)`);
  }
  return json;
}

/**
 * Callback invoked after a successful mutation with affected node IDs.
 * May be async — returned promises are awaited in the background (fire-and-forget).
 * Errors are logged but do not propagate.
 */
export type MutationCallback = (nodeIds: string[]) => void | Promise<void>;

export class StateTree {
  private namespace: string;

  // Node statements
  private insertNodeStmt: Stmt;
  private getNodeByIdStmt: Stmt;
  private getNodeByNameStmt: Stmt;
  private getNodesByTypeStmt: Stmt;
  private updateNodeStmt: Stmt;
  private deleteNodeStmt: Stmt;
  private searchNodesByNameStmt: Stmt;
  private searchAllNodesStmt: Stmt;

  // Edge statements
  private insertEdgeStmt: Stmt;
  private getEdgeByIdStmt: Stmt;
  private getEdgeByTripletStmt: Stmt;
  private getEdgesBySourceStmt: Stmt;
  private getEdgesByTargetStmt: Stmt;
  private updateEdgeStmt: Stmt;
  private deleteEdgeByIdStmt: Stmt;
  private deleteEdgeByTripletStmt: Stmt;

  // History statements
  private insertHistoryStmt: Stmt;
  private pruneHistoryStmt: Stmt;

  // Dedup scan statement (narrow: id + name only). The create-path scan used
  // to SELECT * every same-type row — hydrating each row's properties/summary
  // TEXT just to compare names made the scan O(N × row-size) per create op.
  private dedupScanNamesStmt: Stmt;

  // Post-commit linkage / merge statements. Hoisted to the constructor: shared
  // by mutate/link/mergeNodes, which formerly re-prepared them per call or even
  // inside the per-edge re-point loops.
  private updateNodeEventRefStmt: Stmt;
  private updateHistoryChangedByStmt: Stmt;
  private updateEdgeEventRefStmt: Stmt;
  private repointEdgeSourceStmt: Stmt;
  private repointEdgeTargetStmt: Stmt;
  private archiveNodeStmt: Stmt;

  // Post-mutation callbacks
  private onMutateCallbacks: MutationCallback[] = [];
  private pendingCallbacks: Set<Promise<void>> = new Set();

  constructor(
    private db: DbAdapter,
    private eventLog: EventLog,
    namespace: string = 'default',
    /** Per-node node_history retention cap (newest N + original v1). 0 = unlimited
     *  (the default for direct construction / tests). Production passes
     *  config.maintenance.historyKeepVersions from createEngramCore. */
    private historyKeepVersions: number = 0,
  ) {
    this.namespace = namespace;

    // -- Nodes --
    this.insertNodeStmt = db.prepare(`
      INSERT INTO nodes (id, type, name, properties, summary, confidence, created_at, updated_at, event_id, namespace, source_agent, task_id)
      VALUES (@id, @type, @name, @properties, @summary, @confidence,
              strftime('%Y-%m-%dT%H:%M:%f','now'), strftime('%Y-%m-%dT%H:%M:%f','now'), @event_id, @namespace, @source_agent, @task_id)
    `);

    this.getNodeByIdStmt = db.prepare('SELECT * FROM nodes WHERE id = ? AND namespace = ?');
    this.getNodeByNameStmt = db.prepare('SELECT * FROM nodes WHERE name = ? AND namespace = ? AND archived = 0 LIMIT 1');
    this.getNodesByTypeStmt = db.prepare('SELECT * FROM nodes WHERE type = ? AND namespace = ? AND archived = 0 LIMIT ?');
    this.searchNodesByNameStmt = db.prepare(
      'SELECT * FROM nodes WHERE name = ? AND type = ? AND namespace = ? AND archived = 0 LIMIT 1'
    );
    this.searchAllNodesStmt = db.prepare(
      'SELECT * FROM nodes WHERE namespace = ? AND archived = 0 LIMIT ?'
    );

    this.updateNodeStmt = db.prepare(`
      UPDATE nodes SET
        name = @name,
        properties = @properties,
        summary = @summary,
        confidence = @confidence,
        updated_at = strftime('%Y-%m-%dT%H:%M:%f','now'),
        version = version + 1,
        event_id = @event_id,
        source_agent = COALESCE(@source_agent, source_agent),
        task_id = COALESCE(@task_id, task_id)
      WHERE id = @id AND namespace = @namespace
    `);

    this.deleteNodeStmt = db.prepare('DELETE FROM nodes WHERE id = ? AND namespace = ?');

    // -- Edges --
    this.insertEdgeStmt = db.prepare(`
      INSERT INTO edges (id, source_id, predicate, target_id, properties, confidence, created_at, updated_at, event_id, namespace, source_agent, task_id)
      VALUES (@id, @source_id, @predicate, @target_id, @properties, @confidence,
              strftime('%Y-%m-%dT%H:%M:%f','now'), strftime('%Y-%m-%dT%H:%M:%f','now'), @event_id, @namespace, @source_agent, @task_id)
    `);

    this.getEdgeByIdStmt = db.prepare('SELECT * FROM edges WHERE id = ? AND namespace = ?');
    this.getEdgeByTripletStmt = db.prepare(
      'SELECT * FROM edges WHERE source_id = ? AND predicate = ? AND target_id = ? AND namespace = ?'
    );
    this.getEdgesBySourceStmt = db.prepare(
      'SELECT * FROM edges WHERE source_id = ? AND namespace = ? AND archived = 0'
    );
    this.getEdgesByTargetStmt = db.prepare(
      'SELECT * FROM edges WHERE target_id = ? AND namespace = ? AND archived = 0'
    );

    this.updateEdgeStmt = db.prepare(`
      UPDATE edges SET
        properties = @properties,
        confidence = @confidence,
        updated_at = strftime('%Y-%m-%dT%H:%M:%f','now'),
        version = version + 1,
        event_id = @event_id,
        source_agent = COALESCE(@source_agent, source_agent),
        task_id = COALESCE(@task_id, task_id)
      WHERE id = @id AND namespace = @namespace
    `);

    this.deleteEdgeByIdStmt = db.prepare('DELETE FROM edges WHERE id = ? AND namespace = ?');
    this.deleteEdgeByTripletStmt = db.prepare(
      'DELETE FROM edges WHERE source_id = ? AND predicate = ? AND target_id = ? AND namespace = ?'
    );

    // -- Dedup scan (create path) --
    this.dedupScanNamesStmt = db.prepare(
      'SELECT id, name FROM nodes WHERE type = ? AND namespace = ? AND archived = 0'
    );

    // -- History --
    this.insertHistoryStmt = db.prepare(`
      INSERT INTO node_history (node_id, version, properties, changed_by, namespace, source_agent)
      VALUES (@node_id, @version, @properties, @changed_by, @namespace, @source_agent)
    `);

    // History retention (write-time cap). Shares HISTORY_PRUNE_SQL with the
    // retroactive maintenance pass so semantics can't drift. The just-inserted
    // snapshot always carries the highest version, so it is never pruned and the
    // post-commit changed_by back-fill (which targets fresh rowids) is unaffected.
    // No-op when historyKeepVersions <= 0 (see pruneHistory()).
    this.pruneHistoryStmt = db.prepare(HISTORY_PRUNE_SQL);

    // -- Post-commit linkage / merge (hoisted) --
    this.updateNodeEventRefStmt = db.prepare(
      'UPDATE nodes SET event_id = ? WHERE id = ? AND namespace = ?'
    );
    this.updateHistoryChangedByStmt = db.prepare(
      'UPDATE node_history SET changed_by = ? WHERE id = ?'
    );
    this.updateEdgeEventRefStmt = db.prepare(
      'UPDATE edges SET event_id = ? WHERE id = ? AND namespace = ?'
    );
    this.repointEdgeSourceStmt = db.prepare(
      'UPDATE edges SET source_id = ? WHERE id = ? AND namespace = ?'
    );
    this.repointEdgeTargetStmt = db.prepare(
      'UPDATE edges SET target_id = ? WHERE id = ? AND namespace = ?'
    );
    this.archiveNodeStmt = db.prepare(
      "UPDATE nodes SET archived = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%f','now') WHERE id = ? AND namespace = ?"
    );
  }

  /**
   * Prune a node's version history to keep-last-N + the original (v1).
   * Bounds unbounded node_history growth. No-op when retention is disabled
   * (historyKeepVersions <= 0). MUST be called inside the caller's transaction
   * so it is atomic with the snapshot insert.
   */
  private pruneHistory(nodeId: string): void {
    if (this.historyKeepVersions <= 0) return;
    this.pruneHistoryStmt.run({
      node_id: nodeId,
      ns: this.namespace,
      keepN: this.historyKeepVersions,
    });
  }

  /** Returns the namespace this instance operates on */
  get ns(): string {
    return this.namespace;
  }

  /** Register a callback to be invoked after successful mutations */
  onMutate(callback: MutationCallback): void {
    this.onMutateCallbacks.push(callback);
  }

  // ─── Node Operations ─────────────────────────────────────────

  getNode(id: string): Node | null {
    const row = this.getNodeByIdStmt.get(id, this.namespace) as NodeRow | undefined;
    return row ? nodeFromRow(row) : null;
  }

  getNodeByName(name: string, type?: string): Node | null {
    return this.getNodeByNameInScopes(name, [this.namespace], type);
  }

  getNodesByType(type: string, limit: number = 100): Node[] {
    const rows = this.getNodesByTypeStmt.all(type, this.namespace, limit) as NodeRow[];
    return rows.map(nodeFromRow);
  }

  searchAllNodes(limit: number = 100): Node[] {
    const rows = this.searchAllNodesStmt.all(this.namespace, limit) as NodeRow[];
    return rows.map(nodeFromRow);
  }

  /**
   * FTS5-backed full-text search across node name, type, summary, and properties.
   * Orders by BM25 relevance. Scoped to this namespace.
   *
   * Query syntax supports FTS5 operators: `AND`, `OR`, `NOT`, phrase `"..."`, prefix `foo*`.
   * Plain words are treated as AND by default.
   */
  searchFts(query: string, limit: number = 50): Node[] {
    // FTS5 tokenizes and matches across all indexed columns
    const rows = this.db.prepare(`
      SELECT n.* FROM nodes_fts f
      INNER JOIN nodes n ON n.id = f.id
      WHERE f.nodes_fts MATCH ? AND f.namespace = ?
        AND n.archived = 0
      ORDER BY rank
      LIMIT ?
    `).all(query, this.namespace, limit) as NodeRow[];
    return rows.map(nodeFromRow);
  }

  // ─── Batch reads (read-path expansion) ───────────────────────

  /**
   * Hydrate many nodes by id in a single query (namespace-scoped, active only).
   * Order is not guaranteed. Used by the get_context batched expansion to avoid
   * a per-neighbor point query (the former N+1). Prepared per call because the
   * IN-list arity varies; re-preparing costs ~10µs (better-sqlite3 does NOT
   * cache statements by SQL string), which is noise on this path.
   */
  getNodesByIds(ids: string[], includeArchived: boolean = false): Node[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const archivedFilter = includeArchived ? '' : ' AND archived = 0';
    const rows = this.db.prepare(
      `SELECT * FROM nodes WHERE id IN (${placeholders}) AND namespace = ?${archivedFilter}`
    ).all(...ids, this.namespace) as NodeRow[];
    return rows.map(nodeFromRow);
  }

  /**
   * Fetch active edges touching any of `ids` (as source OR target) in a
   * single query (namespace-scoped, active only). The set-wise analogue of
   * getEdgesFrom + getEdgesTo, used by expandNeighborhood() and the batched
   * BFS in traverseGraph().
   *
   * `perAnchorDirLimit` caps how many edges are returned PER (anchor,
   * direction), keeping the highest-confidence / most-recent ones — the same
   * ordering buildContext renders with, so a hub node's context block is
   * unchanged while the fetch stops hydrating thousands of rows it would
   * discard. Uncapped fetch (traversal) passes nothing.
   */
  getEdgesForNodes(ids: string[], perAnchorDirLimit?: number): Edge[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');

    if (!perAnchorDirLimit || perAnchorDirLimit <= 0) {
      const rows = this.db.prepare(
        `SELECT * FROM edges WHERE namespace = ? AND archived = 0
           AND (source_id IN (${placeholders}) OR target_id IN (${placeholders}))`
      ).all(this.namespace, ...ids, ...ids) as EdgeRow[];
      return rows.map(edgeFromRow);
    }

    // Window-ranked fetch: rank per (anchor, direction) so the top-N outgoing
    // AND top-N incoming of every anchor survive independently. Explicit
    // column list because edgeFromRow spreads the row (rn must not leak).
    const rows = this.db.prepare(
      `SELECT id, source_id, predicate, target_id, properties, confidence,
              created_at, updated_at, version, archived, event_id, namespace,
              source_agent, task_id
       FROM (
         SELECT e.*, ROW_NUMBER() OVER (
           PARTITION BY
             CASE WHEN e.source_id IN (${placeholders}) THEN e.source_id ELSE e.target_id END,
             CASE WHEN e.source_id IN (${placeholders}) THEN 0 ELSE 1 END
           ORDER BY e.confidence DESC, e.updated_at DESC
         ) AS rn
         FROM edges e
         WHERE e.namespace = ? AND e.archived = 0
           AND (e.source_id IN (${placeholders}) OR e.target_id IN (${placeholders}))
       ) WHERE rn <= ?`
    ).all(...ids, ...ids, this.namespace, ...ids, ...ids, perAnchorDirLimit) as EdgeRow[];
    return rows.map(edgeFromRow);
  }

  // ─── Multi-Scope Reads (v2 §3.3) ─────────────────────────────

  private isSingleDefaultScope(scopes: readonly string[]): boolean {
    return scopes.length === 1 && scopes[0] === this.namespace;
  }

  private scopeWhere(scopes: readonly string[], col: string = 'namespace'): { clause: string; params: string[] } {
    if (scopes.includes('*')) return { clause: '1=1', params: [] };
    const placeholders = scopes.map(() => '?').join(',');
    return { clause: `${col} IN (${placeholders})`, params: [...scopes] };
  }

  getNodeInScopes(id: string, scopes: readonly string[]): Node | null {
    if (scopes.length === 0) return null;
    if (this.isSingleDefaultScope(scopes)) return this.getNode(id);
    const { clause, params } = this.scopeWhere(scopes);
    const row = this.db.prepare(`SELECT * FROM nodes WHERE id = ? AND ${clause}`).get(id, ...params) as NodeRow | undefined;
    return row ? nodeFromRow(row) : null;
  }

  getNodeByNameInScopes(name: string, scopes: readonly string[], type?: string): Node | null {
    if (scopes.length === 0) return null;
    // Common single-namespace hits use the existing (namespace, name) index.
    // Across scopes, a normalized match can outrank a literal match.
    if (this.isSingleDefaultScope(scopes)) {
      const row = (type === undefined
        ? this.getNodeByNameStmt.get(name, this.namespace)
        : this.searchNodesByNameStmt.get(name, type, this.namespace)) as NodeRow | undefined;
      if (row) return nodeFromRow(row);
    }

    // SQLite NOCASE cannot reproduce Unicode NFKC. Read only IDs and names
    // within the requested scopes/type, then hydrate matching rows in one batch.
    const { clause, params } = this.scopeWhere(scopes);
    const filter = type === undefined ? '' : ' AND type = ?';
    if (type !== undefined) params.push(type);
    const candidates = this.db.prepare(
      `SELECT id, name FROM nodes WHERE ${clause} AND archived = 0${filter}`
    ).all(...params) as Pick<NodeRow, 'id' | 'name'>[];
    const key = normalizeName(name);
    const ids = candidates.filter(row => normalizeName(row.name) === key).map(row => row.id);
    const nodes = this.getNodesByIdsInScopes(ids, scopes);
    return resolveScopedNodes(nodes)[0] ?? null;
  }

  getNodesByTypeInScopes(type: string, scopes: readonly string[], limit: number = 100): Node[] {
    if (scopes.length === 0) return [];
    if (this.isSingleDefaultScope(scopes)) return this.getNodesByType(type, limit);
    const { clause, params } = this.scopeWhere(scopes);
    const rows = this.db.prepare(
      `SELECT * FROM nodes WHERE type = ? AND ${clause} AND archived = 0 ORDER BY confidence DESC, updated_at DESC LIMIT ?`
    ).all(type, ...params, limit * Math.max(1, scopes.length)) as NodeRow[];
    return resolveScopedNodes(rows.map(nodeFromRow)).slice(0, limit);
  }

  searchAllNodesInScopes(scopes: readonly string[], limit: number = 100): Node[] {
    if (scopes.length === 0) return [];
    if (this.isSingleDefaultScope(scopes)) return this.searchAllNodes(limit);
    const { clause, params } = this.scopeWhere(scopes);
    const rows = this.db.prepare(
      `SELECT * FROM nodes WHERE ${clause} AND archived = 0 ORDER BY confidence DESC, updated_at DESC LIMIT ?`
    ).all(...params, limit * Math.max(1, scopes.length)) as NodeRow[];
    return resolveScopedNodes(rows.map(nodeFromRow)).slice(0, limit);
  }

  searchFtsInScopes(query: string, scopes: readonly string[], limit: number = 50): Node[] {
    if (scopes.length === 0) return [];
    if (this.isSingleDefaultScope(scopes)) return this.searchFts(query, limit);
    const { clause, params } = this.scopeWhere(scopes, 'f.namespace');
    const rows = this.db.prepare(`
      SELECT n.* FROM nodes_fts f
      INNER JOIN nodes n ON n.id = f.id
      WHERE f.nodes_fts MATCH ? AND ${clause}
        AND n.archived = 0
      ORDER BY rank
      LIMIT ?
    `).all(query, ...params, limit * Math.max(1, scopes.length)) as NodeRow[];
    return resolveScopedNodes(rows.map(nodeFromRow)).slice(0, limit);
  }

  getNodesByIdsInScopes(ids: string[], scopes: readonly string[], includeArchived: boolean = false): Node[] {
    if (ids.length === 0 || scopes.length === 0) return [];
    if (this.isSingleDefaultScope(scopes)) return this.getNodesByIds(ids, includeArchived);
    const placeholders = ids.map(() => '?').join(',');
    const { clause, params } = this.scopeWhere(scopes);
    const archivedFilter = includeArchived ? '' : ' AND archived = 0';
    const rows = this.db.prepare(
      `SELECT * FROM nodes WHERE id IN (${placeholders}) AND ${clause}${archivedFilter}`
    ).all(...ids, ...params) as NodeRow[];
    return rows.map(nodeFromRow);
  }

  getEdgesForNodesInScopes(ids: string[], scopes: readonly string[], perAnchorDirLimit?: number): Edge[] {
    if (ids.length === 0 || scopes.length === 0) return [];
    if (this.isSingleDefaultScope(scopes)) return this.getEdgesForNodes(ids, perAnchorDirLimit);
    const placeholders = ids.map(() => '?').join(',');
    const { clause, params } = this.scopeWhere(scopes, 'e.namespace');

    if (!perAnchorDirLimit || perAnchorDirLimit <= 0) {
      const rows = this.db.prepare(
        `SELECT e.* FROM edges e WHERE ${clause} AND e.archived = 0
           AND (e.source_id IN (${placeholders}) OR e.target_id IN (${placeholders}))`
      ).all(...params, ...ids, ...ids) as EdgeRow[];
      return rows.map(edgeFromRow);
    }

    const rows = this.db.prepare(
      `SELECT id, source_id, predicate, target_id, properties, confidence,
              created_at, updated_at, version, archived, event_id, namespace,
              source_agent, task_id
       FROM (
         SELECT e.*, ROW_NUMBER() OVER (
           PARTITION BY
             CASE WHEN e.source_id IN (${placeholders}) THEN e.source_id ELSE e.target_id END,
             CASE WHEN e.source_id IN (${placeholders}) THEN 0 ELSE 1 END
           ORDER BY e.confidence DESC, e.updated_at DESC
         ) AS rn
         FROM edges e
         WHERE ${clause} AND e.archived = 0
           AND (e.source_id IN (${placeholders}) OR e.target_id IN (${placeholders}))
       ) WHERE rn <= ?`
    ).all(...ids, ...ids, ...params, ...ids, ...ids, perAnchorDirLimit) as EdgeRow[];
    return rows.map(edgeFromRow);
  }

  getNodesByTask(taskId: string, scopes?: readonly string[], limit: number = 100): Node[] {
    const effective = scopes && scopes.length > 0 ? scopes : [this.namespace];
    const { clause, params } = this.scopeWhere(effective);
    const rows = this.db.prepare(
      `SELECT * FROM nodes WHERE task_id = ? AND ${clause} AND archived = 0 ORDER BY updated_at DESC LIMIT ?`
    ).all(taskId, ...params, limit) as NodeRow[];
    return rows.map(nodeFromRow);
  }

  // ─── Edge Operations ─────────────────────────────────────────

  getEdge(id: string): Edge | null {
    const row = this.getEdgeByIdStmt.get(id, this.namespace) as EdgeRow | undefined;
    return row ? edgeFromRow(row) : null;
  }

  getEdgeByTriplet(sourceId: string, predicate: string, targetId: string): Edge | null {
    const row = this.getEdgeByTripletStmt.get(sourceId, predicate, targetId, this.namespace) as EdgeRow | undefined;
    return row ? edgeFromRow(row) : null;
  }

  getEdgesFrom(nodeId: string): Edge[] {
    const rows = this.getEdgesBySourceStmt.all(nodeId, this.namespace) as EdgeRow[];
    return rows.map(edgeFromRow);
  }

  getEdgesTo(nodeId: string): Edge[] {
    const rows = this.getEdgesByTargetStmt.all(nodeId, this.namespace) as EdgeRow[];
    return rows.map(edgeFromRow);
  }

  // ─── Mutation ────────────────────────────────────────────────

  mutate(
    operations: MutationOp[],
    attribution?: MutationAttribution,
  ): { results: MutationResult[]; event_id: number } {
    const sourceAgent = attribution?.source_agent ?? null;
    const role = attribution?.role ?? null;
    const taskId = attribution?.task_id ?? null;
    const stopTimer = startTimer();
    const results: MutationResult[] = [];
    const affectedNodeIds: string[] = [];
    const historyRowIds: Array<number | bigint> = []; // M8: track exact history rows to attach event_id to

    // Phase 6a — auto-dedup bookkeeping
    // Same-type candidate rows (id + name), scanned at most ONCE per type per
    // batch. A batch of K creates used to run K full same-type SELECT * scans;
    // now the first create of a type scans narrow columns and later creates
    // reuse it (rows inserted by this batch are visible via batchInserted).
    // Any update/delete op invalidates the cache: an in-batch rename or delete
    // must be seen by subsequent creates exactly as the per-op re-scan did.
    const batchCandidates = new Map<string, Array<{ id: string; name: string }>>();
    const candidatesFor = (type: string): Array<{ id: string; name: string }> => {
      let c = batchCandidates.get(type);
      if (!c) {
        c = this.dedupScanNamesStmt.all(type, this.namespace) as Array<{ id: string; name: string }>;
        batchCandidates.set(type, c);
      }
      return c;
    };
    // Tracks nodes created THIS batch so a later op in the same mutate() call can dedup into them.
    // Without this, `mutate([create A, create A])` would silently insert two rows before the txn commits.
    const batchInserted: Array<{ id: string; type: string; name: string; version: number }> = [];
    // Merge outcomes to append to the event log so the audit trail distinguishes
    // "agent asked for create, got a new node" from "agent asked for create, got silently merged".
    const autoMerges: Array<{
      requested_name: string;
      merged_into_id: string;
      matched_by: 'exact' | 'substring' | 'jaccard';
    }> = [];
    // Captured inside the transaction (the event is appended atomically now).
    let eventId = 0;

    // Phase 6c — IMMEDIATE transaction closes the concurrent-write race.
    // Default DEFERRED txns acquire the write lock lazily (on first write),
    // so two processes could both SELECT, both see no match, then both INSERT.
    // IMMEDIATE takes the RESERVED lock upfront, serializing mutate() calls
    // across all connections to this DB file. Dedup's SELECT → INSERT path
    // is now atomic with respect to other writers.
    const mutationTxn = this.db.transaction(() => {
      for (const op of operations) {
        switch (op.op) {
          case 'create': {
            // Auto-dedup: same-type scan for a normalized-name match before insert.
            // Phase 6a — agents can't be trusted to always query before creating,
            // so engram enforces "one concept, one node" here. Scans both the DB
            // AND this batch's accumulated inserts (so intra-batch duplicates also merge).
            // The incoming name is probed once; existing names hit the memoized
            // probe cache, so steady-state cost per candidate is a string compare
            // instead of normalize+tokenize regex work per row.
            const incomingProbe = makeProbeCached(op.name);
            const exactOnly = op.type === 'rule' || op.type === 'preference';

            type BestCand = { id: string; reason: MatchReason; score: number };
            let bestCand: BestCand | null = null;
            const pickBetter = (current: BestCand | null, id: string, name: string): BestCand | null => {
              const m = matchProbes(incomingProbe, makeProbeCached(name));
              if (!m) return current;
              if (exactOnly && m.reason !== 'exact') return current;
              // At create-time, require exact match or high similarity (>= 0.65)
              // so distinct concepts with partial token overlap don't silently clobber each other.
              if (m.reason !== 'exact' && m.score < 0.65) return current;
              if (
                !current
                || (m.reason === 'exact' && current.reason !== 'exact')
                || (m.reason === current.reason && m.score > current.score)
              ) {
                return { id, reason: m.reason, score: m.score };
              }
              return current;
            };

            for (const cand of candidatesFor(op.type)) {
              bestCand = pickBetter(bestCand, cand.id, cand.name);
              if (bestCand?.reason === 'exact') break;
            }
            // Batch-internal scan: a same-batch earlier create of the same concept
            // hasn't been committed yet when its type's candidate list was cached.
            if (bestCand?.reason !== 'exact') {
              for (const pending of batchInserted) {
                if (pending.type !== op.type) continue;
                bestCand = pickBetter(bestCand, pending.id, pending.name);
                if (bestCand?.reason === 'exact') break;
              }
            }

            let dedupMatch: { row: NodeRow; reason: MatchReason } | null = null;
            if (bestCand) {
              const row = this.getNodeByIdStmt.get(bestCand.id, this.namespace) as NodeRow | undefined;
              if (row) dedupMatch = { row, reason: bestCand.reason };
            }

            if (dedupMatch) {
              const existing = dedupMatch.row;
              const histResult = this.insertHistoryStmt.run({
                node_id: existing.id,
                version: existing.version,
                properties: existing.properties,
                changed_by: null,
                namespace: this.namespace,
                source_agent: sourceAgent,
              });
              historyRowIds.push(histResult.lastInsertRowid);
              this.pruneHistory(existing.id);

              // Merge policy (auto-merge at create-time) — INCOMING WINS on
              // conflict. This is "update" semantic: the agent just asked for
              // a create with these properties, treat it like update-or-insert.
              // Contrast with StateTree.mergeNodes (retro consolidation) which
              // uses "TARGET WINS" — the operator explicitly picked a canonical
              // node and wants its data preserved. Two different operations,
              // two different policies, both intentional. See ARCHITECTURE
              // if you're tempted to "align" them.
              const currentProps = safeJsonParse(existing.properties);
              const mergedProps = { ...currentProps, ...(op.properties ?? {}) };
              const mergedConfidence = Math.max(existing.confidence ?? 0, op.confidence ?? 0);

              this.updateNodeStmt.run({
                id: existing.id,
                name: existing.name, // keep canonical existing name
                properties: serializeBoundedProperties(mergedProps),
                summary: op.summary ?? existing.summary,
                confidence: mergedConfidence,
                event_id: null,
                namespace: this.namespace,
                source_agent: sourceAgent,
                task_id: taskId,
              });

              const newVersion = existing.version + 1;
              const mergedResult: MutationResult = {
                op: 'update',
                node_id: existing.id,
                version: newVersion,
                auto_merged: true,
                matched_by: dedupMatch.reason,
                ...(op.name !== existing.name ? { requested_name: op.name } : {}),
              };
              results.push(mergedResult);
              affectedNodeIds.push(existing.id);
              autoMerges.push({
                requested_name: op.name,
                merged_into_id: existing.id,
                matched_by: dedupMatch.reason,
              });
              // Keep batch-internal view consistent if this existing row was itself
              // inserted earlier in the same batch.
              const batchIdx = batchInserted.findIndex(p => p.id === existing.id);
              if (batchIdx >= 0) batchInserted[batchIdx]!.version = newVersion;
              break;
            }

            // No dedup match → normal create
            const id = ulid();
            this.insertNodeStmt.run({
              id,
              type: op.type,
              name: op.name,
              properties: serializeBoundedProperties(op.properties ?? {}),
              summary: op.summary ?? null,
              confidence: op.confidence ?? 1.0,
              event_id: null,
              namespace: this.namespace,
              source_agent: sourceAgent,
              task_id: taskId,
            });
            results.push({ op: 'create', node_id: id, version: 1 });
            affectedNodeIds.push(id);
            batchInserted.push({ id, type: op.type, name: op.name, version: 1 });
            break;
          }
          case 'update': {
            // An update can rename a node — drop cached candidate lists so a
            // later create in this batch re-scans and sees the new name (the
            // per-op scan this cache replaced always saw in-txn state).
            batchCandidates.clear();
            const existing = this.getNodeByIdStmt.get(op.node_id, this.namespace) as NodeRow | undefined;
            if (!existing) {
              throw new Error(`Node not found: ${op.node_id}`);
            }

            const histResult = this.insertHistoryStmt.run({
              node_id: existing.id,
              version: existing.version,
              properties: existing.properties,
              changed_by: null,
              namespace: this.namespace,
              source_agent: sourceAgent,
            });
            historyRowIds.push(histResult.lastInsertRowid);
            this.pruneHistory(existing.id);

            const currentProps = safeJsonParse(existing.properties);
            if (op.set) Object.assign(currentProps, op.set);
            if (op.unset) for (const key of op.unset) delete currentProps[key];

            this.updateNodeStmt.run({
              id: op.node_id,
              name: op.name ?? existing.name,
              properties: serializeBoundedProperties(currentProps),
              summary: op.summary ?? existing.summary,
              confidence: op.confidence ?? existing.confidence,
              event_id: null,
              namespace: this.namespace,
              source_agent: sourceAgent,
              task_id: taskId,
            });

            results.push({ op: 'update', node_id: op.node_id, version: existing.version + 1 });
            affectedNodeIds.push(op.node_id);
            break;
          }
          case 'delete': {
            // A delete removes a dedup target — drop cached candidate lists so
            // a later create in this batch can't merge into the deleted row.
            batchCandidates.clear();
            const toDelete = this.getNodeByIdStmt.get(op.node_id, this.namespace) as NodeRow | undefined;
            if (!toDelete) {
              throw new Error(`Node not found: ${op.node_id}`);
            }
            const histResult = this.insertHistoryStmt.run({
              node_id: toDelete.id,
              version: toDelete.version,
              properties: toDelete.properties,
              changed_by: null,
              namespace: this.namespace,
              source_agent: sourceAgent,
            });
            historyRowIds.push(histResult.lastInsertRowid);
            this.pruneHistory(toDelete.id);
            this.deleteNodeStmt.run(op.node_id, this.namespace);
            results.push({ op: 'delete', node_id: op.node_id, version: toDelete.version });
            affectedNodeIds.push(op.node_id);
            break;
          }
        }
      }
      // Atomic finalize — append the event and back-fill event_id/changed_by
      // INSIDE the same transaction so committed state always carries its
      // immutable-log entry and audit linkage. (Formerly these ran as separate
      // post-commit writes: a crash between commit and append left committed
      // state with no event; a crash mid-backfill left event_id NULL forever.)
      const event = this.eventLog.append({
        type: 'mutation',
        source: 'agent',
        content: autoMerges.length > 0
          ? { operations, auto_merges: autoMerges }
          : { operations },
        state_ref: affectedNodeIds,
        agent_id: sourceAgent,
        role,
        task_id: taskId,
      });
      eventId = event.id;
      // Run unconditionally: a deleted node's id matches 0 rows here, so the
      // former per-node existence SELECT was redundant.
      for (const nodeId of affectedNodeIds) {
        this.updateNodeEventRefStmt.run(event.id, nodeId, this.namespace);
      }
      // M8: attach event_id to only THIS mutation's history rows, by exact rowid.
      for (const rowid of historyRowIds) {
        this.updateHistoryChangedByStmt.run(event.id, rowid);
      }
    });

    mutationTxn.immediate();

    this.fireCallbacks(affectedNodeIds);

    metrics.mutations.inc({ namespace: safeNamespaceLabel(this.namespace), kind: 'node' }, operations.length);
    metrics.mutationDuration.observe({ namespace: safeNamespaceLabel(this.namespace), kind: 'node' }, stopTimer());

    return { results, event_id: eventId };
  }

  link(
    operations: LinkOp[],
    attribution?: MutationAttribution,
  ): { results: LinkResult[]; event_id: number } {
    const sourceAgent = attribution?.source_agent ?? null;
    const role = attribution?.role ?? null;
    const taskId = attribution?.task_id ?? null;
    const stopTimer = startTimer();
    const results: LinkResult[] = [];
    const affectedEdgeIds: string[] = [];
    // Endpoint nodes of created/updated edges — collected during the op loop so
    // callbacks fire without the former post-commit existence re-query. Deletes
    // are intentionally excluded (matches prior behavior).
    const affectedNodeIds = new Set<string>();
    let eventId = 0;

    const linkTxn = this.db.transaction(() => {
      for (const op of operations) {
        switch (op.op) {
          case 'create': {
            // C-A3: verify source/target nodes belong to this namespace
            const src = this.getNodeByIdStmt.get(op.source_id, this.namespace) as NodeRow | undefined;
            if (!src) {
              throw new Error(
                `Cannot create edge: source node ${op.source_id} not found in namespace '${this.namespace}'`
              );
            }
            const tgt = this.getNodeByIdStmt.get(op.target_id, this.namespace) as NodeRow | undefined;
            if (!tgt) {
              throw new Error(
                `Cannot create edge: target node ${op.target_id} not found in namespace '${this.namespace}'`
              );
            }

            const existing = this.getEdgeByTripletStmt.get(
              op.source_id, op.predicate, op.target_id, this.namespace
            ) as EdgeRow | undefined;

            if (existing) {
              const currentProps = safeJsonParse(existing.properties);
              const merged = { ...currentProps, ...(op.properties ?? {}) };
              this.updateEdgeStmt.run({
                id: existing.id,
                properties: JSON.stringify(merged),
                confidence: op.confidence ?? existing.confidence,
                event_id: null,
                namespace: this.namespace,
                source_agent: sourceAgent,
                task_id: taskId,
              });
              results.push({ op: 'update', edge_id: existing.id });
              affectedEdgeIds.push(existing.id);
            } else {
              const id = ulid();
              this.insertEdgeStmt.run({
                id,
                source_id: op.source_id,
                predicate: op.predicate,
                target_id: op.target_id,
                properties: JSON.stringify(op.properties ?? {}),
                confidence: op.confidence ?? 1.0,
                event_id: null,
                namespace: this.namespace,
                source_agent: sourceAgent,
                task_id: taskId,
              });
              results.push({ op: 'create', edge_id: id });
              affectedEdgeIds.push(id);
            }
            // Both branches touch these two nodes — record for callbacks.
            affectedNodeIds.add(op.source_id);
            affectedNodeIds.add(op.target_id);
            break;
          }
          case 'update': {
            let edgeRow: EdgeRow | undefined;
            if (op.edge_id) {
              edgeRow = this.getEdgeByIdStmt.get(op.edge_id, this.namespace) as EdgeRow | undefined;
            } else if (op.source_id && op.predicate && op.target_id) {
              edgeRow = this.getEdgeByTripletStmt.get(
                op.source_id, op.predicate, op.target_id, this.namespace
              ) as EdgeRow | undefined;
            }

            if (!edgeRow) {
              throw new Error('Edge not found for update');
            }

            const currentProps = safeJsonParse(edgeRow.properties);
            const merged = { ...currentProps, ...(op.set ?? {}) };

            this.updateEdgeStmt.run({
              id: edgeRow.id,
              properties: JSON.stringify(merged),
              confidence: op.confidence ?? edgeRow.confidence,
              event_id: null,
              namespace: this.namespace,
              source_agent: sourceAgent,
              task_id: taskId,
            });
            results.push({ op: 'update', edge_id: edgeRow.id });
            affectedEdgeIds.push(edgeRow.id);
            affectedNodeIds.add(edgeRow.source_id);
            affectedNodeIds.add(edgeRow.target_id);
            break;
          }
          case 'delete': {
            if (op.edge_id) {
              const exists = this.getEdgeByIdStmt.get(op.edge_id, this.namespace) as EdgeRow | undefined;
              if (!exists) {
                results.push({ op: 'delete', edge_id: op.edge_id });
                break;
              }
              this.deleteEdgeByIdStmt.run(op.edge_id, this.namespace);
              results.push({ op: 'delete', edge_id: op.edge_id });
            } else if (op.source_id && op.predicate && op.target_id) {
              this.deleteEdgeByTripletStmt.run(op.source_id, op.predicate, op.target_id, this.namespace);
              results.push({ op: 'delete', edge_id: `${op.source_id}:${op.predicate}:${op.target_id}` });
            } else {
              throw new Error('Delete requires edge_id or complete triplet');
            }
            break;
          }
        }
      }
      // Atomic finalize — append the event + back-fill edge event_id inside the
      // same transaction (formerly post-commit writes; see mutate()).
      const event = this.eventLog.append({
        type: 'mutation',
        source: 'agent',
        content: { link_operations: operations },
        state_ref: affectedEdgeIds,
        agent_id: sourceAgent,
        role,
        task_id: taskId,
      });
      eventId = event.id;
      // Unconditional: a deleted edge's id matches 0 rows here.
      for (const edgeId of affectedEdgeIds) {
        this.updateEdgeEventRefStmt.run(event.id, edgeId, this.namespace);
      }
    });

    linkTxn.immediate();

    if (affectedNodeIds.size > 0) {
      this.fireCallbacks([...affectedNodeIds]);
    }

    metrics.mutations.inc({ namespace: safeNamespaceLabel(this.namespace), kind: 'edge' }, operations.length);
    metrics.mutationDuration.observe({ namespace: safeNamespaceLabel(this.namespace), kind: 'edge' }, stopTimer());

    return { results, event_id: eventId };
  }

  private fireCallbacks(nodeIds: string[]): void {
    this.db.afterCommit(() => this.notifyCommitted(nodeIds));
  }

  private notifyCommitted(nodeIds: string[]): void {
    for (const cb of this.onMutateCallbacks) {
      try {
        const maybePromise = cb(nodeIds);
        if (maybePromise instanceof Promise) {
          const tracked = maybePromise
            .catch(err => { console.error('[StateTree] onMutate callback error:', err); })
            .finally(() => { this.pendingCallbacks.delete(tracked); });
          this.pendingCallbacks.add(tracked);
        }
      } catch (err) {
        console.error('[StateTree] onMutate callback error:', err);
      }
    }
  }

  async drainCallbacks(): Promise<void> {
    while (this.pendingCallbacks.size > 0) {
      await Promise.allSettled([...this.pendingCallbacks]);
    }
  }

  /**
   * Merge sourceId into targetId:
   * - Re-points all edges where source_id=sourceId to source_id=targetId
   * - Re-points all edges where target_id=sourceId to target_id=targetId
   * - Merges source.properties into target.properties (target wins on conflict)
   * - Appends source.summary to target.summary if target has no summary
   * - Archives source node (keeps audit trail)
   * - Deduplicates edges that become identical after re-point
   *
   * Returns affected edge count and the merged target state.
   */
  mergeNodes(
    sourceId: string,
    targetId: string,
    attribution?: MutationAttribution,
  ): {
    target_id: string;
    merged_edges: number;
    dedup_edges: number;
  } {
    if (sourceId === targetId) {
      throw new Error('Cannot merge a node into itself');
    }
    const sourceAgent = attribution?.source_agent ?? null;
    const role = attribution?.role ?? null;
    const taskId = attribution?.task_id ?? null;

    let mergedEdges = 0;
    let dedupEdges = 0;
    let historyRowId: number | bigint = 0;

    // storage-18: read & validate source/target INSIDE BEGIN IMMEDIATE so concurrent
    // mutations cannot race with the snapshot, and refuse mismatched types or archived nodes.
    const txn = this.db.transaction(() => {
      const source = this.getNodeByIdStmt.get(sourceId, this.namespace) as NodeRow | undefined;
      const target = this.getNodeByIdStmt.get(targetId, this.namespace) as NodeRow | undefined;
      if (!source) throw new Error(`Source node not found: ${sourceId}`);
      if (!target) throw new Error(`Target node not found: ${targetId}`);
      if (source.archived) throw new Error(`Cannot merge archived source node: ${sourceId}`);
      if (target.archived) throw new Error(`Cannot merge into archived target node: ${targetId}`);
      if (source.type !== target.type) {
        throw new Error(`Cannot merge nodes of different types (${source.type} -> ${target.type})`);
      }

      // 1. Snapshot target before merge (M8: track rowid for exact attach later)
      const histResult = this.insertHistoryStmt.run({
        node_id: target.id,
        version: target.version,
        properties: target.properties,
        changed_by: null,
        namespace: this.namespace,
        source_agent: sourceAgent,
      });
      historyRowId = histResult.lastInsertRowid;
      this.pruneHistory(target.id);

      // Merge policy (retro consolidation) — TARGET WINS on key conflict.
      // The operator (or maintenance --dedup) picked target as canonical, so
      // its properties are authoritative. Source fills in keys target doesn't
      // have. Contrast with auto-merge in mutate() create branch which uses
      // "incoming wins" for standard update semantics. These are intentionally
      // different rules for two different operations.
      const sourceProps = safeJsonParse(source.properties);
      const targetProps = safeJsonParse(target.properties);
      const merged = { ...sourceProps, ...targetProps };

      const mergedSummary = target.summary ?? source.summary;

      this.updateNodeStmt.run({
        id: target.id,
        name: target.name,
        properties: serializeBoundedProperties(merged),
        summary: mergedSummary,
        confidence: target.confidence,
        event_id: null,
        namespace: this.namespace,
        source_agent: sourceAgent,
        task_id: taskId,
      });

      // 3. Re-point edges from source to target
      // Outgoing edges: source --predicate--> X becomes target --predicate--> X
      //   If target --predicate--> X already exists: delete the source edge (dedup)
      const outEdges = this.getEdgesBySourceStmt.all(source.id, this.namespace) as EdgeRow[];
      for (const e of outEdges) {
        // source --predicate--> target would re-point to target --predicate-->
        // target, a self-loop ("X related_to X" noise in every get_context for
        // X). The two merged nodes being directly linked is exactly what dedup
        // operates on, so collapse the relationship instead of materializing it.
        if (e.target_id === target.id) {
          this.deleteEdgeByIdStmt.run(e.id, this.namespace);
          dedupEdges++;
          continue;
        }
        const existing = this.getEdgeByTripletStmt.get(
          target.id, e.predicate, e.target_id, this.namespace
        ) as EdgeRow | undefined;
        if (existing && existing.id !== e.id) {
          this.deleteEdgeByIdStmt.run(e.id, this.namespace);
          dedupEdges++;
        } else {
          this.repointEdgeSourceStmt.run(target.id, e.id, this.namespace);
          mergedEdges++;
        }
      }

      // Incoming edges: X --predicate--> source becomes X --predicate--> target
      const inEdges = this.getEdgesByTargetStmt.all(source.id, this.namespace) as EdgeRow[];
      for (const e of inEdges) {
        // target --predicate--> source would re-point to target --predicate-->
        // target (self-loop). Same collapse as the outgoing case. Also catches
        // a pre-existing source self-loop, which the outgoing pass re-points to
        // have source_id = target.id and this pass then drops.
        if (e.source_id === target.id) {
          this.deleteEdgeByIdStmt.run(e.id, this.namespace);
          dedupEdges++;
          continue;
        }
        const existing = this.getEdgeByTripletStmt.get(
          e.source_id, e.predicate, target.id, this.namespace
        ) as EdgeRow | undefined;
        if (existing && existing.id !== e.id) {
          this.deleteEdgeByIdStmt.run(e.id, this.namespace);
          dedupEdges++;
        } else {
          this.repointEdgeTargetStmt.run(target.id, e.id, this.namespace);
          mergedEdges++;
        }
      }

      // 4. Archive source (keeps history, excludes from active queries)
      this.archiveNodeStmt.run(source.id, this.namespace);

      // 5. Atomic finalize — append the merge event + back-fill event_id /
      //    changed_by INSIDE the same transaction. Formerly post-commit writes
      //    that, on a crash, could leave a committed merge unlogged or its
      //    event_id/changed_by NULL forever.
      const event = this.eventLog.append({
        type: 'mutation',
        source: 'agent',
        content: {
          operation: 'merge_nodes',
          source_id: sourceId,
          target_id: targetId,
          merged_edges: mergedEdges,
          dedup_edges: dedupEdges,
        },
        state_ref: [sourceId, targetId],
        agent_id: sourceAgent,
        role,
        task_id: taskId,
      });
      this.updateNodeEventRefStmt.run(event.id, target.id, this.namespace);
      this.updateHistoryChangedByStmt.run(event.id, historyRowId);
    });

    txn.immediate();

    // Fire callbacks for both nodes (cache invalidation, re-embed)
    this.fireCallbacks([sourceId, targetId]);

    return {
      target_id: targetId,
      merged_edges: mergedEdges,
      dedup_edges: dedupEdges,
    };
  }

  /**
   * Restore an archived node to active state (storage-01 recovery path).
   * Resets `updated_at` and clears `last_decayed_at` so maintenance does not
   * immediately re-archive it, and boosts confidence above threshold if needed.
   */
  unarchiveNode(nodeId: string, minConfidence: number = 0.5): Node {
    const txn = this.db.transaction(() => {
      const existing = this.getNodeByIdStmt.get(nodeId, this.namespace) as NodeRow | undefined;
      if (!existing) throw new Error(`Node not found: ${nodeId}`);
      const nextConf = Math.max(existing.confidence, minConfidence);
      this.db.prepare(`
        UPDATE nodes
        SET archived = 0,
            confidence = ?,
            updated_at = strftime('%Y-%m-%dT%H:%M:%f','now'),
            last_decayed_at = NULL,
            version = version + 1
        WHERE id = ? AND namespace = ?
      `).run(nextConf, nodeId, this.namespace);
    });
    txn.immediate();
    this.fireCallbacks([nodeId]);
    return this.getNode(nodeId)!;
  }
}
