import { READ_SCOPE_REGEX } from '../tools/context.js';
import { EVENT_TYPES } from '../types/event.js';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { IdempotencyConflictError } from '../db/idempotency.js';
import * as commands from '../service/commands.js';
import { authorizeCaller } from '../policy/index.js';
import { mutationBatch, linkBatch } from '../tools/schemas.js';
import { type AppEnv, type RouteContext, safeInt, validateNamespace } from './route-context.js';

const handoffBodySchema = z.object({
  task_id: z.string().min(1).max(128),
  namespace: z.string().max(64).optional(),
  status: z.enum(['in_progress', 'handoff', 'review', 'completed', 'failed']).optional(),
  summary: z.string().trim().min(1).max(4000),
  artifacts: z.array(z.unknown()).max(50).optional(),
  open_issues: z.array(z.unknown()).max(50).optional(),
  from_role: z.string().max(64).optional(),
  to_role: z.string().max(64).optional(),
  idempotency_key: z.string().min(1).max(128).optional(),
});

const pinRuleBodySchema = z.object({
  name: z.string().min(1).max(512),
  summary: z.string().min(1).max(2000),
  scope: z.string().max(64).optional(),
  properties: z.record(z.unknown()).optional(),
  task_id: z.string().max(128).optional(),
  idempotency_key: z.string().min(1).max(128).optional(),
});

const logEventBodySchema = z.object({
  type: z.enum(EVENT_TYPES),
  source: z.enum(['user', 'agent', 'system']).optional(),
  session_id: z.string().max(128).optional(),
  content: z.record(z.unknown()),
  namespace: z.string().max(64).optional(),
  task_id: z.string().max(128).optional(),
  role: z.string().max(64).optional(),
  idempotency_key: z.string().min(1).max(128).optional(),
});

export function registerWrites(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { defaultCore, policy, resolveCore } = ctx;

  // ─── Write API: Mutate / Link / Log / Pin Rule (Phase 4) ───

  app.post('/api/mutate',
    bodyLimit({ maxSize: ctx.maxMutateBytes, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
    async (c) => {
      const caller = c.get('caller');
      let body: z.infer<typeof mutationBatch>;
      try {
        body = mutationBatch.parse(await c.req.json());
      } catch (err) {
        if (err instanceof Error && err.name === 'BodyLimitError') throw err;
        const message = err instanceof z.ZodError
          ? err.errors.map(e => e.message).join(', ')
          : 'Invalid JSON body';
        return c.json({ error: message }, 400);
      }
      const core = resolveCore(c, body.namespace);
      await authorizeCaller(policy, caller, 'mutate_state', { ...body, namespace: core.config.namespace });
      const { value: result, replayed } = await commands.mutate(core, caller, body);
      return c.json(replayed ? { ...result, idempotent_replay: true } : result);
    });

  app.post('/api/link',
    bodyLimit({ maxSize: ctx.maxMutateBytes, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
    async (c) => {
      const caller = c.get('caller');
      let body: z.infer<typeof linkBatch>;
      try {
        body = linkBatch.parse(await c.req.json());
      } catch (err) {
        if (err instanceof Error && err.name === 'BodyLimitError') throw err;
        const message = err instanceof z.ZodError
          ? err.errors.map(e => e.message).join(', ')
          : 'Invalid JSON body';
        return c.json({ error: message }, 400);
      }
      const core = resolveCore(c, body.namespace);
      await authorizeCaller(policy, caller, 'link_entities', { ...body, namespace: core.config.namespace });
      const { value: result, replayed } = await commands.link(core, caller, body);
      return c.json(replayed ? { ...result, idempotent_replay: true } : result);
    });

  app.post('/api/log',
    bodyLimit({ maxSize: ctx.maxMutateBytes, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
    async (c) => {
      const caller = c.get('caller');
      let body: z.infer<typeof logEventBodySchema>;
      try {
        body = logEventBodySchema.parse(await c.req.json());
      } catch (err) {
        if (err instanceof Error && err.name === 'BodyLimitError') throw err;
        const message = err instanceof z.ZodError
          ? err.errors.map(e => e.message).join(', ')
          : 'Invalid JSON body';
        return c.json({ error: message }, 400);
      }

      const core = resolveCore(c, body.namespace);
      await authorizeCaller(policy, caller, 'log_event', { ...body, namespace: core.config.namespace });

      const { value: event, replayed } = await commands.logEvent(core, caller, body);
      const result = { event_id: event.id, timestamp: event.timestamp, namespace: core.config.namespace };
      return c.json(replayed ? { ...result, idempotent_replay: true } : result);
    });

  app.post('/api/pin-rule',
    bodyLimit({ maxSize: ctx.maxContextBytes, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
    async (c) => {
      const caller = c.get('caller');
      let body: z.infer<typeof pinRuleBodySchema>;
      try {
        body = pinRuleBodySchema.parse(await c.req.json());
      } catch (err) {
        if (err instanceof Error && err.name === 'BodyLimitError') throw err;
        const message = err instanceof z.ZodError
          ? err.errors.map(e => e.message).join(', ')
          : 'Invalid JSON body';
        return c.json({ error: message }, 400);
      }

      const scope = body.scope ?? 'global';
      if (!validateNamespace(scope)) {
        return c.json({ error: 'Invalid scope format' }, 400);
      }
      await authorizeCaller(policy, caller, 'engram_pin_rule', { ...body, namespace: scope, scope });

      const { value: result, replayed } = await commands.pin(defaultCore, caller, body);
      return c.json(replayed ? { ...result, idempotent_replay: true } : result);
    });

  // ─── Handoff Endpoints (Phase 4) ───────────────

  app.post('/api/handoff',
    bodyLimit({ maxSize: ctx.maxMutateBytes, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
    async (c) => {
      const caller = c.get('caller');
      let body: z.infer<typeof handoffBodySchema>;
      try {
        body = handoffBodySchema.parse(await c.req.json());
      } catch (err) {
        if (err instanceof Error && err.name === 'BodyLimitError') throw err;
        const message = err instanceof z.ZodError
          ? err.errors.map(e => e.message).join(', ')
          : 'Invalid JSON body';
        return c.json({ error: message }, 400);
      }

      const core = resolveCore(c, body.namespace);
      await authorizeCaller(policy, caller, 'engram_handoff_pack', {
        ...body,
        mode: 'write',
        namespace: core.config.namespace,
      });

      const { value: handoff, replayed } = await commands.handoff(core, caller, body);
      return c.json(replayed ? { handoff, idempotent_replay: true } : { handoff }, 201);
    });

  app.get('/api/handoff/:taskId', async (c) => {
    const caller = c.get('caller');
    const taskId = c.req.param('taskId');
    const limit = safeInt(c.req.query('limit'), 10);
    const scopes = c.req.queries('read_scopes') ?? [resolveCore(c).config.namespace];
    if (!scopes.length || scopes.length > 16 || scopes.some(s => s.length > 64 || !READ_SCOPE_REGEX.test(s))) {
      return c.json({ error: 'Invalid read scopes' }, 400);
    }

    await authorizeCaller(policy, caller, 'engram_handoff_pack', {
      mode: 'read',
      task_id: taskId,
      read_scopes: scopes,
    });

    const handoffs = defaultCore.handoffStore.listByTask(taskId, scopes, limit);
    return c.json({ task_id: taskId, latest: handoffs[0] ?? null, handoffs, count: handoffs.length });
  });

  // ─── Merge ─────────────────────────────────────

  const mergeBodySchema = z.object({
    source: z.string().min(1).max(512),
    target: z.string().min(1).max(512),
    idempotency_key: z.string().min(1).max(128).optional(),
    task_id: z.string().max(128).optional(),
  });

  app.post('/api/merge',
    bodyLimit({ maxSize: ctx.maxContextBytes, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
    async (c) => {
      const caller = c.get('caller');
      const core = resolveCore(c);
      let body: z.infer<typeof mergeBodySchema>;
      try {
        body = mergeBodySchema.parse(await c.req.json());
      } catch (err) {
        if (err instanceof Error && err.name === 'BodyLimitError') throw err;
        const message = err instanceof z.ZodError
          ? err.errors.map(e => e.message).join(', ')
          : 'Invalid JSON body';
        return c.json({ error: message }, 400);
      }
      await authorizeCaller(policy, caller, 'merge_nodes', { ...body, namespace: core.config.namespace });
      try {
        const { value: result, replayed } = await commands.merge(core, caller, {
          source_id: body.source, target_id: body.target, task_id: body.task_id, idempotency_key: body.idempotency_key,
        });
        return c.json(replayed ? { ...result, idempotent_replay: true } : result);
      } catch (err) {
        if (err instanceof IdempotencyConflictError) throw err;
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });
}
