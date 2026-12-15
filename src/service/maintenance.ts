import { runMaintenance, runHistoryCompaction, type MaintenanceReport } from '../engine/maintenance.js';
import { runDedupPass, type DedupPassReport, type Tier2Options } from '../engine/dedup-scan.js';
import type { EngramCore } from './core.js';
import { getStatus, type StatusInfo } from './queries.js';
import { makeEmbeddingLookup } from './embeddings.js';

// ─── Maintenance ─────────────────────────────────────────

export interface MaintenanceCycleReport extends MaintenanceReport, StatusInfo {
  dedup?: DedupPassReport;
  historyCompacted?: number;
  warnings?: string[];
}

export function runMaintenanceCycle(
  core: EngramCore,
  dryRun: boolean = false,
  opts: { dedup?: boolean; semantic?: boolean; compactHistory?: boolean } = {},
): MaintenanceCycleReport {
  const ns = core.config.namespace;
  const statsBefore = getStatus(core);
  const warnings: string[] = [];

  // Build Tier 2 options if the caller asked for semantic dedup AND an
  // embedding provider is configured (otherwise getEmbedding would always
  // return null — expensive no-op).
  let tier2: Tier2Options | undefined;
  if (opts.dedup && opts.semantic) {
    if (core.embeddingProvider && core.vectorStore.isVecEnabled) {
      tier2 = {
        getEmbedding: makeEmbeddingLookup(core.vecDb.db, ns),
        threshold: core.config.dedup.semanticThreshold,
      };
    } else {
      // Surface the silent no-op: --semantic does nothing without embeddings.
      warnings.push(
        'Semantic dedup (--semantic) was requested but no embedding provider is ' +
        'configured (embedding.provider="none"), so Tier 2 cosine matching is inactive — ' +
        'only Tier 1 (name-based) dedup ran. Configure an embedding provider and backfill ' +
        'embeddings to catch semantically-similar duplicates.',
      );
    }
  }

  const keepN = core.config.maintenance.historyKeepVersions;
  const mergeFn = (s: string, t: string) => core.stateTree.mergeNodes(s, t);
  if (opts.compactHistory && keepN <= 0) {
    warnings.push(
      'History compaction was requested but maintenance.historyKeepVersions=0 disables ' +
      'node_history pruning, so no history snapshots were pruned.',
    );
  }

  if (dryRun) {
    const preview = runMaintenance(core.db, ns, core.config.maintenance, true);
    const result: MaintenanceCycleReport = {
      ...preview,
      ...statsBefore,
    };
    if (opts.dedup) result.dedup = runDedupPass(core.db, ns, mergeFn, true, tier2);
    if (opts.compactHistory) result.historyCompacted = runHistoryCompaction(core.db, ns, keepN, true).historyPruned;
    if (warnings.length) result.warnings = warnings;
    return result;
  }

  const report = runMaintenance(core.db, ns, core.config.maintenance, false);
  // storage-05: purge vectors for any nodes archived during maintenance
  if (report.archived > 0) {
    const archivedRows = core.db.prepare(
      'SELECT id FROM nodes WHERE namespace = ? AND archived = 1',
    ).all(ns) as Array<{ id: string }>;
    for (const r of archivedRows) {
      core.vectorStore.removeBySource('node', r.id);
    }
  }
  // storage-13: prune expired idempotency keys (7d) and aged usage logs (90d)
  try { core.idempotencyStore.prune(); } catch { /* best-effort */ }
  try { core.usageLog.prune(); } catch { /* best-effort */ }
  let dedup: DedupPassReport | undefined;
  if (opts.dedup) dedup = runDedupPass(core.db, ns, mergeFn, false, tier2);
  let historyCompacted: number | undefined;
  if (opts.compactHistory) historyCompacted = runHistoryCompaction(core.db, ns, keepN, false).historyPruned;

  core.cache.invalidateNamespace(ns);

  const statsAfter = getStatus(core);
  return {
    ...report,
    ...statsAfter,
    ...(dedup ? { dedup } : {}),
    ...(historyCompacted !== undefined ? { historyCompacted } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
