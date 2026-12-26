import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, it } from 'node:test';
import {
  AgentDeploymentHandler,
  DEFAULT_ALLOWED_DEPLOYMENT_DOWNLOAD_HOSTS,
  pruneManagedReleases,
} from '../../dispatcher/core/agent-deployment-handler.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import {
  createReleaseDownloadGrant,
  releaseDownloadPath,
  verifyReleaseDownloadGrant,
} from '../../dispatcher/core/release-download-grant.js';
import { ReleaseUpgradeManager } from '../../dispatcher/core/release-updater.js';
import { KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());
const execFileAsync = promisify(execFile);

describe('Hub signed Release cache endpoint', () => {
  let tmpDir = '';
  let dispatcher: KestrelDockDispatcher | null = null;
  let server: KestrelDockRemoteServer | null = null;

  afterEach(async () => {
    await server?.close();
    server = null;
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
    tmpDir = '';
  });

  async function setup() {
    tmpDir = await fsp.mkdtemp(path.join(PROJECT_ROOT, '.hub-release-cache-test-'));
    const base = loadConfig({ projectRoot: PROJECT_ROOT });
    const paths = {
      ...base.paths,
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
    dispatcher = new KestrelDockDispatcher({ projectRoot: PROJECT_ROOT }, {
      config: {
        ...base,
        paths,
        security: { ...base.security, allowedWorkspaces: [tmpDir] },
      },
      stateStore: new StateStore(paths.sqliteDb, paths.runsDir),
      platform: createGenericPlatformProvider(),
      backends: new Map(),
    });
    await dispatcher.init({ recoverOrphaned: false });
    await dispatcher.nodeFederation.saveNode({
      id: 'nanjing-vps',
      title: 'Nanjing',
      url: 'http://100.100.10.21:8790',
      token: 'node-credential-not-used-as-hub-secret',
      allow_private_http: true,
      deployment_transport: { provider: 'kdk_agent', control_channel_id: 'federation:nanjing-vps' },
    });
    server = new KestrelDockRemoteServer(dispatcher, { host: '127.0.0.1', port: 0, nodeId: 'kdk-hub' });
    const info = await server.start();
    return { baseUrl: info.url, credential: server.authStore.getEffectiveMasterToken() };
  }

  function grant(credential: string, baseUrl: string, overrides: Record<string, unknown> = {}) {
    return createReleaseDownloadGrant({
      nodeId: 'nanjing-vps',
      releaseId: 'v0.9.6',
      artifactName: 'release.tar.gz',
      sha256: createHash('sha256').update('verified-release-bytes').digest('hex'),
      downloadOrigin: new URL(baseUrl).origin,
      ...(overrides as Record<string, never>),
    }, credential);
  }

  it('streams only a signed, cached, digest-matching artifact', async () => {
    const { baseUrl, credential } = await setup();
    const cacheDir = path.join(tmpDir, 'release-cache', 'v0.9.6');
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.writeFile(path.join(cacheDir, 'release.tar.gz'), 'verified-release-bytes', { mode: 0o600 });
    const token = grant(credential, baseUrl);
    const res = await fetch(`${baseUrl}${releaseDownloadPath(token)}`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'verified-release-bytes');
    assert.equal(res.headers.get('x-kestreldock-sha256'), createHash('sha256').update('verified-release-bytes').digest('hex'));
    assert.equal(res.headers.get('cache-control'), 'private, no-store, max-age=0');
  });

  it('rejects expired, tampered, unknown-node, missing, wrong-digest, and symlinked artifacts', async () => {
    const { baseUrl, credential } = await setup();
    const cacheDir = path.join(tmpDir, 'release-cache', 'v0.9.6');
    await fsp.mkdir(cacheDir, { recursive: true });
    const artifact = path.join(cacheDir, 'release.tar.gz');
    await fsp.writeFile(artifact, 'verified-release-bytes', { mode: 0o600 });

    const expired = createReleaseDownloadGrant({
      nodeId: 'nanjing-vps', releaseId: 'v0.9.6', artifactName: 'release.tar.gz',
      sha256: createHash('sha256').update('verified-release-bytes').digest('hex'),
      downloadOrigin: new URL(baseUrl).origin,
    }, credential, { nowMs: Date.now() - 700_000 });
    assert.equal((await fetch(`${baseUrl}${releaseDownloadPath(expired)}`)).status, 403);

    const token = grant(credential, baseUrl);
    const tampered = `${token.slice(0, -2)}aa`;
    assert.equal((await fetch(`${baseUrl}${releaseDownloadPath(tampered)}`)).status, 403);

    await dispatcher!.nodeFederation.saveNode({
      id: 'tokyo-vps', title: 'Tokyo', url: 'http://100.100.10.22:8790', token: 'tokyo-test-token',
      allow_private_http: true,
      deployment_transport: { provider: 'kdk_agent', control_channel_id: 'federation:tokyo-vps' },
    });
    const wrongNode = grant(credential, baseUrl, { nodeId: 'tokyo-vps' });
    await fsp.rm(artifact);
    assert.equal((await fetch(`${baseUrl}${releaseDownloadPath(wrongNode)}`)).status, 404);

    await fsp.writeFile(artifact, 'tampered-bytes', { mode: 0o600 });
    assert.equal((await fetch(`${baseUrl}${releaseDownloadPath(token)}`)).status, 404);

    await fsp.rm(artifact);
    await fsp.symlink('/etc/passwd', artifact);
    assert.equal((await fetch(`${baseUrl}${releaseDownloadPath(token)}`)).status, 404);

    const wrongOriginStatus = await new Promise<number>((resolve, reject) => {
      const request = http.request({
        hostname: '127.0.0.1',
        port: new URL(baseUrl).port,
        path: releaseDownloadPath(token),
        headers: { Host: 'release.invalid' },
      }, (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode ?? 0));
      });
      request.on('error', reject);
      request.end();
    });
    assert.equal(wrongOriginStatus, 403);
    const unknownNode = grant(credential, baseUrl, { nodeId: 'unknown-node' });
    const unknownResponse = await fetch(`${baseUrl}${releaseDownloadPath(unknownNode)}`);
    assert.equal(unknownResponse.status, 403, await unknownResponse.text());
  });

  it('stages through an explicitly allowed loopback Hub and rejects unconfigured hosts, redirects, and bad digests', async () => {
    const { baseUrl, credential } = await setup();
    const source = path.join(tmpDir, 'source');
    const cliDir = path.join(source, 'package', 'dist', 'dispatcher', 'cli');
    await fsp.mkdir(cliDir, { recursive: true });
    await fsp.writeFile(path.join(cliDir, 'index.js'), 'console.log("staged");\n', 'utf8');
    const dependencyDir = path.join(source, 'package', 'node_modules', 'yaml');
    await fsp.mkdir(dependencyDir, { recursive: true });
    await fsp.writeFile(path.join(dependencyDir, 'package.json'), '{"name":"yaml"}\n', 'utf8');
    const archive = path.join(tmpDir, 'release.tar.gz');
    await execFileAsync('tar', ['-czf', archive, '-C', source, 'package']);
    const bytes = await fsp.readFile(archive);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const cacheDir = path.join(tmpDir, 'release-cache', 'v0.9.6');
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.copyFile(archive, path.join(cacheDir, 'release.tar.gz'));
    const token = grant(credential, baseUrl, { sha256 });
    const signedUrl = `${baseUrl}${releaseDownloadPath(token)}`;
    const installRoot = path.join(tmpDir, 'managed-node');
    const handler = new AgentDeploymentHandler({
      nodeId: 'nanjing-vps',
      currentVersion: '0.9.5',
      currentCommit: '1'.repeat(40),
      installRoot,
      allowedDownloadHosts: new Set([...DEFAULT_ALLOWED_DEPLOYMENT_DOWNLOAD_HOSTS, '127.0.0.1']),
    });
    const result = await handler.handle({
      rawBody: {
        schema_version: 1,
        node_id: 'nanjing-vps',
        control_channel_id: 'federation:nanjing-vps',
        operation: {
          kind: 'stage_release', release_id: 'v0.9.6', artifact_ref: signedUrl, manifest_sha256: sha256,
        },
      },
      requestedBy: 'acceptance',
    });
    assert.equal(result.statusCode, 200, JSON.stringify(result.body));
    assert.equal(fs.existsSync(path.join(installRoot, 'releases', 'v0.9.6', 'dist', 'dispatcher', 'cli', 'index.js')), true);

    const unconfigured = new AgentDeploymentHandler({
      nodeId: 'nanjing-vps', currentVersion: '0.9.5', currentCommit: '1'.repeat(40), installRoot,
    });
    const rejected = await unconfigured.handle({
      rawBody: {
        schema_version: 1, node_id: 'nanjing-vps', control_channel_id: 'federation:nanjing-vps',
        operation: { kind: 'stage_release', release_id: 'v0.9.7-unconfigured', artifact_ref: signedUrl, manifest_sha256: sha256 },
      },
      requestedBy: 'acceptance',
    });
    assert.equal(rejected.statusCode, 403);
    assert.equal('detail_code' in rejected.body ? rejected.body.detail_code : null, 'artifact_origin_disallowed');

    const redirectServer = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: signedUrl });
        res.end();
      } else if (req.url === '/bad-digest') {
        res.end('wrong-bytes');
      } else {
        res.end('ok');
      }
    });
    await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
    try {
      const address = redirectServer.address();
      assert.ok(address && typeof address === 'object');
      const origin = `http://127.0.0.1:${address.port}`;
      for (const [releaseId, pathName, expectedStatus, expectedCode] of [
        ['v0.9.7-redirect', '/redirect', 403, 'artifact_redirect_disallowed'],
        ['v0.9.7-digest', '/bad-digest', 422, 'sha256_mismatch'],
        ['v0.9.7-private', 'http://192.168.1.10:8790/never', 403, 'artifact_origin_disallowed'],
      ] as const) {
        const artifactRef = pathName.startsWith('http') ? pathName : `${origin}${pathName}`;
        const response = await handler.handle({
          rawBody: {
            schema_version: 1, node_id: 'nanjing-vps', control_channel_id: 'federation:nanjing-vps',
            operation: { kind: 'stage_release', release_id: releaseId, artifact_ref: artifactRef, manifest_sha256: sha256 },
          },
          requestedBy: 'acceptance',
        });
        assert.equal(response.statusCode, expectedStatus);
        assert.equal('detail_code' in response.body ? response.body.detail_code : null, expectedCode);
      }
    } finally {
      await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
    }
  });
});


describe('Release manager just-in-time Hub grants', () => {
  it('mints fresh per-node URLs after caching and preserves GitHub behavior when disabled', async () => {
    const tmp = await fsp.mkdtemp(path.join(PROJECT_ROOT, '.hub-release-schedule-test-'));
    try {
      const artifactName = 'kestreldock-v9.9.9-universal.tar.gz';
      const releaseId = 'v9.9.9';
      const origin = 'http://127.0.0.1:8790';
      const credential = 'hub-scheduling-credential-with-32-bytes';
      const payload = Buffer.from('signed-scheduling-release');
      const sha256 = createHash('sha256').update(payload).digest('hex');
      const commit = '1'.repeat(40);
      const archiveUrl = `https://github.com/ShawnZhang82/KestrelDock/releases/download/${releaseId}/${artifactName}`;
      const fetchImpl = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/releases/latest') || url.includes('/releases/tags/')) {
          return new Response(JSON.stringify({
            tag_name: releaseId,
            name: releaseId,
            html_url: `https://github.com/ShawnZhang82/KestrelDock/releases/tag/${releaseId}`,
            assets: [
              { name: artifactName, size: payload.length, browser_download_url: archiveUrl },
              { name: `${artifactName}.manifest.json`, size: 1, browser_download_url: `${archiveUrl}.manifest.json` },
              { name: 'SHA256SUMS.txt', size: 1, browser_download_url: `https://github.com/ShawnZhang82/KestrelDock/releases/download/${releaseId}/SHA256SUMS.txt` },
            ],
          }), { status: 200 });
        }
        if (url.endsWith('.manifest.json')) return new Response(JSON.stringify({
          package: 'kestreldock', version: '9.9.9', gitCommit: commit, deployable: true, sha256,
        }), { status: 200 });
        if (url.endsWith('SHA256SUMS.txt')) return new Response(`${sha256}  ${artifactName}\n`, { status: 200 });
        if (url.endsWith('.tar.gz')) return new Response(new Uint8Array(payload), { status: 200 });
        return new Response('not found', { status: 404 });
      }) as typeof globalThis.fetch;
      const nodes = ['nanjing-vps', 'shanghai-vps'].map((id) => ({
        id,
        title: id,
        enabled: true,
        url: `http://100.100.10.20:8790`,
        readonly_only: false,
        trust_zone: 'private_lan' as const,
        allow_private_http: true,
        priority: 0,
        tags: [],
        timeout_seconds: 60,
        deployment_transport: { provider: 'kdk_agent' as const, control_channel_id: `federation:${id}` },
      }));
      const probes = nodes.map((node) => ({
        node,
        online: true,
        latencyMs: 1,
        checkedAt: new Date().toISOString(),
        info: {
          node_id: node.id,
          profile: 'default',
          version: '0.9.5',
          pressure_level: 'normal' as const,
          active_model_workers: 0,
          effective_model_limit: 1,
          active_tool_workers: 0,
          max_tool_workers: 1,
          queued_jobs: 0,
          max_queue_size: 1,
          backends_ok: true,
          capabilities: [],
          enabled_roles: [],
          readonly_roles: [],
          timestamp: new Date().toISOString(),
        },
      }));
      const calls: Array<{ nodeId: string; artifactRef: string; cacheReady: boolean }> = [];
      const manager = new ReleaseUpgradeManager({
        projectRoot: PROJECT_ROOT,
        nodesFilePath: path.join(tmp, 'nodes.yaml'),
        userDataDir: tmp,
        listRegisteredNodes: () => nodes,
        probeAllNodes: async () => probes,
        createBackup: async (outDir) => ({ backupDir: outDir }),
        createHubDownloadUrl: ({ nodeId }) => {
          const token = createReleaseDownloadGrant({
            nodeId, releaseId, artifactName, sha256, downloadOrigin: origin,
          }, credential);
          return `${origin}${releaseDownloadPath(token)}`;
        },
        executeRolloutViaDeploymentCore: async (params) => {
          const nodeId = params.nodes[0]!.nodeId;
          calls.push({
            nodeId,
            artifactRef: params.artifactRef,
            cacheReady: fs.existsSync(path.join(tmp, 'release-cache', releaseId, artifactName)),
          });
          return {
            ok: true,
            halted_on_failure: false,
            nodes: params.nodes.map((node) => ({
              node_id: node.nodeId,
              phase: 'canary',
              channel: 'stable',
              status: 'succeeded',
              version: '9.9.9',
              expected_commit: commit,
              observed_commit: commit,
            })),
          } as never;
        },
        fetchImpl,
      });
      await manager.startUpgrade({ scope: 'nodes', targetTag: releaseId, confirm: true });
      const deadline = Date.now() + 5000;
      while (manager.getStatus().state === 'running' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(manager.getStatus().state, 'succeeded', JSON.stringify(manager.getStatus().node_results));
      assert.deepEqual(calls.map((call) => call.nodeId), ['nanjing-vps', 'shanghai-vps']);
      assert.ok(calls.every((call) => call.cacheReady));
      assert.notEqual(calls[0]?.artifactRef, calls[1]?.artifactRef);
      for (const call of calls) {
        const url = new URL(call.artifactRef);
        const token = url.pathname.slice('/dl/release/'.length);
        assert.equal(verifyReleaseDownloadGrant(token, credential).node_id, call.nodeId);
      }

      const legacyCalls: string[] = [];
      const legacy = new ReleaseUpgradeManager({
        projectRoot: PROJECT_ROOT,
        nodesFilePath: path.join(tmp, 'nodes.yaml'),
        userDataDir: tmp,
        listRegisteredNodes: () => [nodes[0]!],
        probeAllNodes: async () => [probes[0]!],
        createBackup: async (outDir) => ({ backupDir: outDir }),
        executeRolloutViaDeploymentCore: async (params) => {
          legacyCalls.push(params.artifactRef);
          return {
            ok: true,
            halted_on_failure: false,
            nodes: [{ node_id: params.nodes[0]!.nodeId, phase: 'canary', channel: 'stable', status: 'succeeded', version: '9.9.9', expected_commit: commit, observed_commit: commit }],
          } as never;
        },
        fetchImpl,
      });
      await legacy.startUpgrade({ scope: 'nodes', targetTag: releaseId, targetNodes: ['nanjing-vps'], confirm: true });
      while (legacy.getStatus().state === 'running') await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(legacyCalls, [archiveUrl]);

      const executeAfterInvalidMint: string[] = [];
      const invalid = new ReleaseUpgradeManager({
        projectRoot: PROJECT_ROOT,
        nodesFilePath: path.join(tmp, 'nodes.yaml'),
        userDataDir: tmp,
        listRegisteredNodes: () => nodes,
        probeAllNodes: async () => probes,
        createBackup: async (outDir) => ({ backupDir: outDir }),
        createHubDownloadUrl: () => { throw new Error('invalid private Hub base URL'); },
        executeRolloutViaDeploymentCore: async (params) => {
          executeAfterInvalidMint.push(params.artifactRef);
          throw new Error('must not execute');
        },
        fetchImpl,
      });
      await invalid.startUpgrade({ scope: 'nodes', targetTag: releaseId, confirm: true });
      while (invalid.getStatus().state === 'running') await new Promise((resolve) => setTimeout(resolve, 20));
      const invalidResults = invalid.getStatus().node_results;
      assert.equal(invalid.getStatus().state, 'failed');
      assert.equal(invalidResults.find((entry) => entry.node_id === 'nanjing-vps')?.status, 'failed');
      assert.equal(invalidResults.find((entry) => entry.node_id === 'shanghai-vps')?.status, 'skipped');
      assert.equal(executeAfterInvalidMint.length, 0);

      // Fail-closed when require_hub_cache=true and Hub download URL is absent (no silent GitHub fallback)
      const strictMissing = new ReleaseUpgradeManager({
        projectRoot: PROJECT_ROOT,
        nodesFilePath: path.join(tmp, 'nodes.yaml'),
        userDataDir: tmp,
        listRegisteredNodes: () => [nodes[0]!],
        probeAllNodes: async () => [probes[0]!],
        createBackup: async (outDir) => ({ backupDir: outDir }),
        requireHubCache: true,
        executeRolloutViaDeploymentCore: async () => {
          throw new Error('must not fall back to GitHub when require_hub_cache is enabled');
        },
        fetchImpl,
      });
      const strictPreview = await strictMissing.previewUpgrade({ scope: 'nodes', targetTag: releaseId, targetNodes: ['nanjing-vps'] });
      assert.equal(strictPreview.artifact_source, 'github_direct');
      assert.equal(strictPreview.require_hub_cache, true);
      await assert.rejects(
        strictMissing.startUpgrade({ scope: 'nodes', targetTag: releaseId, targetNodes: ['nanjing-vps'], confirm: true }),
        /require_hub_cache=true/,
      );
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('persists and resolves release_download_base_url from gateway.yaml with env precedence', async () => {
    const tmp = await fsp.mkdtemp(path.join(PROJECT_ROOT, '.hub-gateway-cfg-test-'));
    const prevUrl = process.env['KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL'];
    const prevReq = process.env['KESTRELDOCK_REQUIRE_HUB_CACHE'];
    delete process.env['KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL'];
    delete process.env['KESTRELDOCK_REQUIRE_HUB_CACHE'];
    try {
      const { GatewayAuthStore } = await import('../../dispatcher/core/remote-server.js');
      const gwPath = path.join(tmp, 'gateway.yaml');
      await fsp.writeFile(
        gwPath,
        [
          'version: 1',
          'node_id: test-hub',
          'master_token: master-token-value-1234567890',
          'release_download_base_url: http://100.104.252.87:8790/',
          'require_hub_cache: true',
          '',
        ].join('\n'),
        'utf8',
      );
      const store = new GatewayAuthStore(gwPath);
      const fromYaml = store.peekReleaseDownloadConfig();
      assert.deepEqual(fromYaml, {
        baseUrl: 'http://100.104.252.87:8790',
        source: 'gateway_yaml',
        requireHubCache: true,
      });

      // ensureInitialized preserves persisted fields on rewrite
      const initialized = store.ensureInitialized({ publicUrl: 'https://hub.example.test' });
      assert.equal(initialized.release_download_base_url, 'http://100.104.252.87:8790/');
      assert.equal(initialized.require_hub_cache, true);

      // Environment variable overrides gateway.yaml
      process.env['KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL'] = 'http://127.0.0.1:9999/';
      process.env['KESTRELDOCK_REQUIRE_HUB_CACHE'] = 'false';
      const fromEnv = store.peekReleaseDownloadConfig();
      assert.deepEqual(fromEnv, {
        baseUrl: 'http://127.0.0.1:9999',
        source: 'env',
        requireHubCache: false,
      });

      // release_download_hosts persists across ensureInitialized and is returned normalized
      await fsp.writeFile(
        gwPath,
        [
          'version: 1',
          'node_id: test-node',
          'master_token: master-token-value-1234567890',
          'release_download_hosts:',
          '  - 100.104.252.87',
          '  - Hub.Internal.Test ',
          '',
        ].join('\n'),
        'utf8',
      );
      const nodeStore = new GatewayAuthStore(gwPath);
      assert.deepEqual(nodeStore.peekReleaseDownloadHosts(), ['100.104.252.87', 'hub.internal.test']);
      const rewritten = nodeStore.ensureInitialized({ publicUrl: 'https://node.example.test' });
      assert.deepEqual(rewritten.release_download_hosts, ['100.104.252.87', 'hub.internal.test']);
    } finally {
      if (prevUrl === undefined) delete process.env['KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL'];
      else process.env['KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL'] = prevUrl;
      if (prevReq === undefined) delete process.env['KESTRELDOCK_REQUIRE_HUB_CACHE'];
      else process.env['KESTRELDOCK_REQUIRE_HUB_CACHE'] = prevReq;
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('prunes old managed release directories while keeping active/previous and skipping symlinks', async () => {
    const dir = await fsp.mkdtemp(path.join(PROJECT_ROOT, '.prune-managed-rel-'));
    try {
      for (const [id, ageMs] of [
        ['v0.9.5', 50_000],
        ['v0.9.6', 40_000],
        ['v0.9.7', 30_000],
        ['v0.9.8', 20_000],
        ['v0.9.9', 10_000],
      ] as const) {
        const p = path.join(dir, id);
        await fsp.mkdir(p, { recursive: true });
        const t = new Date(Date.now() - ageMs);
        await fsp.utimes(p, t, t);
      }
      await fsp.symlink('/tmp', path.join(dir, 'v0.9.4'));

      const removed = await pruneManagedReleases(dir, ['v0.9.9', 'v0.9.5'], 3);
      assert.deepEqual(removed.sort(), ['v0.9.6', 'v0.9.7']);
      assert.equal(fs.existsSync(path.join(dir, 'v0.9.5')), true);
      assert.equal(fs.existsSync(path.join(dir, 'v0.9.8')), true);
      assert.equal(fs.existsSync(path.join(dir, 'v0.9.9')), true);
      assert.equal(fs.lstatSync(path.join(dir, 'v0.9.4')).isSymbolicLink(), true);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
