import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { TaskScheduler } from '../../dispatcher/core/scheduler.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type {
  InferenceBackend,
  RoleDefinition,
  WorkerAdapter,
  WorkerAdapterName,
} from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function mockNormalPlatform() {
  return {
    ...createGenericPlatformProvider(),
    resources: {
      name: 'mock_normal',
      sample: async () => ({
        pressureLevel: 'normal' as const,
        timestamp: new Date().toISOString(),
      }),
    },
  };
}

function mockBackend(): InferenceBackend {
  return {
    name: 'local_primary',
    driver: 'omlx_openai',
    baseUrl: 'http://127.0.0.1:8800/v1',
    apiKey: 'mock',
    isLocal: true,
    capabilities: {
      continuous_batching: true,
      prefix_cache: 'paged_ssd',
      dynamic_lora: false,
      native_grammar: false,
    },
    healthCheck: async () => ({
      ok: true,
      backend: 'local_primary',
      driver: 'omlx_openai',
      baseUrl: 'http://127.0.0.1:8800/v1',
      latencyMs: 2,
      models: ['mock'],
    }),
    chatCompletion: async () => ({
      content: JSON.stringify({
        summary: 'Recovered on retry',
        findings: [],
        open_questions: [],
      }),
      finishReason: 'stop',
      model: 'mock',
      usage: {
        promptTokens: 50,
        completionTokens: 20,
        cachedTokens: 0,
        reasoningTokens: 0,
        totalTokens: 70,
      },
    }),
  };
}

describe('Phase 2: Idempotent retry (retry_wait) & affinity scheduling', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-retry-'));
  });

  afterEach(async () => {
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('automatically retries idempotent role via retry_wait and succeeds on attempt 2', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));

    let calls = 0;
    const flakyAdapter: WorkerAdapter = {
      name: 'pi_worker',
      kind: 'model',
      execute: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error('Transient inference connection reset');
        }
        return {
          rawText: JSON.stringify({
            summary: 'Succeeded after transient retry',
            findings: [],
            open_questions: [],
          }),
          artifacts: [],
          metrics: { runtimeMs: 10, turns: 1, toolCalls: 0, modelCalls: 1 },
          sandboxed: true,
          sandboxType: 'mock',
        };
      },
    };

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          dispatcher: {
            ...baseCfg.dispatcher,
            retryBaseDelayMs: 30,
          },
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockBackend()]]),
        adapters: new Map<WorkerAdapterName, WorkerAdapter>([['pi_worker', flakyAdapter]]),
      },
    );
    await dispatcher.init();

    const view = await dispatcher.dispatchTask({
      role: 'scout',
      task: 'Transient flaky task',
      inputs: { workspace: PROJECT_ROOT },
      wait_seconds: 5,
    });

    assert.equal(view.status, 'succeeded');
    assert.equal(calls, 2);
    const events = store.getEvents(view.run_id);
    const retryScheduled = events.find((e) => e.eventType === 'retry_scheduled');
    assert.ok(retryScheduled);
    assert.equal(retryScheduled.payload['idempotent'], true);
    assert.ok(Number.isFinite(Date.parse(String(retryScheduled.payload['retryAt']))));
    assert.ok(events.some((e) => e.eventType === 'failure_classified'
      && e.payload['decision'] === 'retry'));
    assert.ok(events.some((e) => e.eventType === 'retry_attempt_started'
      && e.payload['attempt'] === 2));
  });

  it('records retry exhaustion and stops after the declared retry budget', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    let calls = 0;
    const alwaysFail: WorkerAdapter = {
      name: 'pi_worker',
      kind: 'model',
      execute: async () => {
        calls += 1;
        throw new Error('Transient inference connection reset');
      },
    };
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          dispatcher: { ...baseCfg.dispatcher, retryBaseDelayMs: 10 },
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockBackend()]]),
        adapters: new Map<WorkerAdapterName, WorkerAdapter>([['pi_worker', alwaysFail]]),
      },
    );
    await dispatcher.init();
    const view = await dispatcher.dispatchTask({
      role: 'scout',
      task: 'Fail after retry budget is exhausted',
      inputs: { workspace: PROJECT_ROOT },
      wait_seconds: 5,
    });
    assert.equal(view.status, 'failed');
    assert.equal(calls, 2);
    const task = store.getTask(view.run_id);
    assert.equal(task?.attempts, 2);
    const events = store.getEvents(view.run_id);
    assert.ok(events.some((event) => event.eventType === 'retry_exhausted'
      && event.payload['attempt'] === 2));
    assert.ok(events.some((event) => event.eventType === 'failure_classified'
      && event.payload['reasonCode'] === 'retry_budget_exhausted'));
  });

  it('never retries non-idempotent roles (e.g. writer)', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const realRegistry = RoleRegistry.load(PROJECT_ROOT, baseCfg.paths.rolesRegistry);
    const scoutBase = realRegistry.requireEnabled('scout');
    const nonIdempotentRole: RoleDefinition = {
      ...scoutBase,
      name: 'non_idempotent_writer',
      idempotent: false,
      max_retries: 3, // even if someone misconfigured max_retries > 0, idempotent=false MUST forbid retry
    };
    const customRegistry = new RoleRegistry(
      new Map([[nonIdempotentRole.name, nonIdempotentRole]]),
      new Map([[nonIdempotentRole.name, realRegistry.getSchema('scout')]]),
      'custom-hash',
    );

    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    let calls = 0;
    const alwaysFail: WorkerAdapter = {
      name: 'pi_worker',
      kind: 'model',
      execute: async () => {
        calls += 1;
        throw new Error('Write step failed midway');
      },
    };

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          dispatcher: { ...baseCfg.dispatcher, retryBaseDelayMs: 20 },
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        registry: customRegistry,
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockBackend()]]),
        adapters: new Map<WorkerAdapterName, WorkerAdapter>([['pi_worker', alwaysFail]]),
      },
    );
    await dispatcher.init();

    const view = await dispatcher.dispatchTask({
      role: 'non_idempotent_writer',
      task: 'Should fail once without retrying',
      inputs: { workspace: PROJECT_ROOT },
      wait_seconds: 5,
    });

    assert.equal(view.status, 'failed');
    assert.equal(calls, 1);
  });

  it('cancels cleanly while a task is waiting in retry_wait', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));

    let calls = 0;
    const failFirst: WorkerAdapter = {
      name: 'pi_worker',
      kind: 'model',
      execute: async () => {
        calls += 1;
        throw new Error('Fail to enter retry_wait');
      },
    };

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          dispatcher: { ...baseCfg.dispatcher, retryBaseDelayMs: 5000 },
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockBackend()]]),
        adapters: new Map<WorkerAdapterName, WorkerAdapter>([['pi_worker', failFirst]]),
      },
    );
    await dispatcher.init();

    const submitted = await dispatcher.dispatchTask({
      role: 'scout',
      task: 'Cancel during retry_wait',
      inputs: { workspace: PROJECT_ROOT },
      wait_seconds: 0,
    });

    // Wait briefly until attempt 1 fails and enters retry_wait
    for (let i = 0; i < 40; i++) {
      if (dispatcher.getTask(submitted.run_id)?.status === 'retry_wait') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(dispatcher.getTask(submitted.run_id)?.status, 'retry_wait');

    const cancelled = await dispatcher.cancelTask(submitted.run_id);
    assert.equal(cancelled?.status, 'cancelled');
    assert.equal(calls, 1);
  });

  it('batches jobs by (adapter, role, revision) affinity before switching groups', async () => {
    const scheduler = new TaskScheduler(
      {
        maxQueueSize: 16,
        activeModelWorkers: 1,
        activeToolWorkers: 1,
        degradeOnWarnTo: 1,
        degradeOnCriticalTo: 1,
        maxStarvationMs: 60000,
      },
      mockNormalPlatform().resources,
    );

    const runOrder: string[] = [];
    const mkJob = (id: string, affinityKey: string) => ({
      runId: id,
      kind: 'model' as const,
      affinityKey,
      priority: 0,
      enqueuedAt: Date.now(),
      timeoutMs: 5000,
      execute: async () => {
        runOrder.push(id);
        await new Promise((r) => setTimeout(r, 25));
      },
    });

    // Job 1 starts immediately with affinity A; while it runs, enqueue B then A2.
    // Affinity batching must run A2 BEFORE B!
    await scheduler.enqueue(mkJob('A1', 'lora:scout:rev1'));
    await scheduler.enqueue(mkJob('B1', 'base:reviewer:rev1'));
    await scheduler.enqueue(mkJob('A2', 'lora:scout:rev1'));

    for (let i = 0; i < 40 && runOrder.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.deepEqual(runOrder, ['A1', 'A2', 'B1']);
  });
});
