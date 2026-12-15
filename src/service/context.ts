import { expandNeighborhood } from '../engine/graph-traversal.js';
import { buildContext, buildContextBrief, CONTEXT_MAX_PER_TYPE } from '../engine/context-builder.js';
import { scopeAllowed } from '../policy/index.js';
import { briefScopes, normalizeReadScopes, resolveScopedNodes } from '../engine/scopes.js';
import type { Node, Edge, TaskHandoff } from '../types/index.js';
import { metrics, startTimer, safeNamespaceLabel } from '../metrics.js';
import { normalizeName } from '../engine/dedup.js';
import type { EngramCore } from './core.js';
import { searchNodes, searchNodesInScopes, semanticSearch, semanticSearchInScopes } from './search.js';

// ─── Context ─────────────────────────────────────────────

export type ContextStrategy = 'graph' | 'semantic' | 'hybrid';

interface ContextOptions {
  promptCwd?: string;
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
  const project = opts.promptCwd && !isMultiScope ? core.stateTree.getProjectByCwd(opts.promptCwd) : null;
  const ids = project ? core.stateTree.projectRecallIds(project.id) : undefined;
  // A name can be followed by a particle, e.g. "Engram은". An exact FTS
  // token prefix in the opposite direction would miss that project.
  if (project && opts.topic && normalizeName(project.name)
    && normalizeName(opts.topic).includes(normalizeName(project.name))) allNodes.set(project.id, project);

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
      : searchNodes(core, opts.topic, 20, ids);
    for (const node of keywordMatches) {
      allNodes.set(node.id, node);
    }
  }

  // Semantic vector search
  if (opts.topic && (strategy === 'semantic' || strategy === 'hybrid')) {
    try {
      const vecMatches = isMultiScope
        ? await semanticSearchInScopes(core, opts.topic, scopes, 10)
        : await semanticSearch(core, opts.topic, 10, ids);
      for (const node of vecMatches) {
        allNodes.set(node.id, node);
      }
    } catch {
      // Semantic search failed — fall back to graph results only
    }
  }

  if (project && ids) {
    for (const id of allNodes.keys()) if (!ids.includes(id)) allNodes.delete(id);
    if (allNodes.size) allNodes.set(project.id, project);
  }
  if (allNodes.size === 0) {
    metrics.contextDuration.observe({ namespace: safeNamespaceLabel(core.config.namespace), strategy }, stopTimer());
    return { text: 'No relevant context found.', nodeIds: [] };
  }

  if (!project) {
    const { nodes: neighbors, edges } = expandNeighborhood(
      core.stateTree,
      [...allNodes.keys()],
      isMultiScope ? scopes : undefined,
    );
    for (const n of neighbors) if (!allNodes.has(n.id)) allNodes.set(n.id, n);
    for (const e of edges) allEdges.set(e.id, e);
  }

  const resolvedNodes = isMultiScope ? resolveScopedNodes([...allNodes.values()]) : [...allNodes.values()];
  const out = buildContext(
    resolvedNodes,
    [...allEdges.values()],
    { maxTokens: opts.maxTokens ?? 2000, maxPerType: CONTEXT_MAX_PER_TYPE, projectId: project?.id },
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
    : briefScopes(core.config.namespace, opts.project);

  const projectName = opts.project?.replace(/^project:/, '');
  const namespace = projectName ? 'project:' + projectName : undefined;
  const dedicated = namespace && scopeAllowed(scopes, namespace) ? namespace : undefined;
  const nonGlobal = scopes.filter(s => s !== 'global');
  const projectScopes = dedicated ? [dedicated] : nonGlobal.length ? nonGlobal : scopes;
  const pinnedScopes = dedicated
    ? (scopeAllowed(scopes, 'global') ? ['global', dedicated] : [dedicated])
    : scopes;
  const rules = core.stateTree.getNodesByTypeInScopes('rule', pinnedScopes, 20);
  const preferences = core.stateTree.getNodesByTypeInScopes('preference', pinnedScopes, 12);

  const projectNodeMap = new Map<string, Node>();
  const byName = Boolean(projectName && !dedicated);
  if (projectName && byName) {
    // A shared graph may contain hundreds of projects. Resolve the requested
    // anchor before limiting results so an unrelated project cannot displace it.
    const byId = core.stateTree.getNodeInScopes(projectName, projectScopes);
    const anchor = byId?.type === 'project' && !byId.archived
      ? byId : core.stateTree.getNodeByNameInScopes(projectName, projectScopes, 'project');
    if (anchor) {
      projectNodeMap.set(anchor.id, anchor);
      const owner = core.forNamespace(anchor.namespace ?? core.config.namespace);
      for (const node of owner.stateTree.getProjectMemories(anchor.id, 8)) projectNodeMap.set(node.id, node);
    }
  } else {
    for (const type of ['project', 'decision', 'insight', 'fact']) {
      for (const node of core.stateTree.getNodesByTypeInScopes(type, projectScopes, 8)) {
        projectNodeMap.set(node.id, node);
      }
    }
  }
  if (opts.taskId) {
    for (const n of core.stateTree.getNodesByTask(opts.taskId, projectScopes, 10)) projectNodeMap.set(n.id, n);
  }
  const latestHandoff: TaskHandoff | null = opts.taskId
    ? core.handoffStore.getLatest(opts.taskId, projectScopes)
    : byName ? null : (core.handoffStore.listRecent(projectScopes, 1)[0] ?? null);

  if (byName && !projectNodeMap.size && !rules.length && !preferences.length && !latestHandoff) {
    return 'No relevant context found.';
  }
  return buildContextBrief({
    project: (byName && projectName ? projectNodeMap.get(projectName)?.name : undefined) ?? opts.project,
    taskId: opts.taskId,
    scopes,
    rules,
    preferences,
    projectNodes: resolveScopedNodes([...projectNodeMap.values()]),
    latestHandoff,
    maxTokens: opts.maxTokens ?? 1500,
  });
}
