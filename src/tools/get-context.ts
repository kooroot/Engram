import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StateTree } from '../db/state-tree.js';
import type { VectorStore } from '../db/vector-store.js';
import type { Node, Edge } from '../types/index.js';
import { expandNeighborhood } from '../engine/graph-traversal.js';
import { buildContext, CONTEXT_MAX_PER_TYPE } from '../engine/context-builder.js';
import { resolveScopedNodes, scopeCacheKey } from '../engine/scopes.js';
import { sanitizeFtsQuery } from '../service.js';
import type { EngineCache } from '../engine/cache.js';
import type { EmbeddingProvider } from '../embeddings/index.js';
import { authorizeCaller } from '../policy/index.js';
import {
  formatToolError,
  resolveReadScopes,
  type ToolRuntimeContext,
} from './context.js';

/** FTS candidate cap for the keyword branch. Kept in line with
 *  service.getContext (CLI/REST) so the MCP and service read paths surface the
 *  same candidate pool. */
const FTS_CANDIDATE_LIMIT = 20;

export function registerGetContextV2(server: McpServer, ctx: ToolRuntimeContext): void {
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

      const stateTree = ctx.core.stateTree;
      const vectorStore = ctx.core.vectorStore;
      const embeddingProvider = ctx.core.embeddingProvider;
      const isMultiScope = scopes.length > 1 || scopes[0] !== stateTree.ns;

      const allNodes = new Map<string, Node>();
      const allEdges = new Map<string, Edge>();

      // Always pull pinned global rules when global scope is active
      if (isMultiScope && (scopes.includes('global') || scopes.includes('*'))) {
        for (const rule of stateTree.getNodesByTypeInScopes('rule', ['global'], 20)) {
          allNodes.set(rule.id, rule);
        }
      }

      // 0. Task-attributed nodes
      if (task_id) {
        for (const node of stateTree.getNodesByTask(task_id, scopes, 15)) {
          allNodes.set(node.id, node);
        }
      }

      // 1. Direct entity resolution
      if (entities && entities.length > 0) {
        for (const entity of entities) {
          const node = isMultiScope
            ? (stateTree.getNodeInScopes(entity, scopes) ?? stateTree.getNodeByNameInScopes(entity, scopes))
            : (stateTree.getNode(entity) ?? stateTree.getNodeByName(entity));
          if (node) allNodes.set(node.id, node);
        }
      }

      // 2. Graph keyword search (FTS5, all node types)
      if (topic && (strategy === 'graph' || strategy === 'hybrid')) {
        for (const node of searchByKeywords(stateTree, topic, FTS_CANDIDATE_LIMIT, isMultiScope ? scopes : undefined)) {
          allNodes.set(node.id, node);
        }
      }

      // 3. Semantic search (vector-based)
      if (topic && (strategy === 'semantic' || strategy === 'hybrid')) {
        if (embeddingProvider && vectorStore.isVecEnabled) {
          try {
            const embedding = await embeddingProvider.embed(topic);
            const vecResults = vectorStore.search({
              embedding,
              limit: 10,
              sourceType: 'node',
              namespaces: isMultiScope ? scopes : undefined,
            });
            for (const result of vecResults) {
              const node = isMultiScope
                ? stateTree.getNodeInScopes(result.source_id, scopes)
                : stateTree.getNode(result.source_id);
              if (node && !node.archived) allNodes.set(node.id, node);
            }
          } catch {
            // Embedding failed — fall back to graph results only
          }
        }
      }

      if (allNodes.size === 0) {
        return {
          content: [{
            type: 'text' as const,
            text: 'No relevant context found in memory.',
          }],
        };
      }

      // 4. Single batched depth-1 expansion over all candidates.
      const { nodes: neighbors, edges } = expandNeighborhood(
        stateTree,
        [...allNodes.keys()],
        isMultiScope ? scopes : undefined,
      );
      for (const n of neighbors) if (!allNodes.has(n.id)) allNodes.set(n.id, n);
      for (const e of edges) allEdges.set(e.id, e);

      const nodes = isMultiScope ? resolveScopedNodes([...allNodes.values()]) : [...allNodes.values()];
      const context = buildContext(nodes, [...allEdges.values()], {
        maxTokens: max_tokens,
        maxPerType: CONTEXT_MAX_PER_TYPE,
      });
      ctx.core.cache.setContext(cacheKey, context, nodes.map(n => n.id), scopes);

      return { content: [{ type: 'text' as const, text: context }] };
    } catch (err) {
      return formatToolError(err);
    }
  });
}

/** Legacy positional signature retained for backward compatibility. */
export function registerGetContext(
  server: McpServer,
  stateTree: StateTree,
  vectorStore: VectorStore,
  cache: EngineCache,
  embeddingProvider: EmbeddingProvider | null,
): void {
  server.registerTool('get_context', {
    description: 'Fetch relevant context from the memory graph for injection into the LLM prompt. This is the primary read-path tool.',
    inputSchema: {
      topic: z.string().max(1000).optional().describe('Natural language topic to find context for'),
      entities: z.array(z.string().max(512)).max(20).optional().describe('Known entity names or IDs to include'),
      max_tokens: z.number().min(100).max(8000).default(2000).describe('Token budget for the response'),
      strategy: z.enum(['graph', 'semantic', 'hybrid']).default('hybrid')
        .describe('Search strategy: graph (fast, structured), semantic (fuzzy), hybrid (both)'),
    },
  }, async ({ topic, entities, max_tokens, strategy }) => {
    try {
      const scopes = [stateTree.ns];
      const cacheKey = createHash('sha256')
        .update(JSON.stringify({ topic, entities, max_tokens, strategy, scopeKey: scopeCacheKey(scopes) }))
        .digest('hex');

      const cached = cache.getContext(cacheKey);
      if (cached) {
        return { content: [{ type: 'text' as const, text: cached }] };
      }

      const allNodes = new Map<string, Node>();
      const allEdges = new Map<string, Edge>();

      if (entities && entities.length > 0) {
        for (const entity of entities) {
          const node = stateTree.getNode(entity) ?? stateTree.getNodeByName(entity);
          if (node) allNodes.set(node.id, node);
        }
      }

      if (topic && (strategy === 'graph' || strategy === 'hybrid')) {
        for (const node of searchByKeywords(stateTree, topic, FTS_CANDIDATE_LIMIT)) {
          allNodes.set(node.id, node);
        }
      }

      if (topic && (strategy === 'semantic' || strategy === 'hybrid')) {
        if (embeddingProvider && vectorStore.isVecEnabled) {
          try {
            const embedding = await embeddingProvider.embed(topic);
            const vecResults = vectorStore.search({
              embedding,
              limit: 10,
              sourceType: 'node',
            });
            for (const result of vecResults) {
              const node = stateTree.getNode(result.source_id);
              if (node && !node.archived) allNodes.set(node.id, node);
            }
          } catch {
            // Embedding failed — fall back to graph results only
          }
        }
      }

      if (allNodes.size === 0) {
        return {
          content: [{
            type: 'text' as const,
            text: 'No relevant context found in memory.',
          }],
        };
      }

      const { nodes: neighbors, edges } = expandNeighborhood(stateTree, [...allNodes.keys()]);
      for (const n of neighbors) if (!allNodes.has(n.id)) allNodes.set(n.id, n);
      for (const e of edges) allEdges.set(e.id, e);

      const nodes = [...allNodes.values()];
      const context = buildContext(nodes, [...allEdges.values()], {
        maxTokens: max_tokens,
        maxPerType: CONTEXT_MAX_PER_TYPE,
      });
      cache.setContext(cacheKey, context, nodes.map(n => n.id), scopes);

      return { content: [{ type: 'text' as const, text: context }] };
    } catch (err) {
      return formatToolError(err);
    }
  });
}

function searchByKeywords(
  stateTree: StateTree,
  topic: string,
  limit: number,
  scopes?: readonly string[],
): Node[] {
  const sanitized = sanitizeFtsQuery(topic);
  if (!sanitized) return [];
  try {
    return scopes ? stateTree.searchFtsInScopes(sanitized, scopes, limit) : stateTree.searchFts(sanitized, limit);
  } catch {
    const keywords = topic.toLowerCase().split(/\s+/).filter(Boolean);
    const all = scopes ? stateTree.searchAllNodesInScopes(scopes, 500) : stateTree.searchAllNodes(500);
    const results: Node[] = [];
    for (const node of all) {
      const hay = [
        node.name, node.type, node.summary ?? '',
        JSON.stringify(node.properties),
      ].join(' ').toLowerCase();
      if (keywords.some(kw => hay.includes(kw))) results.push(node);
    }
    return results.slice(0, limit);
  }
}
