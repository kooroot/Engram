import type { Node, MutationAttribution, TaskHandoff, HandoffStatus } from '../types/index.js';
import type { EngramCore } from './core.js';

/** Resolve a node by ID or name */
function resolveNode(core: EngramCore, idOrName: string): Node | null {
  return core.stateTree.getNode(idOrName) ?? core.stateTree.getNodeByName(idOrName);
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
  const existing = scopedCore.stateTree.getNodeByName(input.name, 'rule');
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
