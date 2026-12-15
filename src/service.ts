/**
 * Shared service layer — used by both CLI and REST API (and indirectly by MCP server).
 * Wraps core classes with query operations for human-facing interfaces.
 */
import type { DbAdapter, DbStatement } from './db/driver.js';
import { createRequire } from 'node:module';
import type { Config, ConfigOverrides } from './config/index.js';
import { loadConfig } from './config/index.js';
import { initMainDb, initVecDb, type DatabaseConnection } from './db/index.js';
import { EventLog } from './db/event-log.js';
import { StateTree } from './db/state-tree.js';
import { VectorStore } from './db/vector-store.js';
import { UsageLog } from './db/usage-log.js';
import { IdempotencyStore } from './db/idempotency.js';
import { HandoffStore } from './db/handoffs.js';
import { EngineCache } from './engine/cache.js';
import { getStateStats, runMaintenance, runHistoryCompaction, type MaintenanceReport } from './engine/maintenance.js';
import { runDedupPass, cosineSimilarity, type DedupPassReport, type Tier2Options } from './engine/dedup-scan.js';
import { expandNeighborhood } from './engine/graph-traversal.js';
import { buildContext, buildContextBrief, CONTEXT_MAX_PER_TYPE } from './engine/context-builder.js';
import { buildHierarchyScopes, normalizeReadScopes, resolveScopedNodes } from './engine/scopes.js';
import type {
  Node,
  Edge,
  Event,
  EventType,
  MutationAttribution,
  TaskHandoff,
  HandoffStatus,
} from './types/index.js';
import type { EmbeddingProvider } from './embeddings/index.js';
import { OpenAIEmbeddingProvider } from './embeddings/openai.js';
import { LocalEmbeddingProvider } from './embeddings/local.js';
import { ShellEmbeddingProvider } from './embeddings/shell.js';
import { OllamaEmbeddingProvider } from './embeddings/ollama.js';
import { safeJsonParse } from './utils.js';
import { metrics, startTimer, safeNamespaceLabel } from './metrics.js';
import { log } from './logger.js';

export { exportNamespace, importBundle } from './port.js';
export type { ExportBundle, ExportOptions, ImportOptions, ImportResult } from './port.js';

/** Resolve a node by ID or name */
function resolveNode(core: EngramCore, idOrName: string): Node | null {
  return core.stateTree.getNode(idOrName) ?? core.stateTree.getNodeByName(idOrName);
}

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

/** Build a Tier 2 embedding lookup scoped to a namespace. Reads from vecDb
 *  (embeddings metadata + vec_embeddings vector blob live in the same file). */
function makeEmbeddingLookup(
  vecDb: DbAdapter,
  namespace: string,
): (nodeId: string) => Float32Array | null {
  let stmt: DbStatement | null = null;
  try {
    stmt = vecDb.prepare(
      "SELECT v.embedding FROM vec_embeddings v " +
      "INNER JOIN embeddings e ON e.id = v.id " +
      "WHERE e.source_type = 'node' AND e.source_id = ? AND e.namespace = ?"
    );
  } catch {
    // vec_embeddings table doesn't exist (sqlite-vec not loaded) — callers
    // get a no-op lookup and Tier 2 becomes a no-op.
    return () => null;
  }
  return (nodeId) => {
    try {
      const row = stmt!.get(nodeId, namespace) as { embedding: Buffer } | undefined;
      if (!row) return null;
      return new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4);
    } catch {
      return null;
    }
  };
}

/**
 * The canonical embed-input for a node — the single source of truth so the
 * auto-embed hook and any backfill path produce byte-identical vectors (and so
 * the skip-unchanged guard compares against the same string that was stored).
 */
export function buildNodeEmbedText(
  node: Pick<Node, 'name' | 'type' | 'properties' | 'summary'>,
): string {
  return node.summary ?? `${node.name} [${node.type}]: ${JSON.stringify(node.properties)}`;
}

export interface ReembedOptions {
  /** Re-embed every node, overwriting existing vectors (default: only nodes
   *  with no live vector — the backfill case after enabling embeddings late). */
  force?: boolean;
  /** Nodes per embedding API call. Default 64. */
  batchSize?: number;
  /** Report counts without calling the provider or writing anything. */
  dryRun?: boolean;
}

export interface ReembedReport {
  namespace: string;
  totalNodes: number;
  alreadyEmbedded: number;
  toEmbed: number;
  embedded: number;
  dryRun: boolean;
  warnings: string[];
}

// Upper bound on nodes pulled in one listing. Far above any realistic
// single-namespace graph (current scale ~1k); a hit is surfaced as a warning
// rather than silently truncating the backfill.
const REEMBED_NODE_LIMIT = 1_000_000;

/**
 * Backfill or refresh node embeddings for the current namespace.
 *
 * Default (incremental) embeds only nodes that have no live vector — the case
 * where embeddings were enabled after data already existed. `force` re-embeds
 * every node, overwriting in place. Reuses buildNodeEmbedText so backfilled
 * vectors are byte-identical to what the auto-embed hook would have produced.
 *
 * Refuses (throws) when the provider's dimension differs from the existing vec
 * table's: vec0 columns are fixed-width and shared across namespaces, so a
 * dimension change needs a full rebuild, not a per-namespace backfill — failing
 * loudly here beats letting every store() throw mid-run and leaving the index
 * half-written.
 */
export async function reembedNamespace(
  core: EngramCore,
  opts: ReembedOptions = {},
): Promise<ReembedReport> {
  const ns = core.config.namespace;
  const warnings: string[] = [];

  if (!core.embeddingProvider || !core.vectorStore.isVecEnabled) {
    throw new Error(
      'Re-embed requires an embedding provider and vector support. ' +
      'Set ENGRAM_EMBEDDING_PROVIDER (e.g. openai/ollama/local) and ensure sqlite-vec loaded.',
    );
  }

  const tableDim = core.vectorStore.tableDimension();
  const providerDim = core.embeddingProvider.dimension;
  if (tableDim !== null && tableDim !== providerDim) {
    throw new Error(
      `Vector table is float[${tableDim}] but the provider produces ${providerDim}-dim vectors. ` +
      'A dimension change requires rebuilding the (namespace-shared) vector index, ' +
      'which `engram reembed` does not do. Delete the vec DB file to rebuild from scratch, ' +
      'or configure a model whose dimension matches.',
    );
  }

  const nodes = core.stateTree.searchAllNodes(REEMBED_NODE_LIMIT);
  if (nodes.length === REEMBED_NODE_LIMIT) {
    warnings.push(`Listed the first ${REEMBED_NODE_LIMIT} nodes; some may be unprocessed.`);
  }

  const live = core.vectorStore.liveSourceIds('node');
  const alreadyEmbedded = nodes.reduce((n, node) => n + (live.has(node.id) ? 1 : 0), 0);
  const targets = opts.force ? nodes : nodes.filter(node => !live.has(node.id));

  const report: ReembedReport = {
    namespace: ns,
    totalNodes: nodes.length,
    alreadyEmbedded,
    toEmbed: targets.length,
    embedded: 0,
    dryRun: opts.dryRun ?? false,
    warnings,
  };

  if (opts.dryRun || targets.length === 0) return report;

  const batchSize = Math.max(1, opts.batchSize ?? 64);
  const writeBatch = core.vecDb.db.transaction(
    (items: Array<{ id: string; text: string }>, vectors: number[][]) => {
      for (let i = 0; i < items.length; i++) {
        core.vectorStore.removeBySource('node', items[i].id);
        core.vectorStore.store({
          source_type: 'node',
          source_id: items[i].id,
          text: items[i].text,
          embedding: vectors[i],
        });
      }
    },
  );

  for (let i = 0; i < targets.length; i += batchSize) {
    const slice = targets.slice(i, i + batchSize);
    const items = slice.map(node => ({ id: node.id, text: buildNodeEmbedText(node) }));
    // Embed outside the transaction (network/CPU); persist the batch atomically.
    const vectors = await core.embeddingProvider.embedBatch(items.map(it => it.text));
    writeBatch(items, vectors);
    report.embedded += items.length;
  }

  return report;
}

/**
 * Merge source into target. Both can be IDs or names.
 * Returns counts of edges re-pointed and deduplicated.
 */
export function mergeNodes(
  core: EngramCore,
  source: string,
  target: string,
  attribution?: MutationAttribution,
): { target_id: string; merged_edges: number; dedup_edges: number } {
  const srcNode = resolveNode(core, source);
  const tgtNode = resolveNode(core, target);
  if (!srcNode) throw new Error(`Source not found: ${source}`);
  if (!tgtNode) throw new Error(`Target not found: ${target}`);
  return core.stateTree.mergeNodes(srcNode.id, tgtNode.id, attribution);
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
 * Resolve embedding provider from config (or override).
 * Auto-detects OpenAI if OPENAI_API_KEY is set and provider is 'none'.
 */
export function resolveEmbeddingProvider(
  config: Config,
  override?: EmbeddingProvider,
): EmbeddingProvider | null {
  if (override) return override;

  switch (config.embedding.provider) {
    case 'openai':
      return new OpenAIEmbeddingProvider({
        apiKey: config.embedding.apiKey,
        model: config.embedding.model,
        dimension: config.embedding.dimension,
        baseUrl: config.embedding.baseUrl,
        timeoutMs: config.embedding.openaiTimeoutMs,
        maxRetries: config.embedding.openaiMaxRetries,
      });
    case 'local':
      return new LocalEmbeddingProvider(config.embedding.dimension);
    case 'shell':
      if (!config.embedding.shellCmd) {
        throw new Error(
          "Embedding provider 'shell' requires ENGRAM_EMBEDDING_CMD",
        );
      }
      return new ShellEmbeddingProvider({
        command: config.embedding.shellCmd,
        dimension: config.embedding.dimension,
        timeoutMs: config.embedding.shellTimeoutMs,
      });
    case 'ollama':
      return new OllamaEmbeddingProvider({
        url: config.embedding.ollamaUrl,
        model: config.embedding.ollamaModel,
        dimension: config.embedding.dimension,
      });
    case 'none':
    default:
      // Respect explicit 'none' provider even when OPENAI_API_KEY is exported in
      // the user's shell — never silently transmit memory text to a third party.
      return null;
  }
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
    close() {
      checkpointWal(mainDb.db);
      checkpointWal(vecDb.db);
      mainDb.close();
      vecDb.close();
    },
    async closeAsync() {
      await stateTree.drainCallbacks();
      for (const view of scopedViews.values()) {
        await view.stateTree.drainCallbacks();
      }
      checkpointWal(mainDb.db);
      checkpointWal(vecDb.db);
      mainDb.close();
      vecDb.close();
    },
  };

  return rootCore;
}

// ─── Status ──────────────────────────────────────────────

export interface StatusInfo {
  activeNodes: number;
  archivedNodes: number;
  activeEdges: number;
  totalEvents: number;
  dataDir: string;
  namespace: string;
  semanticEnabled: boolean;
}

export function getStatus(core: EngramCore): StatusInfo {
  const stats = getStateStats(core.db, core.config.namespace);
  return {
    ...stats,
    dataDir: core.config.dataDir,
    namespace: core.config.namespace,
    semanticEnabled: core.embeddingProvider !== null && core.vectorStore.isVecEnabled,
  };
}

/** List all distinct namespaces that exist in the DB */
export function listNamespaces(core: EngramCore): string[] {
  const rows = core.db
    .prepare('SELECT DISTINCT namespace FROM nodes UNION SELECT DISTINCT namespace FROM events ORDER BY namespace')
    .all() as Array<{ namespace: string }>;
  return rows.map(r => r.namespace);
}

// ─── Nodes ───────────────────────────────────────────────

export function listNodes(
  core: EngramCore,
  opts: { type?: string; limit?: number } = {},
): Node[] {
  const limit = opts.limit ?? 50;
  if (opts.type) {
    return core.stateTree.getNodesByType(opts.type, limit);
  }
  return core.stateTree.searchAllNodes(limit);
}

export interface NodeDetail {
  node: Node;
  outEdges: Edge[];
  inEdges: Edge[];
}

export function getNodeDetail(
  core: EngramCore,
  nameOrId: string,
): NodeDetail | null {
  const node = core.stateTree.getNode(nameOrId)
    ?? core.stateTree.getNodeByName(nameOrId);
  if (!node) return null;

  return {
    node,
    outEdges: core.stateTree.getEdgesFrom(node.id),
    inEdges: core.stateTree.getEdgesTo(node.id),
  };
}

// ─── Edges ───────────────────────────────────────────────

export interface EdgeInfo {
  edge: Edge;
  sourceName: string;
  targetName: string;
}

export function getEdgesForNode(
  core: EngramCore,
  nameOrId: string,
): { node: Node; edges: EdgeInfo[] } | null {
  const node = core.stateTree.getNode(nameOrId)
    ?? core.stateTree.getNodeByName(nameOrId);
  if (!node) return null;

  const outEdges = core.stateTree.getEdgesFrom(node.id);
  const inEdges = core.stateTree.getEdgesTo(node.id);
  const edges: EdgeInfo[] = [];

  for (const e of outEdges) {
    const target = core.stateTree.getNode(e.target_id);
    edges.push({
      edge: e,
      sourceName: node.name,
      targetName: target?.name ?? e.target_id,
    });
  }

  for (const e of inEdges) {
    const source = core.stateTree.getNode(e.source_id);
    edges.push({
      edge: e,
      sourceName: source?.name ?? e.source_id,
      targetName: node.name,
    });
  }

  return { node, edges };
}

// ─── Search ──────────────────────────────────────────────

/**
 * Keyword search via FTS5 (fast, indexed) with fallback to JS filter
 * if FTS5 parsing fails on unusual input.
 */
export function searchNodes(
  core: EngramCore,
  query: string,
  limit: number = 20,
): Node[] {
  const sanitized = sanitizeFtsQuery(query);
  if (!sanitized) return [];
  try {
    return core.stateTree.searchFts(sanitized, limit);
  } catch {
    return fallbackSearch(core, query, limit);
  }
}

/**
 * Sanitize user input for FTS5. Quoted phrases are preserved as-is;
 * plain tokens are prefix-matched (`engi*` matches engineer/engineering)
 * and joined with OR so any match wins.
 */
export function sanitizeFtsQuery(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  const out: string[] = [];
  const regex = /"([^"]+)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(trimmed)) !== null) {
    if (m[1]) {
      // Preserve explicit quoted phrase, stripping any stray inner double quotes
      const phrase = m[1].replace(/"/g, ' ').trim();
      if (phrase) out.push(`"${phrase}"`);
    } else if (m[2]) {
      // storage-08: split on FTS5 unicode61 token boundaries (hyphens, dots, colons, etc.)
      // instead of deleting them ("sqlite-vec" -> "sqlite"* OR "vec"*, NOT "sqlitevec"*),
      // and quote every token so FTS5 operators (AND, OR, NOT, NEAR) never trigger syntax errors.
      const subtokens = m[2].split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
      for (const tok of subtokens) {
        out.push(`"${tok}"*`);
      }
    }
  }
  return out.join(' OR ');
}

function fallbackSearch(core: EngramCore, query: string, limit: number): Node[] {
  const keywords = query.toLowerCase().split(/\s+/);
  const allActive = core.stateTree.searchAllNodes(500);
  const results: Node[] = [];
  for (const node of allActive) {
    const hay = [
      node.name,
      node.type,
      node.summary ?? '',
      JSON.stringify(node.properties),
    ].join(' ').toLowerCase();
    if (keywords.some(kw => hay.includes(kw))) results.push(node);
  }
  return results.slice(0, limit);
}

/**
 * Semantic search using vector embeddings.
 * Returns [] if embedding provider or sqlite-vec not available.
 */
export async function semanticSearch(
  core: EngramCore,
  query: string,
  limit: number = 5,
): Promise<Node[]> {
  if (!core.embeddingProvider || !core.vectorStore.isVecEnabled) return [];

  const embedding = await core.embeddingProvider.embed(query);
  const vecResults = core.vectorStore.search({
    embedding,
    limit,
    sourceType: 'node',
  });

  const nodes: Node[] = [];
  for (const r of vecResults) {
    const node = core.stateTree.getNode(r.source_id);
    if (node && !node.archived) nodes.push(node);
  }
  return nodes;
}

// ─── Events ──────────────────────────────────────────────

export function listEvents(
  core: EngramCore,
  opts: { limit?: number; type?: EventType } = {},
): Event[] {
  const limit = opts.limit ?? 20;
  if (opts.type) {
    return core.eventLog.queryByType(opts.type, limit);
  }
  return core.eventLog.queryRecent(limit);
}

// ─── History ─────────────────────────────────────────────

export interface HistoryEntry {
  version: number;
  properties: Record<string, unknown>;
  changed_by: number | null;
  timestamp: string;
}

export function getNodeHistory(
  core: EngramCore,
  nameOrId: string,
): { node: Node; history: HistoryEntry[] } | null {
  const node = core.stateTree.getNode(nameOrId)
    ?? core.stateTree.getNodeByName(nameOrId);
  if (!node) return null;

  const rows = core.db
    .prepare('SELECT * FROM node_history WHERE node_id = ? ORDER BY version DESC')
    .all(node.id) as Array<{
      version: number;
      properties: string;
      changed_by: number | null;
      timestamp: string;
    }>;

  const history: HistoryEntry[] = rows.map(r => ({
    version: r.version,
    properties: safeJsonParse(r.properties),
    changed_by: r.changed_by,
    timestamp: r.timestamp,
  }));

  return { node, history };
}

// ─── Context ─────────────────────────────────────────────

export type ContextStrategy = 'graph' | 'semantic' | 'hybrid';

/**
 * BUG-C fix: Now supports semantic/hybrid strategy via embedding + vector store.
 */
export async function getContext(
  core: EngramCore,
  opts: {
    topic?: string;
    entities?: string[];
    maxTokens?: number;
    strategy?: ContextStrategy;
    readScopes?: readonly string[];
  },
): Promise<string> {
  const strategy: ContextStrategy = opts.strategy ?? 'hybrid';
  const scopes = normalizeReadScopes(core.config.namespace, opts.readScopes);
  const isMultiScope = scopes.length > 1 || scopes[0] !== core.config.namespace;
  const stopTimer = startTimer();
  metrics.contextRequests.inc({ namespace: safeNamespaceLabel(core.config.namespace), strategy });
  const allNodes = new Map<string, Node>();
  const allEdges = new Map<string, Edge>();

  // Always include pinned global rules when reading across scopes including 'global'
  if (isMultiScope && (scopes.includes('global') || scopes.includes('*'))) {
    for (const rule of core.stateTree.getNodesByTypeInScopes('rule', ['global'], 20)) {
      allNodes.set(rule.id, rule);
    }
  }

  // Direct entity resolution
  if (opts.entities) {
    for (const entity of opts.entities) {
      const node = isMultiScope
        ? (core.stateTree.getNodeInScopes(entity, scopes) ?? core.stateTree.getNodeByNameInScopes(entity, scopes))
        : (core.stateTree.getNode(entity) ?? core.stateTree.getNodeByName(entity));
      if (node) allNodes.set(node.id, node);
    }
  }

  // Graph keyword search
  if (opts.topic && (strategy === 'graph' || strategy === 'hybrid')) {
    const keywordMatches = isMultiScope
      ? searchNodesInScopes(core, opts.topic, scopes, 20)
      : searchNodes(core, opts.topic, 20);
    for (const node of keywordMatches) {
      allNodes.set(node.id, node);
    }
  }

  // Semantic vector search
  if (opts.topic && (strategy === 'semantic' || strategy === 'hybrid')) {
    try {
      const vecMatches = isMultiScope
        ? await semanticSearchInScopes(core, opts.topic, scopes, 10)
        : await semanticSearch(core, opts.topic, 10);
      for (const node of vecMatches) {
        allNodes.set(node.id, node);
      }
    } catch {
      // Semantic search failed — fall back to graph results only
    }
  }

  if (allNodes.size === 0) {
    metrics.contextDuration.observe({ namespace: safeNamespaceLabel(core.config.namespace), strategy }, stopTimer());
    return 'No relevant context found.';
  }

  const { nodes: neighbors, edges } = expandNeighborhood(
    core.stateTree,
    [...allNodes.keys()],
    isMultiScope ? scopes : undefined,
  );
  for (const n of neighbors) if (!allNodes.has(n.id)) allNodes.set(n.id, n);
  for (const e of edges) allEdges.set(e.id, e);

  const resolvedNodes = isMultiScope ? resolveScopedNodes([...allNodes.values()]) : [...allNodes.values()];
  const out = buildContext(
    resolvedNodes,
    [...allEdges.values()],
    { maxTokens: opts.maxTokens ?? 2000, maxPerType: CONTEXT_MAX_PER_TYPE },
  );
  metrics.contextDuration.observe({ namespace: safeNamespaceLabel(core.config.namespace), strategy }, stopTimer());
  return out;
}

export function searchNodesInScopes(
  core: EngramCore,
  query: string,
  scopes: readonly string[],
  limit: number = 20,
): Node[] {
  const sanitized = sanitizeFtsQuery(query);
  if (!sanitized) return [];
  try {
    return core.stateTree.searchFtsInScopes(sanitized, scopes, limit);
  } catch {
    const keywords = query.toLowerCase().split(/\s+/).filter(Boolean);
    const allActive = core.stateTree.searchAllNodesInScopes(scopes, 500);
    const results: Node[] = [];
    for (const node of allActive) {
      const hay = [
        node.name, node.type, node.summary ?? '', JSON.stringify(node.properties),
      ].join(' ').toLowerCase();
      if (keywords.some(kw => hay.includes(kw))) results.push(node);
    }
    return results.slice(0, limit);
  }
}

export async function semanticSearchInScopes(
  core: EngramCore,
  query: string,
  scopes: readonly string[],
  limit: number = 5,
): Promise<Node[]> {
  if (!core.embeddingProvider || !core.vectorStore.isVecEnabled) return [];
  const embedding = await core.embeddingProvider.embed(query);
  const vecResults = core.vectorStore.search({
    embedding,
    limit,
    sourceType: 'node',
    namespaces: scopes,
  });
  const nodes: Node[] = [];
  for (const r of vecResults) {
    const node = core.stateTree.getNodeInScopes(r.source_id, scopes);
    if (node && !node.archived) nodes.push(node);
  }
  return resolveScopedNodes(nodes);
}

// ─── v2 Multi-Agent Operations (Brief / Handoff / Pin Rule) ───

export interface ContextBriefOptions {
  project?: string;
  taskId?: string;
  maxTokens?: number;
  readScopes?: readonly string[];
}

export function getContextBrief(core: EngramCore, opts: ContextBriefOptions = {}): string {
  const scopes = opts.readScopes && opts.readScopes.length > 0
    ? normalizeReadScopes(core.config.namespace, opts.readScopes)
    : buildHierarchyScopes({ project: opts.project, fallbackNamespace: core.config.namespace });

  const hasGlobal = scopes.includes('global') || scopes.includes('*');
  const rules = hasGlobal
    ? core.stateTree.getNodesByTypeInScopes('rule', ['global'], 20)
    : core.stateTree.getNodesByTypeInScopes('rule', scopes, 20);
  const preferences = hasGlobal
    ? core.stateTree.getNodesByTypeInScopes('preference', ['global'], 12)
    : core.stateTree.getNodesByTypeInScopes('preference', scopes, 12);

  const nonGlobalScopes = scopes.filter(s => s !== 'global');
  const projectScopes = nonGlobalScopes.length > 0 ? nonGlobalScopes : scopes;

  const projectNodeMap = new Map<string, Node>();
  for (const t of ['project', 'decision', 'insight', 'fact']) {
    for (const n of core.stateTree.getNodesByTypeInScopes(t, projectScopes, 8)) {
      projectNodeMap.set(n.id, n);
    }
  }
  if (opts.taskId) {
    for (const n of core.stateTree.getNodesByTask(opts.taskId, scopes, 10)) {
      projectNodeMap.set(n.id, n);
    }
  }

  const latestHandoff: TaskHandoff | null = opts.taskId
    ? core.handoffStore.getLatest(opts.taskId, scopes)
    : (core.handoffStore.listRecent(projectScopes, 1)[0] ?? null);

  return buildContextBrief({
    project: opts.project,
    taskId: opts.taskId,
    scopes,
    rules,
    preferences,
    projectNodes: resolveScopedNodes([...projectNodeMap.values()]),
    latestHandoff,
    maxTokens: opts.maxTokens ?? 1500,
  });
}

export interface PinRuleInput {
  name: string;
  summary: string;
  scope?: string;
  properties?: Record<string, unknown>;
  attribution?: MutationAttribution;
}

export function pinRule(
  core: EngramCore,
  input: PinRuleInput,
): { node_id: string; scope: string; version: number; event_id: number } {
  const scope = input.scope ?? 'global';
  const scopedCore = core.forNamespace(scope);
  const mergedProps = {
    ...(input.properties ?? {}),
    pinned: true,
    decay_exempt: true,
  };
  const existing = scopedCore.stateTree.getNodeByNameAndType(input.name, 'rule');
  if (existing) {
    const res = scopedCore.stateTree.mutate(
      [{
        op: 'update',
        node_id: existing.id,
        set: mergedProps,
        summary: input.summary,
        confidence: 1.0,
      }],
      input.attribution,
    );
    core.cache.invalidateNode(existing.id);
    core.cache.invalidateNamespace(scope);
    return {
      node_id: existing.id,
      scope,
      version: res.results[0]!.version,
      event_id: res.event_id,
    };
  }

  const res = scopedCore.stateTree.mutate(
    [{
      op: 'create',
      type: 'rule',
      name: input.name,
      summary: input.summary,
      properties: mergedProps,
      confidence: 1.0,
    }],
    input.attribution,
  );
  const nodeId = res.results[0]!.node_id;
  core.cache.invalidateNode(nodeId);
  core.cache.invalidateNamespace(scope);
  return {
    node_id: nodeId,
    scope,
    version: res.results[0]!.version,
    event_id: res.event_id,
  };
}

export interface WriteHandoffServiceInput {
  task_id: string;
  namespace?: string;
  from_agent: string;
  from_role?: string | null;
  to_role?: string | null;
  status?: HandoffStatus;
  summary: string;
  artifacts?: unknown[];
  open_issues?: unknown[];
}

export function writeHandoff(core: EngramCore, input: WriteHandoffServiceInput): TaskHandoff {
  const ns = input.namespace ?? core.config.namespace;
  const scopedCore = core.forNamespace(ns);
  const packet = core.handoffStore.write({
    task_id: input.task_id,
    namespace: ns,
    from_agent: input.from_agent,
    from_role: input.from_role,
    to_role: input.to_role,
    status: input.status ?? 'handoff',
    summary: input.summary,
    artifacts: input.artifacts ?? [],
    open_issues: input.open_issues ?? [],
  });
  scopedCore.eventLog.append({
    type: 'action',
    source: 'agent',
    content: {
      operation: 'engram_handoff_pack',
      handoff_id: packet.id,
      task_id: packet.task_id,
      status: packet.status,
      to_role: packet.to_role,
      summary: packet.summary,
    },
    agent_id: input.from_agent,
    role: input.from_role ?? null,
    task_id: input.task_id,
  });
  core.cache.invalidateNamespace(ns);
  return packet;
}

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

  const statsAfter = getStatus(core);
  return {
    ...report,
    ...statsAfter,
    ...(dedup ? { dedup } : {}),
    ...(historyCompacted !== undefined ? { historyCompacted } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
