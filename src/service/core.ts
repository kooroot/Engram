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
import type { EmbeddingProvider } from '../embeddings/index.js';
import { LocalEmbeddingProvider, LOCAL_MODEL } from '../embeddings/local.js';
import { metrics, safeNamespaceLabel } from '../metrics.js';
import { log } from '../logger.js';
import { buildNodeEmbedText, embedNodeBatch, resolveEmbeddingProvider } from './embeddings.js';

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
  let vecDb: DatabaseConnection | undefined;
  try {
    vecDb = initVecDb(config);
    return buildCore(config, options, mainDb, vecDb);
  } catch (error) {
    vecDb?.db.close();
    mainDb.db.close();
    throw error;
  }
}

function buildCore(
  config: ReturnType<typeof loadConfig>,
  options: CreateCoreOptions,
  mainDb: DatabaseConnection,
  vecDb: DatabaseConnection,
): EngramCore {
  const ns = config.namespace;
  const eventLog = new EventLog(mainDb.db, ns);
  const stateTree = new StateTree(mainDb.db, eventLog, ns, config.maintenance.historyKeepVersions);
  const embeddingProvider = resolveEmbeddingProvider(config, options.embeddingProvider);

  // No provider means no ownership request. An unmarked index belongs to a
  // custom/external provider. Built-in weights always have an explicit ID.
  const model = embeddingProvider instanceof LocalEmbeddingProvider
    ? LOCAL_MODEL : embeddingProvider ? null : undefined;
  const dim = embeddingProvider?.dimension ?? config.embedding.dimension;
  const vectorStore = new VectorStore(vecDb.db, dim, ns, model);
  const versions = [mainDb, vecDb].map(({ db }) => db.prepare('PRAGMA data_version'));
  // A backfill can change the result of a semantic read without touching the graph.
  const cache = new EngineCache(config.cache, () => versions.reduce((sum, stmt) =>
    sum + (stmt.get() as { data_version: number }).data_version, 0));
  const usageLog = new UsageLog(mainDb.db);
  const idempotencyStore = new IdempotencyStore(mainDb.db);
  const handoffStore = new HandoffStore(mainDb.db);

  // Enable sqlite-vec (single source of truth; removed duplication from server.ts)
  let vecLoaded = false;
  try {
    const require = createRequire(import.meta.url);
    const sqliteVec = require('sqlite-vec') as { load: (db: any) => void };
    vecLoaded = vectorStore.enableVec(sqliteVec.load);
    if (vectorStore.modelConflict) log.error('vector_model_mismatch', { message: vectorStore.modelConflict });
  } catch {
    // sqlite-vec not available — vector search disabled, graph queries still work
  }
  const storedVectorDimension = vectorStore.tableDimension();
  if (vecLoaded && embeddingProvider && storedVectorDimension !== null && storedVectorDimension !== dim) {
    vectorStore.disableVec();
    vecLoaded = false;
    log.error('vector_dimension_mismatch', {
      configured: dim,
      stored: storedVectorDimension,
      vecDb: config.vecDbFilename,
      hint: 'Restore the configured embedding dimension or rebuild the vector database before re-embedding.',
    });
  }

  function wireAutoEmbed(
    targetStateTree: StateTree,
    targetVectorStore: VectorStore,
    targetNs: string,
  ): void {
    targetStateTree.onMutate((nodeIds) => {
      for (const nodeId of nodeIds) cache.invalidateNode(nodeId);
      cache.invalidateNamespace(targetNs);
    });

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
    const target = { stateTree: targetStateTree, vectorStore: targetVectorStore, vecDb };
    targetStateTree.onMutate(async (nodeIds) => {
      // A large import can notify the entire graph in one call. Bound text
      // and vector memory just as we do during an explicit backfill.
      const batchSize = 64;
      for (let start = 0; start < nodeIds.length; start += batchSize) {
        const items = [];
        for (const id of nodeIds.slice(start, start + batchSize)) {
          const node = targetStateTree.getNode(id);
          if (!node || node.archived) continue;
          const text = buildNodeEmbedText(node);
          if (targetVectorStore.getStoredEmbedText('node', id) !== text) items.push({ id, text });
        }
        if (!items.length) continue;
        try {
          const count = await embedNodeBatch(target, embeddingProvider, items);
          if (count) {
            metrics.embeddings.inc({ namespace: safeNamespaceLabel(targetNs) }, count);
            cache.invalidateNamespace(targetNs);
          }
        } catch (err) {
          metrics.embeddingFailures.inc({ namespace: safeNamespaceLabel(targetNs) }, items.length);
          log.warn('auto-embed batch failed', {
            namespace: targetNs, count: items.length, error: String(err),
          });
        }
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
      const scopedVectorStore = new VectorStore(vecDb.db, dim, targetNs, model);
      scopedVectorStore.modelConflict = vectorStore.modelConflict;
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
