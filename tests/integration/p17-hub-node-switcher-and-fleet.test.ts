import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { getDefaultEditionProfile } from '../../dispatcher/core/edition-profile.js';
import { GatewayAuthStore } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { KESTRELDOCK_VERSION } from '../../dispatcher/core/version.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/agent-execution-fabric.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('P17.5 Hub Node Switcher & P19 Track A Fleet Sync/Verify', () => {
  let tmpDir = '';
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;
  const mockServers: http.Server[] = [];

  afterEach(async () => {
    await web?.close();
    web = null;
    dispatcher?.shutdown();
    dispatcher = null;
    for (const s of mockServers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    if (tmpDir) {
      await fsp.rm(tmpDir, { recursive: true, force: true });
      tmpDir = '';
    }
  });

  async function setupHub(allowRemote: boolean) {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p17-hub-'));
    const baseConfig = loadConfig({ projectRoot: PROJECT_ROOT });
    const paths = {
      ...baseConfig.paths,
      userDataDir: tmpDir,
      runsDir: path.join(tmpDir, 'runs'),
      workspacesDir: path.join(tmpDir, 'workspaces'),
      nodesFile: path.join(tmpDir, 'nodes.yaml'),
      gatewayFile: path.join(tmpDir, 'gateway.yaml'),
      sqliteDb: path.join(tmpDir, 'state.sqlite'),
    };
    dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: { ...baseConfig, paths },
        stateStore: new StateStore(paths.sqliteDb, paths.runsDir),
        platform: createGenericPlatformProvider(),
        executionFabric: new ProAgentExecutionFabric(),
        workflowPlatform: new ProWorkflowPlatformEngine(),
      },
    );
    await dispatcher.init();
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote });
    const baseUrl = (await web.start()).url;
    return { paths, baseUrl };
  }

  it('serves Hub Node Switcher UI, /api/fleet/context for fleet/local/remote nodes, excludes mac-m5 from default fleet sync, and verifies fleet health', async () => {
    const { baseUrl } = await setupHub(false);

    // Start one healthy mock remote peer (matching Hub version) and register mac-m5 as development-only
    const mockPeer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          node_id: 'tokyo-vps',
          profile: 'lite',
          version: KESTRELDOCK_VERSION,
          edition_profile: getDefaultEditionProfile('lite'),
          pressure_level: 'normal',
          active_model_workers: 0,
          effective_model_limit: 0,
          active_tool_workers: 0,
          max_tool_workers: 4,
          queued_jobs: 0,
          max_queue_size: 32,
          backends_ok: true,
          capabilities: [],
          enabled_roles: ['general/tool_runner'],
          readonly_roles: ['general/tool_runner'],
          timestamp: new Date().toISOString(),
        }),
      );
    });
    mockServers.push(mockPeer);
    await new Promise<void>((resolve) => mockPeer.listen(0, '127.0.0.1', resolve));
    const peerAddr = mockPeer.address();
    assert.ok(peerAddr && typeof peerAddr === 'object');

    await dispatcher!.nodeFederation.saveNode({
      id: 'tokyo-vps',
      title: 'Tokyo Worker',
      url: `http://127.0.0.1:${peerAddr.port}`,
      trust_zone: 'private_lan',
      allow_private_http: true,
    });
    await dispatcher!.nodeFederation.saveNode({
      id: 'mac-m5',
      title: 'Mac M5 Dev',
      url: 'http://127.0.0.1:1',
      trust_zone: 'private_lan',
      allow_private_http: true,
      enabled: false,
    });

    // 1. Dashboard HTML includes Hub Node Switcher & valid inline JS
    const htmlRes = await fetch(`${baseUrl}/legacy`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('id="hubNodeSwitcher"'));
    assert.ok(html.includes('id="hubNodeContextBanner"'));
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch?.[1]);
    assert.doesNotThrow(() => new Function(scriptMatch![1]!));

    // 2. /api/fleet/context supports all, local, remote peer, and 404 for unknown node
    const allCtx = (await (await fetch(`${baseUrl}/api/fleet/context?node_id=all`)).json()) as {
      selected_node_id: string;
      authorization_note: string;
      fleet_summary: { total_nodes: number; online_nodes: number };
      nodes: Array<{ id: string; online: boolean; edition: string | null }>;
    };
    assert.equal(allCtx.selected_node_id, 'all');
    assert.equal(allCtx.authorization_note, 'node_selection_does_not_change_authorization');
    assert.equal(allCtx.fleet_summary.total_nodes, 3);
    assert.ok(allCtx.nodes.some((n) => n.id === 'tokyo-vps' && n.online && n.edition === 'lite'));

    const remoteCtx = (await (await fetch(`${baseUrl}/api/fleet/context?node_id=tokyo-vps`)).json()) as {
      selected_node_id: string;
      selected_detail: { scope: string; node_id: string; online: boolean; edition: string | null };
    };
    assert.equal(remoteCtx.selected_node_id, 'tokyo-vps');
    assert.equal(remoteCtx.selected_detail.scope, 'remote');
    assert.equal(remoteCtx.selected_detail.online, true);
    assert.equal(remoteCtx.selected_detail.edition, 'lite');

    assert.equal((await fetch(`${baseUrl}/api/fleet/context?node_id=nonexistent-node`)).status, 404);

    // 3. Fleet sync plan excludes mac-m5 / dev nodes by default and includes tokyo-vps
    const syncPlan = dispatcher!.planFleetSync();
    assert.ok(syncPlan.targets.some((t) => t.node_id === 'tokyo-vps'));
    assert.ok(syncPlan.skipped.some((s) => s.node_id === 'mac-m5'));

    // 4. Fleet verify reports healthy enabled fleet with zero version mismatches
    const verifyRes = await fetch(`${baseUrl}/api/fleet/verify`);
    assert.equal(verifyRes.status, 200);
    const verifyBody = (await verifyRes.json()) as { ok: boolean; healthy_count: number; version_mismatches: unknown[] };
    assert.equal(verifyBody.ok, true);
    assert.equal(verifyBody.healthy_count, 2);
    assert.equal(verifyBody.version_mismatches.length, 0);
  });

  it('enforces platform-operator authorization on /api/fleet/context and /api/fleet/verify when allowRemote=true', async () => {
    const { paths, baseUrl } = await setupHub(true);
    const authStore = new GatewayAuthStore(paths.gatewayFile);
    const masterToken = authStore.rotateMasterToken().master_token;
    const tenantClient = authStore.createOAuthClient({
      name: 'fleet-non-operator',
      readOnly: true,
      tenantId: 'tenant-fleet-ro',
    });
    const tenantToken = authStore.issueAccessToken({
      clientId: tenantClient.client_id,
      readOnly: true,
      tenantId: tenantClient.tenant_id,
    }).access_token;

    assert.equal((await fetch(`${baseUrl}/api/fleet/context`)).status, 401);
    assert.equal(
      (await fetch(`${baseUrl}/api/fleet/context`, { headers: { Authorization: `Bearer ${tenantToken}` } })).status,
      403,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/fleet/verify`, { headers: { Authorization: `Bearer ${tenantToken}` } })).status,
      403,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/fleet/context`, { headers: { Authorization: `Bearer ${masterToken}` } })).status,
      200,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/fleet/verify`, { headers: { Authorization: `Bearer ${masterToken}` } })).status,
      200,
    );
  });
});
