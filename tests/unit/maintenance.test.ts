import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDatabase, type DbAdapter } from '../../src/db/driver.js';
import { MAIN_MIGRATIONS } from '../../src/db/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { EventLog } from '../../src/db/event-log.js';
import { StateTree } from '../../src/db/state-tree.js';
import { runMaintenance } from '../../src/engine/maintenance.js';

const TEST_DB_DIR = path.join(import.meta.dirname, '..', '.test-data');
const TEST_DB_PATH = path.join(TEST_DB_DIR, 'test-maintenance.db');

function setupDb(): DbAdapter {
  fs.mkdirSync(TEST_DB_DIR, { recursive: true });
  if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
  const db = openDatabase(TEST_DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const dir = path.join(import.meta.dirname, '..', '..', 'src', 'db', 'migrations');
  for (const file of MAIN_MIGRATIONS) db.exec(fs.readFileSync(path.join(dir, file), 'utf-8'));
  return db;
}

// factor^days keeps a node above the 0.3 archive threshold for the day-counts we
// use, so the archive step never removes our subject mid-test.
const CFG = {
  confidenceDecayFactor: 0.95,
  archiveConfidenceThreshold: 0.3,
  archiveInactiveDays: 10,
  orphanGraceDays: 3650, // never orphan-archive in these tests
  historyKeepVersions: 0,
};

describe('runMaintenance — idempotent confidence decay (P5)', () => {
  let db: DbAdapter;
  let stateTree: StateTree;

  beforeEach(() => {
    db = setupDb();
    stateTree = new StateTree(db, new EventLog(db));
  });
  afterEach(() => {
    db.close();
    if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
  });

  // type 'concept' is exempt from orphan archiving, isolating decay behavior.
  const seedInactive = (daysInactive: number): string => {
    const { results } = stateTree.mutate([
      { op: 'create', type: 'concept', name: 'Stale', confidence: 1.0 },
    ]);
    const id = results[0].node_id;
    // Backdate updated_at; leave last_decayed_at NULL (never decayed). The decay
    // anchor IFNULLs to updated_at, so this node is `daysInactive` days stale.
    db.prepare(
      "UPDATE nodes SET updated_at = strftime('%Y-%m-%dT%H:%M:%f','now', ?) WHERE id = ?"
    ).run(`-${daysInactive} days`, id);
    return id;
  };

  const read = (id: string) =>
    db.prepare('SELECT confidence, updated_at, last_decayed_at FROM nodes WHERE id = ?')
      .get(id) as { confidence: number; updated_at: string; last_decayed_at: string | null };

  it('re-running maintenance the same day does NOT compound decay (idempotent)', () => {
    const id = seedInactive(15);

    const r1 = runMaintenance(db, 'default', CFG);
    expect(r1.decayed).toBe(1);
    const after1 = read(id).confidence;
    expect(after1).toBeLessThan(1.0);        // actually decayed
    expect(after1).toBeGreaterThan(0.3);     // survived the archive step

    const r2 = runMaintenance(db, 'default', CFG);
    expect(r2.decayed).toBe(0);              // nothing to decay again today
    const after2 = read(id).confidence;
    expect(after2).toBe(after1);             // confidence unchanged on re-run
  });

  it('does not advance updated_at (archive/orphan/recency windows preserved)', () => {
    const id = seedInactive(15);
    const before = read(id).updated_at;
    runMaintenance(db, 'default', CFG);
    expect(read(id).updated_at).toBe(before);
  });

  it('caps delayed maintenance at one decay step per run', () => {
    const id = seedInactive(15);
    const after1 = (runMaintenance(db, 'default', CFG), read(id).confidence);

    // Simulate 3 more days of inactivity since the last decay; updated_at stays
    // 15d old, so MAX(updated_at, last_decayed_at) = last_decayed_at (3d ago).
    db.prepare(
      "UPDATE nodes SET last_decayed_at = strftime('%Y-%m-%dT%H:%M:%f','now','-3 days') WHERE id = ?"
    ).run(id);

    const r = runMaintenance(db, 'default', CFG);
    expect(r.decayed).toBe(1);
    const after2 = read(id).confidence;
    // A long offline gap cannot collapse a durable memory in one pass.
    expect(after2 / after1).toBeCloseTo(0.95, 5);
  });

  it('keeps active relationships during repeated maintenance without writing on read', () => {
    const id = seedInactive(180);
    const project = stateTree.mutate([{ op: 'create', type: 'project', name: 'Hub' }]).results[0]!.node_id;
    stateTree.link([{ op: 'create', source_id: id, target_id: project, predicate: 'part_of' }]);
    db.exec("UPDATE nodes SET updated_at = datetime('now', '-180 days')");
    for (let day = 0; day < 30; day++) {
      db.exec("UPDATE nodes SET last_decayed_at = datetime('now', '-2 days') WHERE last_decayed_at IS NOT NULL");
      expect(stateTree.getNode(id)?.archived).toBe(false);
      const preview = runMaintenance(db, 'default', {}, true);
      expect(runMaintenance(db)).toEqual(preview);
    }
    expect(read(id).confidence).toBe(1);
    expect(stateTree.getNode(project)?.archived).toBe(false);
    db.exec('UPDATE edges SET archived = 1');
    expect(runMaintenance(db).decayed).toBe(1);
  });

  it('leaves recently-active nodes untouched (inactivity gate)', () => {
    const id = seedInactive(5); // < archiveInactiveDays (10)
    const r = runMaintenance(db, 'default', CFG);
    expect(r.decayed).toBe(0);
    expect(read(id).confidence).toBe(1.0);
    expect(read(id).last_decayed_at).toBeNull(); // never touched
  });
});

describe('runMaintenance — archive grace gate (P6c)', () => {
  let db: DbAdapter;
  let stateTree: StateTree;

  beforeEach(() => {
    db = setupDb();
    stateTree = new StateTree(db, new EventLog(db));
  });
  afterEach(() => {
    db.close();
    if (fs.existsSync(TEST_DB_PATH)) fs.unlinkSync(TEST_DB_PATH);
  });

  // archiveInactiveDays huge so decay never fires; isolate the low-confidence
  // archive pass. 'concept' is also exempt from orphan archiving, so the only
  // thing that can archive the subject is the confidence-threshold pass.
  const GRACE_CFG = {
    confidenceDecayFactor: 0.95,
    archiveConfidenceThreshold: 0.3,
    archiveInactiveDays: 3650,
    archiveGraceDays: 7,
    orphanGraceDays: 3650,
    historyKeepVersions: 0,
  };

  const seedLowConfidence = (): string => {
    const { results } = stateTree.mutate([
      { op: 'create', type: 'concept', name: 'Uncertain', confidence: 0.2 },
    ]);
    return results[0].node_id;
  };
  const isArchived = (id: string) =>
    (db.prepare('SELECT archived FROM nodes WHERE id = ?').get(id) as { archived: number }).archived === 1;

  it('does NOT archive a freshly-created low-confidence node (within grace window)', () => {
    const id = seedLowConfidence();
    const r = runMaintenance(db, 'default', GRACE_CFG);
    expect(r.archived).toBe(0);
    expect(isArchived(id)).toBe(false); // survives — the agent may still reinforce it
  });

  it('archives a low-confidence node once it sits untouched past the grace window', () => {
    const id = seedLowConfidence();
    // Backdate updated_at beyond archiveGraceDays (7) — now genuinely stale.
    db.prepare(
      "UPDATE nodes SET updated_at = strftime('%Y-%m-%dT%H:%M:%f','now','-8 days') WHERE id = ?"
    ).run(id);

    const r = runMaintenance(db, 'default', GRACE_CFG);
    expect(r.archived).toBe(1);
    expect(isArchived(id)).toBe(true);
  });

  it('resets the grace clock when the node is updated (confidence stays low)', () => {
    const id = seedLowConfidence();
    // Make it old enough to archive...
    db.prepare(
      "UPDATE nodes SET updated_at = strftime('%Y-%m-%dT%H:%M:%f','now','-8 days') WHERE id = ?"
    ).run(id);
    // ...but a touch that keeps it below the threshold still bumps updated_at to
    // now, so the grace window restarts and this cycle must not archive it.
    stateTree.mutate([{ op: 'update', node_id: id, confidence: 0.25 }]);

    const r = runMaintenance(db, 'default', GRACE_CFG);
    expect(r.archived).toBe(0);
    expect(isArchived(id)).toBe(false);
  });
});
