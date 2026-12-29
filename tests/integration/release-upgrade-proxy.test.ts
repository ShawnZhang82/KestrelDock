import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { stringify as stringifyYaml } from 'yaml';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { handleSystemFleetRoutes } from '../../dispatcher/web/routes/system-fleet.js';

const PROJECT_ROOT = process.cwd();
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => {});
  }
});

function makeReleaseFetch(tag: string): typeof globalThis.fetch {
  return (async (input: string | URL | Request) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (u.includes('/releases/tags/') || u.includes('/releases/latest')) {
      return new Response(
        JSON.stringify({
          tag_name: tag,
          name: `KestrelDock ${tag}`,
          html_url: `https://github.com/ShawnZhang82/KestrelDock/releases/tag/${tag}`,
          published_at: '2026-12-29T00:00:00Z',
          body: '',
          assets: [],
        }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;
}

async function createRealDispatcher(dir: string, nodeId: string): Promise<KestrelDockDispatcher> {
  await fsp.mkdir(dir, { recursive: true });
  const base = loadConfig({ projectRoot: PROJECT_ROOT });
  const runsDir = path.join(dir, 'runs');
  const stateStore = new StateStore(path.join(dir, 'state.sqlite'), runsDir);
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...base,
        paths: {
          ...base.paths,
          userDataDir: dir,
          runsDir,
          sqliteDb: path.join(dir, 'state.sqlite'),
          nodesFile: path.join(dir, 'nodes.yaml'),
          gatewayFile: path.join(dir, 'gateway.yaml'),
          workspacesDir: path.join(dir, 'workspaces'),
          userRolesDir: path.join(dir, 'user-roles'),
          mcpServersFile: path.join(dir, 'mcp_servers.yaml'),
          workersFile: path.join(dir, 'workers.yaml'),
        },
      },
      stateStore,
      nodeFederation: new NodeFederationManager(path.join(dir, 'nodes.yaml'), { localNodeId: nodeId }),
      platform: createGenericPlatformProvider(),
      releaseFetchImpl: makeReleaseFetch('v9.9.9'),
    },
  );
  await dispatcher.init();
  cleanups.push(async () => dispatcher.shutdown());
  return dispatcher;
}

async function callWebRoute(dispatcher: any, method: string, urlStr: string, body?: Record<string, unknown>) {
  const u = new URL(urlStr, 'http://127.0.0.1');
  let statusCode = 0;
  let bodyText = '';
  const req: any = body === undefined ? {} : (async function* () { yield Buffer.from(JSON.stringify(body)); })();
  const res: any = {
    writeHead(code: number) { statusCode = code; },
    setHeader() {},
    end(b?: string) { bodyText = b ?? ''; },
  };
  const handled = await handleSystemFleetRoutes({ req, res, method, url: u, pathname: u.pathname, dispatcher } as any);
  assert.equal(handled, true, `route should handle ${method} ${u.pathname}`);
  return { statusCode, body: JSON.parse(bodyText || '{}') };
}

describe('Hub kdk-serve upgrade REST endpoints with platform-operator auth', () => {
  it('requires operator bearer token and serves status/jobs/cancel and upgrade plan', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-serve-upg-api-'));
    cleanups.push(async () => fsp.rm(dir, { recursive: true, force: true }));
    const dispatcher = await createRealDispatcher(path.join(dir, 'hub-data'), 'kdk-hub');
    const server = new KestrelDockRemoteServer(dispatcher, { host: '127.0.0.1', port: 0, nodeId: 'kdk-hub' });
    const info = await server.start();
    cleanups.push(async () => server.close());
    const master = server.authStore.getEffectiveMasterToken();
    const baseUrl = `http://127.0.0.1:${new URL(info.url).port}`;
    const opener = (p: string) => fetch(baseUrl + p);

    assert.equal((await opener('/api/system/upgrade/status')).status, 401);
    const tenantClient = server.authStore.createOAuthClient({ name: 'non-op', readOnly: false, tenantId: 't1' });
    const tenantToken = server.authStore.issueAccessToken({ clientId: tenantClient.client_id, readOnly: false, tenantId: 't1' }).access_token;
    assert.equal(
      (
        await fetch(`${baseUrl}/api/system/upgrade/status`, {
          headers: { Authorization: `Bearer ${tenantToken}` },
        })
      ).status,
      403,
    );

    const authH = { Authorization: `Bearer ${master}` };
    const stRes = await fetch(`${baseUrl}/api/system/upgrade/status`, { headers: authH });
    assert.equal(stRes.status, 200);
    const st = await stRes.json() as Record<string, unknown>;
    assert.equal(st['is_hub_node'], true);

    const jobsRes = await fetch(`${baseUrl}/api/system/upgrade/jobs`, { headers: authH });
    assert.equal(jobsRes.status, 200);

    const cancelRes = await fetch(`${baseUrl}/api/system/upgrade/cancel`, { method: 'POST', headers: authH });
    assert.equal(cancelRes.status, 200);
    assert.equal(((await cancelRes.json()) as Record<string, unknown>)['cancelled'], false);

    const dryRes = await fetch(`${baseUrl}/api/system/upgrade`, {
      method: 'POST',
      headers: { ...authH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'hub', target_tag: 'v9.9.9', dry_run: true }),
    });
    assert.equal(dryRes.status, 200);
    assert.equal(((await dryRes.json()) as Record<string, unknown>)['dry_run'], true);
  });
});

describe('Non-Hub kdk web upgrade proxy to configured Hub', () => {
  it('forwards all upgrade endpoints to Hub serve origin with Bearer token and whitelisted fields', async () => {
    const received: Array<{ method: string; url: string; auth: string; body: any }> = [];
    const fakeHub = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : null;
        received.push({ method: req.method ?? '', url: req.url ?? '', auth: String(req.headers.authorization ?? ''), body });
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ job: { job_id: 'upg_from_hub_1', state: 'running', target_tag: 'v0.14.2' }, plan: { ok: 1 }, dry_run: body?.dry_run, dry_marker: body?.dry_run }));
      });
    });
    await new Promise<void>((r) => fakeHub.listen(0, '127.0.0.1', () => r()));
    cleanups.push(async () => new Promise<void>((r) => fakeHub.close(() => r())));
    const port = (fakeHub.address() as { port: number }).port;

    const userDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-proxy-local-'));
    cleanups.push(async () => fsp.rm(userDataDir, { recursive: true, force: true }));
    const tokenFile = path.join(userDataDir, 'hub.token');
    fs.writeFileSync(tokenFile, 'secret-hub-token-123');
    fs.writeFileSync(
      path.join(userDataDir, 'ops-hub.yaml'),
      stringifyYaml({ version: 1, hub_url: `http://127.0.0.1:${port}`, hub_node_id: 'kdk-hub', token_file: tokenFile }),
    );

    let localStarts = 0;
    const fakeLocalDispatcher = {
      config: { paths: { userDataDir } },
      isHubControlNode: () => false,
      startReleaseUpgrade: async () => { localStarts += 1; return { job_id: 'local' }; },
      previewReleaseUpgrade: async () => ({ nodes: [] }),
      getReleaseUpgradeStatus: () => ({ job_id: null, state: 'idle' }),
      getReleaseUpgradeJob: () => null,
      listReleaseUpgradeJobs: () => [],
      cancelReleaseUpgrade: () => ({ cancelled: false, reason: 'none', job: { state: 'idle' } }),
    } as any;

    const start = await callWebRoute(fakeLocalDispatcher, 'POST', '/api/system/upgrade', {
      scope: 'all',
      target_tag: 'v0.14.2',
      confirm: true,
      restart_hub_services: true,
      evil_unknown_field: 'should-be-dropped',
    });
    assert.equal(start.statusCode, 202);
    assert.equal(start.body.upgrade_mode, 'hub_proxy');
    assert.equal(start.body.job.job_id, 'upg_from_hub_1');
    assert.equal(start.body.proxy_hub_url, `http://127.0.0.1:${port}`);
    assert.equal(received[0]?.auth, 'Bearer secret-hub-token-123');
    assert.equal(received[0]?.body?.evil_unknown_field, undefined);
    assert.equal(localStarts, 0);

    await callWebRoute(fakeLocalDispatcher, 'GET', '/api/system/upgrade/status?job_id=upg_from_hub_1');
    assert.equal(received[1]?.url, '/api/system/upgrade/status?job_id=upg_from_hub_1');
    await callWebRoute(fakeLocalDispatcher, 'GET', '/api/system/upgrade/jobs?limit=10');
    assert.equal(received[2]?.url, '/api/system/upgrade/jobs?limit=10');
    await callWebRoute(fakeLocalDispatcher, 'POST', '/api/system/upgrade/cancel', {});
    assert.equal(received[3]?.method, 'POST');
    assert.equal(received[3]?.url, '/api/system/upgrade/cancel');
  });

  it('returns 502 instead of falling back to local execution when Hub is unreachable', async () => {
    const userDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-proxy-down-'));
    cleanups.push(async () => fsp.rm(userDataDir, { recursive: true, force: true }));
    const tokenFile = path.join(userDataDir, 'hub.token');
    fs.writeFileSync(tokenFile, 'secret-hub-token-123');
    fs.writeFileSync(
      path.join(userDataDir, 'ops-hub.yaml'),
      stringifyYaml({ version: 1, hub_url: 'http://127.0.0.1:1', hub_node_id: 'kdk-hub', token_file: tokenFile }),
    );
    let localStarts = 0;
    const fakeLocalDispatcher = {
      config: { paths: { userDataDir } },
      isHubControlNode: () => false,
      startReleaseUpgrade: async () => { localStarts += 1; return { job_id: 'local' }; },
    } as any;
    const res = await callWebRoute(fakeLocalDispatcher, 'POST', '/api/system/upgrade', {
      scope: 'all',
      target_tag: 'v0.14.2',
      confirm: true,
    });
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.upgrade_mode, 'hub_proxy');
    assert.equal(res.body.error.code, 'hub_proxy_unreachable');
    assert.equal(localStarts, 0);
  });

  it('labels mode local_hub on Hub and local_non_hub on unconnected non-Hub node', async () => {
    const hubRes = await callWebRoute({ isHubControlNode: () => true, getReleaseUpgradeStatus: () => ({ state: 'idle' }) } as any, 'GET', '/api/system/upgrade/status');
    assert.equal(hubRes.body.upgrade_mode, 'local_hub');

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-nonhub-noconn-'));
    cleanups.push(async () => fsp.rm(dir, { recursive: true, force: true }));
    const localRes = await callWebRoute(
      { config: { paths: { userDataDir: dir } }, isHubControlNode: () => false, getReleaseUpgradeStatus: () => ({ state: 'idle' }) } as any,
      'GET',
      '/api/system/upgrade/status',
    );
    assert.equal(localRes.body.upgrade_mode, 'local_non_hub');
  });
});
