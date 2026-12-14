import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getContextBrief } from '../service.js';
import { authorizeCaller } from '../policy/index.js';
import { buildHierarchyScopes } from '../engine/scopes.js';
import {
  formatToolError,
  resolveReadScopes,
  type ToolRuntimeContext,
} from './context.js';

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
      let effectiveScopes: string[];
      if (read_scopes && read_scopes.length > 0) {
        effectiveScopes = resolveReadScopes(ctx, { read_scopes }).scopes;
      } else if (project) {
        effectiveScopes = buildHierarchyScopes({
          project,
          fallbackNamespace: caller.defaultNamespace ?? ctx.core.config.namespace,
        });
      } else {
        const base = resolveReadScopes(ctx, {}).scopes;
        effectiveScopes = base.includes('global') ? base : ['global', ...base];
      }

      // Authorize every scope we intend to read (or filter gracefully to authorized scopes when hierarchy was inferred)
      const explicitRequest = Boolean(read_scopes && read_scopes.length > 0);
      if (explicitRequest) {
        await authorizeCaller(ctx.policy, caller, 'engram_context_brief', {
          project,
          task_id,
          read_scopes: effectiveScopes,
        });
      } else {
        // Check authorization per inferred scope; require at least the primary project/default scope
        const authorized: string[] = [];
        for (const scope of effectiveScopes) {
          try {
            await authorizeCaller(ctx.policy, caller, 'engram_context_brief', {
              project,
              task_id,
              read_scopes: [scope],
            });
            authorized.push(scope);
          } catch (err) {
            if (scope !== 'global') throw err;
          }
        }
        effectiveScopes = authorized.length > 0 ? authorized : effectiveScopes;
      }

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
