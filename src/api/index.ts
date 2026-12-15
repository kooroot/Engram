import { readEngramEnv } from '../config/load-env-file.js';
import { Hono } from 'hono';
import { routePath } from 'hono/route';
import { isIPv6 } from 'node:net';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import { createHash } from 'node:crypto';
import type { EngramCore } from '../service.js';
import { metrics, renderMetrics, startTimer } from '../metrics.js';
import { log, newRequestId } from '../logger.js';
import { RateLimiter, type RateLimitConfig } from '../rate-limit.js';
import { ENGRAM_VERSION } from '../version.js';
import { EngramPolicyError, ScopeOnlyPolicyService, type PolicyHookService } from '../policy/index.js';
import { CallerResolver, loadTokensFile, resolveTokensFilePath, TokensFileSchema, type TokensFileConfig } from '../auth/tokens.js';
import { isLoopbackHost, OAuth2Server } from '../auth/oauth.js';
import { StreamableMcpRouter } from './mcp-transport.js';
import { VersionConflictError } from '../db/state-tree.js';
import { IdempotencyConflictError } from '../db/idempotency.js';
import type { ToolModule } from '../tools/index.js';
import { type AppEnv, createRouteContext, envInt, validateNamespace } from './route-context.js';
import { registerReads } from './reads.js';
import { registerWrites } from './writes.js';
import { registerTransfer } from './transfer.js';

/**
 * Resolve rate-limiter key (authz-08). Priority:
 * 1. Verified Bearer token fingerprint (ONLY when auth middleware actually validated the token —
 *    never trust arbitrary unvalidated Bearer headers on PUBLIC_PATHS like /token or /register)
 * 2. X-Forwarded-For last hop (only when ENGRAM_TRUST_PROXY=1)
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
    const forwarded = c.req.header('x-forwarded-for')?.split(',').map((v: string) => v.trim()).filter(Boolean);
    const fwd = forwarded?.at(-1);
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

const METRIC_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** Parse an authority, retaining explicit ports (even 80/443) and bracketed IPv6. */
function parseHost(value: string): URL | null {
  if (!/^[a-z0-9._:[\]-]+$/i.test(value) || value.endsWith(':')) return null;
  try {
    const url = new URL('engram://' + value.toLowerCase());
    return url.hostname && url.port !== '0' ? url : null;
  } catch {
    return null;
  }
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
function resolveLegacyTokens(opt: string | string[] | undefined, env: string | undefined): string[] {
  if (Array.isArray(opt)) return opt.filter(Boolean);
  if (typeof opt === 'string') return opt ? [opt] : [];
  if (!env) return [];
  return env.split(',').map(t => t.trim()).filter(Boolean);
}

/** Extract rate limit config from env vars (M3: NaN-safe) */
function envRateLimit(env: NodeJS.ProcessEnv): RateLimitConfig | false {
  if (env['ENGRAM_RATE_LIMIT'] === 'off') return false;
  return {
    burst: envInt('ENGRAM_RATE_BURST', 60, env),
    refillPerSecond: envInt('ENGRAM_RATE_PER_SEC', 10, env),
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

export function createApp(defaultCore: EngramCore, opts: ApiOptions = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const env = readEngramEnv(defaultCore.config.dataDir);
  const allowPerRequest = opts.allowPerRequestNamespace ?? true;
  const policy: PolicyHookService = opts.policy ?? ScopeOnlyPolicyService;
  const routes = createRouteContext(defaultCore, policy, allowPerRequest, env);

  // Load `tokens.yaml` (if provided or discovered on disk).
  // Fail closed on load/parse errors so a broken config never silently disables auth.
  let tokensConfig: TokensFileConfig | undefined = opts.tokensConfig
    ? TokensFileSchema.parse(opts.tokensConfig)
    : undefined;
  if (!tokensConfig && opts.tokensFile !== false) {
    const filePath = resolveTokensFilePath(defaultCore.config.dataDir, opts.tokensFile ?? env.ENGRAM_TOKENS_FILE);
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

  const legacyTokens = resolveLegacyTokens(opts.authTokens, env.ENGRAM_API_TOKEN);
  if (
    opts.authTokens === undefined
    && env['ENGRAM_API_TOKEN'] !== undefined
    && legacyTokens.length === 0
    && !tokensConfig
  ) {
    log.error('auth_misconfigured', {
      hint: 'ENGRAM_API_TOKEN is set but empty/invalid — refusing to start with auth disabled',
    });
    throw new Error('ENGRAM_API_TOKEN is set but contains no valid tokens (refusing to start unauthenticated)');
  }

  // C-B1: only trust X-Forwarded-For / X-Forwarded-Host when explicitly opted-in
  const trustProxy = env['ENGRAM_TRUST_PROXY'] === '1'
    || env['ENGRAM_TRUST_PROXY'] === 'true';

  const resolvedPublicUrl = opts.publicUrl ?? env['ENGRAM_PUBLIC_URL'];

  const oauthServer = new OAuth2Server({
    defaultNamespace: defaultCore.config.namespace,
    clients: tokensConfig?.oauth_clients ?? [],
    db: defaultCore.db,
    publicUrl: resolvedPublicUrl,
    autoApprove: opts.oauthAutoApprove ?? env.ENGRAM_OAUTH_AUTO_APPROVE === '1',
    approvalSecret: opts.oauthApprovalSecret ?? env.ENGRAM_OAUTH_APPROVAL_SECRET,
    dynamicRegistration: opts.oauthDynamicRegistration ?? env.ENGRAM_OAUTH_DYNAMIC_REGISTRATION === '1',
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
    ?? (env['ENGRAM_ALLOW_UNAUTHENTICATED'] === '1'
      || env['ENGRAM_ALLOW_UNAUTHENTICATED'] === 'true');

  if (opts.bindHost && !isLoopbackHost(opts.bindHost) && !resolver.isAuthRequired && !allowUnauthenticated) {
    throw new Error(
      `Refusing to bind Engram HTTP server to non-loopback host '${opts.bindHost}' without authentication. `
      + `Configure tokens.yaml / ENGRAM_API_TOKEN, or pass --allow-unauthenticated / ENGRAM_ALLOW_UNAUTHENTICATED=1 to override.`,
    );
  }

  const rlConfig = opts.rateLimit ?? envRateLimit(env);
  const limiter = rlConfig === false ? null : new RateLimiter(rlConfig);
  const conninfoPromise = limiter
    ? import('@hono/node-server/conninfo').then(m => m.getConnInfo).catch(() => null)
    : Promise.resolve(null);
  const rateLimitResponse = async (c: any): Promise<Response | null> => {
    if (!limiter) return null;
    const key = await resolveClientKey(c, trustProxy, await conninfoPromise);
    const { allowed, retryAfterMs } = limiter.tryConsume(key);
    if (allowed) return null;
    c.header('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
    c.header('X-RateLimit-Burst', String(limiter.config.burst));
    c.header('X-RateLimit-Refill-Per-Sec', String(limiter.config.refillPerSecond));
    return c.json({ error: 'Too many requests', retry_after_ms: retryAfterMs }, 429);
  };

  const mcpRouter = new StreamableMcpRouter({
    core: defaultCore,
    policy,
    extraModules: opts.extraToolModules,
    stateless: opts.mcpStateless,
    enableJsonResponse: opts.mcpEnableJsonResponse ?? true,
  });

  // Parse explicit CORS origins (default: none — never wildcard `*` by default)
  const rawCors = opts.corsOrigin ?? env['ENGRAM_CORS_ORIGIN'];
  const corsList = Array.isArray(rawCors)
    ? rawCors.map(s => s.trim()).filter(Boolean)
    : (typeof rawCors === 'string'
      ? rawCors.split(',').map(s => s.trim()).filter(Boolean)
      : []);
  const allowAllCors = corsList.includes('*');
  const allowedOrigins = new Set(corsList.filter(o => o !== '*'));

  let publicUrlOrigin: string | null = null;
  let publicUrlHost: string | null = null;
  if (resolvedPublicUrl) {
    try {
      const parsedPub = new URL(resolvedPublicUrl);
      publicUrlOrigin = parsedPub.origin;
      publicUrlHost = parsedPub.host.toLowerCase();
    } catch { /* ignore invalid URL */ }
  }

  // Parse explicit allowed Host headers for DNS rebinding protection
  const rawAllowedHosts = opts.allowedHosts
    ?? (env['ENGRAM_ALLOWED_HOSTS']
      ? env['ENGRAM_ALLOWED_HOSTS'].split(',').map(s => s.trim()).filter(Boolean)
      : []);
  const allowAllHosts = rawAllowedHosts.includes('*');
  const allowedHosts = new Set<string>();
  const explicitHosts = new Set<string>();
  for (const rule of rawAllowedHosts) {
    if (rule === '*') continue;
    const parsed = parseHost(isIPv6(rule) ? `[${rule}]` : rule.trim());
    if (!parsed) throw new Error(`Invalid allowed host: ${rule}. Use hostname, hostname:port or [IPv6]:port.`);
    allowedHosts.add(parsed.host);
    explicitHosts.add(parsed.hostname);
  }
  if (publicUrlHost) allowedHosts.add(publicUrlHost);
  if (opts.bindHost && opts.bindHost !== '0.0.0.0' && opts.bindHost !== '::') {
    const bound = parseHost(isIPv6(opts.bindHost) ? `[${opts.bindHost}]` : opts.bindHost);
    if (bound && !explicitHosts.has(bound.hostname)) allowedHosts.add(bound.host);
  }

  // DNS Rebinding (Host) + Cross-Origin (Origin) protection middleware
  app.use('*', async (c, next) => {
    if (!allowAllHosts) {
      const hostHeader = c.req.header('host') ?? new URL(c.req.url).host;
      const host = parseHost(hostHeader);
      if (!host || (!isLoopbackHost(host.hostname) && !allowedHosts.has(host.hostname) && !allowedHosts.has(host.host))) {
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

  // Auth & Caller resolution. Missing and invalid credentials are throttled by
  // the same per-client limiter before returning an auth error.
  app.use('*', async (c, next) => {
    const headerHints = {
      agentId: c.req.header('x-engram-agent-id')?.trim() || undefined,
      role: c.req.header('x-engram-role')?.trim() || undefined,
      taskId: c.req.header('x-engram-task-id')?.trim() || undefined,
      namespace: allowPerRequest ? c.req.header('x-engram-namespace')?.trim() || undefined : undefined,
    };
    if (headerHints.namespace && !validateNamespace(headerHints.namespace)) {
      return c.json({ error: 'Invalid namespace format' }, 400);
    }

    if (PUBLIC_PATHS.has(c.req.path) || !resolver.isAuthRequired) {
      c.set('authVerified', false);
      c.set('caller', routes.restrictCaller(resolver.anonymousCaller(headerHints)));
      return next();
    }

    const header = c.req.header('authorization') ?? '';
    if (!header.startsWith('Bearer ')) {
      const limited = await rateLimitResponse(c);
      if (limited) return limited;
      metrics.authFailures.inc({ reason: 'missing' });
      log.warn('auth_missing', { path: c.req.path });
      const origin = (opts.publicUrl ?? env['ENGRAM_PUBLIC_URL'] ?? new URL(c.req.url).origin).replace(/\/+$/, '');
      c.header('WWW-Authenticate', `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`);
      return c.json({ error: 'Missing Authorization header' }, 401);
    }

    const token = header.slice(7).trim();
    const caller = resolver.resolveBearer(token, headerHints);
    if (!caller) {
      const limited = await rateLimitResponse(c);
      if (limited) return limited;
      metrics.authFailures.inc({ reason: 'invalid' });
      log.warn('auth_invalid', { path: c.req.path });
      return c.json({ error: 'Invalid token' }, 403);
    }

    c.set('authVerified', true);
    c.set('caller', routes.restrictCaller(caller));
    return next();
  });

  // Rate limiting (per token fingerprint or remote address)
  if (limiter) {
    app.use('*', async (c, next) => {
      if (c.req.path === '/api/health' || c.req.path === '/api/metrics' || c.req.path.startsWith('/.well-known/')) {
        return next();
      }

      const limited = await rateLimitResponse(c);
      if (limited) return limited;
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
    // Take the router's registered template, never a fragment of the request URL.
    const matched = routePath(c, -1);
    const path = matched && !matched.includes('*')
      ? matched
      : reqPath.startsWith('/api/') ? '/api/:unmatched' : '/:unmatched';
    const labels = { method: METRIC_METHODS.has(method) ? method : 'OTHER', path, status: String(status) };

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
  const MAX_MCP_BYTES = envInt('ENGRAM_MCP_MAX_BYTES', 2 * 1024 * 1024, env);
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
    const caller = c.get('caller');
    if (resolver.isAuthRequired && !caller.readScopes.includes('*')) {
      return c.json({ error: 'SCOPE_DENIED', message: 'Metrics require wildcard read scope' }, 403);
    }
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

  registerReads(app, routes);
  registerWrites(app, routes);
  registerTransfer(app, routes);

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
    if (err instanceof IdempotencyConflictError || err instanceof VersionConflictError) {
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
