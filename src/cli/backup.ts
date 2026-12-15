import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import chalk from 'chalk';
import type { EngramCore } from '../service.js';
import { openDatabase, type DbAdapter } from '../db/driver.js';
import { ENGRAM_VERSION } from '../version.js';

export interface BackupMeta {
  ts: string;
  label?: string;
  namespace: string;
  totals: {
    nodes: number;
    edges: number;
    events: number;
    history: number;
    usage: number;
    embeddings: number;
    handoffs?: number;
  };
  source: string;
  engramVersion?: string;
}

export interface BackupEntry {
  id: string;
  path: string;
  meta: BackupMeta;
}

export const DEFAULT_KEEP = 5;
type BackupSource = Pick<EngramCore, 'config'>;

export function parseKeep(value: string | number): number {
  const count = Number(value);
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(count)) {
    throw new Error('backup --keep / ENGRAM_BACKUP_KEEP must be a positive integer');
  }
  return count;
}

function backupRootDir(core: BackupSource): string {
  return path.join(core.config.dataDir, 'backups');
}

export function getKeep(opts: { keep?: number } = {}): number {
  return parseKeep(opts.keep ?? process.env['ENGRAM_BACKUP_KEEP'] ?? DEFAULT_KEEP);
}

function count(db: DbAdapter, table: string): number {
  // A future schema may no longer have every table this binary knows.
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table)) return 0;
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
}

export interface CreateBackupOptions {
  label?: string;
  keep?: number;
  silent?: boolean;
  /** Skip auto-pruning old backups during this call. */
  skipPrune?: boolean;
}

/** Copy a consistent SQLite snapshot, including committed pages still in the WAL.
 * Never initialize the source, change journal modes or copy a live database file. */
function snapshotSqlite(srcPath: string, destPath: string): void {
  const db = openDatabase(srcPath, { readonly: true });
  try {
    db.pragma('busy_timeout = 10000');
    db.prepare('VACUUM INTO ?').run(destPath);
    fs.chmodSync(destPath, 0o600);
  } finally {
    db.close();
  }
}

function snapshotTotals(main: string, vec: string): BackupMeta['totals'] {
  const db = openDatabase(main, { readonly: true });
  try {
    let embeddings = 0;
    if (fs.existsSync(vec)) {
      const vectors = openDatabase(vec, { readonly: true });
      try { embeddings = count(vectors, 'embeddings'); } finally { vectors.close(); }
    }
    return {
      nodes: count(db, 'nodes'), edges: count(db, 'edges'), events: count(db, 'events'),
      history: count(db, 'node_history'), usage: count(db, 'usage_log'),
      handoffs: count(db, 'task_handoffs'), embeddings,
    };
  } finally {
    db.close();
  }
}

export function createBackup(core: BackupSource, opts: CreateBackupOptions = {}): BackupEntry {
  const keep = getKeep(opts);
  const root = backupRootDir(core);
  const { dataDir, dbFilename, vecDbFilename, namespace } = core.config;
  const main = path.join(dataDir, dbFilename);
  const vec = path.join(dataDir, vecDbFilename);
  if (!fs.existsSync(main)) throw new Error(`Main database not found: ${main}`);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(root).isDirectory()) throw new Error('Backup root must be a directory');
  const ts = new Date().toISOString();
  const label = slug(opts.label ?? '');
  const dirName = ts.replace(/[:.]/g, '-') + (label ? '_' + label : '');
  const targetDir = path.join(root, dirName);
  fs.mkdirSync(targetDir, { mode: 0o700 });
  let meta: BackupMeta;
  try {
    const destMain = path.join(targetDir, dbFilename);
    const destVec = path.join(targetDir, vecDbFilename);
    snapshotSqlite(main, destMain);
    if (fs.existsSync(vec)) snapshotSqlite(vec, destVec);
    meta = {
      ts, label: opts.label, namespace, totals: snapshotTotals(destMain, destVec),
      source: os.hostname(), engramVersion: ENGRAM_VERSION,
    };
    fs.writeFileSync(path.join(targetDir, 'meta.json'), JSON.stringify(meta, null, 2), { mode: 0o600, flag: 'wx' });
  } catch (err) {
    fs.rmSync(targetDir, { recursive: true, force: true });
    throw err;
  }

  if (!opts.silent) {
    const total = meta.totals.nodes + meta.totals.edges + meta.totals.events + meta.totals.history + meta.totals.usage + meta.totals.embeddings;
    console.log(chalk.green(`✓ Backup created: ${dirName}  (${total} rows)`));
    console.log(chalk.dim(`  ${targetDir}`));
  }

  if (!opts.skipPrune) {
    const pruned = pruneOldBackups(core, keep);
    if (pruned > 0 && !opts.silent) {
      console.log(chalk.dim(`  ${pruned} old backup${pruned === 1 ? '' : 's'} pruned (keeping newest ${keep})`));
    }
  }

  return { id: dirName, path: targetDir, meta };
}

export function listBackups(core: BackupSource): BackupEntry[] {
  const root = backupRootDir(core);
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  const entries: BackupEntry[] = [];
  for (const dir of fs.readdirSync(root)) {
    if (!/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z(?:_[a-z0-9-]+)?$/.test(dir)) continue;
    const full = path.join(root, dir);
    const metadata = path.join(full, 'meta.json');
    try {
      if (!fs.lstatSync(full).isDirectory() || !fs.lstatSync(metadata).isFile()) continue;
      const meta = JSON.parse(fs.readFileSync(metadata, 'utf8')) as BackupMeta;
      if (!meta.totals || !meta.namespace || typeof meta.ts !== 'string' || !Number.isFinite(Date.parse(meta.ts))) continue;
      // A user-supplied parent can be shared. Only harden recognized Engram files.
      fs.chmodSync(full, 0o700);
      for (const name of ['meta.json', core.config.dbFilename, core.config.vecDbFilename]) {
        const file = path.join(full, name);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat?.isFile() && stat.nlink === 1) fs.chmodSync(file, 0o600);
      }
      entries.push({ id: dir, path: full, meta });
    } catch { /* incomplete or unreadable directories are never pruned */ }
  }

  entries.sort((a, b) => b.meta.ts.localeCompare(a.meta.ts));
  return entries;
}

export function pruneOldBackups(core: BackupSource, keep = getKeep({}), protectIds?: ReadonlySet<string>): number {
  parseKeep(keep);
  const all = listBackups(core);
  if (all.length <= keep) return 0;
  const toDelete = all.slice(keep).filter(entry => !protectIds?.has(entry.id));
  const managed = new Set(['meta.json', core.config.dbFilename, core.config.vecDbFilename]);
  let removed = 0;
  for (const entry of toDelete) {
    const files = fs.readdirSync(entry.path, { withFileTypes: true });
    if (files.some(file => !file.isFile() || !managed.has(file.name)
      || fs.lstatSync(path.join(entry.path, file.name)).nlink !== 1)) continue;
    if (!files.some(file => file.name === core.config.dbFilename)) continue;
    for (const file of files) fs.unlinkSync(path.join(entry.path, file.name));
    fs.rmdirSync(entry.path);
    removed++;
  }
  return removed;
}

// ─── CLI runners ─────────────────────────────────────────

export function runListBackups(core: BackupSource): void {
  const all = listBackups(core);
  const root = backupRootDir(core);
  if (all.length === 0) {
    console.log(chalk.gray(`No backups in ${root}`));
    return;
  }
  console.log(chalk.bold(`\n${all.length} backup${all.length === 1 ? '' : 's'} — newest first  (${root})\n`));
  for (const b of all) {
    const totalRows = b.meta.totals.nodes + b.meta.totals.edges + b.meta.totals.events
      + b.meta.totals.history + b.meta.totals.usage + b.meta.totals.embeddings;
    const labelTag = b.meta.label ? `  ${chalk.cyan('[' + b.meta.label + ']')}` : '';
    console.log(`  ${chalk.cyan(b.id)}${labelTag}`);
    console.log(chalk.dim(
      `    ${b.meta.ts}  •  ${totalRows} rows  •  ` +
      `nodes=${b.meta.totals.nodes} edges=${b.meta.totals.edges} ` +
      `events=${b.meta.totals.events} history=${b.meta.totals.history} ` +
      `usage=${b.meta.totals.usage} embeddings=${b.meta.totals.embeddings}`,
    ));
  }
  console.log('');
  console.log(chalk.dim(`  Default retention: ${getKeep({})} backups (override with --keep N or ENGRAM_BACKUP_KEEP env var)`));
  console.log('');
}
