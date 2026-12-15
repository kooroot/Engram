import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as engram from '../../src/public.js';
import { writeEnvFile } from '../../src/cli/onboard.js';
import { checkMemoryHealth, checkRemoteAuth } from '../../src/cli/doctor.js';

let dir: string;
const cores: engram.EngramCore[] = [];
const keys = ['ENGRAM_NO_ENV_FILE', 'ENGRAM_API_TOKEN', 'ENGRAM_NAMESPACE', 'ENGRAM_NAMESPACE_ALLOWLIST', 'ENGRAM_TOKENS_FILE'] as const;
const original = new Map<string, string | undefined>();
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-health-'));
  for (const key of keys) {
    original.set(key, process.env[key]);
    delete process.env[key];
  }
});
afterEach(async () => {
  for (const c of cores.splice(0)) await c.closeAsync();
  fs.rmSync(dir, { recursive: true, force: true });
  for (const key of keys) {
    const previous = original.get(key);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});
function open(dataDir = dir) {
  const c = engram.createEngramCore({ dataDir });
  cores.push(c);
  return c;
}

describe('library and doctor', () => {
  it('enforces per-directory file auth without leaking it to another library instance', async () => {
    const file = path.join(dir, 'engram.env');
    fs.writeFileSync(file, 'export ENGRAM_API_TOKEN=isolated-token\nENGRAM_NAMESPACE=project:app\n');
    fs.chmodSync(file, 0o644);
    const core = open();
    const app = engram.createApp(core, { tokensFile: false });
    expect((await app.request('/api/nodes')).status).toBe(401);
    expect((await app.request('/api/nodes', { headers: { authorization: 'Bearer isolated-token' } })).status).toBe(200);
    expect(core.config.namespace).toBe('project:app');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(process.env.ENGRAM_API_TOKEN).toBeUndefined();
    expect((await engram.createApp(open(path.join(dir, 'other')), { tokensFile: false }).request('/api/nodes')).status).toBe(200);
    expect(typeof engram.autoLoadEngramEnv).toBe('function');
    expect(typeof engram.loadEnvFile).toBe('function');
  });

  it('enforces the configured namespace list equally on HTTP MCP and REST including explicit reads', async () => {
    fs.writeFileSync(path.join(dir, 'engram.env'), 'ENGRAM_NAMESPACE_ALLOWLIST=project:hub\n');
    const core = open();
    core.forNamespace('project:hub').stateTree.mutate([{ op: 'create', name: 'visible', type: 'fact' }]);
    core.forNamespace('project:other').stateTree.mutate([{ op: 'create', name: 'outside', type: 'fact' }]);
    for (const token of ['', 'local-token']) {
      const app = engram.createApp(core, { tokensFile: false, authTokens: token, rateLimit: false });
      const headers = {
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      };
      const call = async (ns: string, args: object, name = 'query_engram') => {
        const res = await app.request('/mcp', {
          method: 'POST', headers: { ...headers, 'x-engram-namespace': ns },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
        expect(res.status).toBe(200);
        return (await res.json() as { result: { content: { text: string }[] } }).result.content[0].text;
      };
      expect(await call('project:hub', { node_type: 'fact' })).toContain('visible');
      expect(await call('project:other', { node_type: 'fact' })).toContain('SCOPE_DENIED');
      expect(await call('project:hub', { node_type: 'fact', read_scopes: ['*'] })).toContain('SCOPE_DENIED');
      expect(await call('project:other', { op: 'create', name: 'blocked', type: 'fact' }, 'mutate_state')).toContain('SCOPE_DENIED');
      const res = await app.request('/api/context?namespace=project:hub', {
        method: 'POST', headers, body: JSON.stringify({ topic: 'outside', read_scopes: ['project:*'] }),
      });
      expect(res.status).toBe(403);
    }
    expect(core.forNamespace('project:other').stateTree.getNodeByName('blocked')).toBeNull();
  });

  it('preserves file credentials when onboarding again and respects explicit environment overrides', async () => {
    const dataDir = path.join(dir, "team's $memory folder");
    fs.mkdirSync(dataDir);
    const file = path.join(dataDir, 'engram.env');
    fs.writeFileSync(file, '# unmanaged\nexport ENGRAM_API_TOKEN=unchanged\nENGRAM_NAMESPACE=old\n');
    fs.chmodSync(file, 0o644);
    const answers = { dataDir, namespace: 'project:app', provider: 'none' as const, installClients: [] };
    writeEnvFile(answers);
    const saved = fs.readFileSync(file, 'utf8');
    writeEnvFile(answers);
    expect(fs.readFileSync(file, 'utf8')).toBe(saved);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const c = open(dataDir);
    expect(c.config.namespace).toBe('project:app');
    expect((await engram.createApp(c, { tokensFile: false }).request('/api/status')).status).toBe(401);
    process.env.ENGRAM_API_TOKEN = 'override';
    const app = engram.createApp(c, { tokensFile: false });
    const req = (token: string) => app.request('/api/status', { headers: { authorization: 'Bearer ' + token } });
    expect((await req('unchanged')).status).toBe(403);
    expect((await req('override')).status).toBe(200);
    delete process.env.ENGRAM_API_TOKEN;
    process.env.ENGRAM_NO_ENV_FILE = '1';
    expect((await engram.createApp(c, { tokensFile: false }).request('/api/status')).status).toBe(200);
  });

  it('checks unsealed content without initializing the DB or accepting damaged history', async () => {
    const c = open();
    c.eventLog.append({ type: 'system', source: 'system', content: { a: 1 } });
    c.db.exec('DROP TABLE event_heads');
    expect(checkMemoryHealth(c.config).status).toBe('warn');
    expect(c.db.prepare("SELECT name FROM sqlite_schema WHERE name='event_heads'").get()).toBeUndefined();
    c.db.exec("DROP TRIGGER events_immutable_update; UPDATE events SET content = '{}'");
    expect(checkMemoryHealth(c.config).status).toBe('fail');
    expect(() => open()).toThrow(/checksum/i);
  });

  it('checks main and vector migration manifests independently and verifies every event chain', () => {
    const c = open();
    c.forNamespace('project:other').eventLog.append({ type: 'system', source: 'system', content: { ok: true } });
    expect(checkMemoryHealth(c.config).status).toBe('ok');
    c.vecDb.db.exec("DELETE FROM _migrations WHERE name LIKE '006%'");
    expect(checkMemoryHealth(c.config).detail).toMatch(/vector.*006/i);
    c.vecDb.db.exec("INSERT INTO _migrations(name) VALUES ('006_add_vector_namespaces.sql')");
    c.db.exec("DROP TRIGGER events_immutable_update; UPDATE events SET content = '{}'");
    expect(checkMemoryHealth(c.config).status).toBe('fail');
    expect(checkMemoryHealth(c.config).detail).toContain('project:other');
  });

  it('preserves unrelated files in shared directories and rejects database name collisions', () => {
    for (const filename of ['engram.db-wal', 'ENGRAM.ENV', 'tokens.yaml', '../db']) {
      expect(() => engram.loadConfig({ dataDir: dir, vecDbFilename: filename })).toThrow(/filename/i);
    }
    expect(() => engram.loadConfig({ dataDir: dir, vecDbFilename: 'ENGRAM.DB' })).toThrow(/differ/i);
    fs.chmodSync(dir, 0o755);
    const other = path.join(dir, 'other');
    fs.writeFileSync(other, 'unrelated file');
    fs.chmodSync(other, 0o644);
    const db = path.join(dir, 'engram.db');
    for (const link of [fs.linkSync, fs.symlinkSync]) {
      link(other, db);
      expect(() => open()).toThrow(/regular/i);
      expect(fs.statSync(other).mode & 0o777).toBe(0o644);
      expect(fs.readFileSync(other, 'utf8')).toBe('unrelated file');
      fs.unlinkSync(db);
    }
    open();
    expect(fs.statSync(dir).mode & 0o777).toBe(0o755);
    expect(fs.statSync(db).mode & 0o777).toBe(0o600);
  });

  it('treats unsafe token permissions as a failure in doctor and serve', async () => {
    const p = path.join(dir, 'tokens.yaml');
    fs.writeFileSync(p, 'tokens:\n  - token: test\n    agent_id: test\n');
    fs.chmodSync(p, 0o644);
    expect((await checkRemoteAuth(dir)).find(r => r.label === 'tokens.yaml')?.status).toBe('fail');
    expect(() => engram.createApp(open(), { tokensFile: p })).toThrow(/chmod 600/);
  });
});
