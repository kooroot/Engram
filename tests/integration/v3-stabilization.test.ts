import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../src/api/index.js';
import { createBackup } from '../../src/cli/backup.js';
import { renderMetrics } from '../../src/metrics.js';
import {
  createEngramCore,
  importBundle,
  type EngramCore,
  type ExportBundle,
} from '../../src/service.js';

let dir: string;
const cores: EngramCore[] = [];

function open(namespace = 'default', dataDir = dir): EngramCore {
  const core = createEngramCore({ dataDir, namespace }, { disableAutoEmbed: true });
  cores.push(core);
  return core;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-v3-stable-'));
});

afterEach(async () => {
  for (const core of cores.splice(0)) await core.closeAsync();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('v3 release stabilization', () => {
  it('fails closed for empty, misspelled, and loosely-permissioned token files', async () => {
    const core = open();
    const tokenPath = path.join(dir, 'tokens.yaml');

    fs.writeFileSync(tokenPath, 'tokens: []\noauth_clients: []\n', { mode: 0o600 });
    expect(() => createApp(core, { tokensFile: tokenPath, rateLimit: false })).toThrow(/at least one token/i);

    fs.writeFileSync(tokenPath, 'toknes: []\n', { mode: 0o600 });
    expect(() => createApp(core, { tokensFile: tokenPath, rateLimit: false })).toThrow(/unrecognized|at least one/i);

    fs.writeFileSync(tokenPath, [
      'tokens:',
      '  - token: secret',
      '    agent_id: release-test',
      'oauth_clients: []',
      '',
    ].join('\n'), { mode: 0o600 });
    fs.chmodSync(tokenPath, 0o644);
    expect(() => createApp(core, { tokensFile: tokenPath, rateLimit: false })).toThrow(/chmod 600/i);

    fs.chmodSync(tokenPath, 0o600);
    expect(() => createApp(core, { tokensFile: tokenPath, rateLimit: false })).not.toThrow();
  });

  it('requires wildcard read scope for metrics and throttles invalid bearer tokens', async () => {
    const core = open('project:alpha');
    const app = createApp(core, {
      tokensConfig: {
        tokens: [
          {
            token: 'project-reader', agent_id: 'reader', default_namespace: 'project:alpha',
            read_scopes: ['project:alpha'], write_scopes: [],
          },
          {
            token: 'operator', agent_id: 'operator', default_namespace: 'project:alpha',
            read_scopes: ['*'], write_scopes: [],
          },
        ],
        oauth_clients: [],
      },
      rateLimit: { burst: 2, refillPerSecond: 0.001, idleTimeoutMs: 60_000 },
    });

    const scoped = await app.request('http://127.0.0.1/api/metrics', {
      headers: { authorization: 'Bearer project-reader' },
    });
    expect(scoped.status).toBe(403);
    const wildcard = await app.request('http://127.0.0.1/api/metrics', {
      headers: { authorization: 'Bearer operator' },
    });
    expect(wildcard.status).toBe(200);

    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      statuses.push((await app.request('http://127.0.0.1/api/status', {
        headers: { authorization: `Bearer invalid-${i}` },
      })).status);
    }
    expect(statuses.slice(0, 2)).toEqual([403, 403]);
    expect(statuses.slice(2)).toEqual([429, 429]);
  });

  it('collapses arbitrary request paths into a bounded metric label', async () => {
    const core = open();
    const app = createApp(core, { rateLimit: false });
    for (let i = 0; i < 100; i++) {
      await app.request(`http://127.0.0.1/api/random-${i}/extra/${i}`);
    }
    const output = renderMetrics();
    expect(output).toContain('path="/api/:unmatched"');
    expect(output).not.toContain('/api/random-99');
  });

  it('uses prefix wildcard scopes for actual node reads', () => {
    const root = open('global');
    root.forNamespace('project:alpha').stateTree.mutate([
      { op: 'create', type: 'fact', name: 'Alpha memory' },
    ]);
    root.forNamespace('project:beta').stateTree.mutate([
      { op: 'create', type: 'fact', name: 'Beta memory' },
    ]);
    root.forNamespace('team:secret').stateTree.mutate([
      { op: 'create', type: 'fact', name: 'Secret memory' },
    ]);

    const names = root.stateTree.getNodesByTypeInScopes('fact', ['project:*'], 20)
      .map(node => node.name).sort();
    expect(names).toEqual(['Alpha memory', 'Beta memory']);
  });

  it('invalidates a cached context after another process commits', () => {
    const first = open('project:cache');
    const second = open('project:cache');
    first.cache.setContext('topic', 'stale', [], ['project:cache']);
    expect(first.cache.getContext('topic')).toBe('stale');

    second.stateTree.mutate([{ op: 'create', type: 'fact', name: 'Cross-process write' }]);
    expect(first.cache.getContext('topic')).toBeNull();
  });

  it('refuses unknown migrations and malformed import bundles', async () => {
    const core = open();
    core.db.prepare("INSERT INTO _migrations (name) VALUES ('999_future.sql')").run();
    await core.closeAsync();
    cores.splice(cores.indexOf(core), 1);
    expect(() => createEngramCore({ dataDir: dir }, { disableAutoEmbed: true }))
      .toThrow(/unknown migrations/i);

    const clean = open('default', path.join(dir, 'clean'));
    expect(() => importBundle(clean, {
      version: 1,
      namespace: 'default',
      exported_at: new Date().toISOString(),
      nodes: [{ id: '', name: 'broken' }],
      edges: [], events: [], history: [],
    } as unknown as ExportBundle)).toThrow(/Invalid export bundle/i);
  });

  it('tightens an existing backup directory and files', () => {
    const core = open();
    const backupRoot = path.join(dir, 'backups');
    fs.mkdirSync(backupRoot, { mode: 0o755 });
    const oldBackup = path.join(backupRoot, 'old-backup');
    fs.mkdirSync(oldBackup, { mode: 0o755 });
    fs.writeFileSync(path.join(oldBackup, 'engram.db'), 'old', { mode: 0o644 });
    core.stateTree.mutate([{ op: 'create', type: 'fact', name: 'Private memory' }]);
    const backup = createBackup(core, { silent: true });

    expect(fs.statSync(backupRoot).mode & 0o777).toBe(0o700);
    expect(fs.statSync(backup.path).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(backup.path, core.config.dbFilename)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(oldBackup).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(oldBackup, 'engram.db')).mode & 0o777).toBe(0o600);

    const exposedDataDir = path.join(dir, 'exposed-data');
    fs.mkdirSync(exposedDataDir, { mode: 0o755 });
    open('default', exposedDataDir);
    expect(fs.statSync(exposedDataDir).mode & 0o777).toBe(0o700);
  });

  it('never combines dynamic registration with auto approval and ignores persisted DCR clients when disabled', async () => {
    const core = open();
    expect(() => createApp(core, {
      oauthDynamicRegistration: true,
      oauthAutoApprove: true,
      rateLimit: false,
    })).toThrow(/cannot be combined/i);

    const enabled = createApp(core, {
      oauthDynamicRegistration: true,
      oauthApprovalSecret: 'operator-secret',
      rateLimit: false,
    });
    const registered = await enabled.request('http://127.0.0.1/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'temporary', redirect_uris: ['https://client.example/cb'] }),
    });
    expect(registered.status).toBe(201);
    const { client_id } = await registered.json() as { client_id: string };

    const disabled = createApp(core, { oauthDynamicRegistration: false, rateLimit: false });
    const authorize = await disabled.request(
      `http://127.0.0.1/authorize?response_type=code&client_id=${client_id}`
      + '&redirect_uri=https%3A%2F%2Fclient.example%2Fcb&code_challenge=x&code_challenge_method=S256',
    );
    expect(authorize.status).toBe(400);
  });
});
