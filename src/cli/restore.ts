import fs from 'node:fs';
import path from 'node:path';
import * as p from '@clack/prompts';
import chalk from 'chalk';
import type { EngramCore } from '../service.js';
import { openDatabase } from '../db/driver.js';
import { listBackups, createBackup, pruneOldBackups, type BackupEntry } from './backup.js';

export interface RestoreOptions {
  id?: string;
  latest?: boolean;
  yes?: boolean;
  noSafetyBackup?: boolean;
  /** Override live-connection guard (DANGEROUS: other processes may lose writes). */
  force?: boolean;
}

/**
 * Detect whether another live process (e.g. an idle Claude Code / Codex MCP
 * server or `engram serve`) still has the SQLite WAL database open.
 * Attempting `PRAGMA journal_mode = DELETE` requires exclusive access to the
 * WAL -shm file and fails with SQLITE_BUSY whenever any other connection exists.
 */
export function hasOtherOpenConnections(dbPath: string): boolean {
  if (!fs.existsSync(dbPath)) return false;
  let probe: ReturnType<typeof openDatabase> | null = null;
  try {
    probe = openDatabase(dbPath);
    probe.exec('PRAGMA busy_timeout = 100');
    const rows = probe.pragma('journal_mode = DELETE');
    const mode = Array.isArray(rows)
      ? String((rows[0] as { journal_mode?: unknown } | undefined)?.journal_mode ?? '').toLowerCase()
      : '';
    if (mode !== 'delete') return true;
    // Restore WAL mode cleanly before closing the probe
    probe.exec('PRAGMA journal_mode = WAL');
    return false;
  } catch {
    return true;
  } finally {
    try { probe?.close(); } catch { /* ignore */ }
  }
}

export async function runRestore(core: EngramCore, opts: RestoreOptions): Promise<void> {
  const all = listBackups(core);
  if (all.length === 0) {
    throw new Error('No backups found. Run `engram backup` first.');
  }

  let target: BackupEntry | undefined;
  if (opts.latest) {
    target = all[0];
  } else if (opts.id) {
    target = all.find(b => b.id === opts.id || b.meta.label === opts.id);
    if (!target) {
      throw new Error(`No backup matches: ${opts.id}. Run engram backups to list available backups.`);
    }
  } else {
    const selected = await p.select<string>({
      message: 'Pick a backup to restore:',
      options: all.map(b => {
        const total = b.meta.totals.nodes + b.meta.totals.edges + b.meta.totals.events;
        return {
          value: b.id,
          label: b.meta.label ? `${b.id}  [${b.meta.label}]` : b.id,
          hint: `${b.meta.ts}  ·  ${total} rows`,
        };
      }),
    });
    if (p.isCancel(selected)) {
      console.log(chalk.gray('Cancelled.'));
      return;
    }
    target = all.find(b => b.id === selected)!;
  }

  console.log(chalk.bold(`\nRestore: ${target.id}\n`));
  console.log(chalk.dim(`  ts:        ${target.meta.ts}`));
  if (target.meta.label) console.log(chalk.dim(`  label:     ${target.meta.label}`));
  console.log(chalk.dim(`  contents:  nodes=${target.meta.totals.nodes} edges=${target.meta.totals.edges} events=${target.meta.totals.events}`));
  console.log('');
  console.log(chalk.yellow('  ⚠ This will REPLACE the current database with the backup.'));
  if (!opts.noSafetyBackup) {
    console.log(chalk.dim('    A "pre-restore" safety backup of the current state is created first.'));
  } else {
    console.log(chalk.red('    --no-safety-backup: current state will be lost permanently.'));
  }
  console.log('');

  if (!opts.yes) {
    const confirmed = await p.confirm({
      message: 'Replace current data with this backup?',
      initialValue: false,
    });
    if (p.isCancel(confirmed) || !confirmed) {
      console.log(chalk.gray('Cancelled.'));
      return;
    }
  }

  const main = path.join(core.config.dataDir, core.config.dbFilename);
  const vec  = path.join(core.config.dataDir, core.config.vecDbFilename);
  const backupMain = path.join(target.path, core.config.dbFilename);
  const backupVec  = path.join(target.path, core.config.vecDbFilename);

  if (!fs.existsSync(backupMain)) {
    throw new Error(`Backup '${target.id}' is missing main database file: ${backupMain}`);
  }

  const tmpMain = `${main}.restore-tmp-${process.pid}`;
  const tmpVec = `${vec}.restore-tmp-${process.pid}`;
  const hasBackupVec = fs.existsSync(backupVec);
  let safety: BackupEntry | undefined;
  let replacing = false;
  try {
    fs.copyFileSync(backupMain, tmpMain);
    if (hasBackupVec) fs.copyFileSync(backupVec, tmpVec);
    if (!opts.noSafetyBackup) {
      await core.stateTree.drainCallbacks();
      // The live connection is needed to take a snapshot. Only a successful
      // restore may advance the retention window.
      safety = createBackup(core, { label: 'pre-restore', silent: true, skipPrune: true });
    }

    await core.closeAsync();
    if (!opts.force && (hasOtherOpenConnections(main) || hasOtherOpenConnections(vec))) {
      throw new Error(
        `Restore aborted: another process currently has the Engram database open (${main}). ` +
        'Close running MCP servers and engram serve before retrying.',
      );
    }

    replacing = true;
    for (const db of [main, vec]) {
      for (const ext of ['-wal', '-shm']) fs.rmSync(db + ext, { force: true });
    }
    fs.chmodSync(tmpMain, 0o600);
    fs.renameSync(tmpMain, main);
    if (hasBackupVec) {
      fs.chmodSync(tmpVec, 0o600);
      fs.renameSync(tmpVec, vec);
    } else {
      // Never mix a restored database with another snapshot's vectors.
      fs.rmSync(vec, { force: true });
    }
    if (safety) pruneOldBackups(core, undefined, new Set([target.id, safety.id]));
  } finally {
    for (const copy of [tmpMain, tmpVec]) fs.rmSync(copy, { force: true });
    if (safety && !replacing) fs.rmSync(safety.path, { recursive: true, force: true });
  }

  console.log(chalk.green(`✓ Restored from ${target.id}`));
  if (!opts.noSafetyBackup) {
    console.log(chalk.dim('  (Previous state saved as a "pre-restore" backup. Restore that one to undo.)'));
  }
}
