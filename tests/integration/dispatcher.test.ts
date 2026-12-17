import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { ToolWorkerAdapter } from '../../dispatcher/adapters/tool-worker.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { QueueBackpressureError } from '../../dispatcher/core/scheduler.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type {
  InferenceBackend,
  WorkerAdapter,
  WorkerAdapterName,
} from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { MacOSSandboxProvider } from '../../dispatcher/platforms/macos.js';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(process.cwd());

function createMockBackend(extractedJson: Record<string, unknown>): InferenceBackend {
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
      latencyMs: 5,
      models: ['mock-qwen4'],
    }),
    chatCompletion: async () => ({
      content: JSON.stringify(extractedJson),
      finishReason: 'stop',
      model: 'mock-qwen4',
      usage: {
        promptTokens: 120,
        completionTokens: 40,
        cachedTokens: 80,
        reasoningTokens: 0,
        totalTokens: 160,
      },
    }),
  };
}

describe('KestrelDockDispatcher integration', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-int-'));
  });

  afterEach(async () => {
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('executes deterministic tool_runner with zero model calls', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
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
        platform: createGenericPlatformProvider(),
      },
    );
    await dispatcher.init();

    const expectedAuditContext = {
      correlationId: 'local-dispatch-trace-12345678',
      initiator: 'web_api' as const,
      initiatorId: 'dashboard-test',
      originNodeId: 'kdk-hub',
      parentRunId: null,
    };
    const view = await dispatcher.dispatchTask({
      role: 'tool_runner',
      task: 'Snapshot repository files',
      inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
      wait_seconds: 10,
    }, { auditContext: expectedAuditContext });

    assert.equal(view.status, 'succeeded');
    assert.deepEqual(view.audit_context, expectedAuditContext);
    const auditPage = await dispatcher.getTaskEvents(view.run_id, 2, 0);
    assert.ok(auditPage);
    assert.equal(auditPage.has_more, true);
    const auditPage2 = await dispatcher.getTaskEvents(view.run_id, 100, auditPage.next_after_id);
    assert.ok(auditPage2);
    assert.equal(auditPage2.has_more, false);
    const auditEvents = [...auditPage.events, ...auditPage2.events];
    assert.ok(auditEvents.some((event) => event.eventType === 'dispatch_admitted'));
    assert.ok(auditEvents.some((event) => event.eventType === 'task_outcome'));
    const toolActionStarted = auditEvents.find((event) => event.eventType === 'tool_action_started');
    const toolActionCompleted = auditEvents.find((event) => event.eventType === 'tool_action_completed');
    assert.equal(toolActionStarted?.payload['tool'], 'repo_snapshot');
    assert.equal(toolActionCompleted?.payload['tool'], 'repo_snapshot');
    assert.equal(toolActionCompleted?.payload['ok'], true);
    assert.equal(toolActionCompleted?.payload['permissionTier'], 'admin');
    assert.ok(!JSON.stringify(toolActionStarted?.payload).includes('tool_args'));
    assert.equal(new Set(auditEvents.map((event) => event.id)).size, auditEvents.length);
    assert.ok(auditEvents.every((event, index) => index === 0 || event.id > auditEvents[index - 1]!.id));
    assert.ok(auditEvents.every((event) =>
      (event.payload['audit_context'] as Record<string, unknown> | undefined)?.['correlationId'] === expectedAuditContext.correlationId,
    ));
    assert.equal(view.metrics?.modelCalls, 0);
    assert.equal(view.result?.['tool'], 'repo_snapshot');
    assert.equal(view.result?.['ok'], true);
    assert.ok(view.artifacts.some((a) => a.name === 'repo-snapshot.md'));

    const chunk = await dispatcher.getArtifact(view.run_id, 'repo-snapshot.md', 0, 4096);
    assert.ok(chunk.content.includes('README.md'));
  });

  it('runs Mode B markdown-to-JSON extraction and enforces bounded concurrency + backpressure', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));

    let inFlight = 0;
    let peakInFlight = 0;
    const mockPiAdapter: WorkerAdapter = {
      name: 'pi_worker',
      kind: 'model',
      execute: async (ctx) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 120);
            ctx.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                reject(new Error('aborted'));
              },
              { once: true },
            );
          });
          const md = `# Scout Report\nFound dispatcher entry at dispatcher/core/dispatcher.ts.`;
          const art = await store.writeArtifact(ctx.runId, 'report.md', md);
          return {
            rawText: md,
            artifacts: [art],
            metrics: {
              runtimeMs: 120,
              turns: 2,
              toolCalls: 2,
              modelCalls: 2,
              promptTokens: 500,
              completionTokens: 80,
              cachedTokens: 400,
              cacheHitRatio: 0.8,
            },
            sandboxed: true,
            sandboxType: 'mock_sandbox',
          };
        } finally {
          inFlight -= 1;
        }
      },
    };

    const adapters = new Map<WorkerAdapterName, WorkerAdapter>([
      ['tool_worker', new ToolWorkerAdapter(store)],
      ['pi_worker', mockPiAdapter],
    ]);

    const mockBackend = createMockBackend({
      summary: 'Located KestrelDockDispatcher in dispatcher/core/dispatcher.ts',
      findings: [
        {
          path: 'dispatcher/core/dispatcher.ts',
          line_start: 1,
          line_end: 50,
          symbol: 'KestrelDockDispatcher',
          reason: 'Core control-plane orchestrator',
        },
      ],
      dependencies: ['dispatcher/core/scheduler.ts'],
      open_questions: [],
    });

    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          concurrency: {
            max_queue_size: 3,
            active_model_workers: 2,
            active_tool_workers: 4,
            degrade_on_warn_to: 1,
            degrade_on_critical_to: 1,
          },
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
    await dispatcher.init();

    // Launch 5 concurrent tasks: 2 active + 3 queued = 5 accepted, 6th should trigger queue_full!
    const batch = await dispatcher.dispatchBatch([
      { role: 'scout', task: 'Task 1', inputs: { workspace: PROJECT_ROOT } },
      { role: 'scout', task: 'Task 2', inputs: { workspace: PROJECT_ROOT } },
      { role: 'scout', task: 'Task 3', inputs: { workspace: PROJECT_ROOT } },
      { role: 'scout', task: 'Task 4', inputs: { workspace: PROJECT_ROOT } },
      { role: 'scout', task: 'Task 5', inputs: { workspace: PROJECT_ROOT } },
    ]);
    assert.equal(batch.tasks.length, 5);

    await assert.rejects(
      () =>
        dispatcher!.dispatchTask({
          role: 'scout',
          task: 'Task 6 should backpressure',
          inputs: { workspace: PROJECT_ROOT },
        }),
      (err: unknown) => err instanceof QueueBackpressureError && err.code === 'queue_full',
    );

    const runIds = batch.tasks.map((t) => t.run_id);
    const waited = await dispatcher.waitForTasks(runIds, 'all', 10);
    assert.equal(waited.completed, true);
    assert.ok(peakInFlight <= 2, `Expected peakInFlight <= 2, got ${peakInFlight}`);
    for (const t of waited.tasks) {
      assert.equal(t.status, 'succeeded');
      assert.equal(t.audit?.role, 'scout');
      assert.ok(t.audit?.roleConfigHash);
      assert.ok(t.audit?.l1PrefixHash);
      assert.equal(t.result?.['summary'], 'Located KestrelDockDispatcher in dispatcher/core/dispatcher.ts');
    }
  });

  it('loads alternative hardware profiles without changing roles/registry.yaml', () => {
    const macCfg = loadConfig({ projectRoot: PROJECT_ROOT, profileName: 'mac-m5max-128g-omlx' });
    const vllmCfg = loadConfig({ projectRoot: PROJECT_ROOT, profileName: 'linux-nvidia-vllm' });
    const llamaCfg = loadConfig({
      projectRoot: PROJECT_ROOT,
      profileName: 'cross-platform-llamacpp',
    });

    assert.equal(macCfg.backends['local_primary']?.driver, 'omlx_openai');
    assert.equal(vllmCfg.backends['local_primary']?.driver, 'vllm_openai');
    assert.equal(llamaCfg.backends['local_primary']?.driver, 'llamacpp_openai');
  });

  it('enforces OS-kernel read-only isolation under macOS Seatbelt', async (t) => {
    if (process.platform !== 'darwin') {
      t.skip('macOS Seatbelt test only runs on darwin');
      return;
    }
    const sandbox = new MacOSSandboxProvider();
    if (!(await sandbox.isAvailable())) {
      t.skip('sandbox-exec not available');
      return;
    }

    const workDir = path.join(tmpDir, 'readonly-repo');
    const runDir = path.join(tmpDir, 'run-dir');
    await fsp.mkdir(workDir, { recursive: true });
    await fsp.mkdir(runDir, { recursive: true });
    const targetFile = path.join(workDir, 'should-not-exist.txt');

    const wrapped = await sandbox.wrapCommand('/bin/sh', ['-c', `echo hacked > "${targetFile}"`], {
      profile: 'readonly_local_only',
      workdir: workDir,
      runDir,
    });

    await assert.rejects(() => execFileAsync(wrapped.command, wrapped.args, { env: wrapped.env }));
    await assert.rejects(() => fsp.access(targetFile));
  });
});
