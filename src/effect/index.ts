/**
 * Effect v4 service layer for Engram v2 (plan §3.1, §3.4, Phase 3 & Phase 4).
 *
 * Exposes `EngramService`, `PolicyHook`, and `ToolRegistry` as typed Effect
 * services so Engram can be imported directly into an `agent-hub` monorepo
 * (`packages/engram`) and composed with external `PolicyGateLive` or `hub_*`
 * tool modules via `Layer.merge` / `Layer.provide` without modifying Engram.
 */
import { Context, Effect, Layer, Schema } from 'effect';
import type { ConfigOverrides } from '../config/index.js';
import {
  createEngramCore,
  getContext,
  getContextBrief,
  getStatus,
  pinRule,
  runMaintenanceCycle,
  writeHandoff,
  type ContextStrategy,
  type CreateCoreOptions,
  type EngramCore,
  type MaintenanceCycleReport,
  type StatusInfo,
} from '../service.js';
import type {
  Event,
  EventSource,
  EventType,
  HandoffStatus,
  LinkOp,
  LinkResult,
  MutationOp,
  MutationResult,
  TaskHandoff,
} from '../types/index.js';
import {
  EngramPolicyError,
  PolicyHook,
  ScopeOnlyPolicyLive,
  type CallerContext,
  type PolicyHookService,
} from '../policy/index.js';
import type { ToolModule } from '../tools/context.js';
import { assertValidNamespace } from '../tools/context.js';
import { resolveAndAuthorizeBriefScopes } from '../tools/context-brief.js';

export {
  PolicyHook,
  EngramPolicyError,
  ScopeOnlyPolicyLive,
  AllowAllPolicyLive,
  type CallerContext,
  type PolicyHookService,
} from '../policy/index.js';

export class EngramError extends Schema.TaggedError<EngramError>()(
  'EngramError',
  {
    code: Schema.String,
    message: Schema.String,
  },
) {}

export type EngramOperationError = EngramError | EngramPolicyError;

function wrapSync<T>(code: string, fn: () => T): Effect.Effect<T, EngramError> {
  return Effect.try({
    try: fn,
    catch: (err) => new EngramError({
      code,
      message: err instanceof Error ? err.message : String(err),
    }),
  });
}

function wrapAsync<T>(code: string, fn: () => Promise<T>): Effect.Effect<T, EngramError> {
  return Effect.tryPromise({
    try: fn,
    catch: (err) => new EngramError({
      code,
      message: err instanceof Error ? err.message : String(err),
    }),
  });
}

export interface EngramServiceShape {
  readonly rawCore: EngramCore;

  readonly mutateState: (
    caller: CallerContext,
    input: {
      operations: MutationOp[];
      namespace?: string;
      task_id?: string;
      idempotency_key?: string;
    },
  ) => Effect.Effect<{ results: MutationResult[]; event_id: number; idempotent_replay?: boolean }, EngramOperationError>;

  readonly linkEntities: (
    caller: CallerContext,
    input: {
      operations: LinkOp[];
      namespace?: string;
      task_id?: string;
      idempotency_key?: string;
    },
  ) => Effect.Effect<{ results: LinkResult[]; event_id: number; idempotent_replay?: boolean }, EngramOperationError>;

  readonly mergeNodes: (
    caller: CallerContext,
    input: {
      source_id: string;
      target_id: string;
      namespace?: string;
      task_id?: string;
      idempotency_key?: string;
    },
  ) => Effect.Effect<{ target_id: string; merged_edges: number; dedup_edges: number }, EngramOperationError>;

  readonly logEvent: (
    caller: CallerContext,
    input: {
      type: EventType;
      source?: EventSource;
      session_id?: string;
      content: Record<string, unknown>;
      namespace?: string;
      task_id?: string;
      role?: string;
      idempotency_key?: string;
    },
  ) => Effect.Effect<Event, EngramOperationError>;

  readonly getContext: (
    caller: CallerContext,
    input: {
      topic?: string;
      entities?: string[];
      max_tokens?: number;
      strategy?: ContextStrategy;
      namespace?: string;
      read_scopes?: string[];
    },
  ) => Effect.Effect<string, EngramOperationError>;

  readonly contextBrief: (
    caller: CallerContext,
    input?: {
      project?: string;
      task_id?: string;
      max_tokens?: number;
      read_scopes?: string[];
    },
  ) => Effect.Effect<string, EngramOperationError>;

  readonly handoffWrite: (
    caller: CallerContext,
    input: {
      task_id: string;
      summary: string;
      namespace?: string;
      status?: HandoffStatus;
      artifacts?: unknown[];
      open_issues?: unknown[];
      from_role?: string;
      to_role?: string;
      idempotency_key?: string;
    },
  ) => Effect.Effect<TaskHandoff, EngramOperationError>;

  readonly handoffRead: (
    caller: CallerContext,
    input: {
      task_id: string;
      read_scopes?: string[];
      limit?: number;
    },
  ) => Effect.Effect<{ latest: TaskHandoff | null; handoffs: TaskHandoff[] }, EngramOperationError>;

  readonly pinRule: (
    caller: CallerContext,
    input: {
      name: string;
      summary: string;
      scope?: string;
      properties?: Record<string, unknown>;
      task_id?: string;
      idempotency_key?: string;
    },
  ) => Effect.Effect<{ node_id: string; scope: string; version: number; event_id: number }, EngramOperationError>;

  readonly getStatus: (namespace?: string) => Effect.Effect<StatusInfo, EngramError>;

  readonly runMaintenance: (opts?: {
    namespace?: string;
    dryRun?: boolean;
    dedup?: boolean;
    semantic?: boolean;
    compactHistory?: boolean;
  }) => Effect.Effect<MaintenanceCycleReport, EngramError>;
}

export class EngramService extends Context.Service<EngramService, EngramServiceShape>()(
  'engram/EngramService',
) {}

export interface ToolRegistryShape {
  readonly modules: ReadonlyArray<ToolModule>;
}

/**
 * Effect service holding extra MCP `ToolModule` registrations. Orchestrators
 * can provide `Layer.succeed(ToolRegistry, { modules: [hubModule] })` and
 * compose it with Engram's service layer via `Layer.merge`.
 */
export class ToolRegistry extends Context.Service<ToolRegistry, ToolRegistryShape>()(
  'engram/ToolRegistry',
) {}

export const EmptyToolRegistryLive = Layer.succeed(ToolRegistry, { modules: [] });

export function makeToolRegistryLayer(modules: ReadonlyArray<ToolModule>): Layer.Layer<ToolRegistry> {
  return Layer.succeed(ToolRegistry, { modules });
}

export function buildEngramService(
  core: EngramCore,
  policy: PolicyHookService,
): EngramServiceShape {
  const resolveTargetNs = (caller: CallerContext, requested?: string) =>
    assertValidNamespace(requested ?? caller.defaultNamespace ?? core.config.namespace);

  return {
    rawCore: core,

    mutateState: (caller, input) =>
      Effect.gen(function* () {
        const ns = yield* wrapSync('INVALID_NAMESPACE', () => resolveTargetNs(caller, input.namespace));
        yield* policy.authorize(caller, 'mutate_state', { ...input, namespace: ns });
        return yield* wrapAsync('MUTATE_FAILED', async () => {
          const { value, replayed } = await core.idempotencyStore.run(
            input.idempotency_key,
            ns,
            'mutate_state',
            () => {
              const scoped = core.forNamespace(ns);
              const res = scoped.stateTree.mutate(input.operations, {
                source_agent: caller.agentId,
                role: caller.role ?? null,
                task_id: input.task_id ?? caller.taskId ?? null,
              });
              for (const r of res.results) core.cache.invalidateNode(r.node_id);
              core.cache.invalidateNamespace(ns);
              return res;
            },
          );
          return replayed ? { ...value, idempotent_replay: true } : value;
        });
      }),

    linkEntities: (caller, input) =>
      Effect.gen(function* () {
        const ns = yield* wrapSync('INVALID_NAMESPACE', () => resolveTargetNs(caller, input.namespace));
        yield* policy.authorize(caller, 'link_entities', { ...input, namespace: ns });
        return yield* wrapAsync('LINK_FAILED', async () => {
          const { value, replayed } = await core.idempotencyStore.run(
            input.idempotency_key,
            ns,
            'link_entities',
            () => {
              const scoped = core.forNamespace(ns);
              const res = scoped.stateTree.link(input.operations, {
                source_agent: caller.agentId,
                role: caller.role ?? null,
                task_id: input.task_id ?? caller.taskId ?? null,
              });
              for (const op of input.operations) {
                if ('source_id' in op && op.source_id) core.cache.invalidateNode(op.source_id);
                if ('target_id' in op && op.target_id) core.cache.invalidateNode(op.target_id);
              }
              core.cache.invalidateNamespace(ns);
              return res;
            },
          );
          return replayed ? { ...value, idempotent_replay: true } : value;
        });
      }),

    mergeNodes: (caller, input) =>
      Effect.gen(function* () {
        const ns = yield* wrapSync('INVALID_NAMESPACE', () => resolveTargetNs(caller, input.namespace));
        yield* policy.authorize(caller, 'merge_nodes', { ...input, namespace: ns });
        return yield* wrapAsync('MERGE_FAILED', async () => {
          const { value } = await core.idempotencyStore.run(
            input.idempotency_key,
            ns,
            'merge_nodes',
            () => {
              const scoped = core.forNamespace(ns);
              const res = scoped.stateTree.mergeNodes(input.source_id, input.target_id, {
                source_agent: caller.agentId,
                role: caller.role ?? null,
                task_id: input.task_id ?? caller.taskId ?? null,
              });
              core.cache.invalidateNode(input.source_id);
              core.cache.invalidateNode(input.target_id);
              core.cache.invalidateNamespace(ns);
              return res;
            },
          );
          return value;
        });
      }),

    logEvent: (caller, input) =>
      Effect.gen(function* () {
        const ns = yield* wrapSync('INVALID_NAMESPACE', () => resolveTargetNs(caller, input.namespace));
        yield* policy.authorize(caller, 'log_event', { ...input, namespace: ns });
        return yield* wrapAsync('LOG_EVENT_FAILED', async () => {
          const { value } = await core.idempotencyStore.run(
            input.idempotency_key,
            ns,
            'log_event',
            () => core.forNamespace(ns).eventLog.append({
              type: input.type,
              source: input.source ?? 'agent',
              session_id: input.session_id,
              content: input.content,
              agent_id: caller.agentId,
              role: input.role ?? caller.role ?? null,
              task_id: input.task_id ?? caller.taskId ?? null,
            }),
          );
          return value;
        });
      }),

    getContext: (caller, input) =>
      Effect.gen(function* () {
        const readScopes = input.read_scopes && input.read_scopes.length > 0
          ? input.read_scopes
          : (input.namespace ? [input.namespace] : [...caller.readScopes]);
        yield* policy.authorize(caller, 'get_context', { ...input, read_scopes: readScopes });
        return yield* wrapAsync('GET_CONTEXT_FAILED', () =>
          getContext(core, {
            topic: input.topic,
            entities: input.entities,
            maxTokens: input.max_tokens,
            strategy: input.strategy,
            readScopes,
          }),
        );
      }),

    contextBrief: (caller, input = {}) =>
      Effect.gen(function* () {
        const scopes = yield* Effect.tryPromise({
          try: () => resolveAndAuthorizeBriefScopes({
            policy,
            caller,
            defaultNamespace: core.config.namespace,
            project: input.project,
            task_id: input.task_id,
            read_scopes: input.read_scopes,
          }),
          catch: (err): EngramOperationError =>
            err instanceof EngramPolicyError
              || (err && typeof err === 'object' && (err as { _tag?: unknown })._tag === 'EngramPolicyError')
              ? (err as EngramPolicyError)
              : new EngramError({
                  code: 'CONTEXT_BRIEF_FAILED',
                  message: err instanceof Error ? err.message : String(err),
                }),
        });
        return yield* wrapSync('CONTEXT_BRIEF_FAILED', () =>
          getContextBrief(core, {
            project: input.project,
            taskId: input.task_id ?? caller.taskId,
            maxTokens: input.max_tokens,
            readScopes: scopes,
          }),
        );
      }),

    handoffWrite: (caller, input) =>
      Effect.gen(function* () {
        const ns = yield* wrapSync('INVALID_NAMESPACE', () => resolveTargetNs(caller, input.namespace));
        yield* policy.authorize(caller, 'engram_handoff_pack', { ...input, mode: 'write', namespace: ns });
        return yield* wrapAsync('HANDOFF_WRITE_FAILED', async () => {
          const { value } = await core.idempotencyStore.run(
            input.idempotency_key,
            ns,
            'engram_handoff_pack',
            () => writeHandoff(core, {
              task_id: input.task_id,
              namespace: ns,
              from_agent: caller.agentId,
              from_role: input.from_role ?? caller.role ?? null,
              to_role: input.to_role ?? null,
              status: input.status ?? 'handoff',
              summary: input.summary,
              artifacts: input.artifacts ?? [],
              open_issues: input.open_issues ?? [],
            }),
          );
          return value;
        });
      }),

    handoffRead: (caller, input) =>
      Effect.gen(function* () {
        const scopes = input.read_scopes && input.read_scopes.length > 0
          ? input.read_scopes
          : [...caller.readScopes];
        yield* policy.authorize(caller, 'engram_handoff_pack', { ...input, mode: 'read', read_scopes: scopes });
        return yield* wrapSync('HANDOFF_READ_FAILED', () => {
          const handoffs = core.handoffStore.listByTask(input.task_id, scopes, input.limit ?? 5);
          return { latest: handoffs[0] ?? null, handoffs };
        });
      }),

    pinRule: (caller, input) =>
      Effect.gen(function* () {
        const scope = yield* wrapSync('INVALID_NAMESPACE', () => assertValidNamespace(input.scope ?? 'global'));
        yield* policy.authorize(caller, 'engram_pin_rule', { ...input, namespace: scope, scope });
        return yield* wrapAsync('PIN_RULE_FAILED', async () => {
          const { value } = await core.idempotencyStore.run(
            input.idempotency_key,
            scope,
            'engram_pin_rule',
            () => pinRule(core, {
              name: input.name,
              summary: input.summary,
              scope,
              properties: input.properties,
              attribution: {
                source_agent: caller.agentId,
                role: caller.role ?? null,
                task_id: input.task_id ?? caller.taskId ?? null,
              },
            }),
          );
          return value;
        });
      }),

    getStatus: (namespace) =>
      wrapSync('STATUS_FAILED', () =>
        getStatus(namespace ? core.forNamespace(assertValidNamespace(namespace)) : core),
      ),

    runMaintenance: (opts = {}) =>
      wrapSync('MAINTENANCE_FAILED', () => {
        const target = opts.namespace ? core.forNamespace(assertValidNamespace(opts.namespace)) : core;
        return runMaintenanceCycle(target, opts.dryRun ?? false, {
          dedup: opts.dedup,
          semantic: opts.semantic,
          compactHistory: opts.compactHistory,
        });
      }),
  };
}

/**
 * Wrap an existing `EngramCore` into an `EngramService` Layer requiring `PolicyHook`.
 * Compose with `ScopeOnlyPolicyLive` (default) or a custom `PolicyGateLive`.
 */
export function makeEngramServiceLayer(core: EngramCore): Layer.Layer<EngramService, never, PolicyHook> {
  return Layer.effect(
    EngramService,
    Effect.gen(function* () {
      const policy = yield* PolicyHook;
      return buildEngramService(core, policy);
    }),
  );
}

/**
 * Managed `EngramService` Layer that opens SQLite on acquire and runs
 * `core.closeAsync()` on scope finalization.
 */
export function makeManagedEngramLayer(
  configOverrides: ConfigOverrides = {},
  options: CreateCoreOptions = {},
): Layer.Layer<EngramService, EngramError, PolicyHook> {
  return Layer.effect(
    EngramService,
    Effect.gen(function* () {
      const policy = yield* PolicyHook;
      const core = yield* Effect.acquireRelease(
        wrapSync('INIT_FAILED', () => createEngramCore(configOverrides, options)),
        (c) => Effect.promise(() => c.closeAsync()),
      );
      return buildEngramService(core, policy);
    }),
  );
}

/** Convenience default Layer with `ScopeOnlyPolicyLive` wired in. */
export function makeDefaultEngramLayer(
  core: EngramCore,
): Layer.Layer<EngramService> {
  return Layer.provide(makeEngramServiceLayer(core), ScopeOnlyPolicyLive);
}
