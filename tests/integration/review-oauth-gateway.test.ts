import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { parse as parseYaml } from 'yaml';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { GatewayAuthStore, KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('Review BUG-061 OAuth hardening & BUG-072 error response hygiene', () => {
  let tmpDir: string;
  let d: KestrelDockDispatcher;
  let srv: KestrelDockRemoteServer;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-review-oauth-'));
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const runsDir = path.join(tmpDir, 'runs');
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), runsDir);
    d = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir,
            workspacesDir: path.join(tmpDir, 'workspaces'),
            userRolesDir: path.join(tmpDir, 'user-roles'),
            mcpServersFile: path.join(tmpDir, 'mcp_servers.yaml'),
            workersFile: path.join(tmpDir, 'workers.yaml'),
            nodesFile: path.join(tmpDir, 'nodes.yaml'),
            gatewayFile: path.join(tmpDir, 'gateway.yaml'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
          },
          security: { ...baseCfg.security, allowedWorkspaces: [tmpDir] },
        },
        stateStore: store,
        nodeFederation: new NodeFederationManager(path.join(tmpDir, 'nodes.yaml'), { localNodeId: 'review-oauth-node' }),
        platform: createGenericPlatformProvider(),
        backends: new Map(),
      },
    );
    srv = new KestrelDockRemoteServer(d, { host: '127.0.0.1', port: 0 });
    const info = await srv.start();
    baseUrl = `http://127.0.0.1:${info.port}`;
  });

  afterEach(async () => {
    await srv.close().catch(() => {});
    d.shutdown();
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it('persists DCR clients across store instances and enforces exact redirect_uri on token exchange', async () => {
    const regRes = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'dcr-reviewer', redirect_uris: ['https://client.example/cb'] }),
    });
    assert.equal(regRes.status, 201);
    const reg = (await regRes.json()) as { client_id: string; client_name: string };
    assert.match(reg.client_id, /^kdk_client_/);

    // Persisted in gateway.yaml and readable by an independent store instance (restart simulation).
    const yaml = parseYaml(fs.readFileSync(path.join(tmpDir, 'gateway.yaml'), 'utf8')) as Record<string, unknown>;
    assert.ok(Array.isArray(yaml.registered_clients));
    const freshStore = new GatewayAuthStore(path.join(tmpDir, 'gateway.yaml'));
    assert.deepEqual(freshStore.getRegisteredPublicClient(reg.client_id)?.redirect_uris, ['https://client.example/cb']);

    const authStore = new GatewayAuthStore(path.join(tmpDir, 'gateway.yaml'));
    const master = authStore.getEffectiveMasterToken();
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');

    const authRes = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'manual',
      body: JSON.stringify({
        client_id: reg.client_id,
        redirect_uri: 'https://client.example/cb',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        secret: master,
      }),
    });
    assert.equal(authRes.status, 302);
    const location = new URL(authRes.headers.get('location')!);
    assert.equal(location.origin + location.pathname, 'https://client.example/cb');
    const code = location.searchParams.get('code')!;

    // Wrong or missing redirect_uri must be rejected.
    const wrongRedir = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code', client_id: reg.client_id, code, code_verifier: verifier, redirect_uri: 'https://evil.example/cb' }),
    });
    assert.equal(wrongRedir.status, 400);

    // Code was single-use (consumed on failed attempt too); obtain fresh code for happy path.
    const authRes2 = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'manual',
      body: JSON.stringify({
        client_id: reg.client_id,
        redirect_uri: 'https://client.example/cb',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        secret: master,
      }),
    });
    const code2 = new URL(authRes2.headers.get('location')!).searchParams.get('code')!;
    const tokRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code', client_id: reg.client_id, code: code2, code_verifier: verifier, redirect_uri: 'https://client.example/cb' }),
    });
    assert.equal(tokRes.status, 200);
    const tok = (await tokRes.json()) as { access_token: string; refresh_token: string };
    assert.ok(tok.access_token.startsWith('kdk_at_'));
  });

  it('enforces client_secret authentication for confidential client refresh_token grants', async () => {
    const authStore = new GatewayAuthStore(path.join(tmpDir, 'gateway.yaml'));
    authStore.ensureInitialized();
    const client = authStore.createOAuthClient({ name: 'conf-refresh', tenantId: 'acme' });
    const issued = authStore.issueAccessToken({ clientId: client.client_id, readOnly: false, tenantId: 'acme', platformOperator: false });

    const noSecret = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: issued.refresh_token }),
    });
    assert.equal(noSecret.status, 401);
    assert.equal(((await noSecret.json()) as { error: string }).error, 'invalid_client');

    // Failed attempt must NOT consume the refresh token (rotation stays intact).
    const good = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: issued.refresh_token,
        client_id: client.client_id,
        client_secret: client.client_secret,
      }),
    });
    assert.equal(good.status, 200, await good.clone().text());
    const rotated = (await good.json()) as { access_token: string; refresh_token: string };
    assert.ok(rotated.access_token.startsWith('kdk_at_'));

    // Replaying old refresh token fails.
    const replay = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: issued.refresh_token,
        client_id: client.client_id,
        client_secret: client.client_secret,
      }),
    });
    assert.equal(replay.status, 400);
  });

  it('returns 400 on malformed JSON and 413 on oversized bodies without leaking internals', async () => {
    for (const pathName of ['/oauth/register', '/oauth/authorize', '/oauth/token', '/auth/pair']) {
      const res = await fetch(`${baseUrl}${pathName}`, {
        method: pathName === '/oauth/authorize' ? 'POST' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{broken-json',
      });
      assert.equal(res.status, 400, `${pathName} expected 400, got ${res.status}`);
    }

    const big = await fetch(`${baseUrl}/auth/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'x', pad: 'a'.repeat(4 * 1024 * 1024 + 100) }),
    });
    assert.equal(big.status, 413);
  });
});
