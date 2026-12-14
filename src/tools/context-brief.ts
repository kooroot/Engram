import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getContextBrief } from '../service.js';
import {
  authorizeCaller,
  EngramPolicyError,
  type CallerContext,
  type PolicyHookService,
} from '../policy/index.js';
import { buildHierarchyScopes, normalizeReadScopes } from '../engine/scopes.js';
import {
  assertValidNamespace,
  formatToolError,
  type ToolRuntimeContext,
} from './context.js';

export interface BriefScopeResolutionInput {
  readonly policy: PolicyHookService;
  readonly caller: CallerContext;
  readonly defaultNamespace: string;
  readonly project?: string;
  readonly task_id?: string;
  readonly read_scopes?: readonly string[];
}

/**
 * Shared Fail-Closed scope resolution & authorization for `engram_context_brief`
 * (MCP tool) and `POST /api/brief` (REST).
 *
 * - Explicit `read_scopes`: authorizes every requested scope; any denial fails closed.
 * - Inferred hierarchy (`global` + `project:<x>` or caller default): gracefully omits
 *   `'global'` only when another scope IS authorized. If zero scopes are authorized
 *   (e.g. `['global']` alone with no global read grant), explicitly throws `SCOPE_DENIED`.
 */
export async function resolveAndAuthorizeBriefScopes(
  opts: BriefScopeResolutionInput,
): Promise<string[]> {
  const { policy, caller, defaultNamespace, project, task_id, read_scopes } = opts;

  const explicitRequest = Boolean(read_scopes && read_scopes.length > 0);
  let effectiveScopes: string[];

  if (explicitRequest) {
    for (const s of read_scopes!) {
      if (s !== '*') assertValidNamespace(s);
    }
    effectiveScopes = normalizeReadScopes(defaultNamespace, read_scopes);
    await authorizeCaller(policy, caller, 'engram_context_brief', {
      project,
      task_id,
      read_scopes: effectiveScopes,
    });
    return effectiveScopes;
  }

  if (project) {
    effectiveScopes = buildHierarchyScopes({
      project,
      fallbackNamespace: caller.defaultNamespace ?? defaultNamespace,
    });
  } else {
    const nonWildcard = caller.readScopes.filter(s => s !== '*');
    const base = nonWildcard.length > 0 && !caller.readScopes.some(s => s.endsWith('*'))
      ? normalizeReadScopes(defaultNamespace, nonWildcard)
      : [caller.defaultNamespace ?? defaultNamespace];
    effectiveScopes = base.includes('global') ? base : ['global', ...base];
  }

  const authorized: string[] = [];
  let deferredGlobalError: unknown = null;

  for (const scope of effectiveScopes) {
    try {
      await authorizeCaller(policy, caller, 'engram_context_brief', {
        project,
        task_id,
        read_scopes: [scope],
      });
      authorized.push(scope);
    } catch (err) {
      if (scope !== 'global') throw err;
      deferredGlobalError = err;
    }
  }

  // Fail-closed: if `effectiveScopes` contained only 'global' (or nothing passed),
  // never fall back to unauthorized scopes — rethrow SCOPE_DENIED explicitly.
  if (authorized.length === 0) {
    if (deferredGlobalError) throw deferredGlobalError;
    throw new EngramPolicyError({
      code: 'SCOPE_DENIED',
      message: `Agent '${caller.agentId}' has no authorized read scopes for engram_context_brief`,
    });
  }

  return authorized;
}

export function registerContextBrief(server: McpServer, ctx: ToolRuntimeContext): void {
  server.registerTool('engram_context_brief', {
    description:
      'One-shot first-turn context brief for multi-agent sessions. ' +
      'Returns pinned global rules/preferences + latest active task handoff + key project decisions inside a strict token budget.',
    inputSchema: {
      project: z.string().max(64).optional()
        .describe('Project identifier or scope (e.g. "agent-hub" or "project:agent-hub")'),
      task_id: z.string().max(128).optional()
        .describe('Active task ID to pull the latest handoff packet and task-scoped nodes'),
      max_tokens: z.number().min(100).max(8000).default(1500)
        .describe('Maximum token budget for the brief (default 1500)'),
      read_scopes: z.array(z.string().max(64)).max(16).optional()
        .describe('Explicit scopes to read (overrides default global + project hierarchy)'),
    },
  }, async ({ project, task_id, max_tokens, read_scopes }) => {
    try {
      const caller = ctx.getCaller();
      const effectiveScopes = await resolveAndAuthorizeBriefScopes({
        policy: ctx.policy,
        caller,
        defaultNamespace: ctx.core.config.namespace,
        project,
        task_id,
        read_scopes,
      });

      const brief = getContextBrief(ctx.core, {
        project,
        taskId: task_id ?? caller.taskId,
        maxTokens: max_tokens,
        readScopes: effectiveScopes,
      });

      return {
        content: [{ type: 'text' as const, text: brief }],
      };
    } catch (err) {
      return formatToolError(err);
    }
  });
}
