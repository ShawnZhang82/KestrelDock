import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyHtmlArtifactInBrowser, resolveChromeExecutable } from '../../dispatcher/core/html-artifact-verifier.js';

test('html verifier gracefully skips when Chrome binary is unavailable', async () => {
  const r = await verifyHtmlArtifactInBrowser('/tmp/nonexistent-page.html', { chromePath: '/definitely/missing/chrome-binary' });
  assert.equal(r.ok, true);
  assert.equal(r.skipped, 'chrome_not_found');
});

test('html verifier detects static canvas vs real rAF motion and captures page errors in real Chrome', async (t) => {
  const chrome = resolveChromeExecutable();
  if (!chrome) {
    t.skip('Chrome/Chromium binary not available on this host');
    return;
  }
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-html-verif-'));
  try {
    const staticHtml = path.join(tmp, 'static.html');
    fs.writeFileSync(staticHtml, `<!doctype html><html><body><canvas id="c" width="200" height="100"></canvas><script>
      const ctx = document.getElementById('c').getContext('2d');
      ctx.fillStyle = '#f00'; ctx.fillRect(10, 10, 30, 30);
    </script></body></html>`, 'utf8');
    const rStatic = await verifyHtmlArtifactInBrowser(staticHtml, { expectMotion: true, chromePath: chrome });
    assert.equal(rStatic.skipped, undefined);
    assert.equal(rStatic.hasCanvasOrSvg, true);
    assert.equal(rStatic.motionDetected, false, 'one-shot static canvas must not count as motion');
    assert.equal(rStatic.ok, false);

    const animHtml = path.join(tmp, 'anim.html');
    fs.writeFileSync(animHtml, `<!doctype html><html><body><canvas id="c" width="200" height="100"></canvas><script>
      const ctx = document.getElementById('c').getContext('2d');
      let x = 0;
      function tick() {
        x = (x + 4) % 180;
        ctx.clearRect(0, 0, 200, 100);
        ctx.fillStyle = '#0a0'; ctx.fillRect(x, 20, 20, 20);
        requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    </script></body></html>`, 'utf8');
    const rAnim = await verifyHtmlArtifactInBrowser(animHtml, { expectMotion: true, chromePath: chrome });
    assert.equal(rAnim.ok, true, `animated canvas should pass: ${JSON.stringify(rAnim)}`);
    assert.equal(rAnim.motionDetected, true);
    assert.equal(rAnim.canvasChanged, true);

    const errHtml = path.join(tmp, 'err.html');
    fs.writeFileSync(errHtml, `<!doctype html><html><body><h1>Hello world title</h1><p>some content</p><script>throw new Error('BOOM_RUNTIME_XYZ');</script></body></html>`, 'utf8');
    const rErr = await verifyHtmlArtifactInBrowser(errHtml, { expectMotion: false, chromePath: chrome });
    assert.equal(rErr.ok, false);
    assert.ok((rErr.pageErrors || []).some((e) => e.includes('BOOM_RUNTIME_XYZ')), `pageErrors captured: ${JSON.stringify(rErr.pageErrors)}`);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});
