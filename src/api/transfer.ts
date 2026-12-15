import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { EngramCore } from '../service.js';
import * as svc from '../service.js';
import { authorizeCaller } from '../policy/index.js';
import { type AppEnv, type RouteContext } from './route-context.js';

// M1: strict validation for import bundles. Caps array sizes so an
// attacker can't send a 10M-node payload that parses before limits.
const MAX_BUNDLE_ARRAY = 100_000;
const bundleSchema = z.object({
  version: z.number(),
  namespace: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_\-.:]+$/),
  exported_at: z.string(),
  nodes: z.array(z.unknown()).max(MAX_BUNDLE_ARRAY),
  edges: z.array(z.unknown()).max(MAX_BUNDLE_ARRAY),
  events: z.array(z.unknown()).max(MAX_BUNDLE_ARRAY),
  history: z.array(z.unknown()).max(MAX_BUNDLE_ARRAY),
});


export function registerTransfer(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { defaultCore, policy, resolveCore, getScopedCore, authorizeReadNamespace } = ctx;

  // ─── Export / Import ───────────────────────────

  app.get('/api/export', async (c) => {
    const core = resolveCore(c);
    await authorizeReadNamespace(c, 'export_namespace', core.config.namespace);
    const includeArchived = c.req.query('archived') !== 'false';
    const includeEvents = c.req.query('events') !== 'false';
    const includeHistory = c.req.query('history') !== 'false';
    const bundle = svc.exportNamespace(core, { includeArchived, includeEvents, includeHistory });
    return c.json(bundle);
  });

  const importBodySchema = z.object({
    bundle: bundleSchema,
    strategy: z.enum(['skip', 'overwrite', 'merge', 'reassign']).optional(),
    targetNamespace: z.string().max(64).optional(),
  });

  app.post('/api/import',
    bodyLimit({ maxSize: ctx.maxImportBytes, onError: (c) => c.json({ error: 'Bundle too large' }, 413) }),
    async (c) => {
      const caller = c.get('caller');
      let body: z.infer<typeof importBodySchema>;
      try {
        body = importBodySchema.parse(await c.req.json());
      } catch (err) {
        if (err instanceof Error && err.name === 'BodyLimitError') throw err;
        const message = err instanceof z.ZodError
          ? err.errors.map(e => e.message).join(', ')
          : 'Invalid JSON body';
        return c.json({ error: message }, 400);
      }

      const targetNs = body.targetNamespace ?? body.bundle.namespace;
      let targetCore: EngramCore;
      try {
        targetCore = getScopedCore(targetNs);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }

      const hasRuleNodes = body.bundle.nodes.some(
        n => Boolean(n && typeof n === 'object' && (n as { type?: unknown }).type === 'rule'),
      );
      await authorizeCaller(policy, caller, 'import_bundle', {
        namespace: targetCore.config.namespace,
        strategy: body.strategy ?? 'skip',
        has_rule_nodes: hasRuleNodes,
      });

      try {
        const result = svc.importBundle(targetCore, body.bundle as unknown as svc.ExportBundle, {
          targetNamespace: body.targetNamespace,
          conflictStrategy: body.strategy,
        });
        defaultCore.cache.invalidateNamespace(targetCore.config.namespace);
        return c.json(result);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

}
