/**
 * PolicyHook & CallerContext seam (Effect v4, plan §3.4).
 *
 * Keeps a clean Effect service boundary between Engram's transport/tool layer
 * and future external policy/approval engines (PolicyGateLive). Phase 1–2 ships
 * `ScopeOnlyPolicyLive` which enforces per-caller read/write scope whitelists.
 */
import { Context, Effect, Exit, Layer, Schema } from 'effect';

export interface CallerContext {
  /** Calling agent identifier (e.g. "claude-code", "openai-dot", "claude-duet", "manus-v2"). */
  readonly agentId: string;
  /** Optional orchestrator role (e.g. "lead", "coder", "researcher"). */
  readonly role?: string;
  /** Optional active task ID for attribution & handoffs. */
  readonly taskId?: string;
  /** Preferred default write namespace bound to this token/caller. */
  readonly defaultNamespace?: string;
  /** Allowed read scopes (exact names, prefix wildcards like "project:*", or "*"). */
  readonly readScopes: ReadonlyArray<string>;
  /** Allowed write scopes (exact names, prefix wildcards like "project:*", or "*"). */
  readonly writeScopes: ReadonlyArray<string>;
}

export class EngramPolicyError extends Schema.TaggedError<EngramPolicyError>()(
  'EngramPolicyError',
  {
    code: Schema.Literals(['SCOPE_DENIED', 'POLICY_DENIED', 'APPROVAL_REQUIRED']),
    message: Schema.String,
  },
) {}

export interface PolicyHookService {
  readonly authorize: (
    caller: CallerContext,
    tool: string,
    input: unknown,
  ) => Effect.Effect<void, EngramPolicyError>;
}

export class PolicyHook extends Context.Service<PolicyHook, PolicyHookService>()(
  'engram/PolicyHook',
) {}

const WRITE_TOOLS = new Set([
  'mutate_state',
  'link_entities',
  'merge_nodes',
  'log_event',
  'engram_pin_rule',
  'engram_handoff_write',
  'import_bundle',
]);

/**
 * Match a target scope against an allowlist. Supports:
 * - exact match (`"project:hub"`)
 * - global wildcard (`"*"`)
 * - prefix wildcard (`"project:*"` matches `"project:hub"` and `"project:a"`)
 */
export function scopeAllowed(allowed: ReadonlyArray<string>, target: string): boolean {
  for (const rule of allowed) {
    if (rule === '*' || rule === target) return true;
    if (rule.endsWith('*')) {
      const prefix = rule.slice(0, -1);
      if (target.startsWith(prefix)) return true;
    }
  }
  return false;
}

function isWriteCall(tool: string, input: unknown): boolean {
  if (WRITE_TOOLS.has(tool)) return true;
  if (tool === 'engram_handoff_pack') {
    const mode = (input as { mode?: unknown } | null | undefined)?.mode;
    return mode === 'write';
  }
  return false;
}

function extractTargetWriteNamespace(caller: CallerContext, input: unknown): string | undefined {
  const obj = (input && typeof input === 'object') ? (input as Record<string, unknown>) : undefined;
  const fromInput = typeof obj?.['namespace'] === 'string'
    ? obj['namespace']
    : (typeof obj?.['scope'] === 'string' ? obj['scope'] : undefined);
  return fromInput ?? caller.defaultNamespace;
}

function extractRequestedReadScopes(input: unknown): string[] {
  const obj = (input && typeof input === 'object') ? (input as Record<string, unknown>) : undefined;
  if (!obj) return [];
  const out: string[] = [];
  if (typeof obj['namespace'] === 'string') out.push(obj['namespace']);
  if (Array.isArray(obj['read_scopes'])) {
    for (const s of obj['read_scopes']) {
      if (typeof s === 'string' && s.trim()) out.push(s.trim());
    }
  }
  return out;
}

export const ScopeOnlyPolicyService: PolicyHookService = {
  authorize: (caller, tool, input) => {
    if (isWriteCall(tool, input)) {
      const targetNs = extractTargetWriteNamespace(caller, input);
      if (targetNs && !scopeAllowed(caller.writeScopes, targetNs)) {
        return Effect.fail(
          new EngramPolicyError({
            code: 'SCOPE_DENIED',
            message: `Agent '${caller.agentId}' is not permitted to write to scope '${targetNs}' (tool: ${tool})`,
          }),
        );
      }
      if (!targetNs && caller.writeScopes.length === 0) {
        return Effect.fail(
          new EngramPolicyError({
            code: 'SCOPE_DENIED',
            message: `Agent '${caller.agentId}' has no write scopes (tool: ${tool})`,
          }),
        );
      }
      return Effect.void;
    }

    // Read path: verify any explicitly requested scopes are authorized
    const requested = extractRequestedReadScopes(input);
    for (const scope of requested) {
      if (!scopeAllowed(caller.readScopes, scope)) {
        return Effect.fail(
          new EngramPolicyError({
            code: 'SCOPE_DENIED',
            message: `Agent '${caller.agentId}' is not permitted to read scope '${scope}' (tool: ${tool})`,
          }),
        );
      }
    }
    return Effect.void;
  },
};

/** Default PolicyHook Layer: enforces CallerContext read/write scope whitelists. */
export const ScopeOnlyPolicyLive = Layer.succeed(PolicyHook, ScopeOnlyPolicyService);

/** Permissive PolicyHook Layer for trusted local setups or unit tests. */
export const AllowAllPolicyLive = Layer.succeed(PolicyHook, {
  authorize: () => Effect.void,
});

/**
 * Helper to bridge an Effect `PolicyHookService` into Promise-based handlers
 * (MCP tool callbacks, Hono REST endpoints). Rethrows `EngramPolicyError` directly.
 */
export async function authorizeCaller(
  policy: PolicyHookService,
  caller: CallerContext,
  tool: string,
  input: unknown,
): Promise<void> {
  const exit = await Effect.runPromiseExit(policy.authorize(caller, tool, input));
  if (Exit.isFailure(exit)) {
    const reasons = exit.cause.reasons;
    for (const r of reasons) {
      if (r._tag === 'Fail') {
        throw r.error;
      }
      if (r._tag === 'Die') {
        throw r.defect;
      }
    }
    throw new EngramPolicyError({
      code: 'POLICY_DENIED',
      message: `Policy check failed for ${tool}`,
    });
  }
}

/**
 * Default CallerContext for local stdio MCP sessions and CLI invocations.
 * Reads optional `ENGRAM_AGENT_ID`, `ENGRAM_AGENT_ROLE`, `ENGRAM_READ_SCOPES`.
 */
export function createLocalCallerContext(namespace: string): CallerContext {
  const envScopes = process.env['ENGRAM_READ_SCOPES']
    ?.split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return {
    agentId: process.env['ENGRAM_AGENT_ID']?.trim() || 'local-stdio',
    role: process.env['ENGRAM_AGENT_ROLE']?.trim() || undefined,
    defaultNamespace: namespace,
    readScopes: envScopes && envScopes.length > 0 ? envScopes : [namespace],
    writeScopes: ['*'],
  };
}
