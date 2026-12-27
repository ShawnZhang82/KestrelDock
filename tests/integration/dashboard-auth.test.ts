import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { GatewayAuthStore } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('Dashboard browser authentication and sessions', () => {
  let tmpDir = '';
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;
  let baseUrl = '';
  let authStore: GatewayAuthStore;
  let masterToken = '';

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-dashboard-auth-'));
    const baseConfig = loadConfig({ projectRoot: PROJECT_ROOT });
    const paths = {
      ...baseConfig.paths,
      userDataDir: tmpDir,
      runsDir: path.join(tmpDir, 'runs'),
      outputsDir: path.join(tmpDir, 'outputs'),
      conversationsDir: path.join(tmpDir, 'conversations'),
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
      },
    );
    authStore = new GatewayAuthStore(paths.gatewayFile);
    masterToken = authStore.rotateMasterToken().master_token;
    web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote: true });
    baseUrl = (await web.start()).url;
  });

  afterEach(async () => {
    await web?.close();
    web = null;
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('creates same-origin HttpOnly sessions, enforces CSRF, and revalidates Gateway credentials', async () => {
    const page = await fetch(baseUrl);
    assert.equal(page.status, 200);
    const html = await page.text();
    const jsMatch = html.match(/src="\.\/(assets\/app-[^"]+\.js)"/);
    if (jsMatch?.[1]) {
      const appJs = await (await fetch(`${baseUrl}/${jsMatch[1]}`)).text();
      assert.match(appJs, /dashboardAuthGate/);
      assert.match(appJs, /dashboardSignOutBtn/);
    } else {
      assert.match(html, /dashboardAuthGate/);
      assert.match(html, /dashboardSignOutBtn/);
    }

    const noSession = await fetch(`${baseUrl}/auth/session`);
    assert.deepEqual(await noSession.json(), { authenticated: false, mode: 'remote' });
    assert.equal((await fetch(`${baseUrl}/api/status`)).status, 401);

    const crossOriginLogin = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://attacker.example' },
      body: JSON.stringify({ token: masterToken }),
    });
    assert.equal(crossOriginLogin.status, 403);

    const badTokenLogin = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ token: 'invalid-token' }),
    });
    assert.equal(badTokenLogin.status, 401);

    const login = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ token: masterToken }),
    });
    assert.equal(login.status, 200);
    const loginData = await login.json() as Record<string, unknown>;
    assert.equal(loginData['authenticated'], true);
    assert.equal(JSON.stringify(loginData).includes(masterToken), false);
    const setCookie = login.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.match(setCookie, /Path=\//i);
    assert.equal(setCookie.includes(masterToken), false);
    const cookie = setCookie.split(';', 1)[0]!;
    assert.match(cookie, /^kdk_dashboard_session=/);

    const session = await fetch(`${baseUrl}/auth/session`, { headers: { Cookie: cookie } });
    const sessionData = await session.json() as Record<string, unknown>;
    assert.equal(sessionData['authenticated'], true);
    assert.equal(sessionData['clientId'], 'master');
    assert.equal(JSON.stringify(sessionData).includes(masterToken), false);
    assert.equal((await fetch(`${baseUrl}/api/status`, { headers: { Cookie: cookie } })).status, 200);

    const crossSiteMutation = await fetch(`${baseUrl}/api/capabilities/match`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'http://attacker.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ requirement_set: {} }),
    });
    assert.equal(crossSiteMutation.status, 403);

    const endSession = await fetch(`${baseUrl}/auth/session/end`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl },
    });
    assert.equal(endSession.status, 200);
    assert.match(endSession.headers.get('set-cookie') ?? '', /Max-Age=0/i);
    assert.equal((await fetch(`${baseUrl}/api/status`, { headers: { Cookie: cookie } })).status, 401);

    const secondLogin = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ token: masterToken }),
    });
    const secondCookie = (secondLogin.headers.get('set-cookie') ?? '').split(';', 1)[0]!;
    assert.equal(secondLogin.status, 200);

    masterToken = authStore.rotateMasterToken().master_token;
    const invalidatedSession = await fetch(`${baseUrl}/auth/session`, { headers: { Cookie: secondCookie } });
    assert.deepEqual(await invalidatedSession.json(), { authenticated: false, mode: 'remote' });
    assert.equal((await fetch(`${baseUrl}/api/status`, { headers: { Cookie: secondCookie } })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${masterToken}` },
    })).status, 200);
  });

  it('keeps Tenant scope and read-only limits when authenticated by a browser session', async () => {
    const client = authStore.createOAuthClient({
      name: 'dashboard-tenant-reader',
      readOnly: true,
      tenantId: 'dashboard-reader',
    });
    const issued = authStore.issueAccessToken({
      clientId: client.client_id,
      readOnly: true,
      tenantId: client.tenant_id,
    });
    const login = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ token: issued.access_token }),
    });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';', 1)[0]!;

    const session = await fetch(`${baseUrl}/auth/session`, { headers: { Cookie: cookie } });
    const sessionData = await session.json() as Record<string, unknown>;
    assert.equal(sessionData['authenticated'], true);
    assert.equal(sessionData['clientId'], client.client_id);
    assert.equal(sessionData['tenantId'], client.tenant_id);
    assert.equal(sessionData['readOnly'], true);

    const incidents = await fetch(`${baseUrl}/api/incidents`, { headers: { Cookie: cookie } });
    assert.equal(incidents.status, 200);

    const blockedMutation = await fetch(`${baseUrl}/api/capabilities/match`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(blockedMutation.status, 403);
    const blockedPayload = await blockedMutation.json() as { error?: { code?: string } };
    assert.equal(blockedPayload.error?.code, 'read_only_token');

    assert.equal(authStore.revokeOAuthClient(client.client_id), true);
    const invalidated = await fetch(`${baseUrl}/api/incidents`, { headers: { Cookie: cookie } });
    assert.equal(invalidated.status, 401);
    const ended = await fetch(`${baseUrl}/auth/session`, { headers: { Cookie: cookie } });
    assert.deepEqual(await ended.json(), { authenticated: false, mode: 'remote' });
  });
});
