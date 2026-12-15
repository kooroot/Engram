/**
 * Engram v2.0.1 security & operational hardening regression tests:
 *   1. engram_context_brief + /api/brief + EngramService.contextBrief Fail-Closed on global-only unauthorized caller
 *   2. OAuth 2.1 SQLite token persistence across restarts + single-use rotating refresh_token
 *   3. Public URL /authorize Fail-Closed when ENGRAM_OAUTH_APPROVAL_SECRET is unset
 *   4. RFC 7591 POST /register redirect_uri scheme validation, maxDynamicClients, and maxPendingAuth caps
 *   5. Stateful MCP session live per-request CallerContext via AsyncLocalStorage (changing X-Engram-Task-Id)
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Effect, Exit } from 'effect';
import { z } from 'zod';
import { createEngramCore, pinRule, type EngramCore } from '../../src/service.js';
import { createApp } from '../../src/api/index.js';
import { isAllowedRedirectUri, isPublicNonLoopbackUrl } from '../../src/auth/oauth.js';
import type { TokensFileConfig } from '../../src/auth/tokens.js';
import type { ToolModule } from '../../src/tools/index.js';
import { EngramPolicyError, type CallerContext } from '../../src/policy/index.js';
import { EngramService, makeDefaultEngramLayer } from '../../src/effect/index.js';

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

async function startTestServer(app: { fetch: (req: Request) => Response | Promise<Response> }) {
  const bunGlobal = (globalThis as {
    Bun?: {
      serve: (o: { fetch: typeof app.fetch; port: number; hostname: string }) => {
        port: number;
        stop: (force?: boolean) => void;
      };
    };
  }).Bun;

  if (bunGlobal?.serve) {
    const server = bunGlobal.serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    return {
      baseUrl: `http://127.0.0.1:${server.port}`,
      stop: async () => { server.stop(true); },
    };
  }
  const { serve } = await import('@hono/node-server');
  return new Promise<{ baseUrl: string; stop: () => Promise<void> }>((resolve) => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
      resolve({
        baseUrl: `http://127.0.0.1:${info.port}`,
        stop: () => new Promise<void>(r => server.close(() => r())),
      });
    });
  });
}

describe('v2.0.1 Security & Ops Hardening', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-v201-sec-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. fails closed when engram_context_brief / /api/brief / EngramService has only unauthorized global scope', async () => {
    const core = createEngramCore({ dataDir: tmpDir, namespace: 'global' }, { disableAutoEmbed: true });
    pinRule(core, { name: 'Secret Global Rule', summary: 'Top secret global invariant', scope: 'global' });
    core.forNamespace('project:hub').stateTree.mutate([
      { op: 'create', type: 'decision', name: 'Hub Decision', summary: 'Visible to hub worker' },
    ]);

    const GLOBAL_ONLY_NO_ACCESS = 'tok_no_global_access';
    const HUB_ONLY_NO_GLOBAL = 'tok_hub_only_no_global';
    const tokensConfig: TokensFileConfig = {
      tokens: [
        {
          token: GLOBAL_ONLY_NO_ACCESS,
          agent_id: 'isolated-worker',
          default_namespace: 'global',
          read_scopes: ['project:other'], // NO global read access!
          write_scopes: [],
        },
        {
          token: HUB_ONLY_NO_GLOBAL,
          agent_id: 'hub-worker',
          default_namespace: 'project:hub',
          read_scopes: ['project:hub'], // NO global read access, YES project:hub
          write_scopes: ['project:hub'],
        },
      ],
      oauth_clients: [],
    };

    const app = createApp(core, { tokensConfig, rateLimit: false });
    const srv = await startTestServer(app);
    try {
      // a) REST /api/brief with project='global' and no global read scope -> 403 SCOPE_DENIED
      const restGlobalDenied = await fetch(`${srv.baseUrl}/api/brief`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${GLOBAL_ONLY_NO_ACCESS}`,
        },
        body: JSON.stringify({ project: 'global' }),
      });
      expect(restGlobalDenied.status).toBe(403);
      const restGlobalJson = await restGlobalDenied.json() as { error: string };
      expect(restGlobalJson.error).toBe('SCOPE_DENIED');

      // b) REST /api/brief with unauthorized project='secret' -> 403 SCOPE_DENIED
      const restProjDenied = await fetch(`${srv.baseUrl}/api/brief`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${HUB_ONLY_NO_GLOBAL}`,
        },
        body: JSON.stringify({ project: 'secret' }),
      });
      expect(restProjDenied.status).toBe(403);

      // c) MCP engram_context_brief with project='global' and no global read -> isError + SCOPE_DENIED
      const mcpGlobalDenied = await fetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${GLOBAL_ONLY_NO_ACCESS}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'engram_context_brief', arguments: { project: 'global' } },
        }),
      });
      expect(mcpGlobalDenied.status).toBe(200);
      const mcpPayload = await mcpGlobalDenied.json() as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      expect(mcpPayload.result.isError).toBe(true);
      expect(mcpPayload.result.content[0]!.text).toContain('SCOPE_DENIED');
      expect(mcpPayload.result.content[0]!.text).not.toContain('Secret Global Rule');

      // d) Hub worker (no global, YES project:hub) gets hub brief WITHOUT leaking global rule
      const hubBriefRes = await fetch(`${srv.baseUrl}/api/brief`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${HUB_ONLY_NO_GLOBAL}`,
        },
        body: JSON.stringify({ project: 'hub' }),
      });
      expect(hubBriefRes.status).toBe(200);
      const hubBriefJson = await hubBriefRes.json() as { brief: string; read_scopes: string[] };
      expect(hubBriefJson.read_scopes).toEqual(['project:hub']);
      expect(hubBriefJson.brief).toContain('Hub Decision');
      expect(hubBriefJson.brief).not.toContain('Secret Global Rule');

      // e) Effect EngramService.contextBrief also fails closed on unauthorized scope
      const layer = makeDefaultEngramLayer(core);
      const noGlobalCaller: CallerContext = {
        agentId: 'effect-no-global',
        defaultNamespace: 'global',
        readScopes: ['project:other'],
        writeScopes: [],
      };
      const exit = await Effect.runPromise(
        Effect.exit(
          Effect.provide(
            Effect.gen(function* () {
              const svc = yield* EngramService;
              return yield* svc.contextBrief(noGlobalCaller, { project: 'global' });
            }),
            layer,
          ),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const fail = exit.cause.reasons.find(r => r._tag === 'Fail');
        expect(fail && fail._tag === 'Fail' ? (fail.error as EngramPolicyError).code : '').toBe('SCOPE_DENIED');
      }
    } finally {
      await srv.stop();
      await core.closeAsync();
    }
  });

  it('2. persists OAuth 2.1 access & rotating refresh tokens in SQLite across full server restarts', async () => {
    const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
    const tokensConfig: TokensFileConfig = {
      tokens: [],
      oauth_clients: [
        {
          client_id: 'dots-persist',
          redirect_uris: [REDIRECT],
          agent_id: 'openai-dot',
          role: 'researcher',
          default_namespace: 'project:hub',
          read_scopes: ['global', 'project:hub'],
          write_scopes: ['project:hub'],
        },
      ],
    };

    // --- Boot #1: perform PKCE auth code exchange ---
    const core1 = createEngramCore({ dataDir: tmpDir, namespace: 'project:hub' }, { disableAutoEmbed: true });
    const app1 = createApp(core1, { tokensConfig, rateLimit: false, oauthAutoApprove: true });
    const srv1 = await startTestServer(app1);

    let accessToken1: string;
    let refreshToken1: string;
    try {
      const verifier = 'persist-test-verifier-abcdefghijklmnopqrstuvwxyz012345';
      const challenge = pkceChallenge(verifier);
      const authUrl = new URL(`${srv1.baseUrl}/authorize`);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', 'dots-persist');
      authUrl.searchParams.set('redirect_uri', REDIRECT);
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');

      const authRes = await fetch(authUrl.toString(), { redirect: 'manual' });
      expect(authRes.status).toBe(302);
      const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;

      const tokRes = await fetch(`${srv1.baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'dots-persist',
          redirect_uri: REDIRECT,
          code,
          code_verifier: verifier,
        }),
      });
      expect(tokRes.status).toBe(200);
      const tokJson = await tokRes.json() as {
        access_token: string;
        refresh_token?: string;
        token_type: string;
      };
      expect(tokJson.access_token).toMatch(/^eng_oa_/);
      expect(tokJson.refresh_token).toMatch(/^eng_or_/);
      accessToken1 = tokJson.access_token;
      refreshToken1 = tokJson.refresh_token!;

      // Verify raw tokens are NOT stored in SQLite (only 64-char SHA-256 digests)
      const rows = core1.db.prepare('SELECT token_digest, token_kind FROM oauth_tokens').all() as Array<{
        token_digest: string;
        token_kind: string;
      }>;
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r.token_digest).toMatch(/^[a-f0-9]{64}$/);
        expect(r.token_digest).not.toBe(accessToken1);
        expect(r.token_digest).not.toBe(refreshToken1);
      }
    } finally {
      await srv1.stop();
      await core1.closeAsync();
    }

    // --- Boot #2 (fresh EngramCore + fresh OAuth2Server on same dataDir) ---
    const core2 = createEngramCore({ dataDir: tmpDir, namespace: 'project:hub' }, { disableAutoEmbed: true });
    const app2 = createApp(core2, { tokensConfig, rateLimit: false, oauthAutoApprove: true });
    const srv2 = await startTestServer(app2);
    try {
      // 1. Access token from Boot #1 STILL works after restart!
      const statusRes = await fetch(`${srv2.baseUrl}/api/status`, {
        headers: { authorization: `Bearer ${accessToken1}` },
      });
      expect(statusRes.status).toBe(200);

      // 2. Refresh token from Boot #1 rotates into new access + refresh pair
      const refreshRes = await fetch(`${srv2.baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: 'dots-persist',
          refresh_token: refreshToken1,
        }),
      });
      expect(refreshRes.status).toBe(200);
      const rotated = await refreshRes.json() as {
        access_token: string;
        refresh_token: string;
      };
      expect(rotated.access_token).not.toBe(accessToken1);
      expect(rotated.refresh_token).not.toBe(refreshToken1);

      // 3. New rotated access_token works BEFORE any replay!
      const status2 = await fetch(`${srv2.baseUrl}/api/status`, {
        headers: { authorization: `Bearer ${rotated.access_token}` },
      });
      expect(status2.status).toBe(200);

      // 4. Replaying old refresh_token fails AND triggers OAuth 2.1 family revocation (authz-06)!
      const replayRes = await fetch(`${srv2.baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: 'dots-persist',
          refresh_token: refreshToken1,
        }),
      });
      expect(replayRes.status).toBe(400);

      // 5. After reuse detection, the rotated access & refresh tokens in the same family are revoked!
      const statusAfterReuse = await fetch(`${srv2.baseUrl}/api/status`, {
        headers: { authorization: `Bearer ${rotated.access_token}` },
      });
      expect(statusAfterReuse.status).toBe(403);
      const refreshAfterReuse = await fetch(`${srv2.baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: 'dots-persist',
          refresh_token: rotated.refresh_token,
        }),
      });
      expect(refreshAfterReuse.status).toBe(400);
    } finally {
      await srv2.stop();
      await core2.closeAsync();
    }
  });

  it('3. fails closed on /authorize when publicUrl is non-loopback without approvalSecret or autoApprove', async () => {
    expect(isPublicNonLoopbackUrl('https://engram.example.com')).toBe(true);
    expect(isPublicNonLoopbackUrl('http://0.0.0.0:3333')).toBe(true);
    expect(isPublicNonLoopbackUrl('http://127.0.0.1:3333')).toBe(false);
    expect(isPublicNonLoopbackUrl('http://localhost:3333')).toBe(false);

    const core = createEngramCore({ dataDir: tmpDir }, { disableAutoEmbed: true });
    const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
    const tokensConfig: TokensFileConfig = {
      tokens: [],
      oauth_clients: [{
        client_id: 'duet-public',
        redirect_uris: [REDIRECT],
        agent_id: 'claude-duet',
        read_scopes: ['global'],
        write_scopes: [],
      }],
    };

    // a) Public URL + NO approvalSecret + NO autoApprove -> 503 fail-closed
    const appLocked = createApp(core, {
      tokensConfig,
      rateLimit: false,
      publicUrl: 'https://engram.example.com',
      oauthAutoApprove: false,
    });
    const srvLocked = await startTestServer(appLocked);
    try {
      const challenge = pkceChallenge('verifier-123456789012345678901234567890');
      const res = await fetch(
        `${srvLocked.baseUrl}/authorize?response_type=code&client_id=duet-public`
        + `&redirect_uri=${encodeURIComponent(REDIRECT)}`
        + `&code_challenge=${challenge}&code_challenge_method=S256`,
      );
      expect(res.status).toBe(503);
      const body = await res.json() as { error: string };
      expect(body.error).toBe('server_configuration_error');
    } finally {
      await srvLocked.stop();
    }

    // b) Public URL + approvalSecret set -> interactive consent works & enforces secret
    const appProtected = createApp(core, {
      tokensConfig,
      rateLimit: false,
      publicUrl: 'https://engram.example.com',
      oauthAutoApprove: false,
      oauthApprovalSecret: 'op-secret-999',
    });
    const srvProtected = await startTestServer(appProtected);
    try {
      const challenge = pkceChallenge('verifier-123456789012345678901234567890');
      const getRes = await fetch(
        `${srvProtected.baseUrl}/authorize?response_type=code&client_id=duet-public`
        + `&redirect_uri=${encodeURIComponent(REDIRECT)}`
        + `&code_challenge=${challenge}&code_challenge_method=S256`,
      );
      expect(getRes.status).toBe(200);
      const html = await getRes.text();
      expect(html).toContain('approval_secret');
      const nonceMatch = html.match(/name="nonce" value="([^"]+)"/);
      expect(nonceMatch).toBeTruthy();

      // Wrong secret -> 403
      const badPost = await fetch(`${srvProtected.baseUrl}/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          nonce: nonceMatch![1]!,
          decision: 'approve',
          approval_secret: 'wrong',
        }),
      });
      expect(badPost.status).toBe(403);
    } finally {
      await srvProtected.stop();
      await core.closeAsync();
    }
  });

  it('4. validates redirect_uris and evicts abandoned registrations/consents at capacity', async () => {
    // Unit-check URI validator directly
    expect(isAllowedRedirectUri('https://chatgpt.com/cb')).toBe(true);
    expect(isAllowedRedirectUri('http://127.0.0.1:4321/callback')).toBe(true);
    expect(isAllowedRedirectUri('http://localhost:3000/cb')).toBe(true);
    expect(isAllowedRedirectUri('javascript:alert(1)')).toBe(false);
    expect(isAllowedRedirectUri('data:text/html,<h1>x</h1>')).toBe(false);
    expect(isAllowedRedirectUri('http://evil.example.com/cb')).toBe(false);
    expect(isAllowedRedirectUri('https://chatgpt.com/cb#frag')).toBe(false);
    expect(isAllowedRedirectUri('https://user:pass@chatgpt.com/cb')).toBe(false);

    const core = createEngramCore({ dataDir: tmpDir }, { disableAutoEmbed: true });
    const app = createApp(core, {
      rateLimit: false,
      oauthDynamicRegistration: true,
      oauthApprovalSecret: 'dcr-op-secret',
      oauthMaxDynamicClients: 2,
      oauthMaxPendingAuth: 2,
    });
    const srv = await startTestServer(app);
    try {
      // Dangerous URI rejected with 400
      const badReg = await fetch(`${srv.baseUrl}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'evil',
          redirect_uris: ['javascript:alert(1)'],
        }),
      });
      expect(badReg.status).toBe(400);

      // Valid registrations up to cap (2)
      const r1 = await fetch(`${srv.baseUrl}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'c1', redirect_uris: ['https://c1.example.com/cb'] }),
      });
      expect(r1.status).toBe(201);
      const c1 = await r1.json() as { client_id: string };

      const r2 = await fetch(`${srv.baseUrl}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'c2', redirect_uris: ['http://127.0.0.1:9999/cb'] }),
      });
      expect(r2.status).toBe(201);

      // A third unapproved registration evicts the oldest abandoned client.
      const r3 = await fetch(`${srv.baseUrl}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'c3', redirect_uris: ['https://c3.example.com/cb'] }),
      });
      expect(r3.status).toBe(201);
      const c3 = await r3.json() as { client_id: string };

      const evictedUrl = `${srv.baseUrl}/authorize?response_type=code&client_id=${c1.client_id}`
        + `&redirect_uri=${encodeURIComponent('https://c1.example.com/cb')}`
        + `&code_challenge=${pkceChallenge('verifier-abcdefghijklmnopqrstuvwxyz123456')}&code_challenge_method=S256`;
      expect((await fetch(evictedUrl)).status).toBe(400);

      // Pending consent capacity evicts the oldest request instead of blocking onboarding.
      const challenge = pkceChallenge('verifier-abcdefghijklmnopqrstuvwxyz123456');
      const authUrl = `${srv.baseUrl}/authorize?response_type=code&client_id=${c3.client_id}`
        + `&redirect_uri=${encodeURIComponent('https://c3.example.com/cb')}`
        + `&code_challenge=${challenge}&code_challenge_method=S256`;
      const first = await fetch(authUrl);
      const firstNonce = (await first.text()).match(/name="nonce" value="([^"]+)"/)?.[1];
      expect(first.status).toBe(200);
      expect((await fetch(authUrl)).status).toBe(200);
      expect((await fetch(authUrl)).status).toBe(200);
      const staleConsent = await fetch(`${srv.baseUrl}/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ nonce: firstNonce!, decision: 'deny' }),
        redirect: 'manual',
      });
      expect(staleConsent.status).toBe(400);
    } finally {
      await srv.stop();
      await core.closeAsync();
    }
  });

  it('5. flows live per-request X-Engram-Task-Id through AsyncLocalStorage on a reused stateful MCP session', async () => {
    const core = createEngramCore({ dataDir: tmpDir, namespace: 'project:hub' }, { disableAutoEmbed: true });
    const LEAD_TOKEN = 'eng_lead_stateful_token';

    const whoamiMod: ToolModule = {
      name: 'whoami-test',
      register(server, ctx) {
        server.registerTool('test_whoami', {
          description: 'Return current CallerContext',
          inputSchema: {},
        }, async () => ({
          content: [{ type: 'text' as const, text: JSON.stringify(ctx.getCaller()) }],
        }));
      },
    };

    const app = createApp(core, {
      tokensConfig: {
        tokens: [{
          token: LEAD_TOKEN,
          agent_id: 'orchestrator-lead',
          role: 'lead',
          default_namespace: 'project:hub',
          read_scopes: ['global', 'project:hub'],
          write_scopes: ['global', 'project:hub'],
        }],
        oauth_clients: [],
      },
      rateLimit: false,
      extraToolModules: [whoamiMod],
    });
    const srv = await startTestServer(app);
    try {
      // 1. Initialize stateful MCP session with X-Engram-Task-Id: task-init
      const initRes = await fetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${LEAD_TOKEN}`,
          'x-engram-task-id': 'task-init',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'orchestrator', version: '1.0.0' },
          },
        }),
      });
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get('mcp-session-id')!;
      expect(sessionId).toBeTruthy();

      // Send notifications/initialized
      await fetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${LEAD_TOKEN}`,
          'mcp-session-id': sessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });

      // 2. Call mutate_state on SAME session with X-Engram-Task-Id: task-alpha
      const mutAlpha = await fetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${LEAD_TOKEN}`,
          'mcp-session-id': sessionId,
          'x-engram-task-id': 'task-alpha',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'mutate_state',
            arguments: { op: 'create', type: 'fact', name: 'Alpha Work', summary: 'Done in alpha' },
          },
        }),
      });
      const mutAlphaJson = await mutAlpha.json() as { result: { content: Array<{ text: string }> } };
      const alphaId = JSON.parse(mutAlphaJson.result.content[0]!.text).results[0].node_id as string;
      expect(core.stateTree.getNode(alphaId)?.task_id).toBe('task-alpha');

      // 3. Call mutate_state on SAME session with X-Engram-Task-Id: task-beta
      const mutBeta = await fetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${LEAD_TOKEN}`,
          'mcp-session-id': sessionId,
          'x-engram-task-id': 'task-beta',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'mutate_state',
            arguments: { op: 'create', type: 'fact', name: 'Beta Work', summary: 'Done in beta' },
          },
        }),
      });
      const mutBetaJson = await mutBeta.json() as { result: { content: Array<{ text: string }> } };
      const betaId = JSON.parse(mutBetaJson.result.content[0]!.text).results[0].node_id as string;
      expect(core.stateTree.getNode(betaId)?.task_id).toBe('task-beta');

      // 4. Call test_whoami on SAME session with X-Engram-Task-Id: task-gamma
      const whoGamma = await fetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${LEAD_TOKEN}`,
          'mcp-session-id': sessionId,
          'x-engram-task-id': 'task-gamma',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'test_whoami', arguments: {} },
        }),
      });
      const whoJson = await whoGamma.json() as { result: { content: Array<{ text: string }> } };
      const resolvedCaller = JSON.parse(whoJson.result.content[0]!.text) as CallerContext;
      expect(resolvedCaller.agentId).toBe('orchestrator-lead');
      expect(resolvedCaller.taskId).toBe('task-gamma');
    } finally {
      await srv.stop();
      await core.closeAsync();
    }
  });
});
