import fs from 'node:fs';
import path from 'node:path';
import * as p from '@clack/prompts';
import chalk from 'chalk';
import type { EngramCore } from '../service.js';
import { openDatabase } from '../db/driver.js';
import { listBackups, createBackup, type BackupEntry } from './backup.js';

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
    console.log(chalk.yellow('No backups found.'));
    console.log(chalk.dim(`  Run \`engram backup\` first to create one.`));
    return;
  }

  let target: BackupEntry | undefined;
  if (opts.latest) {
    target = all[0];
  } else if (opts.id) {
    target = all.find(b => b.id === opts.id || b.meta.label === opts.id);
    if (!target) {
      console.log(chalk.red(`No backup matches: ${opts.id}`));
      console.log(chalk.dim('  Run `engram backups` to list available backups.'));
      return;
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

  if (!opts.noSafetyBackup) {
    console.log(chalk.dim('  Creating safety backup of current state...'));
    // Protect target.id from pruning so restoring the oldest backup can never delete itself!
    createBackup(core, {
      label: 'pre-restore',
      silent: true,
      protectIds: new Set([target.id]),
    });
  }

  // Re-verify the source backup still exists before closing or mutating live DB files.
  if (!fs.existsSync(backupMain)) {
    throw new Error(`Backup '${target.id}' disappeared before restore could copy it: ${backupMain}`);
  }

  // Stage copies to temp files in dataDir first so atomic rename never leaves a half-written DB.
  const tmpMain = `${main}.restore-tmp-${process.pid}`;
  const tmpVec  = `${vec}.restore-tmp-${process.pid}`;
  const hasBackupVec = fs.existsSync(backupVec);
  try {
    fs.copyFileSync(backupMain, tmpMain);
    if (hasBackupVec) fs.copyFileSync(backupVec, tmpVec);
  } catch (err) {
    try { if (fs.existsSync(tmpMain)) fs.unlinkSync(tmpMain); } catch { /* ignore */ }
    try { if (fs.existsSync(tmpVec)) fs.unlinkSync(tmpVec); } catch { /* ignore */ }
    throw err;
  }

  // Close DB connections so we can verify exclusive ownership and overwrite cleanly.
  await core.closeAsync();

  // periphery-08: refuse to overwrite the live DB while another Engram/MCP
  // process still holds it open (otherwise that process keeps writing to an
  // unlinked WAL and its writes silently vanish or diverge).
  if (!opts.force && (hasOtherOpenConnections(main) || hasOtherOpenConnections(vec))) {
    try { if (fs.existsSync(tmpMain)) fs.unlinkSync(tmpMain); } catch { /* ignore */ }
    try { if (fs.existsSync(tmpVec)) fs.unlinkSync(tmpVec); } catch { /* ignore */ }
    throw new Error(
      `Restore aborted: another process currently has the Engram database open (${main}). `
      + `Close running MCP servers / \`engram serve\` first, or pass --force to override.`,
    );
  }

  // Remove WAL/SHM files so the restored DB isn't blended with stale journal.
  for (const ext of ['-wal', '-shm']) {
    for (const f of [main + ext, vec + ext]) {
      if (fs.existsSync(f)) {
        try { fs.unlinkSync(f); } catch { /* ignore */ }
      }
    }
  }

  fs.renameSync(tmpMain, main);
  try { fs.chmodSync(main, 0o600); } catch { /* best-effort */ }
  if (hasBackupVec) {
    fs.renameSync(tmpVec, vec);
    try { fs.chmodSync(vec, 0o600); } catch { /* best-effort */ }
  }

  console.log(chalk.green(`✓ Restored from ${target.id}`));
  if (!opts.noSafetyBackup) {
    console.log(chalk.dim('  (Previous state saved as a "pre-restore" backup. Restore that one to undo.)'));
  }
}
