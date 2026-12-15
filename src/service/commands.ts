// Called only after the transport has authorized the target namespace.
// Hash the same normalized inputs that are written to SQLite on every transport.
import type { CallerContext } from '../policy/index.js';
import type { EventSource, EventType, LinkOp, MutationOp } from '../types/index.js';
import type { EngramCore } from './core.js';
import { mergeNodes, pinRule, writeHandoff, type PinRuleInput, type WriteHandoffServiceInput } from './writes.js';

interface WriteOptions {
  idempotency_key?: string;
  task_id?: string;
}

function attribution(caller: CallerContext, input: WriteOptions) {
  return {
    source_agent: caller.agentId,
    role: caller.role ?? null,
    task_id: input.task_id ?? caller.taskId ?? null,
  };
}

export function mutate(core: EngramCore, caller: CallerContext, input: WriteOptions & { operations: MutationOp[] }) {
  const namespace = core.config.namespace;
  const attr = attribution(caller, input);
  const ops = input.operations;
  return core.idempotencyStore.run(input.idempotency_key, namespace, 'mutate_state', () => {
    const result = core.stateTree.mutate(ops, attr);
    for (const r of result.results) core.cache.invalidateNode(r.node_id);
    core.cache.invalidateNamespace(namespace);
    return { ...result, namespace };
  }, { ops, attr });
}

export function link(core: EngramCore, caller: CallerContext, input: WriteOptions & { operations: LinkOp[] }) {
  const namespace = core.config.namespace;
  const attr = attribution(caller, input);
  const ops = input.operations;
  return core.idempotencyStore.run(input.idempotency_key, namespace, 'link_entities', () => {
    const result = core.stateTree.link(ops, attr);
    for (const op of ops) {
      if ('source_id' in op && op.source_id) core.cache.invalidateNode(op.source_id);
      if ('target_id' in op && op.target_id) core.cache.invalidateNode(op.target_id);
    }
    core.cache.invalidateNamespace(namespace);
    return { ...result, namespace };
  }, { ops, attr });
}

export function merge(core: EngramCore, caller: CallerContext, input: WriteOptions & { source_id: string; target_id: string }) {
  const namespace = core.config.namespace;
  const attr = attribution(caller, input);
  const { source_id, target_id } = input;
  return core.idempotencyStore.run(input.idempotency_key, namespace, 'merge_nodes', () => {
    const result = mergeNodes(core, source_id, target_id, attr);
    core.cache.invalidateNode(source_id);
    core.cache.invalidateNode(target_id);
    core.cache.invalidateNamespace(namespace);
    return { ...result, namespace };
  }, { source_id, target_id, attr });
}

export function logEvent(core: EngramCore, caller: CallerContext, input: WriteOptions & {
  type: EventType;
  source?: EventSource;
  session_id?: string;
  content: Record<string, unknown>;
  role?: string;
}) {
  const event = {
    type: input.type,
    source: input.source ?? 'agent',
    session_id: input.session_id,
    content: input.content,
    agent_id: caller.agentId,
    role: input.role ?? caller.role ?? null,
    task_id: input.task_id ?? caller.taskId ?? null,
  };
  return core.idempotencyStore.run(input.idempotency_key, core.config.namespace, 'log_event',
    () => core.eventLog.append(event), event);
}

export function pin(core: EngramCore, caller: CallerContext, input: WriteOptions & Omit<PinRuleInput, 'attribution'>) {
  const rule = {
    name: input.name,
    summary: input.summary,
    scope: input.scope ?? 'global',
    properties: input.properties,
    attribution: attribution(caller, input),
  };
  return core.idempotencyStore.run(input.idempotency_key, rule.scope, 'engram_pin_rule',
    () => pinRule(core, rule), rule);
}

export function handoff(core: EngramCore, caller: CallerContext,
  input: WriteOptions & Omit<WriteHandoffServiceInput, 'from_agent' | 'namespace'>,
) {
  const packet = {
    task_id: input.task_id,
    namespace: core.config.namespace,
    from_agent: caller.agentId,
    from_role: input.from_role ?? caller.role ?? null,
    to_role: input.to_role ?? null,
    status: input.status ?? 'handoff',
    summary: input.summary.trim(),
    artifacts: input.artifacts ?? [],
    open_issues: input.open_issues ?? [],
  };
  return core.idempotencyStore.run(input.idempotency_key, packet.namespace, 'engram_handoff_pack',
    () => writeHandoff(core, packet), packet);
}
