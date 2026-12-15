/** Run with bun scripts/bench-fts.ts. Each run owns a fresh, disposable DB. */
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngramCore, searchNodes } from '../src/service.js';
import type { CreateNodeOp } from '../src/types/index.js';

process.env.ENGRAM_NO_ENV_FILE = '1';
using dir = mkdtempDisposableSync(join(tmpdir(), 'engram-fts-'));
const core = createEngramCore({
  dataDir: dir.path, dbFilename: 'engram.db', vecDbFilename: 'engram-vec.db',
  embedding: { provider: 'none' },
}, { disableAutoEmbed: true });
const stateTree = core.stateTree;

const sizes = [100, 1000, 10_000];

let populated = 0;
for (const n of sizes) {
  // Populate n nodes
  const ops: CreateNodeOp[] = [];
  for (let i = populated; i < n; i++) {
    ops.push({
      op: 'create',
      type: i % 5 === 0 ? 'person' : i % 5 === 1 ? 'project' : i % 5 === 2 ? 'concept' : i % 5 === 3 ? 'rule' : 'fact',
      name: `Entity${i}`,
      properties: { domain: `domain${i % 20}`, role: i % 3 === 0 ? 'engineer' : i % 3 === 1 ? 'designer' : 'pm' },
      summary: `Summary for entity ${i} about ${i % 2 === 0 ? 'platform' : 'product'} work`,
    });
  }

  // Batched to stay under mutate limit of 50 per call
  const BATCH = 50;
  for (let i = 0; i < ops.length; i += BATCH) {
    stateTree.mutate(ops.slice(i, i + BATCH));
  }

  populated = n;

  // Run FTS search several times and measure
  const queries = ['engineer', 'platform', 'domain5', 'entity42'];
  const iterations = 100;

  let ftsTotalMs = 0;
  for (const q of queries) {
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      searchNodes(core, q, 20);
    }
    ftsTotalMs += performance.now() - t0;
  }

  // Count current row
  const count = core.db.prepare('SELECT COUNT(*) as n FROM nodes').get() as { n: number };

  console.log(`${count.n} nodes: ${queries.length * iterations} FTS searches took ${ftsTotalMs.toFixed(1)}ms total, avg ${(ftsTotalMs / (queries.length * iterations)).toFixed(2)}ms/search`);
}

await core.closeAsync();
