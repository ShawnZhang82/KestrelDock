import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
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
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-hub-release-cache-'));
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
});
