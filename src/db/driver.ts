/**
 * Thin SQLite driver abstraction for Engram v3.
 *
 * Uses `bun:sqlite` on Bun and built-in `node:sqlite` on Node.js.
 * Both runtimes support `sqlite-vec` extension
 * loading and IMMEDIATE transactions with SAVEPOINT nesting.
 *
 * On macOS under Bun, Apple's system libsqlite3 disables dynamic extension
 * loading; we automatically configure `Database.setCustomSQLite(...)` from
 * `ENGRAM_SQLITE_LIB` or Homebrew's sqlite3 dylib before opening the first DB
 * so `sqlite-vec` loads cleanly out of the box.
 */
import fs from 'node:fs';
import { runtime, RUNTIME_REQUIREMENTS } from '../version.js';
import { createRequire } from 'node:module';

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface DbStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  iterate(...params: unknown[]): IterableIterator<unknown>;
  run(...params: unknown[]): RunResult;
}

export interface DbTransaction<F extends (...args: any[]) => any> {
  (...args: Parameters<F>): ReturnType<F>;
  deferred: (...args: Parameters<F>) => ReturnType<F>;
  immediate: (...args: Parameters<F>) => ReturnType<F>;
  exclusive: (...args: Parameters<F>) => ReturnType<F>;
}

export interface DbAdapter {
  readonly driver: 'bun:sqlite' | 'node:sqlite';
  prepare(sql: string): DbStatement;
  exec(sql: string): void;
  pragma(expr: string): unknown;
  afterCommit(callback: () => void): void;
  transaction<F extends (...args: any[]) => any>(fn: F): DbTransaction<F>;
  loadExtension(path: string): void;
  close(): void;
}

export interface OpenDatabaseOptions {
  readonly?: boolean;
}

const require = createRequire(import.meta.url);

const DARWIN_SQLITE_CANDIDATES = [
  '/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib',
  '/opt/homebrew/opt/sqlite3/lib/libsqlite3.dylib',
  '/usr/local/opt/sqlite/lib/libsqlite3.dylib',
  '/opt/local/lib/libsqlite3.dylib',
];

let bunCustomSqliteConfigured = false;
let configuredCustomSqlitePath: string | null = null;

/**
 * Configure Bun's custom libsqlite3 on macOS before the first Database is
 * constructed so dynamic extension loading (sqlite-vec) succeeds. Safe to call
 * repeatedly; only executes once per process.
 */
export function ensureBunCustomSqlite(bunSqliteMod: {
  Database: { setCustomSQLite?: (path: string) => void };
}): string | null {
  if (bunCustomSqliteConfigured) return configuredCustomSqlitePath;
  bunCustomSqliteConfigured = true;

  if (process.platform !== 'darwin' || typeof bunSqliteMod.Database.setCustomSQLite !== 'function') {
    return null;
  }

  const candidates = [
    process.env['ENGRAM_SQLITE_LIB'],
    ...DARWIN_SQLITE_CANDIDATES,
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try {
        bunSqliteMod.Database.setCustomSQLite(candidate);
        configuredCustomSqlitePath = candidate;
        return candidate;
      } catch {
        // Already loaded or incompatible architecture — continue gracefully.
      }
    }
  }
  return null;
}

export function getSqliteDriverInfo(): {
  driver: 'bun:sqlite' | 'node:sqlite';
  customLib: string | null;
} {
  return {
    driver: runtime.engine === 'bun' ? 'bun:sqlite' : 'node:sqlite',
    customLib: configuredCustomSqlitePath,
  };
}

/** Both drivers share savepoint semantics. Effects on other stores (vectors,
 * embeddings) may run only after the outermost write commits. */
abstract class SqliteTransactions {
  private txnDepth = 0;
  private readonly callbacks: Array<() => void> = [];
  abstract exec(sql: string): void;

  afterCommit(callback: () => void): void {
    if (this.txnDepth) this.callbacks.push(callback);
    else callback();
  }

  transaction<F extends (...args: any[]) => any>(fn: F): DbTransaction<F> {
    const runWithMode = (mode: '' | 'DEFERRED' | 'IMMEDIATE' | 'EXCLUSIVE') => {
      return (...args: Parameters<F>): ReturnType<F> => {
        const isOuter = this.txnDepth === 0;
        const sp = `engram_sp_${this.txnDepth}`;
        if (isOuter) {
          this.exec(mode ? `BEGIN ${mode}` : 'BEGIN');
        } else {
          this.exec(`SAVEPOINT ${sp}`);
        }
        const checkpoint = this.callbacks.length;
        this.txnDepth++;
        let result: ReturnType<F>;
        try {
          result = fn(...args);
          if (isOuter) {
            this.exec('COMMIT');
          } else {
            this.exec(`RELEASE SAVEPOINT ${sp}`);
          }
        } catch (err) {
          this.callbacks.length = checkpoint;
          try {
            if (isOuter) {
              this.exec('ROLLBACK');
            } else {
              this.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
              this.exec(`RELEASE SAVEPOINT ${sp}`);
            }
          } catch {
            // Best-effort rollback if SQLite already rolled back the txn
          }
          throw err;
        } finally {
          this.txnDepth--;
        }
        if (isOuter) {
          for (const callback of this.callbacks.splice(0)) callback();
        }
        return result;
      };
    };

    const defaultFn = runWithMode('') as DbTransaction<F>;
    defaultFn.deferred = runWithMode('DEFERRED');
    defaultFn.immediate = runWithMode('IMMEDIATE');
    defaultFn.exclusive = runWithMode('EXCLUSIVE');
    return defaultFn;
  }
}

// ─── bun:sqlite adapter ───────────────────────────────────────

interface RawBunStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  iterate(...params: unknown[]): IterableIterator<unknown>;
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  finalize?: () => void;
}

interface RawBunDatabase {
  prepare(sql: string): RawBunStatement;
  exec(sql: string): void;
  loadExtension(path: string): void;
  close(throwOnError: boolean): void;
}

class BunSqliteAdapter extends SqliteTransactions implements DbAdapter {
  readonly driver = 'bun:sqlite' as const;
  private changesStmt: RawBunStatement | null = null;
  constructor(private readonly raw: RawBunDatabase) { super(); }

  private getChangesStmt(): RawBunStatement {
    if (!this.changesStmt) {
      this.changesStmt = this.raw.prepare('SELECT changes() AS c');
    }
    return this.changesStmt;
  }

  prepare(sql: string): DbStatement {
    const stmt = this.raw.prepare(sql);
    const getChangesStmt = () => this.getChangesStmt();
    return {
      get(...params: unknown[]): unknown {
        // bun:sqlite returns null for no-row; normalize to undefined to match
        // standard SQLite wrapper semantics across the codebase.
        const row = stmt.get(...params);
        return row === null ? undefined : row;
      },
      all(...params: unknown[]): unknown[] {
        return stmt.all(...params);
      },
      iterate(...params: unknown[]) {
        return stmt.iterate(...params);
      },
      run(...params: unknown[]): RunResult {
        const res = stmt.run(...params);
        let changes = Number(res.changes);
        // bun:sqlite computes `res.changes` from sqlite3_total_changes() delta,
        // which inflates counts when FTS5 triggers touch shadow tables. Query
        // SQLite's exact sqlite3_changes() when > 1 so DML counts stay exact.
        if (changes > 1) {
          const exact = getChangesStmt().get() as { c: number } | null;
          if (exact && typeof exact.c === 'number') changes = exact.c;
        }
        return {
          changes,
          lastInsertRowid: res.lastInsertRowid,
        };
      },
    };
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  pragma(expr: string): unknown {
    const trimmed = expr.trim();
    const sql = `PRAGMA ${trimmed}`;
    // Use prepare()+finalize() instead of raw.query() so PRAGMA statements are
    // never pinned in Bun's statement cache (allowing immediate fd release on close).
    let stmt: RawBunStatement | null = null;
    try {
      stmt = this.raw.prepare(sql);
      return stmt.all();
    } catch {
      this.raw.exec(sql);
      return undefined;
    } finally {
      try { stmt?.finalize?.(); } catch { /* ignore */ }
    }
  }

  loadExtension(extPath: string): void {
    this.raw.loadExtension(extPath);
  }

  close(): void {
    // Strict close finalizes statements and releases WAL locks before restore.
    this.raw.close(true);
  }
}

// ─── node:sqlite adapter (fallback for Node >= 24.17.0) ──────────

interface RawNodeStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  iterate(...params: unknown[]): IterableIterator<unknown>;
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}

interface RawNodeDatabase {
  prepare(sql: string): RawNodeStatement;
  exec(sql: string): void;
  loadExtension(path: string): void;
  close(): void;
}

const NODE_SQLITE_ERRCODE_NAMES: Record<number, string> = {
  5: 'SQLITE_BUSY',
  6: 'SQLITE_LOCKED',
  19: 'SQLITE_CONSTRAINT',
  517: 'SQLITE_BUSY_SNAPSHOT',
};

function normalizeNodeSqliteError(err: unknown): never {
  if (err && typeof err === 'object') {
    const e = err as { errcode?: number; code?: string };
    if (typeof e.errcode === 'number' && NODE_SQLITE_ERRCODE_NAMES[e.errcode]) {
      e.code = NODE_SQLITE_ERRCODE_NAMES[e.errcode];
    }
  }
  throw err;
}

class NodeSqliteAdapter extends SqliteTransactions implements DbAdapter {
  readonly driver = 'node:sqlite' as const;

  constructor(private readonly raw: RawNodeDatabase) { super(); }

  prepare(sql: string): DbStatement {
    const stmt = this.raw.prepare(sql);
    return {
      get(...params: unknown[]): unknown {
        try {
          return stmt.get(...params);
        } catch (err) {
          normalizeNodeSqliteError(err);
        }
      },
      all(...params: unknown[]): unknown[] {
        try {
          return stmt.all(...params);
        } catch (err) {
          normalizeNodeSqliteError(err);
        }
      },
      *iterate(...params: unknown[]) {
        try {
          yield* stmt.iterate(...params);
        } catch (err) {
          normalizeNodeSqliteError(err);
        }
      },
      run(...params: unknown[]): RunResult {
        try {
          const res = stmt.run(...params);
          return {
            changes: Number(res.changes),
            lastInsertRowid: res.lastInsertRowid,
          };
        } catch (err) {
          normalizeNodeSqliteError(err);
        }
      },
    };
  }

  exec(sql: string): void {
    try {
      this.raw.exec(sql);
    } catch (err) {
      normalizeNodeSqliteError(err);
    }
  }

  pragma(expr: string): unknown {
    const sql = `PRAGMA ${expr.trim()}`;
    try {
      return this.raw.prepare(sql).all();
    } catch {
      this.exec(sql);
      return undefined;
    }
  }

  loadExtension(extPath: string): void {
    this.raw.loadExtension(extPath);
  }

  close(): void {
    this.raw.close();
  }
}

// ─── Public factory ───────────────────────────────────────────

/**
 * Open a SQLite database using the active runtime's native driver
 * (`bun:sqlite` under Bun, `node:sqlite` under Node.js).
 */
export function openDatabase(filename: string, options: OpenDatabaseOptions = {}): DbAdapter {
  if (!runtime.supported) {
    throw new Error(`Engram requires ${RUNTIME_REQUIREMENTS} with SQLite FTS5. Found ${runtime.label}.`);
  }
  if (runtime.engine === 'bun') {
    const bunSqlite = require('bun:sqlite') as {
      Database: (new (
        path: string,
        opts?: { readonly?: boolean; create?: boolean; strict?: boolean },
      ) => RawBunDatabase) & { setCustomSQLite?: (path: string) => void };
    };
    ensureBunCustomSqlite(bunSqlite);
    const db = new bunSqlite.Database(
      filename,
      options.readonly ? { readonly: true, create: false, strict: true } : { create: true, strict: true },
    );
    return new BunSqliteAdapter(db);
  }

  const nodeSqlite = require('node:sqlite') as {
    DatabaseSync: new (
      path: string,
      opts?: { readOnly?: boolean; allowExtension?: boolean },
    ) => RawNodeDatabase;
  };
  const db = new nodeSqlite.DatabaseSync(filename, {
    readOnly: options.readonly ?? false,
    allowExtension: true,
  });
  return new NodeSqliteAdapter(db);
}
