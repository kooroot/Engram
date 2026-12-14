import { z } from 'zod';

export const ConfigSchema = z.object({
  dataDir: z.string().default('./data'),
  dbFilename: z.string().default('engram.db'),
  vecDbFilename: z.string().default('engram-vec.db'),

  /** Namespace for memory isolation (multi-tenant/multi-project, supports scoped forms like `project:foo` or `team:bar`). Default 'default'. */
  namespace: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_\-.:]+$/,
    'Namespace must be alphanumeric with dashes/dots/underscores/colons').default('default'),

  cache: z.object({
    contextCacheSize: z.number().int().positive().default(100),
    contextTTLMs: z.number().int().positive().default(60_000),
  }).default({}),

  embedding: z.object({
    provider: z.enum(['openai', 'local', 'shell', 'ollama', 'none']).default('none'),
    dimension: z.number().int().positive().default(1536),
    model: z.string().default('text-embedding-3-small'),
    apiKey: z.string().optional(),
    baseUrl: z.string().optional(),
    shellCmd: z.string().optional(),
    shellTimeoutMs: z.number().int().positive().default(30_000),
    ollamaUrl: z.string().optional(),
    ollamaModel: z.string().optional(),
    /** Per-attempt abort deadline for the OpenAI provider. Bounds the awaited
     *  auto-embed hook so a stalled API can't hang the read path or shutdown.
     *  Separate from shellTimeoutMs (that one drives the shell provider). */
    openaiTimeoutMs: z.number().int().positive().default(30_000),
    /** Extra attempts after the first on a retryable OpenAI failure
     *  (429 / 5xx / network / timeout). 0 disables retry. */
    openaiMaxRetries: z.number().int().min(0).default(2),
  }).default({}),

  maintenance: z.object({
    confidenceDecayFactor: z.number().min(0).max(1).default(0.95),
    archiveConfidenceThreshold: z.number().min(0).max(1).default(0.3),
    archiveInactiveDays: z.number().int().positive().default(90),
    /** Min days a low-confidence node must sit untouched before it is archived.
     *  Shields freshly-logged uncertain facts (below the threshold) from being
     *  archived on the next maintenance cycle. Distinct from archiveInactiveDays. */
    archiveGraceDays: z.number().int().positive().default(7),
    orphanGraceDays: z.number().int().positive().default(30),
    /** Per-node cap on retained version-history snapshots. Keeps the newest
     *  N snapshots PLUS the original (v1); set 0 to disable pruning. Older
     *  intermediate snapshots are pruned at write time (and retroactively via
     *  `maintenance --compact-history`).
     *  Bounds node_history growth — a hot node updated 300+ times was otherwise
     *  storing 300+ full-`properties` blobs. Current node state is unaffected:
     *  node_history is audit/display only, never replayed to compute state. */
    historyKeepVersions: z.number().int().min(0).default(20),
  }).default({}),

  dedup: z.object({
    /** When true AND an embedding provider is configured, Tier 2 (cosine
     *  similarity) dedup runs post-hoc after the auto-embed callback
     *  computes a new node's embedding. If a same-type neighbor clears
     *  `semanticThreshold`, the just-inserted node is merged into the
     *  higher-confidence / older canonical one. Eventual-consistency —
     *  the agent's mutate() has already returned by then. */
    semanticAutoMerge: z.boolean().default(false),
    /** Cosine similarity threshold for Tier 2 matches. Conservative default
     *  to prefer precision over recall (better to miss a duplicate than to
     *  wrongly merge two distinct concepts). */
    semanticThreshold: z.number().min(0).max(1).default(0.92),
  }).default({}),
});

export type Config = z.infer<typeof ConfigSchema>;
