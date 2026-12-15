import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config/index.js';
import { openDatabase, type DbAdapter } from './driver.js';
import { log } from '../logger.js';

export type { DbAdapter, DbStatement, DbTransaction, RunResult } from './driver.js';
export { openDatabase, getSqliteDriverInfo } from './driver.js';

export const MAIN_MIGRATIONS = [
  '001_init_events.sql',
  '002_init_state_tree.sql',
  '003_init_node_history.sql',
  '005_add_namespaces.sql',
  '007_add_fts5.sql',
  '008_namespace_scope_fixes.sql',
  '009_add_usage_log.sql',
  '010_drop_redundant_indexes.sql',
  '011_add_last_decayed_at.sql',
  '012_conditional_fts_triggers.sql',
  '013_agent_attribution.sql',
  '014_task_handoffs.sql',
  '015_oauth_tokens.sql',
  '016_oauth_hardening.sql',
  '017_idempotency_hardening.sql',
] as const;

export const VEC_MIGRATIONS = [
  '004_init_vectors.sql',
  '006_add_vector_namespaces.sql',
] as const;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

export interface DatabaseConnection {
  db: DbAdapter;
  close(): void;
}

// M3: Migration tracking table
function ensureMigrationTable(db: DbAdapter): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id    INTEGER PRIMARY KEY,
      name  TEXT NOT NULL UNIQUE,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now'))
    )
  `);
}

function isBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = String((err as { code?: unknown } | null)?.code ?? '');
  return code.startsWith('SQLITE_BUSY')
    || code.startsWith('SQLITE_LOCKED')
    || msg.includes('SQLITE_BUSY')
    || msg.includes('database is locked')
    || msg.includes('database table is locked');
}

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function syncBackoff(ms: number): void {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {
    // Fallback spin only if Atomics.wait is disallowed on main thread
    const until = Date.now() + ms;
    while (Date.now() < until) { /* wait */ }
  }
}

function withBusyRetry<T>(fn: () => T, maxAttempts = 12): T {
  let attempt = 0;
  while (true) {
    try {
      return fn();
    } catch (err) {
      attempt += 1;
      if (!isBusyError(err) || attempt >= maxAttempts) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 25);
      syncBackoff(Math.min(250, 15 * attempt) + jitter);
    }
  }
}

function runMigrations(db: DbAdapter, migrationFiles: readonly string[]): void {
  const dir = fs.existsSync(MIGRATIONS_DIR)
    ? MIGRATIONS_DIR
    : path.join(__dirname, '..', '..', 'src', 'db', 'migrations');

  // Fast read-only path: if `_migrations` already records every expected file,
  // skip taking a write lock altogether (keeps short-lived hook processes fast).
  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_migrations'")
      .get();
    if (hasTable) {
      const appliedFast = new Set(
        (db.prepare('SELECT name FROM _migrations').all() as Array<{ name: string }>)
          .map(r => r.name),
      );
      // periphery-19: warn if the DB contains migrations newer/unknown to this binary
      const known = new Set<string>(migrationFiles);
      const unknown = [...appliedFast].filter(n => !known.has(n));
      if (unknown.length > 0) {
        log.error('db_unknown_migrations', {
          unknown,
          hint: 'This database was opened by a newer Engram version. Upgrade this binary before writing.',
        });
        throw new Error(
          `Database contains unknown migrations (${unknown.join(', ')}). ` +
          'Refusing to open it with an older Engram binary.'
        );
      }
      if (migrationFiles.every(f => appliedFast.has(f))) {
        return;
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Database contains unknown migrations')) {
      throw err;
    }
    // A missing/unreadable migration table is handled by the locked path.
  }

  // Serialized, atomic migration execution: BEGIN IMMEDIATE prevents concurrent
  // cold-start processes from interleaving DDL (e.g. 008 table rebuild vs 013 ALTER),
  // and rolls back cleanly if any statement fails mid-migration.
  const applyAll = db.transaction(() => {
    ensureMigrationTable(db);
    const applied = new Set(
      (db.prepare('SELECT name FROM _migrations').all() as Array<{ name: string }>)
        .map(r => r.name),
    );
    const unknown = [...applied].filter(name => !migrationFiles.includes(name));
    if (unknown.length > 0) {
      throw new Error(
        `Database contains unknown migrations (${unknown.join(', ')}). ` +
        'Refusing to open it with an older Engram binary.'
      );
    }
    const insertMigration = db.prepare('INSERT INTO _migrations (name) VALUES (?)');

    for (const file of migrationFiles) {
      if (applied.has(file)) continue;

      const filePath = path.join(dir, file);
      if (!fs.existsSync(filePath)) {
        throw new Error(`Missing SQLite migration file: ${filePath}`);
      }
      const sql = fs.readFileSync(filePath, 'utf-8');
      db.exec(sql);
      insertMigration.run(file);
    }
  });

  withBusyRetry(() => applyAll.immediate());
}

/**
 * Bootstrap query-planner statistics. Without sqlite_stat1, SQLite mis-picks
 * idx_edges_namespace — a namespace-wide scan over every edge — instead of the
 * selective idx_edges_source / idx_edges_target on the hot traversal queries
 * (getEdgesFrom / getEdgesTo and expandNeighborhood's getEdgesForNodes, run on
 * every get_context). A one-time ANALYZE flips those to index seeks / a
 * multi-index OR (verified via EXPLAIN QUERY PLAN). Runs only when edges exist
 * but have no stats yet, so a fresh empty DB is never seeded with "0 rows"
 * stats that would then go stale as it grows; PRAGMA optimize on close keeps
 * them fresh thereafter.
 */
function ensurePlannerStats(db: DbAdapter): void {
  try {
    const stat1Exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_stat1'")
      .get();
    if (stat1Exists) {
      const edgeStats = db.prepare("SELECT 1 FROM sqlite_stat1 WHERE tbl = 'edges'").get();
      if (edgeStats) return;
    }
    const { c } = db.prepare('SELECT COUNT(*) AS c FROM edges').get() as { c: number };
    if (c > 0) db.exec('ANALYZE');
  } catch (err) {
    // ANALYZE is purely an optimization; never fail startup on concurrent lock contention.
    if (!isBusyError(err)) throw err;
  }
}

export function initMainDb(config: Config): DatabaseConnection {
  const dbPath = path.join(config.dataDir, config.dbFilename);

  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(config.dataDir, 0o700); } catch { /* best-effort on non-POSIX filesystems */ }

  const db = openDatabase(dbPath);
  // periphery-16: keep memory DB files owner-only on POSIX
  try { fs.chmodSync(dbPath, 0o600); } catch { /* best-effort */ }

  // busy_timeout MUST be set before journal_mode = WAL so concurrent cold starts wait cleanly.
  db.pragma('busy_timeout = 10000');
  withBusyRetry(() => db.pragma('journal_mode = WAL'));
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  // Read-path tuning. The hot path (get_context on every SessionStart /
  // UserPromptSubmit hook) is short-lived and read-heavy:
  //   cache_size  negative = KiB ceiling; 64 MB comfortably holds the working
  //               set of a single-user memory store. Allocated lazily, so
  //               short-lived hook processes that touch a few pages stay small.
  //   mmap_size   memory-map the DB file (256 MB) so reads skip the read()
  //               syscall + page copy — the whole DB maps for typical sizes.
  //   temp_store  keep temp b-trees (FTS rank sorts, dedup GROUP BY) in RAM.
  db.pragma('cache_size = -65536');
  db.pragma('mmap_size = 268435456');
  db.pragma('temp_store = MEMORY');

  runMigrations(db, MAIN_MIGRATIONS);

  ensurePlannerStats(db);

  return {
    db,
    close() {
      // Refresh planner stats for tables this connection materially changed.
      // Cheap no-op when nothing changed (e.g. read-only hook processes).
      try { db.pragma('optimize'); } catch { /* best-effort */ }
      db.close();
    },
  };
}

export function initVecDb(config: Config): DatabaseConnection {
  const dbPath = path.join(config.dataDir, config.vecDbFilename);

  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(config.dataDir, 0o700); } catch { /* best-effort on non-POSIX filesystems */ }

  const db = openDatabase(dbPath);
  // periphery-16: keep memory DB files owner-only on POSIX
  try { fs.chmodSync(dbPath, 0o600); } catch { /* best-effort */ }

  db.pragma('busy_timeout = 10000');
  withBusyRetry(() => db.pragma('journal_mode = WAL'));
  db.pragma('synchronous = NORMAL');
  // Same read-path tuning as the main DB. Vector KNN scans benefit especially
  // from mmap (no per-page read() syscall). No foreign_keys pragma here —
  // the vec0 virtual table has no FK relationships to enforce.
  db.pragma('cache_size = -65536');
  db.pragma('mmap_size = 268435456');
  db.pragma('temp_store = MEMORY');

  runMigrations(db, VEC_MIGRATIONS);

  return {
    db,
    close() {
      try { db.pragma('optimize'); } catch { /* best-effort */ }
      db.close();
    },
  };
}
