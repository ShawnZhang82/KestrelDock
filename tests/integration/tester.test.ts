import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { HybridTwoStageAdapter } from '../../dispatcher/adapters/hybrid-two-stage.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type {
  InferenceBackend,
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

describe('Phase 2: Two-Stage Tester role (HybridTwoStageAdapter)', () => {
  let tmpDir: string;
  let fixtureRepo: string;
  let dispatcher: KestrelDockDispatcher | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-tester-'));
    fixtureRepo = path.join(tmpDir, 'fixture-project');
    await fsp.mkdir(fixtureRepo, { recursive: true });
    await fsp.writeFile(
      path.join(fixtureRepo, 'pass.test.mjs'),
      `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('adds cleanly', () => { assert.equal(1 + 1, 2); });\n`,
      'utf8',
    );
    await fsp.writeFile(
      path.join(fixtureRepo, 'fail.test.mjs'),
      `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('broken math', () => { assert.equal(2 + 2, 5); });\n`,
      'utf8',
    );
  });

  afterEach(async () => {
    dispatcher?.shutdown();
    dispatcher = null;
    // Retry transient ENOTEMPTY races when background writers (e.g. run
    // artifact flushes) land files while the tree is being removed.
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('completes green test suite with ZERO model calls (Stage 2 never invoked)', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));

    let stage2Called = false;
    const mockFailureAdapter: WorkerAdapter = {
      name: 'pi_worker',
      kind: 'model',
      execute: async () => {
        stage2Called = true;
        throw new Error('Stage 2 MUST NOT run on passing tests');
      },
    };

    const mockBackend: InferenceBackend = {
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
        latencyMs: 1,
        models: ['mock'],
      }),
      chatCompletion: async () => {
        throw new Error('Extractor MUST NOT be called for passing Stage 1');
      },
    };

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockBackend]]),
        adapters: new Map<WorkerAdapterName, WorkerAdapter>([
          ['hybrid_two_stage', new HybridTwoStageAdapter(store, mockFailureAdapter)],
        ]),
      },
    );
    await dispatcher.init();

    const view = await dispatcher.dispatchTask({
      role: 'tester',
      task: 'Run passing node unit test',
      inputs: {
        workspace: fixtureRepo,
        paths: ['pass.test.mjs'],
        tool_args: { command_profile: 'node_test_runner' },
      },
      wait_seconds: 15,
    });

    assert.equal(view.status, 'succeeded');
    assert.equal(stage2Called, false);
    assert.equal(view.metrics?.modelCalls, 0);
    assert.equal(view.result?.['passed'], true);
    assert.equal(view.result?.['exit_code'], 0);
    assert.ok(view.artifacts.some((a) => a.name === 'test-output.log'));
  });

  it('wakes Stage 2 read-only failure analyst when Stage 1 tests fail', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));

    let stage2SandboxProfile = '';
    const mockFailureAdapter: WorkerAdapter = {
      name: 'pi_worker',
      kind: 'model',
      execute: async (ctx) => {
        stage2SandboxProfile = ctx.role.sandbox_profile;
        assert.ok(ctx.prePipelineSummaryText.includes('broken math'));
        const md = '# Failure Analysis\nTest `broken math` in `fail.test.mjs` expects 5 instead of 4.';
        const art = await store.writeArtifact(ctx.runId, 'report.md', md);
        return {
          rawText: md,
          artifacts: [art],
          metrics: { runtimeMs: 50, turns: 2, toolCalls: 1, modelCalls: 2 },
          sandboxed: true,
          sandboxType: 'mock_ro',
        };
      },
    };

    const mockBackend: InferenceBackend = {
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
        latencyMs: 1,
        models: ['mock'],
      }),
      chatCompletion: async () => ({
        content: JSON.stringify({
          passed: false,
          command: 'node --test fail.test.mjs',
          exit_code: 1,
          summary: '1 test failed: broken math in fail.test.mjs',
          failed_tests: [
            {
              name: 'broken math',
              file: 'fail.test.mjs',
              error: 'Expected values to be strictly equal: 4 !== 5',
            },
          ],
          root_causes: [
            {
              path: 'fail.test.mjs',
              line_start: 3,
              line_end: 3,
              explanation: 'Assertion asserts 2 + 2 === 5 instead of 4.',
            },
          ],
          suggested_fixes: ['Update expected value in fail.test.mjs line 3 from 5 to 4.'],
        }),
        finishReason: 'stop',
        model: 'mock',
        usage: {
          promptTokens: 200,
          completionTokens: 90,
          cachedTokens: 0,
          reasoningTokens: 0,
          totalTokens: 290,
        },
      }),
    };

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockBackend]]),
        adapters: new Map<WorkerAdapterName, WorkerAdapter>([
          ['hybrid_two_stage', new HybridTwoStageAdapter(store, mockFailureAdapter)],
        ]),
      },
    );
    await dispatcher.init();

    const view = await dispatcher.dispatchTask({
      role: 'tester',
      task: 'Run failing test and diagnose root cause',
      inputs: {
        workspace: fixtureRepo,
        paths: ['fail.test.mjs'],
        tool_args: { command_profile: 'node_test_runner' },
      },
      wait_seconds: 15,
    });

    assert.equal(view.status, 'succeeded');
    assert.equal(stage2SandboxProfile, 'readonly_local_only');
    assert.equal(view.result?.['passed'], false);
    assert.equal(view.result?.['exit_code'], 1);
    assert.ok((view.metrics?.modelCalls ?? 0) >= 2);
    assert.ok(view.artifacts.some((a) => a.name === 'test-output.log'));
    assert.ok(view.artifacts.some((a) => a.name === 'report.md'));
  });

  it('rejects unallowlisted command_profile with command_not_allowed', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const noopAdapter: WorkerAdapter = {
      name: 'pi_worker',
      kind: 'model',
      execute: async () => {
        throw new Error('unused');
      },
    };
    const mockBackend: InferenceBackend = {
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
        latencyMs: 1,
        models: ['mock'],
      }),
      chatCompletion: async () => {
        throw new Error('unused');
      },
    };

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: mockNormalPlatform(),
        backends: new Map([['local_primary', mockBackend]]),
        adapters: new Map<WorkerAdapterName, WorkerAdapter>([
          ['hybrid_two_stage', new HybridTwoStageAdapter(store, noopAdapter)],
        ]),
      },
    );
    await dispatcher.init();

    const view = await dispatcher.dispatchTask({
      role: 'tester',
      task: 'Attempt shell injection profile',
      inputs: {
        workspace: fixtureRepo,
        tool_args: { command_profile: 'evil_shell' },
      },
      wait_seconds: 10,
    });

    assert.equal(view.status, 'failed');
    assert.equal(view.error?.code, 'command_not_allowed');
  });
});
