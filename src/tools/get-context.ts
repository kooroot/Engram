import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { scopeCacheKey } from '../engine/scopes.js';
import { recallContext } from '../service/context.js';
import { authorizeCaller } from '../policy/index.js';
import {
  formatToolError,
  resolveReadScopes,
  type ToolRuntimeContext,
} from './context.js';

export function registerGetContext(server: McpServer, ctx: ToolRuntimeContext): void {
  server.registerTool('get_context', {
    description:
      'Fetch relevant context from the memory graph for injection into the LLM prompt. ' +
      'Supports multi-scope reads (e.g. ["global", "project:foo"]) with pinned global rules always prioritized.',
    inputSchema: {
      topic: z.string().max(1000).optional().describe('Natural language topic to find context for'),
      entities: z.array(z.string().max(512)).max(20).optional().describe('Known entity names or IDs to include'),
      max_tokens: z.number().min(100).max(8000).default(2000).describe('Token budget for the response'),
      strategy: z.enum(['graph', 'semantic', 'hybrid']).default('hybrid')
        .describe('Search strategy: graph (fast, structured), semantic (fuzzy), hybrid (both)'),
      namespace: z.string().max(64).optional().describe('Optional single scope/namespace override'),
      read_scopes: z.array(z.string().max(64)).max(16).optional()
        .describe('Optional multi-scope read list (e.g. ["global", "project:app"])'),
      task_id: z.string().max(128).optional().describe('Optional task ID to include task-attributed nodes'),
    },
  }, async ({ topic, entities, max_tokens, strategy, namespace, read_scopes, task_id }) => {
    try {
      const { scopes, caller } = resolveReadScopes(ctx, { namespace, read_scopes });
      await authorizeCaller(ctx.policy, caller, 'get_context', {
        topic,
        entities,
        max_tokens,
        strategy,
        namespace,
        read_scopes: scopes,
        task_id,
      });

      const scopeKey = scopeCacheKey(scopes);
      const cacheKey = createHash('sha256')
        .update(JSON.stringify({ topic, entities, max_tokens, strategy, scopeKey, task_id }))
        .digest('hex');

      const cached = ctx.core.cache.getContext(cacheKey);
      if (cached) {
        return { content: [{ type: 'text' as const, text: cached }] };
      }

      const { text, nodeIds } = await recallContext(ctx.core, {
        topic, entities, strategy, readScopes: scopes, maxTokens: max_tokens, taskId: task_id,
      });
      if (nodeIds.length) ctx.core.cache.setContext(cacheKey, text, nodeIds, scopes);
      return { content: [{ type: 'text' as const, text }] };
    } catch (err) {
      return formatToolError(err);
    }
  });
}
