import { Effect } from 'effect';
import { createApp } from '../../src/api/index.js';
import { buildEngramService } from '../../src/effect/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createEngramCore, type EngramCore } from '../../src/service.js';
import { createMcpServerForCaller } from '../../src/server.js';
import { createLocalCallerContext, ScopeOnlyPolicyService } from '../../src/policy/index.js';
import { estimateTokens } from '../../src/engine/context-builder.js';

describe('Shared writer and MCP query consistency', () => {
  let dir: string;
  let core: EngramCore;
  let client: Client;
  const caller = { ...createLocalCallerContext('default'), agentId: 'tester', readScopes: ['*'] };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'engram-consistency-'));
    core = createEngramCore({ dataDir: dir, namespace: 'default' }, { disableAutoEmbed: true });
    const server = createMcpServerForCaller(core, caller);
    client = new Client({ name: 'test', version: '1' });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
  });

  afterEach(async () => {
    await client.close();
    await core.closeAsync();
    rmSync(dir, { recursive: true, force: true });
  });

  async function query(args: Record<string, unknown>) {
    const response = await client.callTool({ name: 'query_engram', arguments: args });
    expect(response.isError).toBeFalsy();
    return (response.content as { text: string }[])[0]!.text;
  }

  function rest() {
    const app = createApp(core, { rateLimit: false });
    return (path: string, body: unknown) => app.request('http://127.0.0.1/api/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-engram-agent-id': caller.agentId },
      body: JSON.stringify(body),
    });
  }

  it('replays across MCP, REST and Effect, and rejects different payloads or attribution', async () => {
    const post = rest();
    const svc = buildEngramService(core, ScopeOnlyPolicyService);
    const operation = { op: 'create' as const, type: 'fact', name: 'One write' };
    const key = { idempotency_key: 'shared', task_id: 'task-one' };
    const reply = await client.callTool({ name: 'mutate_state', arguments: { ...operation, ...key } });
    expect(reply.isError).toBeFalsy();
    const body = { operations: [operation], ...key };
    const second = await post('mutate', body);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ idempotent_replay: true });
    const third = await Effect.runPromise(svc.mutateState(caller, body));
    expect(third.idempotent_replay).toBe(true);
    expect((await post('mutate', { ...body, task_id: 'task-two' })).status).toBe(409);
    await expect(Effect.runPromise(svc.mutateState(caller, {
      ...body, operations: [{ ...operation, name: 'Different' }],
    }))).rejects.toThrow(/different request payload/);
    expect(core.stateTree.getNodeByName(operation.name)?.version).toBe(1);
  });

  it('rejects malformed batches without applying a valid prefix or truncating the key', async () => {
    const post = rest();
    const op = { op: 'create', name: 'Invalid batch', type: 'fact' };
    expect((await post('mutate', { operations: [op, { op: 'invalid' }] })).status).toBe(400);
    expect((await post('mutate', { ...op, idempotency_key: 'x'.repeat(129) })).status).toBe(400);
    expect(core.stateTree.getNodeByName(op.name)).toBeNull();
  });

  it('replays REST merges after the source has been archived', async () => {
    const post = rest();
    core.stateTree.mutate([
      { op: 'create', type: 'fact', name: 'First' },
      { op: 'create', type: 'fact', name: 'Second' },
    ]);
    const input = { source: 'First', target: 'Second', idempotency_key: 'merge' };
    expect((await post('merge', input)).status).toBe(200);
    expect(await (await post('merge', input)).json()).toMatchObject({ idempotent_replay: true });
    expect((await post('merge', { ...input, target: 'Third' })).status).toBe(409);
    expect((await post('merge', { source: 'Missing', target: 'Second' })).status).toBe(400);
  });

  it('discards callbacks from a failed savepoint and retains callbacks from the outer transaction', () => {
    const notifications: string[] = [];
    const nested = core.db.transaction(() => {
      core.db.afterCommit(() => notifications.push('nested'));
      throw new Error('cancel nested');
    });
    core.db.transaction(() => {
      core.db.afterCommit(() => notifications.push('outer'));
      expect(() => nested()).toThrow('cancel nested');
      expect(notifications).toEqual([]);
    }).immediate();
    expect(notifications).toEqual(['outer']);
  });

  it('rejects asynchronous callbacks before they can escape the transaction', async () => {
    let called = false;
    const invalid = async () => { called = true; return 1; };
    // @ts-expect-error Simulate an untyped JavaScript consumer.
    await expect(core.idempotencyStore.run('bad', 'default', 'test', invalid)).rejects.toThrow(/synchronous/);
    expect(called).toBe(false);
  });

  it('invalidates cached task context after a committed write', async () => {
    const post = rest();
    const task_id = 'cache-test';
    const create = await post('mutate', { op: 'create', name: 'Memory', type: 'fact', task_id, summary: 'initial' });
    const { results } = await create.json() as { results: { node_id: string }[] };
    async function recall() {
      const response = await client.callTool({ name: 'get_context', arguments: { task_id, strategy: 'graph' } });
      return (response.content as { text: string }[])[0].text;
    }
    expect(await recall()).toContain('initial');
    expect(core.cache.stats.contextCount).toBe(1);
    await post('mutate', { op: 'update', node_id: results[0].node_id, summary: 'changed', task_id });
    expect(await recall()).toContain('changed');
  });

  it('counts separators and truncated headers in text budgets', async () => {
    core.stateTree.mutate(Array.from({ length: 20 }, (_, i) => ({
      op: 'create' as const, name: 'Record ' + i, type: 'rule', summary: '한글'.repeat(i + 4),
    })));
    for (let budget = 100; budget <= 250; budget++) {
      const result = await query({ node_type: 'rule', format: 'text', max_tokens: budget });
      expect(estimateTokens(result)).toBeLessThanOrEqual(budget);
    }
  });

  it('commits one event for concurrent retries across two connections', async () => {
    const second = createEngramCore({ dataDir: dir, namespace: 'default' }, { disableAutoEmbed: true });
    try {
      const write = (c: EngramCore) => c.idempotencyStore.run('key', c.config.namespace, 'log_event',
        () => c.eventLog.append({ type: 'observation', source: 'user', content: { note: 'one' } }));
      const results = await Promise.all([write(core), write(second), write(core)]);
      expect(results.map(r => r.replayed)).toEqual([false, true, true]);
      expect(core.db.prepare('SELECT count(*) AS n FROM events').get()).toMatchObject({ n: 1 });
    } finally {
      await second.closeAsync();
    }
  });

  it('rolls the event back if the replay record cannot be persisted', async () => {
    core.db.exec("CREATE TRIGGER reject_key BEFORE INSERT ON idempotency_keys BEGIN SELECT RAISE(ABORT, 'write failed'); END");
    await expect(core.idempotencyStore.run('key', core.config.namespace, 'log_event',
      () => core.eventLog.append({ type: 'action', source: 'user', content: {} }))).rejects.toThrow(/write failed/);
    expect(core.db.prepare('SELECT count(*) AS n FROM events').get()).toMatchObject({ n: 0 });
  });

  it('defers mutation hooks until the replay record commits', async () => {
    const notified: string[] = [];
    core.stateTree.onMutate(ids => { notified.push(...ids); });
    const write = () => core.idempotencyStore.run('mutation', core.config.namespace, 'mutate_state',
      () => core.stateTree.mutate([{ op: 'create', type: 'project', name: 'Commit' }]));
    core.db.exec("CREATE TRIGGER reject_key BEFORE INSERT ON idempotency_keys BEGIN SELECT RAISE(ABORT, 'write failed'); END");
    await expect(write()).rejects.toThrow(/write failed/);
    expect(notified).toEqual([]);
    expect(core.stateTree.getNodeByName('Commit')).toBeNull();
    core.db.exec('DROP TRIGGER reject_key');
    const result = await write();
    await write();
    expect(notified).toEqual([result.value.results[0].node_id]);
  });

  it('normalizes names exactly like create and filters direct lookups by type across scopes', async () => {
    const { results } = core.stateTree.mutate([
      { op: 'create', type: 'fact', name: 'Engram' },
      { op: 'create', type: 'project', name: 'ＥＮＧＲＡＭ' },
    ]);
    const args = { node_name: ' engram ', node_type: 'project' };
    expect(JSON.parse(await query(args)).nodes[0]?.id).toBe(results[1].node_id);
    expect(JSON.parse(await query({ node_name: 'Engram', node_type: 'person' })).nodes).toEqual([]);
    expect(JSON.parse(await query({ node_id: results[0].node_id, node_type: 'project' })).nodes).toEqual([]);
    const team = core.forNamespace('team:work').stateTree;
    const teamNode = team.mutate([{ op: 'create', type: 'project', name: 'Engram' }]).results[0];
    expect(JSON.parse(await query({ ...args, read_scopes: [core.config.namespace, team.ns] })).nodes[0].id)
      .toBe(teamNode.node_id);
  });

  it('bounds large direct results and prioritizes the requested node over its edges', async () => {
    const { results: [hub, other] } = core.stateTree.mutate([
      { op: 'create', type: 'project', name: 'Hub', properties: { data: 'a'.repeat(4000) } },
      { op: 'create', type: 'fact', name: 'Target' },
    ]);
    core.stateTree.link(Array.from({ length: 24 }, (_, i) => ({
      op: 'create' as const, source_id: hub.node_id, target_id: other.node_id, predicate: 'related_' + i,
    })));
    const small = await query({ node_id: hub.node_id, max_tokens: 100 });
    expect(estimateTokens(small)).toBeLessThanOrEqual(100);
    expect(JSON.parse(small).meta.truncated).toBe(true);
    const normal = await query({ node_id: hub.node_id, max_tokens: 500, include_properties: false });
    expect(estimateTokens(normal)).toBeLessThanOrEqual(500);
    const { nodes, edges, meta } = JSON.parse(normal);
    expect(nodes[0].id).toBe(hub.node_id);
    expect(edges.length).toBeGreaterThan(0);
    expect(edges.length).toBeLessThan(24);
    expect(meta.truncated).toBe(true);
    expect(JSON.parse(await query({ node_id: hub.node_id })).edges).toHaveLength(24);
  });
});
