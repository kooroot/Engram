import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';

function readFile(filePath: string): NodeJS.ProcessEnv {
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Expected a private regular file: ${filePath}`);
    if (process.platform !== 'win32' && (stat.mode & 0o077)) fs.fchmodSync(fd, 0o600);
    const body = fs.readFileSync(fd, 'utf8');
    const values = parseEnv(body);
    // Reject malformed auth declarations instead of silently turning off auth.
    if (/^\s*(?:export\s+)?ENGRAM_API_TOKEN\b/m.test(body) && values.ENGRAM_API_TOKEN === undefined) {
      throw new Error(`Invalid ENGRAM_API_TOKEN declaration in ${filePath}`);
    }
    return values;
  } finally {
    fs.closeSync(fd);
  }
}

function envPath(dataDir?: string): string {
  return path.join(dataDir ?? process.env.ENGRAM_DATA_DIR ?? path.join(os.homedir(), '.engram'), 'engram.env');
}

/** Library use is scoped to the selected data directory, never process-global. */
export function readEngramEnv(dataDir?: string): NodeJS.ProcessEnv {
  if (process.env.ENGRAM_NO_ENV_FILE === '1') return process.env;
  return { ...readFile(envPath(dataDir)), ...process.env };
}

/** Explicit opt-in for CLI/process-wide loading. Existing environment wins. */
export function loadEnvFile(filePath: string): string[] {
  const keys: string[] = [];
  for (const [key, value] of Object.entries(readFile(filePath))) {
    if (value === undefined || process.env[key] !== undefined) continue;
    process.env[key] = value;
    keys.push(key);
  }
  return keys;
}

export function autoLoadEngramEnv(dataDir?: string): void {
  if (process.env.ENGRAM_NO_ENV_FILE !== '1') loadEnvFile(envPath(dataDir));
}
