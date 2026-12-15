// Writes use exact normalized names. Fuzzy matches are review suggestions only.
export function normalizeName(name: string): string {
  return name.trim().toLowerCase().normalize('NFKC');
}

export function tokenize(name: string): Set<string> {
  return new Set(
    normalizeName(name)
      .split(/\s+/)
      .map(t => t.replace(/[^\p{L}\p{N}+#.\-_]/gu, '')) // preserve software names and versions
      .filter(t => t.length >= 1) // preserve single-char discriminators like "Phase 1" vs "Phase 2", "Option A" vs "Option B"
  );
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const x of a) if (b.has(x)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** True when every element of `sub` appears in `sup`. */
function isSubset<T>(sub: Set<T>, sup: Set<T>): boolean {
  if (sub.size === 0) return false; // empty ⊆ anything is vacuously true but useless here
  for (const x of sub) if (!sup.has(x)) return false;
  return true;
}

export type MatchReason = 'exact' | 'substring' | 'jaccard';

export interface DedupMatch {
  reason: MatchReason;
  /** 0..1 — for substring/jaccard, the similarity score. Exact = 1. */
  score: number;
}

export interface DedupOptions {
  jaccardThreshold?: number;    // default 0.7
  /** Minimum tokens required on the shorter side for token-subset matching. Default 2. */
  minSubsetTokens?: number;
  /** Minimum shorter/longer token ratio for token-subset matching. Default 0.5. */
  minSubsetRatio?: number;
}

/**
 * A name pre-processed for repeated dedup comparison. Normalization and
 * tokenization are the dominant cost of a dedup pass (regex work per name),
 * so hot paths — the O(same-type-nodes) create-time scan and the O(n²)
 * retroactive cluster scan — compute each name's probe ONCE and compare
 * probes, instead of re-deriving both sides on every pair.
 *
 * `tokens` is computed lazily: an exact normalized match (the common dedup
 * hit) never needs it, and neither side of a pair tokenizes unless the
 * normalized strings differ.
 */
export interface DedupProbe {
  norm: string;
  tokens: Set<string>;
}

export function makeProbe(name: string): DedupProbe {
  let toks: Set<string> | null = null;
  const norm = normalizeName(name);
  return {
    norm,
    get tokens(): Set<string> {
      if (toks === null) toks = tokenize(name);
      return toks;
    },
  };
}

/** Compare two precomputed probes. Same semantics as isDedupCandidate minus
 *  the type gate (callers bucket by type before probing). */
export function matchProbes(
  a: DedupProbe,
  b: DedupProbe,
  opts: DedupOptions = {},
): DedupMatch | null {
  if (a.norm === b.norm) return { reason: 'exact', score: 1 };

  const tIn = a.tokens;
  const tEx = b.tokens;

  // Token-subset: shorter's tokens all present in longer's tokens.
  // Require at least `minSubsetTokens` (default 2) and `minSubsetRatio` (default 0.5)
  // so generic single-word names like "Redis" never collide with "Redis Cluster failover runbook".
  const minSubsetTokens = opts.minSubsetTokens ?? 2;
  const minSubsetRatio = opts.minSubsetRatio ?? 0.5;
  const [shorter, longer] = tIn.size <= tEx.size ? [tIn, tEx] : [tEx, tIn];
  if (shorter.size >= minSubsetTokens && isSubset(shorter, longer)) {
    const ratio = shorter.size / longer.size;
    if (ratio >= minSubsetRatio) {
      return { reason: 'substring', score: ratio };
    }
  }

  const threshold = opts.jaccardThreshold ?? 0.7;
  const score = jaccard(tIn, tEx);
  if (score >= threshold) return { reason: 'jaccard', score };

  return null;
}

/** Compare a single pair for a same-type maintenance review. */
export function isDedupCandidate(
  incoming: { name: string; type: string },
  existing: { name: string; type: string },
  opts: DedupOptions = {},
): DedupMatch | null {
  if (incoming.type !== existing.type) return null;
  return matchProbes(makeProbe(incoming.name), makeProbe(existing.name), opts);
}
