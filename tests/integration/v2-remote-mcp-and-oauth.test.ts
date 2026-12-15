/**
 * End-to-end integration tests for Engram v2 Remote Streamable HTTP MCP (/mcp),
 * tokens.yaml per-agent CallerContext isolation, OAuth 2.1 PKCE S256 flow,
 * pluggable ToolModule registration, and Phase 4 REST write/handoff endpoints.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createEngramCore, type EngramCore } from '../../src/service.js';
import { createApp } from '../../src/api/index.js';
import { loadTokensFile, type TokensFileConfig } from '../../src/auth/tokens.js';
import type { ToolModule } from '../../src/tools/index.js';

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

describe('Engram v2 — Remote Streamable HTTP MCP, OAuth 2.1 & Multi-Agent Hub', () => {
  let tmpDir: string;
  let core: EngramCore;
  let baseUrl: string;
  let stopServer: () => Promise<void>;

  const DUET_TOKEN = 'eng_duet_secret_token_111';
  const MANUS_TOKEN = 'eng_manus_secret_token_222';
  const DOTS_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';

  const tokensConfig: TokensFileConfig = {
    tokens: [
      {
        token: DUET_TOKEN,
        agent_id: 'claude-duet',
        role: 'lead',
        default_namespace: 'project:agent-hub',
        read_scopes: ['global', 'project:agent-hub'],
        write_scopes: ['global', 'project:agent-hub'],
      },
      {
        token: MANUS_TOKEN,
        agent_id: 'manus-v2',
        role: 'coder',
        default_namespace: 'project:agent-hub',
        read_scopes: ['global', 'project:agent-hub'],
        write_scopes: ['project:agent-hub'], // cannot write to global or other projects
      },
    ],
    oauth_clients: [
      {
        client_id: 'openai-dots-client',
        redirect_uris: [DOTS_REDIRECT],
        agent_id: 'openai-dot',
        role: 'researcher',
        default_namespace: 'project:agent-hub',
        read_scopes: ['global', 'project:agent-hub'],
        write_scopes: ['project:agent-hub'],
      },
    ],
  };

  // Simulated external orchestrator module plugged into the same /mcp server
  const hubModule: ToolModule = {
    name: 'hub-orchestrator',
    register(server, ctx) {
      server.registerTool('hub_whoami', {
        description: 'Return resolved CallerContext from the shared Engram MCP server',
        inputSchema: { echo: z.string().optional() },
      }, async ({ echo }) => ({
        content: [{ type: 'text' as const, text: JSON.stringify({ caller: ctx.getCaller(), echo }) }],
      }));
    },
  };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-v2-remote-'));
    core = createEngramCore({ dataDir: tmpDir, namespace: 'project:agent-hub' }, { disableAutoEmbed: true });

    const app = createApp(core, {
      tokensConfig,
      rateLimit: false,
      oauthAutoApprove: true,
      extraToolModules: [hubModule],
    });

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
      baseUrl = `http://127.0.0.1:${server.port}`;
      stopServer = async () => { server.stop(true); };
    } else {
      const { serve } = await import('@hono/node-server');
      await new Promise<void>((resolve) => {
        const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
          baseUrl = `http://127.0.0.1:${info.port}`;
          stopServer = () => new Promise<void>(r => server.close(() => r()));
          resolve();
        });
      });
    }
  });

  afterEach(async () => {
    await stopServer();
    await core.closeAsync();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function connectMcpAgent(bearerToken: string, clientName: string) {
    const client = new Client({ name: clientName, version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${bearerToken}`,
        },
      },
    });
    await client.connect(transport);
    return { client, transport };
  }

  it('rejects unauthenticated /mcp with 401 + RFC 9728 WWW-Authenticate metadata', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource');

    const prRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    expect(prRes.status).toBe(200);
    const pr = await prRes.json() as { resource: string; authorization_servers: string[] };
    expect(pr.resource).toBe(`${baseUrl}/mcp`);

    const asRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    expect(asRes.status).toBe(200);
    const asMeta = await asRes.json() as {
      authorization_endpoint: string;
      token_endpoint: string;
      code_challenge_methods_supported: string[];
    };
    expect(asMeta.authorization_endpoint).toBe(`${baseUrl}/authorize`);
    expect(asMeta.token_endpoint).toBe(`${baseUrl}/token`);
    expect(asMeta.code_challenge_methods_supported).toContain('S256');
  });

  it('completes OAuth 2.1 PKCE S256 flow and connects 3 heterogeneous agents concurrently over /mcp', async () => {
    // 1. OAuth 2.1 PKCE flow for openai-dot
    const verifier = 'engram-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz';
    const challenge = pkceChallenge(verifier);
    const authUrl = new URL(`${baseUrl}/authorize`);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', 'openai-dots-client');
    authUrl.searchParams.set('redirect_uri', DOTS_REDIRECT);
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', 'xyz-state');

    const authRes = await fetch(authUrl.toString(), { redirect: 'manual' });
    expect(authRes.status).toBe(302);
    const loc = new URL(authRes.headers.get('location')!);
    expect(loc.searchParams.get('state')).toBe('xyz-state');
    const code = loc.searchParams.get('code')!;
    expect(code).toBeTruthy();

    // Wrong verifier must fail (and consume the single-use code!)
    const badTok = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'openai-dots-client',
        redirect_uri: DOTS_REDIRECT,
        code,
        code_verifier: 'wrong-verifier',
      }),
    });
    expect(badTok.status).toBe(400);

    // Issue fresh code and exchange with valid verifier
    const authRes2 = await fetch(authUrl.toString(), { redirect: 'manual' });
    const code2 = new URL(authRes2.headers.get('location')!).searchParams.get('code')!;
    const tokRes = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'openai-dots-client',
        redirect_uri: DOTS_REDIRECT,
        code: code2,
        code_verifier: verifier,
      }),
    });
    expect(tokRes.status).toBe(200);
    const tokJson = await tokRes.json() as { access_token: string; token_type: string };
    expect(tokJson.token_type).toBe('Bearer');
    const dotsToken = tokJson.access_token;

    // 2. Connect 3 heterogeneous agents concurrently over Streamable HTTP MCP!
    const duet = await connectMcpAgent(DUET_TOKEN, 'claude-duet-client');
    const manus = await connectMcpAgent(MANUS_TOKEN, 'manus-v2-client');
    const dots = await connectMcpAgent(dotsToken, 'openai-dots-client');

    try {
      // Verify all 10 Engram tools + plugged-in hub_whoami tool are exposed
      const toolList = await duet.client.listTools();
      const toolNames = toolList.tools.map(t => t.name);
      expect(toolNames).toContain('engram_context_brief');
      expect(toolNames).toContain('engram_handoff_pack');
      expect(toolNames).toContain('engram_pin_rule');
      expect(toolNames).toContain('mutate_state');
      expect(toolNames).toContain('get_context');
      expect(toolNames).toContain('hub_whoami');

      // Verify session isolation: manus cannot hijack duet's Mcp-Session-Id
      const hijackRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${MANUS_TOKEN}`,
          'mcp-session-id': duet.transport.sessionId!,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
      });
      expect(hijackRes.status).toBe(403);

      // Lead (claude-duet) pins an invariant global rule
      const pinRes = await duet.client.callTool({
        name: 'engram_pin_rule',
        arguments: {
          name: 'Zero Downtime Migrations',
          summary: 'Never drop columns or auto-run VACUUM on live engram.db',
          scope: 'global',
          idempotency_key: 'pin-rule-1',
        },
      });
      expect(pinRes.isError).toBeFalsy();

      // Coder (manus-v2) tries to pin a global rule -> denied by PolicyHook!
      const deniedPin = await manus.client.callTool({
        name: 'engram_pin_rule',
        arguments: {
          name: 'Rogue Rule',
          summary: 'Unauthorized global write',
          scope: 'global',
        },
      });
      expect(deniedPin.isError).toBe(true);
      const deniedText = (deniedPin.content as Array<{ text: string }>)[0]!.text;
      expect(deniedText).toContain('SCOPE_DENIED');

      // Lead mutates project state with idempotency_key; retry replays identically
      const m1 = await duet.client.callTool({
        name: 'mutate_state',
        arguments: {
          operations: [{
            op: 'create',
            type: 'decision',
            name: 'Dual Transport MCP',
            summary: 'Keep stdio for local CLI and add Streamable HTTP /mcp for cloud agents',
          }],
          task_id: 'task-v2',
          idempotency_key: 'mut-v2-001',
        },
      });
      const m1Json = JSON.parse((m1.content as Array<{ text: string }>)[0]!.text);
      expect(m1Json.results).toHaveLength(1);
      expect(m1Json.idempotent_replay).toBeUndefined();

      const m1Retry = await duet.client.callTool({
        name: 'mutate_state',
        arguments: {
          operations: [{
            op: 'create',
            type: 'decision',
            name: 'Dual Transport MCP',
            summary: 'Keep stdio for local CLI and add Streamable HTTP /mcp for cloud agents',
          }],
          task_id: 'task-v2',
          idempotency_key: 'mut-v2-001',
        },
      });
      const m1RetryJson = JSON.parse((m1Retry.content as Array<{ text: string }>)[0]!.text);
      expect(m1RetryJson.idempotent_replay).toBe(true);
      expect(m1RetryJson.results[0].node_id).toBe(m1Json.results[0].node_id);

      // Reusing the same idempotency_key with a DIFFERENT payload must be rejected
      const m1Conflict = await duet.client.callTool({
        name: 'mutate_state',
        arguments: {
          operations: [{
            op: 'create',
            type: 'decision',
            name: 'Dual Transport MCP',
            summary: 'Different payload with same key',
          }],
          task_id: 'task-v2',
          idempotency_key: 'mut-v2-001',
        },
      });
      expect(m1Conflict.isError).toBe(true);
      expect((m1Conflict.content as Array<{ text: string }>)[0]!.text).toContain('IDEMPOTENCY_CONFLICT');

      // Coder (manus-v2) writes a handoff packet to project:agent-hub
      const hoWrite = await manus.client.callTool({
        name: 'engram_handoff_pack',
        arguments: {
          mode: 'write',
          task_id: 'task-v2',
          status: 'review',
          to_role: 'researcher',
          summary: 'Finished Remote MCP transport & unit tests',
          artifacts: ['src/api/mcp-transport.ts'],
          open_issues: ['Verify OAuth 2.1 metadata with Dots'],
          idempotency_key: 'ho-v2-001',
        },
      });
      expect(hoWrite.isError).toBeFalsy();

      // Researcher (openai-dot via OAuth 2.1) calls engram_context_brief in one shot
      const briefRes = await dots.client.callTool({
        name: 'engram_context_brief',
        arguments: { project: 'agent-hub', task_id: 'task-v2', max_tokens: 1500 },
      });
      expect(briefRes.isError).toBeFalsy();
      const briefText = (briefRes.content as Array<{ text: string }>)[0]!.text;
      expect(briefText).toContain('Zero Downtime Migrations');
      expect(briefText).toContain('Dual Transport MCP');
      expect(briefText).toContain('Finished Remote MCP transport & unit tests');
      expect(briefText).toContain('manus-v2 (coder) -> researcher');

      // Check plugged-in hub_whoami returns OAuth caller's identity
      const whoRes = await dots.client.callTool({
        name: 'hub_whoami',
        arguments: { echo: 'hello' },
      });
      const whoJson = JSON.parse((whoRes.content as Array<{ text: string }>)[0]!.text);
      expect(whoJson.caller.agentId).toBe('openai-dot');
      expect(whoJson.caller.role).toBe('researcher');

      // Verify usage_log recorded distinct agent_ids for all 3 agents!
      const agents = core.usageLog.byAgent(0);
      const agentIds = agents.map(a => a.agent_id).sort();
      expect(agentIds).toEqual(['claude-duet', 'manus-v2', 'openai-dot']);
    } finally {
      await Promise.allSettled([
        duet.transport.terminateSession().catch(() => {}),
        manus.transport.terminateSession().catch(() => {}),
        dots.transport.terminateSession().catch(() => {}),
        duet.client.close(),
        manus.client.close(),
        dots.client.close(),
      ]);
    }
  });

  it('supports Phase 4 REST write, handoff, brief, pin-rule, and usage endpoints with PolicyHook', async () => {
    // 1. POST /api/mutate as claude-duet
    const mutRes = await fetch(`${baseUrl}/api/mutate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${DUET_TOKEN}`,
      },
      body: JSON.stringify({
        operations: [{ op: 'create', type: 'project', name: 'Agent Hub', summary: 'Shared memory core' }],
        task_id: 'rest-task-1',
        idempotency_key: 'rest-mut-1',
      }),
    });
    expect(mutRes.status).toBe(200);
    const mutJson = await mutRes.json() as { results: Array<{ node_id: string }> };
    const nodeId = mutJson.results[0]!.node_id;
    expect(core.stateTree.getNode(nodeId)?.source_agent).toBe('claude-duet');

    // 2. POST /api/mutate denied on unauthorized scope for manus-v2
    const deniedMut = await fetch(`${baseUrl}/api/mutate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${MANUS_TOKEN}`,
      },
      body: JSON.stringify({
        namespace: 'global',
        op: 'create',
        type: 'fact',
        name: 'Forbidden',
      }),
    });
    expect(deniedMut.status).toBe(403);
    const deniedJson = await deniedMut.json() as { error: string };
    expect(deniedJson.error).toBe('SCOPE_DENIED');

    // 3. POST /api/handoff & GET /api/handoff/:taskId
    const hoRes = await fetch(`${baseUrl}/api/handoff`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${MANUS_TOKEN}`,
      },
      body: JSON.stringify({
        task_id: 'rest-task-1',
        status: 'handoff',
        to_role: 'lead',
        summary: 'REST write API ready',
        artifacts: ['src/api/index.ts'],
      }),
    });
    expect(hoRes.status).toBe(201);

    const getHo = await fetch(`${baseUrl}/api/handoff/rest-task-1`, {
      headers: { authorization: `Bearer ${DUET_TOKEN}` },
    });
    expect(getHo.status).toBe(200);
    const getHoJson = await getHo.json() as { latest: { from_agent: string; summary: string } };
    expect(getHoJson.latest.from_agent).toBe('manus-v2');
    expect(getHoJson.latest.summary).toBe('REST write API ready');

    // 4. POST /api/pin-rule + POST /api/brief + GET /api/usage
    const pinRes = await fetch(`${baseUrl}/api/pin-rule`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${DUET_TOKEN}`,
      },
      body: JSON.stringify({ name: 'REST Rule', summary: 'Validate all payloads with Zod', scope: 'global' }),
    });
    expect(pinRes.status).toBe(200);

    const briefRes = await fetch(`${baseUrl}/api/brief`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${DUET_TOKEN}`,
      },
      body: JSON.stringify({ project: 'agent-hub', task_id: 'rest-task-1' }),
    });
    expect(briefRes.status).toBe(200);
    const briefJson = await briefRes.json() as { brief: string };
    expect(briefJson.brief).toContain('REST Rule');
    expect(briefJson.brief).toContain('REST write API ready');

    const usageRes = await fetch(`${baseUrl}/api/usage`, {
      headers: { authorization: `Bearer ${DUET_TOKEN}` },
    });
    expect(usageRes.status).toBe(200);

    // 5. Verify tokens.yaml disk parsing works
    const yamlPath = path.join(tmpDir, 'tokens.yaml');
    fs.writeFileSync(yamlPath, [
      'tokens:',
      '  - token: "eng_yaml_test"',
      '    agent_id: "yaml-agent"',
      '    role: "coder"',
      '    read_scopes: ["global", "project:agent-hub"]',
      '    write_scopes: ["project:agent-hub"]',
    ].join('\n'));
    fs.chmodSync(yamlPath, 0o600);
    const loaded = loadTokensFile(yamlPath);
    expect(loaded.tokens).toHaveLength(1);
    expect(loaded.tokens[0]!.agent_id).toBe('yaml-agent');
  });
});
