import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildNodeWorkerHealthProfile } from '../../dispatcher/core/worker-health.js';
import { buildNodeCapabilitySnapshotFromSources } from '../../dispatcher/core/node-capability-sources.js';
import { validateNodeCapabilitySnapshotV1 } from '../../dispatcher/core/node-capabilities.js';
import { WorkerRegistry } from '../../dispatcher/core/worker-registry.js';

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
  });
});
