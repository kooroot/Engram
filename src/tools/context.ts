import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { EngramCore } from '../service.js';
import {
  EngramPolicyError,
  type CallerContext,
  type PolicyHookService,
} from '../policy/index.js';
import { normalizeReadScopes } from '../engine/scopes.js';
import { VersionConflictError } from '../db/state-tree.js';
import { IdempotencyConflictError } from '../db/idempotency.js';

export const NAMESPACE_REGEX = /^[a-zA-Z0-9_\-.:]+$/;
export const READ_SCOPE_REGEX = /^(?:\*|[a-zA-Z0-9_\-.:]+\*?)$/;

export function assertValidNamespace(ns: string): string {
  if (!ns || ns.length > 64 || !NAMESPACE_REGEX.test(ns)) {
    throw new Error(`Invalid namespace format: '${ns}'`);
  }
  return ns;
}

export function assertValidReadScope(scope: string): string {
  if (!scope || scope.length > 64 || !READ_SCOPE_REGEX.test(scope)) {
    throw new Error(`Invalid read scope format: '${scope}'`);
  }
  return scope;
}

export interface ToolRuntimeContext {
  readonly core: EngramCore;
  readonly getCaller: () => CallerContext;
  readonly policy: PolicyHookService;
}

/**
 * Pluggable MCP tool module interface. Future orchestrator modules (e.g.
 * `hub_*` tools) implement this interface to mount onto the same `/mcp`
 * server alongside Engram's built-in 10 tools.
 */
export interface ToolModule {
  readonly name: string;
  register(server: McpServer, ctx: ToolRuntimeContext): void;
}

export function resolveWriteCore(
  ctx: ToolRuntimeContext,
  requestedNamespace?: string,
): { scopedCore: EngramCore; namespace: string; caller: CallerContext } {
  const caller = ctx.getCaller();
  const targetNs = requestedNamespace ?? caller.defaultNamespace ?? ctx.core.config.namespace;
  assertValidNamespace(targetNs);
  return {
    scopedCore: ctx.core.forNamespace(targetNs),
    namespace: targetNs,
    caller,
  };
}

export function resolveReadScopes(
  ctx: ToolRuntimeContext,
  input: { namespace?: string; read_scopes?: string[] },
): { scopes: string[]; caller: CallerContext } {
  const caller = ctx.getCaller();
  if (input.read_scopes && input.read_scopes.length > 0) {
    for (const s of input.read_scopes) assertValidReadScope(s);
    return { scopes: normalizeReadScopes(ctx.core.config.namespace, input.read_scopes), caller };
  }
  if (input.namespace) {
    assertValidNamespace(input.namespace);
    return { scopes: [input.namespace], caller };
  }
  // Grants are a ceiling. Only an explicit read_scopes request may fan out.
  return { scopes: [assertValidNamespace(caller.defaultNamespace ?? ctx.core.config.namespace)], caller };
}

export function formatToolError(err: unknown): {
  content: [{ type: 'text'; text: string }];
  isError: true;
} {
  if (
    err instanceof EngramPolicyError
    || (err && typeof err === 'object' && (err as { _tag?: unknown })._tag === 'EngramPolicyError')
  ) {
    const pe = err as { code: string; message: string };
    return {
      content: [{
        type: 'text' as const,
        text: JSON.stringify({ error: pe.code, message: pe.message }),
      }],
      isError: true,
    };
  }
  if (err instanceof IdempotencyConflictError || err instanceof VersionConflictError) {
    return {
      content: [{
        type: 'text' as const,
        text: JSON.stringify({ error: err.code, message: err.message }),
      }],
      isError: true,
    };
  }
  return {
    content: [{
      type: 'text' as const,
      text: `Error: ${err instanceof Error ? err.message : String(err)}`,
    }],
    isError: true,
  };
}
