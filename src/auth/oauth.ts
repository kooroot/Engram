/**
 * Minimal OAuth 2.1 server for Remote MCP custom connectors
 * (OpenAI Dots, Claude Duet, Manus 2.0; plan §4.1, Phase 2).
 *
 * Implements:
 *   - GET  /.well-known/oauth-protected-resource  (RFC 9728)
 *   - GET  /.well-known/oauth-authorization-server (RFC 8414)
 *   - GET  /authorize  &  POST /authorize          (PKCE S256)
 *   - POST /token                                  (authorization_code + client_credentials)
 *   - POST /register                               (RFC 7591, opt-in)
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import type { CallerContext } from '../policy/index.js';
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

interface AccessTokenRecord {
  tokenDigest: Buffer;
  caller: CallerContext;
  clientId: string;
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
  /** Public base URL (e.g. "https://engram.example.com"). Falls back to request origin. */
  publicUrl?: string;
  /** Access token lifetime in seconds (default 86400 = 24h). */
  tokenTtlSeconds?: number;
  /** Auth code lifetime in seconds (default 300 = 5m). */
  codeTtlSeconds?: number;
  /** Auto-approve pre-registered clients on GET /authorize (useful for tests/private tunnels). */
  autoApprove?: boolean;
  /** Optional operator approval secret required on interactive POST /authorize. */
  approvalSecret?: string;
  /** Enable RFC 7591 dynamic client registration (`POST /register`). Default false. */
  dynamicRegistration?: boolean;
}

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

export class OAuth2Server {
  private readonly clients = new Map<string, OAuthClientConfig>();
  private readonly authCodes = new Map<string, AuthCodeRecord>();
  private readonly accessTokens = new Map<string, AccessTokenRecord>();
  private readonly pendingConsents = new Map<string, PendingConsent>();
  private readonly tokenTtlMs: number;
  private readonly codeTtlMs: number;
  private readonly defaultNamespace: string;
  private readonly publicUrl?: string;
  private readonly autoApprove: boolean;
  private readonly approvalSecret?: string;
  private readonly dynamicRegistration: boolean;

  constructor(opts: OAuthServerOptions) {
    this.defaultNamespace = opts.defaultNamespace;
    this.publicUrl = opts.publicUrl?.replace(/\/+$/, '');
    this.tokenTtlMs = (opts.tokenTtlSeconds ?? 86_400) * 1000;
    this.codeTtlMs = (opts.codeTtlSeconds ?? 300) * 1000;
    this.autoApprove = opts.autoApprove ?? (process.env['ENGRAM_OAUTH_AUTO_APPROVE'] === '1');
    this.approvalSecret = opts.approvalSecret ?? process.env['ENGRAM_OAUTH_APPROVAL_SECRET'];
    this.dynamicRegistration = opts.dynamicRegistration
      ?? (process.env['ENGRAM_OAUTH_DYNAMIC_REGISTRATION'] === '1');

    for (const client of opts.clients) {
      this.clients.set(client.client_id, client);
    }
  }

  /** Resolve a Bearer access token minted by `/token` into its `CallerContext`. */
  resolveAccessToken(token: string): CallerContext | null {
    const now = Date.now();
    const digest = sha256Digest(token);
    const key = digest.toString('hex');
    const record = this.accessTokens.get(key);
    if (!record) return null;
    if (record.expiresAt <= now) {
      this.accessTokens.delete(key);
      return null;
    }
    if (!timingSafeDigestEqual(record.tokenDigest, digest)) return null;
    return record.caller;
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

  private issueAccessToken(client: OAuthClientConfig): {
    access_token: string;
    token_type: 'Bearer';
    expires_in: number;
    scope: string;
  } {
    this.sweepExpired();
    const token = generateToken('eng_oa');
    const digest = sha256Digest(token);
    const caller = this.callerForClient(client);
    this.accessTokens.set(digest.toString('hex'), {
      tokenDigest: digest,
      caller,
      clientId: client.client_id,
      expiresAt: Date.now() + this.tokenTtlMs,
    });
    return {
      access_token: token,
      token_type: 'Bearer',
      expires_in: Math.floor(this.tokenTtlMs / 1000),
      scope: [...new Set([...caller.readScopes, ...caller.writeScopes])].join(' '),
    };
  }

  private issueAuthCode(client: OAuthClientConfig, redirectUri: string, codeChallenge: string): string {
    this.sweepExpired();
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
    for (const [k, v] of this.accessTokens) if (v.expiresAt <= now) this.accessTokens.delete(k);
    for (const [k, v] of this.pendingConsents) if (v.expiresAt <= now) this.pendingConsents.delete(k);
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
        ...(this.dynamicRegistration ? { registration_endpoint: `${issuer}/register` } : {}),
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'client_credentials'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      });
    });

    // Optional RFC 7591 Dynamic Client Registration (explicit opt-in)
    app.post('/register', async (c) => {
      if (!this.dynamicRegistration) {
        return c.json({ error: 'registration_disabled', error_description: 'Dynamic client registration is disabled' }, 403);
      }
      let body: Record<string, unknown>;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'invalid_client_metadata' }, 400);
      }
      const redirectUris = Array.isArray(body['redirect_uris'])
        ? body['redirect_uris'].filter((u): u is string => typeof u === 'string')
        : [];
      if (redirectUris.length === 0) {
        return c.json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris required' }, 400);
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
      return c.json({
        client_id: clientId,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
      }, 201);
    });

    // OAuth 2.1 Authorization Endpoint (PKCE S256 mandatory)
    app.get('/authorize', (c) => {
      const responseType = c.req.query('response_type');
      const clientId = c.req.query('client_id') ?? '';
      const redirectUri = c.req.query('redirect_uri') ?? '';
      const codeChallenge = c.req.query('code_challenge') ?? '';
      const codeChallengeMethod = c.req.query('code_challenge_method') ?? '';
      const state = c.req.query('state');

      const client = this.clients.get(clientId);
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
        const target = new URL(redirectUri);
        target.searchParams.set('code', code);
        if (state) target.searchParams.set('state', state);
        return c.redirect(target.toString(), 302);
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
  <h2>Authorize Engram v2 Access</h2>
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

    app.post('/authorize', async (c) => {
      const form = await c.req.parseBody();
      const nonce = String(form['nonce'] ?? '');
      const decision = String(form['decision'] ?? '');
      const consent = this.pendingConsents.get(nonce);
      this.pendingConsents.delete(nonce);

      if (!consent || consent.expiresAt <= Date.now()) {
        return c.json({ error: 'invalid_request', error_description: 'Expired or invalid authorization request' }, 400);
      }
      const client = this.clients.get(consent.clientId);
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
      target.searchParams.set('code', code);
      return c.redirect(target.toString(), 302);
    });

    // OAuth 2.1 Token Endpoint
    app.post('/token', async (c) => {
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
      } catch {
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
      const client = this.clients.get(clientId);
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

        return c.json(this.issueAccessToken(client));
      }

      if (grantType === 'client_credentials') {
        if (!client.client_secret && !client.client_secret_sha256) {
          return c.json({ error: 'unauthorized_client', error_description: 'client_credentials requires a confidential client' }, 401);
        }
        if (!this.verifyClientSecret(client, params['client_secret'])) {
          return c.json({ error: 'invalid_client' }, 401);
        }
        return c.json(this.issueAccessToken(client));
      }

      return c.json({ error: 'unsupported_grant_type' }, 400);
    });
  }
}
