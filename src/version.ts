import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version?: string };

export const ENGRAM_VERSION: string = pkg.version ?? '2.0.0';
