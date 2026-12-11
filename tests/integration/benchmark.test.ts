import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ToolWorkerAdapter } from '../../dispatcher/adapters/tool-worker.js';
import {
  percentile,
  renderBenchmarkMarkdown,
  runPhase0Benchmark,
} from '../../dispatcher/core/benchmark.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { InferenceBackend, WorkerAdapter, WorkerAdapterName } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('Phase 0 Benchmark & Calibration engine', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-bench-'));
  });

  afterEach(async () => {
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('computes percentiles accurately', () => {
    assert.equal(percentile([10, 20, 30, 40, 50], 50), 30);
    assert.equal(percentile([10, 20, 30, 40, 50], 95), 50);
    assert.equal(percentile([], 95), 0);
  });

  it('runs smoke, concurrency, thinking, and e2e suites against mock backend and writes reports', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));

    let callIdx = 0;
    const mockBackend: InferenceBackend = {
      name: 'local_primary',
      driver: 'omlx_openai',
      baseUrl: 'http://127.0.0.1:59999/v1', // unreachable port tests graceful /v1/messages failure handling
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
        baseUrl: 'http://127.0.0.1:59999/v1',
        latencyMs: 3,
        models: ['mock-qwen4'],
      }),
      chatCompletion: async (req) => {
        callIdx += 1;
        const isWarm = callIdx > 1;
        const isThinking = req.reasoningMode && req.reasoningMode !== 'off';
        return {
          content: 'Concise mock engineering response.',
          finishReason: 'stop',
          model: req.model,
          usage: {
            promptTokens: 300,
            completionTokens: isThinking ? 320 : 60,
            cachedTokens: isWarm ? 240 : 0,
            reasoningTokens: isThinking ? 200 + (callIdx % 3) * 50 : 0,
            totalTokens: 360,
            ttftMs: isWarm ? 40 : 160,
            tokPerSec: 95,
          },
        };
      },
    };

    const adapters = new Map<WorkerAdapterName, WorkerAdapter>([
      ['tool_worker', new ToolWorkerAdapter(store)],
    ]);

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
        platform: {
          ...createGenericPlatformProvider(),
          resources: {
            name: 'mock_normal',
            sample: async () => ({
              pressureLevel: 'normal',
              timestamp: new Date().toISOString(),
            }),
          },
        },
        backends: new Map([['local_primary', mockBackend]]),
        adapters,
      },
    );

    const outDir = path.join(tmpDir, 'bench-out');
    const report = await runPhase0Benchmark(dispatcher, {
      suites: ['smoke', 'concurrency', 'thinking', 'e2e'],
      concurrencyLevels: [1, 2],
      e2eLimit: 2, // first 2 samples are baseline_b_tool (zero-model)
      outDir,
    });

    assert.equal(report.smoke?.warm.cacheHitRatio, 0.8);
    assert.equal(report.smoke?.ttftSpeedupRatio, 4);
    assert.equal(report.concurrency?.levels.length, 2);
    assert.ok((report.concurrency?.recommendedActiveModelWorkers ?? 0) >= 1);
    assert.ok((report.thinking?.recommendedThinkingBudget ?? 0) >= 512);
    assert.equal(report.e2e?.samples.length, 2);
    assert.equal(report.e2e?.summaryByGroup['baseline_b_tool']?.schemaPassRate, 1);
    assert.equal(report.e2e?.summaryByGroup['baseline_b_tool']?.totalModelCalls, 0);

    assert.ok(fs.existsSync(path.join(outDir, 'report.json')));
    assert.ok(fs.existsSync(path.join(outDir, 'report.md')));
    const md = renderBenchmarkMarkdown(report);
    assert.ok(md.includes('Prefix Cache & API Dialect Smoke'));
    assert.ok(md.includes('Continuous Batching Concurrency Curve'));
    assert.ok(md.includes('Thinking Token Distribution'));
    assert.ok(md.includes('End-to-End Baseline Comparison'));
  });
});
