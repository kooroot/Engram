import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEngramCore, exportNamespace } from '../../src/service.js';
import { installHooks, managedHookPath } from '../../src/cli/hooks.js';
import { openDatabase } from '../../src/db/driver.js';

let dir: string;
const entry = path.resolve(import.meta.dirname, '../../dist/index.js');
const cli = (...args: string[]) => {
  const r = spawnSync(process.execPath, [entry, ...args], {
    encoding: 'utf8', timeout: 15_000,
    env: { PATH: '/usr/bin:/bin', HOME: dir, ENGRAM_DATA_DIR: dir, ENGRAM_NO_ENV_FILE: '1', ENGRAM_EMBEDDING_PROVIDER: 'none' },
  });
  if (r.error) throw r.error;
  return { code: r.status, out: r.stdout, err: r.stderr };
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-recover-'));
  const core = createEngramCore({ dataDir: dir, namespace: 'default' }, { disableAutoEmbed: true });
  core.stateTree.mutate([{ op: 'create', name: 'Original', type: 'fact' }]);
  await core.closeAsync();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('built CLI recovery', () => {
  it('executes an installed SessionStart hook against the chosen database with no shell settings', () => {
    const dataDir = path.join(dir, "agent's memory");
    const home = path.join(dir, 'home');
    const work = path.join(dir, 'folder-with-an-unrelated-name');
    fs.mkdirSync(work);
    const core = createEngramCore({ dataDir, namespace: 'default' }, { disableAutoEmbed: true });
    const [p, d] = core.stateTree.mutate([
      { op: 'create', name: 'Real project', type: 'project', properties: { cwd: fs.realpathSync(work) } },
      { op: 'create', name: 'Actual decision', type: 'decision', summary: 'chosen database marker' },
    ]).results;
    core.stateTree.link([{ op: 'create', source_id: d!.node_id, target_id: p!.node_id, predicate: 'decided_in' }]);
    core.forNamespace('project:hub').stateTree.mutate([
      { op: 'create', name: 'Other decision', type: 'decision', summary: 'hub namespace marker' },
    ]);
    core.close();
    for (const namespace of ['default', 'project:hub']) {
      installHooks({ hostAi: 'codex', dataDir, namespace, engramBin: entry }, home);
      const config = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8'));
      const script = managedHookPath(config.hooks.SessionStart[0].hooks[0].command);
      expect(script).toBeTruthy();
      const r = spawnSync(process.execPath, [script!], {
        cwd: work, encoding: 'utf8', timeout: 12_000,
        env: { HOME: home, PATH: '/usr/bin:/bin', ENGRAM_NO_ENV_FILE: '1', ENGRAM_EMBEDDING_PROVIDER: 'none' },
      });
      expect(r.status, r.stderr).toBe(0);
      const context = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
      expect(context).toContain(namespace === 'default' ? 'chosen database marker' : 'hub namespace marker');
      expect(context).not.toContain(namespace === 'default' ? 'hub namespace marker' : 'chosen database marker');
      expect(fs.existsSync(path.join(home, '.engram', 'engram.db'))).toBe(false);
    }
  }, 30_000);

  it('reports a healthy database, loose token permissions and loss of an entire namespace log', () => {
    const healthy = cli('doctor', '--quiet');
    expect(healthy.code, healthy.out + healthy.err).toBe(0);
    const token = path.join(dir, 'tokens.yaml');
    fs.writeFileSync(token, 'tokens:\n  - token: sample\n    agent_id: sample\n');
    fs.chmodSync(token, 0o644);
    const unsafe = cli('doctor', '--quiet');
    expect(unsafe.code).toBe(1);
    expect(unsafe.out).toContain('tokens.yaml');
    fs.unlinkSync(token);
    const core = createEngramCore({ dataDir: dir });
    core.forNamespace('team:z').eventLog.append({ type: 'system', source: 'system', content: {} });
    core.db.exec("DELETE FROM events WHERE namespace = 'team:z'");
    core.close();
    const broken = cli('doctor', '--quiet');
    expect(broken.code).toBe(1);
    expect(broken.out).toContain('team:z');
  }, 20_000);

  it('rejects invalid retention before taking or pruning any snapshot', () => {
    for (const arg of ['abc', '0', '1.5', '-1', '1e2']) {
      const result = cli('backup', '--keep', arg);
      expect(result.code, result.out).toBe(1);
      expect(result.err).toMatch(/keep|integer/i);
    }
    expect(fs.existsSync(path.join(dir, 'backups'))).toBe(false);
  }, 20_000);

  it('streams the same graph as the library and accepts reordered, multiline and multibyte JSON', () => {
    const core = createEngramCore({ dataDir: dir }, { disableAutoEmbed: true });
    const parent = core.stateTree.getNodeByName('Original')!;
    const [child] = core.stateTree.mutate([{ op: 'create', type: 'decision', name: '추가' }]).results;
    core.stateTree.link([{ op: 'create', source_id: child!.node_id, predicate: 'in', target_id: parent.id }]);
    core.stateTree.mutate([{ op: 'update', node_id: child!.node_id, summary: 'kept' }]);
    core.db.prepare("UPDATE nodes SET name='' WHERE id=?").run(parent.id);
    core.eventLog.append({
      type: 'system', source: 'system', agent_id: 'tester',
      content: { body: '가😀'.repeat(13_000), data: [{ text: 'line\\n"quoted"' }] },
    });
    const expected = exportNamespace(core);
    core.close();
    const output = cli('export');
    expect(output.code, output.err).toBe(0);
    const parsed = JSON.parse(output.out);
    expect(parsed).toEqual({ ...expected, exported_at: parsed.exported_at });
    const file = path.join(dir, 'multiline.json');
    fs.writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(parsed).reverse()), null, 2));
    const imported = cli('import', file, '--target', 'copy', '--strategy', 'reassign');
    expect(imported.code, imported.err).toBe(0);
    const copy = JSON.parse(cli('--namespace', 'copy', 'export').out);
    expect(copy.nodes.find((n: { type: string }) => n.type === 'fact').name).toBe('');
    expect(copy.history.length).toBe(expected.history.length);
    expect(copy.edges).toHaveLength(1);
    expect(copy.events.at(-1).content).toEqual(expected.events.at(-1)!.content);
    const partial = JSON.parse(cli('--namespace', 'copy', 'export', '--no-events', '--no-history').out);
    expect(partial.events).toEqual([]);
    expect(partial.history).toEqual([]);
    expect(cli('doctor', '--quiet').code).toBe(0);
  }, 30_000);

  it('rejects truncated, duplicate and invalid late fields without partially importing a graph', () => {
    const file = path.join(dir, 'incomplete.json');
    const source = cli('export').out.trim();
    const bundle = JSON.parse(source);
    const broken = [
      source.slice(0, -1),
      source + ' extra',
      source.slice(0, -1) + ',"nodes":[]}',
      JSON.stringify({ ...bundle, history: [{ version: 1 }] }),
      JSON.stringify({ ...bundle, edges: {} }),
      JSON.stringify({ ...bundle, events: [...bundle.events, { type: 'system' }] }),
    ];
    for (const input of broken) {
      fs.writeFileSync(file, input);
      const result = cli('import', file, '--target', 'partial', '--strategy', 'reassign');
      expect(result.code, result.out + result.err).toBe(1);
    }
    const after = JSON.parse(cli('--namespace', 'partial', 'export').out);
    expect(after.nodes).toEqual([]);
    expect(after.events).toEqual([]);
    expect(cli('doctor', '--quiet').code).toBe(0);
  }, 30_000);

  it('leaves live data in place when either snapshot is incomplete', async () => {
    const core = createEngramCore({ dataDir: dir, embedding: { provider: 'local' } }, { disableAutoEmbed: true });
    try {
      expect(core.vectorStore.isVecEnabled).toBe(true);
      const node = core.stateTree.getNodeByName('Original')!;
      const embedding = await core.embeddingProvider!.embed('persist');
      core.vectorStore.store({ source_type: 'node', source_id: node.id, embedding, text: 'persist' });
      // Drop an unreferenced tail record so FK checks stay enabled on both SQLite drivers.
      core.eventLog.append({ type: 'system', source: 'system', content: { snapshot: true } });
    } finally {
      await core.closeAsync();
    }
    for (const label of ['missing-vector', 'damaged-journal']) {
      expect(cli('backup', '--label', label).code).toBe(0);
      const root = path.join(dir, 'backups');
      const backup = path.join(root, fs.readdirSync(root).find(x => x.endsWith('_' + label))!);
      if (label === 'missing-vector') {
        fs.unlinkSync(path.join(backup, 'engram-vec.db'));
      } else {
        const db = openDatabase(path.join(backup, 'engram.db'));
        try {
          db.exec('DELETE FROM events WHERE id = (SELECT max(id) FROM events)');
        } finally {
          db.close();
        }
      }
      const failure = cli('restore', label, '--yes');
      expect(failure.code, failure.err).toBe(1);
      expect(failure.err).toMatch(label === 'missing-vector' ? /missing.*vector/i : /event chain/i);
    }
    expect(fs.readdirSync(dir).some(entry => entry.includes('.restore-'))).toBe(false);
    expect(cli('doctor', '--quiet').code).toBe(0);
    const live = createEngramCore({ dataDir: dir });
    try {
      const id = live.stateTree.getNodeByName('Original')!.id;
      expect(live.vectorStore.getStoredEmbedText('node', id)).toBe('persist');
    } finally {
      await live.closeAsync();
    }
  }, 30_000);

  it('refuses operational writes but permits backup, list, read-only export and verified rollback', () => {
    expect(cli('backup', '--label', 'before').code).toBe(0);
    const core = createEngramCore({ dataDir: dir });
    core.stateTree.mutate([{ op: 'create', name: 'Newer', type: 'fact' }]);
    for (const db of [core.db, core.vecDb.db]) db.exec("INSERT INTO _migrations(name) VALUES ('999_unknown.sql')");
    core.close();
    const blocked = cli('status');
    expect(blocked.code).toBe(1);
    expect(blocked.err).toMatch(/unknown migrations/i);
    const backup = cli('backup', '--label', 'after');
    expect(backup.code, backup.err).toBe(0);
    expect(cli('backups').out).toContain('after');
    const exported = cli('export');
    expect(exported.code, exported.err).toBe(0);
    expect(JSON.parse(exported.out).nodes).toHaveLength(2);
    const bad = cli('restore', 'after', '--yes');
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/unknown migration/i);
    const live = openDatabase(path.join(dir, 'engram.db'), { readonly: true });
    expect(live.prepare("SELECT name FROM _migrations WHERE name = '999_unknown.sql'").get()).toBeTruthy();
    live.close();
    const good = cli('restore', 'before', '--yes');
    expect(good.code, good.err).toBe(0);
    expect(cli('backups').out).toContain('pre-restore');
    expect(JSON.parse(cli('export').out).nodes.map((n: { name: string }) => n.name)).toEqual(['Original']);
    expect(cli('doctor', '--quiet').code).toBe(0);
  }, 30_000);
});
