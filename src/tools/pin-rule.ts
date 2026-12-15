import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { pinRule } from '../service.js';
import { authorizeCaller } from '../policy/index.js';
import { propertiesSchema } from './schemas.js';
import {
  assertValidNamespace,
  extractAttribution,
  formatToolError,
  type ToolRuntimeContext,
} from './context.js';

export function registerPinRule(server: McpServer, ctx: ToolRuntimeContext): void {
  server.registerTool('engram_pin_rule', {
    description:
      'Create or update an invariant rule pinned at confidence=1.0 and exempt from confidence decay. ' +
      'Pinned global rules are always prioritized in context recall and first-turn briefs.',
    inputSchema: {
      name: z.string().min(1).max(512).describe('Canonical rule name'),
      summary: z.string().min(1).max(2000).describe('Rule specification'),
      scope: z.string().max(64).default('global').describe('Target scope/namespace (default: "global")'),
      properties: propertiesSchema.describe('Optional additional metadata'),
      task_id: z.string().max(128).optional().describe('Optional task ID attribution'),
      idempotency_key: z.string().max(128).optional().describe('Deduplication key for safe retries'),
    },
  }, async (input) => {
    try {
      const caller = ctx.getCaller();
      const scope = assertValidNamespace(input.scope ?? 'global');
      await authorizeCaller(ctx.policy, caller, 'engram_pin_rule', {
        ...input,
        namespace: scope,
        scope,
      });

      const { value: result, replayed } = await ctx.core.idempotencyStore.run(
        input.idempotency_key,
        scope,
        'engram_pin_rule',
        () => pinRule(ctx.core, {
          name: input.name,
          summary: input.summary,
          scope,
          properties: input.properties,
          attribution: extractAttribution(caller, { task_id: input.task_id }),
        }),
        { name: input.name, summary: input.summary, scope, properties: input.properties },
      );

      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify(replayed ? { ...result, idempotent_replay: true } : result),
        }],
      };
    } catch (err) {
      return formatToolError(err);
    }
  });
}
