import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { EngramCore } from '../service.js';
import { minimumSimilarity } from '../service/search.js';
import { authorizeCaller } from '../policy/index.js';
import {
  formatToolError,
  resolveReadScopes,
  type ToolRuntimeContext,
} from './context.js';

const searchMemoryInputSchema = {
  query: z.string().max(1000).describe('Natural language search query'),
  source_type: z.enum(['node', 'event', 'edge_context', 'all']).default('all'),
  limit: z.number().min(1).max(20).default(5),
  min_similarity: z.number().min(0).max(1).optional().describe('Default 0.3 for built-in local, 0.5 for other providers'),
  include_text: z.boolean().default(true)
    .describe('Include embedded text in each result; set false to save tokens'),
  max_text_chars: z.number().min(50).max(2000).default(240)
    .describe('Truncate each result text to this many chars'),
  namespace: z.string().max(64).optional().describe('Optional single scope/namespace override'),
  read_scopes: z.array(z.string().max(64)).max(16).optional()
    .describe('Optional multi-scope read list'),
};

export function registerSearchMemory(server: McpServer, ctx: ToolRuntimeContext): void {
  server.registerTool('search_memory', {
    description: 'Semantic vector search across memory scopes. Returns results ranked by similarity.',
    inputSchema: searchMemoryInputSchema,
  }, async (input) => {
    try {
      const { scopes, caller } = resolveReadScopes(ctx, {
        namespace: input.namespace,
        read_scopes: input.read_scopes,
      });
      await authorizeCaller(ctx.policy, caller, 'search_memory', {
        ...input,
        read_scopes: scopes,
      });
      return await runSearch(
        ctx.core,
        input,
        scopes,
      );
    } catch (err) {
      return formatToolError(err);
    }
  });
}

async function runSearch(
  core: EngramCore,
  input: {
    query: string;
    source_type: 'node' | 'event' | 'edge_context' | 'all';
    limit: number;
    min_similarity?: number;
    include_text: boolean;
    max_text_chars: number;
  },
  scopes: readonly string[],
) {
  const { vectorStore, embeddingProvider } = core;
  if (!embeddingProvider) {
    return {
      content: [{
        type: 'text' as const,
        text: JSON.stringify({
          results: [],
          message: 'Embedding provider not configured. Run engram onboard --local for bundled offline search or set ENGRAM_EMBEDDING_PROVIDER.',
        }),
      }],
    };
  }

  if (!vectorStore.isVecEnabled) {
    const stored = vectorStore.tableDimension();
    const configured = embeddingProvider.dimension;
    const message = vectorStore.modelConflict ?? (stored !== null && stored !== configured
      ? `Vector dimension mismatch: index has ${stored}, provider uses ${configured}. Select a matching model or rebuild the shared vector index.`
      : 'sqlite-vec extension not available. Vector search is disabled.');
    return {
      content: [{
        type: 'text' as const,
        text: JSON.stringify({
          results: [],
          message,
        }),
      }],
    };
  }

  const embedding = await embeddingProvider.embed(input.query);
  const isMultiScope = scopes.length > 1 || scopes[0] !== vectorStore.ns;
  const results = vectorStore.search({
    embedding,
    limit: Math.min(100, input.limit * 4),
    sourceType: input.source_type,
    namespaces: isMultiScope ? scopes : undefined,
  });

  const liveResults = results.filter(result => {
    if (result.source_type !== 'node') return true;
    const namespace = result.namespace ?? vectorStore.ns;
    const node = core.forNamespace(namespace).stateTree.getNode(result.source_id);
    return node != null && !node.archived;
  });

  const filtered = liveResults
    .map(r => {
      const similarity = Math.max(0, Math.min(1, 1 - r.distance));
      const shaped: Record<string, unknown> = {
        id: r.id,
        source_type: r.source_type,
        source_id: r.source_id,
        distance: r.distance,
        similarity,
        ...(r.namespace ? { namespace: r.namespace } : {}),
      };
      if (input.include_text) {
        shaped['text'] = r.text.length > input.max_text_chars
          ? r.text.slice(0, input.max_text_chars) + '…'
          : r.text;
      }
      return shaped as { similarity: number };
    })
    .filter(r => r.similarity >= (input.min_similarity ?? minimumSimilarity(core)))
    .slice(0, input.limit);

  return {
    content: [{
      type: 'text' as const,
      text: JSON.stringify({ results: filtered }),
    }],
  };
}
