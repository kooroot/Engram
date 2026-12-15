import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { buildMcpAddArgs } from '../../src/cli/onboard.js';
import { checkMemoryHealth } from '../../src/cli/doctor.js';
import { LocalEmbeddingProvider } from '../../src/embeddings/local.js';
import { createEngramCore, getContext, reembedNamespace, semanticSearch, type EngramCore } from '../../src/service.js';
import { createApp } from '../../src/api/index.js';

describe('packaged offline embeddings', () => {
  // Reference: upstream tokenizer.json with @huggingface/tokenizers 0.2.0,
  // int8 tensor rows summed, normalized and rounded to 5 decimals.
  const cases = [
    ["Hello World", '54445142951a2a51f9e7e4896b9c56466376de8536486a41d627283d03e692ca'],
    ["회원가입 시 이메일 인증 필수", '002d36a250440b04f3a24f20a87dfd14d5fd4d21b63be6addea0a18f56adea43'],
    ["ENGRAM은 한국어 및 English, 3.3.0", '5a6af92d67634c41cc76a4c3ab15ef13c8238938a09b7d5418aabf9b54fe9b86'],
    ["新登録したパスワードを変更する", '67546b053ff147bf0532ca5d14a3ddf2c987c122ab0f448eaa96ed0adde33e3c'],
    ["다국어 검색을 지원합니까?", 'cf762e75f0833d0bf45e7d7ce1c83287616b58e37d4bf9026c4c1e675480ae5a'],
    ["服务器运行崩溃！当您忘记密码时该怎么办？", '065cf26c6c7ff58c39c0c88a9944eed536dd883c453b1889acc6a328bf36c7b4'],
    ["Меня зовут Боб! Где встреча?", '8c511fc12254325c1b060dda5bbc4a51a038128e087ebb053f4a728f2ff8be04'],
  ];
  it('matches the upstream tokenizer and weights without a network or separate runtime', async () => {
    const provider = new LocalEmbeddingProvider();
    const vectors = await provider.embedBatch(cases.map(([text]) => text));
    expect(vectors).toHaveLength(cases.length);
    for (const [i, vector] of vectors.entries()) {
      expect(vector).toHaveLength(256);
      const fingerprint = vector.map(x => Math.round(x * 1e5)).join(',');
      expect(createHash('sha256').update(fingerprint).digest('hex')).toBe(cases[i][1]);
    }
    expect(await provider.embedBatch([])).toEqual([]);
    expect(await provider.embed('   ')).toEqual(Array(256).fill(0));
    expect(await provider.embed('x '.repeat(120000))).toEqual(await provider.embed('x '.repeat(8192)));
  });

  it('matches related meanings across languages without a shared keyword', async () => {
    const [query, relevant, other] = await new LocalEmbeddingProvider().embedBatch([
      'Verify your email address during account registration',
      '회원가입 시 이메일 인증 필수',
      '항공권 예약과 수하물 규정',
    ]);
    const cosine = (v: number[]) => v.reduce((sum, x, i) => sum + x * query[i], 0);
    expect(cosine(relevant)).toBeGreaterThan(0.3);
    expect(cosine(relevant)).toBeGreaterThan(cosine(other) + 0.15);
  });

  it('keeps the embedding provider and command in the shared data directory only', () => {
    for (const id of ['claude', 'codex', 'gemini'] as const) {
      const args = buildMcpAddArgs({ id, binary: id, label: id }, '/engram.js', {
        dataDir: '/custom path', namespace: 'project:hub', provider: 'shell',
        shellCmd: 'sensitive-command', embeddingDimension: 768, installClients: [id],
      });
      expect(args).toContain('ENGRAM_DATA_DIR=/custom path');
      expect(args).toContain('ENGRAM_NAMESPACE=project:hub');
      expect(args).toContain('ENGRAM_AGENT_ID=' + id);
      expect(args.join(' ')).not.toMatch(/sensitive-command|ENGRAM_EMBEDDING_/);
    }
  });
});

describe('local setup, recall and model isolation', () => {
  const entry = path.resolve(import.meta.dirname, '../../dist/index.js');
  let dir: string;
  let core: EngramCore;
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [entry, ...args], {
      encoding: 'utf8', timeout: 12000, cwd: dir,
      env: { HOME: dir, ENGRAM_DATA_DIR: dir, PATH: '/usr/bin:/bin' },
    });
    if (result.error) throw result.error;
    return result;
  };
  const add = (c: EngramCore, name: string, summary: string, type = 'fact', properties = {}) =>
    c.stateTree.mutate([{ op: 'create', type, name, summary, properties }]).results[0].node_id;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-local-'));
    core = createEngramCore({ dataDir: dir, embedding: { provider: 'none' } });
    expect(core.vectorStore.isVecEnabled).toBe(true);
  });
  afterEach(async () => {
    await core.closeAsync();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('upgrades an empty graph-only index, backfills each namespace, and resumes after restart', async () => {
    const file = path.join(dir, 'engram.env');
    fs.writeFileSync(file, 'ENGRAM_EMBEDDING_PROVIDER=none\nENGRAM_API_TOKEN=preserved\n', {mode: 0o600});
    const id = add(core, 'accounts', '회원가입 시 이메일 인증 필수');
    const peer = add(core.forNamespace('team:b'), 'other', '회원가입 시 이메일 인증 필수');
    const archived = add(core, 'archived', 'old memory');
    core.db.prepare('UPDATE nodes SET archived = 1 WHERE id = ?').run(archived);
    expect(core.vectorStore.tableDimension()).toBe(1536);
    await core.closeAsync();
    const setup = cli('onboard', '--local');
    expect(setup.status, setup.stderr).toBe(0);
    expect(setup.stdout).toContain('Indexed 2 memories');
    expect(fs.readFileSync(file, 'utf8')).toContain('ENGRAM_API_TOKEN=preserved');
    expect(cli('onboard', '--local').stdout).toContain('Indexed 0 memories');
    expect(cli('status').stdout).toMatch(/Semantic search\s+enabled/);
    expect(cli('doctor', '--quiet').status).toBe(0);
    core = createEngramCore({ dataDir: dir, embedding: { provider: 'local' } });
    expect(core.vectorStore.tableDimension()).toBe(256);
    expect([...core.vectorStore.liveSourceIds('node')]).toEqual([id]);
    expect([...core.forNamespace('team:b').vectorStore.liveSourceIds('node')]).toEqual([peer]);
    expect((await semanticSearch(core, 'Verify your email address during account registration')).map(n => n.id)).toEqual([id]);
    expect(await semanticSearch(core, '   ')).toEqual([]);
  }, 30000);

  it('rejects a populated same-width foreign index and never replaces its contents or config', async () => {
    await core.closeAsync();
    core = createEngramCore({ dataDir: dir, embedding: { provider: 'local' } });
    const id = add(core, 'arch', 'Data recovery and backups');
    await core.closeAsync();
    core = createEngramCore({ dataDir: dir, embedding: { provider: 'ollama', dimension: 256 } });
    expect(core.vectorStore.isVecEnabled).toBe(false);
    expect(core.vectorStore.modelConflict).toMatch(/model mismatch/i);
    expect(checkMemoryHealth(core.config).status).toBe('fail');
    await expect(reembedNamespace(core)).rejects.toThrow(/model mismatch/i);
    expect(core.vecDb.db.prepare('SELECT source_id FROM embeddings').get()).toMatchObject({source_id: id});
  });

  it('rejects a stale writer after another client claims an empty index at the same width', async () => {
    await core.closeAsync();
    core = createEngramCore({ dataDir: dir, embedding: { provider: 'local' } });
    const external = createEngramCore({ dataDir: dir, embedding: { provider: 'ollama', dimension: 256 } });
    try {
      expect(external.vectorStore.isVecEnabled).toBe(true);
      expect(() => core.vectorStore.replaceBySource({
        source_id: 'late', source_type: 'node', text: 'stale', embedding: Array(256).fill(0.1),
      })).toThrow(/model changed/);
      expect(external.vectorStore.liveSourceIds('node').size).toBe(0);
    } finally {
      await external.closeAsync();
    }
  });

  it('does not replace an existing external setup during local activation', async () => {
    const original = 'ENGRAM_EMBEDDING_PROVIDER=ollama\n';
    const file = path.join(dir, 'engram.env');
    fs.writeFileSync(file, original, {mode: 0o600});
    core.vectorStore.store({source_id: 'existing', source_type: 'node', text:'keep', embedding: Array(1536).fill(0.2)});
    await core.closeAsync();
    const setup = cli('onboard', '--local');
    expect(setup.status).not.toBe(0);
    expect(setup.stderr).toMatch(/model mismatch/i);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    core = createEngramCore({ dataDir: dir, embedding: { provider: 'none', dimension: 1536 } });
    expect(core.vectorStore.getStoredEmbedText('node', 'existing')).toBe('keep');
  });

  it('recognizes the nearest saved parent directory but never a sibling prefix', () => {
    const sub = path.join(dir, 'app');
    const nested = path.join(sub, 'web');
    const parentId = add(core, 'parent', 'outer', 'project', { cwd: sub });
    const childId = add(core, 'child', 'inner', 'project', { cwd: nested });
    expect(core.stateTree.getProjectByCwd(path.join(nested, 'src'))?.id).toBe(childId);
    expect(core.stateTree.getProjectByCwd(path.join(sub, 'web-other'))?.id).toBe(parentId);
    expect(core.stateTree.getProjectByCwd(path.join(dir, 'app2'))).toBeNull();
  });

  it('limits automatic recall to the active project before ranking, including Korean particles', async () => {
    await core.closeAsync();
    core = createEngramCore({ dataDir: dir, embedding: { provider: 'local' } });
    const project = add(core, 'engram', 'active project details', 'project', {cwd: dir});
    const other = add(core, 'foreign', 'unrelated project details', 'project');
    const memory = add(core, 'verification', '회원가입 시 이메일 인증 필수', 'decision');
    core.stateTree.link([
      { op: 'create', source_id: memory, target_id: project, predicate:'decided_in' },
      { op: 'create', source_id: memory, target_id: other, predicate:'references' },
    ]);
    const query = 'Verify your email address during account registration';
    for (let i=0; i<24; i++) add(core, 'wrong ' + i, query + ' unrelated ' + i);
    await core.stateTree.drainCallbacks();
    const text = await getContext(core, {promptCwd: dir, topic: query, strategy: 'semantic'});
    expect(text).toContain('이메일 인증');
    expect(text).toContain('active project details');
    expect(text).not.toMatch(/unrelated|wrong|foreign/);
    expect(await getContext(core, {promptCwd: dir, topic: 'engram은', strategy: 'graph'})).toContain('active project details');
    expect(await getContext(core, {topic: query})).toContain('wrong');
    expect(await getContext(core, {topic:'   ',promptCwd:dir})).toBe('No relevant context found.');
  });

  it('retrieves a cross-language result with default MCP thresholds without crossing namespaces', async () => {
    await core.closeAsync();
    core = createEngramCore({ dataDir: dir, embedding: { provider: 'local' } });
    const id = add(core, 'relevant', '회원가입 시 이메일 인증 필수');
    const q = 'Verify your email address during account registration';
    add(core.forNamespace('team:other'), 'other', q);
    await core.stateTree.drainCallbacks();
    await core.forNamespace('team:other').stateTree.drainCallbacks();
    const api = createApp(core, {tokensFile:false,rateLimit:false});
    const res = await api.request('http://127.0.0.1/mcp', {
      method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'search_memory',arguments:{query:q}}}),
    });
    expect(res.status).toBe(200);
    const payload = await res.json() as {result:{content:{text:string}[]}};
    const results = JSON.parse(payload.result.content[0].text).results;
    expect(results.map((r:{source_id:string})=>r.source_id)).toEqual([id]);
  });
});
