import type { DbAdapter, DbStatement } from '../db/driver.js';
import type { Config } from '../config/index.js';
import { nodeFromRow, type Node, type NodeRow } from '../types/index.js';
import type { EmbeddingProvider } from '../embeddings/index.js';
import { OpenAIEmbeddingProvider } from '../embeddings/openai.js';
import { LocalEmbeddingProvider } from '../embeddings/local.js';
import { ShellEmbeddingProvider } from '../embeddings/shell.js';
import { OllamaEmbeddingProvider } from '../embeddings/ollama.js';
import type { EngramCore } from './core.js';

/** Build a Tier 2 embedding lookup scoped to a namespace. Reads from vecDb
 *  (embeddings metadata + vec_embeddings vector blob live in the same file). */
export function makeEmbeddingLookup(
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
  if (node.summary != null) return node.summary.trim() ? node.summary : node.name;
  return `${node.name} [${node.type}]: ${JSON.stringify(node.properties)}`;
}

type EmbedItem = { id: string; text: string };
type EmbeddingTarget = Pick<EngramCore, 'stateTree' | 'vectorStore' | 'vecDb'>;

/** Inference (including any third-party request) happens outside the writer
 * lock. Check each source again so a late result cannot revive a deleted node
 * or overwrite an edit. One invalid row rolls back only this bounded batch. */
export async function embedNodeBatch(
  target: EmbeddingTarget, provider: EmbeddingProvider, items: EmbedItem[],
): Promise<number> {
  const vectors = await provider.embedBatch(items.map(it => it.text));
  if (vectors.length !== items.length) throw new Error('Embedding provider returned an incomplete batch');
  return target.vecDb.db.transaction(() => {
    let stored = 0;
    for (const [i, item] of items.entries()) {
      const current = target.stateTree.getNode(item.id);
      if (!current || current.archived || buildNodeEmbedText(current) !== item.text) continue;
      target.vectorStore.replaceBySource({
        source_type: 'node', source_id: item.id, text: item.text, embedding: vectors[i],
      });
      stored++;
    }
    return stored;
  }).immediate();
}

export interface ReembedOptions {
  /** Re-embed every node, overwriting existing vectors (default: only nodes
   *  with no live vector — the backfill case after enabling embeddings late). */
  force?: boolean;
  /** Nodes per embedding batch. Default 64, maximum 256. */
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

/**
 * Backfill or refresh node embeddings for the current namespace.
 *
 * Default (incremental) embeds only nodes that have no live vector — the case
 * where embeddings were enabled after data already existed or changed. `force` re-embeds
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

  if (!core.embeddingProvider) {
    throw new Error(
      'Re-embed requires an embedding provider. ' +
      'Set ENGRAM_EMBEDDING_PROVIDER (e.g. openai/ollama/local).',
    );
  }

  if (core.vectorStore.modelConflict) throw new Error(core.vectorStore.modelConflict);
  const tableDim = core.vectorStore.tableDimension();
  const providerDim = core.embeddingProvider.dimension;
  if (tableDim !== null && tableDim !== providerDim) {
    throw new Error(
      `Vector table is float[${tableDim}] but the provider produces ${providerDim}-dim vectors. ` +
      'A dimension change requires rebuilding the (namespace-shared) vector index, ' +
      'which `engram reembed` does not do. Select a fresh ENGRAM_VEC_DB_FILENAME ' +
      'or configure the original embedding model.',
    );
  }
  if (!core.vectorStore.isVecEnabled) {
    throw new Error('Re-embed requires sqlite-vec vector support, but the vector index is disabled.');
  }

  const batchSize = Math.min(256, Math.max(1, Math.trunc(opts.batchSize ?? 64) || 64));
  const report: ReembedReport = {
    namespace: ns, totalNodes: 0, alreadyEmbedded: 0, toEmbed: 0, embedded: 0,
    dryRun: opts.dryRun ?? false, warnings,
  };
  // No unbounded node/ID collection or read transaction across embedding calls.
  // A rowid high-water mark keeps an active writer from extending this run.
  const last = core.db.prepare('SELECT max(rowid) AS n FROM nodes WHERE namespace = ?').get(ns) as { n: number | null };
  if (last.n === null) return report;
  const page = core.db.prepare(
    'SELECT rowid AS cursor, * FROM nodes WHERE namespace = ? AND archived = 0 '
    + 'AND rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?',
  );
  let cursor = 0;
  while (cursor < last.n) {
    const rows = page.all(ns, cursor, last.n, batchSize) as (NodeRow & { cursor: number })[];
    if (!rows.length) break;
    cursor = rows[rows.length - 1].cursor;
    const items: EmbedItem[] = [];
    for (const row of rows) {
      report.totalNodes++;
      const text = buildNodeEmbedText(nodeFromRow(row));
      // Refresh stale vectors, including edits made with embeddings turned off.
      const current = core.vectorStore.getStoredEmbedText('node', row.id) === text;
      if (current) report.alreadyEmbedded++;
      if (!current || opts.force) items.push({ id: row.id, text });
    }
    report.toEmbed += items.length;
    if (!items.length || report.dryRun) continue;
    report.embedded += await embedNodeBatch(core, core.embeddingProvider, items);
  }
  if (report.embedded) core.cache.invalidateNamespace(ns);
  return report;
}

/**
 * Resolve embedding provider from config (or override).
 * An explicit 'none' disables external embedding calls.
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
      return new LocalEmbeddingProvider();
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
