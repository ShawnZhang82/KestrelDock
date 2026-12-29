import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { stringify as stringifyYaml } from 'yaml';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { getDefaultEditionProfile } from '../../dispatcher/core/edition-profile.js';
import {
  buildOnlineUpgradePlan,
  classifyReleaseAsset,
  compareSemver,
  parseSha256SumsForAsset,
  ReleaseUpgradeManager,
  verifyAndCacheReleaseTarball,
  checkLatestGitHubRelease,
  filterUpgradeDirtyStatus,
  getHubRestartCommand,
  pruneReleaseCache,
  shouldSkipHubForNodeFailure,
} from '../../dispatcher/core/release-updater.js';
import { GatewayAuthStore } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('GitHub Latest Release Checker & Dynamic Online-Node Manual Upgrade', () => {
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

  function makeMockGitHubFetch(latestTag: string): typeof globalThis.fetch {
    return (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      assert.ok(url.includes('/releases/latest') || url.includes('/releases/tags/'));
      return new Response(
        JSON.stringify({
          tag_name: latestTag,
          name: `KestrelDock ${latestTag}`,
          html_url: `https://github.com/ShawnZhang82/KestrelDock/releases/tag/${latestTag}`,
          published_at: '2026-12-20T15:00:00Z',
          body: 'Release highlights for manual upgrade testing.',
          assets: [
            {
              name: `kestreldock-${latestTag}-linux-x64.tar.gz`,
              size: 4_800_000,
              browser_download_url: `https://github.com/ShawnZhang82/KestrelDock/releases/download/${latestTag}/kestreldock-${latestTag}-linux-x64.tar.gz`,
            },
            {
              name: `kestreldock-${latestTag}-linux-x64.tar.gz.manifest.json`,
              size: 512,
              browser_download_url: `https://github.com/ShawnZhang82/KestrelDock/releases/download/${latestTag}/kestreldock-${latestTag}-linux-x64.tar.gz.manifest.json`,
            },
            {
              name: 'evil-asset.tar.gz',
              size: 100,
              browser_download_url: 'https://evil.example.com/payload.tar.gz',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof globalThis.fetch;
  }

  async function setup(allowRemote: boolean, latestTag = 'v9.9.9') {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-release-updater-'));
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
        releaseFetchImpl: makeMockGitHubFetch(latestTag),
      },
    );
    await dispatcher.init();
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote });
    const baseUrl = (await web.start()).url;
    return { paths, baseUrl };
  }

  it('compares SemVer cleanly and filters untrusted download asset origins', () => {
    assert.ok(compareSemver('0.8.0', '0.7.0') > 0);
    assert.equal(compareSemver('v0.7.0', '0.7.0'), 0);
    assert.ok(compareSemver('0.7.0-rc.1', '0.7.0') < 0);
    assert.equal(
      classifyReleaseAsset({
        name: 'kestreldock-v9.9.9-linux-x64.tar.gz',
        size: 1000,
        browser_download_url: 'http://github.com/insecure.tar.gz',
      }),
      null,
    );
    assert.equal(
      classifyReleaseAsset({
        name: 'kestreldock-v9.9.9-linux-x64.tar.gz',
        size: 1000,
        browser_download_url: 'https://evil.example.com/kestreldock-v9.9.9-linux-x64.tar.gz',
      }),
      null,
    );
    const ok = classifyReleaseAsset({
      name: 'kestreldock-v9.9.9-linux-x64.tar.gz',
      size: 1000,
      browser_download_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v9.9.9/kestreldock-v9.9.9-linux-x64.tar.gz',
    });
    assert.equal(ok?.kind, 'deploy_archive');
    assert.equal(ok?.platform, 'linux');
    assert.equal(ok?.arch, 'x64');
  });

  it('checks GitHub latest release, previews dynamic online-node upgrade plan, requires confirm=true, and renders Dashboard update UI', async () => {
    const { paths, baseUrl } = await setup(false, 'v9.9.9');

    // Start one mock online node running an older version (0.5.0)
    const mockPeer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          node_id: 'worker-online',
          profile: 'cross-platform-llamacpp',
          version: '0.5.0',
          edition_profile: getDefaultEditionProfile('pro'),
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

    // Register 3 dynamic nodes: 1 online deployable, 1 offline deployable, 1 development-protected
    await dispatcher!.nodeFederation.saveNode({
      id: 'worker-online',
      title: 'Online Worker',
      url: `http://127.0.0.1:${peerAddr.port}`,
      trust_zone: 'private_lan',
      allow_private_http: true,
      deployment_transport: { provider: 'ssh', host: '100.64.0.10', port: 22, username: 'ubuntu' },
    });
    await dispatcher!.nodeFederation.saveNode({
      id: 'worker-offline',
      title: 'Offline Worker',
      url: 'http://127.0.0.1:1',
      trust_zone: 'private_lan',
      allow_private_http: true,
      deployment_transport: { provider: 'ssh', host: '100.64.0.11', port: 22, username: 'ubuntu' },
    });
    await dispatcher!.nodeFederation.saveNode({
      id: 'mac-m5',
      title: 'Dev Mac',
      url: 'http://127.0.0.1:2',
      trust_zone: 'private_lan',
      allow_private_http: true,
      deployment_transport: { provider: 'ssh', host: '100.64.0.12', port: 22, username: 'dev' },
    });

    await fsp.writeFile(
      path.join(path.dirname(paths.nodesFile), 'deployment-profiles.yaml'),
      stringifyYaml({
        schema_version: 1,
        profiles: {
          'worker-online': {
            schema_version: 1,
            node_id: 'worker-online',
            owner: { scope: 'platform' },
            deploy_enabled: true,
            purpose: 'production',
            platform: { os: 'linux', architecture: 'x64', runtime: 'systemd' },
            adapter: 'linux_systemd',
            channel: 'stable',
            install: { service_name: 'kdk.service', service_manager: 'systemd', install_root: '/opt/kestreldock' },
            secret_refs: [],
          },
          'worker-offline': {
            schema_version: 1,
            node_id: 'worker-offline',
            owner: { scope: 'platform' },
            deploy_enabled: true,
            purpose: 'production',
            platform: { os: 'linux', architecture: 'x64', runtime: 'systemd' },
            adapter: 'linux_systemd',
            channel: 'stable',
            install: { service_name: 'kdk.service', service_manager: 'systemd', install_root: '/opt/kestreldock' },
            secret_refs: [],
          },
          'mac-m5': {
            schema_version: 1,
            node_id: 'mac-m5',
            owner: { scope: 'platform' },
            deploy_enabled: false,
            purpose: 'development',
            platform: { os: 'macos', architecture: 'arm64', runtime: 'launchd' },
            adapter: 'macos_launchd',
            channel: 'development',
            install: { service_name: 'not-configured', service_manager: 'launchd', install_root: '/not-configured' },
            secret_refs: [],
          },
        },
      }),
      { mode: 0o600 },
    );

    // 1. Legacy /legacy redirects to / and root serves v3 shell
    const legacyRes = await fetch(`${baseUrl}/legacy`, { redirect: 'manual' });
    assert.equal(legacyRes.status, 302);
    assert.equal(legacyRes.headers.get('location'), '/');
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const rootHtml = await htmlRes.text();
    assert.ok(rootHtml.includes('<div id="root">'));
    assert.ok(rootHtml.includes('/assets/app-'));

    // 2. GET /api/system/release/check detects v9.9.9 and filters evil asset URL
    const relRes = await fetch(`${baseUrl}/api/system/release/check?refresh=1`);
    assert.equal(relRes.status, 200);
    const relBody = (await relRes.json()) as {
      release: { update_available: boolean; latest_tag: string; assets: Array<{ name: string }> };
    };
    assert.equal(relBody.release.update_available, true);
    assert.equal(relBody.release.latest_tag, 'v9.9.9');
    assert.equal(relBody.release.assets.some((a) => a.name === 'evil-asset.tar.gz'), false);
    assert.equal(relBody.release.assets.length, 2);

    // 3. POST /api/system/upgrade dry_run discovers only worker-online as eligible
    const dryRes = await fetch(`${baseUrl}/api/system/upgrade`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all', dry_run: true }),
    });
    assert.equal(dryRes.status, 200);
    const dryBody = (await dryRes.json()) as {
      plan: {
        eligible_node_count: number;
        nodes: Array<{ node_id: string; action: string; reason_code: string }>;
      };
    };
    assert.equal(dryBody.plan.eligible_node_count, 1);
    assert.ok(dryBody.plan.nodes.some((n) => n.node_id === 'worker-online' && n.action === 'upgrade'));
    assert.ok(dryBody.plan.nodes.some((n) => n.node_id === 'worker-offline' && n.reason_code === 'node_offline'));
    assert.ok(dryBody.plan.nodes.some((n) => n.node_id === 'mac-m5' && n.reason_code === 'deployment_disabled'));

    // 4. POST /api/system/upgrade without confirm=true fails closed (400)
    const unconfirmed = await fetch(`${baseUrl}/api/system/upgrade`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'nodes', confirm: false }),
    });
    assert.equal(unconfirmed.status, 400);

    // 5. GET /api/system/upgrade/status returns idle initially
    const stRes = await fetch(`${baseUrl}/api/system/upgrade/status`);
    assert.equal(stRes.status, 200);
    const stBody = (await stRes.json()) as { job: { state: string } };
    assert.equal(stBody.job.state, 'idle');
  });

  it('enforces platform-operator authorization on release check and upgrade routes when allowRemote=true', async () => {
    const { paths, baseUrl } = await setup(true, 'v9.9.9');
    const authStore = new GatewayAuthStore(paths.gatewayFile);
    const masterToken = authStore.rotateMasterToken().master_token;
    const tenantClient = authStore.createOAuthClient({
      name: 'upgrade-non-operator',
      readOnly: false,
      tenantId: 'tenant-upg-1',
    });
    const tenantToken = authStore.issueAccessToken({
      clientId: tenantClient.client_id,
      readOnly: false,
      tenantId: tenantClient.tenant_id,
    }).access_token;

    assert.equal((await fetch(`${baseUrl}/api/system/release/check`)).status, 401);
    assert.equal(
      (await fetch(`${baseUrl}/api/system/release/check`, { headers: { Authorization: `Bearer ${tenantToken}` } })).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/system/upgrade`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tenantToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope: 'nodes', dry_run: true }),
        })
      ).status,
      403,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/system/release/check`, { headers: { Authorization: `Bearer ${masterToken}` } })).status,
      200,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/system/upgrade/status`, { headers: { Authorization: `Bearer ${masterToken}` } })).status,
      200,
    );
  });

  it('classifies universal pure-JS deploy archives and manifests as platform/arch any', () => {
    const archive = classifyReleaseAsset({
      name: 'kestreldock-v0.7.4-universal.tar.gz',
      size: 5_100_000,
      browser_download_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.7.4/kestreldock-v0.7.4-universal.tar.gz',
    });
    assert.ok(archive);
    assert.equal(archive.kind, 'deploy_archive');
    assert.equal(archive.platform, 'any');
    assert.equal(archive.arch, 'any');

    const manifest = classifyReleaseAsset({
      name: 'kestreldock-v0.7.4-universal.tar.gz.manifest.json',
      size: 700,
      browser_download_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.7.4/kestreldock-v0.7.4-universal.tar.gz.manifest.json',
    });
    assert.ok(manifest);
    assert.equal(manifest.kind, 'deploy_manifest');
    assert.equal(manifest.platform, 'any');
    assert.equal(manifest.arch, 'any');
  });

  it('parses SHA256SUMS.txt safely and validates verifyAndCacheReleaseTarball origins and extensions', async () => {
    const validHash = 'd11a02f72abe1ac3fc54b8b9ea9c01d590e702cfcb4e373f028a46c45895f8c5';
    const otherHash = 'cae7479d0a13d6af7f0d5a7c2d14206f6f5304b32c8ba430ed6b4d4e2d3d2d61';
    const sums = [
      '# comment line',
      `${validHash}  kestreldock-0.9.1.tgz`,
      `${otherHash} *kestreldock-v0.9.1-universal.tar.gz`,
      'not-a-hash  broken.tgz',
    ].join('\n');

    assert.equal(parseSha256SumsForAsset(sums, 'kestreldock-0.9.1.tgz'), validHash);
    assert.equal(parseSha256SumsForAsset(sums, 'kestreldock-v0.9.1-universal.tar.gz'), otherHash);
    assert.equal(parseSha256SumsForAsset(sums, 'missing.tgz'), null);
    assert.equal(parseSha256SumsForAsset(sums, 'broken.tgz'), null);

    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-cache-guard-'));
    try {
      await assert.rejects(() =>
        verifyAndCacheReleaseTarball({
          spec: {
            releaseId: 'v0.9.1',
            targetTag: 'v0.9.1',
            targetVersion: '0.9.1',
            tarballName: 'kestreldock-v0.9.1-universal.tar.gz',
            tarballUrl: 'https://evil.example.com/kestreldock-v0.9.1-universal.tar.gz',
            expectedSha256: validHash,
          },
          cacheRootDir: cacheDir,
        }),
      );
      await assert.rejects(() =>
        verifyAndCacheReleaseTarball({
          spec: {
            releaseId: 'v0.9.1',
            targetTag: 'v0.9.1',
            targetVersion: '0.9.1',
            tarballName: 'kestreldock-v0.9.1-universal.tar.gz',
            tarballUrl: 'http://github.com/ShawnZhang82/KestrelDock/releases/download/v0.9.1/kestreldock-v0.9.1-universal.tar.gz',
            expectedSha256: validHash,
          },
          cacheRootDir: cacheDir,
        }),
      );
      await assert.rejects(() =>
        verifyAndCacheReleaseTarball({
          spec: {
            releaseId: 'v0.9.1',
            targetTag: 'v0.9.1',
            targetVersion: '0.9.1',
            tarballName: 'kestreldock-v0.9.1-universal.tar.gz',
            tarballUrl: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.9.1/kestreldock-v0.9.1-universal.tar.gz',
            expectedSha256: 'abc123',
          },
          cacheRootDir: cacheDir,
        }),
      );
      await assert.rejects(() =>
        verifyAndCacheReleaseTarball({
          spec: {
            releaseId: 'v0.9.1',
            targetTag: 'v0.9.1',
            targetVersion: '0.9.1',
            tarballName: 'kestreldock-v0.9.1-universal.zip',
            tarballUrl: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.9.1/kestreldock-v0.9.1-universal.zip',
            expectedSha256: validHash,
          },
          cacheRootDir: cacheDir,
        }),
      );
    } finally {
      await fsp.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('defaults new online nodes to Hub-managed federation_agent upgrades while preserving SSH and opt-out rules', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-default-managed-'));
    try {
      const nodesFilePath = path.join(dir, 'nodes.yaml');
      const profilesPath = path.join(dir, 'deployment-profiles.yaml');
      await fsp.writeFile(
        profilesPath,
        stringifyYaml({
          schema_version: 1,
          profiles: {
            'vps-ssh': {
              schema_version: 1,
              node_id: 'vps-ssh',
              owner: { scope: 'platform' },
              deploy_enabled: true,
              purpose: 'production',
              platform: { os: 'linux', architecture: 'x64', runtime: 'systemd' },
              adapter: 'linux_systemd',
              channel: 'stable',
              install: { service_name: 'kdk.service', service_manager: 'systemd', install_root: '/opt/kestreldock' },
              secret_refs: [],
            },
            'allen-laptop': {
              schema_version: 1,
              node_id: 'allen-laptop',
              owner: { scope: 'platform' },
              deploy_enabled: true,
              purpose: 'production',
              platform: { os: 'windows', architecture: 'x64', runtime: 'scheduled_task' },
              adapter: 'windows_scheduled_task',
              channel: 'stable',
              install: { service_name: 'KestrelDockServe', service_manager: 'scheduled_task', install_root: 'C:\\Users\\56435\\.kestreldock' },
              secret_refs: [],
            },
            'mac-m5': {
              schema_version: 1,
              node_id: 'mac-m5',
              owner: { scope: 'platform' },
              deploy_enabled: false,
              purpose: 'development',
              platform: { os: 'macos', architecture: 'arm64', runtime: 'launchd' },
              adapter: 'macos_launchd',
              channel: 'development',
              install: { service_name: 'not-configured', service_manager: 'launchd', install_root: '/not-configured' },
              secret_refs: [],
            },
          },
        }),
        { mode: 0o600 },
      );

      const baseNode = {
        enabled: true,
        readonly_only: false,
        trust_zone: 'private_lan' as const,
        allow_private_http: true,
        priority: 10,
        tags: [],
        timeout_seconds: 300,
      };
      const registeredNodes = [
        {
          ...baseNode,
          id: 'vps-ssh',
          title: 'VPS SSH',
          url: 'http://100.64.0.1:8790',
          deployment_transport: { provider: 'ssh' as const, host: '100.64.0.1', port: 22, username: 'ubuntu' },
        },
        {
          ...baseNode,
          id: 'allen-laptop',
          title: 'Allen Laptop',
          url: 'http://100.64.0.2:8790',
          deployment_transport: { provider: 'kdk_agent' as const, control_channel_id: 'federation:allen-laptop' },
        },
        {
          ...baseNode,
          id: 'brand-new-node',
          title: 'Brand New Node',
          url: 'http://100.64.0.3:8790',
        },
        {
          ...baseNode,
          id: 'readonly-node',
          title: 'Readonly Node',
          url: 'http://100.64.0.4:8790',
          readonly_only: true,
        },
        {
          ...baseNode,
          id: 'mac-m5',
          title: 'Dev Mac',
          url: 'http://100.64.0.5:8790',
        },
      ];

      const makeProbe = (node: typeof registeredNodes[number], version: string, platform: 'linux' | 'darwin' | 'win32', arch: string) => ({
        node,
        online: true,
        latencyMs: 5,
        checkedAt: new Date().toISOString(),
        info: {
          node_id: node.id,
          profile: 'default',
          version,
          device: {
            hostname: node.id,
            platform,
            arch,
            os_release: 'test',
            cpu_model: 'test',
            cpu_cores: 4,
            memory_total_gb: 8,
            gpu_hint: 'none',
            device_fingerprint: 'fp',
            detected_profile: 'default',
          },
          pressure_level: 'normal' as const,
          active_model_workers: 0,
          effective_model_limit: 0,
          active_tool_workers: 0,
          max_tool_workers: 2,
          queued_jobs: 0,
          max_queue_size: 16,
          backends_ok: false,
          capabilities: [],
          enabled_roles: ['general/tool_runner'],
          readonly_roles: ['general/tool_runner'],
          timestamp: new Date().toISOString(),
        },
      });

      const probes = [
        makeProbe(registeredNodes[0]!, '0.9.0', 'linux', 'x64'),
        makeProbe(registeredNodes[1]!, '0.9.0', 'win32', 'x64'),
        makeProbe(registeredNodes[2]!, '0.9.0', 'linux', 'arm64'),
        makeProbe(registeredNodes[3]!, '0.9.0', 'linux', 'x64'),
        makeProbe(registeredNodes[4]!, '0.9.0', 'darwin', 'arm64'),
      ];

      const archiveBytes = Buffer.from('mock-universal-deploy-archive-bytes', 'utf8');
      const archiveName = 'kestreldock-v0.9.1-universal.tar.gz';
      const manifestName = `${archiveName}.manifest.json`;
      const archiveUrl = `https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.9.1/${archiveName}`;
      const manifestUrl = `https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.9.1/${manifestName}`;
      const archiveSha = createHash('sha256').update(archiveBytes).digest('hex');
      const releaseCommit = 'abcdef1234567890abcdef1234567890abcdef12';
      const manifestJson = JSON.stringify({
        schemaVersion: 1,
        package: 'kestreldock',
        version: '0.9.1',
        gitCommit: releaseCommit,
        dirty: false,
        deployable: true,
        sha256: archiveSha,
        target: { platform: 'any', arch: 'any' },
      });
      const release = {
        checked_at: new Date().toISOString(),
        repo: 'ShawnZhang82/KestrelDock',
        current_version: '0.9.1',
        latest_version: '0.9.1',
        latest_tag: 'v0.9.1',
        update_available: false,
        release_name: 'KestrelDock v0.9.1',
        release_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/tag/v0.9.1',
        published_at: '2026-12-22T13:12:22Z',
        release_notes: null,
        assets: [
          {
            name: archiveName,
            size: archiveBytes.byteLength,
            download_url: archiveUrl,
            platform: 'any' as const,
            arch: 'any' as const,
            kind: 'deploy_archive' as const,
          },
          {
            name: manifestName,
            size: Buffer.byteLength(manifestJson),
            download_url: manifestUrl,
            platform: 'any' as const,
            arch: 'any' as const,
            kind: 'deploy_manifest' as const,
          },
          {
            name: 'SHA256SUMS.txt',
            size: 200,
            download_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.9.1/SHA256SUMS.txt',
            platform: null,
            arch: null,
            kind: 'checksum' as const,
          },
        ],
        error: null,
      };

      const plan = buildOnlineUpgradePlan({
        scope: 'nodes',
        targetTag: 'v0.9.1',
        release,
        registeredNodes,
        probes,
        nodesFilePath,
      });
      const byId = new Map(plan.nodes.map((n) => [n.node_id, n]));
      assert.equal(plan.eligible_node_count, 3);
      assert.equal(byId.get('vps-ssh')?.deploy_method, 'ssh_release');
      assert.equal(byId.get('vps-ssh')?.profile_source, 'explicit');
      assert.equal(byId.get('vps-ssh')?.reason_code, 'eligible_online_node');

      assert.equal(byId.get('allen-laptop')?.deploy_method, 'federation_agent');
      assert.equal(byId.get('allen-laptop')?.profile_source, 'explicit');
      assert.equal(byId.get('allen-laptop')?.platform, 'windows');
      assert.equal(byId.get('allen-laptop')?.reason_code, 'eligible_agent_node');

      assert.equal(byId.get('brand-new-node')?.deploy_method, 'federation_agent');
      assert.equal(byId.get('brand-new-node')?.profile_source, 'default_managed');
      assert.equal(byId.get('brand-new-node')?.platform, 'linux');
      assert.equal(byId.get('brand-new-node')?.reason_code, 'eligible_default_managed_node');

      assert.equal(byId.get('readonly-node')?.action, 'skip');
      assert.equal(byId.get('readonly-node')?.reason_code, 'node_readonly');

      assert.equal(byId.get('mac-m5')?.action, 'skip');
      assert.equal(byId.get('mac-m5')?.reason_code, 'deployment_disabled');

      // Unmanaged agent node without SSH must be skipped as deployment_misconfigured
      const unmanagedNode = {
        id: 'gcp-unmanaged',
        title: 'GCP Unmanaged',
        url: 'http://100.64.0.6:8790',
        enabled: true,
        readonly_only: false,
        trust_zone: 'private_lan' as const,
        allow_private_http: true,
        priority: 20,
        tags: [],
        timeout_seconds: 60,
        description: '',
        deployment_transport: { provider: 'kdk_agent' as const, control_channel_id: 'federation:gcp-unmanaged' },
      };
      const driftNode = {
        id: 'drift-node',
        title: 'Drift Node',
        url: 'http://100.64.0.7:8790',
        enabled: true,
        readonly_only: false,
        trust_zone: 'private_lan' as const,
        allow_private_http: true,
        priority: 20,
        tags: [],
        timeout_seconds: 60,
        description: '',
      };
      const extraPlan = buildOnlineUpgradePlan({
        scope: 'nodes',
        targetTag: 'v0.9.1',
        targetCommit: releaseCommit,
        release,
        registeredNodes: [unmanagedNode, driftNode],
        probes: [
          {
            ...makeProbe(unmanagedNode, '0.9.0', 'linux', 'x64'),
            info: {
              ...makeProbe(unmanagedNode, '0.9.0', 'linux', 'x64').info!,
              deployment_runtime: { managed: false },
            },
          },
          {
            ...makeProbe(driftNode, '0.9.1', 'linux', 'x64'),
            info: {
              ...makeProbe(driftNode, '0.9.1', 'linux', 'x64').info!,
              git_commit: '0000000000000000000000000000000000000001',
              deployment_runtime: { managed: true, active_release: 'v0.9.1' },
            },
          },
        ],
        nodesFilePath,
      });
      const extraById = new Map(extraPlan.nodes.map((n) => [n.node_id, n]));
      assert.equal(extraById.get('gcp-unmanaged')?.action, 'skip');
      assert.equal(extraById.get('gcp-unmanaged')?.reason_code, 'deployment_misconfigured');
      assert.equal(extraById.get('drift-node')?.action, 'upgrade');
      assert.equal(extraById.get('drift-node')?.reason_code, 'eligible_commit_drift');

      // Verify startUpgrade routes federation_agent nodes through upgradeNodeViaFederation
      // with SHA-256 + manifest-pinned universal deploy archive and real gitCommit
      const called: Array<{
        nodeId: string;
        platform: string;
        expectedSha256: string;
        expectedCommit?: string;
        tarballUrl: string;
        allowDowngrade?: boolean;
      }> = [];
      const manager = new ReleaseUpgradeManager({
        projectRoot: PROJECT_ROOT,
        nodesFilePath,
        userDataDir: dir,
        listRegisteredNodes: () => registeredNodes,
        probeAllNodes: async () => probes,
        createBackup: async (outDir) => ({ backupDir: outDir }),
        upgradeNodeViaFederation: async (p) => {
          called.push({
            nodeId: p.nodeId,
            platform: p.platform,
            expectedSha256: p.expectedSha256,
            expectedCommit: p.expectedCommit,
            tarballUrl: p.tarballUrl,
            allowDowngrade: p.allowDowngrade,
          });
          return { message: `ok:${p.nodeId}` };
        },
        fetchImpl: (async (input: string | URL | Request) => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (u.includes('/releases/latest') || u.includes('/releases/tags/')) {
            return new Response(
              JSON.stringify({
                tag_name: 'v0.9.1',
                name: 'KestrelDock v0.9.1',
                html_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/tag/v0.9.1',
                assets: [
                  {
                    name: archiveName,
                    size: archiveBytes.byteLength,
                    browser_download_url: archiveUrl,
                  },
                  {
                    name: manifestName,
                    size: Buffer.byteLength(manifestJson),
                    browser_download_url: manifestUrl,
                  },
                  {
                    name: 'SHA256SUMS.txt',
                    size: 200,
                    browser_download_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.9.1/SHA256SUMS.txt',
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
            return new Response(`${archiveSha}  ${archiveName}\n`, { status: 200 });
          }
          if (u.endsWith('.tar.gz')) {
            return new Response(new Uint8Array(archiveBytes), { status: 200 });
          }
          return new Response('not found', { status: 404 });
        }) as typeof globalThis.fetch,
      });

      await manager.startUpgrade({
        scope: 'nodes',
        targetTag: 'v0.9.1',
        targetNodes: ['allen-laptop', 'brand-new-node'],
        confirm: true,
      });
      while (manager.getStatus().state === 'running') {
        await new Promise((r) => setTimeout(r, 20));
      }
      const status = manager.getStatus();
      assert.equal(status.state, 'succeeded', `Expected succeeded, got ${status.state}: ${JSON.stringify(status.node_results)}`);
      assert.equal(called.length, 2);
      assert.deepEqual(called[0], {
        nodeId: 'allen-laptop',
        platform: 'windows',
        expectedSha256: archiveSha,
        expectedCommit: releaseCommit,
        tarballUrl: archiveUrl,
        allowDowngrade: false,
      });
      assert.deepEqual(called[1], {
        nodeId: 'brand-new-node',
        platform: 'linux',
        expectedSha256: archiveSha,
        expectedCommit: releaseCommit,
        tarballUrl: archiveUrl,
        allowDowngrade: false,
      });
      const cachedArchivePath = path.join(dir, 'release-cache', 'v0.9.1', archiveName);
      const cachedBytes = await fsp.readFile(cachedArchivePath);
      assert.equal(createHash('sha256').update(cachedBytes).digest('hex'), archiveSha);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});


describe('Release upgrade target and cross-platform regressions', () => {
  it('fetches a custom target release by tag instead of latest', async () => {
    const requested: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requested.push(url);
      assert.ok(url.endsWith('/releases/tags/v0.8.0'));
      return new Response(JSON.stringify({
        tag_name: 'v0.8.0', name: 'v0.8.0', assets: [],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const result = await checkLatestGitHubRelease({ targetTag: 'v0.8.0', fetchImpl });
    assert.equal(result.error, null);
    assert.equal(result.latest_tag, 'v0.8.0');
    assert.deepEqual(requested, ['https://api.github.com/repos/ShawnZhang82/KestrelDock/releases/tags/v0.8.0']);
  });

  it('rejects a mismatched target release tag', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ tag_name: 'v9.9.9', assets: [] }), { status: 200 })) as typeof globalThis.fetch;
    const result = await checkLatestGitHubRelease({ targetTag: 'v0.8.0', fetchImpl });
    assert.match(result.error ?? '', /does not match/);
  });

  it('filters only the known runtime cache from dirty status', () => {
    assert.deepEqual(filterUpgradeDirtyStatus('?? node-compile-cache/cache.bin\n'), []);
    assert.deepEqual(filterUpgradeDirtyStatus(' M dispatcher/core/release-updater.ts\n?? new-source.ts\n'), [
      ' M dispatcher/core/release-updater.ts',
      '?? new-source.ts',
    ]);
  });

  it('skips Hub after node failure unless explicitly overridden', () => {
    assert.equal(shouldSkipHubForNodeFailure('all', true, false), true);
    assert.equal(shouldSkipHubForNodeFailure('all', true, true), false);
    assert.equal(shouldSkipHubForNodeFailure('nodes', true, false), false);
    assert.equal(shouldSkipHubForNodeFailure('all', false, false), false);
  });

  it('uses launchctl on macOS and fails honestly on unsupported platforms', () => {
    const mac = getHubRestartCommand('darwin');
    assert.ok(mac);
    assert.match(mac.args.join(' '), /launchctl kickstart -k.*com\.kestreldock\.serve/);
    assert.equal(getHubRestartCommand('win32'), null);
    const linux = getHubRestartCommand('linux');
    assert.ok(linux);
    assert.match(linux.args.join(' '), /systemctl --user restart kdk-serve\.service && sleep 2 && systemctl --user restart kdk-web\.service/);
  });

  it('prunes old release-cache directories while keeping protected tags and skipping symlinks', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-prune-cache-'));
    try {
      for (const [tag, ageMs] of [
        ['v0.9.5', 50_000],
        ['v0.9.6', 40_000],
        ['v0.9.7', 30_000],
        ['v0.9.8', 20_000],
        ['v0.9.9', 10_000],
      ] as const) {
        const p = path.join(dir, tag);
        await fsp.mkdir(p, { recursive: true });
        const t = new Date(Date.now() - ageMs);
        await fsp.utimes(p, t, t);
      }
      await fsp.mkdir(path.join(dir, 'not-a-tag'), { recursive: true });
      await fsp.symlink('/tmp', path.join(dir, 'v0.9.4'));

      const removed = await pruneReleaseCache(dir, ['v0.9.5'], 3);
      assert.deepEqual(removed.sort(), ['v0.9.6', 'v0.9.7']);
      assert.equal(fs.existsSync(path.join(dir, 'v0.9.5')), true);
      assert.equal(fs.existsSync(path.join(dir, 'v0.9.8')), true);
      assert.equal(fs.existsSync(path.join(dir, 'v0.9.9')), true);
      assert.equal(fs.existsSync(path.join(dir, 'not-a-tag')), true);
      assert.equal(fs.lstatSync(path.join(dir, 'v0.9.4')).isSymbolicLink(), true);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps default previewUpgrade resilient to GitHub errors while failing closed on explicit targetTag or startUpgrade', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-preview-err-'));
    try {
      const manager = new ReleaseUpgradeManager({
        projectRoot: PROJECT_ROOT,
        nodesFilePath: path.join(dir, 'nodes.yaml'),
        userDataDir: dir,
        listRegisteredNodes: () => [],
        probeAllNodes: async () => [],
        createBackup: async (outDir) => ({ backupDir: outDir }),
        fetchImpl: (async () => new Response('rate limited', { status: 403 })) as typeof globalThis.fetch,
      });

      // Default preview without explicit targetTag still returns plan with release.error
      const plan = await manager.previewUpgrade({ scope: 'all', forceRefresh: true });
      assert.match(plan.release.error ?? '', /HTTP 403/);

      // Explicit targetTag fails closed in previewUpgrade
      await assert.rejects(
        () => manager.previewUpgrade({ scope: 'all', targetTag: 'v0.9.9', forceRefresh: true }),
        /Cannot resolve target release: GitHub API returned HTTP 403/,
      );

      // Actual startUpgrade fails closed even without explicit targetTag
      await assert.rejects(
        () => manager.startUpgrade({ scope: 'all', confirm: true }),
        /Cannot resolve target release: GitHub API returned HTTP 403/,
      );
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  async function createHubSelfUpgradeRepo(
    dir: string,
    opts: { lockfileChanged: boolean; omitNodeModules?: boolean; requireCleanNodeModules: boolean },
  ): Promise<string> {
    const git = (args: string[], cwd: string) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const originDir = path.join(dir, 'origin.git');
    const repoDir = path.join(dir, 'repo');
    await fsp.mkdir(originDir, { recursive: true });
    git(['init', '--bare', '-b', 'main', originDir], dir);
    git(['init', '-b', 'main', repoDir], dir);
    git(['config', 'user.email', 'kdk-test@example.com'], repoDir);
    git(['config', 'user.name', 'KDK Test'], repoDir);
    git(['remote', 'add', 'origin', originDir], repoDir);

    const writeManifests = (version: string) => {
      fs.writeFileSync(
        path.join(repoDir, 'package.json'),
        JSON.stringify({
          name: 'hub-ci-probe',
          version,
          scripts: { build: 'node build-check.cjs' },
        }, null, 2),
      );
      fs.writeFileSync(
        path.join(repoDir, 'package-lock.json'),
        JSON.stringify({
          name: 'hub-ci-probe',
          version,
          lockfileVersion: 3,
          requires: true,
          packages: { '': { name: 'hub-ci-probe', version } },
        }, null, 2),
      );
    };
    fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules/\nbuild-trace.log\n');
    fs.writeFileSync(
      path.join(repoDir, 'build-check.cjs'),
      [
        "const fs = require('node:fs');",
        "const mode = fs.readFileSync('expected-build-mode.txt', 'utf8').trim();",
        "const staleExists = fs.existsSync('node_modules/.stale-marker');",
        "const keepExists = fs.existsSync('node_modules/.keep-marker');",
        "fs.appendFileSync('build-trace.log', JSON.stringify({ mode, staleExists, keepExists }) + '\\n');",
        "if (mode === 'require_clean' && staleExists) { console.error('stale node_modules survived'); process.exit(1); }",
        "if (mode === 'require_keep' && !keepExists) { console.error('npm ci ran unexpectedly and removed node_modules'); process.exit(1); }",
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(repoDir, 'expected-build-mode.txt'),
      opts.requireCleanNodeModules ? 'require_clean' : 'require_keep',
    );
    writeManifests('9.9.8');
    git(['add', '.'], repoDir);
    git(['commit', '-m', 'base release'], repoDir);
    git(['tag', 'v9.9.8'], repoDir);
    const baseCommit = git(['rev-parse', 'HEAD'], repoDir);

    if (opts.lockfileChanged) writeManifests('9.9.9');
    else fs.writeFileSync(path.join(repoDir, 'README.md'), 'docs-only target change\n');
    git(['add', '.'], repoDir);
    git(['commit', '-m', 'target release'], repoDir);
    git(['tag', 'v9.9.9'], repoDir);
    git(['push', 'origin', 'main', '--tags'], repoDir);
    git(['checkout', '--detach', baseCommit], repoDir);

    if (!opts.omitNodeModules) {
      await fsp.mkdir(path.join(repoDir, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'node_modules', '.stale-marker'), 'stale');
      fs.writeFileSync(path.join(repoDir, 'node_modules', '.keep-marker'), 'keep');
    }
    return repoDir;
  }

  async function runHubSelfUpgrade(repoDir: string, dir: string) {
    const manager = new ReleaseUpgradeManager({
      projectRoot: repoDir,
      hubRuntimeRoot: repoDir,
      nodesFilePath: path.join(dir, 'nodes.yaml'),
      userDataDir: path.join(dir, 'userdata'),
      listRegisteredNodes: () => [],
      probeAllNodes: async () => [],
      createBackup: async (outDir) => ({ backupDir: outDir }),
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            tag_name: 'v9.9.9',
            name: 'KestrelDock v9.9.9',
            html_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/tag/v9.9.9',
            published_at: '2026-12-28T00:00:00Z',
            body: 'Hub self-upgrade dependency sync test',
            assets: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof globalThis.fetch,
    });
    await manager.startUpgrade({
      scope: 'hub',
      targetTag: 'v9.9.9',
      confirm: true,
      restartHubServices: false,
    });
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const s = manager.getStatus();
      if (s.state !== 'running' && s.state !== 'idle') return s;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('Hub self-upgrade timed out');
  }

  it('runs npm ci before npm run build during Hub self-upgrade when package-lock.json changes', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-hub-deps-lock-'));
    try {
      const repoDir = await createHubSelfUpgradeRepo(dir, { lockfileChanged: true, requireCleanNodeModules: true });
      const status = await runHubSelfUpgrade(repoDir, dir);
      assert.equal(status.state, 'succeeded', `job failed: ${status.error}\n${status.logs.join('\n')}`);
      assert.equal(status.hub_result?.status, 'succeeded');
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
      const tags = execFileSync('git', ['rev-list', '-n', '1', 'v9.9.9'], { cwd: repoDir, encoding: 'utf8' }).trim();
      assert.equal(head, tags);
      assert.ok(status.logs.some((l) => l.includes('npm ci') || l.includes('Installing Hub dependencies')));
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('skips npm ci during Hub self-upgrade when manifests are unchanged and node_modules exists', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-hub-deps-skip-'));
    try {
      const repoDir = await createHubSelfUpgradeRepo(dir, { lockfileChanged: false, requireCleanNodeModules: false });
      const status = await runHubSelfUpgrade(repoDir, dir);
      assert.equal(status.state, 'succeeded', `job failed: ${status.error}\n${status.logs.join('\n')}`);
      assert.ok(fs.existsSync(path.join(repoDir, 'node_modules', '.keep-marker')));
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('runs npm ci during Hub self-upgrade when node_modules is missing even if manifests unchanged', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-hub-deps-missing-'));
    try {
      const repoDir = await createHubSelfUpgradeRepo(dir, {
        lockfileChanged: false,
        omitNodeModules: true,
        requireCleanNodeModules: true,
      });
      const status = await runHubSelfUpgrade(repoDir, dir);
      assert.equal(status.state, 'succeeded', `job failed: ${status.error}\n${status.logs.join('\n')}`);
      assert.ok(status.logs.some((l) => l.includes('Hub dependencies synchronized via npm ci')));
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
