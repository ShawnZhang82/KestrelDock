import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { PiWorkerAdapter } from '../../dispatcher/adapters/pi-worker.js';
import {
  LoopbackModelProxy,
  ModelProber,
  OpenAICompatBackend,
  ResilientBackendRouter,
} from '../../dispatcher/backends/index.js';
import { normalizeBackendForRuntime } from '../../dispatcher/core/backend-store.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import type { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { GatewayAuthStore } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { BackendConfig, RoleDefinition } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { createRuntimeDispatcher } from '../../dispatcher/runtime.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import { renderDashboardHtml } from '../../dispatcher/web/ui.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('P22.3–P22.5 Active/Passive Model Prober, Loopback Proxy for pi_worker, and Dashboard API', () => {
  let tmpDir = '';
  const httpServers: http.Server[] = [];
  const proxies: LoopbackModelProxy[] = [];
  const webServers: KestrelDockWebServer[] = [];
  const dispatchers: KestrelDockDispatcher[] = [];

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p22-int-'));
  });

  afterEach(async () => {
    for (const w of webServers.reverse()) await w.close().catch(() => {});
    webServers.length = 0;
    for (const d of dispatchers.reverse()) {
      try { d.shutdown(); } catch {}
    }
    dispatchers.length = 0;
    for (const p of proxies.reverse()) await p.close().catch(() => {});
    proxies.length = 0;
    for (const s of httpServers.reverse()) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    httpServers.length = 0;
    if (tmpDir) await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  async function startMockCloudServer() {
    const hits: Array<{ path: string; auth: string; model?: string; hasTools: boolean }> = [];
    let nimKey1Calls = 0;

    const srv = http.createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?', 1)[0] ?? '/';
      if (req.method === 'GET' && urlPath === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { id: 'qwen/qwen3-coder' },
              { id: 'meta/llama-no-tools' },
              { id: 'disabled/heavy-model' },
            ],
          }),
        );
        return;
      }

      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          model?: string;
          tools?: unknown[];
        };
        const auth = String(req.headers['authorization'] ?? '');
        const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
        hits.push({ path: urlPath, auth, model: body.model, hasTools });

        if (auth === 'Bearer nvapi-rate-limited-1') {
          nimKey1Calls += 1;
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
          res.end(JSON.stringify({ error: { message: '429 rate limited on key 1' } }));
          return;
        }
        if (body.model === 'meta/llama-no-tools' && hasTools) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Model does not support tools / function calling' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: body.model ?? 'qwen/qwen3-coder',
            choices: [
              {
                finish_reason: 'stop',
                message: { content: `OK from ${body.model} via ${auth.slice(-6)}` },
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 },
          }),
        );
      });
    });
    httpServers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as AddressInfo).port;
    return { baseUrl: `http://127.0.0.1:${port}/v1`, hits, getNimKey1Calls: () => nimKey1Calls };
  }

  it('probes only enabled models, detects supports_tools, and skips active probes when recently used', async () => {
    const mock = await startMockCloudServer();
    const cfg: BackendConfig = normalizeBackendForRuntime({
      driver: 'openai_compat',
      base_url: mock.baseUrl,
      health_check: '/v1/models',
      api_key: 'nvapi-good-key-2',
      is_local: false,
      models: [
        { id: 'qwen/qwen3-coder', enabled: true, priority: 10 },
        { id: 'meta/llama-no-tools', enabled: true, priority: 20 },
        { id: 'disabled/heavy-model', enabled: false, priority: 30 },
      ],
      probe: {
        enabled: true,
        interval_seconds: 600,
        skip_if_recently_used_sec: 300,
        check_tool_calling: true,
        timeout_ms: 5000,
      },
      capabilities: {
        continuous_batching: true,
        prefix_cache: 'none',
        dynamic_lora: false,
        native_grammar: false,
      },
    });

    const backend = new OpenAICompatBackend('nvidia_nim', cfg);
    const router = new ResilientBackendRouter();
    router.syncConfiguration({
      backends: new Map([['nvidia_nim', backend]]),
      backendConfigs: { nvidia_nim: cfg },
      capabilityBindings: {},
    });
    const prober = new ModelProber(router);

    const summary1 = await prober.probeBackendModels('nvidia_nim', { force: true, checkTools: true });
    assert.equal(summary1.probed, 2);
    assert.equal(summary1.skipped_disabled, 1);

    const qwenSnap = summary1.results.find((r) => r.model_id === 'qwen/qwen3-coder');
    const llamaSnap = summary1.results.find((r) => r.model_id === 'meta/llama-no-tools');
    assert.equal(qwenSnap?.status, 'healthy');
    assert.equal(qwenSnap?.supports_tools, true);
    assert.equal(llamaSnap?.status, 'healthy');
    assert.equal(llamaSnap?.supports_tools, false);
    assert.equal(mock.hits.some((h) => h.model === 'disabled/heavy-model'), false);

    // Non-forced probe right after success skips all enabled models (zero extra HTTP calls!)
    const hitsBefore = mock.hits.length;
    const summary2 = await prober.probeBackendModels('nvidia_nim', { force: false });
    assert.equal(summary2.probed, 0);
    assert.equal(summary2.skipped_recent, 2);
    assert.equal(mock.hits.length, hitsBefore);
  });

  it('routes pi_worker through LoopbackModelProxy with zero real API keys on disk and transparent mid-run failover', async () => {
    const mock = await startMockCloudServer();
    const cfg: BackendConfig = normalizeBackendForRuntime({
      driver: 'openai_compat',
      base_url: mock.baseUrl,
      health_check: '/v1/models',
      api_key: '',
      is_local: false,
      key_strategy: 'failover',
      api_keys: [
        { id: 'k1', api_key: 'nvapi-rate-limited-1', enabled: true },
        { id: 'k2', api_key: 'nvapi-real-secret-key-2', enabled: true },
      ],
      capabilities: {
        continuous_batching: true,
        prefix_cache: 'none',
        dynamic_lora: false,
        native_grammar: false,
      },
    });

    const router = new ResilientBackendRouter();
    router.syncConfiguration({
      backends: new Map([['nvidia_nim', new OpenAICompatBackend('nvidia_nim', cfg)]]),
      backendConfigs: { nvidia_nim: cfg },
      capabilityBindings: {
        coding_fast: {
          capability: 'coding_fast',
          backend: 'nvidia_nim',
          model_id: 'qwen/qwen3-coder',
          adapter: null,
          reasoning_mode: 'off',
          max_context_tokens: 32768,
          max_output_tokens: 2048,
        },
      },
    });

    const proxy = new LoopbackModelProxy();
    proxies.push(proxy);
    const port = await proxy.ensureStarted();

    // Verify unauthorized request to loopback proxy is rejected with 401
    const unauthRes = await fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(unauthRes.status, 401);

    // Create a fake `pi` executable that reads the generated models.json, verifies no real cloud key
    // is present, calls the injected loopback proxy with stream=true, and emits pi JSON output.
    const fakePiPath = path.join(tmpDir, 'fake-pi.mjs');
    await fsp.writeFile(
      fakePiPath,
      `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';

const agentDir = process.env.PI_CODING_AGENT_DIR;
const modelsRaw = fs.readFileSync(path.join(agentDir, 'models.json'), 'utf8');
if (modelsRaw.includes('nvapi-real-secret-key-2') || modelsRaw.includes('nvapi-rate-limited-1')) {
  console.error('SECURITY VIOLATION: real cloud API key found in models.json');
  process.exit(99);
}
const models = JSON.parse(modelsRaw);
const prov = models.providers.kestreldock;
if (!prov.baseUrl.startsWith('http://127.0.0.1:')) {
  console.error('Expected loopback proxy baseUrl, got: ' + prov.baseUrl);
  process.exit(98);
}

const resp = await fetch(prov.baseUrl + '/chat/completions', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + prov.apiKey,
  },
  body: JSON.stringify({
    model: prov.models[0].id,
    stream: true,
    messages: [{ role: 'user', content: 'hello from fake pi' }],
  }),
});
if (!resp.ok) {
  console.error('Proxy returned HTTP ' + resp.status + ': ' + await resp.text());
  process.exit(97);
}
const sseText = await resp.text();
let content = '';
for (const line of sseText.split('\\n')) {
  if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
  const chunk = JSON.parse(line.slice(6));
  const delta = chunk.choices?.[0]?.delta?.content;
  if (delta) content += delta;
}
console.log(JSON.stringify({ type: 'turn_start' }));
console.log(JSON.stringify({
  type: 'message_end',
  message: {
    role: 'assistant',
    content: [{ type: 'text', text: 'PI_PROXY_RESULT:' + content }],
    usage: { input: 20, output: 6, totalTokens: 26 },
  },
}));
`,
      { mode: 0o755 },
    );

    const runDir = path.join(tmpDir, 'runs', 'run_pi_proxy_01');
    const wsDir = path.join(tmpDir, 'ws');
    await fsp.mkdir(runDir, { recursive: true });
    await fsp.mkdir(wsDir, { recursive: true });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const piAdapter = new PiWorkerAdapter(store, { piBinary: fakePiPath });

    const observedEvents: Array<Record<string, unknown>> = [];
    const routedBackend = router.createRoutedBackend({
      capabilityName: 'coding_fast',
      dataPolicy: 'cloud_allowed',
    });

    const role = {
      id: 'coding/scout',
      name: 'scout',
      group: 'coding',
      adapter: 'pi_worker',
      capability: 'coding_fast',
      data_policy: 'cloud_allowed',
      write_access: 'none',
      sandbox_profile: 'readonly_local_only',
      tools: ['read'],
      max_turns: 4,
      soulContent: 'You are a test scout.',
      skillContents: [],
      enabled: true,
      groupEnabled: true,
      source: 'builtin',
    } as unknown as RoleDefinition;

    const output = await piAdapter.execute({
      runId: 'run_pi_proxy_01',
      role,
      request: { role: 'coding/scout', task: 'Inspect via loopback proxy' },
      workspace: {
        workdir: wsDir,
        sourcePath: wsDir,
        baseRevision: 'HEAD',
        isDirty: false,
        isIsolatedWorktree: false,
        cleanup: async () => {},
      },
      runDir,
      artifactsDir: path.join(runDir, 'artifacts'),
      prePipelineArtifacts: [],
      prePipelineSummaryText: '',
      backend: routedBackend,
      capability: {
        capability: 'coding_fast',
        backend: 'nvidia_nim',
        model_id: 'qwen/qwen3-coder',
        adapter: null,
        reasoning_mode: 'off',
        max_context_tokens: 32768,
        max_output_tokens: 2048,
      },
      loopbackProxy: proxy,
      platform: createGenericPlatformProvider(),
      structuredOutputMode: 'extract_markdown',
      resultSchema: {},
      timeoutMs: 15_000,
      signal: new AbortController().signal,
      onPid: () => {},
      onEvent: (ev) => observedEvents.push(ev),
    });

    // Verify pi succeeded after transparent 429 failover from k1 -> k2!
    assert.match(output.rawText, /PI_PROXY_RESULT:OK from qwen\/qwen3-coder/);
    assert.ok(
      observedEvents.some((e) => e['type'] === 'backend_failover' && e['from_key_id'] === 'k1' && e['to_key_id'] === 'k2'),
      'Expected backend_failover event when k1 returned 429 and proxy switched to k2',
    );
    // Double-check models.json on disk never contained real cloud keys
    const diskModels = fs.readFileSync(path.join(runDir, 'pi-agent', 'models.json'), 'utf8');
    assert.equal(diskModels.includes('nvapi-real-secret-key-2'), false);
    assert.equal(diskModels.includes('nvapi-rate-limited-1'), false);
    store.close();
  });

  it('exposes platform-operator-only multi-key, model toggle, probe, and fallback REST APIs and valid Dashboard JS', async () => {
    const mock = await startMockCloudServer();
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const dir = path.join(tmpDir, 'web-p22');
    const dispatcher = createRuntimeDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            userDataDir: dir,
            runsDir: path.join(dir, 'runs'),
            workspacesDir: path.join(dir, 'workspaces'),
            userRolesDir: path.join(dir, 'user-roles'),
            customToolsDir: path.join(dir, 'custom-tools'),
            backendsFile: path.join(dir, 'backends.yaml'),
            mcpServersFile: path.join(dir, 'mcp_servers.yaml'),
            workersFile: path.join(dir, 'workers.yaml'),
            nodesFile: path.join(dir, 'nodes.yaml'),
            gatewayFile: path.join(dir, 'gateway.yaml'),
            sqliteDb: path.join(dir, 'state.sqlite'),
          },
        },
      },
    );
    await dispatcher.init();
    dispatchers.push(dispatcher);

    const authStore = new GatewayAuthStore(path.join(dir, 'gateway.yaml'));
    authStore.ensureInitialized({ nodeId: 'hub-p22' });
    const masterToken = authStore.getEffectiveMasterToken();
    const tenantClient = authStore.createOAuthClient({ name: 'tenant-p22', tenantId: 'team-p22' });
    const tenantToken = authStore.issueAccessToken({ clientId: tenantClient.client_id, readOnly: false }).access_token;

    const web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote: true });
    webServers.push(web);
    const { url } = await web.start();

    // 1. Save multi-key backend with models & probe config
    const saveRes = await fetch(`${url}/api/backends/nvidia_nim`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${masterToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        driver: 'openai_compat',
        base_url: mock.baseUrl,
        is_local: false,
        key_strategy: 'round_robin',
        api_keys: [
          { id: 'k1', api_key: 'nvapi-good-key-1', enabled: true },
          { id: 'k2', api_key: 'nvapi-good-key-2', enabled: true },
        ],
        models: [
          { id: 'qwen/qwen3-coder', enabled: true, priority: 10 },
          { id: 'disabled/heavy-model', enabled: false, priority: 20 },
        ],
      }),
    });
    assert.equal(saveRes.status, 200);
    const saveJson = (await saveRes.json()) as { backend: { api_keys: Array<{ id: string; api_key_masked: string }> } };
    assert.equal(saveJson.backend.api_keys.length, 2);
    assert.equal(JSON.stringify(saveJson).includes('nvapi-good-key-1'), false, 'API keys must always be masked');

    // 2. Toggle model enabled via PATCH
    const toggleRes = await fetch(`${url}/api/backends/nvidia_nim/models/${encodeURIComponent('meta/llama-no-tools')}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${masterToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(toggleRes.status, 200);

    // 3. Probe enabled models via POST /api/backends/:name/models/probe
    const probeRes = await fetch(`${url}/api/backends/nvidia_nim/models/probe`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${masterToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: true, check_tools: true }),
    });
    assert.equal(probeRes.status, 200);
    const probeJson = (await probeRes.json()) as { summary: { probed: number; skipped_disabled: number } };
    assert.equal(probeJson.summary.probed, 2);
    assert.equal(probeJson.summary.skipped_disabled, 1);

    // 4. Save capability binding with fallback chain
    const cfgRes = await fetch(`${url}/api/backends/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${masterToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allow_cloud_for_builtin_roles: true,
        capability_bindings: {
          coding_fast: {
            backend: 'nvidia_nim',
            model_id: 'qwen/qwen3-coder',
            fallbacks: [{ backend: 'nvidia_nim', model_id: 'meta/llama-no-tools' }],
          },
        },
      }),
    });
    assert.equal(cfgRes.status, 200);

    // 5. GET /api/backends/health returns key & model health snapshots
    const healthRes = await fetch(`${url}/api/backends/health?backend=nvidia_nim`, {
      headers: { Authorization: `Bearer ${masterToken}` },
    });
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { keys: unknown[]; models: unknown[] };
    assert.equal(healthJson.keys.length, 2);
    assert.ok(healthJson.models.length >= 3);

    // 6. Non-platform tenant token is rejected (403) on /api/backends/health and /probe
    const tenantHealth = await fetch(`${url}/api/backends/health`, {
      headers: { Authorization: `Bearer ${tenantToken}` },
    });
    assert.equal(tenantHealth.status, 403);
    const tenantProbe = await fetch(`${url}/api/backends/nvidia_nim/models/probe`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tenantToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(tenantProbe.status, 403);

    // 7. Rendered Dashboard HTML inline JS compiles cleanly
    const html = renderDashboardHtml();
    assert.match(html, /nvidia_nim/);
    assert.match(html, /beKeyStrategy/);
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.ok(scriptMatches.length > 0);
    for (const m of scriptMatches) {
      assert.doesNotThrow(() => new Function(m[1]!), 'Dashboard inline JS must have valid syntax');
    }
  });
});
