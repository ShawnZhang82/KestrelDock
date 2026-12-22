import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import {
  KestrelDockRemoteServer,
  RESTART_EXIT_CODE,
  type RemoteRestartRequestMeta,
} from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());

async function createTestDispatcher(dir: string, tag: string): Promise<KestrelDockDispatcher> {
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const runsDir = path.join(dir, 'runs');
  const store = new StateStore(path.join(dir, 'state.sqlite'), runsDir);
  const d = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...baseCfg,
        paths: {
          ...baseCfg.paths,
          runsDir,
          workspacesDir: path.join(dir, 'workspaces'),
          userRolesDir: path.join(dir, 'user-roles'),
          mcpServersFile: path.join(dir, 'mcp_servers.yaml'),
          workersFile: path.join(dir, 'workers.yaml'),
          nodesFile: path.join(dir, 'nodes.yaml'),
          gatewayFile: path.join(dir, 'gateway.yaml'),
          sqliteDb: path.join(dir, 'state.sqlite'),
        },
        security: {
          allowedWorkspaces: [dir],
        },
      },
      stateStore: store,
      nodeFederation: new NodeFederationManager(path.join(dir, 'nodes.yaml'), { localNodeId: tag }),
      platform: createGenericPlatformProvider(),
      backends: new Map(),
    },
  );
  await d.init({ recoverOrphaned: false });
  return d;
}

describe('Remote Graceful Restart (POST /ops/restart, kdk node restart & Windows Watchdog)', () => {
  let tmpDir: string;
  let dispatchers: KestrelDockDispatcher[];
  let servers: KestrelDockRemoteServer[];

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-remote-restart-'));
    dispatchers = [];
    servers = [];
  });

  afterEach(async () => {
    for (const s of servers) {
      await s.close().catch(() => {});
    }
    for (const d of dispatchers) {
      try {
        d.shutdown();
      } catch {
        // ignore cleanup errors
      }
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('enforces platform-operator write authorization on POST /ops/restart and invokes callback once', async () => {
    const peerDir = path.join(tmpDir, 'peer');
    await fsp.mkdir(peerDir, { recursive: true });
    const disp = await createTestDispatcher(peerDir, 'win-peer');
    dispatchers.push(disp);

    const restartEvents: RemoteRestartRequestMeta[] = [];
    const srv = new KestrelDockRemoteServer(disp, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'win-peer',
      allowedWorkspaces: [peerDir],
      onRestartRequested: (meta) => {
        restartEvents.push(meta);
      },
    });
    servers.push(srv);
    const info = await srv.start();
    const masterToken = srv.authStore.getEffectiveMasterToken();

    // 1. Unauthenticated -> 401
    const unauthRes = await fetch(`${info.url}/ops/restart`, { method: 'POST' });
    assert.equal(unauthRes.status, 401);

    // 2. Read-only access token -> 403
    const roGrant = srv.authStore.issueAccessToken({
      clientId: 'ro-client',
      readOnly: true,
      platformOperator: true,
    });
    const roRes = await fetch(`${info.url}/ops/restart`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${roGrant.access_token}` },
    });
    assert.equal(roRes.status, 403);

    // 3. Non-platform-operator write token -> 403
    const tenantGrant = srv.authStore.issueAccessToken({
      clientId: 'tenant-client',
      tenantId: 'tenant-a',
      readOnly: false,
      platformOperator: false,
    });
    const tenantRes = await fetch(`${info.url}/ops/restart`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tenantGrant.access_token}` },
    });
    assert.equal(tenantRes.status, 403);

    // 4. Invalid JSON body -> 400
    const badJsonRes = await fetch(`${info.url}/ops/restart`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${masterToken}`,
        'Content-Type': 'application/json',
      },
      body: '{bad-json',
    });
    assert.equal(badJsonRes.status, 400);
    assert.equal(restartEvents.length, 0);

    // 5. Valid platform operator request -> 202 Accepted with exit_code=42
    const okRes = await fetch(`${info.url}/ops/restart`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${masterToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reason: 'apply windows patch', delay_ms: 100 }),
    });
    assert.equal(okRes.status, 202);
    const body = (await okRes.json()) as Record<string, unknown>;
    assert.equal(body['ok'], true);
    assert.equal(body['accepted'], true);
    assert.equal(body['already_scheduled'], false);
    assert.equal(body['node_id'], 'win-peer');
    assert.equal(body['exit_code'], RESTART_EXIT_CODE);
    assert.equal(body['delay_ms'], 100);
    assert.equal(body['reason'], 'apply windows patch');

    // 6. Duplicate call while already scheduled -> 202 already_scheduled=true
    const dupRes = await fetch(`${info.url}/ops/restart`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${masterToken}` },
    });
    assert.equal(dupRes.status, 202);
    const dupBody = (await dupRes.json()) as Record<string, unknown>;
    assert.equal(dupBody['already_scheduled'], true);

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(restartEvents.length, 1);
    assert.equal(restartEvents[0]?.exitCode, RESTART_EXIT_CODE);
    assert.equal(restartEvents[0]?.reason, 'apply windows patch');
    assert.equal(restartEvents[0]?.delayMs, 100);
  });

  it('restarts a federated node via NodeFederationManager.restartNode() and blocks readonly nodes', async () => {
    const peerDir = path.join(tmpDir, 'fed-peer');
    const hubDir = path.join(tmpDir, 'fed-hub');
    await fsp.mkdir(peerDir, { recursive: true });
    await fsp.mkdir(hubDir, { recursive: true });

    const peerDisp = await createTestDispatcher(peerDir, 'allen-laptop');
    dispatchers.push(peerDisp);

    const restartEvents: RemoteRestartRequestMeta[] = [];
    const peerSrv = new KestrelDockRemoteServer(peerDisp, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'allen-laptop',
      allowedWorkspaces: [peerDir],
      onRestartRequested: (meta) => {
        restartEvents.push(meta);
      },
    });
    servers.push(peerSrv);
    const peerInfo = await peerSrv.start();
    const peerToken = peerSrv.authStore.getEffectiveMasterToken();

    const fed = new NodeFederationManager(path.join(hubDir, 'nodes.yaml'), { localNodeId: 'kdk-hub' });
    await fed.saveNode({
      id: 'allen-laptop',
      url: peerInfo.url,
      token: peerToken,
      trust_zone: 'private_lan',
      allow_private_http: true,
    });
    await fed.saveNode({
      id: 'ro-node',
      url: peerInfo.url,
      token: peerToken,
      readonly_only: true,
      trust_zone: 'private_lan',
      allow_private_http: true,
    });

    await assert.rejects(
      () => fed.restartNode('missing-node'),
      /Unknown compute node 'missing-node'/,
    );
    await assert.rejects(
      () => fed.restartNode('ro-node'),
      /Cannot restart read-only compute node 'ro-node'/,
    );

    const result = await fed.restartNode('allen-laptop', {
      reason: 'cli node restart test',
      delayMs: 100,
      waitForOnline: false,
    });
    assert.equal(result.accepted, true);
    assert.equal(result.node_id, 'allen-laptop');
    assert.equal(result.exit_code, RESTART_EXIT_CODE);
    assert.equal(result.remote_pid, process.pid);
    assert.equal(result.waited, false);
    assert.equal(result.online_after_restart, null);

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(restartEvents.length, 1);
    assert.equal(restartEvents[0]?.reason, 'cli node restart test');
  });

  it('ships Windows install-service.ps1 with direct node launch, Wait-PortFree, .stop-serve, and code 42 watchdog loop', () => {
    const scriptPath = path.join(PROJECT_ROOT, 'scripts', 'windows', 'install-service.ps1');
    const content = fs.readFileSync(scriptPath, 'utf8');
    assert.ok(content.includes('function Resolve-KdkLaunchTarget'));
    assert.ok(content.includes('node_modules\\kestreldock\\dist\\dispatcher\\cli\\index.js'));
    assert.ok(content.includes('function Wait-PortFree'));
    assert.ok(content.includes('.stop-serve'));
    assert.ok(content.includes('$code -eq 42'));
    assert.ok(content.includes('[kdk-watchdog]'));
    assert.ok(content.includes('-LogonType S4U'));
  });
});
