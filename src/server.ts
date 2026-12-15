import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Config } from './config/index.js';
import { createEngramCore, type EngramCore } from './service.js';
import { registerEngramTools, type ToolModule } from './tools/index.js';
import type { EmbeddingProvider } from './embeddings/index.js';
import {
  createLocalCallerContext,
  ScopeOnlyPolicyService,
  type CallerContext,
  type PolicyHookService,
} from './policy/index.js';
import { readEngramEnv } from './config/load-env-file.js';
import { ENGRAM_VERSION } from './version.js';

export interface EngramServer {
  mcpServer: McpServer;
  core: EngramCore;
  // Direct access for tests and advanced integration (forwards from core)
  eventLog: EngramCore['eventLog'];
  stateTree: EngramCore['stateTree'];
  vectorStore: EngramCore['vectorStore'];
  cache: EngramCore['cache'];
  embeddingProvider: EngramCore['embeddingProvider'];
  close(): void;
}

export interface CreateServerOptions {
  embeddingProvider?: EmbeddingProvider;
  caller?: CallerContext;
  policy?: PolicyHookService;
  extraModules?: ReadonlyArray<ToolModule>;
}

export function buildServerInstructions(hasSemanticSearch: boolean): string {
  return `You are connected to Engram v${ENGRAM_VERSION}, an AI-native persistent multi-agent memory system.

## Available Tools

- **engram_context_brief**: One-shot first-turn brief (pinned global rules + latest task handoff + key project decisions).
- **engram_handoff_pack**: Write or read structured task handoff packets across collaborating agents.
- **engram_pin_rule**: Pin an invariant rule (confidence=1.0, exempt from confidence decay).
- **get_context**: Fetch relevant context across one or more scopes (\`read_scopes\`) before responding.
- **mutate_state**: Create, update, or delete entities (nodes) with optional \`namespace\`, \`task_id\`, \`idempotency_key\`.
- **link_entities**: Create, modify, or remove relationships (edges) between entities.
- **query_engram**: Look up entities by ID/name/type/task_id or traverse the knowledge graph.
- **search_memory**: Semantic vector search across memory${hasSemanticSearch ? '' : ' (requires embedding provider)'}.
- **log_event**: Append observations, actions, or events to the immutable event log.
- **merge_nodes**: Consolidate duplicate entities while preserving edges and history.

## Principles

- At session start, call \`engram_context_brief\` (or \`get_context\`) to load rules, project decisions, and active handoffs.
- Reads select one namespace by default. Request multiple authorized namespaces explicitly with \`read_scopes\`.
- For a shared default graph, pass the project name or node ID to \`engram_context_brief\`. Use \`project:NAME\` for a project namespace.
- Update existing nodes using \`expected_version\` from \`query_engram\`. On \`VERSION_CONFLICT\` re-read and reconcile the change.
- Pass \`idempotency_key\` on write calls over Remote MCP so network retries never duplicate mutations.
- Use \`engram_handoff_pack\` when transferring work between agents/roles.`;
}

/**
 * Create a lightweight `McpServer` bound to a `CallerContext` (or dynamic
 * per-request `() => CallerContext` resolver, e.g. `AsyncLocalStorage`) and
 * sharing an existing `EngramCore`. Used by both local `stdio` and Remote
 * Streamable HTTP (`/mcp`) transports.
 */
export function createMcpServerForCaller(
  core: EngramCore,
  callerOrGetter: CallerContext | (() => CallerContext),
  opts: {
    policy?: PolicyHookService;
    extraModules?: ReadonlyArray<ToolModule>;
    trackUsage?: boolean;
  } = {},
): McpServer {
  const getCaller = typeof callerOrGetter === 'function' ? callerOrGetter : () => callerOrGetter;
  const hasSemanticSearch = core.embeddingProvider !== null && core.vectorStore.isVecEnabled;
  const mcpServer = new McpServer(
    {
      name: 'engram',
      version: ENGRAM_VERSION,
    },
    {
      instructions: buildServerInstructions(hasSemanticSearch),
    },
  );

  registerEngramTools(
    mcpServer,
    {
      core,
      getCaller,
      policy: opts.policy ?? ScopeOnlyPolicyService,
    },
    {
      trackUsage: opts.trackUsage ?? true,
      extraModules: opts.extraModules,
    },
  );

  return mcpServer;
}

export function createEngramServer(
  config: Config,
  options: CreateServerOptions = {},
): EngramServer {
  // Reuse the shared core factory — embedding, vec, auto-embed hook all handled there
  const core = createEngramCore(config, { embeddingProvider: options.embeddingProvider });
  const caller = options.caller ?? createLocalCallerContext(core.config.namespace, readEngramEnv(core.config.dataDir));
  const mcpServer = createMcpServerForCaller(core, caller, {
    policy: options.policy,
    extraModules: options.extraModules,
  });

  return {
    mcpServer,
    core,
    eventLog: core.eventLog,
    stateTree: core.stateTree,
    vectorStore: core.vectorStore,
    cache: core.cache,
    embeddingProvider: core.embeddingProvider,
    close() {
      core.close();
    },
  };
}
