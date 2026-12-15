import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { parseEnv } from 'node:util';
import { ConfigSchema } from '../config/schema.js';
import { readEngramEnv } from '../config/load-env-file.js';
import { fileURLToPath } from 'node:url';
import * as p from '@clack/prompts';
import { installHooks, type HostAi } from './hooks.js';
import { writeConfigFile } from './write-config.js';
import { renderBanner } from './banner.js';
import {
  getInstructionFiles,
  installInstructions,
  type ClientId as InstructionClientId,
  type InstructionFile,
} from './agent-instructions.js';

type McpClientId = 'claude' | 'codex' | 'gemini';

interface McpClient {
  id: McpClientId;
  binary: string;
  label: string;
}

const MCP_CLIENTS: readonly McpClient[] = [
  { id: 'claude', binary: 'claude', label: 'Claude Code' },
  { id: 'codex',  binary: 'codex',  label: 'Codex CLI' },
  { id: 'gemini', binary: 'gemini', label: 'Gemini CLI' },
] as const;

interface OnboardAnswers {
  dataDir: string;
  namespace: string;
  provider: 'none' | 'openai' | 'shell' | 'ollama' | 'local';
  shellCmd?: string;
  ollamaUrl?: string;
  ollamaModel?: string;
  embeddingDimension?: number;
  installClients: McpClientId[];
}

const MCP_ADD_TIMEOUT_MS = 30_000;
const PROVIDER_TEST_TIMEOUT_MS = 15_000;

function expandHome(input: string): string {
  const s = input.trim();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2));
  return s;
}

async function hasCommand(cmd: string): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' });
    child.on('exit', code => resolve(code === 0));
    child.on('error', () => resolve(false));
  });
}

function findEngramEntry(): string {
  const here = fileURLToPath(import.meta.url);
  const distIndex = path.resolve(path.dirname(here), '..', 'index.js');
  if (fs.existsSync(distIndex)) return distIndex;
  return path.resolve(path.dirname(here), '..', '..', 'dist', 'index.js');
}

function quoteShell(s: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const ENGRAM_MANAGED_VARS = [
  'ENGRAM_DATA_DIR',
  'ENGRAM_NAMESPACE',
  'ENGRAM_EMBEDDING_PROVIDER',
  'ENGRAM_EMBEDDING_CMD',
  'ENGRAM_EMBEDDING_DIMENSION',
  'ENGRAM_EMBEDDING_TIMEOUT_MS',
  'OLLAMA_URL',
  'OLLAMA_MODEL',
] as const;

function expectedFileEnv(answers: OnboardAnswers): Record<string, string> {
  const out: Record<string, string> = {
    ENGRAM_DATA_DIR: answers.dataDir,
    ENGRAM_NAMESPACE: answers.namespace,
    ENGRAM_EMBEDDING_PROVIDER: answers.provider,
  };
  if (answers.shellCmd) out['ENGRAM_EMBEDDING_CMD'] = answers.shellCmd;
  if (answers.ollamaUrl) out['OLLAMA_URL'] = answers.ollamaUrl;
  if (answers.ollamaModel) out['OLLAMA_MODEL'] = answers.ollamaModel;
  if (answers.embeddingDimension) out['ENGRAM_EMBEDDING_DIMENSION'] = String(answers.embeddingDimension);
  return out;
}

interface ShellConflict {
  key: string;
  shellValue: string;
  fileValue: string | undefined;
}

function detectShellConflicts(answers: OnboardAnswers): ShellConflict[] {
  const file = expectedFileEnv(answers);
  const conflicts: ShellConflict[] = [];
  for (const key of ENGRAM_MANAGED_VARS) {
    const shellValue = process.env[key];
    if (shellValue === undefined) continue;
    const fileValue = file[key];
    if (fileValue !== shellValue) {
      conflicts.push({ key, shellValue, fileValue });
    }
  }
  return conflicts;
}

function listStaleShellVars(): string[] {
  return ENGRAM_MANAGED_VARS.filter(k => process.env[k] !== undefined);
}

export function writeEnvFile(answers: OnboardAnswers): string {
  const envPath = path.join(answers.dataDir, 'engram.env');
  const managed = new Set<string>(ENGRAM_MANAGED_VARS);
  const label = '# Engram configuration. Loaded as dotenv data. Do not execute as a shell script.';
  const lines: string[] = [label];
  if (fs.existsSync(envPath)) {
    const previous = fs.readFileSync(envPath, 'utf8').trimEnd().split(/\r?\n/);
    for (const line of previous) {
      if (line === label || line === '# Engram config — source this file or set env vars') continue;
      const key = line.match(/^\s*(?:export\s+)?([\w]+)\s*=/)?.[1];
      if (!key || !managed.has(key)) lines.push(line);
    }
  }
  const pairs = expectedFileEnv(answers);
  for (const [key, value] of Object.entries(pairs)) {
    // This is a dotenv file, never a program. Verify the exact value using
    // the runtime parser, including shell commands and paths with quotes.
    const line = ["'", '"', ''].map(q => `${key}=${q}${value}${q}`)
      .find(candidate => parseEnv(candidate)[key] === value);
    if (!line || /[\r\n]/.test(line)) throw new Error(`Cannot represent ${key} in engram.env`);
    lines.push(line);
  }
  const body = lines.join('\n') + '\n';
  const parsed = parseEnv(body);
  if (Object.keys(pairs).some(key => parsed[key] !== pairs[key])) throw new Error(`Invalid env file: ${envPath}`);
  writeConfigFile(envPath, body);
  return envPath;
}

/**
 * Build the per-client `mcp add` argv. Each CLI has slightly different syntax:
 *   - claude:  claude mcp add <name> --scope user --env K=V -- <cmd> [args...]
 *   - codex:   codex  mcp add <name> --env K=V -- <cmd> [args...]
 *   - gemini:  gemini mcp add -s user -e K=V <name> <cmd> [args...]   (no `--`, name/cmd are positional)
 */
export function buildMcpAddArgs(client: McpClient, entry: string, answers: OnboardAnswers): string[] {
  // Keep provider configuration in one private file. In particular, never
  // duplicate a custom embedding command into process arguments or MCP config.
  const envPairs = Object.entries({
    ENGRAM_DATA_DIR: answers.dataDir, ENGRAM_NAMESPACE: answers.namespace, ENGRAM_AGENT_ID: client.id,
  });
  switch (client.id) {
    case 'claude': {
      const args = ['mcp', 'add', 'engram', '--scope', 'user'];
      for (const [k, v] of envPairs) args.push('--env', `${k}=${v}`);
      args.push('--', 'node', entry);
      return args;
    }
    case 'codex': {
      const args = ['mcp', 'add', 'engram'];
      for (const [k, v] of envPairs) args.push('--env', `${k}=${v}`);
      args.push('--', 'node', entry);
      return args;
    }
    case 'gemini': {
      // Gemini: options first, then positionals (name, command, ...args)
      const args = ['mcp', 'add', '-s', 'user'];
      for (const [k, v] of envPairs) args.push('-e', `${k}=${v}`);
      args.push('engram', 'node', entry);
      return args;
    }
  }
}

async function runMcpAdd(client: McpClient, entry: string, answers: OnboardAnswers): Promise<{ ok: boolean; message: string; output: string }> {
  return new Promise(resolve => {
    const args = buildMcpAddArgs(client, entry, answers);
    const child = spawn(client.binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', d => { stdout += d; });
    child.stderr?.on('data', d => { stderr += d; });

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolve({ ok: false, message: `timed out after ${MCP_ADD_TIMEOUT_MS / 1000}s`, output: (stdout + stderr).trim() });
    }, MCP_ADD_TIMEOUT_MS);

    child.on('error', err => {
      clearTimeout(timer);
      resolve({ ok: false, message: err.message, output: (stdout + stderr).trim() });
    });
    child.on('close', code => {
      clearTimeout(timer);
      const output = (stdout + stderr).trim();
      if (code === 0) resolve({ ok: true, message: 'registered', output });
      else resolve({ ok: false, message: `${client.binary} exited ${code}`, output });
    });
  });
}

/**
 * Live-test the chosen embedding provider in a child process so the parent's
 * import cache and config singletons aren't touched.
 */
async function testProvider(answers: OnboardAnswers): Promise<{ ok: boolean; message: string }> {
  if (answers.provider === 'none') return { ok: true, message: 'skipped (provider=none)' };

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ENGRAM_DATA_DIR: answers.dataDir,
    ENGRAM_NAMESPACE: answers.namespace,
    ENGRAM_EMBEDDING_PROVIDER: answers.provider,
  };
  if (answers.shellCmd) env['ENGRAM_EMBEDDING_CMD'] = answers.shellCmd;
  if (answers.ollamaUrl) env['OLLAMA_URL'] = answers.ollamaUrl;
  if (answers.ollamaModel) env['OLLAMA_MODEL'] = answers.ollamaModel;
  if (answers.embeddingDimension) env['ENGRAM_EMBEDDING_DIMENSION'] = String(answers.embeddingDimension);

  const here = fileURLToPath(import.meta.url);
  const servicePath = path.resolve(path.dirname(here), '..', 'service.js');
  const configPath = path.resolve(path.dirname(here), '..', 'config', 'index.js');

  // Use a child Node process so dynamic imports happen with the new env.
  return new Promise(resolve => {
    const script = `
import('${configPath.replace(/\\/g, '\\\\')}').then(async cfg => {
  const svc = await import('${servicePath.replace(/\\/g, '\\\\')}');
  try {
    const config = cfg.loadConfig();
    const prov = svc.resolveEmbeddingProvider(config);
    if (!prov) { console.error('no provider instantiated'); process.exit(2); }
    const vec = await prov.embed('engram onboard test');
    if (!Array.isArray(vec) || vec.length === 0) { console.error('empty embedding'); process.exit(3); }
    process.stdout.write('dim=' + vec.length);
    process.exit(0);
  } catch (err) {
    console.error(err && err.message ? err.message : String(err));
    process.exit(1);
  }
});
    `.trim();

    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', d => { stdout += d; });
    child.stderr?.on('data', d => { stderr += d; });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ ok: false, message: `timed out after ${PROVIDER_TEST_TIMEOUT_MS / 1000}s` });
    }, PROVIDER_TEST_TIMEOUT_MS);

    child.on('error', err => {
      clearTimeout(timer);
      resolve({ ok: false, message: err.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve({ ok: true, message: stdout.trim() || 'OK' });
      else resolve({ ok: false, message: stderr.trim().slice(0, 400) || `exit ${code}` });
    });
  });
}

function ensureNotCancelled<T>(value: T | symbol): asserts value is T {
  if (p.isCancel(value)) {
    p.cancel('Setup cancelled.');
    process.exit(0);
  }
}

type ProviderId = 'none' | 'openai' | 'ollama' | 'shell' | 'local';

interface ProviderResult {
  provider: OnboardAnswers['provider'];
  shellCmd?: string;
  ollamaUrl?: string;
  ollamaModel?: string;
  embeddingDimension?: number;
}

async function pickProvider(dataDir: string): Promise<ProviderResult> {
  const env = readEngramEnv(dataDir);
  const existing = ConfigSchema.shape.embedding.parse({ provider: env.ENGRAM_EMBEDDING_PROVIDER ?? 'local' }).provider;
  while (true) {
    const choice = await p.select<ProviderId>({
      message: 'Semantic search provider',
      initialValue: existing,
      options: [
        { value: 'local', label: 'Built-in multilingual search', hint: 'offline, no API key or extra install, indexes all namespaces' },
        { value: 'none', label: 'none', hint: 'graph + FTS only — works without any external service' },
        {
          value: 'ollama',
          label: 'Ollama (local, free)',
          hint: 'requires an Ollama server and embedding model',
        },
        {
          value: 'openai',
          label: 'OpenAI API key',
          hint: 'sends memory text to the API, requires OPENAI_API_KEY',
        },
        { value: 'shell', label: 'custom: shell cmd', hint: 'bring your own embedding command (advanced)' },
      ],
    });
    ensureNotCancelled(choice);

    if (choice === 'none' || choice === 'local') {
      return { provider: choice };
    }

    if (choice === 'openai') {
      if (!env.OPENAI_API_KEY) {
        p.log.warn('OPENAI_API_KEY is not set in this shell. Set it and re-run, or pick another provider.');
        continue;
      }
      return { provider: 'openai' };
    }

    if (choice === 'ollama') {
      const url = await p.text({
        message: 'Ollama URL',
        initialValue: env.OLLAMA_URL ?? 'http://localhost:11434',
        validate: v => { if (!/^https?:\/\//.test(v as string)) return 'Must start with http:// or https://'; },
      });
      ensureNotCancelled(url);
      const model = await p.text({
        message: 'Ollama embedding model  (e.g. nomic-embed-text=768, mxbai-embed-large=1024)',
        initialValue: env.OLLAMA_MODEL ?? 'nomic-embed-text',
        validate: v => { if (!(v as string)?.trim()) return 'Model name required'; },
      });
      ensureNotCancelled(model);
      const dim = await p.text({
        message: 'Embedding dimension  (must match the model)',
        initialValue: env.ENGRAM_EMBEDDING_PROVIDER === 'ollama' ? env.ENGRAM_EMBEDDING_DIMENSION ?? '768' : '768',
        validate: v => { if (!/^\d+$/.test(v as string)) return 'Must be a positive integer'; },
      });
      ensureNotCancelled(dim);
      return {
        provider: 'ollama',
        ollamaUrl: url as string,
        ollamaModel: model as string,
        embeddingDimension: Number(dim),
      };
    }

    // shell
    const cmd = await p.text({
      message: 'Shell command  (reads text on stdin, outputs JSON embedding on stdout)',
      placeholder: 'curl -sS http://localhost:8080/embed -d @-',
      validate: v => { if (!(v as string)?.trim()) return 'Command required'; },
    });
    ensureNotCancelled(cmd);
    const dim = await p.text({
      message: 'Embedding dimension',
      initialValue: env.ENGRAM_EMBEDDING_PROVIDER === 'shell' ? env.ENGRAM_EMBEDDING_DIMENSION ?? '1536' : '1536',
      validate: v => { if (!/^\d+$/.test(v as string)) return 'Must be a positive integer'; },
    });
    ensureNotCancelled(dim);
    return {
      provider: 'shell',
      shellCmd: cmd as string,
      embeddingDimension: Number(dim),
    };
  }
}

/** Enable only after the model and index have both been verified. A failed
 * run leaves the selected provider untouched and can resume in batches. */
export async function enableLocalSearch(dataDir: string, namespace: string): Promise<number> {
  if (process.env.ENGRAM_NO_ENV_FILE === '1' ||
    (process.env.ENGRAM_EMBEDDING_PROVIDER && process.env.ENGRAM_EMBEDDING_PROVIDER !== 'local')) {
    throw new Error('Unset ENGRAM_NO_ENV_FILE and ENGRAM_EMBEDDING_PROVIDER to use local search from engram.env.');
  }
  const { createEngramCore, listNamespaces, reembedNamespace } = await import('../service.js');
  const core = createEngramCore({ dataDir, namespace, embedding: { provider: 'local' } });
  try {
    if (!core.vectorStore.isVecEnabled) {
      throw new Error(core.vectorStore.modelConflict ?? 'Local search requires sqlite-vec. Run engram doctor.');
    }
    await core.embeddingProvider!.embed('engram');
    let count = 0;
    for (const name of listNamespaces(core)) {
      count += (await reembedNamespace(core.forNamespace(name))).embedded;
    }
    writeEnvFile({ dataDir, namespace, provider: 'local', installClients: [] });
    return count;
  } finally {
    await core.closeAsync();
  }
}

export async function runOnboard(): Promise<void> {
  console.clear();
  process.stdout.write(renderBanner());
  p.intro('🧠  Engram onboarding');

  p.note(
    [
      'This wizard configures:',
      '  • Data directory + namespace',
      '  • Semantic search provider (optional, live-tested)',
      '  • Claude Code, Codex and Gemini MCP registration (optional)',
      '',
      'Takes ~30 seconds. Press Ctrl+C at any point to cancel.',
    ].join('\n'),
    'What this does',
  );

  // Detect which MCP-supporting CLIs are installed.
  const detectedClients: McpClient[] = [];
  for (const c of MCP_CLIENTS) {
    if (await hasCommand(c.binary)) detectedClients.push(c);
  }

  // Pre-flight: warn if shell already has Engram-managed vars.
  // They will override anything we save here unless the user clears them.
  const preExistingVars = listStaleShellVars();
  if (preExistingVars.length > 0) {
    p.log.warn(
      `Your shell already has these Engram-managed env vars set:\n  ` +
      preExistingVars.join('\n  ') +
      `\nPrecedence is shell > file, so these will OVERRIDE whatever you choose below.\n` +
      `If you want a fresh setup to take effect, plan to unset them after onboarding.`,
    );
  }

  const dataDirInput = await p.text({
    message: 'Data directory',
    placeholder: '~/.engram',
    initialValue: process.env.ENGRAM_DATA_DIR ?? '~/.engram',
    validate: value => {
      if (!value || value.trim().length === 0) return 'Path required';
    },
  });
  ensureNotCancelled(dataDirInput);
  const dataDir = path.resolve(expandHome(dataDirInput as string));

  const namespace = await p.text({
    message: 'Namespace (separates memory pools; use "default" unless you know you want multi-tenant)',
    placeholder: 'default',
    initialValue: readEngramEnv(dataDir).ENGRAM_NAMESPACE ?? 'default',
    validate: value => {
      if (!value || !ConfigSchema.shape.namespace.safeParse(value).success) {
        return 'Use 1–64 letters, numbers, dashes, dots, underscores, or colons';
      }
    },
  });
  ensureNotCancelled(namespace);

  // Loop: pick provider → live-test → on failure offer to re-pick or save anyway
  let providerResult: ProviderResult;
  while (true) {
    providerResult = await pickProvider(dataDir);

    const tentative: OnboardAnswers = {
      dataDir,
      namespace: namespace as string,
      provider: providerResult.provider,
      shellCmd: providerResult.shellCmd,
      ollamaUrl: providerResult.ollamaUrl,
      ollamaModel: providerResult.ollamaModel,
      embeddingDimension: providerResult.embeddingDimension,
      installClients: [],
    };

    if (providerResult.provider === 'none') break;

    const s = p.spinner();
    s.start(`Testing ${providerResult.provider} provider with a sample embedding…`);
    const result = await testProvider(tentative);
    if (result.ok) {
      s.stop(`Provider OK  (${result.message})`);
      break;
    }
    s.stop(`Provider test failed: ${result.message}`);

    const action = await p.select<'retry' | 'save' | 'none'>({
      message: 'How would you like to proceed?',
      initialValue: 'retry',
      options: [
        { value: 'retry', label: 'Pick a different provider' },
        { value: 'none', label: 'Skip semantic search (provider=none)' },
        { value: 'save', label: 'Save this config anyway (you can fix it later in engram.env)' },
      ],
    });
    ensureNotCancelled(action);
    if (action === 'save') break;
    if (action === 'none') {
      providerResult = { provider: 'none' };
      break;
    }
    // retry → loop continues
  }

  let installClients: McpClientId[] = [];
  if (detectedClients.length === 0) {
    p.log.info('No MCP-capable CLIs detected (claude/codex/gemini) — skipping automatic registration');
  } else {
    const selected = await p.multiselect<McpClientId>({
      message: `Register Engram with which MCP clients?  (space to toggle, enter to confirm)`,
      initialValues: detectedClients.map(c => c.id),
      required: false,
      options: detectedClients.map(c => ({
        value: c.id,
        label: c.label,
        hint: `${c.binary} mcp add engram …`,
      })),
    });
    ensureNotCancelled(selected);
    installClients = selected as McpClientId[];
  }

  const answers: OnboardAnswers = {
    dataDir,
    namespace: namespace as string,
    provider: providerResult.provider,
    shellCmd: providerResult.shellCmd,
    ollamaUrl: providerResult.ollamaUrl,
    ollamaModel: providerResult.ollamaModel,
    embeddingDimension: providerResult.embeddingDimension,
    installClients,
  };

  const clientsLabel = installClients.length === 0
    ? 'none'
    : installClients
        .map(id => MCP_CLIENTS.find(c => c.id === id)?.label ?? id)
        .join(', ');

  p.note(
    [
      `Data dir:     ${dataDir}`,
      `Namespace:    ${namespace}`,
      `Provider:     ${providerResult.provider}` + providerSummary(providerResult),
      `MCP clients:  ${clientsLabel}`,
    ].join('\n'),
    'Review — about to apply',
  );

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  p.log.success(`Data directory ready  ${dataDir}`);

  let envPath: string;
  if (answers.provider === 'local') {
    const s = p.spinner();
    s.start('Indexing all namespaces locally…');
    try {
      const count = await enableLocalSearch(dataDir, answers.namespace);
      s.stop(`Indexed ${count} memories locally.`);
    } catch (error) {
      s.stop('Local search setup failed.');
      throw error;
    }
    envPath = path.join(dataDir, 'engram.env');
  } else {
    envPath = writeEnvFile(answers);
  }
  p.log.success(`Env file written      ${envPath}`);

  // Post-write conflict check — surface the stale-shell-vars footgun loudly.
  const conflicts = detectShellConflicts(answers);
  if (conflicts.length > 0) {
    const lines = [
      `${conflicts.length} env var${conflicts.length === 1 ? '' : 's'} in your shell will override the file:`,
      ...conflicts.map(c => `  ${c.key}`),
      '',
      'Run this in your current shell to use the file values:',
      `  unset ${conflicts.map(c => c.key).join(' ')}`,
      '',
      'Or open a new terminal that does not have these set.',
    ];
    p.note(lines.join('\n'), 'Shell env conflicts');
  }

  const entry = findEngramEntry();
  if (!fs.existsSync(entry)) {
    p.log.warn(`Engram binary not found at ${entry} — if you installed from source, run \`bun run build\``);
  } else {
    p.log.info(`Engram binary         ${entry}`);
  }

  const registrationResults: Array<{ client: McpClient; ok: boolean; message: string }> = [];
  for (const id of installClients) {
    const client = MCP_CLIENTS.find(c => c.id === id);
    if (!client) continue;
    const s = p.spinner();
    s.start(`Registering Engram with ${client.label}  (up to 30s)`);
    const result = await runMcpAdd(client, entry, answers);
    if (result.ok) {
      s.stop(`${client.label} MCP registered ✓`);
      if (result.output) p.log.info(result.output);
    } else {
      s.stop(`${client.label} MCP registration failed — ${result.message}`);
      if (result.output) p.log.error(result.output);
    }
    registrationResults.push({ client, ok: result.ok, message: result.message });
  }

  // For any detected client we did NOT register, or any failure, print manual fallback instructions.
  const needsManual = registrationResults.some(r => !r.ok)
    || (detectedClients.length > installClients.length);
  if (needsManual) {
    printManualMcpInstructions(entry, answers, detectedClients);
  }

  // Offer to write usage instructions into each client's global instruction file
  const installedInstructionFiles = await offerInstructionInstall(installClients);
  void installedInstructionFiles;

  // Offer to install auto-capture hooks for whichever host AI CLIs are
  // present (Claude Code / Codex CLI / Gemini CLI). Hooks are the HARD
  // mechanism — instructions alone aren't reliable.
  const anyHostAiPresent = installClients.length > 0
    || (await hasCommand('claude'))
    || (await hasCommand('codex'))
    || (await hasCommand('gemini'));
  if (anyHostAiPresent) {
    await offerHookInstall(dataDir, answers.namespace, entry);
  }

  const verifySteps: string[] = [];
  if (installClients.includes('claude')) {
    verifySteps.push('   Claude Code: /mcp menu → engram should appear');
  }
  if (installClients.includes('codex')) {
    verifySteps.push('   Codex CLI:   `codex mcp list` → engram should appear');
  }
  if (installClients.includes('gemini')) {
    verifySteps.push('   Gemini CLI:  `gemini mcp list` → engram should appear');
  }

  p.note(
    [
      '1. Verify the install:',
      `     export ENGRAM_DATA_DIR=${quoteShell(dataDir)}`,
      '     engram doctor',
      '',
      '2. See your memory graph stats:',
      '     engram status',
      '',
      ...(installClients.length > 0
        ? [
          '3. Test in your AI client(s):',
          ...verifySteps,
          '   Try: "remember that I prefer TypeScript"',
          '        then later: "what languages do I prefer?"',
          '',
        ]
        : [
          '3. Register Engram with your MCP client (see Manual MCP install above).',
          '',
        ]),
      `MCP and hooks use ${envPath}. Set ENGRAM_DATA_DIR in your shell to use it in the CLI.`,
      'Edit that file to change the provider. Client data directories and namespaces are set at registration.',
      `(Override at runtime with shell env vars, or set ENGRAM_NO_ENV_FILE=1 to skip auto-load.)`,
      '',
      'Learn more: https://github.com/kooroot/Engram#readme',
    ].join('\n'),
    'Next steps',
  );

  p.outro('Setup complete.');
}

function providerSummary(r: ProviderResult): string {
  if (r.provider === 'local') return '  (bundled Blink, offline, 256 dimensions)';
  if (r.provider === 'ollama') {
    return `  (${r.ollamaModel} @ ${r.ollamaUrl}, dim=${r.embeddingDimension})`;
  }
  if (r.provider === 'shell') {
    return `  (dim=${r.embeddingDimension})`;
  }
  return '';
}

async function offerInstructionInstall(installedClientIds: McpClientId[]): Promise<InstructionFile[]> {
  // Default to instruction files for clients we just registered with MCP;
  // user can still toggle to include or exclude any.
  const allFiles = getInstructionFiles();
  if (allFiles.length === 0) return [];

  const initialValues = allFiles
    .filter(f => installedClientIds.includes(f.clientId as McpClientId))
    .map(f => f.clientId);

  const wantInstall = await p.confirm({
    message: 'Add Engram usage instructions to your AI CLIs?  (token-conscious template, idempotent)',
    initialValue: initialValues.length > 0,
  });
  ensureNotCancelled(wantInstall);
  if (!wantInstall) {
    return [];
  }

  const selected = await p.multiselect<InstructionClientId>({
    message: 'Pick which instruction files to update:',
    initialValues: initialValues as InstructionClientId[],
    required: false,
    options: allFiles.map(f => ({
      value: f.clientId,
      label: f.label,
      hint: f.path,
    })),
  });
  ensureNotCancelled(selected);
  const picks = selected as InstructionClientId[];
  const filesToUpdate = allFiles.filter(f => picks.includes(f.clientId));
  if (filesToUpdate.length === 0) return [];

  const updated: InstructionFile[] = [];
  for (const file of filesToUpdate) {
    try {
      const result = installInstructions(file);
      const verb = result.status === 'unchanged' ? 'already current' : result.status;
      p.log.success(`${file.label} — ${verb}  (${file.path})`);
      updated.push(file);
    } catch (err) {
      p.log.error(`${file.label} — failed: ${(err as Error).message}`);
    }
  }
  return updated;
}

function printManualMcpInstructions(
  entry: string,
  answers: OnboardAnswers,
  detected: readonly McpClient[],
): void {
  // Show command for each client; mark which ones aren't installed locally.
  const sections: string[] = [];
  for (const client of MCP_CLIENTS) {
    const installed = detected.some(d => d.id === client.id);
    const cmd = formatMcpAddCommand(client, entry, answers);
    sections.push(`# ${client.label}${installed ? '' : '  (not installed locally)'}`);
    sections.push(cmd);
    sections.push('');
  }
  p.note(sections.join('\n').trimEnd(), 'Manual MCP install commands');
}

function formatMcpAddCommand(client: McpClient, entry: string, answers: OnboardAnswers): string {
  const args = buildMcpAddArgs(client, entry, answers);
  const lines: string[] = [client.binary];
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if ((a === '--env' || a === '-e') && i + 1 < args.length) {
      lines.push(`${a} ${quoteIfNeeded(args[i + 1])}`);
      i += 2;
    } else if (a === '--scope' && i + 1 < args.length) {
      lines.push(`${a} ${args[i + 1]}`);
      i += 2;
    } else if (a === '-s' && i + 1 < args.length) {
      lines.push(`${a} ${args[i + 1]}`);
      i += 2;
    } else {
      lines.push(quoteIfNeeded(a));
      i += 1;
    }
  }
  return lines.map((l, idx) => (idx === 0 ? l : `  ${l}`)).join(' \\\n');
}

function quoteIfNeeded(s: string): string {
  if (/^[A-Za-z0-9_./:=@-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// ─── Hook installation (Claude Code + Codex + Gemini) ────────────

function hasCliSync(name: string): boolean {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [name], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

async function offerHookInstall(dataDir: string, namespace: string, engramBin: string): Promise<void> {
  const wantHooks = await p.confirm({
    message: 'Install auto-capture hooks for your AI CLIs?  (per-turn memory injection + post-session autosave)',
    initialValue: true,
  });
  ensureNotCancelled(wantHooks);
  if (!wantHooks) return;

  const available = MCP_CLIENTS.filter(client => hasCliSync(client.binary));
  if (available.length === 0) {
    p.log.warn('None of claude/codex/gemini CLIs detected on PATH. Skipping hook install.');
    return;
  }

  const picks = await p.multiselect<HostAi>({
    message: 'Install hooks for which CLIs?  (space to toggle, enter to confirm)',
    required: false,
    initialValues: available.map(a => a.id),
    options: available.map(a => ({ value: a.id, label: a.label })),
  });
  ensureNotCancelled(picks);

  const picked = picks as HostAi[];
  for (const a of available) {
    if (!picked.includes(a.id)) continue;
    try {
      installHooks({ hostAi: a.id, engramBin, dataDir, namespace });
      p.log.success(`${a.label} hooks installed for ${namespace} in ${dataDir}`);
    } catch (err) {
      p.log.error(`Failed to install ${a.label} hooks: ${(err as Error).message}`);
    }
  }

  // Auth preflight: the autosave hook calls `engram autosave` which
  // auto-detects any host AI CLI (claude > codex > gemini, in that
  // priority order) or the Anthropic SDK (requires ANTHROPIC_API_KEY).
  // ENGRAM_HOST_AI baked into the hook script overrides the default
  // priority so each CLI's autosave stays on its own LLM.
  const cliChecks: Array<{ name: string; provider: string }> = [
    { name: 'claude', provider: 'claude-cli (subscription)' },
    { name: 'codex',  provider: 'codex-cli (subscription)' },
    { name: 'gemini', provider: 'gemini-cli (subscription)' },
  ];
  const found: string[] = [];
  for (const c of cliChecks) {
    try {
      execFileSync('which', [c.name], { stdio: ['ignore', 'pipe', 'ignore'] });
      found.push(c.provider);
    } catch { /* not on PATH */ }
  }

  if (found.length > 0) {
    p.log.info(`Detected: ${found.join(', ')}`);
    p.log.info('Each hook has ENGRAM_HOST_AI baked in so autosave stays on the right CLI.');
  } else if (process.env['ANTHROPIC_API_KEY']) {
    p.log.info('Will use ANTHROPIC_API_KEY for autosave (no host CLIs detected).');
  } else {
    p.log.warn(
      `No CLI providers and no ANTHROPIC_API_KEY — ` +
      `autosave hooks will fail until one is available.`,
    );
  }
}
