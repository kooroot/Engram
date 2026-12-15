import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { EngramCore } from '../service.js';
import * as svc from '../service.js';
import { metrics, renderMetrics, startTimer } from '../metrics.js';
import { log, newRequestId } from '../logger.js';
import { RateLimiter, type RateLimitConfig } from '../rate-limit.js';
import { ENGRAM_VERSION } from '../version.js';
import {
  authorizeCaller,
  EngramPolicyError,
  scopeAllowed,
  ScopeOnlyPolicyService,
  type CallerContext,
  type PolicyHookService,
} from '../policy/index.js';
import {
  CallerResolver,
  loadTokensFile,
  resolveTokensFilePath,
  type TokensFileConfig,
} from '../auth/tokens.js';
import {
  extractHostnameFromHostHeader,
  isLoopbackHost,
  OAuth2Server,
} from '../auth/oauth.js';
import { StreamableMcpRouter } from './mcp-transport.js';
import { mutateOpsArraySchema, normalizeOperations } from '../tools/mutate-state.js';
import { linkOpsArraySchema, normalizeLinkOps } from '../tools/link-entities.js';
import { resolveAndAuthorizeBriefScopes } from '../tools/context-brief.js';
import { IdempotencyConflictError } from '../db/idempotency.js';
import type { ToolModule } from '../tools/index.js';

const VALID_EVENT_TYPES = ['observation', 'action', 'mutation', 'query', 'system'] as const;

const contextBodySchema = z.object({
  topic: z.string().max(1000).optional(),
  entities: z.array(z.string().max(512)).max(20).optional(),
  max_tokens: z.number().min(100).max(8000).optional(),
  strategy: z.enum(['graph', 'semantic', 'hybrid']).optional(),
  read_scopes: z.array(z.string().max(64)).max(16).optional(),
});

const briefBodySchema = z.object({
  project: z.string().max(64).optional(),
  task_id: z.string().max(128).optional(),
  max_tokens: z.number().min(100).max(8000).optional(),
  read_scopes: z.array(z.string().max(64)).max(16).optional(),
});

const handoffBodySchema = z.object({
  task_id: z.string().min(1).max(128),
  namespace: z.string().max(64).optional(),
  status: z.enum(['in_progress', 'handoff', 'review', 'completed', 'failed']).optional(),
  summary: z.string().min(1).max(4000),
  artifacts: z.array(z.unknown()).max(50).optional(),
  open_issues: z.array(z.unknown()).max(50).optional(),
  from_role: z.string().max(64).optional(),
  to_role: z.string().max(64).optional(),
  idempotency_key: z.string().max(128).optional(),
});

const pinRuleBodySchema = z.object({
  name: z.string().min(1).max(512),
  summary: z.string().min(1).max(2000),
  scope: z.string().max(64).optional(),
  properties: z.record(z.unknown()).optional(),
  task_id: z.string().max(128).optional(),
  idempotency_key: z.string().max(128).optional(),
});

const logEventBodySchema = z.object({
  type: z.enum(VALID_EVENT_TYPES),
  source: z.enum(['user', 'agent', 'system']).optional(),
  session_id: z.string().max(128).optional(),
  content: z.record(z.unknown()),
  namespace: z.string().max(64).optional(),
  task_id: z.string().max(128).optional(),
  role: z.string().max(64).optional(),
  idempotency_key: z.string().max(128).optional(),
});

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

function safeInt(val: string | undefined, fallback: number): number {
  if (val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** M3: robustly parse env var as positive number with fallback */
function envInt(name: string, fallback: number): number {
  return safeInt(process.env[name], fallback);
}

function validateNamespace(ns: string): boolean {
  return /^[a-zA-Z0-9_\-.:]+$/.test(ns) && ns.length >= 1 && ns.length <= 64;
}

/**
 * Resolve rate-limiter key (authz-08). Priority:
 * 1. Verified Bearer token fingerprint (ONLY when auth middleware actually validated the token —
 *    never trust arbitrary unvalidated Bearer headers on PUBLIC_PATHS like /token or /register)
 * 2. X-Forwarded-For first hop (only when ENGRAM_TRUST_PROXY=1)
 * 3. Peer remote IP via Bun native `c.env.requestIP(c.req.raw)` (under Bun.serve)
 * 4. Peer remote IP via Hono `@hono/node-server/conninfo` (under Node)
 * 5. 'anon' fallback
 */
async function resolveClientKey(
  c: any,
  trustProxy: boolean,
  getConnInfo: ((c: any) => { remote?: { address?: string; port?: number } }) | null,
): Promise<string> {
  if (c.get('authVerified') === true) {
    const authHeader = c.req.header('authorization') ?? '';
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      const hash = createHash('sha256').update(token).digest('hex').slice(0, 16);
      return `token:${hash}`;
    }
  }

  if (trustProxy) {
    const fwd = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    if (fwd) return `ip:${fwd}`;
  }

  // Bun.serve passes the Server instance as `c.env`; use requestIP() natively
  const bunServer = c.env as { requestIP?: (req: Request) => { address?: string } | null } | undefined;
  if (bunServer && typeof bunServer.requestIP === 'function') {
    try {
      const addr = bunServer.requestIP(c.req.raw)?.address;
      if (addr) return `ip:${addr}`;
    } catch {
      // Fall through
    }
  }

  if (getConnInfo) {
    try {
      const info = getConnInfo(c);
      if (info.remote?.address) return `ip:${info.remote.address}`;
    } catch {
      // conninfo not wired — fall through
    }
  }
  return 'anon';
}

function parseAllowlist(raw: string | undefined): Set<string> | null {
  if (!raw) return null;
  const list = raw.split(',').map(s => s.trim()).filter(Boolean);
  return list.length > 0 ? new Set(list) : null;
}

/** Normalize /api/nodes/01HXYZ to /api/nodes/:id for metric cardinality */
function normalizePath(path: string): string {
  return path
    .replace(/\/api\/nodes\/[^/]+/, '/api/nodes/:id')
    .replace(/\/api\/edges\/[^/]+/, '/api/edges/:nodeId')
    .replace(/\/api\/history\/[^/]+/, '/api/history/:nodeId')
    .replace(/\/api\/handoff\/[^/]+/, '/api/handoff/:taskId');
}

export interface ApiOptions {
  /** If true, allow ?namespace= or X-Engram-Namespace header to override default core */
  allowPerRequestNamespace?: boolean;
  /** Rate limit config (overrides env). Set to `false` to disable. */
  rateLimit?: RateLimitConfig | false;
  /**
   * Legacy Bearer token(s) required for API access.
   * - Single string: that token must match
   * - Array: any matching token is allowed
   * - undefined: reads ENGRAM_API_TOKEN env (comma-separated)
   */
  authTokens?: string | string[];
  /** Explicit path to `tokens.yaml`. Pass `false` to skip auto-discovering `~/.engram/tokens.yaml`. */
  tokensFile?: string | false;
  /** In-memory `tokens.yaml` config (overrides disk loading; ideal for tests and embedding). */
  tokensConfig?: TokensFileConfig;
  /** PolicyHook implementation (defaults to `ScopeOnlyPolicyService`). */
  policy?: PolicyHookService;
  /** Extra pluggable MCP tool modules (e.g. `hub_*` orchestrator tools) mounted on `/mcp`. */
  extraToolModules?: ReadonlyArray<ToolModule>;
  /** Public base URL advertised in OAuth 2.1 metadata (defaults to ENGRAM_PUBLIC_URL or request origin). */
  publicUrl?: string;
  /** Auto-approve pre-registered OAuth 2.1 clients on GET /authorize. */
  oauthAutoApprove?: boolean;
  /** Operator approval secret for interactive POST /authorize (mandatory on public URLs unless oauthAutoApprove=true). */
  oauthApprovalSecret?: string;
  /** Enable RFC 7591 dynamic client registration (`POST /register`). Default false. */
  oauthDynamicRegistration?: boolean;
  /** Max dynamically registered OAuth clients (`POST /register`). Default 50. */
  oauthMaxDynamicClients?: number;
  /** Max in-memory pending consent/code entries before 429. Default 500. */
  oauthMaxPendingAuth?: number;
  /** Force stateless MCP mode on `/mcp`. Default false (supports both stateful sessions and stateless calls). */
  mcpStateless?: boolean;
  /** Force JSON responses for Streamable HTTP MCP instead of SSE. Default true. */
  mcpEnableJsonResponse?: boolean;
  /** Host address the HTTP server binds to (e.g. "127.0.0.1" or "0.0.0.0"). Used for fail-closed guards. */
  bindHost?: string;
  /** Explicitly allow starting without authentication on a non-loopback bindHost. Default false. */
  allowUnauthenticated?: boolean;
  /** Explicit Host header allowlist for DNS rebinding protection (in addition to loopback and publicUrl). */
  allowedHosts?: string[];
  /** Explicit CORS allowed origin(s). Defaults to none (no wildcard `*`). */
  corsOrigin?: string | string[];
}

/** Build token list from option or env var */
function resolveLegacyTokens(opt?: string | string[]): string[] {
  if (Array.isArray(opt)) return opt.filter(Boolean);
  if (typeof opt === 'string') return opt ? [opt] : [];
  const env = process.env['ENGRAM_API_TOKEN'];
  if (!env) return [];
  return env.split(',').map(t => t.trim()).filter(Boolean);
}

/** Extract rate limit config from env vars (M3: NaN-safe) */
function envRateLimit(): RateLimitConfig | false {
  if (process.env['ENGRAM_RATE_LIMIT'] === 'off') return false;
  return {
    burst: envInt('ENGRAM_RATE_BURST', 60),
    refillPerSecond: envInt('ENGRAM_RATE_PER_SEC', 10),
    idleTimeoutMs: 300_000,
  };
}

const PUBLIC_PATHS = new Set([
  '/api/health',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-authorization-server',
  '/authorize',
  '/token',
  '/revoke',
  '/register',
]);

type AppEnv = {
  Variables: {
    caller: CallerContext;
    authVerified: boolean;
  };
};

export function createApp(defaultCore: EngramCore, opts: ApiOptions = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const allowPerRequest = opts.allowPerRequestNamespace ?? true;
  const policy: PolicyHookService = opts.policy ?? ScopeOnlyPolicyService;
  const namespaceAllowlist = parseAllowlist(process.env['ENGRAM_NAMESPACE_ALLOWLIST']);

  // Load `tokens.yaml` (if provided or discovered on disk).
  // Fail closed on load/parse errors so a broken config never silently disables auth.
  let tokensConfig: TokensFileConfig | undefined = opts.tokensConfig;
  if (!tokensConfig && opts.tokensFile !== false) {
    const filePath = resolveTokensFilePath(defaultCore.config.dataDir, opts.tokensFile);
    if (filePath) {
      try {
        tokensConfig = loadTokensFile(filePath);
        log.info('tokens_loaded', {
          path: filePath,
          tokens: tokensConfig.tokens.length,
          oauth_clients: tokensConfig.oauth_clients.length,
        });
      } catch (err) {
        log.error('tokens_load_failed', { path: filePath, error: String(err) });
        throw new Error(
          `Failed to load tokens config at '${filePath}' (refusing to start unauthenticated): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  const legacyTokens = resolveLegacyTokens(opts.authTokens);
  if (
    opts.authTokens === undefined
    && process.env['ENGRAM_API_TOKEN'] !== undefined
    && legacyTokens.length === 0
    && !tokensConfig
  ) {
    log.error('auth_misconfigured', {
      hint: 'ENGRAM_API_TOKEN is set but empty/invalid — refusing to start with auth disabled',
    });
    throw new Error('ENGRAM_API_TOKEN is set but contains no valid tokens (refusing to start unauthenticated)');
  }

  // C-B1: only trust X-Forwarded-For / X-Forwarded-Host when explicitly opted-in
  const trustProxy = process.env['ENGRAM_TRUST_PROXY'] === '1'
    || process.env['ENGRAM_TRUST_PROXY'] === 'true';

  const resolvedPublicUrl = opts.publicUrl ?? process.env['ENGRAM_PUBLIC_URL'];

  const oauthServer = new OAuth2Server({
    defaultNamespace: defaultCore.config.namespace,
    clients: tokensConfig?.oauth_clients ?? [],
    db: defaultCore.db,
    publicUrl: resolvedPublicUrl,
    autoApprove: opts.oauthAutoApprove,
    approvalSecret: opts.oauthApprovalSecret,
    dynamicRegistration: opts.oauthDynamicRegistration,
    maxDynamicClients: opts.oauthMaxDynamicClients,
    maxPendingAuth: opts.oauthMaxPendingAuth,
    bindHost: opts.bindHost,
    trustProxy,
  });

  const resolver = new CallerResolver({
    defaultNamespace: defaultCore.config.namespace,
    legacyTokens,
    tokensConfig,
    resolveDynamicToken: (tok) => oauthServer.resolveAccessToken(tok),
    oauthDynamicRegistration: oauthServer.isDynamicRegistrationEnabled,
  });

  const allowUnauthenticated = opts.allowUnauthenticated
    ?? (process.env['ENGRAM_ALLOW_UNAUTHENTICATED'] === '1'
      || process.env['ENGRAM_ALLOW_UNAUTHENTICATED'] === 'true');

  if (opts.bindHost && !isLoopbackHost(opts.bindHost) && !resolver.isAuthRequired && !allowUnauthenticated) {
    throw new Error(
      `Refusing to bind Engram HTTP server to non-loopback host '${opts.bindHost}' without authentication. `
      + `Configure tokens.yaml / ENGRAM_API_TOKEN, or pass --allow-unauthenticated / ENGRAM_ALLOW_UNAUTHENTICATED=1 to override.`,
    );
  }

  const mcpRouter = new StreamableMcpRouter({
    core: defaultCore,
    policy,
    extraModules: opts.extraToolModules,
    stateless: opts.mcpStateless,
    enableJsonResponse: opts.mcpEnableJsonResponse ?? true,
  });

  function getScopedCore(ns: string): EngramCore {
    if (!ns || ns === defaultCore.config.namespace) return defaultCore;
    if (!validateNamespace(ns)) {
      throw new Error('Invalid namespace format');
    }
    if (namespaceAllowlist && !namespaceAllowlist.has(ns)) {
      throw new Error(`Namespace '${ns}' is not in the allowlist`);
    }
    return defaultCore.forNamespace(ns);
  }

  /** Resolve which EngramCore to use for a REST request */
  function resolveCore(c: any, bodyNamespace?: string): EngramCore {
    if (!allowPerRequest) return defaultCore;
    const caller = c.get('caller') as CallerContext | undefined;
    const requested = bodyNamespace
      ?? c.req.query('namespace')
      ?? c.req.header('x-engram-namespace')
      ?? caller?.defaultNamespace;
    if (!requested || requested === defaultCore.config.namespace) {
      return defaultCore;
    }
    return getScopedCore(requested);
  }

  // Parse explicit CORS origins (default: none — never wildcard `*` by default)
  const rawCors = opts.corsOrigin ?? process.env['ENGRAM_CORS_ORIGIN'];
  const corsList = Array.isArray(rawCors)
    ? rawCors.map(s => s.trim()).filter(Boolean)
    : (typeof rawCors === 'string'
      ? rawCors.split(',').map(s => s.trim()).filter(Boolean)
      : []);
  const allowAllCors = corsList.includes('*');
  const allowedOrigins = new Set(corsList.filter(o => o !== '*'));

  let publicUrlOrigin: string | null = null;
  let publicUrlHostname: string | null = null;
  if (resolvedPublicUrl) {
    try {
      const parsedPub = new URL(resolvedPublicUrl);
      publicUrlOrigin = parsedPub.origin;
      publicUrlHostname = parsedPub.hostname.toLowerCase();
    } catch { /* ignore invalid URL */ }
  }

  // Parse explicit allowed Host headers for DNS rebinding protection
  const rawAllowedHosts = opts.allowedHosts
    ?? (process.env['ENGRAM_ALLOWED_HOSTS']
      ? process.env['ENGRAM_ALLOWED_HOSTS'].split(',').map(s => s.trim()).filter(Boolean)
      : []);
  const allowAllHosts = rawAllowedHosts.includes('*');
  const allowedHosts = new Set<string>(rawAllowedHosts.filter(h => h !== '*').map(h => h.toLowerCase()));
  if (publicUrlHostname) allowedHosts.add(publicUrlHostname);
  if (opts.bindHost && opts.bindHost !== '0.0.0.0' && opts.bindHost !== '::') {
    allowedHosts.add(opts.bindHost.toLowerCase().replace(/^\[|\]$/g, ''));
  }

  // DNS Rebinding (Host) + Cross-Origin (Origin) protection middleware
  app.use('*', async (c, next) => {
    if (!allowAllHosts) {
      const hostHeader = c.req.header('host');
      const hostname = extractHostnameFromHostHeader(hostHeader);
      if (hostname && !isLoopbackHost(hostname) && !allowedHosts.has(hostname)) {
        log.warn('dns_rebinding_blocked', { host: hostHeader, path: c.req.path });
        return c.json({ error: 'Forbidden: invalid Host header' }, 403);
      }
    }

    const origin = c.req.header('origin');
    if (origin !== undefined && !allowAllCors) {
      let reqOrigin: string | null = null;
      try { reqOrigin = new URL(c.req.url).origin; } catch { /* ignore */ }
      const isSameOrigin = (reqOrigin !== null && origin === reqOrigin)
        || (publicUrlOrigin !== null && origin === publicUrlOrigin);
      if (!isSameOrigin && !allowedOrigins.has(origin)) {
        log.warn('cross_origin_blocked', { origin, path: c.req.path });
        return c.json({ error: 'Forbidden: cross-origin request blocked' }, 403);
      }
    }

    return next();
  });

  if (allowAllCors || allowedOrigins.size > 0) {
    app.use('*', cors({
      origin: (origin) => {
        if (allowAllCors) return '*';
        return allowedOrigins.has(origin) ? origin : '';
      },
      allowHeaders: [
        'Content-Type',
        'Authorization',
        'Mcp-Session-Id',
        'MCP-Protocol-Version',
        'Last-Event-ID',
        'X-Engram-Namespace',
        'X-Engram-Agent-Id',
        'X-Engram-Role',
        'X-Engram-Task-Id',
      ],
      exposeHeaders: ['Mcp-Session-Id', 'X-Request-ID'],
    }));
  }

  // Auth & Caller resolution: runs BEFORE rate limit so unauthenticated
  // requests don't consume legit agent rate budget.
  app.use('*', async (c, next) => {
    const headerHints = {
      agentId: c.req.header('x-engram-agent-id')?.trim() || undefined,
      role: c.req.header('x-engram-role')?.trim() || undefined,
      taskId: c.req.header('x-engram-task-id')?.trim() || undefined,
      namespace: c.req.header('x-engram-namespace')?.trim() || undefined,
    };

    if (PUBLIC_PATHS.has(c.req.path)) {
      c.set('authVerified', false);
      c.set('caller', resolver.anonymousCaller(headerHints));
      return next();
    }

    if (!resolver.isAuthRequired) {
      c.set('authVerified', false);
      c.set('caller', resolver.anonymousCaller(headerHints));
      return next();
    }

    const header = c.req.header('authorization') ?? '';
    if (!header.startsWith('Bearer ')) {
      metrics.authFailures.inc({ reason: 'missing' });
      log.warn('auth_missing', { path: c.req.path });
      const origin = (opts.publicUrl ?? process.env['ENGRAM_PUBLIC_URL'] ?? new URL(c.req.url).origin).replace(/\/+$/, '');
      c.header('WWW-Authenticate', `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`);
      return c.json({ error: 'Missing Authorization header' }, 401);
    }

    const token = header.slice(7).trim();
    const caller = resolver.resolveBearer(token, headerHints);
    if (!caller) {
      metrics.authFailures.inc({ reason: 'invalid' });
      log.warn('auth_invalid', { path: c.req.path });
      return c.json({ error: 'Invalid token' }, 403);
    }

    c.set('authVerified', true);
    c.set('caller', caller);
    return next();
  });

  // Rate limiting (per token fingerprint or remote address)
  const rlConfig = opts.rateLimit ?? envRateLimit();
  const limiter = rlConfig === false ? null : new RateLimiter(rlConfig);

  if (limiter) {
    const conninfoPromise = import('@hono/node-server/conninfo')
      .then(m => m.getConnInfo)
      .catch(() => null);

    app.use('*', async (c, next) => {
      if (c.req.path === '/api/health' || c.req.path === '/api/metrics' || c.req.path.startsWith('/.well-known/')) {
        return next();
      }

      const key = await resolveClientKey(c, trustProxy, await conninfoPromise);
      const { allowed, retryAfterMs } = limiter.tryConsume(key);
      if (!allowed) {
        c.header('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
        c.header('X-RateLimit-Burst', String(limiter.config.burst));
        c.header('X-RateLimit-Refill-Per-Sec', String(limiter.config.refillPerSecond));
        return c.json({ error: 'Too many requests', retry_after_ms: retryAfterMs }, 429);
      }
      return next();
    });
  }

  // Request logging + metrics
  app.use('*', async (c, next) => {
    const requestId = newRequestId();
    const stop = startTimer();
    const method = c.req.method;
    const reqPath = c.req.path;

    c.header('X-Request-ID', requestId);
    await next();

    const duration = stop();
    const status = c.res.status;
    const labels = { method, path: normalizePath(reqPath), status: String(status) };

    metrics.apiRequests.inc(labels);
    metrics.apiDuration.observe(labels, duration);
    if (status >= 400) metrics.apiErrors.inc(labels);

    log.info('http', {
      requestId,
      method,
      path: reqPath,
      status,
      agent_id: c.get('caller')?.agentId,
      duration_ms: Math.round(duration * 1000),
    });
  });

  // ─── OAuth 2.1 Discovery & Token Endpoints ─────
  oauthServer.mount(app as unknown as Hono);

  // ─── Remote Streamable HTTP MCP (/mcp) ─────────
  const MAX_MCP_BYTES = envInt('ENGRAM_MCP_MAX_BYTES', 2 * 1024 * 1024);
  app.all('/mcp',
    bodyLimit({
      maxSize: MAX_MCP_BYTES,
      onError: (c) => c.json(
        { jsonrpc: '2.0', error: { code: -32000, message: 'Payload too large' }, id: null },
        413,
      ),
    }),
    async (c) => {
      const caller = c.get('caller');
      return mcpRouter.handle(c, caller);
    },
  );

  // ─── Metrics & Health ──────────────────────────

  app.get('/api/metrics', (c) => {
    return c.text(renderMetrics(), 200, { 'Content-Type': 'text/plain; version=0.0.4' });
  });

  app.get('/api/health', (c) => {
    return c.json({
      status: 'ok',
      version: ENGRAM_VERSION,
      mcp: true,
      auth: resolver.isAuthRequired,
    });
  });

  async function authorizeReadNamespace(c: any, tool: string, namespace: string): Promise<void> {
    const caller = c.get('caller') as CallerContext;
    await authorizeCaller(policy, caller, tool, { namespace });
  }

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
    const current = scopeAllowed(caller.readScopes, defaultCore.config.namespace)
      ? defaultCore.config.namespace
      : (caller.defaultNamespace && scopeAllowed(caller.readScopes, caller.defaultNamespace)
        ? caller.defaultNamespace
        : null);
    return c.json({ namespaces: visible, current });
  });

  // ─── Usage (with per-agent breakdown) ──────────

  app.get('/api/usage', async (c) => {
    const caller = c.get('caller');
    const days = safeInt(c.req.query('days'), 7);
    const sinceMs = Date.now() - days * 86_400_000;
    const nsFilter = c.req.query('namespace') || undefined;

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
    const type = typeParam && VALID_EVENT_TYPES.includes(typeParam as any)
      ? typeParam as typeof VALID_EVENT_TYPES[number]
      : undefined;
    if (typeParam && !type) {
      return c.json({ error: `Invalid type. Valid: ${VALID_EVENT_TYPES.join(', ')}` }, 400);
    }
    const events = svc.listEvents(core, { limit, type });
    return c.json({ events, count: events.length, namespace: core.config.namespace });
  });

  // ─── Context & Brief ───────────────────────────

  const MAX_CONTEXT_BYTES = envInt('ENGRAM_CONTEXT_MAX_BYTES', 64_000);
  const MAX_MUTATE_BYTES = envInt('ENGRAM_MUTATE_MAX_BYTES', 512_000);
  const MAX_IMPORT_BYTES = envInt('ENGRAM_IMPORT_MAX_BYTES', 16 * 1024 * 1024);

  app.post('/api/context',
    bodyLimit({ maxSize: MAX_CONTEXT_BYTES, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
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
    bodyLimit({ maxSize: MAX_CONTEXT_BYTES, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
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

  // ─── Write API: Mutate / Link / Log / Pin Rule (Phase 4) ───

  app.post('/api/mutate',
    bodyLimit({ maxSize: MAX_MUTATE_BYTES, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
    async (c) => {
      const caller = c.get('caller');
      let raw: Record<string, unknown>;
      try {
        raw = await c.req.json() as Record<string, unknown>;
      } catch (err) {
        if (err instanceof Error && err.name === 'BodyLimitError') throw err;
        return c.json({ error: 'Invalid JSON body' }, 400);
      }

      const rawOps = normalizeOperations(raw);
      if (rawOps.length === 0) {
        return c.json({ error: 'Provide `operations` array or flat single-op fields with `op`' }, 400);
      }
      const parsedOps = mutateOpsArraySchema.safeParse(rawOps);
      if (!parsedOps.success) {
        return c.json({ error: parsedOps.error.errors.map(e => e.message).join(', ') }, 400);
      }
      const ops = parsedOps.data as unknown as typeof rawOps;
      const bodyNs = typeof raw['namespace'] === 'string' ? raw['namespace'] : undefined;
      const core = resolveCore(c, bodyNs);
      const taskId = typeof raw['task_id'] === 'string' ? raw['task_id'] : caller.taskId;
      const idemKey = typeof raw['idempotency_key'] === 'string' ? raw['idempotency_key'].slice(0, 128) : undefined;

      await authorizeCaller(policy, caller, 'mutate_state', {
        ...raw,
        namespace: core.config.namespace,
        operations: ops,
      });

      const { value: result, replayed } = await defaultCore.idempotencyStore.run(
        idemKey,
        core.config.namespace,
        'mutate_state',
        () => {
          const res = core.stateTree.mutate(ops, {
            source_agent: caller.agentId,
            role: caller.role ?? null,
            task_id: taskId ?? null,
          });
          for (const r of res.results) defaultCore.cache.invalidateNode(r.node_id);
          defaultCore.cache.invalidateNamespace(core.config.namespace);
          return { ...res, namespace: core.config.namespace };
        },
        { ops },
      );
      return c.json(replayed ? { ...result, idempotent_replay: true } : result);
    });

  app.post('/api/link',
    bodyLimit({ maxSize: MAX_MUTATE_BYTES, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
    async (c) => {
      const caller = c.get('caller');
      let raw: Record<string, unknown>;
      try {
        raw = await c.req.json() as Record<string, unknown>;
      } catch (err) {
        if (err instanceof Error && err.name === 'BodyLimitError') throw err;
        return c.json({ error: 'Invalid JSON body' }, 400);
      }

      const rawOps = normalizeLinkOps(raw);
      if (rawOps.length === 0) {
        return c.json({ error: 'Provide `operations` array or flat single-op fields with `op`' }, 400);
      }
      const parsedOps = linkOpsArraySchema.safeParse(rawOps);
      if (!parsedOps.success) {
        return c.json({ error: parsedOps.error.errors.map(e => e.message).join(', ') }, 400);
      }
      const ops = parsedOps.data as unknown as typeof rawOps;
      const bodyNs = typeof raw['namespace'] === 'string' ? raw['namespace'] : undefined;
      const core = resolveCore(c, bodyNs);
      const taskId = typeof raw['task_id'] === 'string' ? raw['task_id'] : caller.taskId;
      const idemKey = typeof raw['idempotency_key'] === 'string' ? raw['idempotency_key'].slice(0, 128) : undefined;

      await authorizeCaller(policy, caller, 'link_entities', {
        ...raw,
        namespace: core.config.namespace,
        operations: ops,
      });

      const { value: result, replayed } = await defaultCore.idempotencyStore.run(
        idemKey,
        core.config.namespace,
        'link_entities',
        () => {
          const res = core.stateTree.link(ops, {
            source_agent: caller.agentId,
            role: caller.role ?? null,
            task_id: taskId ?? null,
          });
          for (const op of ops) {
            if ('source_id' in op && op.source_id) defaultCore.cache.invalidateNode(op.source_id);
            if ('target_id' in op && op.target_id) defaultCore.cache.invalidateNode(op.target_id);
          }
          defaultCore.cache.invalidateNamespace(core.config.namespace);
          return { ...res, namespace: core.config.namespace };
        },
        { ops },
      );
      return c.json(replayed ? { ...result, idempotent_replay: true } : result);
    });

  app.post('/api/log',
    bodyLimit({ maxSize: MAX_MUTATE_BYTES, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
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

      const { value: result, replayed } = await defaultCore.idempotencyStore.run(
        body.idempotency_key,
        core.config.namespace,
        'log_event',
        () => {
          const ev = core.eventLog.append({
            type: body.type,
            source: body.source ?? 'agent',
            session_id: body.session_id,
            content: body.content,
            agent_id: caller.agentId,
            role: body.role ?? caller.role ?? null,
            task_id: body.task_id ?? caller.taskId ?? null,
          });
          return { event_id: ev.id, timestamp: ev.timestamp, namespace: core.config.namespace };
        },
        { type: body.type, source: body.source ?? 'agent', session_id: body.session_id, content: body.content },
      );
      return c.json(replayed ? { ...result, idempotent_replay: true } : result);
    });

  app.post('/api/pin-rule',
    bodyLimit({ maxSize: MAX_CONTEXT_BYTES, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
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

      const { value: result, replayed } = await defaultCore.idempotencyStore.run(
        body.idempotency_key,
        scope,
        'engram_pin_rule',
        () => svc.pinRule(defaultCore, {
          name: body.name,
          summary: body.summary,
          scope,
          properties: body.properties,
          attribution: {
            source_agent: caller.agentId,
            role: caller.role ?? null,
            task_id: body.task_id ?? caller.taskId ?? null,
          },
        }),
        { name: body.name, summary: body.summary, scope, properties: body.properties },
      );
      return c.json(replayed ? { ...result, idempotent_replay: true } : result);
    });

  // ─── Handoff Endpoints (Phase 4) ───────────────

  app.post('/api/handoff',
    bodyLimit({ maxSize: MAX_MUTATE_BYTES, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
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

      const { value: handoff, replayed } = await defaultCore.idempotencyStore.run(
        body.idempotency_key,
        core.config.namespace,
        'engram_handoff_pack',
        () => svc.writeHandoff(defaultCore, {
          task_id: body.task_id,
          namespace: core.config.namespace,
          from_agent: caller.agentId,
          from_role: body.from_role ?? caller.role ?? null,
          to_role: body.to_role ?? null,
          status: body.status ?? 'handoff',
          summary: body.summary,
          artifacts: body.artifacts ?? [],
          open_issues: body.open_issues ?? [],
        }),
        {
          task_id: body.task_id,
          status: body.status ?? 'handoff',
          summary: body.summary,
          artifacts: body.artifacts ?? [],
          open_issues: body.open_issues ?? [],
        },
      );
      return c.json(replayed ? { handoff, idempotent_replay: true } : { handoff }, 201);
    });

  app.get('/api/handoff/:taskId', async (c) => {
    const caller = c.get('caller');
    const taskId = c.req.param('taskId');
    const limit = safeInt(c.req.query('limit'), 10);
    const nsQuery = c.req.query('namespace');
    const scopes = nsQuery
      ? [nsQuery]
      : (caller.readScopes.length > 0 ? [...caller.readScopes] : [defaultCore.config.namespace]);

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
    task_id: z.string().max(128).optional(),
  });

  app.post('/api/merge',
    bodyLimit({ maxSize: MAX_CONTEXT_BYTES, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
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
      const result = svc.mergeNodes(core, body.source, body.target, {
        source_agent: caller.agentId,
        role: caller.role ?? null,
        task_id: body.task_id ?? caller.taskId ?? null,
      });
      defaultCore.cache.invalidateNamespace(core.config.namespace);
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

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
    bodyLimit({ maxSize: MAX_IMPORT_BYTES, onError: (c) => c.json({ error: 'Bundle too large' }, 413) }),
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

      const targetNs = body.targetNamespace ?? (body.bundle as any).namespace;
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

  // ─── History ───────────────────────────────────

  app.get('/api/history/:nodeId', async (c) => {
    const core = resolveCore(c);
    await authorizeReadNamespace(c, 'get_history', core.config.namespace);
    const result = svc.getNodeHistory(core, c.req.param('nodeId'));
    if (!result) return c.json({ error: 'Node not found' }, 404);
    return c.json(result);
  });

  // ─── Error handler ─────────────────────────────

  app.onError((err, c) => {
    if (err.name === 'BodyLimitError') {
      return c.json({ error: 'Payload too large' }, 413);
    }
    if (
      err instanceof EngramPolicyError
      || (err && typeof err === 'object' && (err as { _tag?: unknown })._tag === 'EngramPolicyError')
    ) {
      const pe = err as unknown as { code: string; message: string };
      return c.json({ error: pe.code, message: pe.message }, 403);
    }
    if (err instanceof IdempotencyConflictError) {
      return c.json({ error: err.code, message: err.message }, 409);
    }
    if (err.message.includes('namespace') || err.message.includes('Invalid')) {
      return c.json({ error: err.message }, 400);
    }
    console.error('API error:', err);
    return c.json({ error: 'Internal server error' }, 500);
  });

  return app;
}
