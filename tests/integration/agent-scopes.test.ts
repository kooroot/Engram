import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { get } from 'node:http';
import { createApp, type ApiOptions } from '../../src/api/index.js';
import { createEngramCore, runMaintenanceCycle, type EngramCore } from '../../src/service.js';

let dir: string;
let core: EngramCore;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-scopes-'));
  core = createEngramCore({ dataDir: dir, namespace: 'default' });
  for (const ns of ['default', 'project:hub', 'project:other', 'team:blue', 'Project:upper', 'global']) {
    const view = core.forNamespace(ns);
    view.stateTree.mutate([{ op: 'create', type: 'decision', name: 'Test ' + ns, summary: 'MARKER-' + ns }]);
    view.handoffStore.write({ namespace: ns, task_id: 'same-task', summary: 'MARKER-' + ns, from_agent: 'agent' });
  }
});
afterEach(async () => {
  await core.closeAsync();
  fs.rmSync(dir, { recursive: true, force: true });
});

function remote(options: ApiOptions, namespace = 'project:hub', token?: string) {
  const app = createApp(core, { tokensFile: false, rateLimit: false, ...options });
  return async (name: string, args: Record<string, unknown> = {}) => {
    const res = await app.request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'x-engram-namespace': namespace,
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    const payload = await res.json() as { result: { content: { text: string }[] } };
    return payload.result.content[0].text;
  };
}

describe('request scope is independent of read permission', () => {
  for (const token of [undefined, 'api-token']) {
    it('keeps ' + (token ? 'bearer' : 'anonymous') + ' MCP reads and writes in the same namespace', async () => {
      const call = remote({ authTokens: token }, 'project:hub', token);
      const reads = [
        await call('query_engram', { node_type: 'decision' }),
        await call('get_context', { topic: 'Test' }),
        await call('engram_context_brief'),
        await call('engram_handoff_pack', { mode: 'read', task_id: 'same-task' }),
      ];
      for (const text of reads) {
        expect(text).toContain('MARKER-project:hub');
        expect(text).not.toMatch(/MARKER-(default|team|project:other|global|Project)/);
      }
      const id = JSON.parse(reads[0]).nodes[0].id;
      const change = JSON.parse(await call('mutate_state', { op: 'update', node_id: id, summary: 'updated' }));
      expect(change.namespace).toBe('project:hub');
      expect(core.forNamespace('project:hub').stateTree.getNode(id)?.summary).toBe('updated');
      expect(JSON.parse(await call('query_engram', { node_type: 'decision', read_scopes: ['*'] })).nodes).toHaveLength(6);
    });
  }
  it('keeps CLI serve reads and updates in the requested namespace and enforces the advertised Host port', async () => {
    const entry = path.resolve(import.meta.dirname, '../../dist/index.js');
    for (const token of ['', 'file-bearer']) {
      if (token) fs.writeFileSync(path.join(dir, 'engram.env'), 'ENGRAM_API_TOKEN=' + token + '\n', { mode: 0o600 });
      const child = spawn(process.execPath, [entry, 'serve', '--port', '0', '--allowed-hosts', '192.168.1.5:3333'], {
        env: { PATH: '/usr/bin:/bin', HOME: dir, ENGRAM_DATA_DIR: dir, ENGRAM_EMBEDDING_PROVIDER: 'none', ENGRAM_LOG_LEVEL: 'error' },
      });
      const exited = once(child, 'exit');
      const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
      let error = '';
      child.stderr.on('data', data => { error += data; });
      try {
        let banner = '';
        for await (const chunk of child.stdout) {
          banner += chunk;
          if (banner.includes('\n')) break;
        }
        const url = banner.match(/http:\/\/127\.0\.0\.1:[1-9]\d*/)?.[0];
        expect(url, error + banner).toBeTruthy();
        const health = (host: string) => new Promise<number | undefined>((resolve, reject) => {
          get(url + '/api/health', { headers: { host } }, res => {
            res.resume();
            resolve(res.statusCode);
          }).on('error', reject);
        });
        expect(await health('192.168.1.5:3333')).toBe(200);
        expect(await health('192.168.1.5:3334')).toBe(403);
        if (token) expect((await fetch(url + '/api/nodes')).status).toBe(401);
        const call = async (name: string, args: Record<string, unknown>) => {
          const res = await fetch(url + '/mcp', {
            method: 'POST',
            headers: {
              'content-type': 'application/json', accept: 'application/json, text/event-stream',
              'x-engram-namespace': 'project:hub', ...(token ? { authorization: 'Bearer ' + token } : {}),
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
          });
          expect(res.status).toBe(200);
          const payload = await res.json() as { result: { content: { text: string }[] } };
          return payload.result.content[0].text;
        };
        const query = await call('query_engram', { node_type: 'decision' });
        for (const read of [query, await call('get_context', { topic: 'Test' }), await call('engram_context_brief', {})]) {
          expect(read).toContain('MARKER-project:hub');
          expect(read).not.toMatch(/MARKER-(default|team|project:other|global|Project)/);
        }
        const node = JSON.parse(query).nodes[0];
        const response = JSON.parse(await call('mutate_state', {
          op: 'update', node_id: node.id, expected_version: node.version, set: { changed: true },
        }));
        expect(response.namespace).toBe('project:hub');
        expect(response.results[0].version).toBe(node.version + 1);
      } finally {
        child.kill();
        await exited;
        clearTimeout(timer);
      }
    }
  }, 35_000);

  it('reselects the namespace on every request in one live MCP session', async () => {
    const app = createApp(core, { tokensFile: false, authTokens: 'api-token', rateLimit: false });
    const url = 'http://127.0.0.1/mcp';
    const headers = {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: 'Bearer api-token',
    };
    const init = await app.request(url, {
      method: 'POST', headers: { ...headers, 'x-engram-namespace': 'team:blue' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'scope-test', version: '1' },
      } }),
    });
    const session = init.headers.get('mcp-session-id');
    expect(session).toBeTruthy();
    const current = { ...headers, 'mcp-session-id': session! };
    try {
      await Promise.all(['project:hub', 'project:other', 'default'].map(async (ns, i) => {
        const res = await app.request(url, {
          method: 'POST', headers: { ...current, ...(ns === 'default' ? {} : { 'x-engram-namespace': ns }) },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2 + i, method: 'tools/call',
            params: { name: 'query_engram', arguments: { node_type: 'decision' } } }),
        });
        expect(res.status).toBe(200);
        const payload = await res.json() as { result: { content: { text: string }[] } };
        const { nodes } = JSON.parse(payload.result.content[0].text);
        expect(nodes.map((n: { namespace: string }) => n.namespace)).toEqual([ns]);
      }));
    } finally {
      await app.request(url, { method: 'DELETE', headers: current });
    }
  });
  it('matches explicit prefix grants exactly, including case, and rejects other headers', async () => {
    const options = { tokensConfig: { tokens: [{
      agent_id: 'reader', token: 'reader-token', default_namespace: 'project:hub',
      read_scopes: ['project:*'], write_scopes: [],
    }], oauth_clients: [] } };
    const call = remote(options, 'project:hub', 'reader-token');
    const results = JSON.parse(await call('query_engram', { node_type: 'decision', read_scopes: ['project:*'] }));
    expect(results.nodes).toHaveLength(2);
    const denied = remote(options, 'team:blue', 'reader-token');
    expect(await denied('query_engram', { node_type: 'decision' })).toContain('SCOPE_DENIED');
  });
  it('retrieves the selected project and its own decisions from a shared default graph', async () => {
    const projects = Array.from({ length: 15 }, (_, i) => 'App' + String(i).padStart(2, '0'));
    for (const project of projects) {
      const [p, d] = core.stateTree.mutate([
        { op: 'create', type: 'project', name: project, summary: 'status ' + project },
        { op: 'create', type: 'decision', name: 'choice ' + project, summary: 'decided ' + project },
      ]).results;
      core.stateTree.link([{ op: 'create', source_id: d!.node_id, target_id: p!.node_id, predicate: 'decided_in' }]);
    }
    const call = remote({ tokensConfig: { tokens: [{
      agent_id: 'local-reader', token: 'reader', default_namespace: 'default', read_scopes: ['default'], write_scopes: [],
    }], oauth_clients: [] } }, 'default', 'reader');
    for (const project of projects) {
      for (const args of [{ project }, { project, read_scopes: ['default'] }]) {
        const brief = await call('engram_context_brief', args);
        expect(brief).toContain('status ' + project);
        expect(brief).toContain('decided ' + project);
        expect(brief.match(/decided App/g)).toHaveLength(1);
        expect(brief).not.toContain('MARKER-');
      }
    }
    const empty = await call('engram_context_brief', { project: 'missing', read_scopes: ['default'] });
    expect(empty).not.toMatch(/decided App|status App|MARKER-/);
    expect(await call('engram_context_brief', { project: 'project:hub' })).toContain('SCOPE_DENIED');
  });

  it('selects by ID when names collide and retains decisions behind many high-ranked facts', async () => {
    const tree = core.stateTree;
    const [first, second, decision] = tree.mutate([
      { op: 'create', type: 'project', name: 'One', summary: 'first workspace' },
      { op: 'create', type: 'project', name: 'Two', summary: 'second workspace', properties: { cwd: dir } },
      { op: 'create', type: 'decision', name: 'keep decision', summary: 'must stay visible' },
    ]).results;
    core.db.prepare("UPDATE nodes SET name='One' WHERE id=?").run(second!.node_id);
    tree.link([{ op: 'create', source_id: decision!.node_id, target_id: second!.node_id, predicate: 'decided_in', confidence: 0.5 }]);
    const facts = tree.mutate(Array.from({ length: 90 }, (_, i) => ({ op: 'create' as const, name: 'fact ' + i, type: 'fact' })));
    tree.link(facts.results.map(f => ({ op: 'create', source_id: f.node_id, target_id: second!.node_id, predicate: 'in' })));
    expect(tree.getProjectByCwd(dir)?.id).toBe(second!.node_id);
    const call = remote({}, 'default');
    const brief = await call('engram_context_brief', { project: second!.node_id });
    expect(brief).toContain('second workspace');
    expect(brief).toContain('must stay visible');
    expect(brief).not.toContain('first workspace');
    const other = await call('engram_context_brief', { project: first!.node_id });
    expect(other).not.toMatch(/must stay visible|second workspace/);
  });

  it('reserves room for the project and a decision even with long rules, preferences and handoffs', async () => {
    const [p, d] = core.stateTree.mutate([
      { op: 'create', type: 'project', name: 'Priority', summary: 'project body ' + '일'.repeat(4500) },
      { op: 'create', type: 'decision', name: 'Choice', summary: 'decision body ' + '결'.repeat(1900) },
      { op: 'create', type: 'rule', name: 'Important', summary: 'rule text ' + 'r'.repeat(1800) },
      ...Array.from({ length: 15 }, (_, i) => ({
        op: 'create' as const, type: 'preference', name: 'preference ' + i, summary: 'p'.repeat(500),
      })),
    ]).results;
    core.stateTree.link([{ op: 'create', source_id: d!.node_id, target_id: p!.node_id, predicate: 'decided_in' }]);
    core.handoffStore.write({ namespace: 'default', task_id: 'same-task', summary: 'handoff text ' + 'h'.repeat(3000), from_agent: 'agent' });
    const call = remote({}, 'default');
    const brief = await call('engram_context_brief', { project: 'Priority', task_id: 'same-task', max_tokens: 1000 });
    expect(brief.length).toBeLessThanOrEqual(3300);
    for (const text of ['rule text', 'handoff text', 'project body', 'decision body']) expect(brief).toContain(text);
  });

  it('rejects stale conditional edits atomically and returns the same conflict over MCP and HTTP', async () => {
    const call = remote({});
    const node = core.forNamespace('project:hub').stateTree.getNodesByType('decision', 1)[0]!;
    const write = { op: 'update', node_id: node.id, expected_version: node.version, summary: 'current' };
    const res = JSON.parse(await call('mutate_state', write));
    expect(res.results[0].version).toBe(node.version + 1);
    const conflict = JSON.parse(await call('mutate_state', { ...write, summary: 'outdated' }));
    expect(conflict.error).toBe('VERSION_CONFLICT');
    const api = createApp(core, { tokensFile: false, rateLimit: false });
    const batch = await api.request('/api/mutate', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-engram-namespace': 'project:hub' },
      body: JSON.stringify({ operations: [
        { op: 'create', type: 'fact', name: 'must roll back' },
        { op: 'delete', node_id: node.id, expected_version: node.version },
      ] }),
    });
    expect(batch.status).toBe(409);
    expect((await batch.json() as { error: string }).error).toBe('VERSION_CONFLICT');
    const tree = core.forNamespace('project:hub').stateTree;
    expect(tree.getNode(node.id)?.summary).toBe('current');
    expect(tree.getNodeByName('must roll back')).toBeNull();
  });

  it('filters stale vectors for a read-only search without modifying either store', async () => {
    await core.closeAsync();
    core = createEngramCore({ dataDir: dir, embedding: { provider: 'local', dimension: 1536 } }, { disableAutoEmbed: true });
    expect(core.vectorStore.isVecEnabled).toBe(true);
    const view = core.forNamespace('project:hub');
    const id = view.stateTree.getNodesByType('decision', 1)[0]!.id;
    const embedding = await core.embeddingProvider!.embed('read-only query');
    view.vectorStore.store({ source_type: 'node', source_id: id, text: 'archived text', embedding });
    core.db.prepare('UPDATE nodes SET archived = 1 WHERE id = ?').run(id);
    const call = remote({ tokensConfig: { tokens: [{
      agent_id: 'reader', token: 'reader', default_namespace: 'project:hub',
      read_scopes: ['project:hub'], write_scopes: [],
    }], oauth_clients: [] } }, 'project:hub', 'reader');
    const result = JSON.parse(await call('search_memory', { query: 'read-only query', min_similarity: 0 }));
    expect(result.results).toEqual([]);
    expect(view.vectorStore.getStoredEmbedText('node', id)).toBe('archived text');
    runMaintenanceCycle(view, true);
    expect(view.vectorStore.getStoredEmbedText('node', id)).toBe('archived text');
    runMaintenanceCycle(view);
    expect(view.vectorStore.getStoredEmbedText('node', id)).toBeNull();
  });

  it('distinguishes incompatible embedding dimensions from a missing extension', async () => {
    expect(core.vectorStore.isVecEnabled).toBe(true);
    await core.closeAsync();
    core = createEngramCore({ dataDir: dir, embedding: { provider: 'local', dimension: 32 } });
    const result = JSON.parse(await remote({})('search_memory', { query: 'test' }));
    expect(result.message).toMatch(/dimension/i);
    expect(result.message).toContain('1536');
    expect(result.message).toContain('32');
    expect(result.message).not.toMatch(/extension not available/i);
  });
  it('invalidates prefix-scoped caches after the creation of a new matching node', async () => {
    const call = remote({});
    const read = () => call('get_context', { topic: 'Test', read_scopes: ['project:*'] });
    expect(await read()).not.toContain('NEW');
    await call('mutate_state', { op: 'create', type: 'fact', name: 'Test NEW' });
    expect(await read()).toContain('NEW');
  });
});
