import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { InferenceBackend, RunAuditRecord } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('Explicit model requirements and deterministic degradation', () => {
  let tmpDir = '';
  let dispatcher: KestrelDockDispatcher | null = null;
  let store: StateStore;
  let requiredBackend = '';
  let requiredModelId = '';

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-worker-model-requirement-'));
    const baseConfig = loadConfig({ projectRoot: PROJECT_ROOT });
    const binding = baseConfig.capabilityBindings['coding_fast'];
    assert.ok(binding?.backend && binding.model_id);
    requiredBackend = binding.backend;
    requiredModelId = binding.model_id;

    let healthCalls = 0;
    const backend: InferenceBackend = {
      name: requiredBackend,
      driver: 'omlx_openai',
      baseUrl: 'http://127.0.0.1:19999/v1',
      apiKey: 'none',
      isLocal: true,
      capabilities: {
        continuous_batching: true,
        prefix_cache: 'none',
        dynamic_lora: false,
        native_grammar: false,
      },
      healthCheck: async () => {
        healthCalls += 1;
        const ok = healthCalls === 1;
        return {
          ok,
          backend: requiredBackend,
          driver: 'omlx_openai',
          baseUrl: 'http://127.0.0.1:19999/v1',
          latencyMs: 1,
          models: ok ? [requiredModelId] : [],
          ...(ok ? {} : { error: 'backend became unavailable after Agent selection' }),
        };
      },
      chatCompletion: async () => {
        throw new Error('fetch failed: backend unavailable after Agent selection');
      },
    };

    const paths = {
      ...baseConfig.paths,
      userDataDir: tmpDir,
      runsDir: path.join(tmpDir, 'runs'),
      workspacesDir: path.join(tmpDir, 'workspaces'),
      outputsDir: path.join(tmpDir, 'outputs'),
      conversationsDir: path.join(tmpDir, 'conversations'),
      projectsDir: path.join(tmpDir, 'projects'),
      projectsFile: path.join(tmpDir, 'projects.yaml'),
      nodesFile: path.join(tmpDir, 'nodes.yaml'),
      gatewayFile: path.join(tmpDir, 'gateway.yaml'),
      backendsFile: path.join(tmpDir, 'backends.yaml'),
      workersFile: path.join(tmpDir, 'workers.yaml'),
      customToolsDir: path.join(tmpDir, 'tools'),
      sqliteDb: path.join(tmpDir, 'state.sqlite'),
    };
    store = new StateStore(paths.sqliteDb, paths.runsDir, {
      outputsDir: paths.outputsDir,
      conversationsDir: paths.conversationsDir,
    });
    dispatcher = new KestrelDockDispatcher({ projectRoot: PROJECT_ROOT }, {
      config: {
        ...baseConfig,
        paths,
        security: { ...baseConfig.security, allowedWorkspaces: [PROJECT_ROOT, tmpDir] },
      },
      stateStore: store,
      platform: {
        ...createGenericPlatformProvider(),
        resources: {
          name: 'normal',
          sample: async () => ({ pressureLevel: 'normal' as const, timestamp: new Date().toISOString() }),
        },
      },
      backends: new Map([[requiredBackend, backend]]),
    });
    await dispatcher.init();
  });

  afterEach(async () => {
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  function request(allowPartial: boolean) {
    return {
      role: 'coding/scout',
      task: 'Inspect local context for the explicitly selected model',
      agent_requirements: {
        task_class: 'coding/scout',
        backend: requiredBackend,
        model_id: requiredModelId,
        allow_partial: allowPartial,
      },
      inputs: { workspace: tmpDir },
      wait_seconds: 10,
    };
  }

  it('allows only non-complete tool_runner fulfillment when the selected model is unavailable and partial results are accepted', async () => {
    const result = await dispatcher!.dispatchTask(request(true));
    assert.equal(result.status, 'succeeded');
    assert.equal(result.execution_mode, 'degraded');
    assert.equal(result.fulfillment, 'context_only');
    assert.equal(result.fallback_plan_id, 'analysis.local_context@1.0.0');
    assert.ok(result.degradation_reason);
  });

  it('performs no tool_runner fallback when the explicit model requirement disallows partial results', async () => {
    await assert.rejects(() => dispatcher!.dispatchTask(request(false)));
    const degraded = store.listTasks().filter((task) => {
      if (!task.auditJson) return false;
      const audit = JSON.parse(task.auditJson) as RunAuditRecord;
      return audit.executionMode === 'degraded' || Boolean(audit.fallbackPlanId);
    });
    assert.equal(degraded.length, 0);
  });
});
