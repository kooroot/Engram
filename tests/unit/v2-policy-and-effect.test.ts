import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Exit, Layer } from 'effect';
import { createEngramCore, type EngramCore } from '../../src/service.js';
import {
  EngramPolicyError,
  PolicyHook,
  ScopeOnlyPolicyLive,
  scopeAllowed,
  type CallerContext,
} from '../../src/policy/index.js';
import {
  EngramService,
  ToolRegistry,
  makeDefaultEngramLayer,
  makeEngramServiceLayer,
  makeManagedEngramLayer,
  makeToolRegistryLayer,
} from '../../src/effect/index.js';

describe('Engram v2 — PolicyHook & Effect v4 EngramService', () => {
  let tmpDir: string;
  let core: EngramCore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-v2-effect-'));
    core = createEngramCore({ dataDir: tmpDir, namespace: 'project:hub' }, { disableAutoEmbed: true });
  });

  afterEach(async () => {
    await core.closeAsync();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('matches exact scopes, wildcard "*", and prefix wildcards "project:*"', () => {
    expect(scopeAllowed(['*'], 'global')).toBe(true);
    expect(scopeAllowed(['project:*'], 'project:hub')).toBe(true);
    expect(scopeAllowed(['project:*'], 'global')).toBe(false);
    expect(scopeAllowed(['global', 'project:hub'], 'project:hub')).toBe(true);
    expect(scopeAllowed(['global', 'project:hub'], 'project:other')).toBe(false);
  });

  it('enforces read/write scope whitelists via ScopeOnlyPolicyLive', async () => {
    const restrictedCaller: CallerContext = {
      agentId: 'worker-coder',
      role: 'coder',
      taskId: 'T-100',
      defaultNamespace: 'project:hub',
      readScopes: ['global', 'project:hub'],
      writeScopes: ['project:hub'],
    };

    const layer = makeDefaultEngramLayer(core);

    // Allowed write to project:hub
    const okWrite = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const svc = yield* EngramService;
          return yield* svc.mutateState(restrictedCaller, {
            operations: [{ op: 'create', type: 'decision', name: 'Use Effect v4', summary: 'Service tags' }],
            idempotency_key: 'eff-1',
          });
        }),
        layer,
      ),
    );
    expect(okWrite.results).toHaveLength(1);

    // Denied write to global via engram_pin_rule
    const deniedWrite = await Effect.runPromise(
      Effect.exit(
        Effect.provide(
          Effect.gen(function* () {
            const svc = yield* EngramService;
            return yield* svc.pinRule(restrictedCaller, {
              name: 'Unauthorized Global Rule',
              summary: 'Should fail',
              scope: 'global',
            });
          }),
          layer,
        ),
      ),
    );
    expect(Exit.isFailure(deniedWrite)).toBe(true);
    if (Exit.isFailure(deniedWrite)) {
      const failReason = deniedWrite.cause.reasons.find(r => r._tag === 'Fail');
      expect(failReason && failReason._tag === 'Fail' ? (failReason.error as EngramPolicyError).code : '').toBe('SCOPE_DENIED');
    }

    // Denied read from unauthorized scope
    const deniedRead = await Effect.runPromise(
      Effect.exit(
        Effect.provide(
          Effect.gen(function* () {
            const svc = yield* EngramService;
            return yield* svc.getContext(restrictedCaller, {
              topic: 'secret',
              read_scopes: ['project:secret'],
            });
          }),
          layer,
        ),
      ),
    );
    expect(Exit.isFailure(deniedRead)).toBe(true);
  });

  it('supports swapping PolicyHook with a custom APPROVAL_REQUIRED PolicyGateLive in 1 line', async () => {
    const ApprovalGateLive = Layer.succeed(PolicyHook, {
      authorize: (caller, tool) => {
        if (tool === 'engram_pin_rule' && caller.role !== 'lead') {
          return Effect.fail(new EngramPolicyError({
            code: 'APPROVAL_REQUIRED',
            message: `Human approval required for ${caller.agentId} to pin rules`,
          }));
        }
        return Effect.void;
      },
    });

    const customLayer = Layer.provide(makeEngramServiceLayer(core), ApprovalGateLive);
    const worker: CallerContext = {
      agentId: 'grok-bot',
      role: 'researcher',
      readScopes: ['*'],
      writeScopes: ['*'],
    };

    const exit = await Effect.runPromise(
      Effect.exit(
        Effect.provide(
          Effect.gen(function* () {
            const svc = yield* EngramService;
            return yield* svc.pinRule(worker, { name: 'Rule X', summary: 'Needs approval' });
          }),
          customLayer,
        ),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const fail = exit.cause.reasons.find(r => r._tag === 'Fail');
      expect(fail && fail._tag === 'Fail' ? (fail.error as EngramPolicyError).code : '').toBe('APPROVAL_REQUIRED');
    }
  });

  it('composes EngramService + external ToolRegistry via Layer.merge and closes cleanly when managed', async () => {
    const managedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-v2-managed-'));
    try {
      const hubToolLayer = makeToolRegistryLayer([
        { name: 'hub-orchestrator', register: () => {} },
      ]);
      const engramLayer = Layer.provide(
        makeManagedEngramLayer({ dataDir: managedDir, namespace: 'project:demo' }, { disableAutoEmbed: true }),
        ScopeOnlyPolicyLive,
      );
      const combined = Layer.merge(engramLayer, hubToolLayer);

      const lead: CallerContext = {
        agentId: 'claude-duet',
        role: 'lead',
        readScopes: ['global', 'project:demo'],
        writeScopes: ['global', 'project:demo'],
      };

      const output = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const svc = yield* EngramService;
            const registry = yield* ToolRegistry;
            yield* svc.pinRule(lead, { name: 'Rule 1', summary: 'Stay concise', scope: 'global' });
            yield* svc.handoffWrite(lead, { task_id: 'T-7', summary: 'Ready for coder', to_role: 'coder' });
            const brief = yield* svc.contextBrief(lead, { project: 'demo', task_id: 'T-7' });
            const handoffs = yield* svc.handoffRead(lead, { task_id: 'T-7' });
            return { brief, handoffCount: handoffs.handoffs.length, modules: registry.modules.map(m => m.name) };
          }),
          combined,
        ),
      );

      expect(output.brief).toContain('Rule 1');
      expect(output.brief).toContain('Ready for coder');
      expect(output.handoffCount).toBe(1);
      expect(output.modules).toEqual(['hub-orchestrator']);
    } finally {
      fs.rmSync(managedDir, { recursive: true, force: true });
    }
  });
});
