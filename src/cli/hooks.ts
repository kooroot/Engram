import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeConfigFile } from './write-config.js';

export type HostAi = 'claude' | 'codex' | 'gemini';

// Hook scripts use execFileSync (not exec) to avoid shell injection.
// `__ENGRAM_BIN_JSON__` is replaced at install time with an encoded path so the
// hook works under the host AI's environment, which may not inherit the
// user's PATH (e.g. when launched from a GUI).
//
// `__HOST_AI_JSON__` is replaced with 'claude' | 'codex' | 'gemini' so the
// autosave/context subprocess knows which host AI CLI should service the
// LLM call (via ENGRAM_HOST_AI env var).
//
const SESSION_START_HOOK = `#!/usr/bin/env node
// Engram SessionStart hook — injects "where we left off" project context.
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

const ENGRAM_BIN = __ENGRAM_BIN_JSON__;
const ENGRAM_HOST_AI = __HOST_AI_JSON__;
const ENGRAM_DATA_DIR = __DATA_DIR_JSON__;
const ENGRAM_NAMESPACE = __NAMESPACE_JSON__;
const project = basename(process.cwd());
try {
  // engram CLI emits the hook JSON itself when --hook-format is set.
  // It exits 0 silently when no context is found, so the hook injects nothing.
  const out = execFileSync(
    process.execPath,
    [ENGRAM_BIN, 'context', project, '--hook-format', 'SessionStart',
      '--strategy', 'graph', '--max-tokens', '1000'],
    {
      encoding: 'utf8', timeout: 8000, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ENGRAM_DATA_DIR, ENGRAM_NAMESPACE, ENGRAM_AGENT_ID: ENGRAM_HOST_AI, ENGRAM_HOST_AI },
    },
  );
  if (out) process.stdout.write(out);
} catch { /* silent — don't block session start */ }
`;

const PROMPT_INJECT_HOOK = `#!/usr/bin/env node
// Engram UserPromptSubmit hook — fetches relevant memories for the user's
// prompt and injects them as additionalContext for THIS turn only.
import { execFileSync } from 'node:child_process';

const ENGRAM_BIN = __ENGRAM_BIN_JSON__;
const ENGRAM_HOST_AI = __HOST_AI_JSON__;
const ENGRAM_DATA_DIR = __DATA_DIR_JSON__;
const ENGRAM_NAMESPACE = __NAMESPACE_JSON__;

let payload = '';
for await (const chunk of process.stdin) payload += chunk;

let prompt = '';
try {
  const obj = JSON.parse(payload);
  prompt = (obj && typeof obj.prompt === 'string') ? obj.prompt : '';
} catch { /* malformed stdin — skip silently */ }

if (!prompt.trim()) process.exit(0);

try {
  const out = execFileSync(
    process.execPath,
    [ENGRAM_BIN, 'context', prompt, '--hook-format', 'UserPromptSubmit',
      '--strategy', 'hybrid', '--max-tokens', '1500'],
    {
      encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ENGRAM_DATA_DIR, ENGRAM_NAMESPACE, ENGRAM_AGENT_ID: ENGRAM_HOST_AI, ENGRAM_HOST_AI },
    },
  );
  if (out) process.stdout.write(out);
} catch { /* engram down or no context — skip silently */ }
`;

const SESSION_END_AUTOSAVE_HOOK = `#!/usr/bin/env node
// Engram SessionEnd hook — runs when a session ends. Reads the transcript
// and extracts substance to save persistently via the host AI's light model.
//
// Guards (periphery-06):
//   1. Re-entrancy: skips immediately if ENGRAM_AUTOSAVE_RUNNING=1 (prevents
//      recursive hook firing when autosave itself spawns claude/codex/gemini CLI).
//   2. Per-transcript dedup/debounce: skips if the exact same transcript file
//      (same size + mtimeMs) was already autosaved or is currently running.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ENGRAM_BIN = __ENGRAM_BIN_JSON__;
const ENGRAM_HOST_AI = __HOST_AI_JSON__;
const ENGRAM_DATA_DIR = __DATA_DIR_JSON__;
const ENGRAM_NAMESPACE = __NAMESPACE_JSON__;

// Guard 1: prevent recursive firing when autosave invokes the host CLI
if (process.env['ENGRAM_AUTOSAVE_RUNNING'] === '1') {
  process.exit(0);
}

let payload = '';
for await (const chunk of process.stdin) payload += chunk;

let transcriptPath = '';
try {
  const obj = JSON.parse(payload);
  transcriptPath =
    (obj && typeof obj.transcript_path === 'string') ? obj.transcript_path : '';
} catch { /* malformed stdin — skip silently */ }

if (!transcriptPath) {
  process.exit(0);
}

// Guard 2: deduplicate repeated triggers on an unchanged transcript file
try {
  const st = fs.statSync(transcriptPath);
  const stampDir = path.join(ENGRAM_DATA_DIR, 'autosave-stamps');
  fs.mkdirSync(stampDir, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(JSON.stringify([
    ENGRAM_NAMESPACE, path.resolve(transcriptPath), st.size, st.mtimeMs,
  ])).digest('hex');
  const cutoff = Date.now() - 3_600_000;
  for (const item of fs.readdirSync(stampDir)) {
    if (!/^engram-[a-f0-9]{64}\\.stamp$/.test(item)) continue;
    const file = path.join(stampDir, item);
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (info?.isFile() && info.mtimeMs < cutoff) fs.rmSync(file, { force: true });
  }
  // Only one concurrent SessionEnd delivery can claim this transcript revision.
  const stamp = path.join(stampDir, 'engram-' + key + '.stamp');
  try {
    fs.closeSync(fs.openSync(stamp, 'wx', 0o600));
  } catch (err) {
    if (err.code === 'EEXIST') process.exit(0);
    throw err;
  }
} catch {
  // Missing/unstatable transcript path — let \`engram autosave\` handle cleanly
}

// Spawn detached so the hook returns immediately and the user isn't
// blocked waiting on the LLM extraction call. Stderr inherits so any
// auth/parse failure is visible in the user's terminal.
// The CLI drops incomplete JSONL records from its bounded 200,000-byte window.
const child = spawn(process.execPath,
  [ENGRAM_BIN, 'autosave', transcriptPath, '--min-bytes', '500', '--max-bytes', '200000'],
  {
    detached: true, stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, ENGRAM_DATA_DIR, ENGRAM_NAMESPACE, ENGRAM_AGENT_ID: ENGRAM_HOST_AI, ENGRAM_HOST_AI, ENGRAM_AUTOSAVE_RUNNING: '1' },
  },
);
// Without this, a missing/renamed engram binary throws an unhandled
// 'error' event that crashes the hook process.
child.on('error', () => { /* engram missing or unspawnable — skip silently */ });
child.unref();
process.exit(0);
`;


interface HookOptions {
  engramBin: string;
  hostAi: HostAi;
  dataDir: string;
  namespace: string;
}

export function getHookTemplates({ engramBin, hostAi, dataDir, namespace }: HookOptions) {
  const values: Record<string, string> = {
    ENGRAM_BIN: engramBin,
    HOST_AI: hostAi,
    DATA_DIR: path.resolve(dataDir),
    NAMESPACE: namespace,
  };
  const render = (template: string) => template.replace(/__(\w+)_JSON__/g,
    (_, key: string) => JSON.stringify(values[key]));
  return {
    sessionStart: render(SESSION_START_HOOK),
    promptInject: render(PROMPT_INJECT_HOOK),
    sessionEndAutosave: render(SESSION_END_AUTOSAVE_HOOK),
  };
}

/**
 * Pure function exposed for testing: take a `config.toml` content string,
 * return the same string with `hooks = true` ensured under a
 * `[features]` section.
 *
 * Line-based rather than regex-based to avoid the traps the prior version hit:
 * - commented-out `# hooks = true` no longer short-circuits us
 * - commented-out `# [features]` no longer suppresses section detection
 * - explicit `hooks = false` gets flipped to `true` rather than ignored
 * - deprecated `codex_hooks = true` gets migrated away to avoid Codex warnings
 * - CRLF and mixed line endings preserved
 *
 * We don't pull a full TOML parser in just for this — the grammar we touch
 * is trivial (one key under one section header), so line scanning is enough.
 * If future features need deeper TOML editing, swap for a real parser then.
 *
 * @returns `{ toml, changed }` — `changed:false` when the file already has the flag on.
 */
export function patchCodexHooksFlag(raw: string): { toml: string; changed: boolean } {
  // Preserve the original line ending style.
  const eol = /\r\n/.test(raw) ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);

  const isActive = (line: string) => !/^\s*#/.test(line);
  const isSectionHeader = (line: string) => /^\s*\[[^\]]+\]\s*$/.test(line);
  const isFeaturesHeader = (line: string) =>
    isActive(line) && /^\s*\[features\]\s*$/.test(line);

  const featuresIdx = lines.findIndex(isFeaturesHeader);

  if (featuresIdx >= 0) {
    let hooksIdx = -1;
    const deprecatedIdxs: number[] = [];

    for (let i = featuresIdx + 1; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      if (isActive(line) && isSectionHeader(line)) break;
      if (!isActive(line)) continue;
      if (/^\s*hooks\s*=/.test(line)) hooksIdx = i;
      if (/^\s*codex_hooks\s*=/.test(line)) deprecatedIdxs.push(i);
    }

    if (hooksIdx >= 0) {
      const line = lines[hooksIdx] ?? '';
      if (!/^\s*hooks\s*=\s*true\s*(#.*)?$/.test(line)) {
        lines[hooksIdx] = line.replace(/hooks\s*=\s*\S+/, 'hooks = true');
      }
      for (const idx of [...deprecatedIdxs].reverse()) lines.splice(idx, 1);
    } else if (deprecatedIdxs.length > 0) {
      const [firstDeprecatedIdx, ...duplicateDeprecatedIdxs] = deprecatedIdxs;
      const line = lines[firstDeprecatedIdx] ?? '';
      lines[firstDeprecatedIdx] = line.replace(/codex_hooks\s*=\s*\S+/, 'hooks = true');
      for (const idx of [...duplicateDeprecatedIdxs].reverse()) lines.splice(idx, 1);
    } else {
      lines.splice(featuresIdx + 1, 0, 'hooks = true');
    }
  } else {
    if (lines.length === 1 && lines[0] === '') {
      lines.splice(0, 1, '[features]', 'hooks = true');
    } else {
      if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
      lines.push('[features]', 'hooks = true');
    }
  }

  const out = lines.join(eol);
  const toml = out.endsWith(eol) ? out : out + eol;
  return {
    toml,
    changed: toml !== raw,
  };
}


type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Only round-trip the single command we generate. Never match pipelines,
// extra arguments or another tool's script by filename alone.
function hookCommand(script: string): string {
  if (/[\r\n]/.test(script)) throw new Error('Hook paths cannot contain newlines');
  return 'node "' + script.replace(/["\\$`]/g, char => '\\' + char) + '"';
}

function generatedScript(file: string): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 64 * 1024) return false;
  const source = fs.readFileSync(file, 'utf8');
  return /^#!\/usr\/bin\/env node\r?\n\/\/ Engram\b/.test(source)
    && source.includes('const ENGRAM_BIN = ');
}

export function managedHookPath(command: string): string | undefined {
  const match = /^node\s+(?:"((?:[^"\\]|\\.)+)"|'([^']+)'|([\w./:@+-]+))$/.exec(command);
  if (!match) return;
  const file = match[1]?.replace(/\\(["\\$`])/g, '$1') ?? match[2] ?? match[3]!;
  if (!path.isAbsolute(file) || !/^(session-start|prompt-(inject|nudge)|(session-end|stop)-autosave)\.mjs$/.test(path.basename(file))) return;
  if (generatedScript(file)) return file;
}

/** An event can contain multiple groups, each with several independent handlers. */
function removeManagedHandlers(events: JsonObject, event: string): void {
  const groups = events[event];
  if (groups === undefined) return;
  if (!Array.isArray(groups)) throw new Error(`Invalid hooks.${event}: expected an array`);
  const kept: unknown[] = [];
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group.hooks)) {
      kept.push(group);
      continue;
    }
    const hooks = group.hooks.filter(h =>
      !(isObject(h) && h.type === 'command' && typeof h.command === 'string' && managedHookPath(h.command)));
    if (hooks.length === group.hooks.length) kept.push(group);
    else if (hooks.length) kept.push({ ...group, hooks });
  }
  if (kept.length) events[event] = kept;
  else delete events[event];
}

export function installHooks(options: HookOptions, home = os.homedir()): void {
  const { hostAi, dataDir } = options;
  const settingsPath = path.join(home, '.' + hostAi, hostAi === 'codex' ? 'hooks.json' : 'settings.json');
  const config: unknown = fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : {};
  if (!isObject(config) || (config.hooks !== undefined && !isObject(config.hooks))) {
    throw new Error(`Invalid hooks configuration in ${settingsPath}`);
  }
  const events: JsonObject = config.hooks ?? {};
  const dir = path.resolve(dataDir, 'hooks', hostAi === 'claude' ? '' : hostAi);
  const scripts = getHookTemplates(options);
  const handlers = [
    { event: 'SessionStart', name: 'session-start', body: scripts.sessionStart, seconds: 10 },
    { event: 'SessionEnd', name: 'session-end-autosave', body: scripts.sessionEndAutosave, seconds: hostAi === 'codex' ? 3 : 30 },
  ];
  if (hostAi !== 'gemini') {
    handlers.push({ event: 'UserPromptSubmit', name: 'prompt-inject', body: scripts.promptInject, seconds: 5 });
  }
  removeManagedHandlers(events, 'Stop');
  const pending = new Map<string, string>();
  for (const { event, name, body, seconds } of handlers) {
    const script = path.join(dir, name + '.mjs');
    if (fs.existsSync(script) && !generatedScript(script)) {
      throw new Error(`Cannot replace unmanaged hook: ${script}`);
    }
    pending.set(script, body);
    removeManagedHandlers(events, event);
    const group = {
      ...(hostAi !== 'claude' && { matcher: '' }),
      hooks: [{
        type: 'command',
        command: hookCommand(script),
        timeout: hostAi === 'gemini' ? seconds * 1000 : seconds,
        ...(hostAi === 'gemini' && { name: 'engram-' + name }),
        ...(hostAi === 'claude' && event === 'SessionStart' && { statusMessage: 'Loading engram memory…' }),
      }],
    };
    ((events[event] ??= []) as unknown[]).push(group);
  }
  config.hooks = events;
  for (const [script, body] of pending) writeConfigFile(script, body, 0o700);
  writeConfigFile(settingsPath, JSON.stringify(config, null, 2) + '\n');
  if (hostAi === 'codex') {
    const file = path.join(home, '.codex', 'config.toml');
    const { toml, changed } = patchCodexHooksFlag(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
    if (changed) writeConfigFile(file, toml);
  }
}
