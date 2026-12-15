import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string; engines: { node: string; bun: string } };

export const ENGRAM_VERSION = pkg.version;
export const RUNTIME_REQUIREMENTS = `Bun ${pkg.engines.bun} or Node.js ${pkg.engines.node}`;

/** engines contains inclusive x.y.z minimums for the two native SQLite drivers. */
export function supportsRuntime(engine: keyof typeof pkg.engines, version: string): boolean {
  const [major, minor, patch] = version.split('.').map(Number);
  const [minMajor, minMinor, minPatch] = pkg.engines[engine].slice(2).split('.').map(Number);
  return major > minMajor || (major === minMajor && (minor > minMinor || (minor === minMinor && patch >= minPatch)));
}

const engine = process.versions.bun ? 'bun' : 'node';
const version = process.versions[engine]!;
export const runtime = {
  engine,
  label: `${engine === 'bun' ? 'Bun' : 'Node.js'} v${version}`,
  supported: supportsRuntime(engine, version),
};
