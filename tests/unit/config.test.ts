import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { supportsRuntime } from '../../src/version.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadConfig } from '../../src/config/index.js';

const ENV_KEYS = [
  'ENGRAM_NO_ENV_FILE',
  'ENGRAM_DATA_DIR',
  'ENGRAM_DB_FILENAME',
  'ENGRAM_VEC_DB_FILENAME',
  'ENGRAM_NAMESPACE',
  'ENGRAM_HISTORY_KEEP_VERSIONS',
  'ENGRAM_EMBEDDING_PROVIDER',
  'ENGRAM_EMBEDDING_DIMENSION',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'ENGRAM_EMBEDDING_CMD',
  'ENGRAM_EMBEDDING_TIMEOUT_MS',
  'OLLAMA_URL',
  'OLLAMA_MODEL',
  'ENGRAM_DEDUP_SEMANTIC',
  'ENGRAM_DEDUP_SEMANTIC_THRESHOLD',
] as const;

describe('loadConfig', () => {
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    saved.clear();
    for (const key of ENV_KEYS) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env['ENGRAM_NO_ENV_FILE'] = '1';
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('uses one home directory even if the current project has its own database', () => {
    const cwd = process.cwd();
    const dir = mkdtempSync(join(tmpdir(), 'engram-config-'));
    try {
      mkdirSync(join(dir, 'data'));
      writeFileSync(join(dir, 'data', 'engram.db'), '');
      process.chdir(dir);
      expect(loadConfig().dataDir).toBe(join(homedir(), '.engram'));
      process.env['ENGRAM_DATA_DIR'] = './data';
      expect(loadConfig().dataDir).toBe(join(process.cwd(), 'data'));
      expect(loadConfig({ dataDir: dir }).dataDir).toBe(dir);
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires the tested SQLite runtime baselines', () => {
    expect(supportsRuntime('bun', '1.2.0')).toBe(false);
    expect(supportsRuntime('bun', '1.4.2')).toBe(true);
    expect(supportsRuntime('node', '22.13.0')).toBe(false);
    expect(supportsRuntime('node', '24.16.9')).toBe(false);
    expect(supportsRuntime('node', '24.17.0')).toBe(true);
    expect(supportsRuntime('node', '26.0.0')).toBe(true);
  });

  it('defaults node_history retention to 20 snapshots plus original v1', () => {
    const config = loadConfig();
    expect(config.maintenance.historyKeepVersions).toBe(20);
  });

  it('reads node_history retention from ENGRAM_HISTORY_KEEP_VERSIONS', () => {
    process.env['ENGRAM_HISTORY_KEEP_VERSIONS'] = '0';
    const config = loadConfig();
    expect(config.maintenance.historyKeepVersions).toBe(0);
  });

  it('lets explicit maintenance overrides win over env vars', () => {
    process.env['ENGRAM_HISTORY_KEEP_VERSIONS'] = '3';
    const config = loadConfig({ maintenance: { historyKeepVersions: 7 } });
    expect(config.maintenance.historyKeepVersions).toBe(7);
  });
});
