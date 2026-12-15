import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEngramCore, exportNamespace, importBundle, runMaintenanceCycle, type EngramCore,
} from '../../src/service.js';
import { createBackup, listBackups } from '../../src/cli/backup.js';
import { runRestore } from '../../src/cli/restore.js';
import { LocalEmbeddingProvider } from '../../src/embeddings/local.js';

let dir: string;
const cores: EngramCore[] = [];
function open(name: string, provider?: LocalEmbeddingProvider) {
  const c = createEngramCore({
    dataDir: join(dir, name), namespace: 'project:test',
    embedding: { provider: 'none', dimension: 64 },
  }, { embeddingProvider: provider });
  cores.push(c);
  return c;
}

function create(c: EngramCore, name: string, type = 'fact') {
  return c.stateTree.mutate([{ op: 'create', name, type, summary: name }]).results[0].node_id;
}

function update(c: EngramCore, id: string, summary: string) {
  c.stateTree.mutate([{ op: 'update', node_id: id, summary }]);
}

function link(c: EngramCore, a: string, b: string) {
  return c.stateTree.link([{ op: 'create', source_id: a, target_id: b, predicate: 'related' }]).results[0].edge_id;
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'engram-integrity-')); });
afterEach(async () => {
  for (const c of cores.splice(0)) await c.closeAsync();
  rmSync(dir, { recursive: true, force: true });
});

describe('durable memory', () => {
  it('round trips a stored blank name without silently renaming or dropping it', () => {
    const c = open('empty');
    const id = create(c, 'stored');
    c.db.prepare("UPDATE nodes SET name = '' WHERE id = ?").run(id);
    const exported = exportNamespace(c);
    const restored = open('empty-target');
    expect(importBundle(restored, exported).importedNodes).toBe(1);
    expect(restored.stateTree.getNode(id)?.name).toBe('');
  });

  it('round trips a namespace with over 100,000 events and verifies the full chain', () => {
    const c = open('large');
    const event = c.eventLog.append({ type: 'action', content: { a: 1 }, source: 'agent', agent_id: 'author' });
    const bundle = exportNamespace(c);
    bundle.events = Array.from({ length: 100_001 }, (_, i) => ({ ...event, id: i + 1 }));
    expect(importBundle(c, bundle).importedEvents).toBe(100_000);
    const restored = open('large-target');
    const exported = exportNamespace(c);
    expect(exported.events).toHaveLength(100_001);
    expect(importBundle(restored, exported).importedEvents).toBe(100_001);
    expect(restored.eventLog.verifyIntegrity().valid).toBe(true);
    expect(restored.eventLog.queryRecent(1)[0]?.agent_id).toBe('author');
  }, 60_000);

  it('preserves distinct names, decisions and instructions on write and during maintenance', () => {
    const c = open('names');
    for (const [type, a, b] of [
      ['concept', 'C++', 'C#'], ['concept', '.NET', 'NET'], ['concept', 'v1.2', 'v12'],
      ['decision', 'Weekly sync notes 2026 week 14 summary', 'Weekly sync notes 2026 week 15 summary'],
      ['decision', 'Auth service', 'Auth service v2'],
      ['rule', 'Never push to main', 'Never push to main without review'],
      ['preference', 'Use tabs', 'Use tabs in Go'],
    ]) {
      const id = create(c, a, type);
      expect(create(c, b, type)).not.toBe(id);
      expect(c.stateTree.getNode(id)?.summary).toBe(a);
    }
    const report = runMaintenanceCycle(c, false, { dedup: true });
    expect(report.dedup?.merged_count).toBe(0);
    expect(report.dedup?.clusters.some(group => group.type === 'decision')).toBe(true);
    expect(exportNamespace(c, { includeArchived: false }).nodes).toHaveLength(14);
  });

  it('does not prune or retain failed safety snapshots on repeated refused restores', async () => {
    const live = open('backups');
    for (let i = 0; i < 5; i++) {
      create(live, 'entry-' + i);
      createBackup(live, { label: 'copy' + i, keep: 5, silent: true });
    }
    const ids = () => listBackups(live).map(x => x.id);
    const before = ids();
    for (let i = 0; i < 4; i++) {
      await expect(runRestore(open('backups'), { id: 'copy0', yes: true })).rejects.toThrow(/another process/);
      expect(ids()).toEqual(before);
    }
    expect(exportNamespace(live).nodes).toHaveLength(5);
    await expect(runRestore(live, { id: 'absent', yes: true })).rejects.toThrow(/No backup matches/);
    await expect(runRestore(open('empty'), { latest: true, yes: true })).rejects.toThrow(/No backups/);
  });

  it('round trips active-only exports without excluded endpoints or history', () => {
    const c = open('source');
    const a = create(c, 'Alpha'), b = create(c, 'Beta');
    update(c, a, 'Alpha v2');
    update(c, b, 'Beta v2');
    link(c, a, b);
    c.db.prepare('UPDATE nodes SET archived = 1 WHERE id = ?').run(b);
    const bundle = exportNamespace(c, { includeArchived: false });
    expect(bundle.edges).toHaveLength(0);
    expect(bundle.history.map(h => h.node_id)).toEqual([a]);
    expect(importBundle(open('active'), bundle).importedNodes).toBe(1);
    expect(importBundle(open('full'), exportNamespace(c)).importedEdges).toBe(1);
  });

  it('keeps the live edge ID when overwriting a recreated triplet', () => {
    const c = open('edge');
    const a = create(c, 'Alpha'), b = create(c, 'Beta');
    const id = link(c, a, b);
    const bundle = exportNamespace(c);
    c.stateTree.link([{ op: 'delete', edge_id: id }]);
    const replacement = link(c, a, b);
    bundle.edges[0].properties = { imported: true };
    importBundle(c, bundle, { conflictStrategy: 'overwrite' });
    const after = exportNamespace(c);
    expect(after.edges).toHaveLength(1);
    expect(after.edges[0]).toMatchObject({ id: replacement, properties: { imported: true } });
  });

  it('retains identical events within a millisecond including attribution and replays exactly once', () => {
    const c = open('events'), target = open('target');
    for (let i = 0; i < 200; i++) {
      c.eventLog.append({ type: 'action', source: 'agent', content: { step: 1 },
        task_id: 'task-' + (i % 100), session_id: 'session', agent_id: 'writer' });
    }
    const bundle = exportNamespace(c);
    for (const e of bundle.events) e.timestamp = '2026-01-01T00:00:00.000';
    expect(importBundle(target, bundle).importedEvents).toBe(200);
    expect(importBundle(target, bundle).importedEvents).toBe(0);
    expect(target.eventLog.queryByTask('task-42')).toHaveLength(2);
    expect(target.eventLog.verifyIntegrity().valid).toBe(true);
  });

  it('clears unmapped references when importing without events into a populated database', () => {
    const c = open('from'), target = open('to');
    const a = create(c, 'Alpha'), b = create(c, 'Beta');
    link(c, a, b);
    update(c, a, 'new');
    for (let i = 0; i < 5; i++) target.eventLog.append({ type: 'action', source: 'user', content: { i } });
    importBundle(target, exportNamespace(c, { includeEvents: false }));
    const after = exportNamespace(target);
    expect(after.nodes.every(n => n.event_id === null)).toBe(true);
    expect(after.edges[0].event_id).toBeNull();
    expect(after.history[0].changed_by).toBeNull();
  });
});

describe('vector consistency', () => {
  it('discards late responses for deleted and superseded nodes', async () => {
    const p = new LocalEmbeddingProvider(64);
    const c = open('async', p);
    expect(c.vectorStore.isVecEnabled).toBe(true);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const batch = p.embedBatch.bind(p);
    p.embedBatch = async input => {
      if (input[0] !== 'new') await gate;
      return batch(input);
    };
    const deleted = create(c, 'delete');
    const changed = create(c, 'old');
    c.stateTree.mutate([{ op: 'delete', node_id: deleted }]);
    update(c, changed, 'new');
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    await c.stateTree.drainCallbacks();
    expect(c.vectorStore.getStoredEmbedText('node', deleted)).toBeNull();
    expect(c.vectorStore.getStoredEmbedText('node', changed)).toBe('new');
  });

  it('leaves an existing vector intact if the new vector is invalid', async () => {
    const p = new LocalEmbeddingProvider(64);
    const c = open('replace', p);
    expect(c.vectorStore.isVecEnabled).toBe(true);
    const id = create(c, 'old');
    await c.stateTree.drainCallbacks();
    p.embedBatch = async () => [[1, 2]];
    update(c, id, 'new');
    await c.stateTree.drainCallbacks();
    expect(c.vectorStore.getStoredEmbedText('node', id)).toBe('old');
  });

  it('refreshes newly imported and overwritten vectors and removes archived entries', async () => {
    const c = open('source');
    const id = create(c, 'first');
    const target = open('target', new LocalEmbeddingProvider(64));
    expect(target.vectorStore.isVecEnabled).toBe(true);
    const bundle = exportNamespace(c);
    const apply = async () => {
      importBundle(target, bundle, { conflictStrategy: 'overwrite' });
      await target.stateTree.drainCallbacks();
      return target.vectorStore.getStoredEmbedText('node', id);
    };
    expect(await apply()).toBe('first');
    bundle.nodes[0].summary = 'second';
    expect(await apply()).toBe('second');
    bundle.nodes[0].archived = true;
    expect(await apply()).toBeNull();
  });
});
