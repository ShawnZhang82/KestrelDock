import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildNodeWorkerHealthProfile } from '../../dispatcher/core/worker-health.js';
import { buildNodeCapabilitySnapshotFromSources } from '../../dispatcher/core/node-capability-sources.js';
import { validateNodeCapabilitySnapshotV1 } from '../../dispatcher/core/node-capabilities.js';
import { resolveWorkflowPlacementV1 } from '../../dispatcher/pro/workflow-definition.js';
import { classifyExternalWorkerFailure, WorkerRegistry } from '../../dispatcher/core/worker-registry.js';
import { CliWorkerAdapter } from '../../dispatcher/adapters/cli-worker.js';
import type { StateStore } from '../../dispatcher/core/state-store.js';
import type { WorkerExecutionContext } from '../../dispatcher/core/types.js';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p25-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

test('P25.1: buildNodeWorkerHealthProfile and capability snapshot distinguish pi_worker ready, degraded_fallback, and unavailable', () => {
  const baseOpts = {
    backends: [{ backend: 'local_primary', driver: 'openai_compat', baseUrl: 'http://127.0.0.1:8000/v1', ok: true, latencyMs: 5, models: ['local-gguf'] }],
    roles: [
      { id: 'coding/writer', enabled: true, adapter: 'pi_worker', capability: 'coding_deep' },
    ],
    capabilityBindings: { coding_deep: { backend: 'local_primary' } },
    scheduler: {
      activeModel: 0,
      effectiveModelLimit: 2,
      activeTool: 0,
      activeToolLimit: 4,
      queuedTotal: 0,
      maxQueueSize: 16,
    },
    sampledAt: '2026-12-22T05:00:00.000Z',
  };

  const cases: Array<{
    input: { available: boolean; fallback_enabled: boolean; resolved_path: string | null };
    expectedState: 'ready' | 'degraded_fallback' | 'unavailable';
  }> = [
    { input: { available: true, fallback_enabled: true, resolved_path: '/opt/homebrew/bin/pi' }, expectedState: 'ready' },
    { input: { available: false, fallback_enabled: true, resolved_path: null }, expectedState: 'degraded_fallback' },
    { input: { available: false, fallback_enabled: false, resolved_path: null }, expectedState: 'unavailable' },
  ];

  for (const c of cases) {
    const health = buildNodeWorkerHealthProfile({
      ...baseOpts,
      builtinAdapters: { pi_worker: c.input },
    });
    assert.equal(health.builtin_adapters?.pi_worker?.state, c.expectedState);
    assert.equal(health.builtin_adapters?.pi_worker?.available, c.input.available);
    assert.equal(health.builtin_adapters?.pi_worker?.fallback_enabled, c.input.fallback_enabled);

    const snap = buildNodeCapabilitySnapshotFromSources({
      nodeId: 'mac-m5',
      trustZone: 'private_lan',
      producerVersion: '0.8.2',
      probeVersion: '1.0.0',
      sourceMode: 'local',
      workerHealth: health,
      collectedAt: '2026-12-22T05:00:01.000Z',
    });
    assert.equal(validateNodeCapabilitySnapshotV1(snap), true);
    const byKey = new Map(snap.capabilities.map((f) => [f.key, f.value]));
    assert.equal(byKey.get('worker.adapter.pi_worker.state'), c.expectedState);
    assert.equal(byKey.get('worker.adapter.pi_worker.available'), c.input.available);
  }
});

test('P25.2: WorkerRegistry L1/L2 readiness detects disabled, binary_missing, env_missing, auth_missing, and ready via env/file/status_command with TTL cache', async () => {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'workers.yaml');
    const fakeHome = path.join(dir, 'home');
    await fsp.mkdir(fakeHome, { recursive: true });
    const reg = new WorkerRegistry(configPath);

    // 1. Disabled worker
    await reg.saveWorker({
      id: 'disabled_cli',
      title: 'Disabled CLI',
      enabled: false,
      command: process.execPath,
    });

    // 2. Missing binary
    await reg.saveWorker({
      id: 'missing_bin',
      title: 'Missing Binary',
      enabled: true,
      command: 'definitely_nonexistent_binary_kdk_p25',
    });

    // 3. Missing required worker.env interpolation
    await reg.saveWorker({
      id: 'missing_env_cli',
      title: 'Missing Env CLI',
      enabled: true,
      command: process.execPath,
      env: { MY_SECRET: '${UNSET_P25_VAR}' },
    });

    // 4. Preset worker (kimi_code) using node binary to test preset default auth_check
    await reg.saveWorker({
      id: 'kimi_code',
      title: 'Kimi Code CLI',
      enabled: true,
      command: process.execPath,
    });

    // 5. Custom worker with status_command and custom cache_ttl_ms
    await reg.saveWorker({
      id: 'status_cmd_ok',
      title: 'Status Cmd OK',
      enabled: true,
      command: process.execPath,
      auth_check: {
        status_command: ['-e', 'process.exit(0)'],
        cache_ttl_ms: 60_000,
        auth_hint: 'Run status_cmd login',
      },
    });
    await reg.saveWorker({
      id: 'status_cmd_fail',
      title: 'Status Cmd Fail',
      enabled: true,
      command: process.execPath,
      auth_check: {
        status_command: ['-e', 'process.exit(1)'],
        cache_ttl_ms: 60_000,
        auth_hint: 'Run status_cmd_fail login',
      },
    });

    const emptyEnv: NodeJS.ProcessEnv = { PATH: process.env['PATH'] };
    const t0 = 1_700_000_000_000;
    const list1 = reg.listWorkers({ env: emptyEnv, homeDir: fakeHome, nowMs: t0 });
    const byId1 = new Map(list1.map((w) => [w.id, w]));

    assert.equal(byId1.get('disabled_cli')?.state, 'disabled');
    assert.equal(byId1.get('disabled_cli')?.available, false);

    assert.equal(byId1.get('missing_bin')?.state, 'binary_missing');
    assert.equal(byId1.get('missing_bin')?.available, false);

    assert.equal(byId1.get('missing_env_cli')?.state, 'env_missing');
    assert.equal(byId1.get('missing_env_cli')?.available, false);

    assert.equal(byId1.get('kimi_code')?.state, 'auth_missing');
    assert.equal(byId1.get('kimi_code')?.available, false);
    assert.ok(byId1.get('kimi_code')?.auth_hint?.includes('KIMI_API_KEY'));

    assert.equal(byId1.get('status_cmd_ok')?.state, 'ready');
    assert.equal(byId1.get('status_cmd_ok')?.available, true);

    assert.equal(byId1.get('status_cmd_fail')?.state, 'auth_missing');
    assert.equal(byId1.get('status_cmd_fail')?.available, false);
    assert.equal(byId1.get('status_cmd_fail')?.auth_hint, 'Run status_cmd_fail login');

    // Verify TTL cache hit within window even if env changes
    const kimiWorker = reg.getWorker('kimi_code')!;
    const cachedHit = reg.evaluateWorkerAuth(kimiWorker, process.execPath, {
      env: { ...emptyEnv, KIMI_API_KEY: 'sk-test-token' },
      homeDir: fakeHome,
      nowMs: t0 + 10_000,
    });
    assert.equal(cachedHit.cached, true);
    assert.equal(cachedHit.ok, false);

    // After cache expiry or clearAuthCache, env_any satisfies L2 auth
    const afterExpiry = reg.evaluateWorkerAuth(kimiWorker, process.execPath, {
      env: { ...emptyEnv, KIMI_API_KEY: 'sk-test-token' },
      homeDir: fakeHome,
      nowMs: t0 + 400_000,
    });
    assert.equal(afterExpiry.cached, false);
    assert.equal(afterExpiry.ok, true);

    // Satisfy kimi_code via files_any (~/.kimi/config.toml) with empty env
    reg.clearAuthCache('kimi_code');
    const kimiDir = path.join(fakeHome, '.kimi-code');
    await fsp.mkdir(kimiDir, { recursive: true });
    fs.writeFileSync(path.join(kimiDir, 'config.toml'), 'model = "kimi"\n', 'utf8');

    const byFile = reg.listWorkers({ env: emptyEnv, homeDir: fakeHome, nowMs: t0 + 500_000 });
    const kimiByFile = byFile.find((w) => w.id === 'kimi_code');
    assert.equal(kimiByFile?.state, 'ready');
    assert.equal(kimiByFile?.available, true);

    // testWorker() surfaces auth_missing for status_cmd_fail and ready for status_cmd_ok
    const failTest = await reg.testWorker('status_cmd_fail');
    assert.equal(failTest.ok, false);
    assert.equal(failTest.authOk, false);
    assert.equal(failTest.state, 'auth_missing');
    assert.equal(failTest.authHint, 'Run status_cmd_fail login');

    const okTest = await reg.testWorker('status_cmd_ok');
    assert.equal(okTest.ok, true);
    assert.equal(okTest.authOk, true);
    assert.equal(okTest.state, 'ready');
  });
});

test('P25.2: external_workers auth_missing propagates through worker_health into P13.7 capability snapshot with available=false', () => {
  const health = buildNodeWorkerHealthProfile({
    backends: [{ backend: 'local_primary', driver: 'openai_compat', baseUrl: 'http://127.0.0.1:8000/v1', ok: true, latencyMs: 4, models: ['local-gguf'] }],
    roles: [{ id: 'general/tool_runner', enabled: true, adapter: 'tool_worker', capability: null }],
    capabilityBindings: {},
    externalWorkers: [
      {
        id: 'kimi_code',
        enabled: true,
        available: true, // even if caller passes legacy true, state=auth_missing must force available=false
        network_policy: 'allow_egress',
        state: 'auth_missing',
        auth_hint: "Run 'kimi login' or set KIMI_API_KEY",
      },
      {
        id: 'claude_code',
        enabled: true,
        available: true,
        network_policy: 'allow_egress',
        state: 'ready',
      },
    ],
    scheduler: {
      activeModel: 0,
      effectiveModelLimit: 2,
      activeTool: 0,
      activeToolLimit: 4,
      queuedTotal: 0,
      maxQueueSize: 16,
    },
    sampledAt: '2026-12-22T05:00:00.000Z',
  });

  const kimi = health.external_workers?.find((w) => w.id === 'kimi_code');
  assert.equal(kimi?.state, 'auth_missing');
  assert.equal(kimi?.available, false);
  assert.equal(kimi?.auth_hint, "Run 'kimi login' or set KIMI_API_KEY");

  const snap = buildNodeCapabilitySnapshotFromSources({
    nodeId: 'mac-m5',
    trustZone: 'private_lan',
    producerVersion: '0.8.2',
    probeVersion: '1.0.0',
    sourceMode: 'local',
    workerHealth: health,
    collectedAt: '2026-12-22T05:00:01.000Z',
  });
  assert.equal(validateNodeCapabilitySnapshotV1(snap), true);
  const byKey = new Map(snap.capabilities.map((f) => [f.key, f.value]));
  assert.equal(byKey.get('worker.external.kimi_code.state'), 'auth_missing');
  assert.equal(byKey.get('worker.external.kimi_code.available'), false);
  assert.equal(byKey.get('worker.external.claude_code.state'), 'ready');
  assert.equal(byKey.get('worker.external.claude_code.available'), true);
});

test('P25.2b: standard ACP JSON-RPC probe (initialize + session/new) verifies authed metadata, detects auth_required with authMethods hint, and caches result', async () => {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'workers.yaml');
    const mockAcpScript = path.join(dir, 'mock-acp.mjs');
    fs.writeFileSync(
      mockAcpScript,
      [
        "import readline from 'node:readline';",
        "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
        "const authed = process.env.MOCK_ACP_AUTH === '1';",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const req = JSON.parse(line);",
        "  if (req.method === 'initialize') {",
        "    console.log(JSON.stringify({",
        "      jsonrpc: '2.0', id: req.id, result: {",
        "        protocolVersion: 1,",
        "        agentInfo: { name: 'Mock ACP CLI', version: '2.10.1' },",
        "        authMethods: [{ id: 'login', name: 'Login', _meta: { 'terminal-auth': { command: 'mockcli', args: ['login'] } } }]",
        "      }",
        "    }));",
        "  } else if (req.method === 'session/new') {",
        "    if (authed) {",
        "      console.log(JSON.stringify({",
        "        jsonrpc: '2.0', id: req.id, result: {",
        "          sessionId: 'sess_1',",
        "          configOptions: [{ id: 'model', category: 'model', currentValue: 'mock/pro', options: [{ value: 'mock/pro' }, { value: 'mock/fast' }] }]",
        "        }",
        "      }));",
        "    } else {",
        "      console.log(JSON.stringify({",
        "        jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'Authentication required' }",
        "      }));",
        "    }",
        "  }",
        "});",
      ].join("\n"),
      'utf8',
    );

    const reg = new WorkerRegistry(configPath);
    await reg.saveWorker({
      id: 'acp_cli',
      title: 'Mock ACP CLI',
      enabled: true,
      command: process.execPath,
      auth_check: {
        acp_args: [mockAcpScript],
        acp_timeout_ms: 4000,
        cache_ttl_ms: 60_000,
        auth_hint: 'Fallback hint',
      },
    });

    const worker = reg.getWorker('acp_cli')!;
    const t0 = 1_700_000_000_000;

    // 1. Unauthenticated ACP handshake -> auth_missing + discovered hint from authMethods
    const unauthed = await reg.probeWorkerAcp(worker, process.execPath, {
      env: { ...process.env, MOCK_ACP_AUTH: '0' },
      nowMs: t0,
    });
    assert.ok(unauthed);
    assert.equal(unauthed.ok, false);
    assert.equal(unauthed.authRequired, true);
    assert.equal(unauthed.agentName, 'Mock ACP CLI');
    assert.equal(unauthed.agentVersion, '2.10.1');
    assert.equal(unauthed.authHint, "Run 'mockcli login'");

    // Sync listWorkers reads cached ACP result immediately
    const listUnauthed = reg.listWorkers({ nowMs: t0 + 1000 });
    assert.equal(listUnauthed.find((w) => w.id === 'acp_cli')?.state, 'auth_missing');
    assert.equal(listUnauthed.find((w) => w.id === 'acp_cli')?.available, false);
    assert.equal(listUnauthed.find((w) => w.id === 'acp_cli')?.auth_hint, "Run 'mockcli login'");

    // 2. Authenticated ACP handshake (bypass cache) -> ready + defaultModel & availableModels
    const authed = await reg.probeWorkerAcp(worker, process.execPath, {
      env: { ...process.env, MOCK_ACP_AUTH: '1' },
      nowMs: t0 + 2000,
      bypassCache: true,
    });
    assert.ok(authed);
    assert.equal(authed.ok, true);
    assert.equal(authed.authRequired, false);
    assert.equal(authed.defaultModel, 'mock/pro');
    assert.deepEqual(authed.availableModels, ['mock/pro', 'mock/fast']);

    // Sync listWorkers now sees ready from ACP cache
    const listAuthed = reg.listWorkers({ nowMs: t0 + 3000 });
    assert.equal(listAuthed.find((w) => w.id === 'acp_cli')?.state, 'ready');
    assert.equal(listAuthed.find((w) => w.id === 'acp_cli')?.available, true);
    assert.equal(listAuthed.find((w) => w.id === 'acp_cli')?.acp_default_model, 'mock/pro');
  });
});

test('P25.3a: classifyExternalWorkerFailure detects auth_failed and quota_exceeded while ignoring normal errors', () => {
  assert.equal(classifyExternalWorkerFailure('HTTP 401 Unauthorized: invalid_api_key')?.state, 'auth_failed');
  assert.equal(classifyExternalWorkerFailure('Error: 403 Forbidden - token expired')?.state, 'auth_failed');
  assert.equal(classifyExternalWorkerFailure('RPC error -32000: Authentication required')?.state, 'auth_failed');
  assert.equal(classifyExternalWorkerFailure('HTTP 429 Too Many Requests: rate limit exceeded')?.state, 'quota_exceeded');
  assert.equal(classifyExternalWorkerFailure('insufficient_quota: credit balance is too low')?.state, 'quota_exceeded');
  assert.equal(classifyExternalWorkerFailure('TypeError: Cannot read properties of undefined'), null);
  assert.equal(classifyExternalWorkerFailure(''), null);
});

test('P25.3b: CliWorkerAdapter trips passive circuit breaker on 401/429, auto-recovers after cooldown or testWorker, and routes use_node_backend_proxy', async () => {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'workers.yaml');
    const runDir = path.join(dir, 'run-1');
    const workdir = path.join(dir, 'work');
    await fsp.mkdir(runDir, { recursive: true });
    await fsp.mkdir(workdir, { recursive: true });

    const mockCli = path.join(dir, 'mock-cli.mjs');
    fs.writeFileSync(
      mockCli,
      [
        "const mode = process.env.MOCK_CLI_MODE || 'ok';",
        "if (mode === 'auth_err') { console.error('HTTP 401 Unauthorized: invalid_api_key'); process.exit(1); }",
        "if (mode === 'quota_err') { console.error('HTTP 429 Too Many Requests: quota exceeded'); process.exit(1); }",
        "if (mode === 'ordinary_err') { console.error('Task-specific validation failed'); process.exit(1); }",
        "if (mode === 'proxy_echo') { console.log(JSON.stringify({ openaiUrl: process.env.OPENAI_BASE_URL, openaiKey: process.env.OPENAI_API_KEY, anthropicUrl: process.env.ANTHROPIC_BASE_URL })); process.exit(0); }",
        "console.log('ok result');",
      ].join("\n"),
      'utf8',
    );

    const reg = new WorkerRegistry(configPath);
    await reg.saveWorker({
      id: 'mock_ext',
      title: 'Mock Ext',
      enabled: true,
      command: process.execPath,
      args: [mockCli],
      env: { MOCK_CLI_MODE: '${MOCK_CLI_MODE}' },
      use_node_backend_proxy: true,
    });

    const fakeStateStore = {
      writeArtifact: async (_runId: string, name: string, content: string, mimeType: string) => ({
        name,
        relativePath: name,
        sizeBytes: Buffer.byteLength(content),
        sha256: '0'.repeat(64),
        mimeType,
      }),
    } as unknown as StateStore;

    const adapter = new CliWorkerAdapter(fakeStateStore, reg);
    const events: Array<Record<string, unknown>> = [];
    let releasedCount = 0;

    const makeCtx = (extraEnvMode: string): WorkerExecutionContext => {
      process.env['MOCK_CLI_MODE'] = extraEnvMode;
      return {
        runId: 'run_p253',
        runDir,
        prePipelineSummaryText: '',
        request: { role: 'coding/writer', task: 'test', inputs: {} },
        role: {
          id: 'coding/writer',
          name: 'writer',
          group: 'coding',
          groupEnabled: true,
          enabled: true,
          description: '',
          adapter: 'cli_worker',
          capability: 'coding_deep',
          write_access: 'none',
          data_policy: 'cloud_allowed',
          sandbox_profile: 'readonly_local_only',
          permission_tier: 'read',
          tools: [],
          mcp_tools: [],
          max_retries: 0,
          timeout_seconds: 30,
          max_turns: 1,
          system_prompt: 'sys',
          soul: '',
          soulContent: 'You are a test worker.',
          policy: '',
          skills: [],
          skillContents: [],
          loadedSkills: [],
          pre_pipeline: [],
          post_pipeline: [],
          allowed_workers: ['mock_ext'],
          default_worker: 'mock_ext',
        } as unknown as WorkerExecutionContext['role'],
        resolvedWorker: {
          workerRef: 'mock_ext',
          adapterName: 'cli_worker',
          workerId: 'mock_ext',
          effectiveNetworkPolicy: 'allow_egress',
          selectionReason: 'task_constraint',
        },
        workspace: { workdir, repoRoot: workdir, isWorktree: false } as unknown as WorkerExecutionContext['workspace'],
        platform: {} as unknown as WorkerExecutionContext['platform'],
        backend: { name: 'nvidia_nim', isLocal: false } as unknown as WorkerExecutionContext['backend'],
        capability: {
          capability: 'coding_deep',
          backend: 'nvidia_nim',
          model_id: 'test-model',
          reasoning_mode: 'off',
          max_context_tokens: 8192,
          max_output_tokens: 1024,
        } as unknown as WorkerExecutionContext['capability'],
        loopbackProxy: {
          registerRunSession: async () => ({
            baseUrl: 'http://127.0.0.1:49123/v1',
            apiKey: 'kdk-ephemeral-run-token',
            release: () => { releasedCount++; },
          }),
        } as unknown as WorkerExecutionContext['loopbackProxy'],
        signal: new AbortController().signal,
        onEvent: (ev: Record<string, unknown>) => { events.push(ev); },
        onPid: () => undefined,
      } as unknown as WorkerExecutionContext;
    };

    await assert.rejects(() => adapter.execute(makeCtx('auth_err')), /exited with code 1/);
    assert.ok(events.some((e) => e['type'] === 'cli_worker_circuit_tripped' && e['state'] === 'auth_failed'));
    assert.equal(releasedCount, 1);

    const afterAuthErr = reg.listWorkers({ env: { ...process.env, MOCK_CLI_MODE: 'ok' } });
    const rowAuthErr = afterAuthErr.find((w) => w.id === 'mock_ext');
    assert.equal(rowAuthErr?.state, 'auth_failed');
    assert.equal(rowAuthErr?.available, false);

    const afterCooldown = reg.listWorkers({
      env: { ...process.env, MOCK_CLI_MODE: 'ok' },
      nowMs: Date.now() + 400_000,
    });
    assert.equal(afterCooldown.find((w) => w.id === 'mock_ext')?.state, 'ready');

    await assert.rejects(() => adapter.execute(makeCtx('quota_err')), /exited with code 1/);
    assert.equal(reg.listWorkers({ env: { ...process.env, MOCK_CLI_MODE: 'ok' } }).find((w) => w.id === 'mock_ext')?.state, 'quota_exceeded');
    const testRes = await reg.testWorker('mock_ext');
    assert.equal(testRes.ok, true);
    assert.equal(reg.listWorkers({ env: { ...process.env, MOCK_CLI_MODE: 'ok' } }).find((w) => w.id === 'mock_ext')?.state, 'ready');

    const proxyRes = await adapter.execute(makeCtx('proxy_echo'));
    const echoed = JSON.parse(proxyRes.rawText) as { openaiUrl: string; openaiKey: string; anthropicUrl: string };
    assert.equal(echoed.openaiUrl, 'http://127.0.0.1:49123/v1');
    assert.equal(echoed.openaiKey, 'kdk-ephemeral-run-token');
    assert.equal(echoed.anthropicUrl, 'http://127.0.0.1:49123/v1');
    assert.equal(releasedCount, 3);
    assert.equal(reg.getExecutionVerification('mock_ext')?.source, 'passive_traffic');

    await assert.rejects(() => adapter.execute(makeCtx('ordinary_err')), /exited with code 1/);
    assert.equal(reg.getExecutionVerification('mock_ext')?.source, 'passive_traffic');
    delete process.env['MOCK_CLI_MODE'];
  });
});

test('P25.4a: liveSmokeTestWorker verifies single-turn output, trips circuit breaker on 401/429 with circuit_expires_at, and skips live spawn when L2 auth fails', async () => {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'workers.yaml');
    const smokeCli = path.join(dir, 'smoke-cli.mjs');
    fs.writeFileSync(
      smokeCli,
      [
        "const mode = process.env.SMOKE_MODE || 'ok';",
        "if (mode === '401') { console.error('401 Unauthorized: token expired'); process.exit(1); }",
        "if (mode === '429') { console.error('429 Too Many Requests: insufficient_quota'); process.exit(1); }",
        "console.log('OK');",
      ].join("\n"),
      'utf8',
    );

    const reg = new WorkerRegistry(configPath);
    await reg.saveWorker({
      id: 'smoke_ext',
      title: 'Smoke Ext',
      enabled: true,
      command: process.execPath,
      args: [smokeCli, '{prompt}'],
      env: { SMOKE_MODE: '${SMOKE_MODE}' },
    });

    // 1. Live smoke success
    process.env['SMOKE_MODE'] = 'ok';
    const okRes = await reg.liveSmokeTestWorker('smoke_ext', { timeoutMs: 5000 });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.liveOk, true);
    assert.equal(okRes.liveOutputPreview, 'OK');
    assert.equal(okRes.state, 'ready');
    assert.equal(reg.getExecutionVerification('smoke_ext')?.source, 'active_probe');

    // 2. Live smoke 429 trips circuit breaker and exposes circuit_expires_at in listWorkers
    process.env['SMOKE_MODE'] = '429';
    const quotaRes = await reg.liveSmokeTestWorker('smoke_ext', { timeoutMs: 5000 });
    assert.equal(quotaRes.ok, false);
    assert.equal(quotaRes.liveOk, false);
    assert.equal(quotaRes.state, 'quota_exceeded');
    assert.ok(quotaRes.circuitExpiresAt);
    assert.equal(reg.getExecutionVerification('smoke_ext'), null);
    const rowAfterQuota = reg.listWorkers().find((w) => w.id === 'smoke_ext');
    assert.equal(rowAfterQuota?.state, 'quota_exceeded');
    assert.equal(rowAfterQuota?.available, false);
    assert.ok(rowAfterQuota?.circuit_expires_at);

    // 3. Live smoke 401 trips auth_failed
    process.env['SMOKE_MODE'] = '401';
    const authRes = await reg.liveSmokeTestWorker('smoke_ext', { timeoutMs: 5000 });
    assert.equal(authRes.ok, false);
    assert.equal(authRes.state, 'auth_failed');
    assert.equal(authRes.authOk, false);
    delete process.env['SMOKE_MODE'];
  });
});

test('P25.4b: resolveWorkflowPlacementV1 surfaces workerIssues in dependencyDiff for auth_missing, quota_exceeded, and pi_worker degraded_fallback', () => {
  const nowIso = '2026-12-22T06:00:00.000Z';
  const nowMs = Date.parse(nowIso);
  const makeHealth = (piAvail: boolean, kimiState: 'ready' | 'auth_missing' | 'quota_exceeded') =>
    buildNodeWorkerHealthProfile({
      backends: [{ backend: 'local_primary', driver: 'openai_compat', baseUrl: 'http://127.0.0.1:8000/v1', ok: true, latencyMs: 5, models: ['m'] }],
      roles: [{ id: 'coding/writer', enabled: true, adapter: 'pi_worker', capability: 'coding_deep' }],
      capabilityBindings: { coding_deep: { backend: 'local_primary' } },
      builtinAdapters: { pi_worker: { available: piAvail, fallback_enabled: true, resolved_path: piAvail ? '/usr/bin/pi' : null } },
      externalWorkers: [{ id: 'kimi_code', enabled: true, available: kimiState === 'ready', network_policy: 'allow_egress', state: kimiState }],
      scheduler: { activeModel: 0, effectiveModelLimit: 2, activeTool: 0, activeToolLimit: 4, queuedTotal: 0, maxQueueSize: 16 },
      sampledAt: nowIso,
    });

  const snapReady = buildNodeCapabilitySnapshotFromSources({
    nodeId: 'node-ready', trustZone: 'private_lan', producerVersion: '0.8.2', probeVersion: '1.0.0',
    sourceMode: 'local', workerHealth: makeHealth(true, 'ready'), collectedAt: nowIso,
  });
  const snapAuthMissing = buildNodeCapabilitySnapshotFromSources({
    nodeId: 'node-auth', trustZone: 'private_lan', producerVersion: '0.8.2', probeVersion: '1.0.0',
    sourceMode: 'local', workerHealth: makeHealth(false, 'auth_missing'), collectedAt: nowIso,
  });
  const snapQuota = buildNodeCapabilitySnapshotFromSources({
    nodeId: 'node-quota', trustZone: 'private_lan', producerVersion: '0.8.2', probeVersion: '1.0.0',
    sourceMode: 'local', workerHealth: makeHealth(true, 'quota_exceeded'), collectedAt: nowIso,
  });

  const res = resolveWorkflowPlacementV1(
    {
      schemaVersion: 1,
      workflowId: 'p25-worker-diag',
      name: 'P25 Worker Diagnostics',
      description: 'P25.4 worker diagnostic test',
      tags: ['p25'],
      compatibility: { minKdkVersion: '0.8.0' },
      owner: 'test',
      failurePolicy: 'stop',
      maxParallel: 1,
      inputSchema: { fields: {} },
      outputSchema: { fields: {} },
      permissionRequirements: { maxTier: 'write', allowedTools: ['read'], requireHumanApprovalForWrites: false },
      placement: { scope: 'fleet_portable', strategy: 'per_stage' },
      nodes: [
        {
          id: 'stage_code',
          kind: 'agent',
          roleId: 'coding/writer',
          dependsOn: [],
          taskPrompt: 'Code',
          requiredPermissionTier: 'write',
          capabilityRequirements: {
            schemaVersion: 1,
            hardRequirements: [
              { key: 'worker.external.kimi_code.available', operator: 'equals', value: true, unit: 'none', minimumEvidenceState: 'declared' },
              { key: 'worker.adapter.pi_worker.state', operator: 'equals', value: 'ready', unit: 'none', minimumEvidenceState: 'declared' },
            ],
            softPreferences: [],
          },
        },
      ],
      edges: [],
    },
    [
      { nodeId: 'node-ready', snapshot: snapReady },
      { nodeId: 'node-auth', snapshot: snapAuthMissing },
      { nodeId: 'node-quota', snapshot: snapQuota },
    ],
    nowMs,
  );

  assert.equal(res.ok, true);
  const st = res.stages[0]!;
  assert.deepEqual(st.eligibleNodeIds, ['node-ready']);
  const authDiff = st.dependencyDiff?.['node-auth'];
  assert.equal(authDiff?.status, 'missing_dependencies');
  assert.ok(authDiff?.workerIssues?.some((w) => w.worker === 'kimi_code' && w.state === 'auth_missing'));
  assert.ok(authDiff?.workerIssues?.some((w) => w.worker === 'builtin:pi_worker' && w.state === 'degraded_fallback'));
  assert.ok(authDiff?.suggestedRecipe?.includes('kimi_code'));
  const quotaDiff = st.dependencyDiff?.['node-quota'];
  assert.equal(quotaDiff?.status, 'missing_dependencies');
  assert.ok(quotaDiff?.workerIssues?.some((w) => w.worker === 'kimi_code' && w.state === 'quota_exceeded'));
});

test('P25.5a: secret redaction protects auth_hint/circuit/liveSmoke output and saveWorker invalidates authCache + circuit breaker', async () => {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'workers.yaml');
    const reg = new WorkerRegistry(configPath);
    const leakyFailFlag = path.join(dir, 'leaky-fail.flag');
    const leakyScript = path.join(dir, 'leaky-cli.mjs');
    fs.writeFileSync(
      leakyScript,
      [
        "import fs from 'node:fs';",
        "if (process.argv.includes('--version')) { console.log('leaky 1.0'); process.exit(0); }",
        `if (fs.existsSync(${JSON.stringify(leakyFailFlag)})) {`,
        "  console.error('401 Unauthorized for token sk-proj-1234567890abcdefghijklmnopqrstuvwxyz1234');",
        "  process.exit(1);",
        "}",
        "console.log('OK Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef1234567890');",
      ].join('\n'),
      'utf8',
    );

    await reg.saveWorker({
      id: 'leaky_worker',
      title: 'Leaky Worker',
      command: process.execPath,
      args: [leakyScript, '{prompt}'],
      auth_check: {
        env_any: ['SOME_MISSING_KEY'],
        auth_hint: 'Use key sk-proj-1234567890abcdefghijklmnopqrstuvwxyz1234',
      },
    });

    const listMissing = reg.listWorkers({ env: { PATH: process.env['PATH'] }, homeDir: dir });
    const wMissing = listMissing.find((w) => w.id === 'leaky_worker')!;
    assert.equal(wMissing.state, 'auth_missing');
    assert.ok(!wMissing.auth_hint?.includes('sk-proj-1234567890'));

    // Trip circuit breaker with secret in reason -> must be redacted
    const tripped = reg.recordRuntimeFailure(
      'leaky_worker',
      'auth_failed',
      '401 error with sk-proj-1234567890abcdefghijklmnopqrstuvwxyz1234',
    );
    assert.ok(!tripped.reason.includes('sk-proj-1234567890'));

    // Updating worker via saveWorker clears both authCache & open circuit immediately
    await reg.saveWorker({
      id: 'leaky_worker',
      title: 'Leaky Worker',
      command: process.execPath,
      args: [leakyScript, '{prompt}'],
      auth_check: { status_command: [leakyScript, '--version'] },
    });
    assert.equal(reg.getCircuitState('leaky_worker'), null);

    // liveSmokeTestWorker redacts secrets on both success preview and failure error
    const liveOk = await reg.liveSmokeTestWorker('leaky_worker');
    assert.equal(liveOk.ok, true);
    assert.equal(liveOk.liveOk, true);
    assert.ok(!liveOk.liveOutputPreview?.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'));

    fs.writeFileSync(leakyFailFlag, '1', 'utf8');
    const liveFail = await reg.liveSmokeTestWorker('leaky_worker');
    assert.equal(liveFail.ok, false);
    assert.equal(liveFail.state, 'auth_failed');
    assert.ok(!liveFail.error?.includes('sk-proj-1234567890'));
  });
});

test('P25.6: CliWorkerAdapter executes protocol=acp with plan/auto mode mapping, session/update streaming, session/cancel, and circuit-open fast-fail', async () => {
  await withTempDir(async (dir) => {
    const configPath = path.join(dir, 'workers.yaml');
    const runDir = path.join(dir, 'run');
    await fsp.mkdir(runDir, { recursive: true });
    const modeLogFile = path.join(dir, 'acp-mode.log');
    const cancelLogFile = path.join(dir, 'acp-cancel.log');
    const mockAcpExec = path.join(dir, 'mock-acp-exec.mjs');
    fs.writeFileSync(
      mockAcpExec,
      [
        "import fs from 'node:fs';",
        "import readline from 'node:readline';",
        "if (process.argv.includes('--version')) { console.log('mock-acp 3.0.0'); process.exit(0); }",
        "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
        "const modeLog = process.env.ACP_MODE_LOG;",
        "const cancelLog = process.env.ACP_CANCEL_LOG;",
        "const scenario = process.env.ACP_SCENARIO || 'ok';",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'MockACP', version: '3.0.0' } } }));",
        "  } else if (msg.method === 'session/new') {",
        "    if (scenario === 'auth_fail') {",
        "      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } }));",
        "      return;",
        "    }",
        "    console.log(JSON.stringify({",
        "      jsonrpc: '2.0', id: msg.id, result: {",
        "        sessionId: 'sess_acp_1',",
        "        modes: { currentModeId: 'default', availableModes: [{ id: 'plan' }, { id: 'auto' }] }",
        "      }",
        "    }));",
        "  } else if (msg.method === 'session/set_mode') {",
        "    if (modeLog) fs.appendFileSync(modeLog, String(msg.params.modeId) + '\\n');",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));",
        "  } else if (msg.method === 'session/prompt') {",
        "    if (scenario === 'hang') return;",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess_acp_1', update: { content: { type: 'text', text: 'Hello ' } } } }));",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess_acp_1', update: { content: { type: 'text', text: 'ACP World!' } } } }));",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 5 } } }));",
        "  } else if (msg.method === 'session/cancel') {",
        "    if (cancelLog) fs.writeFileSync(cancelLog, String(msg.params.sessionId));",
        "    process.exit(0);",
        "  }",
        "});",
      ].join('\n'),
      'utf8',
    );

    const reg = new WorkerRegistry(configPath);
    await reg.saveWorker({
      id: 'acp_worker',
      title: 'ACP Worker',
      command: process.execPath,
      args: [mockAcpExec],
      protocol: 'acp',
      auth_check: { acp_args: [mockAcpExec] },
      env: { ACP_MODE_LOG: modeLogFile, ACP_CANCEL_LOG: cancelLogFile },
      network_policy: 'allow_egress',
      use_os_sandbox: false,
      fallback_to_builtin: false,
    });

    const artifacts: Array<{ name: string; content: string }> = [];
    const fakeStateStore = {
      writeArtifact: async (_runId: string, name: string, content: string) => {
        artifacts.push({ name, content });
        return { name, relativePath: name, mimeType: 'text/markdown', sizeBytes: content.length, sha256: '0'.repeat(64) };
      },
    } as unknown as StateStore;

    const adapter = new CliWorkerAdapter(fakeStateStore, reg, { gracefulKillMs: 300 });
    const makeCtx = (writeAccess: 'none' | 'worktree_isolated', signal = new AbortController().signal): WorkerExecutionContext => ({
      runId: 'run_acp_1',
      prePipelineSummaryText: '',
      role: {
        id: writeAccess === 'none' ? 'coding/reviewer' : 'coding/writer',
        group: 'coding',
        name: writeAccess === 'none' ? 'reviewer' : 'writer',
        description: 'test',
        enabled: true,
        adapter: 'cli_worker',
        worker_id: 'acp_worker',
        allowed_workers: ['acp_worker'],
        capability: null,
        data_policy: 'cloud_allowed',
        soulPath: '',
        soulContent: 'You are a test agent.',
        skills: [],
        skillContents: [],
        loadedSkills: [],
        skillMode: 'explicit_only',
        tools: [],
        mcp_tools: [],
        sandbox_profile: 'readonly_local_only',
        write_access: writeAccess,
        permission_tier: writeAccess === 'none' ? 'read' : 'write',
        allow_nested_subagents: false,
        idempotent: true,
        max_retries: 0,
        timeout_seconds: 30,
        max_turns: 1,
        result_schema: '',
        source: 'builtin',
        groupEnabled: true,
      } as unknown as WorkerExecutionContext['role'],
      request: { role: 'coding/reviewer', task: 'Inspect code', inputs: {} },
      workspace: { workdir: dir, repoRoot: dir, isWorktree: false } as unknown as WorkerExecutionContext['workspace'],
      runDir,
      platform: {} as never,
      signal,
      onEvent: () => {},
      onPid: () => {},
    } as unknown as WorkerExecutionContext);

    // 1. Read-only role maps to ACP 'plan' mode and streams session/update chunks
    const roOut = await adapter.execute(makeCtx('none'));
    assert.equal(roOut.rawText, 'Hello ACP World!');
    assert.equal(roOut.sandboxType, 'external_acp_worker:acp_worker');
    assert.equal(roOut.metrics.promptTokens, 12);
    assert.equal(roOut.metrics.completionTokens, 5);

    // 2. Write role maps to ACP 'auto' mode
    const rwOut = await adapter.execute(makeCtx('worktree_isolated'));
    assert.equal(rwOut.rawText, 'Hello ACP World!');
    const recordedModes = fs.readFileSync(modeLogFile, 'utf8').trim().split('\n');
    assert.deepEqual(recordedModes, ['plan', 'auto']);

    // 3. liveSmokeTestWorker works natively over protocol='acp'
    const liveAcp = await reg.liveSmokeTestWorker('acp_worker');
    assert.equal(liveAcp.ok, true);
    assert.equal(liveAcp.liveOk, true);
    assert.equal(liveAcp.liveOutputPreview, 'Hello ACP World!');

    // 4. Abort sends session/cancel cleanly
    await reg.saveWorker({
      id: 'acp_worker',
      title: 'ACP Worker',
      command: process.execPath,
      args: [mockAcpExec],
      protocol: 'acp',
      auth_check: { acp_args: [mockAcpExec] },
      env: { ACP_MODE_LOG: modeLogFile, ACP_CANCEL_LOG: cancelLogFile, ACP_SCENARIO: 'hang' },
      network_policy: 'allow_egress',
      use_os_sandbox: false,
      fallback_to_builtin: false,
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 250);
    await assert.rejects(() => adapter.execute(makeCtx('none', ac.signal)), /aborted|timed out/i);
    assert.equal(fs.readFileSync(cancelLogFile, 'utf8').trim(), 'sess_acp_1');

    // 5. -32000 auth error trips circuit breaker, and subsequent execute fails fast without spawning
    await reg.saveWorker({
      id: 'acp_worker',
      title: 'ACP Worker',
      command: process.execPath,
      args: [mockAcpExec],
      protocol: 'acp',
      auth_check: { acp_args: [mockAcpExec] },
      env: { ACP_SCENARIO: 'auth_fail' },
      network_policy: 'allow_egress',
      use_os_sandbox: false,
      fallback_to_builtin: false,
    });
    await assert.rejects(() => adapter.execute(makeCtx('none')), /Authentication required|-32000/);
    assert.equal(reg.getCircuitState('acp_worker')?.state, 'auth_failed');
    await assert.rejects(() => adapter.execute(makeCtx('none')), /circuit open \(auth_failed\)/i);
  });
});

test('ExternalWorkerAuthCheckSchema accepts deep absolute script paths in acp_args (up to 1024 chars)', async () => {
  const { ExternalWorkerAuthCheckSchema } = await import('../../dispatcher/core/worker-registry.js');
  const longScriptPath = '/Users/developer/' + 'workspace/'.repeat(10) + 'mock-acp-server.mjs';
  assert.ok(longScriptPath.length > 128 && longScriptPath.length < 1024);
  const parsed = ExternalWorkerAuthCheckSchema.safeParse({ acp_args: [longScriptPath], status_command: [longScriptPath, '--check'], files_any: [longScriptPath + '.ok'] });
  assert.equal(parsed.success, true);
});
