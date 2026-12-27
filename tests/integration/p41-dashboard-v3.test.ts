import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { KestrelDockWebServer, type WebServerOptions } from '../../dispatcher/web/server.js';
import { DASHBOARD_V3_CSP, serveDashboardV3Static } from '../../dispatcher/web/static-assets.js';

const PROJECT_ROOT = path.resolve(process.cwd());

test('P41.1 Dashboard v3 serves Vite+Preact dist/web static bundle with strict CSP, cache headers, and blocks traversal/symlinks', async () => {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p41-v3-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseCfg.paths,
    userDataDir: dir,
    runsDir: path.join(dir, 'runs'),
    outputsDir: path.join(dir, 'outputs'),
    conversationsDir: path.join(dir, 'conversations'),
    workspacesDir: path.join(dir, 'workspaces'),
    agentsFile: path.join(dir, 'agents.yaml'),
    nodesFile: path.join(dir, 'nodes.yaml'),
    gatewayFile: path.join(dir, 'gateway.yaml'),
    sqliteDb: path.join(dir, 'state.sqlite'),
  };
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: { ...baseCfg, paths },
      stateStore: new StateStore(paths.sqliteDb, paths.runsDir),
      workflowPlatform: new ProWorkflowPlatformEngine(),
    },
  );
  const web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote: false });

  try {
    const started = await web.start();

    // 1. /v3 redirects to / (Dashboard v3 is now default root)
    const redir = await fetch(`${started.url}/v3`, { redirect: 'manual' });
    assert.equal(redir.status, 302);
    assert.equal(redir.headers.get('location'), '/');

    // 2. / serves compiled Dashboard v3 HTML with strict CSP (no unsafe-inline scripts) & nosniff
    const indexRes = await fetch(`${started.url}/`);
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(indexRes.headers.get('cache-control'), 'no-store');
    assert.equal(indexRes.headers.get('content-security-policy'), DASHBOARD_V3_CSP);
    assert.ok(!DASHBOARD_V3_CSP.includes("script-src 'self' 'unsafe-inline'"));

    const html = await indexRes.text();
    const jsMatch = html.match(/src="\.\/(assets\/app-[^"]+\.js)"/);
    const cssMatch = html.match(/href="\.\/(assets\/[^"]+\.css)"/);
    assert.ok(jsMatch?.[1], `Expected compiled app-*.js asset in / HTML, got:\n${html}`);
    assert.ok(cssMatch?.[1], `Expected compiled CSS asset in / HTML, got:\n${html}`);

    // 3. Hashed assets serve with immutable caching
    const jsRes = await fetch(`${started.url}/${jsMatch[1]}`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') ?? '', /javascript/);
    assert.match(jsRes.headers.get('cache-control') ?? '', /immutable/);
    const jsText = await jsRes.text();
    assert.ok(jsText.length > 5000, 'Expected non-empty Preact bundle');

    const cssRes = await fetch(`${started.url}/${cssMatch[1]}`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') ?? '', /text\/css/);

    // 4. Path traversal & null-byte attempts are strictly rejected
    const trav1 = await fetch(`${started.url}/assets/..%2F..%2Fpackage.json`);
    assert.equal(trav1.status, 403);
    const trav2 = await fetch(`${started.url}/v3/..%2Fpackage.json`);
    assert.equal(trav2.status, 403);
    const nullByte = await fetch(`${started.url}/v3/%00index.html`);
    assert.equal(nullByte.status, 400);
    const missingAsset = await fetch(`${started.url}/assets/does-not-exist.js`);
    assert.equal(missingAsset.status, 404);

    // 5. Inline video artifact streaming (P41.2 Artifact Preview Drawer)
    dispatcher.stateStore.createTask({
      runId: 'run_p41_media_1',
      batchId: null,
      role: 'general/tool_runner',
      task: 'media test',
      requestJson: JSON.stringify({ role: 'general/tool_runner', task: 'media test' }),
      affinityKey: 'local',
      priority: 1,
      maxRetries: 0,
      timeoutSeconds: 60,
      sourceWorkspace: dir,
    });
    const artDir = path.join(dispatcher.stateStore.getRunDir('run_p41_media_1'), 'artifacts');
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(artDir, 'demo.mp4'), Buffer.from('0000001866747970', 'hex'));
    const inlineVid = await fetch(`${started.url}/api/tasks/run_p41_media_1/artifacts/demo.mp4/download?inline=1`);
    assert.equal(inlineVid.status, 200);
    assert.equal(inlineVid.headers.get('content-type'), 'video/mp4');
    assert.equal(inlineVid.headers.get('content-disposition'), null);
    const dlVid = await fetch(`${started.url}/api/tasks/run_p41_media_1/artifacts/demo.mp4/download`);
    assert.equal(dlVid.status, 200);
    assert.match(dlVid.headers.get('content-disposition') ?? '', /attachment; filename="demo\.mp4"/);

    // 6. Legacy v2 is retired: /legacy redirects to / (302, never serves legacy HTML)
    for (const legacyPath of ['/legacy', '/legacy/']) {
      const legacyRes = await fetch(`${started.url}${legacyPath}`, { redirect: 'manual' });
      assert.equal(legacyRes.status, 302);
      assert.equal(legacyRes.headers.get('location'), '/');
      const legacyBody = await legacyRes.text();
      assert.ok(!legacyBody.includes('openDashboardV3Link'), `${legacyPath} must not serve legacy HTML shell`);
    }
    assert.ok(html.includes('<div id="root">'), 'Expected v3 root div in / HTML');
    assert.ok(!html.includes('openDashboardV3Link'), '/ must never include legacy v2 shell markers');

    const favRes = await fetch(`${started.url}/favicon.svg`);
    assert.equal(favRes.status, 200);
    assert.match(favRes.headers.get('content-type') ?? '', /image\/svg\+xml/);
    assert.match(await favRes.text(), /^<svg/);

    // 6b. Missing Vite dist returns 503 plain build instruction instead of legacy HTML fallback
    const missingDistServer = new KestrelDockWebServer(dispatcher, {
      host: '127.0.0.1',
      port: 0,
      allowRemote: false,
      dashboardDistDir: path.join(dir, 'nonexistent-vite-dist'),
    } as WebServerOptions);
    const missingStarted = await missingDistServer.start();
    try {
      for (const p of ['/', '/index.html']) {
        const r = await fetch(`${missingStarted.url}${p}`);
        assert.equal(r.status, 503, `${p} without Vite dist must return 503`);
        assert.match(await r.text(), /Dashboard v3 assets not built\. Run npm run build\./);
      }
      const headRes = await fetch(`${missingStarted.url}/`, { method: 'HEAD' });
      assert.equal(headRes.status, 503);
      assert.equal(await headRes.text(), '');
      const legacyOnMissing = await fetch(`${missingStarted.url}/legacy`, { redirect: 'manual' });
      assert.equal(legacyOnMissing.status, 302);
      assert.equal(legacyOnMissing.headers.get('location'), '/');
      const v3OnMissing = await fetch(`${missingStarted.url}/v3`, { redirect: 'manual' });
      assert.equal(v3OnMissing.status, 302);
      assert.equal(v3OnMissing.headers.get('location'), '/');
    } finally {
      await missingDistServer.close();
    }

    // 6c. Explicit dashboardDistDir is honored by the static file server itself (not only the existence check)
    const customDist = path.join(dir, 'custom-vite-dist');
    fs.mkdirSync(customDist, { recursive: true });
    fs.writeFileSync(path.join(customDist, 'index.html'), '<!doctype html><html><body><div id="root"></div><span data-custom-dist-marker="custom-only">custom</span></body></html>');
    const customDistServer = new KestrelDockWebServer(dispatcher, {
      host: '127.0.0.1',
      port: 0,
      allowRemote: false,
      dashboardDistDir: customDist,
    });
    const customStarted = await customDistServer.start();
    try {
      const cr = await fetch(`${customStarted.url}/`);
      assert.equal(cr.status, 200);
      assert.ok((await cr.text()).includes('data-custom-dist-marker="custom-only"'), 'GET / must serve index.html from explicit dashboardDistDir');
    } finally {
      await customDistServer.close();
    }

    // 6. Symlink escaping webDistDir is strictly blocked (403)
    const fakeDist = path.join(dir, 'fake-dist');
    const outsideSecret = path.join(dir, 'secret.txt');
    fs.mkdirSync(fakeDist, { recursive: true });
    fs.writeFileSync(path.join(fakeDist, 'index.html'), '<html>ok</html>');
    fs.writeFileSync(outsideSecret, 'TOP_SECRET');
    fs.symlinkSync(outsideSecret, path.join(fakeDist, 'escape.txt'));

    const symlinkServer = http.createServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (!serveDashboardV3Static(res, p, '/v3', fakeDist)) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => symlinkServer.listen(0, '127.0.0.1', () => resolve()));
    const symAddr = symlinkServer.address();
    const symPort = typeof symAddr === 'object' && symAddr ? symAddr.port : 0;
    try {
      const escRes = await fetch(`http://127.0.0.1:${symPort}/v3/escape.txt`);
      assert.equal(escRes.status, 403);
      const escBody = await escRes.text();
      assert.ok(!escBody.includes('TOP_SECRET'));
    } finally {
      await new Promise<void>((resolve) => symlinkServer.close(() => resolve()));
    }
  } finally {
    await web.close();
    dispatcher.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});
