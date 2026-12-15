/**
 * Effect v4 service layer for Engram v3.
 *
 * Exposes `EngramService`, `PolicyHook`, and `ToolRegistry` as typed Effect
 * services so Engram can be imported directly into an `agent-hub` monorepo
 * (`packages/engram`) and composed with external `PolicyGateLive` or `hub_*`
 * tool modules via `Layer.merge` / `Layer.provide` without modifying Engram.
 */
import * as commands from '../service/commands.js';
import { Context, Effect, Layer, Schema } from 'effect';
import type { ConfigOverrides } from '../config/index.js';
import {
  createEngramCore,
  getContext,
  getContextBrief,
  getStatus,
  runMaintenanceCycle,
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
import { assertValidNamespace, assertValidReadScope } from '../tools/context.js';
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
          const { value, replayed } = await commands.mutate(core.forNamespace(ns), caller, input);
          return replayed ? { ...value, idempotent_replay: true } : value;
        });
      }),

    linkEntities: (caller, input) =>
      Effect.gen(function* () {
        const ns = yield* wrapSync('INVALID_NAMESPACE', () => resolveTargetNs(caller, input.namespace));
        yield* policy.authorize(caller, 'link_entities', { ...input, namespace: ns });
        return yield* wrapAsync('LINK_FAILED', async () => {
          const { value, replayed } = await commands.link(core.forNamespace(ns), caller, input);
          return replayed ? { ...value, idempotent_replay: true } : value;
        });
      }),

    mergeNodes: (caller, input) =>
      Effect.gen(function* () {
        const ns = yield* wrapSync('INVALID_NAMESPACE', () => resolveTargetNs(caller, input.namespace));
        yield* policy.authorize(caller, 'merge_nodes', { ...input, namespace: ns });
        return yield* wrapAsync('MERGE_FAILED', async () => {
          const { value } = await commands.merge(core.forNamespace(ns), caller, input);
          return value;
        });
      }),

    logEvent: (caller, input) =>
      Effect.gen(function* () {
        const ns = yield* wrapSync('INVALID_NAMESPACE', () => resolveTargetNs(caller, input.namespace));
        yield* policy.authorize(caller, 'log_event', { ...input, namespace: ns });
        return yield* wrapAsync('LOG_EVENT_FAILED', async () => {
          const { value } = await commands.logEvent(core.forNamespace(ns), caller, input);
          return value;
        });
      }),

    getContext: (caller, input) =>
      Effect.gen(function* () {
        const readScopes = yield* wrapSync('INVALID_NAMESPACE', () => input.read_scopes?.length
          ? input.read_scopes.map(assertValidReadScope)
          : [assertValidNamespace(input.namespace ?? caller.defaultNamespace ?? core.config.namespace)]);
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
            defaultNamespace: caller.defaultNamespace ?? core.config.namespace,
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
          const { value } = await commands.handoff(core.forNamespace(ns), caller, input);
          return value;
        });
      }),

    handoffRead: (caller, input) =>
      Effect.gen(function* () {
        const scopes = yield* wrapSync('INVALID_NAMESPACE', () => input.read_scopes?.length
          ? input.read_scopes.map(assertValidReadScope)
          : [assertValidNamespace(caller.defaultNamespace ?? core.config.namespace)]);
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
          const { value } = await commands.pin(core, caller, input);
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
