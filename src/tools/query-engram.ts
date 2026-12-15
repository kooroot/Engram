import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { StateTree } from '../db/state-tree.js';
import type { Node, Edge } from '../types/index.js';
import { traverseGraph } from '../engine/graph-traversal.js';
import { buildContext, tokenCharBudget } from '../engine/context-builder.js';
import { authorizeCaller } from '../policy/index.js';
import {
  formatToolError,
  resolveReadScopes,
  type ToolRuntimeContext,
} from './context.js';

const queryInputSchema = {
  node_id: z.string().min(1).max(128).optional().describe('Direct node lookup by ID'),
  node_name: z.string().min(1).max(512).optional().describe('Lookup by name'),
  node_type: z.string().min(1).max(64).optional().describe('Filter by node type'),
  task_id: z.string().max(128).optional().describe('Lookup nodes attributed to a specific task_id'),
  traverse: z.object({
    from: z.string().min(1).max(512).describe('Starting node ID or name'),
    predicates: z.array(z.string().min(1).max(128)).max(32).optional().describe('Filter by edge types'),
    direction: z.enum(['outgoing', 'incoming', 'both']).default('both'),
    depth: z.number().min(1).max(5).default(1).describe('Traversal depth (1-5)'),
  }).optional().describe('Graph traversal parameters'),
  include_archived: z.boolean().default(false),
  limit: z.number().min(1).max(100).default(20),
  format: z.enum(['json', 'text']).default('json')
    .describe('json = structured response; text = compact LLM-ready serialization'),
  max_tokens: z.number().min(100).max(8000).optional()
    .describe('Estimated token limit including JSON metadata. Prioritizes nodes before edges.'),
  include_properties: z.boolean().default(true)
    .describe('Include raw properties in response; set false to save tokens'),
  namespace: z.string().max(64).optional().describe('Optional single scope/namespace override'),
  read_scopes: z.array(z.string().max(64)).max(16).optional()
    .describe('Optional multi-scope read list'),
};

export function registerQueryEngram(server: McpServer, ctx: ToolRuntimeContext): void {
  server.registerTool('query_engram', {
    description:
      'Query the Cognitive State Tree across one or more scopes. ' +
      'Lookup nodes by ID/name/type/task_id, or traverse the graph from a starting node.',
    inputSchema: queryInputSchema,
  }, async (input) => {
    try {
      const { scopes, caller } = resolveReadScopes(ctx, {
        namespace: input.namespace,
        read_scopes: input.read_scopes,
      });
      await authorizeCaller(ctx.policy, caller, 'query_engram', {
        ...input,
        read_scopes: scopes,
      });
      return executeQuery(ctx.core.stateTree, input, scopes);
    } catch (err) {
      return formatToolError(err);
    }
  });
}

function executeQuery(
  stateTree: StateTree,
  input: {
    node_id?: string;
    node_name?: string;
    node_type?: string;
    task_id?: string;
    traverse?: {
      from: string;
      predicates?: string[];
      direction: 'outgoing' | 'incoming' | 'both';
      depth: number;
    };
    include_archived: boolean;
    limit: number;
    format: 'json' | 'text';
    max_tokens?: number;
    include_properties: boolean;
  },
  scopes: readonly string[],
) {
  const { node_id, node_name, node_type, task_id, traverse, include_archived, limit, format, max_tokens, include_properties } = input;
  const isMultiScope = scopes.length > 1 || scopes[0] !== stateTree.ns;

  // Direct lookup mode
  if (node_id || node_name) {
    const node = node_id
      ? (isMultiScope ? stateTree.getNodeInScopes(node_id, scopes) : stateTree.getNode(node_id))
      : stateTree.getNodeByNameInScopes(node_name!, scopes, node_type);

    if (!node || (node_type !== undefined && node.type !== node_type)) {
      return {
        content: [{
          type: 'text' as const,
          text: renderEmpty(format),
        }],
      };
    }

    const edges = isMultiScope
      ? stateTree.getEdgesForNodesInScopes([node.id], scopes, DIRECT_LOOKUP_EDGE_CAP)
      : stateTree.getEdgesForNodes([node.id], DIRECT_LOOKUP_EDGE_CAP);

    return {
      content: [{
        type: 'text' as const,
        text: renderResult([node], edges, 0, { format, max_tokens, include_properties }),
      }],
    };
  }

  // Task lookup mode
  if (task_id && !traverse) {
    let nodes = stateTree.getNodesByTask(task_id, scopes, limit);
    if (node_type) nodes = nodes.filter(n => n.type === node_type);
    return {
      content: [{
        type: 'text' as const,
        text: renderResult(nodes, [], 0, { format, max_tokens, include_properties }),
      }],
    };
  }

  // Type query mode
  if (node_type && !traverse) {
    const nodes = isMultiScope
      ? stateTree.getNodesByTypeInScopes(node_type, scopes, limit)
      : stateTree.getNodesByType(node_type, limit);
    return {
      content: [{
        type: 'text' as const,
        text: renderResult(nodes, [], 0, { format, max_tokens, include_properties }),
      }],
    };
  }

  // Graph traversal mode
  if (traverse) {
    const result = traverseGraph(stateTree, {
      from: traverse.from,
      predicates: traverse.predicates,
      direction: traverse.direction,
      depth: traverse.depth,
      includeArchived: include_archived,
      scopes: isMultiScope ? scopes : undefined,
    });

    if (result.nodes.length > limit) {
      result.nodes = result.nodes.slice(0, limit);
    }

    return {
      content: [{
        type: 'text' as const,
        text: renderResult(result.nodes, result.edges, result.meta.depth_reached, { format, max_tokens, include_properties }),
      }],
    };
  }

  return {
    content: [{
      type: 'text' as const,
      text: 'Error: Provide node_id, node_name, node_type, task_id, or traverse parameters',
    }],
    isError: true,
  };
}

/** Max edges fetched per direction in direct-lookup mode. */
const DIRECT_LOOKUP_EDGE_CAP = 100;

interface RenderOpts {
  format: 'json' | 'text';
  max_tokens?: number;
  include_properties: boolean;
}

function renderEmpty(format: 'json' | 'text'): string {
  if (format === 'text') return 'No matching nodes.';
  return JSON.stringify({ nodes: [], edges: [], meta: { total_nodes: 0, depth_reached: 0 } });
}

function renderResult(nodes: Node[], edges: Edge[], depthReached: number, opts: RenderOpts): string {
  if (opts.format === 'text') {
    if (nodes.length === 0) return 'No matching nodes.';
    return buildContext(nodes, edges, {
      maxTokens: opts.max_tokens ?? 2000,
      includeProperties: opts.include_properties,
      includeEdges: true,
    });
  }

  const shaped = opts.include_properties
    ? nodes
    : nodes.map(stripProperties);

  if (opts.max_tokens === undefined) {
    return JSON.stringify({
      nodes: shaped,
      edges,
      meta: { total_nodes: shaped.length, depth_reached: depthReached },
    });
  }

  const sorted = [...shaped].sort((a, b) =>
    b.confidence !== a.confidence ? b.confidence - a.confidence
      : b.updated_at.localeCompare(a.updated_at),
  );

  const selected: string[] = [];
  const links: string[] = [];
  const kept = new Set<string>();
  const metadata = (count: number, truncated: boolean) => ({
    total_nodes: count, depth_reached: depthReached,
    ...(truncated ? { truncated: true, original_count: sorted.length } : {}),
  });
  const encode = (meta: ReturnType<typeof metadata>) =>
    `{"nodes":[${selected.join(',')}],"edges":[${links.join(',')}],"meta":${JSON.stringify(meta)}}`;
  // Reserve the longest possible envelope. Only whole JSON entries may be added.
  let remaining = tokenCharBudget(opts.max_tokens) - encode(metadata(sorted.length, true)).length;
  function append(items: string[], item: unknown): boolean {
    const json = JSON.stringify(item);
    const cost = json.length + (items.length ? 1 : 0);
    if (cost > remaining) return false;
    items.push(json);
    remaining -= cost;
    return true;
  }

  let compacted = false;
  for (const node of sorted) {
    if (!append(selected, node)) {
      // Preserve a usable reference for a large node without returning partial JSON.
      compacted = true;
      const { id, type, name, namespace } = node;
      if (!append(selected, { id, type, name, namespace })) continue;
    }
    kept.add(node.id);
  }
  for (const edge of edges) {
    if (kept.has(edge.source_id) || kept.has(edge.target_id)) append(links, edge);
  }
  return encode(metadata(selected.length, compacted || links.length < edges.length));
}

function stripProperties(node: Node): Node {
  return { ...node, properties: {} };
}
