/** Service entry point shared by the CLI, REST API, MCP and library consumers. */
export * from './service/core.js';
export * from './service/queries.js';
export * from './service/search.js';
export {
  getContext, getContextBrief, type ContextStrategy, type ContextBriefOptions,
} from './service/context.js';
export * from './service/writes.js';
export * from './service/maintenance.js';
export {
  buildNodeEmbedText, reembedNamespace, resolveEmbeddingProvider,
  type ReembedOptions, type ReembedReport,
} from './service/embeddings.js';
export { exportNamespace, importBundle } from './port.js';
export type { ExportBundle, ExportOptions, ImportOptions, ImportResult } from './port.js';
