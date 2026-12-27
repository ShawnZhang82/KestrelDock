import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/agent-execution-fabric.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('P25 Integration: Workers REST API, Live Smoke Circuit Breaker, Federation Sanitizer & Dashboard UI', () => {
  let tmpDir = '';
  let prevAgentsFile: string | undefined;
  let prevWorkersFile: string | undefined;
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;
  let peerServer: http.Server | null = null;

  afterEach(async () => {
    if (peerServer) {
      await new Promise<void>((resolve) => peerServer!.close(() => resolve()));
      peerServer = null;
    }
    await web?.close();
    web = null;
    dispatcher?.shutdown();
    dispatcher = null;
    if (prevAgentsFile === undefined) delete process.env['KESTRELDOCK_AGENTS_FILE'];
    else process.env['KESTRELDOCK_AGENTS_FILE'] = prevAgentsFile;
    if (prevWorkersFile === undefined) delete process.env['KESTRELDOCK_WORKERS_FILE'];
    else process.env['KESTRELDOCK_WORKERS_FILE'] = prevWorkersFile;
    if (tmpDir) {
      await fsp.rm(tmpDir, { recursive: true, force: true });
      tmpDir = '';
    }
  });

  async function setup() {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p25-int-'));
    prevAgentsFile = process.env['KESTRELDOCK_AGENTS_FILE'];
    prevWorkersFile = process.env['KESTRELDOCK_WORKERS_FILE'];
    process.env['KESTRELDOCK_AGENTS_FILE'] = path.join(tmpDir, 'agents.yaml');
    process.env['KESTRELDOCK_WORKERS_FILE'] = path.join(tmpDir, 'workers.yaml');

    const baseConfig = loadConfig({ projectRoot: PROJECT_ROOT });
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
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseConfig,
          paths,
          security: {
            ...baseConfig.security,
            allowedWorkspaces: [PROJECT_ROOT, tmpDir],
          },
        },
        stateStore: new StateStore(paths.sqliteDb, paths.runsDir, {
          outputsDir: paths.outputsDir,
          conversationsDir: paths.conversationsDir,
        }),
        platform: createGenericPlatformProvider(),
        executionFabric: new ProAgentExecutionFabric(),
        workflowPlatform: new ProWorkflowPlatformEngine(),
      },
    );
    await dispatcher.init();
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote: false });
    const baseUrl = (await web.start()).url;
    return { paths, baseUrl };
  }

  it('persists protocol/auth_check/proxy via PUT /api/workers/:id, trips & clears circuit via POST /test?live=1, and renders P25 Dashboard UI', async () => {
    const { baseUrl } = await setup();

    const flagFile = path.join(tmpDir, 'fail.flag');
    const cliScript = path.join(tmpDir, 'fake-worker.mjs');
    fs.writeFileSync(
      cliScript,
      [
        "import fs from 'node:fs';",
        "if (process.argv.includes('--version')) { console.log('fake-worker 1.0.0'); process.exit(0); }",
        `if (fs.existsSync(${JSON.stringify(flagFile)})) { console.error('HTTP 401 Unauthorized: expired token'); process.exit(1); }`,
        "console.log('OK');",
      ].join('\n'),
      'utf8',
    );

    // 1. PUT /api/workers/:id with P25 fields (auth_check, use_node_backend_proxy, protocol)
    const putRes = await fetch(`${baseUrl}/api/workers/p25_demo_cli`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'P25 Demo CLI',
        command: process.execPath,
        args: [cliScript, '{prompt}'],
        protocol: 'cli',
        prompt_mode: 'arg',
        output_mode: 'text',
        use_node_backend_proxy: true,
        auth_check: {
          status_command: [cliScript, '--version'],
          auth_hint: 'Run demo login',
        },
        network_policy: 'allow_egress',
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = (await putRes.json()) as { worker: Record<string, unknown> };
    assert.equal(putJson.worker['use_node_backend_proxy'], true);

    // 2. GET /api/workers returns pi.state and layered worker state='ready'
    const get1 = await fetch(`${baseUrl}/api/workers`);
    assert.equal(get1.status, 200);
    const data1 = (await get1.json()) as {
      pi: { state: string };
      workers: Array<{ id: string; state: string; available: boolean; circuit_expires_at?: string }>;
    };
    assert.ok(['ready', 'degraded_fallback', 'unavailable'].includes(data1.pi.state));
    const w1 = data1.workers.find((w) => w.id === 'p25_demo_cli')!;
    assert.equal(w1.state, 'ready');
    assert.equal(w1.available, true);
    assert.equal(dispatcher!.workerRegistry.getExecutionVerification('p25_demo_cli'), null);

    // 3. Trip passive circuit breaker via L3 live smoke test when 401 occurs
    fs.writeFileSync(flagFile, '1', 'utf8');
    const liveFailRes = await fetch(`${baseUrl}/api/workers/p25_demo_cli/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ live: true }),
    });
    assert.equal(liveFailRes.status, 400);
    const liveFail = (await liveFailRes.json()) as { ok: boolean; state: string; circuitExpiresAt?: string };
    assert.equal(liveFail.ok, false);
    assert.equal(liveFail.state, 'auth_failed');
    assert.ok(liveFail.circuitExpiresAt);

    // Verify GET /api/workers now surfaces auth_failed + circuit_expires_at + available=false
    const get2 = await fetch(`${baseUrl}/api/workers`);
    const data2 = (await get2.json()) as {
      workers: Array<{ id: string; state: string; available: boolean; circuit_expires_at?: string }>;
    };
    const w2 = data2.workers.find((w) => w.id === 'p25_demo_cli')!;
    assert.equal(w2.state, 'auth_failed');
    assert.equal(w2.available, false);
    assert.ok(w2.circuit_expires_at);

    // 4. Recover and re-run L3 live smoke test -> clears circuit and returns ready
    fs.unlinkSync(flagFile);
    const liveOkRes = await fetch(`${baseUrl}/api/workers/p25_demo_cli/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ live: true }),
    });
    assert.equal(liveOkRes.status, 200);
    const liveOk = (await liveOkRes.json()) as { ok: boolean; liveOk: boolean; state: string };
    assert.equal(liveOk.ok, true);
    assert.equal(liveOk.liveOk, true);
    assert.equal(liveOk.state, 'ready');
    assert.equal(dispatcher!.workerRegistry.getExecutionVerification('p25_demo_cli')?.source, 'active_probe');

    fs.writeFileSync(flagFile, '1', 'utf8');
    const liveFailAgain = await fetch(`${baseUrl}/api/workers/p25_demo_cli/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ live: true }),
    });
    assert.equal(liveFailAgain.status, 400);
    assert.equal(dispatcher!.workerRegistry.getExecutionVerification('p25_demo_cli'), null);
    fs.unlinkSync(flagFile);

    // 5. Verify Dashboard HTML includes P25 UI controls (protocol, proxy, auth_check 7 fields, L3 live smoke, workerIssues)
    const htmlRes = await fetch(`${baseUrl}/legacy`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Live Smoke Test (L3)'));
    assert.ok(html.includes('Execution Protocol (P25.6)'));
    assert.ok(html.includes('Route via Node Loopback Proxy (P25.3)'));
    assert.ok(html.includes('Auth & Layered Readiness Probe (P25.2 auth_check)'));
    assert.ok(html.includes('acp_args'));
    assert.ok(html.includes('env_any'));
    assert.ok(html.includes('files_any'));
    assert.ok(html.includes('status_command'));
    assert.ok(html.includes('cache_ttl_ms'));
    assert.ok(html.includes('nodeRow.workerIssues'));

    // 6. Clearing auth_check via auth_check: null removes explicit auth_check cleanly
    const clearRes = await fetch(`${baseUrl}/api/workers/p25_demo_cli`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'P25 Demo CLI',
        command: process.execPath,
        args: [cliScript, '{prompt}'],
        auth_check: null,
        network_policy: 'allow_egress',
      }),
    });
    assert.equal(clearRes.status, 200);
    const cleared = (await clearRes.json()) as { worker: Record<string, unknown> };
    assert.equal(cleared.worker['auth_check'], undefined);
  });

  it('preserves builtin_adapters.pi_worker and redacts secrets in remote external_workers[].auth_hint through federation sanitizer', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p25-fed-'));
    try {
      const nowIso = new Date().toISOString();
      let malformedWorkers = false;
      let malformedInferenceMode = false;
      let legacyWorker = false;
      peerServer = http.createServer((req, res) => {
        if (req.url === '/federation/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            node_id: 'peer-p25',
            profile: 'cross-platform-llamacpp',
            version: '0.8.2',
            pressure_level: 'normal',
            active_model_workers: 0,
            effective_model_limit: 2,
            active_tool_workers: 0,
            max_tool_workers: 4,
            queued_jobs: 0,
            max_queue_size: 16,
            backends_ok: true,
            capabilities: ['coding'],
            enabled_roles: ['coding/writer'],
            readonly_roles: [],
            timestamp: nowIso,
            worker_health: {
              schema_version: 1,
              sampled_at: nowIso,
              state: 'degraded',
              reason_code: 'partial_backend_outage',
              process: { state: 'running', pid: 42, uptime_seconds: 100 },
              backend_summary: {
                state: 'degraded',
                configured: 2,
                ready: 1,
                unavailable: 1,
                active_state: 'ready',
                bound_configured: 1,
                bound_ready: 1,
                bound_unavailable: 0,
              },
              backends: [
                { name: 'local_primary', state: 'unavailable', latency_ms: null },
                { name: 'nvidia_nim', state: 'ready', latency_ms: 21 },
              ],
              worker_slots: {
                model: { active: 0, limit: 2, available: 2, state: 'ready' },
                tool: { active: 0, limit: 4, available: 4, state: 'ready' },
                queue: { queued: 0, limit: 16, available: 16, state: 'ready' },
              },
              role_readiness: [
                {
                  role_id: 'coding/writer', capability: 'coding', backend: 'nvidia_nim', state: 'ready', reason_code: 'bound_backend_ready',
                  allowed_workers: ['kimi_code'], default_worker: 'kimi_code',
                  workers: [{
                    worker_ref: malformedWorkers ? 42 : 'kimi_code', adapter: 'cli_worker', worker_id: 'kimi_code',
                    state: 'ready', reason_code: 'worker_ready', backend: null, model_id: null,
                    effective_network_policy: 'allow_egress', requires_backend: true,
                  }],
                },
              ],
              builtin_adapters: {
                pi_worker: { state: 'degraded_fallback', available: false, fallback_enabled: true },
              },
              external_workers: [
                {
                  id: 'kimi_code',
                  enabled: true,
                  available: false,
                  network_policy: 'allow_egress',
                  state: 'auth_missing',
                  use_node_backend_proxy: true,
                  auth_hint: 'Run kimi login (leaked token sk-proj-1234567890abcdefghijklmnopqrstuvwxyz1234)',
                  ...(legacyWorker ? {} : {
                    inference_mode: malformedInferenceMode ? 'invalid_mode' : 'local_backend',
                    backend: 'local_primary',
                    model_id: 'qwen-local',
                    execution_verified_at: nowIso,
                    execution_verification_source: 'active_probe',
                    execution_verification_state: 'verified',
                  }),
                  env: { API_KEY: 'sk-proj-1234567890abcdefghijklmnopqrstuvwxyz1234' },
                  endpoint_url: 'http://private.invalid/v1',
                },
              ],
            },
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => peerServer!.listen(0, '127.0.0.1', () => resolve()));
      const addr = peerServer.address();
      assert.ok(addr && typeof addr === 'object');

      const fed = new NodeFederationManager(path.join(dir, 'nodes.yaml'), { localNodeId: 'hub-local' });
      await fed.saveNode({
        id: 'peer-p25',
        title: 'Peer P25',
        url: `http://127.0.0.1:${addr.port}`,
        token: 'peer-token',
        enabled: true,
        allow_private_http: true,
      });

      const probed = await fed.probeNode('peer-p25', { forceRefresh: true });
      assert.equal(probed.online, true);
      const wh = probed.info?.worker_health;
      assert.equal(wh?.backend_summary.active_state, 'ready');
      assert.equal(wh?.builtin_adapters?.pi_worker?.state, 'degraded_fallback');
      assert.equal(wh?.external_workers?.[0]?.state, 'auth_missing');
      assert.equal(wh?.external_workers?.[0]?.available, false);
      assert.ok(wh?.external_workers?.[0]?.auth_hint?.includes('Run kimi login'));
      assert.ok(!wh?.external_workers?.[0]?.auth_hint?.includes('sk-proj-1234567890'));
      assert.equal(wh?.external_workers?.[0]?.use_node_backend_proxy, true);
      assert.equal(wh?.external_workers?.[0]?.inference_mode, 'local_backend');
      assert.equal(wh?.external_workers?.[0]?.backend, 'local_primary');
      assert.equal(wh?.external_workers?.[0]?.model_id, 'qwen-local');
      assert.equal(wh?.external_workers?.[0]?.execution_verified_at, nowIso);
      assert.equal(wh?.external_workers?.[0]?.execution_verification_source, 'active_probe');
      assert.equal(wh?.external_workers?.[0]?.execution_verification_state, 'verified');
      assert.equal('env' in wh!.external_workers![0]!, false);
      assert.equal('endpoint_url' in wh!.external_workers![0]!, false);
      assert.equal(wh?.role_readiness[0]?.workers?.[0]?.worker_ref, 'kimi_code');
      assert.equal(wh?.role_readiness[0]?.workers?.[0]?.requires_backend, true);

      legacyWorker = true;
      const legacy = await fed.probeNode('peer-p25', { forceRefresh: true });
      assert.equal(legacy.info?.worker_health?.external_workers?.[0]?.inference_mode, undefined);
      assert.equal(legacy.info?.worker_health?.external_workers?.[0]?.backend, undefined);
      legacyWorker = false;

      malformedInferenceMode = true;
      const malformedMode = await fed.probeNode('peer-p25', { forceRefresh: true });
      assert.equal(malformedMode.healthTelemetryInvalid, true);
      assert.equal(malformedMode.info?.worker_health, undefined);
      malformedInferenceMode = false;

      malformedWorkers = true;
      const malformed = await fed.probeNode('peer-p25', { forceRefresh: true });
      assert.equal(malformed.online, true);
      assert.equal(malformed.healthTelemetryInvalid, true);
      assert.equal(malformed.info?.worker_health, undefined);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
