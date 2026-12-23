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
import { DeploymentCore } from '../../dispatcher/core/deployment-core.js';
import { DeploymentProfileStore } from '../../dispatcher/core/deployment-profile.js';
import type {
  DeploymentTransportOperation,
  DeploymentTransportProvider,
} from '../../dispatcher/core/deployment-transport.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import {
  initReleasePointer,
  promotePendingRelease,
  readReleasePointer,
} from '../../dispatcher/core/release-pointer.js';
import {
  ReleaseUpgradeManager,
  verifyAndCacheReleaseTarball,
} from '../../dispatcher/core/release-updater.js';
import { KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(process.cwd());

async function buildMockTarball(
  workDir: string,
  name: string,
  options: { includeNodeModules?: boolean } = {},
): Promise<{ bytes: Buffer; sha256: string }> {
  const srcRoot = path.join(workDir, 'src-' + name);
  const pkgDir = path.join(srcRoot, 'package', 'dist', 'dispatcher', 'cli');
  await fsp.mkdir(pkgDir, { recursive: true });
  await fsp.writeFile(path.join(pkgDir, 'index.js'), 'console.log("kdk release");\n', 'utf8');
  if (options.includeNodeModules !== false) {
    const depDir = path.join(srcRoot, 'package', 'node_modules', 'yaml');
    await fsp.mkdir(depDir, { recursive: true });
    await fsp.writeFile(path.join(depDir, 'package.json'), '{"name":"yaml","version":"2.7.1"}\n', 'utf8');
  }
  const outPath = path.join(workDir, name);
  await execFileAsync('tar', ['-czf', outPath, '-C', srcRoot, 'package']);
  const bytes = await fsp.readFile(outPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { bytes, sha256 };
}

async function createTestDispatcher(
  dir: string,
  tag: string,
  extra: {
    releaseFetchImpl?: typeof globalThis.fetch;
    deploymentProviders?: readonly DeploymentTransportProvider[];
  } = {},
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
      ...(extra.deploymentProviders ? { deploymentProviders: extra.deploymentProviders } : {}),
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
      tarballName: 'kestreldock-v9.9.9-universal.tar.gz',
      tarballUrl: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v9.9.9/kestreldock-v9.9.9-universal.tar.gz',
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
    assert.equal(fs.existsSync(path.join(cacheDir, 'v9.9.8', 'kestreldock-v9.9.9-universal.tar.gz')), false);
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

    const archiveName = 'kestreldock-v9.9.9-universal.tar.gz';
    const manifestName = `${archiveName}.manifest.json`;
    const archiveUrl = `https://github.com/ShawnZhang82/KestrelDock/releases/download/v9.9.9/${archiveName}`;
    const manifestUrl = `https://github.com/ShawnZhang82/KestrelDock/releases/download/v9.9.9/${manifestName}`;
    const realCommit = '11223344556677889900aabbccddeeff00112233';
    const { bytes: tarballBytes, sha256 } = await buildMockTarball(buildDir, archiveName);
    const manifestJson = JSON.stringify({
      schemaVersion: 1,
      package: 'kestreldock',
      version: '9.9.9',
      gitCommit: realCommit,
      dirty: false,
      deployable: true,
      sha256,
      target: { platform: 'any', arch: 'any' },
    });

    // Start remote peer server simulating real Watchdog restart into new version + commit
    const peerDisp = await createTestDispatcher(peerDir, 'allen-laptop');
    dispatchers.push(peerDisp);
    const oldCommit = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    let restartTriggered = false;
    let peerPort = 0;
    const peerSrv = new KestrelDockRemoteServer(peerDisp, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'allen-laptop',
      allowedWorkspaces: [peerDir],
      onRestartRequested: () => {
        restartTriggered = true;
        void (async () => {
          await new Promise((r) => setTimeout(r, 40));
          await peerSrv.close().catch(() => {});
          promotePendingRelease(installRoot, 'v9.9.9');
          const restarted = new KestrelDockRemoteServer(peerDisp, {
            host: '127.0.0.1',
            port: peerPort,
            nodeId: 'allen-laptop',
            allowedWorkspaces: [peerDir],
            deployment: {
              installRoot,
              currentVersion: '9.9.9',
              currentCommit: realCommit,
              fetchImpl: (async () => new Response(new Uint8Array(tarballBytes), { status: 200 })) as unknown as typeof globalThis.fetch,
            },
          });
          servers.push(restarted);
          await restarted.start();
        })();
      },
      deployment: {
        installRoot,
        currentVersion: '0.9.1',
        currentCommit: oldCommit,
        fetchImpl: (async () => new Response(new Uint8Array(tarballBytes), { status: 200 })) as unknown as typeof globalThis.fetch,
      },
    });
    servers.push(peerSrv);
    const peerInfo = await peerSrv.start();
    peerPort = peerInfo.port;
    const peerToken = peerSrv.authStore.issueAccessToken({
      clientId: 'hub-operator',
      readOnly: false,
      platformOperator: true,
    }).access_token;

    // Hub dispatcher with mock GitHub Release metadata
    const hubDisp = await createTestDispatcher(hubDir, 'kdk-hub', {
      releaseFetchImpl: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/releases/latest') || url.includes('/releases/tags/')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v9.9.9',
              name: 'KestrelDock v9.9.9',
              html_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/tag/v9.9.9',
              published_at: '2026-12-22T15:00:00Z',
              body: 'P26.5 canonical upgrade test.',
              assets: [
                {
                  name: archiveName,
                  size: tarballBytes.byteLength,
                  browser_download_url: archiveUrl,
                },
                {
                  name: manifestName,
                  size: Buffer.byteLength(manifestJson),
                  browser_download_url: manifestUrl,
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
        if (url.endsWith('.manifest.json')) {
          return new Response(manifestJson, { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.endsWith('SHA256SUMS.txt')) {
          return new Response(`${sha256}  ${archiveName}\n`, { status: 200 });
        }
        if (url.endsWith('.tar.gz')) {
          return new Response(new Uint8Array(tarballBytes), { status: 200 });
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

    // Verify bundled node_modules/ was extracted and Hub release-cache persisted the verified archive
    assert.equal(
      fs.existsSync(path.join(installRoot, 'releases', 'v9.9.9', 'node_modules', 'yaml', 'package.json')),
      true,
    );
    const cachedArchive = path.join(hubDir, 'release-cache', 'v9.9.9', archiveName);
    assert.equal(fs.existsSync(cachedArchive), true);
    assert.equal(
      createHash('sha256').update(await fsp.readFile(cachedArchive)).digest('hex'),
      sha256,
    );
  });

  it('rejects bare npm .tgz release without universal.tar.gz deploy archive', async () => {
    const hubDir = path.join(tmpDir, 'hub-bare-tgz');
    await fsp.mkdir(hubDir, { recursive: true });
    const bareSha = 'a'.repeat(64);
    const nodesFilePath = path.join(hubDir, 'nodes.yaml');

    const registeredNodes = [
      {
        id: 'win-agent',
        title: 'Windows Agent',
        url: 'http://127.0.0.1:8790',
        enabled: true,
        readonly_only: false,
        priority: 10,
        trust_zone: 'private_lan' as const,
        tags: [],
        timeout_seconds: 60,
        allow_private_http: true,
        deployment_transport: {
          provider: 'kdk_agent' as const,
          control_channel_id: 'federation:win-agent',
        },
      },
    ];
    let callbackCalled = false;
    const manager = new ReleaseUpgradeManager({
      projectRoot: PROJECT_ROOT,
      nodesFilePath,
      userDataDir: hubDir,
      listRegisteredNodes: () => registeredNodes,
      probeAllNodes: async () => [
        {
          node: registeredNodes[0]!,
          online: true,
          latencyMs: 5,
          checkedAt: new Date().toISOString(),
          info: {
            node_id: 'win-agent',
            profile: 'default',
            version: '0.9.0',
            device: {
              hostname: 'win-agent',
              platform: 'win32',
              arch: 'x64',
              os_release: '10.0.26300',
              cpu_model: 'CPU',
              cpu_cores: 8,
              memory_total_gb: 16,
              gpu_hint: 'none',
              device_fingerprint: 'fp',
              detected_profile: 'default',
            },
            pressure_level: 'normal',
            active_model_workers: 0,
            effective_model_limit: 1,
            active_tool_workers: 0,
            max_tool_workers: 2,
            queued_jobs: 0,
            max_queue_size: 8,
            backends_ok: true,
            capabilities: [],
            enabled_roles: ['general/tool_runner'],
            readonly_roles: ['general/tool_runner'],
            timestamp: new Date().toISOString(),
          },
        },
      ],
      createBackup: async (outDir) => ({ backupDir: outDir }),
      upgradeNodeViaFederation: async () => {
        callbackCalled = true;
        return { message: 'should-not-run' };
      },
      fetchImpl: (async (input: string | URL | Request) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (u.includes('/releases/latest') || u.includes('/releases/tags/')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v0.9.2',
              name: 'KestrelDock v0.9.2',
              html_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/tag/v0.9.2',
              assets: [
                {
                  name: 'kestreldock-0.9.2.tgz',
                  size: 1_900_000,
                  browser_download_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.9.2/kestreldock-0.9.2.tgz',
                },
                {
                  name: 'SHA256SUMS.txt',
                  size: 100,
                  browser_download_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.9.2/SHA256SUMS.txt',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(`${bareSha}  kestreldock-0.9.2.tgz\n`, { status: 200 });
      }) as typeof globalThis.fetch,
    });

    await manager.startUpgrade({
      scope: 'nodes',
      targetTag: 'v0.9.2',
      targetNodes: ['win-agent'],
      confirm: true,
    });
    while (manager.getStatus().state === 'running') {
      await new Promise((r) => setTimeout(r, 20));
    }
    const status = manager.getStatus();
    assert.equal(status.state, 'failed');
    assert.equal(callbackCalled, false);
    assert.match(status.node_results[0]?.message ?? '', /universal\.tar\.gz|bare npm \.tgz|node_modules/i);
  });

  it('propagates allowDowngrade and real manifest gitCommit through DeploymentCore and remote switch', async () => {
    // 1. Unit check: DeploymentCore omits allow_downgrade by default and forwards it when allowDowngrade=true
    const seenOps: DeploymentTransportOperation[] = [];
    const expectedCommit = 'deadbeef1234567890abcdef1234567890abcdef';
    const mockProvider: DeploymentTransportProvider = {
      provider: 'kdk_agent',
      execute: async (_binding, _profile, op) => {
        seenOps.push(op);
        return {
          accepted: true,
          release_id: op.release_id,
          evidence: { observed_commit: expectedCommit, health: 'healthy', detail_code: 'healthy' },
        };
      },
    };
    const core = new DeploymentCore();
    const profile = {
      schema_version: 1 as const,
      node_id: 'win-canary',
      owner: { scope: 'platform' as const },
      deploy_enabled: true,
      purpose: 'production' as const,
      platform: { os: 'windows' as const, architecture: 'x64', runtime: 'scheduled_task' },
      adapter: 'windows_scheduled_task' as const,
      channel: 'stable' as const,
      install: {
        service_name: 'KestrelDockServe',
        service_manager: 'scheduled_task' as const,
        install_root: '%LOCALAPPDATA%\\KestrelDock',
      },
      secret_refs: [],
    };
    const binding = {
      source: 'hub_registry' as const,
      provider: 'kdk_agent' as const,
      node_id: 'win-canary',
      control_channel_id: 'federation:win-canary',
    };
    const release = {
      releaseId: 'v0.9.0',
      artifactRef: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.9.0/kestreldock-v0.9.0-universal.tar.gz',
      manifestSha256: 'b'.repeat(64),
      artifact: {
        version: '0.9.0',
        gitCommit: expectedCommit,
        platform: 'any' as const,
        arch: 'any',
        sha256: 'b'.repeat(64),
      },
    };

    await core.deployRelease({ profile, binding, provider: mockProvider }, release, { allowDowngrade: false });
    const defaultActivate = seenOps.find((op) => op.kind === 'activate_release');
    assert.equal(defaultActivate?.kind, 'activate_release');
    assert.equal(defaultActivate?.expected_commit, expectedCommit);
    assert.equal('allow_downgrade' in (defaultActivate ?? {}), false);

    seenOps.length = 0;
    await core.deployRelease({ profile, binding, provider: mockProvider }, release, { allowDowngrade: true });
    const forcedActivate = seenOps.find((op) => op.kind === 'activate_release');
    assert.equal(forcedActivate?.kind, 'activate_release');
    assert.equal(forcedActivate?.expected_commit, expectedCommit);
    assert.equal(forcedActivate?.allow_downgrade, true);

    // 2. End-to-end check: force=true downgrades a peer running v0.9.2 down to v0.9.0
    const hubDir = path.join(tmpDir, 'hub-downgrade');
    const peerDir = path.join(tmpDir, 'peer-downgrade');
    const installRoot = path.join(tmpDir, 'peer-downgrade-root');
    const buildDir = path.join(tmpDir, 'build-downgrade');
    await fsp.mkdir(hubDir, { recursive: true });
    await fsp.mkdir(peerDir, { recursive: true });
    await fsp.mkdir(buildDir, { recursive: true });

    const v092Cli = path.join(installRoot, 'releases', 'v0.9.2-seed', 'dist', 'dispatcher', 'cli', 'index.js');
    await fsp.mkdir(path.dirname(v092Cli), { recursive: true });
    await fsp.writeFile(v092Cli, 'console.log("v0.9.2");\n', 'utf8');
    initReleasePointer(installRoot, 'v0.9.2-seed');

    const archiveName = 'kestreldock-v0.9.0-universal.tar.gz';
    const manifestName = `${archiveName}.manifest.json`;
    const archiveUrl = `https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.9.0/${archiveName}`;
    const manifestUrl = `https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.9.0/${manifestName}`;
    const { bytes: archiveBytes, sha256 } = await buildMockTarball(buildDir, archiveName);
    const manifestJson = JSON.stringify({
      schemaVersion: 1,
      package: 'kestreldock',
      version: '0.9.0',
      gitCommit: expectedCommit,
      dirty: false,
      deployable: true,
      sha256,
      target: { platform: 'any', arch: 'any' },
    });

    const peerDisp = await createTestDispatcher(peerDir, 'allen-downgrade');
    dispatchers.push(peerDisp);
    let downgradePort = 0;
    const peerSrv = new KestrelDockRemoteServer(peerDisp, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'allen-downgrade',
      allowedWorkspaces: [peerDir],
      onRestartRequested: () => {
        void (async () => {
          await new Promise((r) => setTimeout(r, 40));
          await peerSrv.close().catch(() => {});
          promotePendingRelease(installRoot, 'v0.9.0');
          const restarted = new KestrelDockRemoteServer(peerDisp, {
            host: '127.0.0.1',
            port: downgradePort,
            nodeId: 'allen-downgrade',
            allowedWorkspaces: [peerDir],
            deployment: {
              installRoot,
              currentVersion: '0.9.0',
              currentCommit: expectedCommit,
              fetchImpl: (async () => new Response(new Uint8Array(archiveBytes), { status: 200 })) as unknown as typeof globalThis.fetch,
            },
          });
          servers.push(restarted);
          await restarted.start();
        })();
      },
      deployment: {
        installRoot,
        currentVersion: '0.9.2',
        currentCommit: '9999999999999999999999999999999999999999',
        fetchImpl: (async () => new Response(new Uint8Array(archiveBytes), { status: 200 })) as unknown as typeof globalThis.fetch,
      },
    });
    servers.push(peerSrv);
    const peerInfo = await peerSrv.start();
    downgradePort = peerInfo.port;
    const authToken = peerSrv.authStore.issueAccessToken({
      clientId: 'hub-operator',
      readOnly: false,
      platformOperator: true,
    }).access_token;

    const hubDisp = await createTestDispatcher(hubDir, 'hub-downgrade-node', {
      releaseFetchImpl: (async (input: string | URL | Request) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (u.includes('/releases/latest') || u.includes('/releases/tags/')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v0.9.0',
              name: 'KestrelDock v0.9.0',
              html_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/tag/v0.9.0',
              assets: [
                { name: archiveName, size: archiveBytes.byteLength, browser_download_url: archiveUrl },
                { name: manifestName, size: Buffer.byteLength(manifestJson), browser_download_url: manifestUrl },
                { name: 'SHA256SUMS.txt', size: 100, browser_download_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.9.0/SHA256SUMS.txt' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (u.endsWith('.manifest.json')) {
          return new Response(manifestJson, { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (u.endsWith('SHA256SUMS.txt')) {
          return new Response(`${sha256}  ${archiveName}\n`, { status: 200 });
        }
        if (u.endsWith('.tar.gz')) {
          return new Response(new Uint8Array(archiveBytes), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof globalThis.fetch,
    });
    dispatchers.push(hubDisp);

    await hubDisp.nodeFederation.saveNode({
      id: 'allen-downgrade',
      url: peerInfo.url,
      token: authToken,
      allow_private_http: true,
      deployment_transport: {
        provider: 'kdk_agent',
        control_channel_id: 'federation:allen-downgrade',
      },
    });

    await hubDisp.releaseUpgrader.startUpgrade({
      scope: 'nodes',
      targetTag: 'v0.9.0',
      targetNodes: ['allen-downgrade'],
      force: true,
      confirm: true,
    });
    const deadline = Date.now() + 15_000;
    let status = hubDisp.getReleaseUpgradeStatus();
    while (status.state === 'running' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      status = hubDisp.getReleaseUpgradeStatus();
    }
    assert.equal(status.state, 'succeeded', `Expected downgrade succeeded, got ${status.state}: ${JSON.stringify(status.node_results)}`);
    assert.equal(readReleasePointer(installRoot)?.active, 'v0.9.0');
    assert.equal(readReleasePointer(installRoot)?.previous, 'v0.9.2-seed');
  });

  it('gates SSH VPS DeploymentCore routing on provider + secret_refs and falls back to push-release.mjs with --force', async () => {
    const hubDir = path.join(tmpDir, 'hub-ssh-gate');
    const fakeRepo = path.join(tmpDir, 'fake-repo');
    const deployScriptsDir = path.join(fakeRepo, 'scripts', 'deploy');
    await fsp.mkdir(hubDir, { recursive: true });
    await fsp.mkdir(deployScriptsDir, { recursive: true });

    // 1. Verify Dispatcher.canUseDeploymentCoreForSsh gating rules
    const mockSshProvider: DeploymentTransportProvider = {
      provider: 'ssh',
      execute: async (_b, _p, op) => ({ accepted: true, release_id: op.release_id }),
    };
    const dispNoSsh = await createTestDispatcher(path.join(hubDir, 'no-ssh'), 'hub-no-ssh');
    const dispWithSsh = await createTestDispatcher(path.join(hubDir, 'with-ssh'), 'hub-with-ssh', {
      deploymentProviders: [mockSshProvider],
    });
    dispatchers.push(dispNoSsh, dispWithSsh);

    for (const d of [dispNoSsh, dispWithSsh]) {
      await d.nodeFederation.saveNode({
        id: 'vps-no-creds',
        url: 'http://127.0.0.1:8790',
        allow_private_http: true,
        deployment_transport: { provider: 'ssh', host: '203.0.113.10', port: 22, username: 'ubuntu' },
      });
      await d.nodeFederation.saveNode({
        id: 'vps-with-creds',
        url: 'http://127.0.0.1:8790',
        allow_private_http: true,
        deployment_transport: { provider: 'ssh', host: '203.0.113.11', port: 22, username: 'ubuntu' },
      });
      const profilesPath = path.join(path.dirname(d.config.paths.nodesFile), 'deployment-profiles.yaml');
      const store = new DeploymentProfileStore(profilesPath);
      const nodes = d.nodeFederation.listNodes();
      await store.saveProfile(
        {
          schema_version: 1,
          node_id: 'vps-no-creds',
          owner: { scope: 'platform' },
          deploy_enabled: true,
          purpose: 'production',
          platform: { os: 'linux', architecture: 'x64', runtime: 'systemd' },
          adapter: 'linux_systemd',
          channel: 'stable',
          install: { service_name: 'kdk.service', service_manager: 'systemd', install_root: '/opt/kestreldock' },
          secret_refs: [],
        },
        nodes,
      );
      await store.saveProfile(
        {
          schema_version: 1,
          node_id: 'vps-with-creds',
          owner: { scope: 'platform' },
          deploy_enabled: true,
          purpose: 'production',
          platform: { os: 'linux', architecture: 'x64', runtime: 'systemd' },
          adapter: 'linux_systemd',
          channel: 'stable',
          install: { service_name: 'kdk.service', service_manager: 'systemd', install_root: '/opt/kestreldock' },
          secret_refs: [
            { purpose: 'ssh_host_key', provider: 'environment', ref: 'env://KDK_TEST_HOST_KEY' },
            { purpose: 'ssh_identity', provider: 'environment', ref: 'env://KDK_TEST_IDENTITY' },
          ],
        },
        nodes,
      );
    }

    const canUse = (d: KestrelDockDispatcher, id: string) =>
      (d as unknown as { canUseDeploymentCoreForSsh(nodeId: string): boolean }).canUseDeploymentCoreForSsh(id);
    assert.equal(canUse(dispNoSsh, 'vps-no-creds'), false);
    assert.equal(canUse(dispNoSsh, 'vps-with-creds'), false);
    assert.equal(canUse(dispWithSsh, 'vps-no-creds'), false);
    assert.equal(canUse(dispWithSsh, 'vps-with-creds'), true);

    // 2. Verify ReleaseUpgradeManager falls back to push-release.mjs (with --force) when canUseDeploymentCoreForSsh=false
    const markerPath = path.join(fakeRepo, 'push-args.json');
    await fsp.writeFile(
      path.join(deployScriptsDir, 'verify-artifact.mjs'),
      'process.exit(0);\n',
      'utf8',
    );
    await fsp.writeFile(
      path.join(deployScriptsDir, 'push-release.mjs'),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify(process.argv.slice(2))); console.log('pushed-ok');\n`,
      'utf8',
    );

    const nodesFilePath = path.join(fakeRepo, 'nodes.yaml');
    const profilesPath = path.join(fakeRepo, 'deployment-profiles.yaml');
    const vpsNode = {
      id: 'shanghai-vps',
      title: 'Shanghai VPS',
      url: 'http://127.0.0.1:8790',
      enabled: true,
      readonly_only: false,
      priority: 10,
      trust_zone: 'public_cloud' as const,
      tags: [],
      timeout_seconds: 60,
      allow_private_http: true,
      deployment_transport: { provider: 'ssh' as const, host: '203.0.113.20', port: 22, username: 'ubuntu' },
    };
    await new DeploymentProfileStore(profilesPath).saveProfile(
      {
        schema_version: 1,
        node_id: 'shanghai-vps',
        owner: { scope: 'platform' },
        deploy_enabled: true,
        purpose: 'production',
        platform: { os: 'linux', architecture: 'x64', runtime: 'systemd' },
        adapter: 'linux_systemd',
        channel: 'stable',
        install: { service_name: 'kdk.service', service_manager: 'systemd', install_root: '/opt/kestreldock' },
        secret_refs: [],
      },
      [vpsNode],
    );

    const archiveName = 'kestreldock-v9.9.9-universal.tar.gz';
    const manifestName = `${archiveName}.manifest.json`;
    const archiveBytes = Buffer.from('mock-vps-universal-archive', 'utf8');
    const sha256 = createHash('sha256').update(archiveBytes).digest('hex');
    const commit = 'cafebabe1234567890abcdef1234567890abcdef';
    const manifestJson = JSON.stringify({
      schemaVersion: 1,
      package: 'kestreldock',
      version: '9.9.9',
      gitCommit: commit,
      dirty: false,
      deployable: true,
      sha256,
      target: { platform: 'any', arch: 'any' },
    });

    let coreCalled = false;
    const manager = new ReleaseUpgradeManager({
      projectRoot: fakeRepo,
      nodesFilePath,
      userDataDir: fakeRepo,
      listRegisteredNodes: () => [vpsNode],
      probeAllNodes: async () => [
        {
          node: vpsNode,
          online: true,
          latencyMs: 5,
          checkedAt: new Date().toISOString(),
          info: {
            node_id: 'shanghai-vps',
            profile: 'default',
            version: '0.9.1',
            device: {
              hostname: 'shanghai-vps',
              platform: 'linux',
              arch: 'x64',
              os_release: '6.8.0',
              cpu_model: 'CPU',
              cpu_cores: 2,
              memory_total_gb: 4,
              gpu_hint: 'none',
              device_fingerprint: 'fp-sh',
              detected_profile: 'default',
            },
            pressure_level: 'normal',
            active_model_workers: 0,
            effective_model_limit: 1,
            active_tool_workers: 0,
            max_tool_workers: 2,
            queued_jobs: 0,
            max_queue_size: 8,
            backends_ok: true,
            capabilities: [],
            enabled_roles: ['general/tool_runner'],
            readonly_roles: ['general/tool_runner'],
            timestamp: new Date().toISOString(),
          },
        },
      ],
      createBackup: async (outDir) => ({ backupDir: outDir }),
      canUseDeploymentCoreForSsh: () => false,
      upgradeNodeViaDeploymentCore: async () => {
        coreCalled = true;
        return { message: 'unexpected-core' };
      },
      fetchImpl: (async (input: string | URL | Request) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (u.includes('/releases/latest') || u.includes('/releases/tags/')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v9.9.9',
              name: 'KestrelDock v9.9.9',
              html_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/tag/v9.9.9',
              assets: [
                {
                  name: archiveName,
                  size: archiveBytes.byteLength,
                  browser_download_url: `https://github.com/ShawnZhang82/KestrelDock/releases/download/v9.9.9/${archiveName}`,
                },
                {
                  name: manifestName,
                  size: Buffer.byteLength(manifestJson),
                  browser_download_url: `https://github.com/ShawnZhang82/KestrelDock/releases/download/v9.9.9/${manifestName}`,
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
        if (u.endsWith('.manifest.json')) {
          return new Response(manifestJson, { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (u.endsWith('SHA256SUMS.txt')) {
          return new Response(`${sha256}  ${archiveName}\n`, { status: 200 });
        }
        if (u.endsWith('.tar.gz')) {
          return new Response(new Uint8Array(archiveBytes), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof globalThis.fetch,
    });

    // Default must fail closed without invoking legacy push-release.mjs
    await manager.startUpgrade({
      scope: 'nodes',
      targetTag: 'v9.9.9',
      targetNodes: ['shanghai-vps'],
      force: true,
      confirm: true,
    });
    while (manager.getStatus().state === 'running') {
      await new Promise((r) => setTimeout(r, 20));
    }
    const blockedStatus = manager.getStatus();
    assert.equal(blockedStatus.state, 'failed');
    assert.match(blockedStatus.node_results[0]?.message ?? '', /push-release\.mjs fallback is disabled by default/);
    assert.equal(fs.existsSync(markerPath), false);
    assert.equal(coreCalled, false);

    // Explicit break-glass flag permits push-release.mjs with --force
    await manager.startUpgrade({
      scope: 'nodes',
      targetTag: 'v9.9.9',
      targetNodes: ['shanghai-vps'],
      force: true,
      confirm: true,
      allowLegacySshPushScript: true,
    });
    while (manager.getStatus().state === 'running') {
      await new Promise((r) => setTimeout(r, 20));
    }
    const status = manager.getStatus();
    assert.equal(status.state, 'succeeded', `Expected SSH break-glass succeeded, got ${status.state}: ${JSON.stringify(status.node_results)}`);
    assert.equal(coreCalled, false);
    const pushArgs = JSON.parse(await fsp.readFile(markerPath, 'utf8')) as string[];
    assert.ok(pushArgs.includes('--node'));
    assert.ok(pushArgs.includes('shanghai-vps'));
    assert.ok(pushArgs.includes('--force'));
  });

  it('routes multi-node upgrades through DeploymentRolloutController with canary fail-stop', async () => {
    const hubDir = path.join(tmpDir, 'hub-rollout');
    const nodesFilePath = path.join(hubDir, 'nodes.yaml');
    const archiveName = 'kestreldock-v9.9.9-universal.tar.gz';
    const manifestName = `${archiveName}.manifest.json`;
    const archiveBytes = Buffer.from('mock-rollout-archive', 'utf8');
    const sha256 = createHash('sha256').update(archiveBytes).digest('hex');
    const targetCommit = 'fedcba9876543210fedcba9876543210fedcba98';
    const manifestJson = JSON.stringify({
      schemaVersion: 1,
      package: 'kestreldock',
      version: '9.9.9',
      gitCommit: targetCommit,
      dirty: false,
      deployable: true,
      sha256,
      target: { platform: 'any', arch: 'any' },
    });

    const nodeA = {
      id: 'node-a',
      title: 'Node A',
      url: 'http://127.0.0.1:8790',
      enabled: true,
      readonly_only: false,
      priority: 10,
      trust_zone: 'private_lan' as const,
      allow_private_http: true,
      tags: [],
      timeout_seconds: 60,
    };
    const nodeB = { ...nodeA, id: 'node-b', title: 'Node B' };

    const makeProbeFor = (n: typeof nodeA) => ({
      node: n,
      online: true,
      latencyMs: 5,
      checkedAt: new Date().toISOString(),
      info: {
        node_id: n.id,
        profile: 'default',
        version: '0.9.1',
        git_commit: '1111111111111111111111111111111111111111',
        pressure_level: 'normal' as const,
        active_model_workers: 0,
        effective_model_limit: 1,
        active_tool_workers: 0,
        max_tool_workers: 2,
        queued_jobs: 0,
        max_queue_size: 8,
        backends_ok: true,
        capabilities: [],
        enabled_roles: ['general/tool_runner'],
        readonly_roles: ['general/tool_runner'],
        timestamp: new Date().toISOString(),
        deployment_runtime: { managed: true, active_release: 'v0.9.1' },
      },
    });

    await fsp.mkdir(hubDir, { recursive: true });
    let capturedCanary: string | undefined;
    let capturedBatchSize: number | undefined;
    const manager = new ReleaseUpgradeManager({
      projectRoot: hubDir,
      nodesFilePath,
      userDataDir: hubDir,
      listRegisteredNodes: () => [nodeA, nodeB],
      probeAllNodes: async () => [makeProbeFor(nodeA), makeProbeFor(nodeB)],
      createBackup: async (outDir) => ({ backupDir: outDir }),
      executeRolloutViaDeploymentCore: async (params) => {
        capturedCanary = params.canaryNodeId;
        capturedBatchSize = params.batchSize;
        return {
          ok: false,
          channel: 'stable',
          release_id: params.targetTag,
          version: params.targetVersion,
          expected_commit: params.expectedCommit,
          canary_node_id: 'node-b',
          halted_on_failure: true,
          succeeded_count: 0,
          failed_count: 1,
          skipped_count: 1,
          nodes: [
            {
              node_id: 'node-b',
              phase: 'canary',
              channel: 'stable',
              status: 'failed',
              version: params.targetVersion,
              expected_commit: params.expectedCommit,
              rollback_attempted: true,
              rollback_verified: true,
              error_code: 'health_commit_mismatch',
            },
            {
              node_id: 'node-a',
              phase: 'batch',
              channel: 'stable',
              status: 'skipped_fail_stop',
              version: params.targetVersion,
              expected_commit: params.expectedCommit,
              error_code: 'halted_after_canary_failure',
            },
          ],
        };
      },
      fetchImpl: (async (input: string | URL | Request) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (u.includes('/releases/latest') || u.includes('/releases/tags/')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v9.9.9',
              name: 'KestrelDock v9.9.9',
              html_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/tag/v9.9.9',
              assets: [
                { name: archiveName, size: archiveBytes.byteLength, browser_download_url: `https://github.com/ShawnZhang82/KestrelDock/releases/download/v9.9.9/${archiveName}` },
                { name: manifestName, size: Buffer.byteLength(manifestJson), browser_download_url: `https://github.com/ShawnZhang82/KestrelDock/releases/download/v9.9.9/${manifestName}` },
                { name: 'SHA256SUMS.txt', size: 100, browser_download_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v9.9.9/SHA256SUMS.txt' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (u.endsWith('.manifest.json')) return new Response(manifestJson, { status: 200 });
        if (u.endsWith('SHA256SUMS.txt')) return new Response(`${sha256}  ${archiveName}\n`, { status: 200 });
        if (u.endsWith('.tar.gz')) return new Response(new Uint8Array(archiveBytes), { status: 200 });
        return new Response('not found', { status: 404 });
      }) as typeof globalThis.fetch,
    });

    await manager.startUpgrade({
      scope: 'nodes',
      targetTag: 'v9.9.9',
      canaryNodeId: 'node-b',
      batchSize: 2,
      confirm: true,
    });
    while (manager.getStatus().state === 'running') {
      await new Promise((r) => setTimeout(r, 20));
    }
    const status = manager.getStatus();
    assert.equal(capturedCanary, 'node-b');
    assert.equal(capturedBatchSize, 2);
    assert.equal(status.state, 'failed');
    const byId = new Map(status.node_results.map((r) => [r.node_id, r]));
    assert.equal(byId.get('node-b')?.status, 'failed');
    assert.match(byId.get('node-b')?.message ?? '', /rollback_verified=true/);
    assert.equal(byId.get('node-a')?.status, 'skipped');
    assert.match(byId.get('node-a')?.message ?? '', /fail-stop/);
  });
});
