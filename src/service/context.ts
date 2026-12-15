import { expandNeighborhood } from '../engine/graph-traversal.js';
import { buildContext, buildContextBrief, CONTEXT_MAX_PER_TYPE } from '../engine/context-builder.js';
import { buildHierarchyScopes, normalizeReadScopes, resolveScopedNodes } from '../engine/scopes.js';
import type { Node, Edge, TaskHandoff } from '../types/index.js';
import { metrics, startTimer, safeNamespaceLabel } from '../metrics.js';
import type { EngramCore } from './core.js';
import { searchNodes, searchNodesInScopes, semanticSearch, semanticSearchInScopes } from './search.js';

// ─── Context ─────────────────────────────────────────────

export type ContextStrategy = 'graph' | 'semantic' | 'hybrid';

interface ContextOptions {
  topic?: string;
  entities?: string[];
  maxTokens?: number;
  strategy?: ContextStrategy;
  readScopes?: readonly string[];
  taskId?: string;
}

export async function getContext(core: EngramCore, opts: ContextOptions): Promise<string> {
  return (await recallContext(core, opts)).text;
}

/** Include the source IDs so MCP can invalidate cached results after a write. */
export async function recallContext(core: EngramCore, opts: ContextOptions) {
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

  if (opts.taskId) {
    for (const node of core.stateTree.getNodesByTask(opts.taskId, scopes, 15)) {
      allNodes.set(node.id, node);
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
    return { text: 'No relevant context found.', nodeIds: [] };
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
  return { text: out, nodeIds: resolvedNodes.map(n => n.id) };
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
