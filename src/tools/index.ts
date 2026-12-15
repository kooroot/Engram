import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { withUsageTracking } from '../db/usage-log.js';

import { registerLogEvent } from './log-event.js';
import { registerMutateState } from './mutate-state.js';
import { registerLinkEntities } from './link-entities.js';
import { registerQueryEngram } from './query-engram.js';
import { registerSearchMemory } from './search-memory.js';
import { registerGetContext } from './get-context.js';
import { registerMergeNodes } from './merge-nodes.js';
import { registerContextBrief } from './context-brief.js';
import { registerHandoffPack } from './handoff-pack.js';
import { registerPinRule } from './pin-rule.js';
import type { ToolModule, ToolRuntimeContext } from './context.js';

export type { ToolModule, ToolRuntimeContext } from './context.js';

export interface RegisterEngramToolsOptions {
  trackUsage?: boolean;
  extraModules?: ReadonlyArray<ToolModule>;
}

/**
 * Built-in Engram v3 tool module (7 core tools + 3 multi-agent tools).
 */
export const CoreEngramToolModule: ToolModule = {
  name: 'engram-core',
  register(server: McpServer, ctx: ToolRuntimeContext): void {
    registerLogEvent(server, ctx);
    registerMutateState(server, ctx);
    registerLinkEntities(server, ctx);
    registerQueryEngram(server, ctx);
    registerSearchMemory(server, ctx);
    registerGetContext(server, ctx);
    registerMergeNodes(server, ctx);
    registerContextBrief(server, ctx);
    registerHandoffPack(server, ctx);
    registerPinRule(server, ctx);
  },
};

/**
 * Engram v3 registration entry point: wraps the MCP server with usage +
 * agent_id tracking, mounts all 10 built-in Engram tools, and mounts any
 * external orchestrator `ToolModule`s (e.g. `hub_*` tools).
 */
export function registerEngramTools(
  server: McpServer,
  ctx: ToolRuntimeContext,
  opts: RegisterEngramToolsOptions = {},
): void {
  const defaultNs = ctx.getCaller().defaultNamespace ?? ctx.core.config.namespace;
  const target = (opts.trackUsage ?? true)
    ? withUsageTracking(
        server,
        rec => ctx.core.usageLog.record(rec),
        defaultNs,
        () => ctx.getCaller().agentId,
      )
    : server;

  CoreEngramToolModule.register(target, ctx);

  if (opts.extraModules) {
    for (const mod of opts.extraModules) {
      mod.register(target, ctx);
    }
  }
}
