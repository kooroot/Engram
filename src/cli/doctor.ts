import { MAIN_MIGRATIONS, VEC_MIGRATIONS } from '../db/index.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import chalk from 'chalk';
import { loadConfig } from '../config/index.js';
import { resolveEmbeddingProvider } from '../service.js';
import { renderBanner } from './banner.js';
import { getInstructionStatuses } from './agent-instructions.js';

import { runtime, RUNTIME_REQUIREMENTS } from '../version.js';
import { openDatabase, getSqliteDriverInfo } from '../db/driver.js';
import { vectorModelConflict } from '../db/vector-store.js';
import { LOCAL_MODEL } from '../embeddings/local.js';
import { verifyJournal } from '../db/event-integrity.js';
import { managedHookPath } from './hooks.js';
import { loadTokensFile, resolveTokensFilePath } from '../auth/tokens.js';
import { isPublicNonLoopbackUrl } from '../auth/oauth.js';

type CheckStatus = 'ok' | 'warn' | 'fail';
interface CheckResult {
  status: CheckStatus;
  label: string;
  detail: string;
  fix?: string;
}

async function checkSqliteBindings(): Promise<CheckResult> {
  try {
    const db = openDatabase(':memory:');
    let vecDetail = 'sqlite-vec disabled';
    try {
      db.exec('CREATE VIRTUAL TABLE fts_check USING fts5(content)');
      try {
        const req = createRequire(import.meta.url);
        const sqliteVec = req('sqlite-vec') as { load: (d: unknown) => void };
        sqliteVec.load(db);
        const ver = db.prepare('SELECT vec_version() AS v').get() as { v?: string } | undefined;
        vecDetail = `sqlite-vec ${ver?.v ?? 'loaded'}`;
      } catch {
        // sqlite-vec is optional.
      }
    } finally {
      db.close();
    }
    const info = getSqliteDriverInfo();
    const customSuffix = info.customLib ? `, lib=${info.customLib}` : '';
    return {
      status: 'ok',
      label: 'sqlite driver',
      detail: `${info.driver} (FTS5, ${vecDetail}${customSuffix})`,
    };
  } catch (err) {
    const msg = (err as Error).message;
    return {
      status: 'fail',
      label: 'sqlite driver',
      detail: `load error: ${msg.slice(0, 140)}`,
      fix: `Use ${RUNTIME_REQUIREMENTS} with SQLite FTS5. On macOS with Bun, install Homebrew SQLite for sqlite-vec.`,
    };
  }
}

async function hasCommand(cmd: string): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' });
    child.on('exit', code => resolve(code === 0));
    child.on('error', () => resolve(false));
  });
}

async function mcpList(binary: string): Promise<string | null> {
  return new Promise(resolve => {
    const child = spawn(binary, ['mcp', 'list'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => { out += d; });
    // Some CLIs print to stderr too; merge for matching purposes.
    let err = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', d => { err += d; });
    child.on('error', () => resolve(null));
    child.on('close', code => resolve(code === 0 ? (out + err) : null));
  });
}

/**
 * Strip `//` line comments and `/* ... *\/` block comments from JSONC,
 * respecting string boundaries and escape sequences. Gemini's settings.json
 * is JSONC, so plain JSON.parse fails when users (or other tools) leave
 * comments in the file.
 */
function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  let stringChar = '';
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (inString) {
      if (c === '\\' && i + 1 < text.length) {
        out += c + next;
        i += 2;
        continue;
      }
      if (c === stringChar) inString = false;
      out += c;
      i += 1;
      continue;
    }
    if (c === '"' || c === "'") {
      inString = true;
      stringChar = c;
      out += c;
      i += 1;
      continue;
    }
    if (c === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && next === '*') {
      i += 2;
      while (i < text.length - 1 && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * Direct check of Gemini's MCP config file. `gemini mcp list` only renders to
 * a TTY — when piped it returns 0 with empty stdout, which made our shell-based
 * check report "not registered" even when engram was actually configured.
 */
function geminiHasEngram(): boolean {
  try {
    const settingsPath = path.join(process.env['HOME'] ?? '', '.gemini', 'settings.json');
    if (!fs.existsSync(settingsPath)) return false;
    const raw = fs.readFileSync(settingsPath, 'utf8');
    let json: { mcpServers?: Record<string, unknown> };
    try {
      json = JSON.parse(raw);
    } catch {
      // Settings file likely contains JSONC-style comments — strip them and retry.
      json = JSON.parse(stripJsonc(raw));
    }
    return !!json.mcpServers?.['engram'];
  } catch {
    return false;
  }
}

const MCP_CLIENT_BINARIES = [
  { binary: 'claude', label: 'Claude Code' },
  { binary: 'codex',  label: 'Codex CLI' },
  { binary: 'gemini', label: 'Gemini CLI' },
] as const;

function icon(status: CheckStatus): string {
  if (status === 'ok') return chalk.green('✓');
  if (status === 'warn') return chalk.yellow('!');
  return chalk.red('✗');
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function checkRuntime(): CheckResult {
  return {
    status: runtime.supported ? 'ok' : 'fail',
    label: 'runtime version',
    detail: `${runtime.label} (${runtime.engine}:sqlite)`,
    fix: runtime.supported ? undefined : `Install ${RUNTIME_REQUIREMENTS}.`,
  };
}

function checkBuild(): CheckResult {
  const here = fileURLToPath(import.meta.url);
  const dist = path.resolve(path.dirname(here), '..', 'index.js');
  if (fs.existsSync(dist)) {
    return { status: 'ok', label: 'build output', detail: dist };
  }
  return {
    status: 'fail',
    label: 'build output',
    detail: 'dist/index.js missing',
    fix: 'Run `bun run build` in the engram repo.',
  };
}

function checkDataDir(dataDir: string): CheckResult {
  try {
    const stat = fs.statSync(dataDir);
    if (!stat.isDirectory()) {
      return { status: 'fail', label: 'data directory', detail: `${dataDir} exists but is not a directory` };
    }
    try {
      fs.accessSync(dataDir, fs.constants.W_OK);
    } catch {
      return { status: 'fail', label: 'data directory', detail: `${dataDir} not writable`, fix: `chmod u+w ${dataDir}` };
    }
    const exposed = (stat.mode & 0o077) !== 0;
    return {
      status: exposed ? 'warn' : 'ok',
      label: 'data directory',
      detail: `${dataDir} (writable, mode ${(stat.mode & 0o777).toString(8)})`,
      ...(exposed ? { fix: 'Use a private directory for Engram data. Leave shared directory permissions intact.' } : {}),
    };
  } catch {
    return {
      status: 'warn',
      label: 'data directory',
      detail: `${dataDir} does not exist yet`,
      fix: `mkdir -p ${dataDir}  (or run: engram onboard)`,
    };
  }
}

function checkDbFile(filePath: string, label: string): CheckResult {
  if (!fs.existsSync(filePath)) {
    return {
      status: 'warn',
      label,
      detail: 'not created yet (will initialize on first use)',
    };
  }
  const { size } = fs.statSync(filePath);
  return { status: 'ok', label, detail: `${filePath} (${fmtSize(size)})` };
}

async function checkEmbeddingProvider(): Promise<CheckResult> {
  const config = loadConfig();
  const provider = config.embedding.provider;
  if (provider === 'none') {
    return { status: 'warn', label: 'embedding provider', detail: 'none (semantic search disabled)' };
  }
  try {
    const instance = resolveEmbeddingProvider(config);
    if (!instance) {
      return { status: 'warn', label: 'embedding provider', detail: `${provider} → not instantiated` };
    }
    // Quick liveness probe
    try {
      const vec = await instance.embed('engram ping');
      if (!Array.isArray(vec) || vec.length === 0) throw new Error('empty embedding returned');
      const name = provider === 'local' ? 'local ' + LOCAL_MODEL : provider;
      return { status: 'ok', label: 'embedding provider', detail: `${name} (dim=${vec.length})` };
    } catch (err) {
      return {
        status: 'fail',
        label: 'embedding provider',
        detail: `${provider} — probe failed: ${(err as Error).message.slice(0, 120)}`,
        fix: provider === 'shell'
          ? 'Check ENGRAM_EMBEDDING_CMD produces JSON on stdout.'
          : provider === 'openai'
            ? 'Verify OPENAI_API_KEY is valid.'
            : undefined,
      };
    }
  } catch (err) {
    return {
      status: 'fail',
      label: 'embedding provider',
      detail: `${provider} — config error: ${(err as Error).message}`,
    };
  }
}

export function checkMemoryHealth({ dataDir, dbFilename, vecDbFilename, embedding }: ReturnType<typeof loadConfig>): CheckResult {
  const mainDb = path.join(dataDir, dbFilename);
  if (!fs.existsSync(mainDb)) {
    return { status: 'ok', label: 'memory health', detail: 'no DB yet (will initialize on first use)' };
  }

  // periphery-17 + storage-11: open read-only to verify SQLite integrity & event checksum chain
  let db: ReturnType<typeof openDatabase> | null = null;
  try {
    db = openDatabase(mainDb, { readonly: true });
    db.pragma('busy_timeout = 2000');
    const qc = db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
    if (qc?.quick_check !== 'ok') {
      return {
        status: 'fail',
        label: 'memory health',
        detail: `SQLite quick_check failed: ${qc?.quick_check ?? 'unknown'}`,
        fix: 'Restore from a clean backup (`engram restore`) or run SQLite `.recover`.',
      };
    }
    const ftsMismatch = (db.prepare(`
      SELECT COUNT(*) AS n
      FROM (
        SELECT n.rowid
        FROM nodes n
        LEFT JOIN nodes_fts f ON f.rowid = n.rowid
        WHERE n.archived = 0 AND (
          f.rowid IS NULL OR f.id IS NOT n.id OR f.namespace IS NOT n.namespace
          OR f.name IS NOT n.name OR f.type IS NOT n.type
          OR f.summary IS NOT COALESCE(n.summary, '') OR f.properties IS NOT n.properties
        )
        UNION ALL
        SELECT f.rowid
        FROM nodes_fts f
        LEFT JOIN nodes n ON n.rowid = f.rowid
        WHERE n.rowid IS NULL OR n.archived != 0
      )
    `).get() as { n: number }).n;
    if (ftsMismatch !== 0) {
      return {
        status: 'fail', label: 'memory health',
        detail: `FTS index mismatch (${ftsMismatch} missing, stale, or divergent row(s))`,
        fix: 'Restore a clean backup or rebuild the FTS index from active nodes.',
      };
    }

    const vecPath = path.join(dataDir, vecDbFilename);
    const vec = fs.existsSync(vecPath) ? openDatabase(vecPath, { readonly: true }) : null;
    try {
      for (const [label, conn, known] of [['main', db, MAIN_MIGRATIONS], ['vector', vec, VEC_MIGRATIONS]] as const) {
        if (!conn) continue;
        if (conn === vec && (conn.prepare('PRAGMA quick_check').get() as { quick_check: string })?.quick_check !== 'ok') {
          return { status: 'fail', label: 'memory health', detail: 'Vector database SQLite quick_check failed' };
        }
        const applied = new Set((conn.prepare('SELECT name FROM _migrations').all() as { name: string }[]).map(r => r.name));
        const unknown = [...applied].filter(name => !(known as readonly string[]).includes(name));
        const pending = known.filter(name => !applied.has(name));
        if (unknown.length || pending.length) {
          return {
            status: 'fail', label: 'memory health',
            detail: `${label} migration mismatch (unknown=${unknown.join(',') || 'none'}, pending=${pending.join(',') || 'none'})`,
            fix: 'Use the Engram binary that owns this database schema.',
          };
        }
      }
      if (vec && embedding.provider !== 'none') {
        const conflict = vectorModelConflict(vec, embedding.provider === 'local' ? LOCAL_MODEL : null);
        if (conflict) return { status: 'fail', label: 'memory health', detail: conflict };
        const row = vec.prepare("SELECT sql FROM sqlite_schema WHERE name='vec_embeddings'").get() as { sql: string } | undefined;
        const width = row?.sql.match(/float\[(\d+)\]/i)?.[1];
        if (width && Number(width) !== embedding.dimension) {
          return { status: 'fail', label: 'memory health', detail: `Vector dimension mismatch: index ${width}, provider ${embedding.dimension}` };
        }
      }
    } finally {
      vec?.close();
    }

    const chain = verifyJournal(db);
    if (!chain.valid) {
      return {
        status: 'fail', label: 'memory health',
        detail: `event checksum chain mismatch through event #${chain.brokenAt} (namespace=${chain.namespace})`,
        fix: 'Inspect recent imports/edits or verify backups.',
      };
    }
    if (chain.unsealed) {
      return {
        status: 'warn', label: 'memory health',
        detail: 'Content checksums verified. Metadata and tail protection have not been initialized.',
        fix: 'Stop old writers, run engram status, then repeat this check.',
      };
    }
  } catch (err) {
    return {
      status: 'fail',
      label: 'memory health',
      detail: `failed to open DB read-only: ${(err as Error).message.slice(0, 120)}`,
    };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }

  const stat = fs.statSync(mainDb);
  const sizeMb = stat.size / (1024 * 1024);
  if (sizeMb < 5) {
    return { status: 'ok', label: 'memory health', detail: `${sizeMb.toFixed(1)} MB — quick_check & event chain ok` };
  }
  if (sizeMb < 50) {
    return {
      status: 'ok',
      label: 'memory health',
      detail: `${sizeMb.toFixed(1)} MB — quick_check & event chain ok (periodic \`engram maintenance\` recommended)`,
    };
  }
  return {
    status: 'warn',
    label: 'memory health',
    detail: `${sizeMb.toFixed(1)} MB — quick_check ok; consider \`engram maintenance\` to prune stale nodes`,
    fix: 'Run: engram maintenance --dry-run  (preview before applying)',
  };
}

function checkAgentInstructions(): CheckResult {
  const statuses = getInstructionStatuses();
  const installed = statuses.filter(s => s.hasEngramSection).map(s => s.file.clientId);
  const filesPresent = statuses.filter(s => s.exists).map(s => s.file.clientId);
  if (filesPresent.length === 0) {
    return {
      status: 'warn',
      label: 'agent instructions',
      detail: 'no AI CLI instruction files found (CLAUDE.md / AGENTS.md / GEMINI.md)',
    };
  }
  const missing = filesPresent.filter(id => !installed.includes(id));
  if (missing.length === 0) {
    return {
      status: 'ok',
      label: 'agent instructions',
      detail: `Engram section installed in ${installed.join(', ')}`,
    };
  }
  return {
    status: 'warn',
    label: 'agent instructions',
    detail: installed.length > 0
      ? `installed: ${installed.join(', ')}; missing: ${missing.join(', ')}`
      : `not installed in ${missing.join(', ')}`,
    fix: 'Run: engram onboard  (will offer to add the section to each file)',
  };
}

function checkLifecycleHooks(): CheckResult {
  const configs = [
    path.join(os.homedir(), '.claude', 'settings.json'),
    path.join(os.homedir(), '.codex', 'hooks.json'),
    path.join(os.homedir(), '.gemini', 'settings.json'),
  ];
  let configured = 0;
  const legacy: string[] = [];
  const missingScripts: string[] = [];
  const missingBinaries: string[] = [];
  for (const configPath of configs) {
    if (!fs.existsSync(configPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
        hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
      };
      for (const [event, groups] of Object.entries(parsed.hooks ?? {})) {
        for (const group of groups ?? []) {
          for (const hook of group.hooks ?? []) {
            const command = hook.command ?? '';
            const managed = managedHookPath(command);
            if (!managed && !command.includes('.engram/hooks/')) continue;
            configured++;
            if (event === 'Stop' && command.includes('autosave')) legacy.push(configPath);
            const match = command.match(/^node\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
            const script = managed ?? match?.[1] ?? match?.[2] ?? match?.[3];
            if (script?.endsWith('.mjs')) {
              if (!fs.existsSync(script)) {
                missingScripts.push(script);
              } else {
                const body = fs.readFileSync(script, 'utf8');
                const binLiteral = body.match(/const ENGRAM_BIN = ("(?:[^"\\]|\\.)*");/s)?.[1];
                if (binLiteral) {
                  const bin = JSON.parse(binLiteral) as string;
                  if (path.isAbsolute(bin) && !fs.existsSync(bin)) missingBinaries.push(bin);
                }
              }
            }
          }
        }
      }
    } catch {
      return {
        status: 'warn', label: 'lifecycle hooks',
        detail: `could not parse ${configPath}`,
        fix: 'Fix the hook configuration JSON and run `engram onboard` again.',
      };
    }
  }
  if (legacy.length || missingScripts.length || missingBinaries.length) {
    return {
      status: 'warn', label: 'lifecycle hooks',
      detail: `${legacy.length} legacy per-turn autosave hook(s), ${missingScripts.length} missing script(s), ${missingBinaries.length} missing Engram binary target(s)`,
      fix: 'Run `engram onboard` to install SessionEnd autosave hooks.',
    };
  }
  return {
    status: 'ok', label: 'lifecycle hooks',
    detail: configured > 0 ? `${configured} configured hook handler(s) validated` : 'not installed (optional)',
  };
}

async function checkMcpClientRegistration(client: { binary: string; label: string }): Promise<CheckResult> {
  const hasCli = await hasCommand(client.binary);
  if (!hasCli) {
    return { status: 'warn', label: `${client.binary} mcp`, detail: `${client.binary} CLI not found (skipped)` };
  }

  // Gemini CLI: `gemini mcp list` only outputs in a TTY, so go straight to its config file.
  if (client.binary === 'gemini') {
    if (geminiHasEngram()) {
      return { status: 'ok', label: `${client.binary} mcp`, detail: `engram is registered (${client.label})` };
    }
    return {
      status: 'warn',
      label: `${client.binary} mcp`,
      detail: `engram not registered with ${client.label}`,
      fix: 'Run: engram onboard',
    };
  }

  const list = await mcpList(client.binary);
  if (list === null) {
    return { status: 'warn', label: `${client.binary} mcp`, detail: `\`${client.binary} mcp list\` failed` };
  }
  if (/\bengram\b/.test(list)) {
    return { status: 'ok', label: `${client.binary} mcp`, detail: `engram is registered (${client.label})` };
  }
  return {
    status: 'warn',
    label: `${client.binary} mcp`,
    detail: `engram not registered with ${client.label}`,
    fix: 'Run: engram onboard',
  };
}

function printRow(r: CheckResult): void {
  console.log(`  ${icon(r.status)} ${r.label.padEnd(22)} ${chalk.dim(r.detail)}`);
  if (r.fix) console.log(`    ${chalk.dim('→')} ${chalk.cyan(r.fix)}`);
}

function getPackageDir(): string {
  const here = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(here), '..', '..');
}

function findNativeModuleDir(name: string, fromDir: string): string | null {
  try {
    const req = createRequire(path.join(fromDir, 'package.json'));
    const pkgJsonPath = req.resolve(`${name}/package.json`);
    return path.dirname(pkgJsonPath);
  } catch {
    return null;
  }
}

export interface DoctorOptions {
  quiet?: boolean;
  remote?: boolean;
  url?: string;
}

export async function checkRemoteAuth(dataDir: string): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const tokensPath = resolveTokensFilePath(dataDir);
  if (tokensPath) {
    try {
      const cfg = loadTokensFile(tokensPath);
      checks.push({
        status: 'ok', label: 'tokens.yaml',
        detail: `${tokensPath} (${cfg.tokens.length} tokens, ${cfg.oauth_clients.length} OAuth clients)`,
      });
    } catch (err) {
      const permissions = (err as Error).message.includes('chmod 600');
      checks.push({
        status: 'fail', label: 'tokens.yaml',
        detail: permissions ? `Unsafe file permissions: ${tokensPath}` : `Unreadable or invalid token file: ${tokensPath}`,
        fix: permissions ? `chmod 600 ${tokensPath}` : 'Check the file path and tokens.yaml syntax (see docs/REMOTE_MCP.md).',
      });
    }
  } else if (process.env['ENGRAM_API_TOKEN']) {
    checks.push({
      status: 'warn',
      label: 'tokens.yaml',
      detail: 'not found (falling back to ENGRAM_API_TOKEN wildcard auth)',
      fix: 'Create ~/.engram/tokens.yaml for per-agent agent_id and scope isolation.',
    });
  } else {
    checks.push({
      status: 'warn',
      label: 'remote auth',
      detail: 'no tokens.yaml and no ENGRAM_API_TOKEN (server runs unauthenticated!)',
      fix: 'Create ~/.engram/tokens.yaml before exposing /mcp over a public tunnel.',
    });
  }

  const publicUrl = process.env['ENGRAM_PUBLIC_URL'];
  const hasApprovalSecret = Boolean(process.env['ENGRAM_OAUTH_APPROVAL_SECRET']);
  const hasAutoApprove = process.env['ENGRAM_OAUTH_AUTO_APPROVE'] === '1';
  const hasDynamicRegistration = process.env['ENGRAM_OAUTH_DYNAMIC_REGISTRATION'] === '1';
  if (hasAutoApprove && hasDynamicRegistration) {
    checks.push({
      status: 'fail',
      label: 'oauth approval guard',
      detail: 'Dynamic registration cannot be combined with automatic approval',
      fix: 'Disable ENGRAM_OAUTH_AUTO_APPROVE and configure ENGRAM_OAUTH_APPROVAL_SECRET.',
    });
  }
  if (publicUrl && isPublicNonLoopbackUrl(publicUrl) && !(hasAutoApprove && hasDynamicRegistration)) {
    if (!hasApprovalSecret && !hasAutoApprove) {
      checks.push({
        status: 'fail',
        label: 'oauth approval guard',
        detail: `ENGRAM_PUBLIC_URL (${publicUrl}) set without ENGRAM_OAUTH_APPROVAL_SECRET — /authorize is fail-closed`,
        fix: 'Set ENGRAM_OAUTH_APPROVAL_SECRET in your environment before connecting OAuth 2.1 clients.',
      });
    } else if (hasApprovalSecret) {
      checks.push({
        status: 'ok',
        label: 'oauth approval guard',
        detail: 'ENGRAM_OAUTH_APPROVAL_SECRET configured for public /authorize',
      });
    } else {
      checks.push({
        status: 'warn',
        label: 'oauth approval guard',
        detail: 'ENGRAM_OAUTH_AUTO_APPROVE=1 active on a public URL',
        fix: 'Prefer ENGRAM_OAUTH_APPROVAL_SECRET over ENGRAM_OAUTH_AUTO_APPROVE=1 on public endpoints.',
      });
    }
  }

  const hasCloudflared = await hasCommand('cloudflared');
  const hasTailscale = await hasCommand('tailscale');
  if (hasCloudflared || hasTailscale) {
    const available = [
      hasCloudflared ? 'cloudflared' : null,
      hasTailscale ? 'tailscale' : null,
    ].filter(Boolean).join(', ');
    checks.push({
      status: 'ok',
      label: 'https tunnel',
      detail: `available: ${available}`,
    });
  } else {
    checks.push({
      status: 'warn',
      label: 'https tunnel',
      detail: 'neither cloudflared nor tailscale found on PATH',
      fix: 'Install `brew install cloudflared` or Tailscale Funnel (see docs/REMOTE_MCP.md).',
    });
  }

  return checks;
}

async function checkRemoteEndpoint(baseUrl: string): Promise<CheckResult[]> {
  const trimmed = baseUrl.replace(/\/+$/, '');
  const checks: CheckResult[] = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const healthRes = await fetch(`${trimmed}/api/health`, { signal: controller.signal });
    if (!healthRes.ok) {
      checks.push({
        status: 'fail',
        label: 'remote /api/health',
        detail: `HTTP ${healthRes.status} from ${trimmed}/api/health`,
      });
    } else {
      const json = await healthRes.json() as { version?: string; mcp?: boolean; auth?: boolean };
      checks.push({
        status: 'ok',
        label: 'remote /api/health',
        detail: `${trimmed} v${json.version ?? '?'} (mcp=${Boolean(json.mcp)}, auth=${Boolean(json.auth)})`,
      });
    }

    const oauthRes = await fetch(`${trimmed}/.well-known/oauth-authorization-server`, { signal: controller.signal });
    if (oauthRes.ok) {
      const meta = await oauthRes.json() as { issuer?: string; token_endpoint?: string };
      checks.push({
        status: 'ok',
        label: 'oauth 2.1 metadata',
        detail: `issuer=${meta.issuer ?? '?'} token=${meta.token_endpoint ?? '?'}`,
      });
    } else {
      checks.push({
        status: 'warn',
        label: 'oauth 2.1 metadata',
        detail: `HTTP ${oauthRes.status} from /.well-known/oauth-authorization-server`,
      });
    }

    const mcpRes = await fetch(`${trimmed}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      signal: controller.signal,
    });
    if (mcpRes.status === 401) {
      const wwwAuth = mcpRes.headers.get('www-authenticate') ?? '';
      checks.push({
        status: 'ok',
        label: 'remote /mcp gate',
        detail: `auth enforced (401${wwwAuth.includes('resource_metadata') ? ' + OAuth resource_metadata' : ''})`,
      });
    } else if (mcpRes.ok || mcpRes.status === 400) {
      checks.push({
        status: 'ok',
        label: 'remote /mcp gate',
        detail: `reachable (HTTP ${mcpRes.status})`,
      });
    } else {
      checks.push({
        status: 'warn',
        label: 'remote /mcp gate',
        detail: `unexpected HTTP ${mcpRes.status}`,
      });
    }
  } catch (err) {
    checks.push({
      status: 'warn',
      label: 'remote server probe',
      detail: `unreachable at ${trimmed} (${(err as Error).message.slice(0, 80)})`,
      fix: 'Start the server with `engram serve --port 3333` (or pass `--url https://...`).',
    });
  } finally {
    clearTimeout(timer);
  }
  return checks;
}

export async function runDoctor(options: DoctorOptions = {}): Promise<void> {
  if (!options.quiet) {
    console.log(renderBanner());
  }
  console.log(chalk.bold(options.remote ? '\nEngram Doctor (Remote MCP)\n' : '\nEngram Doctor\n'));

  const config = loadConfig();
  const dataDir = config.dataDir;
  const mainDb = path.join(dataDir, config.dbFilename);
  const vecDb = path.join(dataDir, config.vecDbFilename);

  const results: CheckResult[] = [];
  results.push(checkRuntime());
  results.push(checkBuild());
  let bindingsResult = await checkSqliteBindings();
  results.push(bindingsResult);
  results.push(checkDataDir(dataDir));
  results.push(checkDbFile(mainDb, 'main db'));
  results.push(checkDbFile(vecDb, 'vector db'));
  if (bindingsResult.status !== 'fail') {
    results.push(await checkEmbeddingProvider());
  }
  for (const client of MCP_CLIENT_BINARIES) {
    results.push(await checkMcpClientRegistration(client));
  }
  results.push(checkAgentInstructions());
  results.push(checkLifecycleHooks());
  results.push(checkMemoryHealth(config));

  const authChecks = await checkRemoteAuth(config.dataDir);
  results.push(...authChecks.filter(r => options.remote || (r.label === 'tokens.yaml' && r.status === 'fail')));
  if (options.remote) {
    const probeUrl = options.url ?? process.env['ENGRAM_PUBLIC_URL'] ?? 'http://127.0.0.1:3333';
    results.push(...await checkRemoteEndpoint(probeUrl));
  }

  results.forEach(printRow);

  const fails = results.filter(r => r.status === 'fail').length;
  const warns = results.filter(r => r.status === 'warn').length;

  console.log('');

  if (fails > 0) {
    console.log(chalk.red(`${fails} fail${fails === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'}.`));
    if (results.some(r => r.label === 'sqlite driver' && r.status === 'fail')) {
      console.log(chalk.dim(`  Tip: reinstall Engram with ${RUNTIME_REQUIREMENTS}.`));
    }
    process.exitCode = 1;
  } else if (warns > 0) {
    console.log(chalk.yellow(`${warns} warning${warns === 1 ? '' : 's'}, no failures.`));
  } else {
    console.log(chalk.green('All checks passed.'));
  }
  console.log('');
}
