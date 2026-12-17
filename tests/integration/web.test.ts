import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { detectDeviceProfile } from '../../dispatcher/core/device-identity.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { InferenceBackend } from '../../dispatcher/core/types.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('Phase 2: Local Web observability dashboard', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-web-'));
  });

  afterEach(async () => {
    await web?.close();
    web = null;
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('refuses binding to non-loopback host without allowRemote', () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            userDataDir: tmpDir,
            runsDir: path.join(tmpDir, 'runs'),
            outputsDir: path.join(tmpDir, 'outputs'),
            conversationsDir: path.join(tmpDir, 'conversations'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            nodesFile: path.join(tmpDir, 'nodes.yaml'),
            gatewayFile: path.join(tmpDir, 'gateway.yaml'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );

    assert.throws(
      () => new KestrelDockWebServer(dispatcher!, { host: '0.0.0.0', port: 0 }),
      /non-loopback/i,
    );
  });

  it('serves dashboard HTML, REST APIs, artifact preview, cancel endpoint, and SSE stream', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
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
        latencyMs: 4,
        models: ['mock-qwen4'],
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
            userDataDir: tmpDir,
            runsDir: path.join(tmpDir, 'runs'),
            outputsDir: path.join(tmpDir, 'outputs'),
            conversationsDir: path.join(tmpDir, 'conversations'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            nodesFile: path.join(tmpDir, 'nodes.yaml'),
            gatewayFile: path.join(tmpDir, 'gateway.yaml'),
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
      },
    );

    await Promise.all([
      fsp.mkdir(path.join(tmpDir, 'runs'), { recursive: true }),
      fsp.mkdir(path.join(tmpDir, 'outputs'), { recursive: true }),
      fsp.mkdir(path.join(tmpDir, 'conversations'), { recursive: true }),
    ]);
    web = new KestrelDockWebServer(dispatcher, {
      host: '127.0.0.1',
      port: 0,
      sseIntervalMs: 200,
    });
    const { url } = await web.start();

    // Create a real completed deterministic task
    const task = await dispatcher.dispatchTask({
      role: 'tool_runner',
      task: 'Snapshot for web test',
      inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
      wait_seconds: 10,
    });
    assert.equal(task.status, 'succeeded');

    // 1. HTML dashboard (includes left rail, theme switch, bilingual ZH/EN, Nodes & Remote, Quick Dispatch, and valid JS)
    const htmlRes = await fetch(`${url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('KestrelDock'));
    assert.ok(html.includes('id="langSwitch"'));
    assert.ok(html.includes('id="themeSwitch"'));
    assert.ok(html.includes('id="navNodes"'));
    assert.ok(html.includes('id="navStorage"'));
    assert.ok(html.includes('id="storageView"'));
    assert.ok(html.includes('Run read-only duplicate audit'));
    assert.ok(html.includes('storage-growth-section'));
    assert.ok(html.includes('Storage growth trends'));
    assert.ok(html.includes('近 7 天净增长'));
    assert.ok(html.includes('近 30 天净增长'));
    assert.ok(html.includes('Capture today’s snapshot'));
    assert.ok(html.includes('采集今日快照'));
    assert.ok(html.includes('/api/storage/growth?days=7'));
    assert.ok(html.includes('/api/storage/growth?days=30'));
    assert.ok(html.includes('尚无每日快照'));
    assert.ok(html.includes('fetchStorageDuplicateAudit'));
    assert.ok(html.includes('id="dispatchDialog"'));
    assert.ok(html.includes('任务监控'));
    assert.ok(html.includes('Tasks Monitor'));
    assert.ok(html.includes('角色与分组'));
    assert.ok(html.includes('Roles & Groups'));
    assert.ok(html.includes('跨网与节点'));
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch?.[1], 'Main dashboard <script> block should exist');
    assert.doesNotThrow(() => new Function(scriptMatch![1]!));

    // 2. GET /api/status
    const stRes = await fetch(`${url}/api/status`);
    assert.equal(stRes.status, 200);
    const statusJson = (await stRes.json()) as {
      profile: string;
      device: { hostname: string; device_fingerprint: string };
      backends: Array<{ ok: boolean }>;
    };
    assert.equal(statusJson.profile, detectDeviceProfile());
    assert.ok(statusJson.device.hostname.length > 0);
    assert.equal(statusJson.device.device_fingerprint.length, 8);
    assert.equal(statusJson.backends[0]?.ok, true);

    // Storage endpoints are read-only and stay inside this test's isolated data root.
    const storageStatusRes = await fetch(url + '/api/storage/status');
    assert.equal(storageStatusRes.status, 200);
    const storageStatusJson = await storageStatusRes.json() as {
      roots: Record<string, { path?: string; files?: number; bytes?: number } | undefined>;
      dryRunByDefault: boolean;
      filesystem: {
        totalBytes: number;
        capacityUsedBytes: number;
        freeBytes: number;
        availableBytes: number;
        usedPercent: number;
        level: 'normal' | 'warning' | 'cleanup' | 'emergency';
        thresholds: { warningPercent: number; cleanupPercent: number; emergencyPercent: number };
      } | null;
    };
    assert.equal(storageStatusJson.dryRunByDefault, true);
    assert.ok(storageStatusJson.roots.runs?.path?.startsWith(tmpDir));
    assert.ok(storageStatusJson.filesystem);
    assert.ok(storageStatusJson.filesystem.totalBytes > 0);
    assert.ok(storageStatusJson.filesystem.availableBytes >= 0);
    assert.ok(storageStatusJson.filesystem.usedPercent >= 0 && storageStatusJson.filesystem.usedPercent <= 100);
    assert.deepEqual(storageStatusJson.filesystem.thresholds, {
      warningPercent: 70, cleanupPercent: 85, emergencyPercent: 92,
    });
    assert.ok(storageStatusJson.roots.outputs?.path?.startsWith(tmpDir));

    const storagePlanRes = await fetch(url + '/api/storage/plan');
    assert.equal(storagePlanRes.status, 200);
    const storagePlanJson = await storagePlanRes.json() as {
      candidateCount: number;
      candidateBytes: number;
    };
    assert.equal(storagePlanJson.candidateCount, 0);
    assert.equal(storagePlanJson.candidateBytes, 0);

    const fleetStatusRes = await fetch(url + '/api/storage/fleet/status');
    assert.equal(fleetStatusRes.status, 200);
    const fleetStatusJson = await fleetStatusRes.json() as {
      localNodeId: string;
      local: { roots: Record<string, { path?: string } | undefined> };
      nodes: unknown[];
    };
    assert.ok(fleetStatusJson.localNodeId.length > 0);
    assert.ok(fleetStatusJson.local.roots.runs?.path?.startsWith(tmpDir));
    assert.equal(fleetStatusJson.nodes.length, 0);

    const assetsRes = await fetch(url + '/api/assets?limit=2');
    assert.equal(assetsRes.status, 200);
    const assetsJson = await assetsRes.json() as {
      items: Array<{ runId: string; kind: string }>;
      total: number;
      summary: { runCount: number; assetCount: number };
      hasMore: boolean;
    };
    assert.ok(assetsJson.items.every((item) => typeof item.runId === 'string' && typeof item.kind === 'string'));
    assert.ok(assetsJson.summary.runCount >= 1);
    assert.ok(assetsJson.summary.assetCount >= assetsJson.items.length);

    const duplicateAuditRes = await fetch(url + '/api/assets/duplicates?limit=10');
    assert.equal(duplicateAuditRes.status, 200);
    const duplicateAuditJson = await duplicateAuditRes.json() as {
      scope: string;
      runCount: number;
      candidateFiles: number;
      duplicateGroupsTotal: number;
      independentDuplicateBytes: number;
    };
    assert.equal(duplicateAuditJson.scope, 'registered_artifacts_and_output_mirrors');
    assert.ok(duplicateAuditJson.runCount >= 1);
    assert.ok(duplicateAuditJson.candidateFiles >= 0);
    assert.ok(duplicateAuditJson.duplicateGroupsTotal >= 0);
    assert.ok(duplicateAuditJson.independentDuplicateBytes >= 0);
    const invalidDuplicateLimitRes = await fetch(url + '/api/assets/duplicates?limit=0');
    assert.equal(invalidDuplicateLimitRes.status, 400);

    const assetsVerifyRes = await fetch(url + '/api/assets/verify?runId=' + encodeURIComponent(task.run_id) + '&limit=1');
    assert.equal(assetsVerifyRes.status, 200);
    const assetsVerifyJson = await assetsVerifyRes.json() as {
      checked: number;
      totalFiles: number;
      limit: number;
      hasMore: boolean;
    };
    assert.equal(assetsVerifyJson.limit, 1);
    assert.ok(assetsVerifyJson.checked <= 1);
    assert.ok(assetsVerifyJson.totalFiles >= assetsVerifyJson.checked);

    const artifactVerifyRes = await fetch(
      url + '/api/assets/verify?runId=' + encodeURIComponent(task.run_id) + '&kind=artifact&limit=10',
    );
    assert.equal(artifactVerifyRes.status, 200);
    const artifactVerifyJson = await artifactVerifyRes.json() as {
      items: Array<{ kind: string }>;
    };
    assert.ok(artifactVerifyJson.items.every((item) => item.kind === 'artifact'));

    const badKindVerifyRes = await fetch(url + '/api/assets/verify?kind=invalid');
    assert.equal(badKindVerifyRes.status, 400);

    const badAssetsVerifyRes = await fetch(url + '/api/assets/verify?limit=0');
    assert.equal(badAssetsVerifyRes.status, 400);

    const fleetPlanRes = await fetch(url + '/api/storage/fleet/plan');
    assert.equal(fleetPlanRes.status, 200);
    const fleetPlanJson = await fleetPlanRes.json() as {
      local: { candidateCount: number };
      nodes: unknown[];
    };
    assert.equal(fleetPlanJson.local.candidateCount, 0);
    assert.equal(fleetPlanJson.nodes.length, 0);

    // 3. GET /api/tasks & /api/tasks/:runId
    const listRes = await fetch(`${url}/api/tasks`);
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { tasks: Array<{ run_id: string }> };
    assert.ok(listJson.tasks.some((t) => t.run_id === task.run_id));

    const detailRes = await fetch(`${url}/api/tasks/${task.run_id}`);
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as {
      task: { run_id: string };
      events: unknown[];
    };
    assert.equal(detailJson.task.run_id, task.run_id);
    assert.ok(detailJson.events.length >= 2);

    // 4. GET /api/tasks/:runId/artifacts/repo-snapshot.md + binary download endpoint
    const artRes = await fetch(`${url}/api/tasks/${task.run_id}/artifacts/repo-snapshot.md`);
    assert.equal(artRes.status, 200);
    const artJson = (await artRes.json()) as { content: string };
    assert.ok(artJson.content.includes('README.md'));

    const dlRes = await fetch(`${url}/api/tasks/${task.run_id}/artifacts/repo-snapshot.md/download`);
    assert.equal(dlRes.status, 200);
    assert.ok((dlRes.headers.get('content-disposition') ?? '').includes('attachment'));
    assert.ok((await dlRes.text()).includes('README.md'));

    // 4b. Remote Gateway pairing, Nodes CRUD, and Quick Dispatch APIs
    const gwRes = await fetch(`${url}/api/gateway`);
    assert.equal(gwRes.status, 200);
    const gwJson = (await gwRes.json()) as {
      node_id: string;
      has_master_token: boolean;
      device: { device_fingerprint: string };
      oauth_clients: unknown[];
    };
    assert.ok(gwJson.node_id.length > 0);
    assert.equal(gwJson.has_master_token, true);
    assert.equal(gwJson.device.device_fingerprint.length, 8);
    assert.ok(Array.isArray(gwJson.oauth_clients));

    // OAuth Client ID & Secret Web API CRUD
    const createClientRes = await fetch(`${url}/api/gateway/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'web-gemini', read_only: false }),
    });
    assert.equal(createClientRes.status, 201);
    const createdClient = (await createClientRes.json()) as { client_id: string; client_secret: string };
    assert.ok(createdClient.client_id.startsWith('kdk_web-gemini_'));
    assert.ok(createdClient.client_secret.startsWith('kdk_sec_'));

    const delClientRes = await fetch(
      `${url}/api/gateway/clients/${encodeURIComponent(createdClient.client_id)}`,
      { method: 'DELETE' },
    );
    assert.equal(delClientRes.status, 200);

    const pairRes = await fetch(`${url}/api/gateway/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ read_only: true }),
    });
    assert.equal(pairRes.status, 200);
    const pairJson = (await pairRes.json()) as { code: string; read_only: boolean };
    assert.match(pairJson.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(pairJson.read_only, true);

    const putNodeRes = await fetch(`${url}/api/nodes/test-peer`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Test Peer',
        url: 'https://test-peer.tailxxxx.ts.net',
        trust_zone: 'private_lan',
        priority: 5,
      }),
    });
    assert.equal(putNodeRes.status, 200);

    const nodesListRes = await fetch(`${url}/api/nodes`);
    assert.equal(nodesListRes.status, 200);
    const nodesListJson = (await nodesListRes.json()) as { nodes: Array<{ id: string }> };
    assert.ok(nodesListJson.nodes.some((n) => n.id === 'test-peer'));

    const delNodeRes = await fetch(`${url}/api/nodes/test-peer`, { method: 'DELETE' });
    assert.equal(delNodeRes.status, 200);

    const dispRes = await fetch(`${url}/api/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'tool_runner',
        task: 'Quick dispatch test',
        inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
        wait_seconds: 5,
      }),
    });
    assert.equal(dispRes.status, 201);
    const dispJson = (await dispRes.json()) as { task: { status: string } };
    assert.equal(dispJson.task.status, 'succeeded');

    // 5. POST /api/tasks/:runId/cancel on a queued task
    store.createTask({
      runId: 'run_web_cancel_1',
      batchId: null,
      role: 'scout',
      task: 'Queued placeholder',
      requestJson: '{}',
      affinityKey: 'base:scout:live',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 60,
      sourceWorkspace: PROJECT_ROOT,
    });
    const cancelRes = await fetch(`${url}/api/tasks/run_web_cancel_1/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    const cancelJson = (await cancelRes.json()) as { task: { status: string } };
    assert.equal(cancelJson.task.status, 'cancelled');

    // 6. SSE /api/stream delivers initial snapshot event
    const sseController = new AbortController();
    const sseRes = await fetch(`${url}/api/stream`, { signal: sseController.signal });
    assert.equal(sseRes.status, 200);
    assert.ok((sseRes.headers.get('content-type') ?? '').includes('text/event-stream'));
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let received = '';
    for (let i = 0; i < 6; i++) {
      const { value, done } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
      if (received.includes('event: snapshot')) break;
    }
    sseController.abort();
    assert.ok(received.includes('event: snapshot'));
  });

  it('serves storage growth and snapshot APIs backed by StorageSnapshotStore', async () => {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            userDataDir: tmpDir,
            runsDir: path.join(tmpDir, 'runs'),
            outputsDir: path.join(tmpDir, 'outputs'),
            conversationsDir: path.join(tmpDir, 'conversations'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            nodesFile: path.join(tmpDir, 'nodes.yaml'),
            gatewayFile: path.join(tmpDir, 'gateway.yaml'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
        },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );
    await Promise.all([
      fsp.mkdir(path.join(tmpDir, 'runs'), { recursive: true }),
      fsp.mkdir(path.join(tmpDir, 'outputs'), { recursive: true }),
      fsp.mkdir(path.join(tmpDir, 'conversations'), { recursive: true }),
    ]);
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
    const { url } = await web.start();

    // 1. GET /api/storage/growth with no history: explicit empty status, no writes.
    const emptyRes = await fetch(url + '/api/storage/growth');
    assert.equal(emptyRes.status, 200);
    const emptyJson = await emptyRes.json() as {
      status: string;
      days: number;
      points: unknown[];
    };
    assert.equal(emptyJson.status, 'empty');
    assert.equal(emptyJson.days, 30);
    assert.deepEqual(emptyJson.points, []);
    // The GET must not write a snapshot file.
    await assert.rejects(() => fsp.access(path.join(tmpDir, 'storage-snapshots.jsonl')));

    // 2. Invalid days values are rejected with 400 JSON.
    for (const bad of ['0', '366', 'abc', '1.5', '-5']) {
      const badRes = await fetch(url + '/api/storage/growth?days=' + encodeURIComponent(bad));
      assert.equal(badRes.status, 400, 'days=' + bad + ' should be rejected');
      const badJson = await badRes.json() as { error: unknown };
      assert.ok(badJson.error);
    }

    // 3. POST /api/storage/snapshot captures today's snapshot.
    const postRes = await fetch(url + '/api/storage/snapshot', { method: 'POST' });
    assert.equal(postRes.status, 201);
    const postJson = await postRes.json() as {
      written: boolean;
      snapshot: {
        localDate: string;
        nodeId: string;
        capturedAt: string;
        totals: { files: number; bytes: number };
      };
    };
    assert.equal(postJson.written, true);
    assert.equal(postJson.snapshot.localDate, new Date().toLocaleDateString('sv-SE'));
    assert.equal(postJson.snapshot.nodeId, dispatcher.nodeFederation.localNodeId);
    assert.ok(postJson.snapshot.totals.bytes >= 0);

    // 4. Repeated POST on the same day is idempotent: no new record, written=false.
    const dupRes = await fetch(url + '/api/storage/snapshot', { method: 'POST' });
    assert.equal(dupRes.status, 200);
    const dupJson = await dupRes.json() as { written: boolean; snapshot: { capturedAt: string } };
    assert.equal(dupJson.written, false);
    assert.equal(dupJson.snapshot.capturedAt, postJson.snapshot.capturedAt);
    const lines = (await fsp.readFile(path.join(tmpDir, 'storage-snapshots.jsonl'), 'utf8'))
      .split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 1);

    // 5. GET /api/storage/growth now returns the real snapshot.
    const growthRes = await fetch(url + '/api/storage/growth?days=7');
    assert.equal(growthRes.status, 200);
    const growthJson = await growthRes.json() as {
      status: string;
      days: number;
      points: Array<{ localDate: string; totalBytes: number; deltaBytes: number | null }>;
    };
    assert.equal(growthJson.status, 'ok');
    assert.equal(growthJson.days, 7);
    assert.equal(growthJson.points.length, 1);
    assert.equal(growthJson.points[0]?.localDate, postJson.snapshot.localDate);
    assert.equal(growthJson.points[0]?.totalBytes, postJson.snapshot.totals.bytes);
    assert.equal(growthJson.points[0]?.deltaBytes, null);
  });
});
