import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { saveUserBackendsFile } from '../../dispatcher/core/backend-store.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { InferenceBackend, RunAuditRecord } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('Explicit model requirements and deterministic degradation', () => {
  let tmpDir = '';
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;
  let baseUrl = '';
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
    const localBackendConfig = baseConfig.backends[requiredBackend];
    assert.ok(localBackendConfig);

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
        backends: {
          ...baseConfig.backends,
          [requiredBackend]: {
            ...localBackendConfig,
            models: [{ id: requiredModelId, enabled: true, priority: 1 }],
          },
          cloud_api: {
            ...localBackendConfig,
            driver: 'openai_compat',
            base_url: 'https://cloud.invalid/v1',
            is_local: false,
          },
        },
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
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote: false });
    baseUrl = (await web.start()).url;
  });

  afterEach(async () => {
    await web?.close();
    web = null;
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

  it('round-trips inference modes through REST and CLI with Backend validation and cache invalidation', async () => {
    const put = async (id: string, body: Record<string, unknown>) => fetch(`${baseUrl}/api/workers/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: id,
        command: process.execPath,
        args: ['-e', 'console.log("OK")', '{prompt}'],
        ...body,
      }),
    });

    const localRes = await put('direct_local', {
      inference_mode: 'local_backend',
      backend: requiredBackend,
      model_id: requiredModelId,
      network_policy: 'local_only',
    });
    assert.equal(localRes.status, 200, await localRes.clone().text());
    const cloudRes = await put('cloud_cli', {
      inference_mode: 'self_managed_cloud',
      network_policy: 'allow_egress',
    });
    assert.equal(cloudRes.status, 200);
    const kdkRes = await put('kdk_cli', {
      inference_mode: 'kdk_backend',
      use_node_backend_proxy: true,
      network_policy: 'allow_egress',
    });
    assert.equal(kdkRes.status, 200);
    const legacyRes = await put('legacy_local', { network_policy: 'local_only' });
    assert.equal(legacyRes.status, 200);

    const unknownBackend = await put('unknown_backend', {
      inference_mode: 'local_backend',
      backend: 'missing_backend',
      model_id: requiredModelId,
      network_policy: 'local_only',
    });
    assert.equal(unknownBackend.status, 400);
    const nonLocal = await put('non_local', {
      inference_mode: 'local_backend',
      backend: 'cloud_api',
      model_id: requiredModelId,
      network_policy: 'local_only',
    });
    assert.equal(nonLocal.status, 400);

    dispatcher!.workerRegistry.recordExecutionVerification('direct_local', 'active_probe');
    const invalidated = await put('direct_local', {
      inference_mode: 'local_backend',
      backend: requiredBackend,
      model_id: requiredModelId,
      network_policy: 'local_only',
    });
    assert.equal(invalidated.status, 200);
    assert.equal(dispatcher!.workerRegistry.getExecutionVerification('direct_local'), null);

    const cliBackendsFile = path.join(tmpDir, 'cli-backends.yaml');
    saveUserBackendsFile(cliBackendsFile, {
      version: 1,
      allow_cloud_for_builtin_roles: false,
      role_policy_overrides: {},
      capability_bindings: {},
      backends: {
        [requiredBackend]: {
          driver: 'openai_compat',
          base_url: 'http://127.0.0.1:19999/v1',
          health_check: '/models',
          api_key: '',
          is_local: true,
          capabilities: {
            continuous_batching: false,
            prefix_cache: 'none',
            dynamic_lora: false,
            native_grammar: false,
          },
          models: [{ id: requiredModelId, enabled: true, priority: 1 }],
        },
      },
    });
    const cliOutput = execFileSync(process.execPath, [
      path.join(PROJECT_ROOT, 'dist', 'dispatcher', 'cli', 'index.js'),
      'worker', 'add', 'cli_local',
      '--command', process.execPath,
      '--inference-mode', 'local_backend',
      '--backend', requiredBackend,
      '--model-id', requiredModelId,
      '--network', 'local_only',
    ], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        KESTRELDOCK_WORKERS_FILE: path.join(tmpDir, 'workers.yaml'),
        KESTRELDOCK_BACKENDS_FILE: cliBackendsFile,
      },
      encoding: 'utf8',
    });
    const cliWorker = JSON.parse(cliOutput) as Record<string, unknown>;
    assert.equal(cliWorker['inference_mode'], 'local_backend');
    assert.equal(cliWorker['backend'], requiredBackend);
    assert.equal(cliWorker['model_id'], requiredModelId);

    const getRes = await fetch(`${baseUrl}/api/workers`);
    assert.equal(getRes.status, 200);
    const data = await getRes.json() as {
      workers: Array<Record<string, unknown>>;
    };
    const byId = new Map(data.workers.map((w) => [String(w['id']), w]));
    assert.equal(byId.get('direct_local')?.['inference_mode'], 'local_backend');
    assert.equal(byId.get('direct_local')?.['execution_verification_state'], 'reachable_unverified');
    assert.equal(byId.get('cloud_cli')?.['inference_mode'], 'self_managed_cloud');
    assert.equal(byId.get('kdk_cli')?.['inference_mode'], 'kdk_backend');
    assert.equal(byId.get('legacy_local')?.['inference_mode'], 'unclassified_legacy');
    assert.equal(byId.get('cli_local')?.['inference_mode'], 'local_backend');

    const switched = await put('direct_local', {
      inference_mode: 'self_managed_cloud',
      backend: null,
      model_id: null,
      use_node_backend_proxy: false,
      network_policy: 'allow_egress',
    });
    assert.equal(switched.status, 200);
    const switchedWorker = (await switched.json()) as { worker: Record<string, unknown> };
    assert.equal(switchedWorker.worker['inference_mode'], 'self_managed_cloud');
    assert.equal(switchedWorker.worker['backend'], undefined);
    assert.equal(switchedWorker.worker['model_id'], undefined);

    const cliSwitchedOutput = execFileSync(process.execPath, [
      path.join(PROJECT_ROOT, 'dist', 'dispatcher', 'cli', 'index.js'),
      'worker', 'add', 'cli_local',
      '--command', process.execPath,
      '--inference-mode', 'self_managed_cloud',
      '--network', 'allow_egress',
    ], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        KESTRELDOCK_WORKERS_FILE: path.join(tmpDir, 'workers.yaml'),
        KESTRELDOCK_BACKENDS_FILE: cliBackendsFile,
      },
      encoding: 'utf8',
    });
    const cliSwitched = JSON.parse(cliSwitchedOutput) as Record<string, unknown>;
    assert.equal(cliSwitched['inference_mode'], 'self_managed_cloud');
    assert.equal(cliSwitched['backend'], undefined);
    assert.equal(cliSwitched['model_id'], undefined);
  });
});
