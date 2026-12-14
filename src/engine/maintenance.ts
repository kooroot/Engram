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
 * Run maintenance tasks on the state tree (scoped to a namespace):
 * - Confidence decay for stale nodes
 * - Archive low-confidence / inactive nodes
 * - Detect orphan nodes (no edges, not rule/concept)
 */
export function runMaintenance(
  db: DbAdapter,
  namespace: string = 'default',
  config: Partial<MaintenanceConfig> = {},
  dryRun: boolean = false,
): MaintenanceReport {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const report: MaintenanceReport = { decayed: 0, archived: 0, orphansDetected: 0 };

  // M4 + P5 + storage-01: Proportional, IDEMPOTENT, cliff-free confidence decay.
  //
  // A node enjoys `archiveInactiveDays` of full confidence after its last update.
  // Once past that inactivity threshold, decay accrues ONLY for days PAST the
  // threshold (anchor = MAX(updated_at + inactiveDays, last_decayed_at)) — never
  // charging the full 90-day grace period in one cliff drop (0.95^90 ≈ 0.0099).
  // Re-running the same day advances `last_decayed_at` to now so exponent = 0.
  const decayExponentExpr = `
    CAST(julianday('now')
         - MAX(julianday(updated_at) + @inactiveDays, julianday(IFNULL(last_decayed_at, updated_at)))
         AS INTEGER)
  `;

  if (dryRun) {
    const wouldDecay = db.prepare(`
      SELECT id, confidence, updated_at, ${decayExponentExpr} AS exp
      FROM nodes
      WHERE namespace = @ns
        AND archived = 0
        AND type NOT IN ('rule', 'preference')
        AND updated_at < strftime('%Y-%m-%dT%H:%M:%f','now', @daysAgo)
        AND ${decayExponentExpr} >= 1
        AND confidence > @threshold
    `).all({
      ns: namespace,
      inactiveDays: cfg.archiveInactiveDays,
      daysAgo: `-${cfg.archiveInactiveDays} days`,
      threshold: cfg.archiveConfidenceThreshold,
    }) as Array<{ id: string; confidence: number; updated_at: string; exp: number }>;

    report.decayed = wouldDecay.length;

    const graceCutoffRow = db.prepare(
      "SELECT strftime('%Y-%m-%dT%H:%M:%f','now', @graceAgo) AS cutoff",
    ).get({ graceAgo: `-${cfg.archiveGraceDays} days` }) as { cutoff: string };
    const graceCutoff = graceCutoffRow.cutoff;

    const archivedIds = new Set<string>();
    // Nodes already below threshold and past grace window
    const alreadyLow = db.prepare(`
      SELECT id FROM nodes
      WHERE namespace = @ns
        AND archived = 0
        AND type NOT IN ('rule', 'preference')
        AND confidence < @threshold
        AND updated_at < strftime('%Y-%m-%dT%H:%M:%f','now', @graceAgo)
    `).all({
      ns: namespace,
      threshold: cfg.archiveConfidenceThreshold,
      graceAgo: `-${cfg.archiveGraceDays} days`,
    }) as Array<{ id: string }>;
    for (const r of alreadyLow) archivedIds.add(r.id);

    // Nodes that WOULD cross below threshold after this decay step
    for (const row of wouldDecay) {
      const nextConf = row.confidence * Math.pow(cfg.confidenceDecayFactor, row.exp);
      if (nextConf < cfg.archiveConfidenceThreshold && row.updated_at < graceCutoff) {
        archivedIds.add(row.id);
      }
    }

    const orphansDry = db.prepare(`
      SELECT n.id FROM nodes n
      WHERE n.namespace = @ns
        AND n.archived = 0
        AND n.type NOT IN ('rule', 'concept', 'preference')
        AND NOT EXISTS (
          SELECT 1 FROM edges e WHERE e.source_id = n.id AND e.namespace = @ns
        )
        AND NOT EXISTS (
          SELECT 1 FROM edges e WHERE e.target_id = n.id AND e.namespace = @ns
        )
        AND n.updated_at < strftime('%Y-%m-%dT%H:%M:%f','now', @daysAgo)
    `).all({
      ns: namespace,
      daysAgo: `-${cfg.orphanGraceDays} days`,
    }) as Array<{ id: string }>;

    const remainingOrphans = orphansDry.filter(o => !archivedIds.has(o.id));
    report.orphansDetected = remainingOrphans.length;
    report.archived = archivedIds.size + remainingOrphans.length;
    return report;
  }

  const decayStmt = db.prepare(`
    UPDATE nodes
    SET confidence = confidence * POWER(@factor, ${decayExponentExpr}),
        last_decayed_at = strftime('%Y-%m-%dT%H:%M:%f','now')
    WHERE namespace = @ns
      AND archived = 0
      AND type NOT IN ('rule', 'preference')
      AND updated_at < strftime('%Y-%m-%dT%H:%M:%f','now', @daysAgo)
      AND ${decayExponentExpr} >= 1
      AND confidence > @threshold
  `);

  const decayResult = decayStmt.run({
    ns: namespace,
    factor: cfg.confidenceDecayFactor,
    inactiveDays: cfg.archiveInactiveDays,
    daysAgo: `-${cfg.archiveInactiveDays} days`,
    threshold: cfg.archiveConfidenceThreshold,
  });
  report.decayed = decayResult.changes;

  // Archive low-confidence nodes — but only those that have also been inactive
  // for archiveGraceDays.
  const archiveStmt = db.prepare(`
    UPDATE nodes
    SET archived = 1
    WHERE namespace = @ns
      AND archived = 0
      AND type NOT IN ('rule', 'preference')
      AND confidence < @threshold
      AND updated_at < strftime('%Y-%m-%dT%H:%M:%f','now', @graceAgo)
  `);

  const archiveResult = archiveStmt.run({
    ns: namespace,
    threshold: cfg.archiveConfidenceThreshold,
    graceAgo: `-${cfg.archiveGraceDays} days`,
  });
  report.archived = archiveResult.changes;

  // Two anti-joins instead of one NOT EXISTS with an OR so each subquery uses
  // idx_edges_source / idx_edges_target.
  const orphanStmt = db.prepare(`
    SELECT n.id FROM nodes n
    WHERE n.namespace = @ns
      AND n.archived = 0
      AND n.type NOT IN ('rule', 'concept', 'preference')
      AND NOT EXISTS (
        SELECT 1 FROM edges e WHERE e.source_id = n.id AND e.namespace = @ns
      )
      AND NOT EXISTS (
        SELECT 1 FROM edges e WHERE e.target_id = n.id AND e.namespace = @ns
      )
      AND n.updated_at < strftime('%Y-%m-%dT%H:%M:%f','now', @daysAgo)
  `);

  const orphans = orphanStmt.all({
    ns: namespace,
    daysAgo: `-${cfg.orphanGraceDays} days`,
  }) as Array<{ id: string }>;

  report.orphansDetected = orphans.length;

  if (orphans.length > 0) {
    const archiveOrphanStmt = db.prepare(
      'UPDATE nodes SET archived = 1 WHERE id = ? AND namespace = ?'
    );
    const archiveOrphans = db.transaction(() => {
      for (const orphan of orphans) {
        archiveOrphanStmt.run(orphan.id, namespace);
      }
    });
    archiveOrphans();
    report.archived += orphans.length;
  }

  return report;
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
