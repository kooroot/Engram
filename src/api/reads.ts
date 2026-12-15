import { READ_SCOPE_REGEX } from '../tools/context.js';
import { EVENT_TYPES } from '../types/event.js';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import * as svc from '../service.js';
import { authorizeCaller, EngramPolicyError, scopeAllowed } from '../policy/index.js';
import { resolveAndAuthorizeBriefScopes } from '../tools/context-brief.js';
import { type AppEnv, type RouteContext, safeInt } from './route-context.js';

const contextBodySchema = z.object({
  topic: z.string().max(1000).optional(),
  entities: z.array(z.string().max(512)).max(20).optional(),
  max_tokens: z.number().min(100).max(8000).optional(),
  strategy: z.enum(['graph', 'semantic', 'hybrid']).optional(),
  read_scopes: z.array(z.string().max(64).regex(READ_SCOPE_REGEX)).max(16).optional(),
});

const briefBodySchema = z.object({
  project: z.string().max(64).optional(),
  task_id: z.string().max(128).optional(),
  max_tokens: z.number().min(100).max(8000).optional(),
  read_scopes: z.array(z.string().max(64).regex(READ_SCOPE_REGEX)).max(16).optional(),
});


export function registerReads(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { defaultCore, policy, resolveCore, authorizeReadNamespace } = ctx;

  // ─── Status ────────────────────────────────────

  app.get('/api/status', async (c) => {
    const core = resolveCore(c);
    await authorizeReadNamespace(c, 'get_status', core.config.namespace);
    return c.json(svc.getStatus(core));
  });

  // ─── Namespaces ────────────────────────────────

  app.get('/api/namespaces', async (c) => {
    const caller = c.get('caller');
    await authorizeCaller(policy, caller, 'list_namespaces', {});
    const all = svc.listNamespaces(defaultCore);
    const visible = all.filter(ns => scopeAllowed(caller.readScopes, ns));
    const requested = resolveCore(c).config.namespace;
    const current = scopeAllowed(caller.readScopes, requested) ? requested : null;
    return c.json({ namespaces: visible, current });
  });

  // ─── Usage (with per-agent breakdown) ──────────

  app.get('/api/usage', async (c) => {
    const caller = c.get('caller');
    const days = safeInt(c.req.query('days'), 7);
    const sinceMs = Date.now() - days * 86_400_000;
    const nsFilter = c.req.query('namespace') || c.req.header('x-engram-namespace') || undefined;

    if (nsFilter) {
      await authorizeReadNamespace(c, 'get_usage', nsFilter);
      const byNs = defaultCore.usageLog.byNamespace(sinceMs).filter(r => r.namespace === nsFilter);
      return c.json({
        days,
        totals: defaultCore.usageLog.totals(sinceMs, nsFilter),
        by_tool: defaultCore.usageLog.byTool(sinceMs, nsFilter),
        by_agent: defaultCore.usageLog.byAgent(sinceMs, nsFilter),
        by_namespace: byNs,
      });
    }

    await authorizeCaller(policy, caller, 'get_usage', {});
    if (caller.readScopes.includes('*')) {
      return c.json({
        days,
        totals: defaultCore.usageLog.totals(sinceMs),
        by_tool: defaultCore.usageLog.byTool(sinceMs),
        by_agent: defaultCore.usageLog.byAgent(sinceMs),
        by_namespace: defaultCore.usageLog.byNamespace(sinceMs),
      });
    }

    if (caller.readScopes.length === 0) {
      throw new EngramPolicyError({
        code: 'SCOPE_DENIED',
        message: `Agent '${caller.agentId}' has no read scopes (tool: get_usage)`,
      });
    }

    const allowedByNs = defaultCore.usageLog
      .byNamespace(sinceMs)
      .filter(r => scopeAllowed(caller.readScopes, r.namespace));
    const allowedNamespaces = allowedByNs.map(r => r.namespace);
    return c.json({
      days,
      totals: defaultCore.usageLog.totals(sinceMs, allowedNamespaces),
      by_tool: defaultCore.usageLog.byTool(sinceMs, allowedNamespaces),
      by_agent: defaultCore.usageLog.byAgent(sinceMs, allowedNamespaces),
      by_namespace: allowedByNs,
    });
  });

  // ─── Nodes ─────────────────────────────────────

  app.get('/api/nodes', async (c) => {
    const core = resolveCore(c);
    await authorizeReadNamespace(c, 'list_nodes', core.config.namespace);
    const type = c.req.query('type');
    const limit = safeInt(c.req.query('limit'), 50);
    const nodes = svc.listNodes(core, { type: type || undefined, limit });
    return c.json({ nodes, count: nodes.length, namespace: core.config.namespace });
  });

  app.get('/api/nodes/:id', async (c) => {
    const core = resolveCore(c);
    await authorizeReadNamespace(c, 'get_node', core.config.namespace);
    const detail = svc.getNodeDetail(core, c.req.param('id'));
    if (!detail) return c.json({ error: 'Node not found' }, 404);
    return c.json(detail);
  });

  // ─── Edges ─────────────────────────────────────

  app.get('/api/edges/:nodeId', async (c) => {
    const core = resolveCore(c);
    await authorizeReadNamespace(c, 'get_edges', core.config.namespace);
    const result = svc.getEdgesForNode(core, c.req.param('nodeId'));
    if (!result) return c.json({ error: 'Node not found' }, 404);
    return c.json(result);
  });

  // ─── Search ────────────────────────────────────

  app.get('/api/search', async (c) => {
    const core = resolveCore(c);
    await authorizeReadNamespace(c, 'search_memory', core.config.namespace);
    const q = c.req.query('q');
    if (!q) return c.json({ error: 'Query parameter "q" is required' }, 400);
    const limit = safeInt(c.req.query('limit'), 20);
    const results = svc.searchNodes(core, q, limit);
    return c.json({ results, count: results.length, namespace: core.config.namespace });
  });

  // ─── Events ────────────────────────────────────

  app.get('/api/events', async (c) => {
    const core = resolveCore(c);
    await authorizeReadNamespace(c, 'list_events', core.config.namespace);
    const limit = safeInt(c.req.query('limit'), 20);
    const typeParam = c.req.query('type');
    const type = EVENT_TYPES.find(t => t === typeParam);
    if (typeParam && !type) {
      return c.json({ error: `Invalid type. Valid: ${EVENT_TYPES.join(', ')}` }, 400);
    }
    const events = svc.listEvents(core, { limit, type });
    return c.json({ events, count: events.length, namespace: core.config.namespace });
  });

  // ─── Context & Brief ───────────────────────────

  app.post('/api/context',
    bodyLimit({ maxSize: ctx.maxContextBytes, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
    async (c) => {
      const caller = c.get('caller');
      const core = resolveCore(c);
      let body: z.infer<typeof contextBodySchema>;
      try {
        const raw = await c.req.json();
        body = contextBodySchema.parse(raw);
      } catch (err) {
        if (err instanceof Error && err.name === 'BodyLimitError') throw err;
        const message = err instanceof z.ZodError
          ? err.errors.map(e => e.message).join(', ')
          : 'Invalid JSON body';
        return c.json({ error: message }, 400);
      }

      const readScopes = body.read_scopes && body.read_scopes.length > 0
        ? body.read_scopes
        : [core.config.namespace];
      await authorizeCaller(policy, caller, 'get_context', { ...body, read_scopes: readScopes });

      const context = await svc.getContext(core, {
        topic: body.topic,
        entities: body.entities,
        maxTokens: body.max_tokens,
        strategy: body.strategy,
        readScopes,
      });
      return c.json({ context, namespace: core.config.namespace, read_scopes: readScopes });
    });

  app.post('/api/brief',
    bodyLimit({ maxSize: ctx.maxContextBytes, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
    async (c) => {
      const caller = c.get('caller');
      const core = resolveCore(c);
      let body: z.infer<typeof briefBodySchema>;
      try {
        body = briefBodySchema.parse(await c.req.json());
      } catch (err) {
        if (err instanceof Error && err.name === 'BodyLimitError') throw err;
        const message = err instanceof z.ZodError
          ? err.errors.map(e => e.message).join(', ')
          : 'Invalid JSON body';
        return c.json({ error: message }, 400);
      }

      const effectiveScopes = await resolveAndAuthorizeBriefScopes({
        policy,
        caller,
        defaultNamespace: core.config.namespace,
        project: body.project,
        task_id: body.task_id,
        read_scopes: body.read_scopes,
      });
      const brief = svc.getContextBrief(core, {
        project: body.project,
        taskId: body.task_id ?? caller.taskId,
        maxTokens: body.max_tokens,
        readScopes: effectiveScopes,
      });
      return c.json({ brief, read_scopes: effectiveScopes });
    });

  // ─── History ───────────────────────────────────

  app.get('/api/history/:nodeId', async (c) => {
    const core = resolveCore(c);
    await authorizeReadNamespace(c, 'get_history', core.config.namespace);
    const result = svc.getNodeHistory(core, c.req.param('nodeId'));
    if (!result) return c.json({ error: 'Node not found' }, 404);
    return c.json(result);
  });

}
