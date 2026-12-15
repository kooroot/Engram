import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { EngramCore } from '../service.js';
import type { MutationAttribution } from '../types/index.js';
import {
  EngramPolicyError,
  type CallerContext,
  type PolicyHookService,
} from '../policy/index.js';
import { normalizeReadScopes } from '../engine/scopes.js';
import { IdempotencyConflictError } from '../db/idempotency.js';

export const NAMESPACE_REGEX = /^[a-zA-Z0-9_\-.:]+$/;

export function assertValidNamespace(ns: string): string {
  if (!ns || ns.length > 64 || !NAMESPACE_REGEX.test(ns)) {
    throw new Error(`Invalid namespace format: '${ns}'`);
  }
  return ns;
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
    for (const s of input.read_scopes) {
      if (s !== '*') assertValidNamespace(s);
    }
    return { scopes: normalizeReadScopes(ctx.core.config.namespace, input.read_scopes), caller };
  }
  if (input.namespace) {
    assertValidNamespace(input.namespace);
    return { scopes: [input.namespace], caller };
  }
  const nonWildcard = caller.readScopes.filter(s => s !== '*');
  if (nonWildcard.length > 0 && !caller.readScopes.some(s => s.endsWith('*'))) {
    return { scopes: normalizeReadScopes(ctx.core.config.namespace, nonWildcard), caller };
  }
  const fallback = caller.defaultNamespace ?? ctx.core.config.namespace;
  return { scopes: [fallback], caller };
}

export function extractAttribution(
  caller: CallerContext,
  input: { task_id?: string; role?: string },
): MutationAttribution {
  return {
    source_agent: caller.agentId,
    role: input.role ?? caller.role ?? null,
    task_id: input.task_id ?? caller.taskId ?? null,
  };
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
  if (err instanceof IdempotencyConflictError) {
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
