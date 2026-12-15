import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import chalk from 'chalk';
import { loadConfig } from '../config/index.js';
import { resolveEmbeddingProvider } from '../service.js';
import { renderBanner } from './banner.js';
import { getInstructionStatuses } from './agent-instructions.js';

import { openDatabase, getSqliteDriverInfo } from '../db/driver.js';
import { EventLog } from '../db/event-log.js';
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
      const req = createRequire(import.meta.url);
      const sqliteVec = req('sqlite-vec') as { load: (d: unknown) => void };
      sqliteVec.load(db);
      const ver = db.prepare('SELECT vec_version() AS v').get() as { v?: string } | undefined;
      vecDetail = `sqlite-vec ${ver?.v ?? 'loaded'}`;
    } catch {
      // sqlite-vec optional
    }
    db.close();
    const info = getSqliteDriverInfo();
    const customSuffix = info.customLib ? `, lib=${info.customLib}` : '';
    return {
      status: 'ok',
      label: 'sqlite driver',
      detail: `${info.driver} (${vecDetail}${customSuffix})`,
    };
  } catch (err) {
    const msg = (err as Error).message;
    return {
      status: 'fail',
      label: 'sqlite driver',
      detail: `load error: ${msg.slice(0, 140)}`,
      fix: 'Run with Bun (`bun >= 1.2`) or Node.js (`>= 22.5`). On macOS with Bun, install Homebrew sqlite (`brew install sqlite`) for sqlite-vec.',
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

async function checkNode(): Promise<CheckResult> {
  const bunVer = (process.versions as Record<string, string | undefined>)['bun'];
  if (bunVer) {
    return { status: 'ok', label: 'runtime version', detail: `Bun v${bunVer} (native bun:sqlite)` };
  }
  const [majorStr, minorStr] = process.versions.node.split('.');
  const major = Number(majorStr);
  const minor = Number(minorStr ?? 0);
  if (major > 22 || (major === 22 && minor >= 5)) {
    return { status: 'ok', label: 'runtime version', detail: `Node v${process.versions.node} (≥ 22.5, node:sqlite)` };
  }
  return {
    status: 'fail',
    label: 'runtime version',
    detail: `Node v${process.versions.node} (need Bun ≥ 1.2 or Node ≥ 22.5 for node:sqlite)`,
    fix: 'Install Bun (`curl -fsSL https://bun.sh/install | bash`) or upgrade Node.js ≥ 22.5.',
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
    return { status: 'ok', label: 'data directory', detail: `${dataDir} (writable)` };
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
      return { status: 'ok', label: 'embedding provider', detail: `${provider} (dim=${vec.length})` };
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

function checkMemoryHealth(dataDir: string, namespace: string, dbFilename: string): CheckResult {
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
    const evLog = new EventLog(db, namespace);
    const chain = evLog.verifyIntegrity();
    if (!chain.valid) {
      return {
        status: 'warn',
        label: 'memory health',
        detail: `event checksum chain mismatch at event #${chain.brokenAt} (namespace=${namespace})`,
        fix: 'Inspect recent imports/edits or verify backups.',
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

async function runCommand(cmd: string, args: string[], cwd: string): Promise<boolean> {
  return new Promise(resolve => {
    console.log(chalk.dim(`  $ cd ${cwd}`));
    console.log(chalk.dim(`  $ ${cmd} ${args.join(' ')}`));
    const child = spawn(cmd, args, { cwd, stdio: 'inherit' });
    child.on('error', () => resolve(false));
    child.on('close', code => resolve(code === 0));
  });
}

// Probes bindings in a fresh child process so parent's module cache doesn't hide a freshly-built .node
async function probeBindingsInChild(fromDir: string): Promise<boolean> {
  return new Promise(resolve => {
    const script = `
      (async () => {
        try {
          const { openDatabase } = await import('./dist/db/driver.js');
          const db = openDatabase(':memory:');
          db.close();
          process.exit(0);
        } catch { process.exit(1); }
      })();
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: 'ignore',
      cwd: fromDir,
    });
    child.on('error', () => resolve(false));
    child.on('exit', code => resolve(code === 0));
  });
}

async function attemptAutoFix(): Promise<boolean> {
  const pkgDir = getPackageDir();
  console.log(chalk.bold('\n  Attempting auto-fix for sqlite-vec extension…\n'));

  const vecDir = findNativeModuleDir('sqlite-vec', pkgDir);
  if (vecDir) {
    console.log(chalk.dim(`  Found sqlite-vec at ${vecDir}`));
    const hasNpm = await hasCommand('npm');
    if (hasNpm) {
      await runCommand('npm', ['install', '--no-save'], vecDir);
    }
  }
  return probeBindingsInChild(pkgDir);
}

export interface DoctorOptions {
  fix?: boolean;
  quiet?: boolean;
  remote?: boolean;
  url?: string;
}

async function checkRemoteAuth(dataDir: string): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const tokensPath = resolveTokensFilePath(dataDir);
  if (tokensPath && fs.existsSync(tokensPath)) {
    try {
      const cfg = loadTokensFile(tokensPath);
      const stat = fs.statSync(tokensPath);
      const worldReadable = (stat.mode & 0o077) !== 0;
      checks.push({
        status: worldReadable ? 'warn' : 'ok',
        label: 'tokens.yaml',
        detail: `${tokensPath} (${cfg.tokens.length} tokens, ${cfg.oauth_clients.length} OAuth clients${worldReadable ? ' — loose perms!' : ''})`,
        ...(worldReadable ? { fix: `chmod 600 ${tokensPath}` } : {}),
      });
    } catch (err) {
      checks.push({
        status: 'fail',
        label: 'tokens.yaml',
        detail: `invalid schema at ${tokensPath}: ${(err as Error).message.slice(0, 120)}`,
        fix: 'Fix tokens.yaml syntax (see docs/REMOTE_MCP.md).',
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
  if (publicUrl && isPublicNonLoopbackUrl(publicUrl)) {
    const hasApprovalSecret = Boolean(process.env['ENGRAM_OAUTH_APPROVAL_SECRET']);
    const hasAutoApprove = process.env['ENGRAM_OAUTH_AUTO_APPROVE'] === '1';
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
  results.push(await checkNode());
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
  results.push(checkMemoryHealth(config.dataDir, config.namespace, config.dbFilename));

  if (options.remote) {
    results.push(...await checkRemoteAuth(config.dataDir));
    const probeUrl = options.url ?? process.env['ENGRAM_PUBLIC_URL'] ?? 'http://127.0.0.1:3333';
    results.push(...await checkRemoteEndpoint(probeUrl));
  }

  results.forEach(printRow);

  const fails = results.filter(r => r.status === 'fail').length;
  const warns = results.filter(r => r.status === 'warn').length;

  console.log('');

  // Auto-fix path: attemptAutoFix verifies success via a child process probe,
  // so we don't need an in-process recheck (which can hit stale module caches).
  if (options.fix && bindingsResult.status === 'fail') {
    const fixed = await attemptAutoFix();
    console.log('');
    if (fixed) {
      console.log(chalk.green('  ✓ SQLite driver and extension verified.'));
      console.log(chalk.dim('  Run `engram doctor` again (without --fix) to see the green check.'));
      console.log('');
      process.exitCode = 0;
      return;
    }
    console.log(chalk.red('  Auto-fix did not succeed. Manual options:'));
    console.log(chalk.cyan(`    bun install -g @kooroot/engram          # reinstall with Bun`));
    console.log(chalk.cyan(`    brew install sqlite                     # macOS libsqlite3 for sqlite-vec`));
    console.log('');
    process.exitCode = 1;
    return;
  }

  if (fails > 0) {
    console.log(chalk.red(`${fails} fail${fails === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'}.`));
    if (results.some(r => r.label === 'sqlite driver' && r.status === 'fail')) {
      console.log(chalk.dim('  Tip: re-run with `engram doctor --fix` or run with Bun >= 1.2 / Node >= 22.5.'));
    }
    process.exitCode = 1;
  } else if (warns > 0) {
    console.log(chalk.yellow(`${warns} warning${warns === 1 ? '' : 's'}, no failures.`));
  } else {
    console.log(chalk.green('All checks passed.'));
  }
  console.log('');
}
