/**
 * Regression suite for P1 audit fixes (v2.1.0):
 *   1. storage-01/02: Decay cliff eliminated (excess-days exponent) + unarchive + real --dry-run counts
 *   2. storage-03/04/18: Auto-dedup safety (1-char tokens, rule exact-only, no subset clobber) + no bridge chaining + mergeNodes guards
 *   3. storage-05/06/07/08: Vector cleanup on delete/archive/merge + namespace-scoped vec_distance_L2 + search_memory min_similarity + FTS5 sanitize
 *   4. storage-09/10 / periphery-03/04: Import preserves edges/FTS/v2-attribution, validates strategy, dedups & re-chains events cleanly
 *   5. periphery-08/09: Reset clears handoffs/idempotency/vec_embeddings; backup uses VACUUM INTO; restore blocks on live open DB
 *   6. periphery-06: Autosave hook re-entrancy + unchanged-transcript dedup guard
 *   7. authz-06/07/08: OAuth live scope re-derivation, /revoke, persisted DCR across restarts, rate-limiter public-path Bearer bypass & Bun requestIP
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  createEngramCore,
  exportNamespace,
  getContextBrief,
  importBundle,
  pinRule,
  runMaintenanceCycle,
  sanitizeFtsQuery,
  searchNodes,
  writeHandoff,
} from '../../src/service.js';
import { createApp } from '../../src/api/index.js';
import { createBackup } from '../../src/cli/backup.js';
import { runRestore } from '../../src/cli/restore.js';
import { runReset } from '../../src/cli/reset.js';
import { getHookTemplates } from '../../src/cli/onboard.js';
import type { TokensFileConfig } from '../../src/auth/tokens.js';

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

async function startTestServer(app: { fetch: (req: Request, env?: unknown) => Response | Promise<Response> }) {
  const bunGlobal = (globalThis as {
    Bun?: {
      serve: (o: { fetch: typeof app.fetch; port: number; hostname: string }) => {
        port: number;
        stop: (force?: boolean) => void;
      };
    };
  }).Bun;

  if (bunGlobal?.serve) {
    const server = bunGlobal.serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    return {
      baseUrl: `http://127.0.0.1:${server.port}`,
      stop: async () => { server.stop(true); },
    };
  }
  const { serve } = await import('@hono/node-server');
  return new Promise<{ baseUrl: string; stop: () => Promise<void> }>((resolve) => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
      resolve({
        baseUrl: `http://127.0.0.1:${info.port}`,
        stop: () => new Promise<void>(r => server.close(() => r())),
      });
    });
  });
}

describe('P1 Audit Fixes (Accuracy, Integrity, OAuth, Rate Limiter, Hooks)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-p1-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('P1-1 (storage-01/02): avoids 90-day decay cliff, supports unarchive, and computes accurate --dry-run counts', async () => {
    const core = createEngramCore({ dataDir: tmpDir, namespace: 'default' }, { disableAutoEmbed: true });
    try {
      const id = core.stateTree.mutate([
        { op: 'create', type: 'concept', name: 'Architecture Note', confidence: 1.0 },
      ]).results[0]!.node_id;
      const orphanId = core.stateTree.mutate([
        { op: 'create', type: 'fact', name: 'Old Orphan Fact', confidence: 0.9 },
      ]).results[0]!.node_id;

      // Backdate concept to 91 days ago (1 day past default 90-day threshold)
      core.db.prepare(
        "UPDATE nodes SET updated_at = strftime('%Y-%m-%dT%H:%M:%f','now','-91 days') WHERE id = ?",
      ).run(id);
      // Backdate orphan fact to 40 days ago (past default 30-day orphan grace)
      core.db.prepare(
        "UPDATE nodes SET updated_at = strftime('%Y-%m-%dT%H:%M:%f','now','-40 days') WHERE id = ?",
      ).run(orphanId);

      // Dry-run MUST report exact non-zero counts without mutating DB!
      const dry = runMaintenanceCycle(core, true);
      expect(dry.decayed).toBe(1);
      expect(dry.orphansDetected).toBe(1);
      expect(dry.archived).toBe(1);
      expect(core.stateTree.getNode(id)!.confidence).toBe(1.0);
      expect(core.stateTree.getNode(orphanId)!.archived).toBe(false);

      // Actual run: 91-day node decays gently (0.95^1 = 0.95), NOT cliff to 0.0099!
      const real = runMaintenanceCycle(core, false);
      expect(real.decayed).toBe(1);
      expect(real.orphansDetected).toBe(1);
      expect(real.archived).toBe(1);

      const decayedNode = core.stateTree.getNode(id)!;
      expect(decayedNode.archived).toBe(false);
      expect(decayedNode.confidence).toBeCloseTo(0.95, 2);

      // Archived orphan can be restored through the public mutation surface.
      expect(core.stateTree.getNode(orphanId)!.archived).toBe(true);
      core.stateTree.mutate([{ op: 'unarchive', node_id: orphanId }]);
      const restored = core.stateTree.getNode(orphanId)!;
      expect(restored.archived).toBe(false);
      expect(restored.confidence).toBeGreaterThanOrEqual(0.5);
    } finally {
      await core.closeAsync();
    }
  });

  it('P1-2 (storage-03/18): prevents create-time collisions on Phase 1/2, Redis, and rules; enforces mergeNodes type & archive guards', async () => {
    const core = createEngramCore({ dataDir: tmpDir, namespace: 'default' }, { disableAutoEmbed: true });
    try {
      const p1 = core.stateTree.mutate([{ op: 'create', type: 'plan', name: 'Phase 1 plan', summary: 'First' }]).results[0]!;
      const p2 = core.stateTree.mutate([{ op: 'create', type: 'plan', name: 'Phase 2 plan', summary: 'Second' }]).results[0]!;
      expect(p2.auto_merged).toBeUndefined();
      expect(p1.node_id).not.toBe(p2.node_id);

      const r1 = core.stateTree.mutate([{ op: 'create', type: 'concept', name: 'Redis Cluster failover runbook' }]).results[0]!;
      const r2 = core.stateTree.mutate([{ op: 'create', type: 'concept', name: 'Redis' }]).results[0]!;
      expect(r2.auto_merged).toBeUndefined();
      expect(r1.node_id).not.toBe(r2.node_id);

      // Distinct rules with high token overlap must NOT clobber each other
      const rule1 = pinRule(core, { name: 'Always use strict TypeScript', summary: 'Rule A', scope: 'default' });
      const rule2 = pinRule(core, { name: 'Always use strict TypeScript config', summary: 'Rule B', scope: 'default' });
      expect(rule1.node_id).not.toBe(rule2.node_id);

      // mergeNodes rejects mismatched types (e.g. rule -> person)
      const person = core.stateTree.mutate([{ op: 'create', type: 'person', name: 'Alice' }]).results[0]!;
      expect(() => core.stateTree.mergeNodes(rule1.node_id, person.node_id)).toThrow(/different types/i);

      // mergeNodes rejects archived source or target
      const bob1 = core.stateTree.mutate([{ op: 'create', type: 'person', name: 'Bob One' }]).results[0]!;
      const bob2 = core.stateTree.mutate([{ op: 'create', type: 'person', name: 'Bob Two' }]).results[0]!;
      core.stateTree.mergeNodes(bob1.node_id, bob2.node_id);
      expect(() => core.stateTree.mergeNodes(bob1.node_id, person.node_id)).toThrow(/archived source/i);
      expect(() => core.stateTree.mergeNodes(person.node_id, bob1.node_id)).toThrow(/archived target/i);
    } finally {
      await core.closeAsync();
    }
  });

  it('P1-3 (storage-05/06/08): removes vectors on delete/archive/merge, avoids small-namespace KNN starvation, and handles punctuation/operators in FTS5', async () => {
    const core = createEngramCore(
      { dataDir: tmpDir, namespace: 'ns-small', embedding: { provider: 'local', dimension: 32 } },
      { disableAutoEmbed: true },
    );
    try {
      // a) storage-05: vector cleanup on delete & merge even with disableAutoEmbed=true
      const delId = core.stateTree.mutate([
        { op: 'create', type: 'fact', name: 'Sensitive Secret', summary: 'Delete me cleanly' },
      ]).results[0]!.node_id;
      const vec = new Float32Array(32).fill(0.1);
      core.vectorStore.store({ source_type: 'node', source_id: delId, text: 'Sensitive Secret', embedding: vec });
      expect(core.vectorStore.getStoredEmbedText('node', delId)).toBe('Sensitive Secret');

      core.stateTree.mutate([{ op: 'delete', node_id: delId }]);
      expect(core.vectorStore.getStoredEmbedText('node', delId)).toBeNull();
      if (core.vectorStore.isVecEnabled) {
        const hits = core.vectorStore.search({ embedding: vec, limit: 5 });
        expect(hits.find(h => h.source_id === delId)).toBeUndefined();
      }

      // b) storage-06: small namespace NOT starved by 30 identical vectors in a larger namespace
      if (core.vectorStore.isVecEnabled) {
        const targetVec = new Float32Array(32);
        targetVec[0] = 1.0;
        const smallVec = new Float32Array(32);
        smallVec[0] = 0.7;
        smallVec[1] = 0.714;

        const largeCore = core.forNamespace('ns-large');
        for (let i = 0; i < 30; i++) {
          largeCore.vectorStore.store({
            source_type: 'node',
            source_id: `large-${i}`,
            text: `Large item ${i}`,
            embedding: targetVec,
          });
        }
        core.vectorStore.store({
          source_type: 'node',
          source_id: 'small-only-1',
          text: 'Small namespace needle',
          embedding: smallVec,
        });

        const smallHits = core.vectorStore.search({ embedding: targetVec, limit: 3 });
        expect(smallHits).toHaveLength(1);
        expect(smallHits[0]!.source_id).toBe('small-only-1');
      }

      // c) storage-08: sanitizeFtsQuery handles hyphens, dots, colons, and FTS operators
      core.stateTree.mutate([
        { op: 'create', type: 'concept', name: 'sqlite-vec', summary: 'Vector extension for node.js and project:hub' },
        { op: 'create', type: 'concept', name: 'Alpha AND NOT Beta', summary: 'Boolean words' },
      ]);
      expect(sanitizeFtsQuery('sqlite-vec')).toBe('"sqlite"* OR "vec"*');
      expect(sanitizeFtsQuery('node.js')).toBe('"node"* OR "js"*');
      expect(sanitizeFtsQuery('a AND NOT b')).toBe('"a"* OR "AND"* OR "NOT"* OR "b"*');

      expect(searchNodes(core, 'sqlite-vec', 10).map(n => n.name)).toContain('sqlite-vec');
      expect(searchNodes(core, 'node.js', 10).map(n => n.name)).toContain('sqlite-vec');
      expect(searchNodes(core, 'project:hub', 10).map(n => n.name)).toContain('sqlite-vec');
      expect(searchNodes(core, 'Alpha AND NOT Beta', 10).map(n => n.name)).toContain('Alpha AND NOT Beta');
    } finally {
      await core.closeAsync();
    }
  });

  it('P1-4 (storage-09/10 / periphery-03/04): import overwrite preserves edges & FTS, keeps v2 attribution, rejects bad strategy, and keeps event chain valid', async () => {
    const dirA = path.join(tmpDir, 'imp-a');
    const dirB = path.join(tmpDir, 'imp-b');
    const coreA = createEngramCore({ dataDir: dirA, namespace: 'proj:x' }, { disableAutoEmbed: true });
    const coreB = createEngramCore({ dataDir: dirB, namespace: 'proj:x' }, { disableAutoEmbed: true });
    try {
      const m = coreA.stateTree.mutate(
        [
          { op: 'create', type: 'project', name: 'Engram', summary: 'v1 summary' },
          { op: 'create', type: 'person', name: 'Alice', summary: 'Lead' },
        ],
        { source_agent: 'claude-duet', role: 'lead', task_id: 'task-42' },
      );
      const engramId = m.results[0]!.node_id;
      const aliceId = m.results[1]!.node_id;
      coreA.stateTree.link(
        [{ op: 'create', source_id: aliceId, predicate: 'leads', target_id: engramId }],
        { source_agent: 'claude-duet', task_id: 'task-42' },
      );

      const bundle = exportNamespace(coreA);

      // Invalid strategy must throw instead of silently overwriting
      expect(() => importBundle(coreB, bundle, { conflictStrategy: 'overwite' as any })).toThrow(/Invalid import strategy/);

      // Initial import into B
      importBundle(coreB, bundle);
      expect(coreB.eventLog.verifyIntegrity().valid).toBe(true);
      expect(coreB.stateTree.getNode(engramId)?.source_agent).toBe('claude-duet');
      expect(coreB.stateTree.getNode(engramId)?.task_id).toBe('task-42');

      // Add a post-export node + edge on B referencing engramId
      const bobId = coreB.stateTree.mutate([
        { op: 'create', type: 'person', name: 'Bob', summary: 'Contributor' },
      ]).results[0]!.node_id;
      coreB.stateTree.link([{ op: 'create', source_id: bobId, predicate: 'works_on', target_id: engramId }]);

      // Update summary on A and re-import with overwrite -> Bob's edge MUST survive!
      coreA.stateTree.mutate([{ op: 'update', node_id: engramId, summary: 'v2 updated summary' }]);
      const bundle2 = exportNamespace(coreA);
      const eventsBefore = coreB.eventLog.queryRecent(100).length;
      importBundle(coreB, bundle2, { conflictStrategy: 'overwrite' });

      expect(coreB.stateTree.getNode(engramId)?.summary).toBe('v2 updated summary');
      // Post-export edge Bob -> Engram must NOT have been cascade-deleted!
      expect(coreB.stateTree.getEdgesFrom(bobId).map(e => e.target_id)).toContain(engramId);
      // FTS5 stays in sync
      expect(searchNodes(coreB, 'updated', 10).map(n => n.id)).toContain(engramId);
      // Event chain integrity remains valid AND old events were not duplicated
      expect(coreB.eventLog.verifyIntegrity().valid).toBe(true);
      const eventsAfter = coreB.eventLog.queryRecent(100).length;
      expect(eventsAfter).toBe(eventsBefore + 1); // only the 1 new update event added
    } finally {
      await coreA.closeAsync();
      await coreB.closeAsync();
    }
  });

  it('P1-5 (periphery-08/09): reset clears handoffs, idempotency, and vec_embeddings; restore blocks while another live Engram process holds DB open', async () => {
    const core = createEngramCore(
      { dataDir: tmpDir, namespace: 'proj:reset', embedding: { provider: 'local', dimension: 16 } },
      { disableAutoEmbed: true },
    );

    const nodeId = core.stateTree.mutate([
      { op: 'create', type: 'fact', name: 'Temp Fact', summary: 'Will be reset' },
    ]).results[0]!.node_id;
    writeHandoff(core, {
      task_id: 'task-reset-1',
      namespace: 'proj:reset',
      from_agent: 'coder',
      summary: 'Old handoff summary',
    });
    await core.idempotencyStore.run('idem-reset-1', 'proj:reset', 'mutate_state', () => ({ ok: true }));
    core.vectorStore.store({
      source_type: 'node',
      source_id: nodeId,
      text: 'Temp Fact',
      embedding: new Float32Array(16).fill(0.25),
    });

    // Backup uses VACUUM INTO and populates handoffs & engramVersion
    const snap = createBackup(core, { label: 'pre-reset-check', silent: true });
    expect(snap.meta.engramVersion).toBeTruthy();
    expect(snap.meta.totals.handoffs).toBe(1);

    // Reset namespace
    await runReset(core, { yes: true, noBackup: true });

    expect(core.handoffStore.listByTask('task-reset-1', ['proj:reset'])).toHaveLength(0);
    expect(
      (core.db.prepare('SELECT COUNT(*) AS n FROM idempotency_keys WHERE namespace = ?').get('proj:reset') as { n: number }).n,
    ).toBe(0);
    if (core.vectorStore.isVecEnabled) {
      const vecCount = (core.vecDb.db.prepare('SELECT COUNT(*) AS n FROM vec_embeddings').get() as { n: number }).n;
      expect(vecCount).toBe(0);
    }
    const briefAfterReset = getContextBrief(core, { project: 'proj:reset', readScopes: ['proj:reset'] });
    expect(briefAfterReset).not.toContain('Old handoff summary');

    // periphery-08: spawn a second live process holding engram.db open -> restore MUST refuse!
    const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
    const serviceEntry = isBun
      ? path.resolve(process.cwd(), 'src/service.ts')
      : new URL('../../dist/service.js', import.meta.url).href;
    const holder = spawn(process.execPath, [
      '-e',
      `import { createEngramCore } from ${JSON.stringify(serviceEntry)};
       const c = createEngramCore({ dataDir: ${JSON.stringify(tmpDir)} }, { disableAutoEmbed: true });
       console.log('HOLDER_READY');
       setInterval(() => c.db.prepare('SELECT 1').get(), 250);`,
    ], { env: { ...process.env, ENGRAM_NO_ENV_FILE: '1' } });
    const closed = new Promise<void>(resolve => holder.once('close', () => resolve()));
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('holder start timeout')), 4000);
        let output = '';
        holder.stdout.on('data', chunk => {
          output += String(chunk);
          if (output.includes('HOLDER_READY')) {
            clearTimeout(timer);
            resolve();
          }
        });
        holder.once('error', reject);
        holder.once('close', () => {
          clearTimeout(timer);
          reject(new Error('holder exited before opening the database'));
        });
      });
      await expect(runRestore(core, { id: snap.id, yes: true, noSafetyBackup: true }))
        .rejects.toThrow(/another process currently has the Engram database open/i);
    } finally {
      holder.kill('SIGKILL');
      await closed;
      await core.closeAsync();
    }

    const core2 = createEngramCore({ dataDir: tmpDir, namespace: 'proj:reset' }, { disableAutoEmbed: true });
    await runRestore(core2, { id: snap.id, yes: true, noSafetyBackup: true });
    await core2.closeAsync(); // CLI withCore also closes its resource in finally.
    const verify = createEngramCore({ dataDir: tmpDir, namespace: 'proj:reset' }, { disableAutoEmbed: true });
    try {
      expect(verify.stateTree.getNode(nodeId)?.name).toBe('Temp Fact');
    } finally {
      await verify.closeAsync();
    }
  });

  it('P1-6 (periphery-06): autosave hook blocks recursive ENGRAM_AUTOSAVE_RUNNING re-entry and deduplicates unchanged transcripts', async () => {
    const stubLog = path.join(tmpDir, 'stub.log');
    const stubBin = path.join(tmpDir, 'engram-stub.mjs');
    fs.writeFileSync(
      stubBin,
      `#!/usr/bin/env node\nimport fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(stubLog)}, 'CALLED\\n');\n`,
      { mode: 0o755 },
    );

    const tpl = getHookTemplates({ engramBin: stubBin, hostAi: 'claude' });
    const hookScript = path.join(tmpDir, 'session-end-autosave.mjs');
    fs.writeFileSync(hookScript, tpl.sessionEndAutosave, { mode: 0o755 });

    const transcript = path.join(tmpDir, 'session-1.jsonl');
    fs.writeFileSync(transcript, 'x'.repeat(1000));

    // 1. Re-entrancy guard: ENGRAM_AUTOSAVE_RUNNING=1 must skip completely
    const r1 = spawnSync('node', [hookScript], {
      input: JSON.stringify({ transcript_path: transcript }),
      env: { ...process.env, ENGRAM_AUTOSAVE_RUNNING: '1' },
    });
    expect(r1.status).toBe(0);
    await new Promise(r => setTimeout(r, 100));
    expect(fs.existsSync(stubLog)).toBe(false);

    // 2. First real trigger runs once; immediate second trigger on UNCHANGED file is deduplicated!
    const r2 = spawnSync('node', [hookScript], {
      input: JSON.stringify({ transcript_path: transcript }),
      env: { ...process.env, ENGRAM_AUTOSAVE_RUNNING: '' },
    });
    expect(r2.status).toBe(0);
    const r3 = spawnSync('node', [hookScript], {
      input: JSON.stringify({ transcript_path: transcript }),
      env: { ...process.env, ENGRAM_AUTOSAVE_RUNNING: '' },
    });
    expect(r3.status).toBe(0);
    await new Promise(r => setTimeout(r, 250));

    const lines = fs.readFileSync(stubLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
  });

  it('P1-7 (authz-06/07/08): persists DCR clients across restart, re-derives live client scopes, supports /revoke, and blocks rate-limit Bearer bypass', async () => {
    const REDIRECT = 'https://connector.example/cb';
    const APPROVAL_SECRET = 'test-operator-secret';
    const authorize = async (baseUrl: string, clientId: string, verifier: string): Promise<string> => {
      const consent = await fetch(
        `${baseUrl}/authorize?response_type=code&client_id=${clientId}`
        + `&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${pkceChallenge(verifier)}&code_challenge_method=S256`,
      );
      expect(consent.status).toBe(200);
      const html = await consent.text();
      const nonce = html.match(/name="nonce" value="([^"]+)"/)?.[1];
      expect(nonce).toBeTruthy();

      const approved = await fetch(`${baseUrl}/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          nonce: nonce!, decision: 'approve', approval_secret: APPROVAL_SECRET,
        }),
        redirect: 'manual',
      });
      expect(approved.status).toBe(302);
      return new URL(approved.headers.get('location')!).searchParams.get('code')!;
    };

    // --- Boot #1: register DCR client + issue static client token ---
    const core1 = createEngramCore({ dataDir: tmpDir, namespace: 'project:hub' }, { disableAutoEmbed: true });
    const staticTokens1: TokensFileConfig = {
      tokens: [],
      oauth_clients: [{
        client_id: 'static-live-scope',
        redirect_uris: [REDIRECT],
        agent_id: 'live-agent',
        default_namespace: 'project:hub',
        read_scopes: ['global', 'project:hub'],
        write_scopes: ['global', 'project:hub'],
      }],
    };
    const app1 = createApp(core1, {
      tokensConfig: staticTokens1,
      oauthDynamicRegistration: true,
      oauthApprovalSecret: APPROVAL_SECRET,
      rateLimit: false,
    });
    const srv1 = await startTestServer(app1);

    let dcrClientId: string;
    let dcrRefresh: string;
    let staticAccess: string;
    try {
      // Register DCR client
      const regRes = await fetch(`${srv1.baseUrl}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'dcr-persist', redirect_uris: [REDIRECT] }),
      });
      expect(regRes.status).toBe(201);
      dcrClientId = ((await regRes.json()) as { client_id: string }).client_id;

      // Exchange PKCE for DCR client
      const v1 = 'dcr-verifier-012345678901234567890123456789012345';
      const c1 = await authorize(srv1.baseUrl, dcrClientId, v1);
      const t1 = await (await fetch(`${srv1.baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', client_id: dcrClientId, redirect_uri: REDIRECT, code: c1, code_verifier: v1,
        }),
      })).json() as { access_token: string; refresh_token: string };
      dcrRefresh = t1.refresh_token;

      // Exchange PKCE for static client (initially has write_scopes: ['global', 'project:hub'])
      const v2 = 'static-verifier-0123456789012345678901234567890123';
      const c2 = await authorize(srv1.baseUrl, 'static-live-scope', v2);
      const t2 = await (await fetch(`${srv1.baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', client_id: 'static-live-scope', redirect_uri: REDIRECT, code: c2, code_verifier: v2,
        }),
      })).json() as { access_token: string };
      staticAccess = t2.access_token;
    } finally {
      await srv1.stop();
      await core1.closeAsync();
    }

    // --- Boot #2: narrow static client scopes to read-only, verify DCR survives restart & /revoke works ---
    const core2 = createEngramCore({ dataDir: tmpDir, namespace: 'project:hub' }, { disableAutoEmbed: true });
    const staticTokens2: TokensFileConfig = {
      tokens: [],
      oauth_clients: [{
        client_id: 'static-live-scope',
        redirect_uris: [REDIRECT],
        agent_id: 'live-agent',
        default_namespace: 'project:hub',
        read_scopes: ['project:hub'],
        write_scopes: [], // NARROWED to read-only!
      }],
    };
    const app2 = createApp(core2, {
      tokensConfig: staticTokens2,
      oauthDynamicRegistration: true,
      oauthApprovalSecret: APPROVAL_SECRET,
      rateLimit: { burst: 3, refillPerSecond: 0.01, idleTimeoutMs: 60_000 },
    });
    const srv2 = await startTestServer(app2);
    try {
      // 1. authz-07: DCR client survived restart and refreshes cleanly!
      const refRes = await fetch(`${srv2.baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: dcrClientId,
          refresh_token: dcrRefresh,
        }),
      });
      expect(refRes.status).toBe(200);
      const dcrRotated = await refRes.json() as { access_token: string; refresh_token: string };

      // 2. authz-06 (live scope re-derivation): Boot #1 static token can NO LONGER write to global!
      const writeBlocked = await fetch(`${srv2.baseUrl}/api/pin-rule`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${staticAccess}` },
        body: JSON.stringify({ name: 'Sneaky Rule', summary: 'Should be blocked', scope: 'global' }),
      });
      expect(writeBlocked.status).toBe(403);

      // 3. authz-06 (/revoke): revoking refresh token kills the entire DCR family immediately!
      const revRes = await fetch(`${srv2.baseUrl}/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: dcrRotated.refresh_token }),
      });
      expect(revRes.status).toBe(200);
      const afterRevoke = await fetch(`${srv2.baseUrl}/api/status`, {
        headers: { authorization: `Bearer ${dcrRotated.access_token}` },
      });
      expect(afterRevoke.status).toBe(403);

      // 4. authz-08: rotating junk Bearer headers on PUBLIC_PATHS (/token) CANNOT bypass rate limit!
      let hit429 = false;
      for (let i = 0; i < 6; i++) {
        const res = await fetch(`${srv2.baseUrl}/token`, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            authorization: `Bearer fake-rotating-junk-${i}`,
          },
          body: new URLSearchParams({ grant_type: 'refresh_token', client_id: 'nope', refresh_token: 'x' }),
        });
        if (res.status === 429) {
          hit429 = true;
          break;
        }
      }
      expect(hit429).toBe(true);
    } finally {
      await srv2.stop();
      await core2.closeAsync();
    }
  });
});
