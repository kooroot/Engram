import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { EventLog } from '../db/event-log.js';
import type { StateTree } from '../db/state-tree.js';
import type { VectorStore } from '../db/vector-store.js';
import type { EngineCache } from '../engine/cache.js';
import type { EmbeddingProvider } from '../embeddings/index.js';
import type { UsageLog } from '../db/usage-log.js';
import { withUsageTracking } from '../db/usage-log.js';

import { registerLogEvent, registerLogEventV2 } from './log-event.js';
import { registerMutateState, registerMutateStateV2 } from './mutate-state.js';
import { registerLinkEntities, registerLinkEntitiesV2 } from './link-entities.js';
import { registerQueryEngram, registerQueryEngramV2 } from './query-engram.js';
import { registerSearchMemory, registerSearchMemoryV2 } from './search-memory.js';
import { registerGetContext, registerGetContextV2 } from './get-context.js';
import { registerMergeNodes, registerMergeNodesV2 } from './merge-nodes.js';
import { registerContextBrief } from './context-brief.js';
import { registerHandoffPack } from './handoff-pack.js';
import { registerPinRule } from './pin-rule.js';
import type { ToolModule, ToolRuntimeContext } from './context.js';

export type { ToolModule, ToolRuntimeContext } from './context.js';

export interface UsageTrackingOptions {
  usageLog: UsageLog;
  namespace: string;
  getAgentId?: () => string | undefined;
}

export interface RegisterEngramToolsOptions {
  trackUsage?: boolean;
  extraModules?: ReadonlyArray<ToolModule>;
}

/**
 * Built-in Engram v2 tool module (7 core tools + 3 multi-agent tools).
 */
export const CoreEngramToolModule: ToolModule = {
  name: 'engram-core',
  register(server: McpServer, ctx: ToolRuntimeContext): void {
    registerLogEventV2(server, ctx);
    registerMutateStateV2(server, ctx);
    registerLinkEntitiesV2(server, ctx);
    registerQueryEngramV2(server, ctx);
    registerSearchMemoryV2(server, ctx);
    registerGetContextV2(server, ctx);
    registerMergeNodesV2(server, ctx);
    registerContextBrief(server, ctx);
    registerHandoffPack(server, ctx);
    registerPinRule(server, ctx);
  },
};

/**
 * Engram v2 registration entry point: wraps the MCP server with usage +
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

/**
 * Legacy v0.x positional tool registration (retained for backward compatibility).
 */
export function registerAllTools(
  server: McpServer,
  eventLog: EventLog,
  stateTree: StateTree,
  vectorStore: VectorStore,
  cache: EngineCache,
  embeddingProvider: EmbeddingProvider | null,
  tracking?: UsageTrackingOptions,
): void {
  const target = tracking
    ? withUsageTracking(server, rec => tracking.usageLog.record(rec), tracking.namespace, tracking.getAgentId)
    : server;

  registerLogEvent(target, eventLog);
  registerMutateState(target, stateTree, cache);
  registerLinkEntities(target, stateTree, cache);
  registerQueryEngram(target, stateTree);
  registerSearchMemory(target, vectorStore, embeddingProvider);
  registerGetContext(target, stateTree, vectorStore, cache, embeddingProvider);
  registerMergeNodes(target, stateTree, cache);
}
