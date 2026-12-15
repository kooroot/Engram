import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../src/db/driver.js';
import { MAIN_MIGRATIONS } from '../../src/db/index.js';
import { IdempotencyStore, IdempotencyConflictError } from '../../src/db/idempotency.js';
import { HandoffStore } from '../../src/db/handoffs.js';
import { createEngramCore, getContext, getContextBrief, pinRule, writeHandoff, type EngramCore } from '../../src/service.js';
import { runMaintenance } from '../../src/engine/maintenance.js';
import { buildContext } from '../../src/engine/context-builder.js';
import { resolveScopedNodes, scopeCacheKey } from '../../src/engine/scopes.js';

describe('Engram v2 — Zero-Downtime Migrations (013 & 014)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-v2-mig-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('upgrades an existing v0.5.4 DB (001..012) to v2 without losing any data', () => {
    const dbPath = path.join(tmpDir, 'engram.db');
    const db = openDatabase(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');

    // Simulate a legacy v0.5.4 database with migrations 001..012 already tracked
    db.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now'))
      )
    `);
    const migDir = path.join(import.meta.dirname, '..', '..', 'src', 'db', 'migrations');
    const v054Migrations = MAIN_MIGRATIONS.slice(0, 10);
    for (const file of v054Migrations) {
      db.exec(fs.readFileSync(path.join(migDir, file), 'utf-8'));
      db.prepare('INSERT INTO _migrations (name) VALUES (?)').run(file);
    }

    // Seed pre-v2 data
    db.prepare(`
      INSERT INTO nodes (id, type, name, properties, summary, confidence, namespace)
      VALUES ('legacy-node-1', 'project', 'LegacyProject', '{"v":1}', 'Pre-v2 project', 1.0, 'default')
    `).run();
    db.prepare(`
      INSERT INTO events (type, source, content, checksum, namespace)
      VALUES ('observation', 'user', '{"legacy":true}', ?, 'default')
    `).run(createHash('sha256').update('{"legacy":true}').digest('hex'));
    db.close();

    // Open through v2 createEngramCore — must auto-apply 013 & 014 cleanly
    const core = createEngramCore({ dataDir: tmpDir }, { disableAutoEmbed: true });
    try {
      const legacy = core.stateTree.getNode('legacy-node-1');
      expect(legacy).not.toBeNull();
      expect(legacy!.name).toBe('LegacyProject');
      expect(legacy!.source_agent).toBeNull();
      expect(legacy!.task_id).toBeNull();

      // New writes record attribution cleanly alongside legacy rows
      const res = core.stateTree.mutate(
        [{ op: 'create', type: 'decision', name: 'Adopt v2', summary: 'Use Remote MCP' }],
        { source_agent: 'claude-duet', role: 'lead', task_id: 'task-42' },
      );
      const created = core.stateTree.getNode(res.results[0]!.node_id)!;
      expect(created.source_agent).toBe('claude-duet');
      expect(created.task_id).toBe('task-42');

      const events = core.eventLog.queryByTask('task-42');
      expect(events).toHaveLength(1);
      expect(events[0]!.agent_id).toBe('claude-duet');
      expect(events[0]!.role).toBe('lead');
      expect(events[0]!.task_id).toBe('task-42');
    } finally {
      core.close();
    }
  });
});

describe('Engram v2 — Multi-Scope Reads, Priority, Cache Isolation & Decay Guard', () => {
  let tmpDir: string;
  let core: EngramCore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-v2-scopes-'));
    core = createEngramCore({ dataDir: tmpDir, namespace: 'project:hub' }, { disableAutoEmbed: true });
  });

  afterEach(async () => {
    await core.closeAsync();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resolves scope conflicts with team > project > global while keeping pinned global rules', () => {
    const globalCore = core.forNamespace('global');
    const projCore = core.forNamespace('project:hub');
    const teamCore = core.forNamespace('team:core');

    // Same decision name across 3 scopes
    globalCore.stateTree.mutate([{ op: 'create', type: 'decision', name: 'Runtime', summary: 'Global default: Node' }]);
    projCore.stateTree.mutate([{ op: 'create', type: 'decision', name: 'Runtime', summary: 'Project override: Bun' }]);
    teamCore.stateTree.mutate([{ op: 'create', type: 'decision', name: 'Runtime', summary: 'Team override: Bun + Effect' }]);

    // Pinned global rule
    pinRule(core, {
      name: 'No VACUUM',
      summary: 'Never auto-run VACUUM on FTS5 rowid-keyed tables',
      scope: 'global',
      attribution: { source_agent: 'claude-duet' },
    });

    // Global + Project read -> project wins over global
    const gpNode = core.stateTree.getNodeByNameInScopes('Runtime', ['global', 'project:hub']);
    expect(gpNode?.summary).toBe('Project override: Bun');

    // Global + Project + Team read -> team wins over project & global
    const gptNode = core.stateTree.getNodeByNameInScopes('Runtime', ['global', 'project:hub', 'team:core']);
    expect(gptNode?.summary).toBe('Team override: Bun + Effect');

    // resolveScopedNodes preserves pinned global rule even if another rule has same name
    projCore.stateTree.mutate([{ op: 'create', type: 'rule', name: 'No VACUUM', summary: 'Project copy' }]);
    const allRules = core.stateTree.getNodesByTypeInScopes('rule', ['global', 'project:hub'], 10);
    expect(allRules.some(r => r.namespace === 'global' && r.name === 'No VACUUM')).toBe(true);
    expect(allRules[0]!.namespace).toBe('global');

    // buildContext places pinned global rule first even with low-cap maxPerType
    const manyDecisions = Array.from({ length: 10 }, (_, i) => {
      const r = projCore.stateTree.mutate([{
        op: 'create', type: 'decision', name: `Decision ${i}`, summary: `Summary ${i}`, confidence: 1.0,
      }]);
      return projCore.stateTree.getNode(r.results[0]!.node_id)!;
    });
    const pinned = globalCore.stateTree.getNodeByName('No VACUUM')!;
    const rendered = buildContext([...manyDecisions, pinned], [], { maxTokens: 4000, maxPerType: 2 });
    const firstHeader = rendered.split('\n').find(l => l.startsWith('##'));
    expect(firstHeader).toContain('No VACUUM');
  });

  it('isolates context across scopes and produces deterministic scope cache keys', async () => {
    core.forNamespace('project:alpha').stateTree.mutate([
      { op: 'create', type: 'fact', name: 'AlphaSecret', summary: 'Alpha database uses Postgres' },
    ]);
    core.forNamespace('project:beta').stateTree.mutate([
      { op: 'create', type: 'fact', name: 'BetaSecret', summary: 'Beta database uses SQLite' },
    ]);
    pinRule(core, { name: 'Always Typecheck', summary: 'Run tsc --noEmit before merge', scope: 'global' });

    const alphaCtx = await getContext(core, {
      topic: 'database',
      strategy: 'graph',
      readScopes: ['global', 'project:alpha'],
    });
    expect(alphaCtx).toContain('AlphaSecret');
    expect(alphaCtx).toContain('Always Typecheck');
    expect(alphaCtx).not.toContain('BetaSecret');

    expect(scopeCacheKey(['project:a', 'global'])).toBe(scopeCacheKey(['global', 'project:a']));
    expect(scopeCacheKey(['global', 'project:a'])).not.toBe(scopeCacheKey(['global', 'project:b']));
  });

  it('exempts rule and preference nodes from confidence decay and archival (Section 6 guard)', () => {
    const { results } = core.stateTree.mutate([
      { op: 'create', type: 'rule', name: 'Invariant Rule', summary: 'Must never decay', confidence: 1.0 },
      { op: 'create', type: 'preference', name: 'Korean UI', summary: 'Prefer Korean docs', confidence: 0.9 },
      { op: 'create', type: 'fact', name: 'Stale Fact', summary: 'Old temporary observation', confidence: 0.8 },
    ]);

    const [ruleRes, prefRes, factRes] = results;
    // Backdate all three nodes by 200 days
    for (const r of results) {
      core.db.prepare(
        "UPDATE nodes SET updated_at = strftime('%Y-%m-%dT%H:%M:%f','now','-200 days') WHERE id = ?"
      ).run(r.node_id);
    }

    const report = runMaintenance(core.db, 'project:hub', {
      confidenceDecayFactor: 0.9,
      archiveConfidenceThreshold: 0.3,
      archiveInactiveDays: 30,
      archiveGraceDays: 7,
      orphanGraceDays: 30,
    });

    // Only the fact should decay/archive; rule and preference must remain untouched
    const rule = core.stateTree.getNode(ruleRes!.node_id)!;
    const pref = core.stateTree.getNode(prefRes!.node_id)!;
    const fact = core.stateTree.getNode(factRes!.node_id)!;

    expect(rule.confidence).toBe(1.0);
    expect(rule.archived).toBe(false);
    expect(pref.confidence).toBe(0.9);
    expect(pref.archived).toBe(false);
    expect(fact.confidence).toBeLessThan(0.8);
    expect(fact.archived).toBe(true);
    expect(report.decayed).toBe(1);
  });

  it('assembles a compact one-shot context brief with rules, project decisions, and latest handoff', () => {
    pinRule(core, { name: 'Strict Types', summary: 'Zero any in public API', scope: 'global' });
    core.forNamespace('global').stateTree.mutate([
      { op: 'create', type: 'preference', name: 'Package Manager', summary: 'Use bun over npm' },
    ]);
    core.forNamespace('project:hub').stateTree.mutate(
      [{ op: 'create', type: 'decision', name: 'Streamable HTTP', summary: 'Mount /mcp on Hono' }],
      { source_agent: 'claude-duet', task_id: 'task-99' },
    );
    writeHandoff(core, {
      task_id: 'task-99',
      namespace: 'project:hub',
      from_agent: 'manus-v2',
      from_role: 'coder',
      to_role: 'reviewer',
      status: 'review',
      summary: 'Implemented /mcp transport and OAuth 2.1 endpoints',
      artifacts: ['src/api/mcp-transport.ts', 'src/auth/oauth.ts'],
      open_issues: ['Verify Tailscale Funnel header forwarding'],
    });

    const brief = getContextBrief(core, { project: 'hub', taskId: 'task-99', maxTokens: 1200 });
    expect(brief).toContain('Global Rules & Preferences');
    expect(brief).toContain('Strict Types');
    expect(brief).toContain('Package Manager');
    expect(brief).toContain('Latest Handoff (task: task-99)');
    expect(brief).toContain('manus-v2 (coder) -> reviewer');
    expect(brief).toContain('src/api/mcp-transport.ts');
    expect(brief).toContain('Streamable HTTP');
  });

  it('tracks attribution in usage_log byAgent()', () => {
    const now = Date.now();
    core.usageLog.record({
      ts: now, namespace: 'project:hub', tool: 'mutate_state',
      inputChars: 100, outputChars: 200, estTokens: 91, durationMs: 5, ok: true, agentId: 'claude-duet',
    });
    core.usageLog.record({
      ts: now, namespace: 'project:hub', tool: 'get_context',
      inputChars: 50, outputChars: 300, estTokens: 107, durationMs: 3, ok: true, agentId: 'openai-dot',
    });

    const byAgent = core.usageLog.byAgent(now - 10_000, 'project:hub');
    expect(byAgent.map(a => a.agent_id).sort()).toEqual(['claude-duet', 'openai-dot']);
  });
});

describe('Engram v2 — IdempotencyStore & HandoffStore', () => {
  let tmpDir: string;
  let core: EngramCore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-v2-idem-'));
    core = createEngramCore({ dataDir: tmpDir }, { disableAutoEmbed: true });
  });

  afterEach(async () => {
    await core.closeAsync();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('deduplicates repeated calls and rejects cross-tool key reuse', async () => {
    const store = new IdempotencyStore(core.db);
    let execCount = 0;

    const first = await store.run('idem-1', 'project:a', 'mutate_state', () => {
      execCount++;
      return { node_id: 'n1', version: 1 };
    });
    expect(first.replayed).toBe(false);
    expect(execCount).toBe(1);

    const second = await store.run('idem-1', 'project:a', 'mutate_state', () => {
      execCount++;
      return { node_id: 'n2', version: 1 };
    });
    expect(second.replayed).toBe(true);
    expect(second.value).toEqual({ node_id: 'n1', version: 1 });
    expect(execCount).toBe(1);

    // Same namespace, different tool -> conflict
    await expect(
      store.run('idem-1', 'project:a', 'link_entities', () => ({})),
    ).rejects.toThrow(IdempotencyConflictError);

    // Same namespace, same tool, DIFFERENT payload -> conflict
    await store.run('idem-2', 'project:a', 'mutate_state', () => ({ ok: 1 }), { op: 'create', name: 'A' });
    await expect(
      store.run('idem-2', 'project:a', 'mutate_state', () => ({ ok: 2 }), { op: 'create', name: 'B' }),
    ).rejects.toThrow(IdempotencyConflictError);

    // Different namespace -> isolated (no cross-namespace oracle leak!)
    const otherNs = await store.run('idem-1', 'project:b', 'mutate_state', () => ({ node_id: 'nb1' }));
    expect(otherNs.replayed).toBe(false);
    expect(otherNs.value).toEqual({ node_id: 'nb1' });
  });

  it('writes and queries ordered task handoffs scoped by namespace', () => {
    const hs = new HandoffStore(core.db);
    const h1 = hs.write({
      task_id: 'T-1', namespace: 'project:a', from_agent: 'agent-1',
      status: 'in_progress', summary: 'Step 1 done', artifacts: ['a.ts'],
    });
    const h2 = hs.write({
      task_id: 'T-1', namespace: 'project:a', from_agent: 'agent-2',
      from_role: 'coder', to_role: 'reviewer', status: 'review',
      summary: 'Step 2 ready for review', open_issues: ['Check edge case'],
    });
    hs.write({
      task_id: 'T-1', namespace: 'project:other', from_agent: 'agent-3',
      status: 'handoff', summary: 'Other namespace handoff',
    });

    const scoped = hs.listByTask('T-1', ['project:a'], 10);
    expect(scoped).toHaveLength(2);
    expect(scoped[0]!.id).toBe(h2.id);
    expect(scoped[1]!.id).toBe(h1.id);
    expect(hs.getLatest('T-1', ['project:a'])?.summary).toBe('Step 2 ready for review');
  });
});
