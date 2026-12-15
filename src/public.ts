/**
 * Public library entrypoint for `@kooroot/engram` v3.
 *
 * Safe to import directly as a standalone npm package or as `packages/engram`
 * inside a Bun + Effect v4 monorepo (no CLI side effects).
 */
export { ENGRAM_VERSION } from './version.js';
export { VersionConflictError } from './db/state-tree.js';

// Core service & operations
export {
  createEngramCore,
  resolveEmbeddingProvider,
  buildNodeEmbedText,
  reembedNamespace,
  mergeNodes,
  getStatus,
  listNamespaces,
  listNodes,
  getNodeDetail,
  getEdgesForNode,
  searchNodes,
  searchNodesInScopes,
  sanitizeFtsQuery,
  semanticSearch,
  semanticSearchInScopes,
  listEvents,
  getNodeHistory,
  getContext,
  getContextBrief,
  pinRule,
  writeHandoff,
  runMaintenanceCycle,
  exportNamespace,
  importBundle,
} from './service.js';
export type {
  EngramCore,
  CreateCoreOptions,
  StatusInfo,
  NodeDetail,
  EdgeInfo,
  HistoryEntry,
  ContextStrategy,
  ContextBriefOptions,
  PinRuleInput,
  WriteHandoffServiceInput,
  MaintenanceCycleReport,
  ReembedOptions,
  ReembedReport,
  ExportBundle,
  ExportOptions,
  ImportOptions,
  ImportResult,
} from './service.js';

// Config
export { loadConfig } from './config/index.js';
export { autoLoadEngramEnv, loadEnvFile } from './config/load-env-file.js';
export type { Config, ConfigOverrides } from './config/index.js';

// Storage driver & repositories
export { openDatabase, getSqliteDriverInfo } from './db/driver.js';
export type { DbAdapter, DbStatement, DbTransaction, RunResult } from './db/driver.js';
export { initMainDb, initVecDb, MAIN_MIGRATIONS, VEC_MIGRATIONS } from './db/index.js';
export type { DatabaseConnection } from './db/index.js';
export { EventLog } from './db/event-log.js';
export { StateTree } from './db/state-tree.js';
export { VectorStore } from './db/vector-store.js';
export { UsageLog, withUsageTracking } from './db/usage-log.js';
export { IdempotencyStore, IdempotencyConflictError } from './db/idempotency.js';
export { HandoffStore } from './db/handoffs.js';
export { OAuthTokenStore } from './db/oauth-tokens.js';
export type { OAuthTokenKind, StoredOAuthToken } from './db/oauth-tokens.js';

// Engine
export { EngineCache } from './engine/cache.js';
export { buildContext, buildContextBrief, estimateTokens, CONTEXT_MAX_PER_TYPE } from './engine/context-builder.js';
export { traverseGraph, expandNeighborhood } from './engine/graph-traversal.js';
export { runMaintenance, runHistoryCompaction, getStateStats } from './engine/maintenance.js';
export { findDedupClusters, runDedupPass, cosineSimilarity } from './engine/dedup-scan.js';
export {
  scopePriority,
  isPinnedGlobalRule,
  normalizeReadScopes,
  buildHierarchyScopes,
  scopeCacheKey,
  resolveScopedNodes,
} from './engine/scopes.js';

// Policy & Auth
export {
  PolicyHook,
  EngramPolicyError,
  ScopeOnlyPolicyService,
  ScopeOnlyPolicyLive,
  AllowAllPolicyLive,
  authorizeCaller,
  scopeAllowed,
  createLocalCallerContext,
} from './policy/index.js';
export type { CallerContext, PolicyHookService } from './policy/index.js';
export {
  CallerResolver,
  TokensFileSchema,
  loadTokensFile,
  resolveTokensFilePath,
} from './auth/tokens.js';
export type { TokenEntryConfig, OAuthClientConfig, TokensFileConfig } from './auth/tokens.js';
export { OAuth2Server, isAllowedRedirectUri, isPublicNonLoopbackUrl } from './auth/oauth.js';
export type { OAuthServerOptions } from './auth/oauth.js';

// Effect v4 service layer & ToolRegistry
export {
  EngramService,
  EngramError,
  ToolRegistry,
  EmptyToolRegistryLive,
  makeToolRegistryLayer,
  buildEngramService,
  makeEngramServiceLayer,
  makeManagedEngramLayer,
  makeDefaultEngramLayer,
} from './effect/index.js';
export type { EngramServiceShape, EngramOperationError, ToolRegistryShape } from './effect/index.js';

// MCP Server, Tools & HTTP/Streamable MCP API
export { createEngramServer, createMcpServerForCaller, buildServerInstructions } from './server.js';
export type { EngramServer, CreateServerOptions } from './server.js';
export { CoreEngramToolModule, registerEngramTools } from './tools/index.js';
export type { ToolModule, ToolRuntimeContext, RegisterEngramToolsOptions } from './tools/index.js';
export { createApp } from './api/index.js';
export type { ApiOptions } from './api/index.js';
export { StreamableMcpRouter } from './api/mcp-transport.js';
export type { StreamableMcpHandlerOptions } from './api/mcp-transport.js';

// Domain types
export type {
  Node,
  Edge,
  Triplet,
  NodeRow,
  EdgeRow,
  Event,
  EventType,
  EventSource,
  EventRow,
  MutationOp,
  CreateNodeOp,
  UpdateNodeOp,
  DeleteNodeOp,
  LinkOp,
  CreateLinkOp,
  UpdateLinkOp,
  DeleteLinkOp,
  QueryParams,
  MutationResult,
  LinkResult,
  MutationAttribution,
  HandoffStatus,
  TaskHandoff,
} from './types/index.js';
