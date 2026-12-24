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
} from '../../dispatcher/core/agent-deployment-handler.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import {
  createReleaseDownloadGrant,
  releaseDownloadPath,
} from '../../dispatcher/core/release-download-grant.js';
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
