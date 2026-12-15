import type { DbAdapter } from '../db/driver.js';
import { createRequire } from 'node:module';
import type { Config, ConfigOverrides } from '../config/index.js';
import { loadConfig } from '../config/index.js';
import { initMainDb, initVecDb, type DatabaseConnection } from '../db/index.js';
import { EventLog } from '../db/event-log.js';
import { StateTree } from '../db/state-tree.js';
import { VectorStore } from '../db/vector-store.js';
import { UsageLog } from '../db/usage-log.js';
import { IdempotencyStore } from '../db/idempotency.js';
import { HandoffStore } from '../db/handoffs.js';
import { EngineCache } from '../engine/cache.js';
import { cosineSimilarity } from '../engine/dedup-scan.js';
import type { EmbeddingProvider } from '../embeddings/index.js';
import { metrics, safeNamespaceLabel } from '../metrics.js';
import { log } from '../logger.js';
import { buildNodeEmbedText, makeEmbeddingLookup, resolveEmbeddingProvider } from './embeddings.js';

/**
 * Checkpoint + truncate the WAL so the `-wal` sidecar doesn't accumulate across
 * the process lifetime (the long-running MCP server otherwise leaves a multi-MB
 * WAL until SQLite's auto-checkpoint fires). Best-effort: a busy checkpoint
 * (another connection holding the WAL) or a non-WAL db is non-fatal. Mirrors the
 * pattern already used in cli/backup.ts.
 */
function checkpointWal(db: DbAdapter): void {
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    /* WAL busy or db not in WAL mode — safe to skip */
  }
}

export interface EngramCore {
  config: Config;
  mainDb: DatabaseConnection;
  vecDb: DatabaseConnection;
  db: DbAdapter;
  eventLog: EventLog;
  stateTree: StateTree;
  vectorStore: VectorStore;
  cache: EngineCache;
  embeddingProvider: EmbeddingProvider | null;
  usageLog: UsageLog;
  idempotencyStore: IdempotencyStore;
  handoffStore: HandoffStore;
  /**
   * Return a lightweight namespace-scoped view sharing the SAME SQLite
   * connections, cache, embedding provider, usage log, idempotency store, and
   * handoff store. Avoids opening duplicate DB file descriptors per namespace
   * on multi-agent Remote MCP servers.
   */
  forNamespace(namespace: string): EngramCore;
  /** Synchronous close — does NOT wait for pending async callbacks */
  close(): void;
  /** Wait for all pending async callbacks (auto-embeds) then close */
  closeAsync(): Promise<void>;
}

export interface CreateCoreOptions {
  embeddingProvider?: EmbeddingProvider;
  disableAutoEmbed?: boolean;
}

/**
 * Factory used by CLI, REST, and MCP server alike.
 * Handles: DB initialization, embedding provider resolution, sqlite-vec loading,
 * and optional auto-embedding hook registration.
 */
export function createEngramCore(
  configOverrides: ConfigOverrides = {},
  options: CreateCoreOptions = {},
): EngramCore {
  const config = loadConfig(configOverrides);
  const mainDb = initMainDb(config);
  const vecDb = initVecDb(config);

  const ns = config.namespace;
  const eventLog = new EventLog(mainDb.db, ns);
  const stateTree = new StateTree(mainDb.db, eventLog, ns, config.maintenance.historyKeepVersions);
  const embeddingProvider = resolveEmbeddingProvider(config, options.embeddingProvider);

  // BUG-A fix: Pass dimension from provider or config
  const dim = embeddingProvider?.dimension ?? config.embedding.dimension;
  const vectorStore = new VectorStore(vecDb.db, dim, ns);
  const cache = new EngineCache(config.cache);
  const usageLog = new UsageLog(mainDb.db);
  const idempotencyStore = new IdempotencyStore(mainDb.db);
  const handoffStore = new HandoffStore(mainDb.db);

  // Enable sqlite-vec (single source of truth; removed duplication from server.ts)
  let vecLoaded = false;
  try {
    const require = createRequire(import.meta.url);
    const sqliteVec = require('sqlite-vec') as { load: (db: any) => void };
    vecLoaded = vectorStore.enableVec(sqliteVec.load);
  } catch {
    // sqlite-vec not available — vector search disabled, graph queries still work
  }

  function wireAutoEmbed(
    targetStateTree: StateTree,
    targetVectorStore: VectorStore,
    targetNs: string,
  ): void {
    // storage-05: ALWAYS remove stale vectors synchronously when nodes are deleted,
    // archived, or merged — even when embeddingProvider is disabled or auto-embed is off.
    targetStateTree.onMutate((nodeIds) => {
      for (const nodeId of nodeIds) {
        const node = targetStateTree.getNode(nodeId);
        if (!node || node.archived) {
          targetVectorStore.removeBySource('node', nodeId);
        }
      }
    });

    if (!embeddingProvider || !targetVectorStore.isVecEnabled || options.disableAutoEmbed) {
      return;
    }
    targetStateTree.onMutate(async (nodeIds) => {
      // M6: batch embedding requests — one API call per mutation instead of N
      // M7: skip archived/deleted nodes to avoid wasted API calls
      const pending: Array<{ nodeId: string; text: string }> = [];
      for (const nodeId of nodeIds) {
        const node = targetStateTree.getNode(nodeId);
        if (!node || node.archived) continue;
        const text = buildNodeEmbedText(node);
        // Skip re-embedding when the embed-input is byte-identical to the live
        // stored vector's text.
        if (targetVectorStore.getStoredEmbedText('node', nodeId) === text) continue;
        pending.push({ nodeId, text });
      }
      if (pending.length === 0) return;

      try {
        const embeddings = await embeddingProvider.embedBatch(pending.map(p => p.text));
        for (let i = 0; i < pending.length; i++) {
          const p = pending[i];
          targetVectorStore.removeBySource('node', p.nodeId);
          targetVectorStore.store({
            source_type: 'node',
            source_id: p.nodeId,
            text: p.text,
            embedding: embeddings[i],
          });
          metrics.embeddings.inc({ namespace: safeNamespaceLabel(targetNs) });
        }

        // ── Post-hoc Tier 2 semantic dedup ──
        if (config.dedup.semanticAutoMerge) {
          const getEmb = makeEmbeddingLookup(vecDb.db, targetNs);
          const threshold = config.dedup.semanticThreshold;
          for (const p of pending) {
            const myNode = targetStateTree.getNode(p.nodeId);
            if (!myNode || myNode.archived) continue;
            const myEmb = getEmb(p.nodeId);
            if (!myEmb) continue;
            const candidates = targetVectorStore.search({
              embedding: myEmb,
              sourceType: 'node',
              limit: 5,
            });
            for (const cand of candidates) {
              if (cand.source_id === p.nodeId) continue;
              const other = targetStateTree.getNode(cand.source_id);
              if (!other || other.archived || other.type !== myNode.type) continue;
              const otherEmb = getEmb(other.id);
              if (!otherEmb) continue;
              const cos = cosineSimilarity(myEmb, otherEmb);
              if (cos < threshold) continue;

              const pickOther =
                other.confidence > myNode.confidence
                || (other.confidence === myNode.confidence
                  && (other.created_at ?? '') <= (myNode.created_at ?? ''));
              const keep = pickOther ? other : myNode;
              const discard = keep.id === other.id ? myNode : other;
              try {
                targetStateTree.mergeNodes(discard.id, keep.id);
                log.info('post-hoc Tier 2 semantic merge', {
                  namespace: targetNs,
                  discarded: discard.id,
                  kept: keep.id,
                  cosine: cos,
                });
              } catch (err) {
                log.warn('post-hoc Tier 2 merge failed', {
                  namespace: targetNs,
                  error: String(err),
                });
              }
              break;
            }
          }
        }
      } catch (err) {
        metrics.embeddingFailures.inc({ namespace: safeNamespaceLabel(targetNs) }, pending.length);
        log.warn('auto-embed batch failed', {
          namespace: targetNs,
          count: pending.length,
          error: String(err),
        });
      }
    });
  }

  wireAutoEmbed(stateTree, vectorStore, ns);

  const scopedViews = new Map<string, EngramCore>();
  const SCOPED_VIEW_MAX = 64;

  let closed = false;
  function close(): void {
    if (closed) return;
    closed = true;
    checkpointWal(mainDb.db);
    checkpointWal(vecDb.db);
    try {
      mainDb.close();
    } finally {
      vecDb.close();
    }
  }

  const rootCore: EngramCore = {
    config,
    mainDb,
    vecDb,
    db: mainDb.db,
    eventLog,
    stateTree,
    vectorStore,
    cache,
    embeddingProvider,
    usageLog,
    idempotencyStore,
    handoffStore,
    forNamespace(targetNs: string): EngramCore {
      if (!targetNs || targetNs === ns) return rootCore;
      const existing = scopedViews.get(targetNs);
      if (existing) {
        scopedViews.delete(targetNs);
        scopedViews.set(targetNs, existing);
        return existing;
      }
      if (scopedViews.size >= SCOPED_VIEW_MAX) {
        const oldestKey = scopedViews.keys().next().value;
        if (oldestKey) scopedViews.delete(oldestKey);
      }
      const scopedEventLog = new EventLog(mainDb.db, targetNs);
      const scopedStateTree = new StateTree(
        mainDb.db,
        scopedEventLog,
        targetNs,
        config.maintenance.historyKeepVersions,
      );
      const scopedVectorStore = new VectorStore(vecDb.db, dim, targetNs);
      if (vecLoaded) scopedVectorStore.attachExistingVec();
      wireAutoEmbed(scopedStateTree, scopedVectorStore, targetNs);

      const view: EngramCore = {
        config: { ...config, namespace: targetNs },
        mainDb,
        vecDb,
        db: mainDb.db,
        eventLog: scopedEventLog,
        stateTree: scopedStateTree,
        vectorStore: scopedVectorStore,
        cache,
        embeddingProvider,
        usageLog,
        idempotencyStore,
        handoffStore,
        forNamespace: (nextNs) => rootCore.forNamespace(nextNs),
        close() {
          // Shared connection owned by rootCore
        },
        async closeAsync() {
          await scopedStateTree.drainCallbacks();
        },
      };
      scopedViews.set(targetNs, view);
      return view;
    },
    close,
    async closeAsync() {
      await stateTree.drainCallbacks();
      for (const view of scopedViews.values()) {
        await view.stateTree.drainCallbacks();
      }
      close();
    },
  };

  return rootCore;
}
