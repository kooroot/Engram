/**
 * Retroactive dedup — scans existing active nodes for duplicates using the
 * same normalized names used at write time, plus review-only suggestions.
 * Phase 6b companion to Phase 6a; handles the back-catalog of duplicates
 * that already exist in the graph from before 6a landed (or from
 * concurrent writes that slipped through).
 *
 * Algorithm:
 *   - Bucket nodes by type (dedup is type-scoped).
 *   - Within each bucket, run pairwise isDedupCandidate.
 *   - Union matching pairs into connected components.
 *   - For each component of size ≥ 2, pick a canonical target and
 *     report all others as "sources" to merge into it.
 *
 * Target selection: highest confidence, tiebreaker earliest created_at.
 * This keeps the node most likely to be the "real" one and preserves
 * history order.
 *
 * Complexity: Tier 1 is O(n) probe precompute + exact-name hash grouping,
 * then candidate generation via a prefix-filtered token inverted index
 * (PPJoin-style): each node only compares against nodes sharing one of its
 * (⌊0.3·|tokens|⌋+1) globally-rarest tokens. That prefix is provably
 * sufficient for both match tiers — a Jaccard ≥ 0.7 pair must intersect the
 * prefix by pigeonhole, and a token-subset pair contains ALL of the shorter
 * side's tokens (so also its prefix) — so no pair the exhaustive O(n²) scan
 * would find is missed. Worst case degrades to O(n²) cheap set compares when
 * every name shares rare tokens; typical vocabularies are near-linear.
 */
import type { DbAdapter } from '../db/driver.js';
import type { NodeRow } from '../types/index.js';
import { makeProbe, matchProbes, type DedupProbe } from './dedup.js';

/** Cosine similarity between two same-length float vectors. Unit-vector
 *  safe (just dot product for normalized), general for arbitrary vectors.
 *  Returns 0 if either vector has zero magnitude. */
export function cosineSimilarity(a: Float32Array | number[], b: Float32Array | number[]): number {
  if (a.length !== b.length) return 0;
  let dot = 0, magA = 0, magB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    magA += x * x;
    magB += y * y;
  }
  if (magA === 0 || magB === 0) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

export interface Tier2Options {
  /** Resolve a node's embedding vector. Return null if unknown — the pair
   *  is skipped rather than treated as dissimilar. Plugged in at the
   *  service layer where both mainDb and vecDb connections live. */
  getEmbedding: (nodeId: string) => Float32Array | null;
  /** Cosine similarity threshold for a Tier 2 match. */
  threshold: number;
}

export interface DedupClusterSource {
  id: string;
  name: string;
  matched_by: 'exact' | 'substring' | 'jaccard' | 'semantic';
  score: number;
}

export interface DedupCluster {
  type: string;
  target_id: string;
  target_name: string;
  sources: DedupClusterSource[];
}

/**
 * Find clusters of duplicates across all active nodes in the namespace.
 * Returns only clusters of size ≥ 2 (singletons aren't duplicates).
 *
 * Pass `tier2` to ALSO union pairs whose embeddings clear the cosine
 * threshold. Tier 2 runs on top of Tier 1 — matches from either tier
 * contribute to the same connected component, so a pair that matches
 * semantically but not lexically still ends up in a cluster with any
 * lexical neighbors they each have.
 */
export function findDedupClusters(
  db: DbAdapter,
  namespace: string,
  tier2?: Tier2Options,
): DedupCluster[] {
  const rows = db.prepare(
    'SELECT id, type, name, confidence, created_at FROM nodes WHERE namespace = ? AND archived = 0'
  ).all(namespace) as Array<Pick<NodeRow, 'id' | 'type' | 'name' | 'confidence' | 'created_at'>>;

  // Bucket by type
  const byType = new Map<string, typeof rows>();
  for (const r of rows) {
    const bucket = byType.get(r.type);
    if (bucket) bucket.push(r);
    else byType.set(r.type, [r]);
  }

  const clusters: DedupCluster[] = [];

  for (const [type, bucket] of byType) {
    if (bucket.length < 2) continue;

    // Union-Find over this bucket
    const parent = new Map<string, string>();
    for (const r of bucket) parent.set(r.id, r.id);
    const find = (x: string): string => {
      let p = parent.get(x)!;
      while (p !== parent.get(p)) { p = parent.get(p)!; }
      parent.set(x, p); // path compression
      return p;
    };
    const union = (a: string, b: string) => {
      const pa = find(a), pb = find(b);
      if (pa !== pb) parent.set(pa, pb);
    };

    // Pairwise direct match lookup (storage-04: prevent unrelated nodes from
    // being merged purely via transitive chaining through a shorter bridge node).
    const pairKey = (x: string, y: string) => (x < y ? `${x}\0${y}` : `${y}\0${x}`);
    const directMatches = new Map<string, { reason: 'exact' | 'substring' | 'jaccard' | 'semantic'; score: number }>();
    const recordMatch = (a: string, b: string, m: { reason: 'exact' | 'substring' | 'jaccard' | 'semantic'; score: number }) => {
      if (m.reason !== 'exact' && (type === 'rule' || type === 'preference')) return;
      union(a, b);
      const key = pairKey(a, b);
      const prev = directMatches.get(key);
      if (!prev || m.score > prev.score) directMatches.set(key, m);
    };

    // ── Tier 1: name-based ───────────────────────────────────
    // Probe each name ONCE (normalization/tokenization dominates the scan),
    // then generate candidate pairs from an inverted token index instead of
    // exhaustive O(n²) — see the header comment for the completeness argument.
    const probes: DedupProbe[] = bucket.map(r => makeProbe(r.name));

    // 1a. Exact-normalized-name groups via hash — no tokenization needed.
    const byNorm = new Map<string, number[]>();
    for (let i = 0; i < probes.length; i++) {
      const g = byNorm.get(probes[i]!.norm);
      if (g) g.push(i);
      else byNorm.set(probes[i]!.norm, [i]);
    }
    for (const group of byNorm.values()) {
      for (let k = 1; k < group.length; k++) {
        recordMatch(bucket[group[0]!]!.id, bucket[group[k]!]!.id, { reason: 'exact', score: 1 });
      }
    }

    // 1b. Fuzzy tiers (token-subset / jaccard) via prefix-filtered blocking.
    // Global token frequencies first (rarest tokens make the tightest blocks).
    const tokenFreq = new Map<string, number>();
    for (const p of probes) {
      for (const t of p.tokens) tokenFreq.set(t, (tokenFreq.get(t) ?? 0) + 1);
    }
    // Postings over ALL tokens (query side is prefix-limited; the index side
    // must stay complete for the subset tier, where the longer name's rare
    // tokens may fall outside its own prefix).
    const postings = new Map<string, number[]>();
    for (let i = 0; i < probes.length; i++) {
      for (const t of probes[i]!.tokens) {
        const post = postings.get(t);
        if (post) post.push(i);
        else postings.set(t, [i]);
      }
    }
    const prefixOf = (p: DedupProbe): string[] => {
      const toks = [...p.tokens].sort((a, b) => (tokenFreq.get(a)! - tokenFreq.get(b)!) || (a < b ? -1 : 1));
      return toks.slice(0, Math.floor(0.3 * toks.length) + 1);
    };
    for (let i = 0; i < probes.length; i++) {
      const pi = probes[i]!;
      if (pi.tokens.size === 0) continue;
      const seen = new Set<number>();
      for (const t of prefixOf(pi)) {
        for (const j of postings.get(t)!) {
          if (j === i || seen.has(j)) continue;
          seen.add(j);
          if (pi.norm === probes[j]!.norm) continue; // exact pairs already recorded in 1a
          const m = matchProbes(pi, probes[j]!);
          if (m) recordMatch(bucket[i]!.id, bucket[j]!.id, m);
        }
      }
    }

    // ── Tier 2: embedding-based (opt-in, when provider configured) ──
    // Runs pairwise within the same type bucket — already name-matched
    // pairs are harmless (union is idempotent). Only consults embeddings
    // for pairs that Tier 1 missed, so cost is bounded by the bucket size.
    // We accept O(n²) fetches within a type because nodes-per-type is
    // typically small and the fetches are in-process SQLite lookups.
    if (tier2) {
      const threshold = tier2.threshold;
      const vecCache = new Map<string, Float32Array | null>();
      const getVec = (id: string): Float32Array | null => {
        if (vecCache.has(id)) return vecCache.get(id)!;
        const v = tier2.getEmbedding(id);
        vecCache.set(id, v);
        return v;
      };
      for (let i = 0; i < bucket.length; i++) {
        const a = bucket[i]!;
        const va = getVec(a.id);
        if (!va) continue;
        for (let j = i + 1; j < bucket.length; j++) {
          const b = bucket[j]!;
          if (directMatches.has(pairKey(a.id, b.id))) continue; // already directly matched
          const vb = getVec(b.id);
          if (!vb) continue;
          const cos = cosineSimilarity(va, vb);
          if (cos >= threshold) {
            recordMatch(a.id, b.id, { reason: 'semantic', score: cos });
          }
        }
      }
    }

    // Group by root
    const groups = new Map<string, typeof bucket>();
    for (const r of bucket) {
      const root = find(r.id);
      const g = groups.get(root);
      if (g) g.push(r);
      else groups.set(root, [r]);
    }

    for (const group of groups.values()) {
      if (group.length < 2) continue;

      // Star-cohesion partitioning: pick highest-confidence (tiebreak earliest
      // created_at) unassigned node as canonical target, and attach ONLY nodes
      // that have a DIRECT match edge to that target. Remaining nodes stay in
      // `remaining` and may form their own separate cluster — preventing
      // transitive bridge merges (`A — bridge — C` where A and C don't match).
      let remaining = [...group].sort((a, b) => {
        if (b.confidence !== a.confidence) return b.confidence - a.confidence;
        return (a.created_at ?? '').localeCompare(b.created_at ?? '');
      });

      while (remaining.length >= 2) {
        const target = remaining[0]!;
        const sources: DedupClusterSource[] = [];
        const nextRemaining: typeof remaining = [];

        // Exact-name twins of `target` are equivalent to `target` for direct-edge checks
        // (so Tier 1 exact + Tier 2 semantic still combine into one cluster without allowing
        // fuzzy subset bridges to chain unrelated nodes).
        const exactEquivIds = new Set<string>([target.id]);
        for (let idx = 1; idx < remaining.length; idx++) {
          const cand = remaining[idx]!;
          const dm = directMatches.get(pairKey(target.id, cand.id));
          if (dm?.reason === 'exact') exactEquivIds.add(cand.id);
        }

        for (let idx = 1; idx < remaining.length; idx++) {
          const cand = remaining[idx]!;
          let dm = directMatches.get(pairKey(target.id, cand.id));
          if (!dm) {
            for (const eqId of exactEquivIds) {
              const alt = directMatches.get(pairKey(eqId, cand.id));
              if (alt && (!dm || alt.score > dm.score)) dm = alt;
            }
          }
          if (dm) {
            sources.push({
              id: cand.id,
              name: cand.name,
              matched_by: dm.reason,
              score: dm.score,
            });
          } else {
            nextRemaining.push(cand);
          }
        }

        if (sources.length > 0) {
          clusters.push({
            type,
            target_id: target.id,
            target_name: target.name,
            sources,
          });
        }
        remaining = nextRemaining;
      }
    }
  }

  return clusters;
}

export interface DedupPassReport {
  clusters: DedupCluster[];
  merged_count: number; // # source nodes merged into targets (not incl. targets themselves)
  merged_edges: number;
  dedup_edges: number;
  failed: Array<{ source_id: string; target_id: string; error: string }>;
}

/**
 * Find-and-merge. If `dryRun` is true, returns the cluster report
 * without performing any merges.
 */
export function runDedupPass(
  db: DbAdapter,
  namespace: string,
  merge: (sourceId: string, targetId: string) => { merged_edges: number; dedup_edges: number },
  dryRun: boolean = false,
  tier2?: Tier2Options,
): DedupPassReport {
  const clusters = findDedupClusters(db, namespace, tier2);
  const report: DedupPassReport = {
    clusters,
    merged_count: 0,
    merged_edges: 0,
    dedup_edges: 0,
    failed: [],
  };
  if (dryRun) return report;

  for (const cluster of clusters) {
    for (const src of cluster.sources) {
      if (src.matched_by !== 'exact') continue;
      try {
        const res = merge(src.id, cluster.target_id);
        report.merged_count += 1;
        report.merged_edges += res.merged_edges;
        report.dedup_edges += res.dedup_edges;
      } catch (err) {
        report.failed.push({
          source_id: src.id,
          target_id: cluster.target_id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return report;
}
