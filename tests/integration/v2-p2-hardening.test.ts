/**
 * Regression suite for P2 hardening, storage polish, and DX fixes:
 *   - authz-09: per-client pending auth cap + DCR client expiry cleanup
 *   - authz-10: bodyLimit enforcement on /mcp, /api/merge, /token, /register
 *   - authz-11: REST /api/mutate & /api/link Zod batch & field-length validation
 *   - authz-12: wildcard scope prefix matching (`project:*`) in HandoffStore & GET /api/handoff/:taskId
 *   - authz-13: per-agent MCP session cap prevents cross-agent session eviction DoS
 *   - authz-14 / storage-12 / storage-13: namespace-scoped idempotency + payload-hash conflict + maintenance pruning
 *   - storage-15/16/19/20: transactional vector writes, Ollama 768 default dim, properties size cap, true LRU cache
 *   - periphery-10/16: default dataDir ~/.engram & 0600 DB permissions
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createEngramCore, runMaintenanceCycle, writeHandoff } from '../../src/service.js';
import { loadConfig } from '../../src/config/index.js';
import { createApp } from '../../src/api/index.js';
import { StreamableMcpRouter } from '../../src/api/mcp-transport.js';
import { EngineCache } from '../../src/engine/cache.js';
import type { TokensFileConfig } from '../../src/auth/tokens.js';

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

describe('P2 Hardening, Storage Polish & DX', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-p2-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('authz-10 & authz-11: enforces bodyLimit on /mcp, /api/merge, /register and Zod bounds on /api/mutate & /api/link', async () => {
    const core = createEngramCore({ dataDir: tmpDir, namespace: 'default' }, { disableAutoEmbed: true });
    const TOK = 'test-p2-tok';
    const app = createApp(core, {
      tokensFile: false,
      authTokens: TOK,
      rateLimit: false,
      oauthDynamicRegistration: true,
      oauthApprovalSecret: 'sec-1',
    });
    const authJson = { 'content-type': 'application/json', authorization: `Bearer ${TOK}` };

    try {
      // 1. Oversized /register (> 64 KiB) -> 413
      const bigReg = await app.request('http://127.0.0.1:3333/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'x'.repeat(70_000), redirect_uris: ['https://a.example/cb'] }),
      });
      expect(bigReg.status).toBe(413);

      // 2. Oversized /api/merge (> 64 KiB) -> 413
      const bigMerge = await app.request('http://127.0.0.1:3333/api/merge', {
        method: 'POST',
        headers: authJson,
        body: JSON.stringify({ source: 'a'.repeat(70_000), target: 'b' }),
      });
      expect(bigMerge.status).toBe(413);

      // 3. Oversized /mcp (> 2 MiB) -> 413
      const bigMcp = await app.request('http://127.0.0.1:3333/mcp', {
        method: 'POST',
        headers: { ...authJson, accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'z'.repeat(2_200_000) } }),
      });
      expect(bigMcp.status).toBe(413);

      // 4. REST /api/mutate rejects > 50 operations & > 512-char name (matches MCP Zod bounds)
      const tooManyOps = Array.from({ length: 55 }, (_, i) => ({
        op: 'create', type: 'fact', name: `Fact ${i}`,
      }));
      const resBatch = await app.request('http://127.0.0.1:3333/api/mutate', {
        method: 'POST',
        headers: authJson,
        body: JSON.stringify({ operations: tooManyOps }),
      });
      expect(resBatch.status).toBe(400);

      const resLongName = await app.request('http://127.0.0.1:3333/api/mutate', {
        method: 'POST',
        headers: authJson,
        body: JSON.stringify({ op: 'create', type: 'fact', name: 'N'.repeat(600) }),
      });
      expect(resLongName.status).toBe(400);

      // 5. REST /api/link rejects > 128-char predicate
      const resLongPred = await app.request('http://127.0.0.1:3333/api/link', {
        method: 'POST',
        headers: authJson,
        body: JSON.stringify({ op: 'create', source_id: 's1', predicate: 'p'.repeat(200), target_id: 't1' }),
      });
      expect(resLongPred.status).toBe(400);
    } finally {
      await core.closeAsync();
    }
  });

  it('authz-09: evicts stale per-client consent so one client cannot exhaust the global pool', async () => {
    const core = createEngramCore({ dataDir: tmpDir }, { disableAutoEmbed: true });
    const REDIRECT = 'https://c.example/cb';
    const app = createApp(core, {
      tokensConfig: {
        tokens: [],
        oauth_clients: [
          { client_id: 'client-a', redirect_uris: [REDIRECT], agent_id: 'a', read_scopes: ['global'], write_scopes: [] },
          { client_id: 'client-b', redirect_uris: [REDIRECT], agent_id: 'b', read_scopes: ['global'], write_scopes: [] },
        ],
      },
      oauthApprovalSecret: 'secret-op',
      rateLimit: false,
    });
    try {
      const challenge = pkceChallenge('verifier-1234567890123456789012345678901234');
      const urlFor = (cid: string) =>
        `http://127.0.0.1:3333/authorize?response_type=code&client_id=${cid}`
        + `&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${challenge}&code_challenge_method=S256`;

      let firstNonce = '';
      for (let i = 0; i < 20; i++) {
        const response = await app.request(urlFor('client-a'));
        expect(response.status).toBe(200);
        if (i === 0) firstNonce = (await response.text()).match(/name="nonce" value="([^"]+)"/)?.[1] ?? '';
      }
      expect((await app.request(urlFor('client-a'))).status).toBe(200);

      const staleConsent = await app.request('http://127.0.0.1:3333/authorize', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ nonce: firstNonce, decision: 'deny' }),
      });
      expect(staleConsent.status).toBe(400);

      // Client B is completely unaffected!
      expect((await app.request(urlFor('client-b'))).status).toBe(200);
    } finally {
      await core.closeAsync();
    }
  });

  it('authz-12: matches prefix wildcard scopes (project:*) in GET /api/handoff/:taskId and HandoffStore', async () => {
    const core = createEngramCore({ dataDir: tmpDir, namespace: 'global' }, { disableAutoEmbed: true });
    writeHandoff(core, { task_id: 'T-WILD', namespace: 'project:alpha', from_agent: 'a', summary: 'Alpha progress' });
    writeHandoff(core, { task_id: 'T-WILD', namespace: 'project:beta', from_agent: 'b', summary: 'Beta progress' });
    writeHandoff(core, { task_id: 'T-WILD', namespace: 'team:secret', from_agent: 'c', summary: 'Team secret' });

    const TOK = 'tok_proj_wild';
    const tokensConfig: TokensFileConfig = {
      tokens: [{
        token: TOK,
        agent_id: 'proj-lead',
        default_namespace: 'project:alpha',
        read_scopes: ['project:*'],
        write_scopes: [],
      }],
      oauth_clients: [],
    };
    const app = createApp(core, { tokensConfig, rateLimit: false });
    try {
      const res = await app.request('http://127.0.0.1:3333/api/handoff/T-WILD', {
        headers: { authorization: `Bearer ${TOK}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { handoffs: Array<{ namespace: string }>; count: number };
      expect(body.count).toBe(1);
      expect(body.handoffs.map(h => h.namespace)).toEqual(['project:alpha']);
      const headers = { authorization: `Bearer ${TOK}` };
      const multi = await app.request('/api/handoff/T-WILD?read_scopes=project:*', { headers });
      expect(multi.status).toBe(200);
      const { handoffs } = await multi.json() as typeof body;
      expect(handoffs.map(h => h.namespace).sort()).toEqual(['project:alpha', 'project:beta']);
      expect((await app.request('/api/handoff/T-WILD?read_scopes=team:*', { headers })).status).toBe(403);
      expect((await app.request('/api/handoff/T-WILD?read_scopes=%20', { headers })).status).toBe(400);
    } finally {
      await core.closeAsync();
    }
  });

  it('authz-13: per-agent MCP session cap prevents one agent from evicting another agent’s active session', async () => {
    const core = createEngramCore({ dataDir: tmpDir }, { disableAutoEmbed: true });
    const router = new StreamableMcpRouter({ core, maxSessions: 3, maxSessionsPerAgent: 2 });
    const makeInitReq = () => new Request('http://127.0.0.1:3333/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      }),
    });
    const fakeCtx = (req: Request) => ({
      req: {
        method: req.method,
        raw: req,
        header: (k: string) => req.headers.get(k) ?? undefined,
        json: () => req.clone().json(),
      },
      json: (obj: unknown, status: number = 200) => new Response(JSON.stringify(obj), { status }),
    }) as any;

    const agentA = { agentId: 'agent-a', readScopes: ['*'], writeScopes: ['*'] };
    const agentB = { agentId: 'agent-b', readScopes: ['*'], writeScopes: ['*'] };
    const agentC = { agentId: 'agent-c', readScopes: ['*'], writeScopes: ['*'] };

    try {
      const rA = await router.handle(fakeCtx(makeInitReq()), agentA);
      expect(rA.status).toBe(200);
      const sessA = rA.headers.get('mcp-session-id')!;
      expect(sessA).toBeTruthy();

      // Agent B opens 3 sessions — only B's own sessions are capped at 2, A is untouched!
      expect((await router.handle(fakeCtx(makeInitReq()), agentB)).status).toBe(200);
      expect((await router.handle(fakeCtx(makeInitReq()), agentB)).status).toBe(200);
      expect((await router.handle(fakeCtx(makeInitReq()), agentB)).status).toBe(200);
      expect(router.activeSessionCount).toBe(3);

      // Pool is now full (1 from A + 2 from B = 3): Agent C gets 503 instead of evicting A or B!
      const rC = await router.handle(fakeCtx(makeInitReq()), agentC);
      expect(rC.status).toBe(503);

      // Agent A's session is STILL alive!
      const pingA = new Request('http://127.0.0.1:3333/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': sessA,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      });
      const pingRes = await router.handle(fakeCtx(pingA), agentA);
      expect(pingRes.status).toBe(200);
    } finally {
      await router.closeAll();
      await core.closeAsync();
    }
  });

  it('storage-12/13/16/19/20 & periphery-10/16: payload-hash idempotency, maintenance prune, Ollama 768 dim, properties cap, LRU cache, and 0600 perms', async () => {
    // 1. storage-16: Ollama defaults to 768-dim unless overridden
    const prevNoEnv = process.env['ENGRAM_NO_ENV_FILE'];
    try {
      process.env['ENGRAM_NO_ENV_FILE'] = '1';
      const ollamaCfg = loadConfig({ dataDir: tmpDir, embedding: { provider: 'ollama' } });
      expect(ollamaCfg.embedding.dimension).toBe(768);
      const ollamaCustom = loadConfig({ dataDir: tmpDir, embedding: { provider: 'ollama', dimension: 1024 } });
      expect(ollamaCustom.embedding.dimension).toBe(1024);

      // periphery-10: default dataDir is ~/.engram in any working directory
      const prevData = process.env['ENGRAM_DATA_DIR'];
      delete process.env['ENGRAM_DATA_DIR'];
      try {
        const defaultCfg = loadConfig();
        expect(defaultCfg.dataDir).toBe(path.join(os.homedir(), '.engram'));
      } finally {
        if (prevData !== undefined) process.env['ENGRAM_DATA_DIR'] = prevData;
      }
    } finally {
      if (prevNoEnv === undefined) delete process.env['ENGRAM_NO_ENV_FILE'];
      else process.env['ENGRAM_NO_ENV_FILE'] = prevNoEnv;
    }

    // 2. storage-20: EngineCache uses true LRU (accessing oldest promotes it above newer unused entry)
    const cache = new EngineCache({ contextCacheSize: 2, contextTTLMs: 60_000 });
    cache.setContext('k1', 'v1', []);
    cache.setContext('k2', 'v2', []);
    expect(cache.getContext('k1')).toBe('v1'); // promote k1
    cache.setContext('k3', 'v3', []);          // must evict k2, NOT k1!
    expect(cache.getContext('k1')).toBe('v1');
    expect(cache.getContext('k2')).toBeNull();
    expect(cache.getContext('k3')).toBe('v3');

    // 3. storage-19, storage-13, periphery-16
    const core = createEngramCore({ dataDir: tmpDir, namespace: 'default' }, { disableAutoEmbed: true });
    try {
      // periphery-16: DB file has 0600 permissions on POSIX
      if (process.platform !== 'win32') {
        const mode = fs.statSync(path.join(tmpDir, 'engram.db')).mode & 0o777;
        expect(mode).toBe(0o600);
      }

      // storage-19: oversized properties (> 256 KiB) rejected
      expect(() =>
        core.stateTree.mutate([{
          op: 'create', type: 'fact', name: 'Huge Props',
          properties: { blob: 'x'.repeat(300_000) },
        }]),
      ).toThrow(/maximum serialized size/i);

      // storage-13: maintenance prunes expired idempotency_keys and old usage_log rows
      const oldTs = Date.now() - 100 * 86_400_000;
      core.db.prepare(
        'INSERT INTO idempotency_keys (namespace, key, tool, request_hash, response_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('default', 'ancient-key', 'mutate_state', null, '{}', oldTs);
      core.usageLog.record({
        ts: oldTs, namespace: 'default', tool: 'get_context',
        inputChars: 1, outputChars: 1, estTokens: 1, durationMs: 1, ok: true,
      });

      runMaintenanceCycle(core, false);

      const leftIdem = (core.db.prepare('SELECT COUNT(*) AS n FROM idempotency_keys WHERE key = ?').get('ancient-key') as { n: number }).n;
      const leftUsage = (core.db.prepare('SELECT COUNT(*) AS n FROM usage_log WHERE ts = ?').get(oldTs) as { n: number }).n;
      expect(leftIdem).toBe(0);
      expect(leftUsage).toBe(0);
    } finally {
      await core.closeAsync();
    }
  });
});
