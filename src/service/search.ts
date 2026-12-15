import { resolveScopedNodes } from '../engine/scopes.js';
import type { Node } from '../types/index.js';
import type { EngramCore } from './core.js';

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
