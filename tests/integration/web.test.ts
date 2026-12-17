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
    assert.ok(html.includes('storage-forecast-card'));
    assert.ok(html.includes('Fleet managed-data forecast'));
    assert.ok(html.includes('storage-alert-panel'));
    assert.ok(html.includes('Capacity alerts &amp; recovery') || html.includes('Capacity alerts & recovery'));
    assert.ok(html.includes('storage-fleet-table'));
    assert.ok(html.includes('Runtime health:'));
    assert.ok(html.includes('Heartbeat:'));
    assert.ok(html.includes('Fleet capacity &amp; scheduling eligibility') || html.includes('Fleet capacity & scheduling eligibility'));
    assert.ok(html.includes('集群节点容量与调度资格'));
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
    assert.ok(html.includes('queueFairnessPanel'));
    assert.ok(html.includes('scalingRecommendationsPanel'));
    assert.ok(html.includes('Worker scaling recommendations'));
    assert.ok(html.includes('仅提供建议'));
    assert.ok(html.includes('Evidence:'));
    assert.ok(html.includes('证据：'));
    assert.ok(html.includes('Queue fairness'));
    assert.ok(html.includes('队列公平调度'));
    assert.ok(html.includes('priority_then_role_round_robin'));
    assert.ok(html.includes('角色与分组'));
    assert.ok(html.includes('Roles & Groups'));
    assert.ok(html.includes('Trusted Queue Priority'));
    assert.ok(html.includes('单节点角色并发上限'));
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
      scheduler: {
        fairnessPolicy: string;
        maxStarvationMs: number;
        roleQueues: Array<{ roleKey: string; priority: number; active: number; queued: number; concurrencyLimit: number | null }>;
      };
    };
    assert.equal(statusJson.profile, detectDeviceProfile());
    assert.ok(statusJson.device.hostname.length > 0);
    assert.equal(statusJson.device.device_fingerprint.length, 8);
    assert.equal(statusJson.backends[0]?.ok, true);
    assert.equal(statusJson.scheduler.fairnessPolicy, 'priority_then_role_round_robin');
    assert.ok(statusJson.scheduler.maxStarvationMs > 0);
    assert.ok(Array.isArray(statusJson.scheduler.roleQueues));
    const scalingRes = await fetch(url + '/api/scaling/recommendations');
    assert.equal(scalingRes.status, 200);
    const scalingJson = await scalingRes.json() as {
      schema_version: number;
      policy: { advisory_only: boolean; manual_provisioning_required: boolean; minimum_samples: number; minimum_window_ms: number };
      coverage: { nodes: Array<{ node_id: string; sample_count: number; quality: string }> };
      recommendations: Array<{ manual_only: boolean }>;
    };
    assert.equal(scalingJson.schema_version, 1);
    assert.equal(scalingJson.policy.advisory_only, true);
    assert.equal(scalingJson.policy.manual_provisioning_required, true);
    assert.equal(scalingJson.policy.minimum_samples, 3);
    assert.equal(scalingJson.policy.minimum_window_ms, 120_000);
    assert.equal(scalingJson.coverage.nodes.length, 1);
    assert.ok(scalingJson.coverage.nodes.some((node) => node.sample_count === 1 && node.quality === 'insufficient'));
    assert.ok(scalingJson.recommendations.every((recommendation) => recommendation.manual_only));
    const groupsRes = await fetch(url + '/api/groups');
    assert.equal(groupsRes.status, 200);
    const groupsJson = await groupsRes.json() as { groups: Array<{ roles: Array<{ queue_priority: number; max_concurrent_tasks: number | null; permission_tier: string }> }> };
    const listedRoles = groupsJson.groups.flatMap((group) => group.roles);
    assert.ok(listedRoles.length > 0);
    assert.ok(listedRoles.every((role) => ['read', 'write', 'execute', 'deploy', 'admin'].includes(role.permission_tier)));
    assert.ok(listedRoles.every((role) => Number.isInteger(role.queue_priority)));
    assert.ok(listedRoles.every((role) => role.max_concurrent_tasks === null
      || (Number.isInteger(role.max_concurrent_tasks) && role.max_concurrent_tasks >= 1 && role.max_concurrent_tasks <= 64)));
    const groupCreateRes = await fetch(`${url}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'fair_queue_test', title: 'Fair Queue Test', description: 'Test trusted role queue policies' }),
    });
    assert.equal(groupCreateRes.status, 201);
    const roleCreateRes = await fetch(`${url}/api/roles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        group: 'fair_queue_test', name: 'priority_worker', description: 'Role queue policy round trip',
        enabled: true, adapter: 'tool_worker', capability: null, data_policy: 'local_only',
        sandbox_profile: 'readonly_local_only', write_access: 'artifacts_only', tools: ['read', 'repo_snapshot'],
        mcp_tools: [], timeout_seconds: 120, max_turns: 1, queue_priority: 7,
        max_concurrent_tasks: 1, permission_tier: 'write', soulContent: '# Priority worker',
      }),
    });
    assert.equal(roleCreateRes.status, 201);
    const roleCreateJson = await roleCreateRes.json() as { role: { queue_priority: number; max_concurrent_tasks: number | null; permission_tier: string } };
    assert.equal(roleCreateJson.role.queue_priority, 7);
    assert.equal(roleCreateJson.role.max_concurrent_tasks, 1);
    assert.equal(roleCreateJson.role.permission_tier, 'write');

    const roleUpdateRes = await fetch(`${url}/api/roles/fair_queue_test/priority_worker`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ queue_priority: -4, max_concurrent_tasks: 2, permission_tier: 'execute', soulContent: '# Updated priority worker' }),
    });
    assert.equal(roleUpdateRes.status, 200);
    const roleUpdateJson = await roleUpdateRes.json() as { role: { queue_priority: number; max_concurrent_tasks: number | null; permission_tier: string } };
    assert.equal(roleUpdateJson.role.queue_priority, -4);
    assert.equal(roleUpdateJson.role.max_concurrent_tasks, 2);
    assert.equal(roleUpdateJson.role.permission_tier, 'execute');

    // Older API clients that omit permission_tier must preserve the existing operator grant.
    const legacyRoleUpdateRes = await fetch(`${url}/api/roles/fair_queue_test/priority_worker`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ queue_priority: -3, soulContent: '# Legacy client update' }),
    });
    assert.equal(legacyRoleUpdateRes.status, 200);
    const legacyRoleUpdateJson = await legacyRoleUpdateRes.json() as { role: { permission_tier: string } };
    assert.equal(legacyRoleUpdateJson.role.permission_tier, 'execute');

    const groupsAfterRoleSave = await fetch(`${url}/api/groups`);
    assert.equal(groupsAfterRoleSave.status, 200);
    const groupsAfterRoleJson = await groupsAfterRoleSave.json() as { groups: Array<{ id: string; roles: Array<{ id: string; queue_priority: number; max_concurrent_tasks: number | null; permission_tier: string }> }> };
    const persistedPolicyRole = groupsAfterRoleJson.groups.find((group) => group.id === 'fair_queue_test')?.roles
      .find((role) => role.id === 'fair_queue_test/priority_worker');
    assert.ok(persistedPolicyRole);
    assert.equal(persistedPolicyRole.queue_priority, -3);
    assert.equal(persistedPolicyRole.max_concurrent_tasks, 2);
    assert.equal(persistedPolicyRole.permission_tier, 'execute');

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
      local: { roots: Record<string, { path?: string } | undefined>; filesystem: { sampledAt: string } | null };
      localStorageCapacity: {
        state: 'ok' | 'unavailable'; total_bytes: number | null; available_bytes: number | null;
        used_percent: number | null; pressure_level: string | null; sampled_at: string | null;
      } | null;
      localScheduling: { state: 'eligible' | 'limited' | 'blocked' | 'unknown'; reasonCode: string; reason: string };
      localHealth: { state: string; reason_code: string; heartbeat_state: string };
      localWorkerHealth: { schema_version: number; state: string; backend_summary: { state: string }; role_readiness: unknown[] } | null;
      nodes: Array<{
        nodeId: string; online: boolean; storageCapacity: unknown;
        scheduling: { state: string; reasonCode: string; reason: string };
      }>;
    };
    assert.ok(fleetStatusJson.localNodeId.length > 0);
    assert.ok(fleetStatusJson.local.roots.runs?.path?.startsWith(tmpDir));
    assert.ok(fleetStatusJson.local.filesystem?.sampledAt);
    assert.equal(fleetStatusJson.localStorageCapacity?.state, 'ok');
    assert.ok((fleetStatusJson.localStorageCapacity?.total_bytes ?? 0) > 0);
    assert.ok((fleetStatusJson.localStorageCapacity?.available_bytes ?? -1) >= 0);
    assert.ok(fleetStatusJson.localStorageCapacity?.sampled_at);
    assert.equal(fleetStatusJson.localScheduling.state, 'eligible');
    assert.equal(fleetStatusJson.localScheduling.reasonCode, 'capacity_ok');
    assert.equal(fleetStatusJson.localHealth.state, 'ready');
    assert.equal(fleetStatusJson.localWorkerHealth?.schema_version, 1);
    assert.ok(Array.isArray(fleetStatusJson.localWorkerHealth?.role_readiness));
    assert.equal(fleetStatusJson.nodes.length, 0);

    const fleetAlertsRes = await fetch(url + '/api/storage/fleet/alerts', { method: 'POST' });
    assert.equal(fleetAlertsRes.status, 200);
    const fleetAlertsJson = await fleetAlertsRes.json() as {
      enabled: boolean;
      status: string;
      expectedNodeCount: number;
      observedNodeCount: number;
      unavailableNodeCount: number;
      activeAlerts: unknown[];
      recentEvents: unknown[];
    };
    assert.equal(fleetAlertsJson.enabled, true);
    assert.equal(fleetAlertsJson.expectedNodeCount, 1);
    assert.equal(fleetAlertsJson.observedNodeCount, 1);
    assert.equal(fleetAlertsJson.unavailableNodeCount, 0);
    assert.ok(['ok', 'warning', 'critical'].includes(fleetAlertsJson.status));
    assert.ok(Array.isArray(fleetAlertsJson.activeAlerts));
    assert.ok(Array.isArray(fleetAlertsJson.recentEvents));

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
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'web-idempotency-key-2026-12' },
      body: JSON.stringify({
        role: 'tool_runner',
        task: 'Quick dispatch test',
        inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
        wait_seconds: 5,
      }),
    });
    assert.equal(dispRes.status, 201);
    const dispJson = (await dispRes.json()) as {
      task: { status: string; run_id: string; audit_context: { initiator: string; initiatorId: string; correlationId: string } | null };
    };
    assert.equal(dispJson.task.status, 'succeeded');
    assert.equal(dispJson.task.audit_context?.initiator, 'web_api');
    assert.equal(dispJson.task.audit_context?.initiatorId, 'local-dashboard');
    assert.equal(dispJson.task.audit_context?.correlationId, 'web-idempotency-key-2026-12');
    const retryRes = await fetch(`${url}/api/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'web-idempotency-key-2026-12' },
      body: JSON.stringify({
        role: 'tool_runner',
        task: 'Quick dispatch test',
        inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
        wait_seconds: 5,
      }),
    });
    assert.equal(retryRes.status, 201);
    const retryJson = (await retryRes.json()) as { task: { run_id: string } };
    assert.equal(retryJson.task.run_id, dispJson.task.run_id, 'same Idempotency-Key must return the original task');

    const auditResponse = await fetch(`${url}/api/tasks/${encodeURIComponent(dispJson.task.run_id)}/events?limit=2&after_id=0`);
    assert.equal(auditResponse.status, 200);
    const auditPage = (await auditResponse.json()) as { audit_context: { correlationId: string }; events: Array<{ id: number }>; next_after_id: number; has_more: boolean };
    assert.equal(auditPage.audit_context.correlationId, dispJson.task.audit_context!.correlationId);
    assert.ok(auditPage.events.length <= 2);
    assert.ok(auditPage.has_more);
    const auditPage2Response = await fetch(`${url}/api/tasks/${encodeURIComponent(dispJson.task.run_id)}/events?limit=100&after_id=${auditPage.next_after_id}`);
    assert.equal(auditPage2Response.status, 200);
    const auditPage2 = (await auditPage2Response.json()) as { events: Array<{ id: number }> };
    assert.ok(auditPage2.events.every((event) => event.id > auditPage.next_after_id));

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

    // Fleet growth is read-only and reports local coverage even with no peer nodes.
    const fleetEmptyRes = await fetch(url + '/api/storage/fleet/growth');
    assert.equal(fleetEmptyRes.status, 200);
    const fleetEmptyJson = await fleetEmptyRes.json() as {
      status: string;
      expectedNodeCount: number;
      reportedNodeCount: number;
      points: unknown[];
      forecast: { status: string; horizonDays: number; sampleCount: number };
    };
    assert.equal(fleetEmptyJson.status, 'empty');
    assert.equal(fleetEmptyJson.expectedNodeCount, 1);
    assert.equal(fleetEmptyJson.reportedNodeCount, 0);
    assert.deepEqual(fleetEmptyJson.points, []);
    assert.equal(fleetEmptyJson.forecast.status, 'insufficient');
    assert.equal(fleetEmptyJson.forecast.horizonDays, 30);
    assert.equal(fleetEmptyJson.forecast.sampleCount, 0);
    const fleetBadDaysRes = await fetch(url + '/api/storage/fleet/growth?days=0');
    assert.equal(fleetBadDaysRes.status, 400);
    const fleetBadHorizonRes = await fetch(url + '/api/storage/fleet/growth?horizonDays=0');
    assert.equal(fleetBadHorizonRes.status, 400);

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

    const fleetGrowthRes = await fetch(url + '/api/storage/fleet/growth?days=7');
    assert.equal(fleetGrowthRes.status, 200);
    const fleetGrowthJson = await fleetGrowthRes.json() as {
      status: string;
      expectedNodeCount: number;
      reportedNodeCount: number;
      points: Array<{
        observedManagedBytes: number;
        observedNodeCount: number;
        complete: boolean;
      }>;
      forecast: { status: string; horizonDays: number; sampleCount: number };
    };
    assert.equal(fleetGrowthJson.status, 'ok');
    assert.equal(fleetGrowthJson.expectedNodeCount, 1);
    assert.equal(fleetGrowthJson.reportedNodeCount, 1);
    assert.equal(fleetGrowthJson.points.length, 1);
    assert.equal(fleetGrowthJson.points[0]?.observedManagedBytes, postJson.snapshot.totals.bytes);
    assert.equal(fleetGrowthJson.points[0]?.observedNodeCount, 1);
    assert.equal(fleetGrowthJson.points[0]?.complete, true);
    assert.equal(fleetGrowthJson.forecast.status, 'insufficient');
    assert.equal(fleetGrowthJson.forecast.horizonDays, 30);
    assert.equal(fleetGrowthJson.forecast.sampleCount, 1);
  });
});
