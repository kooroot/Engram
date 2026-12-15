import type { Node } from '../types/index.js';
import { normalizeName } from './dedup.js';

/**
 * Compute scope precedence weight (higher wins on conflict).
 * Plan §3.3 hierarchy: team:* > project:* > custom > global.
 */
export function scopePriority(scope: string | undefined): number {
  if (!scope) return 10;
  if (scope.startsWith('team:')) return 30;
  if (scope.startsWith('project:')) return 20;
  if (scope === 'global') return 0;
  return 10;
}

/**
 * Returns true if a node is a pinned rule (always included at top, never shadowed).
 */
export function isPinnedGlobalRule(node: Pick<Node, 'type' | 'namespace' | 'properties'>): boolean {
  if (node.type !== 'rule') return false;
  if (node.properties?.['pinned'] === true) return true;
  return node.namespace === 'global';
}

/**
 * Build default read scopes for a given active namespace.
 * When `explicit` is supplied, deduplicate while preserving non-empty scopes.
 */
export function normalizeReadScopes(
  defaultNamespace: string,
  explicit?: readonly string[],
): string[] {
  const raw = explicit && explicit.length > 0 ? explicit : [defaultNamespace];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of raw) {
    const trimmed = s.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : [defaultNamespace];
}

/**
 * Build the canonical v2 read hierarchy for a project/team context:
 * `["global", "project:<project>", "team:<team>"]` (deduplicated).
 */
export function buildHierarchyScopes(opts: {
  project?: string;
  team?: string;
  fallbackNamespace?: string;
}): string[] {
  const scopes: string[] = ['global'];
  if (opts.project) {
    scopes.push(opts.project.startsWith('project:') ? opts.project : `project:${opts.project}`);
  } else if (opts.fallbackNamespace && opts.fallbackNamespace !== 'global') {
    scopes.push(opts.fallbackNamespace);
  }
  if (opts.team) {
    scopes.push(opts.team.startsWith('team:') ? opts.team : `team:${opts.team}`);
  }
  return [...new Set(scopes)];
}

/** Plain names on the shared default graph refer to project nodes.
 * A qualified project:... value always addresses a namespace. */
export function briefScopes(defaultNamespace: string, project?: string): string[] {
  if (!project || (defaultNamespace === 'default' && !project.startsWith('project:'))) return [defaultNamespace];
  return buildHierarchyScopes({ project });
}

/**
 * Deterministic cache key fragment for scope isolation.
 */
export function scopeCacheKey(scopes: readonly string[]): string {
  return [...new Set(scopes)].sort().join(',');
}

/**
 * Resolve multi-scope node conflicts according to §3.3:
 *   - Priority: `team:*` > `project:*` > custom > `global`.
 *   - Exception: `type === 'rule'` pinned in `global` is ALWAYS retained
 *     (never shadowed by another scope's node) and ordered first.
 */
export function resolveScopedNodes(nodes: Node[]): Node[] {
  if (nodes.length <= 1) return nodes;

  const pinnedRules: Node[] = [];
  const winners = new Map<string, Node>();

  for (const node of nodes) {
    if (isPinnedGlobalRule(node)) {
      pinnedRules.push(node);
      continue;
    }

    const key = `${node.type}::${normalizeName(node.name)}`;
    const existing = winners.get(key);
    if (!existing) {
      winners.set(key, node);
      continue;
    }

    const pNew = scopePriority(node.namespace);
    const pOld = scopePriority(existing.namespace);
    if (
      pNew > pOld
      || (pNew === pOld && node.confidence > existing.confidence)
      || (pNew === pOld && node.confidence === existing.confidence && node.updated_at > existing.updated_at)
    ) {
      winners.set(key, node);
    }
  }

  // Deduplicate pinned rules by id
  const seenIds = new Set<string>();
  const result: Node[] = [];
  for (const rule of pinnedRules) {
    if (!seenIds.has(rule.id)) {
      seenIds.add(rule.id);
      result.push(rule);
    }
  }
  for (const node of winners.values()) {
    if (!seenIds.has(node.id)) {
      seenIds.add(node.id);
      result.push(node);
    }
  }
  return result;
}
