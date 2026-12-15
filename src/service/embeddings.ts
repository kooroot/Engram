import type { DbAdapter, DbStatement } from '../db/driver.js';
import type { Config } from '../config/index.js';
import type { Node } from '../types/index.js';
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

  if (!core.embeddingProvider) {
    throw new Error(
      'Re-embed requires an embedding provider. ' +
      'Set ENGRAM_EMBEDDING_PROVIDER (e.g. openai/ollama/local).',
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
  if (!core.vectorStore.isVecEnabled) {
    throw new Error('Re-embed requires sqlite-vec vector support, but the vector index is disabled.');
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
