import type { DbAdapter } from '../db/driver.js';

export interface MaintenanceConfig {
  confidenceDecayFactor: number;
  archiveConfidenceThreshold: number;
  archiveInactiveDays: number;
  /** Min days a node must sit untouched (by updated_at) before low-confidence
   *  archiving applies. Protects freshly-created low-confidence nodes (an agent
   *  may deliberately log an uncertain fact below the threshold) from being
   *  archived on the very next maintenance cycle, before they can be reinforced
   *  or referenced. Distinct from archiveInactiveDays (the decay window). */
  archiveGraceDays: number;
  orphanGraceDays: number;
  /** Per-node cap on retained node_history snapshots (newest N + original v1). 0 disables pruning. */
  historyKeepVersions: number;
}

const DEFAULT_CONFIG: MaintenanceConfig = {
  confidenceDecayFactor: 0.95,
  archiveConfidenceThreshold: 0.3,
  archiveInactiveDays: 90,
  archiveGraceDays: 7,
  orphanGraceDays: 30,
  historyKeepVersions: 20,
};

export interface MaintenanceReport {
  decayed: number;
  archived: number;
  orphansDetected: number;
}

/**
 * Per-node history-pruning DELETE, shared by the write-time cap (StateTree)
 * and the retroactive compaction pass (runHistoryCompaction) so their semantics
 * can never drift. Keeps the newest @keepN snapshots (by version) for one node
 * PLUS its original (MIN(version), i.e. v1). Bind params: @node_id, @ns, @keepN.
 * Call sites must skip execution when @keepN <= 0.
 */
export const HISTORY_PRUNE_SQL = `
  DELETE FROM node_history INDEXED BY idx_node_history_node
  WHERE node_id = @node_id AND namespace = @ns
    AND id NOT IN (
      SELECT id FROM node_history
      WHERE node_id = @node_id AND namespace = @ns
      ORDER BY version DESC LIMIT @keepN
    )
    AND version <> (
      SELECT MIN(version) FROM node_history
      WHERE node_id = @node_id AND namespace = @ns
    )
`;
// ^ INDEXED BY pins the outer DELETE to the (node_id, version) index. Without
// stats (a DB that has never been ANALYZEd) the planner was observed picking
// idx_node_history_namespace — a scan of the ENTIRE namespace's history on
// every update/delete/auto-merge. The subqueries already resolve via the same
// index; this makes the whole prune O(log H + keepN) deterministically.

/** Sentinel thrown to roll back the dry-run transaction (identity-checked). */
const DRY_RUN_ABORT = new Error('history-compaction dry-run rollback');

/**
 * Retroactively compact node_history across a namespace: prune every node's
 * snapshots to keep-last-N + original v1. Use to one-shot already-bloated nodes
 * (the write-time cap only bounds NEW snapshots). Non-destructive to current
 * state — node_history is audit/display only. Runs in a single transaction.
 * When `dryRun` is true, performs the prune in a transaction that is rolled back,
 * so the returned count reflects what WOULD be removed without persisting it.
 */
export function runHistoryCompaction(
  db: DbAdapter,
  namespace: string = 'default',
  keepVersions: number,
  dryRun: boolean = false,
): { historyPruned: number } {
  if (keepVersions <= 0) return { historyPruned: 0 };

  // Pre-filter to nodes that can actually have prunable snapshots. A node with
  // <= keepVersions+1 snapshots deletes nothing: HISTORY_PRUNE_SQL keeps the
  // newest keepVersions rows and additionally protects MIN(version), so for
  // keepVersions+1 rows the single non-kept row IS the min and is protected ->
  // a guaranteed no-op DELETE. Skipping those (HAVING COUNT(*) > keepVersions+1)
  // leaves historyPruned and the resulting history byte-identical while avoiding
  // one correlated-subquery DELETE per under-cap node — the steady-state shape,
  // since the write-time cap settles every mutated node at exactly keepN+1.
  const nodeIds = db
    .prepare(
      'SELECT node_id FROM node_history WHERE namespace = ? GROUP BY node_id HAVING COUNT(*) > ?'
    )
    .all(namespace, keepVersions + 1) as Array<{ node_id: string }>;

  const pruneStmt = db.prepare(HISTORY_PRUNE_SQL);
  let historyPruned = 0;
  const txn = db.transaction(() => {
    for (const { node_id } of nodeIds) {
      const res = pruneStmt.run({ node_id, ns: namespace, keepN: keepVersions });
      historyPruned += res.changes;
    }
    if (dryRun) throw DRY_RUN_ABORT; // roll back — count only
  });
  try {
    txn();
  } catch (err) {
    if (err !== DRY_RUN_ABORT) throw err;
  }
  return { historyPruned };
}

/**
 * Reads never modify retention timestamps. A live relationship protects both
 * endpoints. Archived edges, archived neighbors and self-links do not count.
 * Keep the preview and write on the same SQL plan and fixed evaluation time.
 */
export function runMaintenance(
  db: DbAdapter,
  namespace: string = 'default',
  config: Partial<MaintenanceConfig> = {},
  dryRun: boolean = false,
): MaintenanceReport {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const params = {
    ns: namespace, now: new Date().toISOString(),
    factor: cfg.confidenceDecayFactor, threshold: cfg.archiveConfidenceThreshold,
    inactive: cfg.archiveInactiveDays, grace: cfg.archiveGraceDays, orphan: cfg.orphanGraceDays,
  };
  const plan = `
    WITH candidates AS (
      SELECT n.id, n.type, n.confidence, julianday(@now) - julianday(n.updated_at) AS age,
        (n.confidence > @threshold
         AND julianday(@now) >= julianday(n.updated_at) + @inactive + 1
         AND (n.last_decayed_at IS NULL OR julianday(@now) >= julianday(n.last_decayed_at) + 1)
        ) AS decay
      FROM nodes n
      WHERE n.namespace = @ns AND n.archived = 0
        AND n.type NOT IN ('rule', 'preference', 'project', 'decision')
        AND NOT EXISTS (
          SELECT 1 FROM edges e JOIN nodes peer ON peer.id = e.target_id
          WHERE e.source_id = n.id AND e.namespace = @ns AND e.archived = 0
            AND peer.namespace = @ns AND peer.archived = 0 AND peer.id <> n.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM edges e JOIN nodes peer ON peer.id = e.source_id
          WHERE e.target_id = n.id AND e.namespace = @ns AND e.archived = 0
            AND peer.namespace = @ns AND peer.archived = 0 AND peer.id <> n.id
        )
    ), scored AS (
      SELECT *, CASE WHEN decay THEN confidence * @factor ELSE confidence END AS score
      FROM candidates
    ), actions AS (
      SELECT id, score, decay, (score < @threshold AND age > @grace) AS low,
             (type <> 'concept' AND age > @orphan) AS orphan
      FROM scored
    )`;
  const execute = db.transaction(() => {
    const report = db.prepare(`${plan}
      SELECT count(*) FILTER (WHERE decay) AS decayed,
             count(*) FILTER (WHERE low OR orphan) AS archived,
             count(*) FILTER (WHERE orphan AND NOT low) AS orphansDetected
      FROM actions`).get(params) as MaintenanceReport;
    if (!dryRun && (report.decayed || report.archived)) {
      db.prepare(`${plan}
        UPDATE nodes SET confidence = a.score, archived = a.low OR a.orphan,
          last_decayed_at = CASE WHEN a.decay THEN @now ELSE last_decayed_at END
        FROM actions a WHERE nodes.id = a.id AND (a.decay OR a.low OR a.orphan)
      `).run(params);
    }
    return report;
  });
  return dryRun ? execute() : execute.immediate();
}

/** Get counts of active vs archived nodes (scoped to namespace) */
export function getStateStats(
  db: DbAdapter,
  namespace: string = 'default',
): {
  activeNodes: number;
  archivedNodes: number;
  activeEdges: number;
  totalEvents: number;
} {
  const nodeStats = db.prepare(`
    SELECT
      SUM(CASE WHEN archived = 0 THEN 1 ELSE 0 END) as active,
      SUM(CASE WHEN archived = 1 THEN 1 ELSE 0 END) as archived
    FROM nodes WHERE namespace = ?
  `).get(namespace) as { active: number | null; archived: number | null };

  const edgeCount = db.prepare(
    'SELECT COUNT(*) as count FROM edges WHERE namespace = ? AND archived = 0'
  ).get(namespace) as { count: number };

  const eventCount = db.prepare(
    'SELECT COUNT(*) as count FROM events WHERE namespace = ?'
  ).get(namespace) as { count: number };

  return {
    activeNodes: nodeStats.active ?? 0,
    archivedNodes: nodeStats.archived ?? 0,
    activeEdges: edgeCount.count,
    totalEvents: eventCount.count,
  };
}
