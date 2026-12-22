import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import {
  initReleasePointer,
  promotePendingRelease,
  readReleasePointer,
} from '../../dispatcher/core/release-pointer.js';
import { verifyAndCacheReleaseTarball } from '../../dispatcher/core/release-updater.js';
import { KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(process.cwd());

async function buildMockTarball(workDir: string, name: string): Promise<{ bytes: Buffer; sha256: string }> {
  const srcRoot = path.join(workDir, 'src-' + name);
  const pkgDir = path.join(srcRoot, 'package', 'dist', 'dispatcher', 'cli');
  await fsp.mkdir(pkgDir, { recursive: true });
  await fsp.writeFile(path.join(pkgDir, 'index.js'), 'console.log("kdk release");\n', 'utf8');
  const outPath = path.join(workDir, name);
  await execFileAsync('tar', ['-czf', outPath, '-C', srcRoot, 'package']);
  const bytes = await fsp.readFile(outPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { bytes, sha256 };
}

async function createTestDispatcher(
  dir: string,
  tag: string,
  extra: { releaseFetchImpl?: typeof globalThis.fetch } = {},
): Promise<KestrelDockDispatcher> {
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
          userDataDir: dir,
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
      releaseFetchImpl: extra.releaseFetchImpl,
    },
  );
  await d.init({ recoverOrphaned: false });
  return d;
}

describe('P26.4 & P26.5 Unified ReleaseUpgradeManager -> DeploymentCore -> KDK Agent', () => {
  let tmpDir: string;
  let dispatchers: KestrelDockDispatcher[];
  let servers: KestrelDockRemoteServer[];

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p26-unified-'));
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
        // ignore
      }
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('P26.4 verifyAndCacheReleaseTarball caches verified tarballs and rejects tampered digests', async () => {
    const cacheDir = path.join(tmpDir, 'release-cache');
    const payload = Buffer.from('mock-kestreldock-tarball-content', 'utf8');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    let fetchCount = 0;

    const mockFetch = (async () => {
      fetchCount++;
      return new Response(new Uint8Array(payload), { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const spec = {
      releaseId: 'v9.9.9',
      targetTag: 'v9.9.9',
      targetVersion: '9.9.9',
      tarballName: 'kestreldock-9.9.9.tgz',
      tarballUrl: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v9.9.9/kestreldock-9.9.9.tgz',
      expectedSha256: sha256,
    };

    const first = await verifyAndCacheReleaseTarball({ spec, cacheRootDir: cacheDir, fetchImpl: mockFetch });
    assert.equal(first.fromCache, false);
    assert.equal(first.sha256, sha256);
    assert.equal(fetchCount, 1);

    const second = await verifyAndCacheReleaseTarball({ spec, cacheRootDir: cacheDir, fetchImpl: mockFetch });
    assert.equal(second.fromCache, true);
    assert.equal(second.cachedPath, first.cachedPath);
    assert.equal(fetchCount, 1);

    await assert.rejects(
      () =>
        verifyAndCacheReleaseTarball({
          spec: { ...spec, targetTag: 'v9.9.8', expectedSha256: 'f'.repeat(64) },
          cacheRootDir: cacheDir,
          fetchImpl: mockFetch,
        }),
      /SHA-256 mismatch/,
    );
    assert.equal(fs.existsSync(path.join(cacheDir, 'v9.9.8', 'kestreldock-9.9.9.tgz')), false);
  });

  it('P26.5 routes Hub manual node upgrade through DeploymentCore + KdkAgentDeploymentTransportProvider without shell_exec', async () => {
    const hubDir = path.join(tmpDir, 'hub');
    const peerDir = path.join(tmpDir, 'peer');
    const installRoot = path.join(tmpDir, 'peer-managed-root');
    const buildDir = path.join(tmpDir, 'build');
    await fsp.mkdir(hubDir, { recursive: true });
    await fsp.mkdir(peerDir, { recursive: true });
    await fsp.mkdir(buildDir, { recursive: true });

    // Seed peer with active v0.9.1 release
    const v091Cli = path.join(installRoot, 'releases', 'v0.9.1-seed', 'dist', 'dispatcher', 'cli', 'index.js');
    await fsp.mkdir(path.dirname(v091Cli), { recursive: true });
    await fsp.writeFile(v091Cli, 'console.log("v0.9.1");\n', 'utf8');
    initReleasePointer(installRoot, 'v0.9.1-seed');

    const { bytes: tarballBytes, sha256 } = await buildMockTarball(buildDir, 'kestreldock-9.9.9.tgz');

    // Start remote peer server simulating Watchdog promotion on restart
    const peerDisp = await createTestDispatcher(peerDir, 'allen-laptop');
    dispatchers.push(peerDisp);
    let restartTriggered = false;
    const peerSrv = new KestrelDockRemoteServer(peerDisp, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'allen-laptop',
      allowedWorkspaces: [peerDir],
      onRestartRequested: () => {
        restartTriggered = true;
        // Simulate Watchdog launching v9.9.9 and kdk serve promoting pending -> active
        promotePendingRelease(installRoot, 'v9.9.9');
      },
      deployment: {
        installRoot,
        fetchImpl: (async () => new Response(new Uint8Array(tarballBytes), { status: 200 })) as unknown as typeof globalThis.fetch,
      },
    });
    servers.push(peerSrv);
    const peerInfo = await peerSrv.start();
    const peerToken = peerSrv.authStore.issueAccessToken({
      clientId: 'hub-operator',
      readOnly: false,
      platformOperator: true,
    }).access_token;

    // Hub dispatcher with mock GitHub Release metadata
    const hubDisp = await createTestDispatcher(hubDir, 'kdk-hub', {
      releaseFetchImpl: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/releases/latest')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v9.9.9',
              name: 'KestrelDock v9.9.9',
              html_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/tag/v9.9.9',
              published_at: '2026-12-22T15:00:00Z',
              body: 'P26.5 canonical upgrade test.',
              assets: [
                {
                  name: 'kestreldock-9.9.9.tgz',
                  size: tarballBytes.byteLength,
                  browser_download_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v9.9.9/kestreldock-9.9.9.tgz',
                },
                {
                  name: 'SHA256SUMS.txt',
                  size: 100,
                  browser_download_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v9.9.9/SHA256SUMS.txt',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('SHA256SUMS.txt')) {
          return new Response(`${sha256}  kestreldock-9.9.9.tgz\n`, { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as unknown as typeof globalThis.fetch,
    });
    dispatchers.push(hubDisp);

    // Register peer on Hub with default kdk_agent binding
    await hubDisp.nodeFederation.saveNode({
      id: 'allen-laptop',
      url: peerInfo.url,
      token: peerToken,
      allow_private_http: true,
      deployment_transport: {
        provider: 'kdk_agent',
        control_channel_id: 'federation:allen-laptop',
      },
    });

    assert.ok(hubDisp.getRegisteredDeploymentProviders().includes('kdk_agent'));
    assert.equal(hubDisp.diagnoseDeploymentTransport('allen-laptop').ok, true);

    await hubDisp.releaseUpgrader.startUpgrade({
      scope: 'nodes',
      targetTag: 'v9.9.9',
      targetNodes: ['allen-laptop'],
      confirm: true,
    });

    // Wait for background upgrade job to complete
    const deadline = Date.now() + 15_000;
    let status = hubDisp.getReleaseUpgradeStatus();
    while (status.state === 'running' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      status = hubDisp.getReleaseUpgradeStatus();
    }

    assert.equal(status.state, 'succeeded', `Expected succeeded, got ${status.state}: ${JSON.stringify(status.node_results)}`);
    assert.equal(status.node_results[0]?.status, 'succeeded');
    assert.ok(status.node_results[0]?.message.includes('DeploymentCore'));
    assert.equal(restartTriggered, true);

    const finalPtr = readReleasePointer(installRoot);
    assert.equal(finalPtr?.active, 'v9.9.9');
    assert.equal(finalPtr?.previous, 'v0.9.1-seed');
    assert.equal(finalPtr?.last_switch_status, 'promoted');
  });
});
