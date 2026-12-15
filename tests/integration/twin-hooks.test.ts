import { describe, it, expect, afterAll, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { getHookTemplates, patchCodexHooksFlag, installHooks } from '../../src/cli/hooks.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'twin-hooks-'));
const STUB_BIN_DIR = path.join(TMP, 'bin');
const HOOK_DIR = path.join(TMP, 'hooks');
fs.mkdirSync(STUB_BIN_DIR);
fs.mkdirSync(HOOK_DIR);

// Stub `engram` binary that records its argv to a file then echoes a fixed
// response read from ENGRAM_STUB_OUT (if set).
const STUB = `#!/usr/bin/env node
import { writeFileSync, readFileSync } from 'node:fs';
if (process.env.ENGRAM_STUB_ENV) {
  const { ENGRAM_DATA_DIR, ENGRAM_NAMESPACE, ENGRAM_AGENT_ID, ENGRAM_HOST_AI } = process.env;
  process.stdout.write(JSON.stringify([ENGRAM_DATA_DIR, ENGRAM_NAMESPACE, ENGRAM_AGENT_ID, ENGRAM_HOST_AI]));
}
const log = process.env['ENGRAM_STUB_LOG'];
const outPath = process.env['ENGRAM_STUB_OUT'];
const exit = parseInt(process.env['ENGRAM_STUB_EXIT'] || '0', 10);
if (log) writeFileSync(log, JSON.stringify(process.argv.slice(2)) + '\\n', { flag: 'a' });
if (outPath) {
  process.stdout.write(readFileSync(outPath, 'utf8'));
}
process.exit(exit);
`;
const STUB_PATH = path.join(STUB_BIN_DIR, 'engram-stub');
fs.writeFileSync(STUB_PATH, STUB, { mode: 0o755 });

const defaults = { dataDir: TMP, namespace: 'default' };
const tpl = getHookTemplates({ ...defaults, engramBin: STUB_PATH, hostAi: 'claude' });

function writeHook(name: string, body: string): string {
  const p = path.join(HOOK_DIR, name);
  fs.writeFileSync(p, body, { mode: 0o755 });
  return p;
}

function runHook(
  scriptPath: string,
  stdin: string,
  env: Record<string, string> = {},
): { stdout: string; stderr: string; status: number } {
  const result = spawnSync('node', [scriptPath], {
    input: stdin,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status ?? -1,
  };
}

it('binds each hook to the configured database and namespace independently of shell settings', () => {
  const dataDir = path.join(TMP, "shared $HOME's folder");
  const settings = { engramBin: STUB_PATH, hostAi: 'codex' as const, dataDir, namespace: 'project:hub' };
  const rendered = getHookTemplates(settings);
  const script = writeHook('check-env.mjs', rendered.promptInject);
  const result = runHook(script, JSON.stringify({ prompt: 'status' }), {
    ENGRAM_DATA_DIR: '/unrelated', ENGRAM_NAMESPACE: 'default', ENGRAM_STUB_ENV: '1',
  });
  expect(result.stdout).toBe(JSON.stringify([dataDir, 'project:hub', 'codex', 'codex']));
});

describe('installHooks', () => {
  for (const hostAi of ['claude', 'codex', 'gemini'] as const) {
    it(`preserves unrelated ${hostAi} handlers, even in a mixed group and after moving databases`, () => {
      const home = fs.mkdtempSync(path.join(TMP, 'home-'));
      const options = { engramBin: STUB_PATH, hostAi, dataDir: path.join(home, 'old'), namespace: 'project:hub' };
      installHooks(options, home);
      const file = path.join(home, '.' + hostAi, hostAi === 'codex' ? 'hooks.json' : 'settings.json');
      const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
      const config = read();
      const foreign = path.join(home, 'other', 'hooks', 'session-start.mjs');
      fs.mkdirSync(path.dirname(foreign), { recursive: true });
      fs.writeFileSync(foreign, '// my own tool');
      const keep = [
        { type: 'command', command: 'node ' + JSON.stringify(foreign) },
        { type: 'command', command: 'echo keep' },
        { type: 'command', command: 'node "/my/hooks/prompt-inject.mjs"' },
      ];
      config.hooks.SessionStart[0].matcher = 'keep-this-matcher';
      config.hooks.SessionStart[0].hooks.push(...keep);
      // Earlier generated commands had an unquoted absolute script path.
      const old = config.hooks.SessionEnd[0].hooks[0];
      config.hooks.Stop = [{ hooks: [{ ...old, command: old.command.replaceAll('"', '') }, keep[1]] }];
      config.unrelated = { value: 42 };
      fs.writeFileSync(file, JSON.stringify(config));
      const moved = { ...options, dataDir: path.join(home, "shared $HOME's folder") };
      installHooks(moved, home);
      const first = read();
      installHooks(moved, home);
      const result = read();
      expect(result).toEqual(first);
      expect(result.unrelated.value).toBe(42);
      expect(result.hooks.SessionStart).toHaveLength(2);
      expect(result.hooks.SessionStart[0]).toEqual({ matcher: 'keep-this-matcher', hooks: keep });
      expect(result.hooks.Stop).toEqual([{ hooks: [keep[1]] }]);
      expect(result.hooks.SessionEnd).toHaveLength(1);
      expect(result.hooks.SessionEnd[0].hooks[0].timeout).toBe(hostAi === 'codex' ? 3 : hostAi === 'claude' ? 30 : 30000);
      const child = spawnSync(result.hooks.SessionStart[1].hooks[0].command, {
        shell: true, encoding: 'utf8', env: { ...process.env, ENGRAM_STUB_ENV: '1' },
      });
      expect(child.status).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual([moved.dataDir, 'project:hub', hostAi, hostAi]);
      expect(fs.readFileSync(foreign, 'utf8')).toBe('// my own tool');
    });
  }

  it('does not overwrite unmanaged files or invalid settings', () => {
    const home = fs.mkdtempSync(path.join(TMP, 'conflict-'));
    const file = path.join(home, '.claude', 'settings.json');
    const options = { ...defaults, dataDir: home, hostAi: 'claude' as const, engramBin: STUB_PATH };
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '{invalid');
    expect(() => installHooks(options, home)).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('{invalid');
    fs.writeFileSync(file, '{}');
    const script = path.join(home, 'hooks', 'session-start.mjs');
    fs.mkdirSync(path.dirname(script));
    fs.writeFileSync(script, '// my custom script');
    expect(() => installHooks(options, home)).toThrow(/unmanaged hook/);
    expect(fs.readFileSync(script, 'utf8')).toBe('// my custom script');
    expect(fs.readFileSync(file, 'utf8')).toBe('{}');
  });
});

describe('getHookTemplates substitution', () => {
  it('substitutes the engram binary path in all three templates', () => {
    const t = getHookTemplates({ ...defaults, engramBin: '/usr/local/bin/engram', hostAi: 'claude' });
    expect(t.sessionStart).toContain('ENGRAM_BIN = "/usr/local/bin/engram"');
    expect(t.promptInject).toContain('ENGRAM_BIN = "/usr/local/bin/engram"');
    expect(t.sessionEndAutosave).toContain('ENGRAM_BIN = "/usr/local/bin/engram"');
    // No leftover placeholders.
    expect(t.sessionStart).not.toContain('__ENGRAM_BIN__');
    expect(t.promptInject).not.toContain('__ENGRAM_BIN__');
    expect(t.sessionEndAutosave).not.toContain('__ENGRAM_BIN__');
    expect(t.sessionStart).not.toContain('__HOST_AI__');
    expect(t.promptInject).not.toContain('__HOST_AI__');
    expect(t.sessionEndAutosave).not.toContain('__HOST_AI__');
    expect(t.sessionEndAutosave).not.toContain('__STOP_NOOP__');
  });

  it('renders the current object signature as a claude variant', () => {
    const t = getHookTemplates({ ...defaults, engramBin: '/some/bin/engram', hostAi: 'claude' });
    expect(t.sessionStart).toContain('ENGRAM_BIN = "/some/bin/engram"');
    expect(t.sessionStart).toContain('ENGRAM_HOST_AI = "claude"');
    expect(t.sessionEndAutosave).not.toContain('"continue": true');
  });

  it('safely encodes quotes, backslashes and replacement markers in binary paths', () => {
    const binary = `/tmp/eng'ram\\$&/bin`;
    const t = getHookTemplates({ ...defaults, engramBin: binary, hostAi: 'codex' });
    expect(t.sessionStart).toContain(`ENGRAM_BIN = ${JSON.stringify(binary)}`);
    expect(t.promptInject).toContain(`ENGRAM_BIN = ${JSON.stringify(binary)}`);
    expect(t.sessionEndAutosave).toContain(`ENGRAM_BIN = ${JSON.stringify(binary)}`);
  });
});

describe('getHookTemplates per-host-AI variants', () => {
  it('claude variant uses a silent session-end hook', () => {
    const t = getHookTemplates({ ...defaults, engramBin: '/bin/engram', hostAi: 'claude' });
    expect(t.sessionEndAutosave).not.toContain('"continue": true');
    expect(t.sessionStart).toContain('ENGRAM_HOST_AI = "claude"');
    expect(t.promptInject).toContain('ENGRAM_HOST_AI = "claude"');
    expect(t.sessionEndAutosave).toContain('ENGRAM_HOST_AI = "claude"');
  });

  it('codex variant uses a silent session-end hook', () => {
    const t = getHookTemplates({ ...defaults, engramBin: '/bin/engram', hostAi: 'codex' });
    expect(t.sessionEndAutosave).not.toContain('"continue": true');
    expect(t.sessionStart).toContain('ENGRAM_HOST_AI = "codex"');
    expect(t.promptInject).toContain('ENGRAM_HOST_AI = "codex"');
    expect(t.sessionEndAutosave).toContain('ENGRAM_HOST_AI = "codex"');
  });

  it('gemini variant uses a silent session-end hook', () => {
    const t = getHookTemplates({ ...defaults, engramBin: '/bin/engram', hostAi: 'gemini' });
    expect(t.sessionEndAutosave).not.toContain('"continue": true');
    expect(t.sessionStart).toContain('ENGRAM_HOST_AI = "gemini"');
    expect(t.promptInject).toContain('ENGRAM_HOST_AI = "gemini"');
    expect(t.sessionEndAutosave).toContain('ENGRAM_HOST_AI = "gemini"');
  });

  it('all variants forward ENGRAM_HOST_AI via env to the engram subprocess', () => {
    for (const hostAi of ['claude', 'codex', 'gemini'] as const) {
      const t = getHookTemplates({ ...defaults, engramBin: '/bin/engram', hostAi });
      // execFileSync / spawn options blob includes `env: { ...process.env, ENGRAM_HOST_AI }`
      expect(t.sessionStart).toContain('ENGRAM_HOST_AI');
      expect(t.sessionStart).toMatch(/env:\s*\{[^}]*ENGRAM_HOST_AI/);
      expect(t.promptInject).toMatch(/env:\s*\{[^}]*ENGRAM_HOST_AI/);
      expect(t.sessionEndAutosave).toMatch(/env:\s*\{[^}]*ENGRAM_HOST_AI/);
    }
  });

  it('no leftover placeholders in any variant', () => {
    for (const hostAi of ['claude', 'codex', 'gemini'] as const) {
      const t = getHookTemplates({ ...defaults, engramBin: '/bin/engram', hostAi });
      for (const body of [t.sessionStart, t.promptInject, t.sessionEndAutosave]) {
        expect(body).not.toContain('__ENGRAM_BIN__');
        expect(body).not.toContain('__HOST_AI__');
        expect(body).not.toContain('__STOP_NOOP__');
      }
    }
  });
});

describe('patchCodexHooksFlag', () => {
  it('adds [features] + hooks=true to an empty file', () => {
    const { toml, changed } = patchCodexHooksFlag('');
    expect(changed).toBe(true);
    expect(toml).toBe('[features]\nhooks = true\n');
  });

  it('is a no-op when hooks=true is already set', () => {
    const input = '[features]\nhooks = true\n';
    const { toml, changed } = patchCodexHooksFlag(input);
    expect(changed).toBe(false);
    expect(toml).toBe(input);
  });

  it('flips hooks=false to true in-place', () => {
    const input = '[features]\nhooks = false\nother_flag = true\n';
    const { toml, changed } = patchCodexHooksFlag(input);
    expect(changed).toBe(true);
    expect(toml).toContain('hooks = true');
    expect(toml).not.toContain('hooks = false');
    expect(toml).toContain('other_flag = true'); // unrelated lines preserved
  });

  it('migrates deprecated codex_hooks=true to hooks=true', () => {
    const input = '[features]\ncodex_hooks = true\n';
    const { toml, changed } = patchCodexHooksFlag(input);
    expect(changed).toBe(true);
    expect(toml).toContain('hooks = true');
    expect(toml).not.toContain('codex_hooks = true');
  });

  it('removes deprecated codex_hooks when hooks=true already exists', () => {
    const input = '[features]\nhooks = true\ncodex_hooks = true\n';
    const { toml, changed } = patchCodexHooksFlag(input);
    expect(changed).toBe(true);
    expect(toml).toBe('[features]\nhooks = true\n');
  });

  it('ignores commented-out hooks = true (adds real entry)', () => {
    const input = '[features]\n# hooks = true\n';
    const { toml, changed } = patchCodexHooksFlag(input);
    expect(changed).toBe(true);
    // Real entry added; commented line preserved.
    expect(toml.split('\n').filter(l => l.trim() === 'hooks = true')).toHaveLength(1);
    expect(toml).toContain('# hooks = true');
  });

  it('ignores commented-out [features] section (appends a real one)', () => {
    const input = '# [features]\n# hooks = true\n';
    const { toml, changed } = patchCodexHooksFlag(input);
    expect(changed).toBe(true);
    expect(toml.match(/^\[features\]$/gm)?.length ?? 0).toBe(1);
    expect(toml).toMatch(/^hooks = true$/m);
  });

  it('preserves CRLF line endings', () => {
    const input = '[features]\r\nhooks = false\r\n';
    const { toml } = patchCodexHooksFlag(input);
    expect(toml).toContain('\r\n');
    expect(toml).not.toMatch(/[^\r]\n/); // no bare LF introduced
  });

  it('inserts hooks into existing [features] section without disturbing other sections', () => {
    const input = '[projects]\nroot = "."\n\n[features]\nsomething_else = true\n\n[mcp_servers.engram]\ncommand = "node"\n';
    const { toml, changed } = patchCodexHooksFlag(input);
    expect(changed).toBe(true);
    expect(toml).toContain('[projects]');
    expect(toml).toContain('[mcp_servers.engram]');
    expect(toml).toContain('something_else = true');
    expect(toml).toMatch(/\[features\][\s\S]*hooks = true/);
    // hooks is inside [features], not after [mcp_servers.engram]
    const featuresIdx = toml.indexOf('[features]');
    const mcpIdx = toml.indexOf('[mcp_servers.engram]');
    const flagIdx = toml.indexOf('hooks = true');
    expect(flagIdx).toBeGreaterThan(featuresIdx);
    expect(flagIdx).toBeLessThan(mcpIdx);
  });
});

describe('twin Claude Code hook templates', () => {
  let logFile: string;

  beforeEach(() => {
    logFile = path.join(TMP, `log-${Date.now()}-${Math.random()}.txt`);
  });

  afterAll(() => {
    fs.rmSync(TMP, { recursive: true, force: true });
  });

  describe('prompt-inject.mjs', () => {
    const scriptPath = writeHook('prompt-inject.mjs', tpl.promptInject);

    it('forwards prompt text to engram context with --hook-format', () => {
      const fakeOut = path.join(TMP, 'fake-context-out.json');
      fs.writeFileSync(
        fakeOut,
        '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"X"}}',
      );

      const { stdout, status } = runHook(
        scriptPath,
        JSON.stringify({ prompt: 'tell me about engram', hook_event_name: 'UserPromptSubmit' }),
        { ENGRAM_STUB_LOG: logFile, ENGRAM_STUB_OUT: fakeOut },
      );
      expect(status).toBe(0);
      expect(stdout).toContain('hookSpecificOutput');
      const argv = JSON.parse(fs.readFileSync(logFile, 'utf8').trim());
      expect(argv).toContain('context');
      expect(argv).toContain('tell me about engram');
      expect(argv).toContain('--hook-format');
      expect(argv).toContain('UserPromptSubmit');
    });

    it('exits 0 silently when prompt is empty', () => {
      const { stdout, status } = runHook(
        scriptPath,
        JSON.stringify({ prompt: '   ' }),
        { ENGRAM_STUB_LOG: logFile },
      );
      expect(status).toBe(0);
      expect(stdout).toBe('');
      expect(fs.existsSync(logFile)).toBe(false); // engram never called
    });

    it('exits 0 silently when stdin is malformed JSON', () => {
      const { status, stdout } = runHook(scriptPath, 'not json', {
        ENGRAM_STUB_LOG: logFile,
      });
      expect(status).toBe(0);
      expect(stdout).toBe('');
    });

    it('exits 0 silently when engram exits non-zero', () => {
      const { status, stdout } = runHook(
        scriptPath,
        JSON.stringify({ prompt: 'x' }),
        { ENGRAM_STUB_LOG: logFile, ENGRAM_STUB_EXIT: '1' },
      );
      expect(status).toBe(0);
      expect(stdout).toBe('');
    });
  });

  describe('session-end-autosave.mjs', () => {
    const scriptPath = writeHook('session-end-autosave.mjs', tpl.sessionEndAutosave);

    it('spawns engram autosave with transcript_path and --max-bytes guard', async () => {
      const { status } = runHook(
        scriptPath,
        JSON.stringify({ transcript_path: '/tmp/fake-transcript.jsonl' }),
        { ENGRAM_STUB_LOG: logFile },
      );
      expect(status).toBe(0);
      // Detached spawn — give it a moment to write the log
      await new Promise(r => setTimeout(r, 200));
      expect(fs.existsSync(logFile)).toBe(true);
      const argv = JSON.parse(fs.readFileSync(logFile, 'utf8').trim());
      expect(argv).toContain('autosave');
      expect(argv).toContain('/tmp/fake-transcript.jsonl');
      expect(argv).toContain('--min-bytes');
      expect(argv).toContain('500');
      expect(argv).toContain('--max-bytes');
      expect(argv).toContain('200000');
    });

    it('claims an unchanged transcript once and only prunes expired Engram stamps', async () => {
      const transcript = path.join(TMP, 'session.jsonl');
      fs.writeFileSync(transcript, JSON.stringify({ message: 'a'.repeat(1000) }));
      const stamps = path.join(TMP, 'autosave-stamps');
      fs.mkdirSync(stamps, { recursive: true });
      const old = path.join(stamps, 'engram-' + '1'.repeat(64) + '.stamp');
      const foreign = path.join(stamps, 'personal.stamp');
      for (const file of [old, foreign]) {
        fs.writeFileSync(file, '');
        fs.utimesSync(file, new Date(0), new Date(0));
      }
      for (let i = 0; i < 2; i++) {
        const result = runHook(scriptPath, JSON.stringify({ transcript_path: transcript }), { ENGRAM_STUB_LOG: logFile });
        expect(result.status).toBe(0);
      }
      expect(fs.existsSync(old)).toBe(false);
      expect(fs.existsSync(foreign)).toBe(true);
      for (let i = 0; i < 50 && !fs.existsSync(logFile); i++) await new Promise(r => setTimeout(r, 20));
      expect(fs.readFileSync(logFile, 'utf8').trim().split('\n')).toHaveLength(1);
    });

    it('exits 0 silently when transcript_path is missing', () => {
      const { status } = runHook(
        scriptPath,
        JSON.stringify({ session_id: 'x' }),
        { ENGRAM_STUB_LOG: logFile },
      );
      expect(status).toBe(0);
      // engram should not be called
    });

    it('does not crash when engram binary is missing', async () => {
      // Render template pointing at a non-existent path
      const brokenTpl = getHookTemplates({ ...defaults, engramBin: '/nonexistent/path/to/engram', hostAi: 'claude' });
      const brokenScript = writeHook('stop-broken.mjs', brokenTpl.sessionEndAutosave);
      const { status } = runHook(
        brokenScript,
        JSON.stringify({ transcript_path: '/tmp/x.jsonl' }),
      );
      // child.on('error') swallows the missing-binary error so the parent
      // hook still exits 0 and Claude Code doesn't see a crash.
      expect(status).toBe(0);
    });
  });

  describe('session-start.mjs', () => {
    const scriptPath = writeHook('session-start.mjs', tpl.sessionStart);

    it('calls engram context with project basename and --hook-format SessionStart', () => {
      const fakeOut = path.join(TMP, 'fake-session-out.json');
      fs.writeFileSync(
        fakeOut,
        '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"Y"}}',
      );
      const { stdout, status } = runHook(scriptPath, '', {
        ENGRAM_STUB_LOG: logFile,
        ENGRAM_STUB_OUT: fakeOut,
      });
      expect(status).toBe(0);
      expect(stdout).toContain('hookSpecificOutput');
      const argv = JSON.parse(fs.readFileSync(logFile, 'utf8').trim());
      expect(argv).toContain('context');
      expect(argv).toContain('--hook-format');
      expect(argv).toContain('SessionStart');
    });
  });
});
