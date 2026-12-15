/**
 * Minimal OAuth 2.1 server for Remote MCP custom connectors
 * (OpenAI Dots, Claude Duet, Manus 2.0; plan §4.1, Phase 2 + v2.0.1 hardening).
 *
 * Implements:
 *   - GET  /.well-known/oauth-protected-resource  (RFC 9728)
 *   - GET  /.well-known/oauth-authorization-server (RFC 8414)
 *   - GET  /authorize  &  POST /authorize          (PKCE S256, Fail-Closed on public URL without approvalSecret)
 *   - POST /token                                  (authorization_code + rotating refresh_token + client_credentials)
 *   - POST /register                               (RFC 7591, opt-in, strict redirect_uri scheme validation & client cap)
 *
 * Access & rotating refresh tokens are persisted as SHA-256 digests in SQLite
 * (`oauth_tokens`, migration 015) whenever `db` is supplied so server restarts
 * never disconnect cloud MCP connectors.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { CallerContext } from '../policy/index.js';
import type { DbAdapter } from '../db/driver.js';
import { OAuthTokenStore, type ConsumeRefreshResult, type StoredOAuthToken } from '../db/oauth-tokens.js';
import { log } from '../logger.js';
import {
  sha256Digest,
  timingSafeDigestEqual,
  type OAuthClientConfig,
} from './tokens.js';

interface AuthCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  caller: CallerContext;
  expiresAt: number;
}

interface PendingConsent {
  nonce: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  expiresAt: number;
}

export interface OAuthServerOptions {
  defaultNamespace: string;
  clients: ReadonlyArray<OAuthClientConfig>;
  /** SQLite adapter for persistent `oauth_tokens` storage across restarts (falls back to memory if omitted). */
  db?: DbAdapter;
  /** Public base URL (e.g. "https://engram.example.com"). Falls back to request origin. */
  publicUrl?: string;
  /** Access token lifetime in seconds (default 86400 = 24h). */
  tokenTtlSeconds?: number;
  /** Rotating refresh token lifetime in seconds (default 2592000 = 30d). */
  refreshTokenTtlSeconds?: number;
  /** Maximum absolute session lifetime across refresh rotations in seconds (default 7776000 = 90d). */
  absoluteSessionTtlSeconds?: number;
  /** Unapproved dynamic client registration TTL in seconds (default 3600 = 1h). */
  dynamicClientTtlSeconds?: number;
  /** Auth code lifetime in seconds (default 300 = 5m). */
  codeTtlSeconds?: number;
  /** Auto-approve pre-registered clients on GET /authorize (useful for tests/private tunnels). */
  autoApprove?: boolean;
  /** Operator approval secret required on interactive POST /authorize (mandatory on public URLs unless autoApprove=true). */
  approvalSecret?: string;
  /** Enable RFC 7591 dynamic client registration (`POST /register`). Default false. */
  dynamicRegistration?: boolean;
  /** Maximum dynamically registered clients allowed via `POST /register`. Default 50. */
  maxDynamicClients?: number;
  /** Maximum pending consent forms / auth codes held in memory at once. Default 500. */
  maxPendingAuth?: number;
  /** Maximum pending consents / auth codes per single client_id (prevents DoS of global pool). Default 20. */
  maxPendingAuthPerClient?: number;
  /** Host address the HTTP server is bound to (e.g. "127.0.0.1" vs "0.0.0.0"). */
  bindHost?: string;
  /** Whether reverse-proxy headers (X-Forwarded-Host) are trusted. */
  trustProxy?: boolean;
}

const MAX_REDIRECT_URIS_PER_CLIENT = 10;
const MAX_OAUTH_BODY_BYTES = 64 * 1024;

function base64UrlSha256(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

function generateToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * True ONLY for genuine loopback addresses.
 * Wildcard bind addresses (`0.0.0.0`, `::`) are NOT loopback.
 */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost'
    || h === '127.0.0.1'
    || h === '::1'
    || h.endsWith('.localhost');
}

/** Extract hostname (without port) from a Host / X-Forwarded-Host header value. */
export function extractHostnameFromHostHeader(hostHeader?: string | null): string | null {
  if (!hostHeader) return null;
  const first = hostHeader.split(',')[0]?.trim();
  if (!first) return null;
  // Bracketed IPv6 e.g. [::1]:3333
  if (first.startsWith('[')) {
    const close = first.indexOf(']');
    return close > 1 ? first.slice(1, close).toLowerCase() : null;
  }
  const colon = first.indexOf(':');
  const host = colon >= 0 ? first.slice(0, colon) : first;
  return host ? host.toLowerCase() : null;
}

/** True when a configured URL points to a non-loopback public host. */
export function isPublicNonLoopbackUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return !isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * RFC 7591 / OAuth 2.1 strict redirect URI validation:
 * allows ONLY `https://` (non-empty host) or loopback `http://127.0.0.1|localhost|[::1]`.
 * Rejects fragments (`#`), embedded credentials, and dangerous schemes (`javascript:`, `data:`, etc.).
 */
export function isAllowedRedirectUri(raw: string): boolean {
  if (!raw || raw.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.hash !== '') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (!parsed.hostname) return false;

  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol === 'http:') {
    const h = parsed.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  }
  return false;
}

export class OAuth2Server {
  private readonly clients = new Map<string, OAuthClientConfig>();
  private readonly dynamicClientIds = new Set<string>();
  private readonly dynamicClientExpiry = new Map<string, number>();
  private readonly authorizedDynamicClientIds = new Set<string>();
  private readonly authCodes = new Map<string, AuthCodeRecord>();
  private readonly pendingConsents = new Map<string, PendingConsent>();
  // In-memory fallback stores used only when `opts.db` is omitted
  private readonly memAccessTokens = new Map<string, StoredOAuthToken>();
  private readonly memRefreshTokens = new Map<string, StoredOAuthToken>();
  private readonly tokenStore: OAuthTokenStore | null;

  private readonly tokenTtlMs: number;
  private readonly refreshTokenTtlMs: number;
  private readonly absoluteSessionTtlMs: number;
  private readonly dynamicClientTtlMs: number;
  private readonly codeTtlMs: number;
  private readonly defaultNamespace: string;
  private readonly publicUrl?: string;
  private readonly autoApprove: boolean;
  private readonly approvalSecret?: string;
  private readonly dynamicRegistration: boolean;
  private readonly maxDynamicClients: number;
  private readonly maxPendingAuth: number;
  private readonly maxPendingAuthPerClient: number;
  private readonly trustProxy: boolean;
  readonly isAuthorizeFailClosed: boolean;

  constructor(opts: OAuthServerOptions) {
    this.defaultNamespace = opts.defaultNamespace;
    this.publicUrl = opts.publicUrl?.replace(/\/+$/, '');
    this.tokenTtlMs = (opts.tokenTtlSeconds ?? 86_400) * 1000;
    this.refreshTokenTtlMs = (opts.refreshTokenTtlSeconds ?? 30 * 86_400) * 1000;
    this.absoluteSessionTtlMs = (opts.absoluteSessionTtlSeconds ?? 90 * 86_400) * 1000;
    // Unapproved registrations are short-lived so an anonymous caller cannot
    // occupy the entire registration pool for months.
    this.dynamicClientTtlMs = (opts.dynamicClientTtlSeconds ?? 3_600) * 1000;
    this.codeTtlMs = (opts.codeTtlSeconds ?? 300) * 1000;
    this.autoApprove = opts.autoApprove ?? (process.env['ENGRAM_OAUTH_AUTO_APPROVE'] === '1');
    this.approvalSecret = opts.approvalSecret ?? process.env['ENGRAM_OAUTH_APPROVAL_SECRET'];
    this.dynamicRegistration = opts.dynamicRegistration
      ?? (process.env['ENGRAM_OAUTH_DYNAMIC_REGISTRATION'] === '1');
    if (this.dynamicRegistration && this.autoApprove) {
      throw new Error(
        'OAuth dynamic registration cannot be combined with automatic approval. ' +
        'Configure ENGRAM_OAUTH_APPROVAL_SECRET or disable one of these options.'
      );
    }
    this.maxDynamicClients = opts.maxDynamicClients ?? 50;
    this.maxPendingAuth = opts.maxPendingAuth ?? 500;
    this.maxPendingAuthPerClient = opts.maxPendingAuthPerClient ?? 20;
    this.trustProxy = Boolean(opts.trustProxy);
    this.tokenStore = opts.db ? new OAuthTokenStore(opts.db) : null;

    // Reload persisted dynamic clients first (authz-07: survive server restarts),
    // then overlay static config clients so static tokens.yaml always takes precedence.
    if (this.tokenStore && this.dynamicRegistration) {
      this.tokenStore.pruneExpiredDynamicClients();
      for (const dynClient of this.tokenStore.listDynamicClients()) {
        this.clients.set(dynClient.client_id, dynClient);
        this.dynamicClientIds.add(dynClient.client_id);
      }
    }
    for (const client of opts.clients) {
      this.clients.set(client.client_id, client);
      this.dynamicClientIds.delete(client.client_id);
    }

    // Fail-closed guard: require ENGRAM_OAUTH_APPROVAL_SECRET for interactive /authorize
    // whenever the server is exposed on a public URL, bound to a non-loopback interface,
    // or allows RFC 7591 dynamic client registration (otherwise any caller reaching the
    // port can self-register and click Approve to mint access + refresh tokens).
    const isPublic = isPublicNonLoopbackUrl(this.publicUrl);
    const isNonLoopbackBind = Boolean(opts.bindHost && !isLoopbackHost(opts.bindHost));
    this.isAuthorizeFailClosed = !this.approvalSecret && !this.autoApprove
      && (isPublic || isNonLoopbackBind || this.dynamicRegistration);
    if (this.isAuthorizeFailClosed) {
      log.warn('oauth_authorize_fail_closed', {
        publicUrl: this.publicUrl,
        bindHost: opts.bindHost,
        dynamicRegistration: this.dynamicRegistration,
        hint: 'Set ENGRAM_OAUTH_APPROVAL_SECRET to enable interactive /authorize.',
      });
    } else if ((isPublic || isNonLoopbackBind) && this.autoApprove) {
      log.warn('oauth_auto_approve_on_public_url', {
        publicUrl: this.publicUrl,
        bindHost: opts.bindHost,
        hint: 'ENGRAM_OAUTH_AUTO_APPROVE=1 is active on a non-loopback endpoint — ensure network-level access control.',
      });
    }
  }

  get isDynamicRegistrationEnabled(): boolean {
    return this.dynamicRegistration;
  }

  private isRequestAuthorizeBlocked(c: { req: { url: string; header: (name: string) => string | undefined } }): boolean {
    if (this.isAuthorizeFailClosed) return true;
    if (this.approvalSecret || this.autoApprove) return false;
    // Even if publicUrl/bindHost were omitted, fail closed whenever the actual request
    // arrived via a non-loopback Host or forwarded host (e.g. reverse proxy / tunnel).
    const reqHostname = (() => {
      try { return new URL(c.req.url).hostname; } catch { return ''; }
    })();
    const hostHeader = extractHostnameFromHostHeader(c.req.header('host'));
    const fwdHost = this.trustProxy
      ? extractHostnameFromHostHeader(c.req.header('x-forwarded-host'))
      : null;

    if (fwdHost && !isLoopbackHost(fwdHost)) return true;
    if (hostHeader && !isLoopbackHost(hostHeader)) return true;
    if (reqHostname && !isLoopbackHost(reqHostname)) return true;
    return false;
  }

  private getClient(clientId: string): OAuthClientConfig | null {
    const cached = this.clients.get(clientId);
    if (cached) return cached;
    if (this.tokenStore && this.dynamicRegistration) {
      const persisted = this.tokenStore.getDynamicClient(clientId);
      if (persisted) {
        this.clients.set(clientId, persisted);
        this.dynamicClientIds.add(clientId);
        return persisted;
      }
    }
    return null;
  }

  /**
   * Resolve a Bearer access token minted by `/token` into its LIVE `CallerContext`.
   * Re-derives scopes from the active client config (authz-06) so deleting or
   * narrowing a client in `tokens.yaml` takes effect immediately.
   */
  resolveAccessToken(token: string): CallerContext | null {
    const digest = sha256Digest(token);
    const key = digest.toString('hex');

    let record: StoredOAuthToken | null = null;
    if (this.tokenStore) {
      record = this.tokenStore.get(key, 'access');
    } else {
      const mem = this.memAccessTokens.get(key);
      if (mem) {
        if (mem.expiresAt <= Date.now()) {
          this.memAccessTokens.delete(key);
        } else {
          record = mem;
        }
      }
    }
    if (!record) return null;
    if (!timingSafeDigestEqual(Buffer.from(record.tokenDigestHex, 'hex'), digest)) return null;

    // Live client check: if a static client was removed from tokens.yaml (or a
    // dynamic client expired), reject immediately and never honor stale scopes.
    const liveClient = this.getClient(record.clientId);
    if (!liveClient) return null;
    return this.callerForClient(liveClient);
  }

  private saveToken(record: StoredOAuthToken): void {
    if (this.tokenStore) {
      this.tokenStore.save(record);
      return;
    }
    if (record.kind === 'access') {
      this.memAccessTokens.set(record.tokenDigestHex, record);
    } else {
      this.memRefreshTokens.set(record.tokenDigestHex, record);
    }
  }

  private revokeFamilyInMemory(familyId: string | null | undefined, clientId: string): void {
    for (const map of [this.memAccessTokens, this.memRefreshTokens]) {
      for (const [k, v] of map) {
        if ((familyId && v.familyId === familyId) || (!familyId && v.clientId === clientId)) {
          map.delete(k);
        }
      }
    }
  }

  private consumeRefreshToken(token: string): ConsumeRefreshResult {
    const digest = sha256Digest(token);
    const key = digest.toString('hex');

    if (this.tokenStore) {
      return this.tokenStore.consumeRefresh(key);
    }

    const record = this.memRefreshTokens.get(key);
    if (!record) return { status: 'invalid' };
    if (!timingSafeDigestEqual(Buffer.from(record.tokenDigestHex, 'hex'), digest)) {
      return { status: 'invalid' };
    }
    if (record.consumedAt != null) {
      this.revokeFamilyInMemory(record.familyId, record.clientId);
      return { status: 'reused', familyId: record.familyId ?? null, clientId: record.clientId };
    }
    const now = Date.now();
    if (record.expiresAt <= now || (record.absoluteExpiresAt != null && record.absoluteExpiresAt <= now)) {
      this.memRefreshTokens.delete(key);
      return { status: 'expired' };
    }
    this.memRefreshTokens.set(key, { ...record, consumedAt: now });
    return { status: 'ok', token: record };
  }

  /** Revoke a single token (and its entire family if it is a refresh token). */
  revokeToken(token: string): boolean {
    const digestHex = sha256Digest(token).toString('hex');
    if (this.tokenStore) {
      const existing = this.tokenStore.getAny(digestHex);
      if (!existing) return false;
      if (existing.kind === 'refresh' && existing.familyId) {
        this.tokenStore.revokeFamily(existing.familyId);
      } else {
        this.tokenStore.revoke(digestHex);
      }
      return true;
    }
    const acc = this.memAccessTokens.get(digestHex);
    if (acc) {
      this.memAccessTokens.delete(digestHex);
      return true;
    }
    const ref = this.memRefreshTokens.get(digestHex);
    if (ref) {
      if (ref.familyId) this.revokeFamilyInMemory(ref.familyId, ref.clientId);
      else this.memRefreshTokens.delete(digestHex);
      return true;
    }
    return false;
  }

  private callerForClient(client: OAuthClientConfig): CallerContext {
    return {
      agentId: client.agent_id,
      role: client.role,
      defaultNamespace: client.default_namespace ?? this.defaultNamespace,
      readScopes: client.read_scopes,
      writeScopes: client.write_scopes,
    };
  }

  private verifyClientSecret(client: OAuthClientConfig, providedSecret?: string): boolean {
    if (!client.client_secret && !client.client_secret_sha256) return true;
    if (!providedSecret) return false;
    const expected = client.client_secret_sha256
      ? Buffer.from(client.client_secret_sha256, 'hex')
      : sha256Digest(client.client_secret!);
    return timingSafeDigestEqual(expected, sha256Digest(providedSecret));
  }

  private issueTokenResponse(
    client: OAuthClientConfig,
    opts: {
      includeRefresh: boolean;
      familyId?: string | null;
      absoluteExpiresAt?: number | null;
    },
  ): {
    access_token: string;
    token_type: 'Bearer';
    expires_in: number;
    scope: string;
    refresh_token?: string;
  } {
    this.sweepExpired();
    const now = Date.now();
    // Always derive caller from current live client config (authz-06)
    const caller = this.callerForClient(client);
    const familyId = opts.familyId ?? generateToken('fam');
    const absoluteExpiresAt = opts.absoluteExpiresAt ?? (now + this.absoluteSessionTtlMs);

    // Once an operator authorizes a dynamic client, keep its registration for
    // the same absolute lifetime as the token family. Unapproved registrations
    // retain the short TTL assigned by /register.
    if (this.dynamicClientIds.has(client.client_id)) {
      if (this.tokenStore) this.tokenStore.saveDynamicClient(client, absoluteExpiresAt);
      else {
        this.dynamicClientExpiry.set(client.client_id, absoluteExpiresAt);
        this.authorizedDynamicClientIds.add(client.client_id);
      }
    }

    const accessExpiresAt = Math.min(now + this.tokenTtlMs, absoluteExpiresAt);
    const accessToken = generateToken('eng_oa');
    const accessDigestHex = sha256Digest(accessToken).toString('hex');
    this.saveToken({
      tokenDigestHex: accessDigestHex,
      kind: 'access',
      clientId: client.client_id,
      caller,
      expiresAt: accessExpiresAt,
      familyId,
      absoluteExpiresAt,
    });

    let refreshToken: string | undefined;
    if (opts.includeRefresh && absoluteExpiresAt > now) {
      refreshToken = generateToken('eng_or');
      const refreshDigestHex = sha256Digest(refreshToken).toString('hex');
      const refreshExpiresAt = Math.min(now + this.refreshTokenTtlMs, absoluteExpiresAt);
      this.saveToken({
        tokenDigestHex: refreshDigestHex,
        kind: 'refresh',
        clientId: client.client_id,
        caller,
        expiresAt: refreshExpiresAt,
        familyId,
        absoluteExpiresAt,
      });
    }

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.max(1, Math.floor((accessExpiresAt - now) / 1000)),
      scope: [...new Set([...caller.readScopes, ...caller.writeScopes])].join(' '),
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
    };
  }

  private countPendingForClient(clientId: string): { consents: number; codes: number } {
    let consents = 0;
    for (const v of this.pendingConsents.values()) {
      if (v.clientId === clientId) consents++;
    }
    let codes = 0;
    for (const v of this.authCodes.values()) {
      if (v.clientId === clientId) codes++;
    }
    return { consents, codes };
  }

  private evictOldestPendingConsent(clientId?: string): boolean {
    for (const [nonce, consent] of this.pendingConsents) {
      if (!clientId || consent.clientId === clientId) {
        this.pendingConsents.delete(nonce);
        return true;
      }
    }
    return false;
  }

  private makeRoomForDynamicClient(): boolean {
    if (this.dynamicClientIds.size < this.maxDynamicClients) return true;
    if (this.tokenStore) {
      const evicted = this.tokenStore.deleteOldestUnapprovedDynamicClient();
      if (!evicted) return false;
      this.dynamicClientIds.delete(evicted);
      this.clients.delete(evicted);
      return true;
    }
    for (const clientId of this.dynamicClientIds) {
      if (this.authorizedDynamicClientIds.has(clientId)) continue;
      this.dynamicClientIds.delete(clientId);
      this.dynamicClientExpiry.delete(clientId);
      this.clients.delete(clientId);
      return true;
    }
    return false;
  }

  private issueAuthCode(client: OAuthClientConfig, redirectUri: string, codeChallenge: string): string | null {
    this.sweepExpired();
    if (
      this.authCodes.size >= this.maxPendingAuth
      || this.countPendingForClient(client.client_id).codes >= this.maxPendingAuthPerClient
    ) {
      return null;
    }
    const code = generateToken('eng_code');
    this.authCodes.set(code, {
      code,
      clientId: client.client_id,
      redirectUri,
      codeChallenge,
      caller: this.callerForClient(client),
      expiresAt: Date.now() + this.codeTtlMs,
    });
    return code;
  }

  private sweepExpired(): void {
    const now = Date.now();
    for (const [k, v] of this.authCodes) if (v.expiresAt <= now) this.authCodes.delete(k);
    for (const [k, v] of this.pendingConsents) if (v.expiresAt <= now) this.pendingConsents.delete(k);
    if (this.tokenStore) {
      this.tokenStore.pruneExpired(now);
      const prunedClients = this.tokenStore.pruneExpiredDynamicClients(now);
      if (prunedClients > 0) {
        const live = new Set(this.tokenStore.listDynamicClients(now).map(c => c.client_id));
        for (const id of [...this.dynamicClientIds]) {
          if (!live.has(id)) {
            this.dynamicClientIds.delete(id);
            this.authorizedDynamicClientIds.delete(id);
            this.clients.delete(id);
          }
        }
      }
    } else {
      for (const [k, v] of this.memAccessTokens) if (v.expiresAt <= now) this.memAccessTokens.delete(k);
      for (const [k, v] of this.memRefreshTokens) if (v.expiresAt <= now) this.memRefreshTokens.delete(k);
      for (const [id, exp] of this.dynamicClientExpiry) {
        if (exp <= now) {
          this.dynamicClientExpiry.delete(id);
          this.dynamicClientIds.delete(id);
          this.authorizedDynamicClientIds.delete(id);
          this.clients.delete(id);
        }
      }
    }
  }

  private issuerFor(reqUrl: string): string {
    if (this.publicUrl) return this.publicUrl;
    const parsed = new URL(reqUrl);
    return parsed.origin;
  }

  /** Mount OAuth 2.1 discovery, authorization, token, and optional registration routes on Hono. */
  mount(app: Hono): void {
    // RFC 9728: Protected Resource Metadata (MCP OAuth discovery entrypoint)
    app.get('/.well-known/oauth-protected-resource', (c) => {
      const issuer = this.issuerFor(c.req.url);
      return c.json({
        resource: `${issuer}/mcp`,
        authorization_servers: [issuer],
        bearer_methods_supported: ['header'],
        scopes_supported: ['engram:read', 'engram:write'],
      });
    });

    // RFC 8414: Authorization Server Metadata
    app.get('/.well-known/oauth-authorization-server', (c) => {
      const issuer = this.issuerFor(c.req.url);
      return c.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        revocation_endpoint: `${issuer}/revoke`,
        ...(this.dynamicRegistration ? { registration_endpoint: `${issuer}/register` } : {}),
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      });
    });

    const oauthBodyLimit = bodyLimit({
      maxSize: MAX_OAUTH_BODY_BYTES,
      onError: (c) => c.json({ error: 'invalid_request', error_description: 'Payload too large' }, 413),
    });

    // Optional RFC 7591 Dynamic Client Registration (explicit opt-in + strict validation + cap + TTL)
    app.post('/register', oauthBodyLimit, async (c) => {
      if (!this.dynamicRegistration) {
        return c.json({ error: 'registration_disabled', error_description: 'Dynamic client registration is disabled' }, 403);
      }
      this.sweepExpired();
      if (!this.makeRoomForDynamicClient()) {
        return c.json({
          error: 'too_many_clients',
          error_description: `Dynamic client limit (${this.maxDynamicClients}) reached`,
        }, 429);
      }

      let body: Record<string, unknown>;
      try {
        body = await c.req.json();
      } catch (err) {
        if (err instanceof Error && err.name === 'BodyLimitError') throw err;
        return c.json({ error: 'invalid_client_metadata' }, 400);
      }

      const rawUris = body['redirect_uris'];
      if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > MAX_REDIRECT_URIS_PER_CLIENT) {
        return c.json({
          error: 'invalid_redirect_uri',
          error_description: `redirect_uris must be an array of 1..${MAX_REDIRECT_URIS_PER_CLIENT} URIs`,
        }, 400);
      }

      const redirectUris: string[] = [];
      for (const item of rawUris) {
        if (typeof item !== 'string' || !isAllowedRedirectUri(item)) {
          return c.json({
            error: 'invalid_redirect_uri',
            error_description: 'redirect_uris must use https:// or loopback http://127.0.0.1|localhost without fragments',
          }, 400);
        }
        redirectUris.push(item);
      }

      const clientId = generateToken('eng_cli');
      const clientName = typeof body['client_name'] === 'string'
        ? body['client_name'].replace(/[^a-zA-Z0-9_\-.]/g, '-').slice(0, 48)
        : clientId;
      const newClient: OAuthClientConfig = {
        client_id: clientId,
        redirect_uris: redirectUris,
        agent_id: `oauth:${clientName}`,
        default_namespace: this.defaultNamespace,
        read_scopes: ['global', this.defaultNamespace],
        write_scopes: [this.defaultNamespace],
      };
      this.clients.set(clientId, newClient);
      this.dynamicClientIds.add(clientId);
      const clientExp = Date.now() + this.dynamicClientTtlMs;
      if (this.tokenStore) {
        this.tokenStore.saveDynamicClient(newClient, clientExp);
      } else {
        this.dynamicClientExpiry.set(clientId, clientExp);
      }
      return c.json({
        client_id: clientId,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }, 201);
    });

    // OAuth 2.1 Authorization Endpoint (PKCE S256 mandatory + public/DCR fail-closed)
    app.get('/authorize', (c) => {
      if (this.isRequestAuthorizeBlocked(c)) {
        return c.json({
          error: 'server_configuration_error',
          error_description: 'Interactive /authorize requires ENGRAM_OAUTH_APPROVAL_SECRET on public, non-loopback, or dynamic-registration servers',
        }, 503);
      }

      const responseType = c.req.query('response_type');
      const clientId = c.req.query('client_id') ?? '';
      const redirectUri = c.req.query('redirect_uri') ?? '';
      const codeChallenge = c.req.query('code_challenge') ?? '';
      const codeChallengeMethod = c.req.query('code_challenge_method') ?? '';
      const state = c.req.query('state');

      const client = this.getClient(clientId);
      if (!client) {
        return c.json({ error: 'unauthorized_client', error_description: 'Unknown client_id' }, 400);
      }
      if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
        return c.json({ error: 'invalid_request', error_description: 'redirect_uri not registered for client' }, 400);
      }
      if (responseType !== 'code') {
        return c.json({ error: 'unsupported_response_type' }, 400);
      }
      if (!codeChallenge || codeChallengeMethod !== 'S256') {
        return c.json({ error: 'invalid_request', error_description: 'OAuth 2.1 requires PKCE S256 code_challenge' }, 400);
      }

      if (this.autoApprove) {
        const code = this.issueAuthCode(client, redirectUri, codeChallenge);
        if (!code) {
          return c.json({ error: 'temporarily_unavailable', error_description: 'Too many pending authorization requests' }, 429);
        }
        const target = new URL(redirectUri);
        target.searchParams.set('code', code);
        if (state) target.searchParams.set('state', state);
        return c.redirect(target.toString(), 302);
      }

      this.sweepExpired();
      if (this.pendingConsents.size >= this.maxPendingAuth) {
        this.evictOldestPendingConsent();
      }
      if (this.countPendingForClient(client.client_id).consents >= this.maxPendingAuthPerClient) {
        this.evictOldestPendingConsent(client.client_id);
      }
      if (
        this.pendingConsents.size >= this.maxPendingAuth
        || this.countPendingForClient(client.client_id).consents >= this.maxPendingAuthPerClient
      ) {
        return c.json({ error: 'temporarily_unavailable', error_description: 'Too many pending authorization requests' }, 429);
      }

      // Interactive operator consent form
      const nonce = generateToken('consent');
      this.pendingConsents.set(nonce, {
        nonce,
        clientId,
        redirectUri,
        codeChallenge,
        state,
        expiresAt: Date.now() + this.codeTtlMs,
      });

      const secretField = this.approvalSecret
        ? `<label>Operator Secret: <input type="password" name="approval_secret" required /></label><br/>`
        : '';
      return c.html(`<!doctype html>
<html><head><title>Authorize Engram MCP</title></head>
<body style="font-family:system-ui;max-width:480px;margin:3rem auto;padding:1rem">
  <h2>Authorize Engram Access</h2>
  <p>Client <strong>${escapeHtml(client.client_id)}</strong> (agent: <code>${escapeHtml(client.agent_id)}</code>) requests access:</p>
  <ul>
    <li>Read scopes: <code>${escapeHtml(client.read_scopes.join(', '))}</code></li>
    <li>Write scopes: <code>${escapeHtml(client.write_scopes.join(', ') || '(read-only)')}</code></li>
  </ul>
  <form method="POST" action="/authorize">
    <input type="hidden" name="nonce" value="${escapeHtml(nonce)}" />
    ${secretField}
    <button type="submit" name="decision" value="approve">Approve</button>
    <button type="submit" name="decision" value="deny">Deny</button>
  </form>
</body></html>`);
    });

    app.post('/authorize', oauthBodyLimit, async (c) => {
      if (this.isRequestAuthorizeBlocked(c)) {
        return c.json({
          error: 'server_configuration_error',
          error_description: 'Interactive /authorize requires ENGRAM_OAUTH_APPROVAL_SECRET on public, non-loopback, or dynamic-registration servers',
        }, 503);
      }

      const form = await c.req.parseBody();
      const nonce = String(form['nonce'] ?? '');
      const decision = String(form['decision'] ?? '');
      const consent = this.pendingConsents.get(nonce);
      this.pendingConsents.delete(nonce);

      if (!consent || consent.expiresAt <= Date.now()) {
        return c.json({ error: 'invalid_request', error_description: 'Expired or invalid authorization request' }, 400);
      }
      const client = this.getClient(consent.clientId);
      if (!client) return c.json({ error: 'unauthorized_client' }, 400);

      const target = new URL(consent.redirectUri);
      if (consent.state) target.searchParams.set('state', consent.state);

      if (decision !== 'approve') {
        target.searchParams.set('error', 'access_denied');
        return c.redirect(target.toString(), 302);
      }
      if (this.approvalSecret) {
        const provided = String(form['approval_secret'] ?? '');
        if (!timingSafeDigestEqual(sha256Digest(this.approvalSecret), sha256Digest(provided))) {
          return c.json({ error: 'access_denied', error_description: 'Invalid operator approval secret' }, 403);
        }
      }

      const code = this.issueAuthCode(client, consent.redirectUri, consent.codeChallenge);
      if (!code) {
        return c.json({ error: 'temporarily_unavailable', error_description: 'Too many pending authorization requests' }, 429);
      }
      target.searchParams.set('code', code);
      return c.redirect(target.toString(), 302);
    });

    // OAuth 2.1 Token Endpoint
    app.post('/token', oauthBodyLimit, async (c) => {
      let params: Record<string, string> = {};
      const ct = c.req.header('content-type') ?? '';
      try {
        if (ct.includes('application/json')) {
          const json = await c.req.json() as Record<string, unknown>;
          for (const [k, v] of Object.entries(json)) {
            if (typeof v === 'string') params[k] = v;
          }
        } else {
          const body = await c.req.parseBody();
          for (const [k, v] of Object.entries(body)) {
            if (typeof v === 'string') params[k] = v;
          }
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'BodyLimitError') throw err;
        return c.json({ error: 'invalid_request' }, 400);
      }

      // Support HTTP Basic client auth in addition to body params
      const authHeader = c.req.header('authorization') ?? '';
      if (authHeader.startsWith('Basic ')) {
        const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
        const sep = decoded.indexOf(':');
        if (sep > 0) {
          params['client_id'] = params['client_id'] ?? decoded.slice(0, sep);
          params['client_secret'] = params['client_secret'] ?? decoded.slice(sep + 1);
        }
      }

      const grantType = params['grant_type'];
      const clientId = params['client_id'] ?? '';
      const client = this.getClient(clientId);
      if (!client) {
        return c.json({ error: 'invalid_client' }, 401);
      }

      if (grantType === 'authorization_code') {
        const code = params['code'] ?? '';
        const redirectUri = params['redirect_uri'] ?? '';
        const codeVerifier = params['code_verifier'] ?? '';

        const record = this.authCodes.get(code);
        // Single-use code: delete immediately regardless of outcome
        this.authCodes.delete(code);

        if (!record || record.expiresAt <= Date.now()) {
          return c.json({ error: 'invalid_grant', error_description: 'Invalid or expired authorization code' }, 400);
        }
        if (record.clientId !== client.client_id || record.redirectUri !== redirectUri) {
          return c.json({ error: 'invalid_grant', error_description: 'Client or redirect_uri mismatch' }, 400);
        }
        if (!this.verifyClientSecret(client, params['client_secret'])) {
          return c.json({ error: 'invalid_client' }, 401);
        }
        if (!codeVerifier) {
          return c.json({ error: 'invalid_grant', error_description: 'PKCE code_verifier required' }, 400);
        }
        const computed = base64UrlSha256(codeVerifier);
        if (!timingSafeDigestEqual(Buffer.from(computed), Buffer.from(record.codeChallenge))) {
          return c.json({ error: 'invalid_grant', error_description: 'PKCE verification failed' }, 400);
        }

        return c.json(this.issueTokenResponse(client, { includeRefresh: true }));
      }

      if (grantType === 'refresh_token') {
        if (!this.verifyClientSecret(client, params['client_secret'])) {
          return c.json({ error: 'invalid_client' }, 401);
        }
        const refreshTok = params['refresh_token'] ?? '';
        if (!refreshTok) {
          return c.json({ error: 'invalid_request', error_description: 'refresh_token required' }, 400);
        }
        const consumed = this.consumeRefreshToken(refreshTok);
        if (consumed.status === 'reused') {
          log.warn('oauth_refresh_reuse_detected', {
            client_id: consumed.clientId,
            family_id: consumed.familyId,
          });
          return c.json({
            error: 'invalid_grant',
            error_description: 'Refresh token reuse detected — token family revoked',
          }, 400);
        }
        if (consumed.status !== 'ok' || consumed.token.clientId !== client.client_id) {
          return c.json({ error: 'invalid_grant', error_description: 'Invalid, expired, or already used refresh_token' }, 400);
        }
        // Issue a fresh access token AND rotate the refresh token, preserving the family & absolute expiry
        // while re-deriving caller scopes from the current live client config.
        return c.json(this.issueTokenResponse(client, {
          includeRefresh: true,
          familyId: consumed.token.familyId,
          absoluteExpiresAt: consumed.token.absoluteExpiresAt,
        }));
      }

      if (grantType === 'client_credentials') {
        if (!client.client_secret && !client.client_secret_sha256) {
          return c.json({ error: 'unauthorized_client', error_description: 'client_credentials requires a confidential client' }, 401);
        }
        if (!this.verifyClientSecret(client, params['client_secret'])) {
          return c.json({ error: 'invalid_client' }, 401);
        }
        return c.json(this.issueTokenResponse(client, { includeRefresh: false }));
      }

      return c.json({ error: 'unsupported_grant_type' }, 400);
    });

    // RFC 7009: OAuth 2.0 Token Revocation Endpoint (authz-06)
    app.post('/revoke', oauthBodyLimit, async (c) => {
      let params: Record<string, string> = {};
      const ct = c.req.header('content-type') ?? '';
      try {
        if (ct.includes('application/json')) {
          const json = await c.req.json() as Record<string, unknown>;
          for (const [k, v] of Object.entries(json)) {
            if (typeof v === 'string') params[k] = v;
          }
        } else {
          const body = await c.req.parseBody();
          for (const [k, v] of Object.entries(body)) {
            if (typeof v === 'string') params[k] = v;
          }
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'BodyLimitError') throw err;
        return c.json({ error: 'invalid_request' }, 400);
      }

      const authHeader = c.req.header('authorization') ?? '';
      if (authHeader.startsWith('Basic ')) {
        const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
        const sep = decoded.indexOf(':');
        if (sep > 0) {
          params['client_id'] = params['client_id'] ?? decoded.slice(0, sep);
          params['client_secret'] = params['client_secret'] ?? decoded.slice(sep + 1);
        }
      }

      const token = params['token'] ?? '';
      if (!token) {
        return c.json({ error: 'invalid_request', error_description: 'token parameter required' }, 400);
      }

      const digestHex = sha256Digest(token).toString('hex');
      const existing = this.tokenStore
        ? this.tokenStore.getAny(digestHex)
        : (this.memAccessTokens.get(digestHex) ?? this.memRefreshTokens.get(digestHex) ?? null);

      if (existing) {
        const ownerClient = this.getClient(existing.clientId);
        // If a client_id was supplied, it must match the token owner
        if (params['client_id'] && params['client_id'] !== existing.clientId) {
          return c.json({ error: 'invalid_client' }, 401);
        }
        // If the owning client is confidential, require its client_secret
        if (ownerClient && (ownerClient.client_secret || ownerClient.client_secret_sha256)) {
          if (!this.verifyClientSecret(ownerClient, params['client_secret'])) {
            return c.json({ error: 'invalid_client' }, 401);
          }
        }
        this.revokeToken(token);
      }

      // Per RFC 7009 §2.2, return 200 OK whether the token was active or already unknown
      return c.json({ revoked: true }, 200);
    });
  }
}
