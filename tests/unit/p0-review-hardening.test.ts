import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import {
  KestrelDockRemoteServer,
  isTrustedProxyRequest,
  normalizeRemoteIp,
} from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { renderSharedClientHelpers } from '../../dispatcher/web/ui/shared-client.js';
import { renderDashboardHtml } from '../../dispatcher/web/ui.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('P0 review security hardening regressions', () => {
  let tmpDir: string;
  let dispatcher: KestrelDockDispatcher | null = null;
  let remoteServer: KestrelDockRemoteServer | null = null;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p0-hardening-'));
  });

  afterEach(async () => {
    if (remoteServer) {
      await remoteServer.close();
      remoteServer = null;
    }
    dispatcher?.shutdown();
    dispatcher = null;
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function createTestDispatcher(): Promise<KestrelDockDispatcher> {
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
    const d = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseCfg,
          paths: {
            ...baseCfg.paths,
            runsDir: path.join(tmpDir, 'runs'),
            workspacesDir: path.join(tmpDir, 'workspaces'),
            sqliteDb: path.join(tmpDir, 'state.sqlite'),
            gatewayFile: path.join(tmpDir, 'gateway.yaml'),
            projectsDir: path.join(tmpDir, 'projects'),
          },
        },
        stateStore: store,
        platform: createGenericPlatformProvider(),
      },
    );
    await d.init();
    dispatcher = d;
    return d;
  }

  it('normalizes IPv4-mapped IPv6 addresses and enforces trusted proxy membership', () => {
    assert.equal(normalizeRemoteIp('::ffff:127.0.0.1'), '127.0.0.1');
    assert.equal(normalizeRemoteIp('::1'), '::1');
    assert.equal(normalizeRemoteIp(undefined), '');

    const trusted = new Set(['127.0.0.1', '::1']);
    const fakeReq = (remoteAddress?: string) =>
      ({ socket: { remoteAddress } }) as unknown as http.IncomingMessage;

    assert.equal(isTrustedProxyRequest(fakeReq('127.0.0.1'), trusted), true);
    assert.equal(isTrustedProxyRequest(fakeReq('::ffff:127.0.0.1'), trusted), true);
    assert.equal(isTrustedProxyRequest(fakeReq('203.0.113.10'), trusted), false);
    assert.equal(isTrustedProxyRequest(fakeReq(undefined), trusted), false);
  });

  it('restricts RemoteServer CORS preflight to allowlisted/same-origin origins and validates X-Forwarded-* headers', async () => {
    const d = await createTestDispatcher();
    remoteServer = new KestrelDockRemoteServer(d, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'test-hardening-node',
      corsAllowedOrigins: ['https://allowed.kdk.local'],
    });
    const started = await remoteServer.start();
    const baseUrl = started.url;

    // 1. Disallowed origin must not receive Access-Control-Allow-Origin
    const evilOpt = await fetch(`${baseUrl}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilOpt.status, 204);
    assert.equal(evilOpt.headers.get('access-control-allow-origin'), null);
    assert.equal(evilOpt.headers.get('vary'), 'Origin');

    // 2. Allowlisted origin receives exact origin reflection
    const okOpt = await fetch(`${baseUrl}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://allowed.kdk.local' },
    });
    assert.equal(okOpt.status, 204);
    assert.equal(okOpt.headers.get('access-control-allow-origin'), 'https://allowed.kdk.local');

    // 3. Trusted loopback proxy with valid X-Forwarded-Proto & X-Forwarded-Host succeeds
    const validFwd = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`, {
      headers: {
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'hub.example.com:8443',
      },
    });
    assert.equal(validFwd.status, 200);
    const validMeta = (await validFwd.json()) as { resource: string };
    assert.equal(validMeta.resource, 'https://hub.example.com:8443/mcp');

    // 4. Malformed X-Forwarded-Host / invalid X-Forwarded-Proto is rejected and falls back safely
    const badFwd = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`, {
      headers: {
        'X-Forwarded-Proto': 'javascript',
        'X-Forwarded-Host': 'evil.com/path?x=1',
      },
    });
    assert.equal(badFwd.status, 200);
    const badMeta = (await badFwd.json()) as { resource: string };
    assert.equal(badMeta.resource, `${baseUrl}/mcp`);
  });

  it('blocks unsafe javascript:, data:, and protocol-relative URLs in Dashboard client helpers', () => {
    const helpersJs = renderSharedClientHelpers();
    const sandbox: Record<string, unknown> = {
      window: { location: { origin: 'http://127.0.0.1:8787' } },
      URL,
    };
    vm.runInNewContext(helpersJs, sandbox);
    const kdkSafeHref = sandbox['kdkSafeHref'] as (u: unknown) => string | null;
    const kdkSafeSameOriginApiUrl = sandbox['kdkSafeSameOriginApiUrl'] as (u: unknown) => string | null;

    assert.equal(kdkSafeHref('/api/tasks/123'), '/api/tasks/123');
    assert.equal(kdkSafeHref('https://example.com/trace'), 'https://example.com/trace');
    assert.equal(kdkSafeHref('javascript:alert(1)'), null);
    assert.equal(kdkSafeHref('  JavaScript:alert(1)'), null);
    assert.equal(kdkSafeHref('data:text/html,<script>alert(1)</script>'), null);
    assert.equal(kdkSafeHref('//evil.example/phish'), null);

    assert.equal(kdkSafeSameOriginApiUrl('/api/traces/abc'), '/api/traces/abc');
    assert.equal(kdkSafeSameOriginApiUrl('https://evil.example/api/traces/abc'), null);
    assert.equal(kdkSafeSameOriginApiUrl('//evil.example/api/traces/abc'), null);
    assert.equal(kdkSafeSameOriginApiUrl('/not-api/foo'), null);

    const html = renderDashboardHtml();
    assert.ok(html.includes('kdkSafeHref('));
    assert.ok(html.includes('kdkSafeSameOriginApiUrl('));
  });
});
