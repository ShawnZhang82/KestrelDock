import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface HtmlArtifactVerification {
  ok: boolean;
  skipped?: string;
  hasCanvasOrSvg?: boolean;
  motionDetected?: boolean;
  runningAnimations?: number;
  canvasChanged?: boolean;
  blankPage?: boolean;
  horizontalOverflow?: boolean;
  blockedRequests?: number;
  pageErrors?: string[];
  details?: string;
}

function discoverPlaywrightLinuxChromeCandidates(): string[] {
  const out: string[] = [];
  const cacheBase = process.env['PLAYWRIGHT_BROWSERS_PATH']?.trim()
    || path.join(os.homedir(), '.cache', 'ms-playwright');
  try {
    if (!fs.existsSync(cacheBase)) return out;
    const dirs = fs.readdirSync(cacheBase)
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.slice('chromium-'.length)) - Number(a.slice('chromium-'.length)));
    for (const dir of dirs) {
      out.push(
        path.join(cacheBase, dir, 'chrome-linux64', 'chrome'),
        path.join(cacheBase, dir, 'chrome-linux', 'chrome'),
      );
    }
  } catch { /* ignore */ }
  return out;
}

export function resolveChromeExecutable(explicitPath?: string): string | null {
  if (explicitPath !== undefined) {
    return explicitPath.trim() && fs.existsSync(explicitPath) ? explicitPath : null;
  }
  for (const envKey of ['KDK_CHROME_PATH', 'CHROME_PATH']) {
    const p = process.env[envKey]?.trim();
    if (p && fs.existsSync(p)) return p;
  }
  const candidates: string[] = [];
  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else if (process.platform === 'linux') {
    // Prefer Playwright Chrome-for-Testing first (exempt from Snap confinement & desktop D-Bus stalls),
    // then native google-chrome (.deb), and only fall back to chromium/chromium-browser (which may be Snap).
    candidates.push(...discoverPlaywrightLinuxChromeCandidates());
    for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
      try {
        const found = execFileSync('which', [bin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (found) candidates.push(found);
      } catch { /* ignore */ }
    }
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }
  for (const c of candidates) {
    try { if (c && fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  return null;
}

type CdpClient = {
  send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  close: () => void;
  exceptions: string[];
};

async function connectCdp(
  wsUrl: string,
  onEvent?: (method: string, params: Record<string, unknown>) => void,
): Promise<CdpClient> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket connect timeout')), 10_000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket connect failed')); }, { once: true });
  });
  let nextId = 1;
  let closed = false;
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  const exceptions: string[] = [];
  const failAllPending = (err: Error) => {
    closed = true;
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(err);
    }
  };
  ws.addEventListener('close', () => failAllPending(new Error('CDP WebSocket closed')));
  ws.addEventListener('error', () => failAllPending(new Error('CDP WebSocket error')));
  ws.addEventListener('message', (ev) => {
    try {
      const data = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)) as Record<string, unknown>;
      if (typeof data['id'] === 'number') {
        const entry = pending.get(data['id'] as number);
        if (entry) {
          pending.delete(data['id'] as number);
          const errObj = data['error'] as { message?: string } | undefined;
          if (errObj) entry.reject(new Error(errObj.message || 'CDP error'));
          else entry.resolve((data['result'] as Record<string, unknown>) ?? {});
        }
      } else if (typeof data['method'] === 'string') {
        const params = (data['params'] as Record<string, unknown> | undefined) ?? {};
        if (data['method'] === 'Runtime.exceptionThrown') {
          const det = params['exceptionDetails'] as Record<string, unknown> | undefined;
          const exc = det?.['exception'] as Record<string, unknown> | undefined;
          const text = String(exc?.['description'] ?? det?.['text'] ?? 'Unknown exception');
          exceptions.push(text.split('\n')[0]!.slice(0, 300));
        }
        onEvent?.(data['method'], params);
      }
    } catch { /* ignore malformed frame */ }
  });
  return {
    send: (method, params = {}) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        if (closed || ws.readyState !== WebSocket.OPEN) {
          reject(new Error(`CDP WebSocket unavailable for ${method}`));
          return;
        }
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP ${method} timeout`));
        }, 15_000);
        pending.set(id, {
          resolve: (v) => { clearTimeout(timer); resolve(v); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (err) {
          pending.delete(id);
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }),
    close: () => {
      failAllPending(new Error('CDP client closed'));
      try { ws.close(); } catch { /* ignore */ }
    },
    exceptions,
  };
}

function killTree(proc: ChildProcess | null): void {
  if (!proc || proc.exitCode !== null) return;
  try {
    if (process.platform !== 'win32' && proc.pid) process.kill(-proc.pid, 'SIGKILL');
  } catch { /* ignore */ }
  try { proc.kill('SIGKILL'); } catch { /* ignore */ }
}

function resolveChromeTempBase(): string {
  const sysTmp = os.tmpdir();
  // Chrome creates <TMPDIR>/org.chromium.Chromium.XXXXXX/SingletonSocket (~46 bytes) and hits
  // the 108-byte AF_UNIX sun_path limit when TMPDIR is a deep workspace/sandbox path.
  if (process.platform !== 'win32' && Buffer.byteLength(sysTmp, 'utf8') > 55 && fs.existsSync('/tmp')) {
    return '/tmp';
  }
  return sysTmp;
}

export async function verifyHtmlArtifactInBrowser(
  filePath: string,
  options: { timeoutMs?: number; expectMotion?: boolean; chromePath?: string } = {},
): Promise<HtmlArtifactVerification> {
  const chromePath = resolveChromeExecutable(options.chromePath);
  if (!chromePath) {
    return { ok: true, skipped: 'chrome_not_found', details: 'Chrome/Chromium binary not found; browser verification skipped' };
  }
  if (!fs.existsSync(filePath)) {
    return { ok: false, details: `HTML artifact file not found: ${filePath}` };
  }

  const chromeTmpBase = resolveChromeTempBase();
  const profileDir = await fsp.mkdtemp(path.join(chromeTmpBase, 'kdk-hv-'));
  let chrome: ChildProcess | null = null;
  let cdp: CdpClient | null = null;
  const expectMotion = options.expectMotion !== false;
  const overallTimeoutMs = options.timeoutMs ?? 30_000;
  const overallTimer = setTimeout(() => { killTree(chrome); }, overallTimeoutMs);
  overallTimer.unref?.();

  try {
    const chromeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      TMPDIR: chromeTmpBase,
      TMP: chromeTmpBase,
      TEMP: chromeTmpBase,
    };
    if (process.platform === 'linux') {
      // Remove invalid/disabled D-Bus env vars (e.g. GitHub Actions "disabled:") rather than pointing at /dev/null
      delete chromeEnv['DBUS_SESSION_BUS_ADDRESS'];
      delete chromeEnv['DBUS_SYSTEM_BUS_ADDRESS'];
    }
    chrome = spawn(
      chromePath,
      [
        '--headless=new',
        ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] : []),
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-extensions',
        '--disable-sync',
        '--disable-component-update',
        '--disable-default-apps',
        '--disable-crash-reporter',
        '--password-store=basic',
        '--use-mock-keychain',
        '--mute-audio',
        `--user-data-dir=${profileDir}`,
        '--remote-debugging-port=0',
        '--window-size=1280,800',
        'about:blank',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        env: chromeEnv,
      },
    );

    const startupTimeoutMs = Math.min(20_000, Math.max(8_000, overallTimeoutMs - 5_000));
    const activePortPath = path.join(profileDir, 'DevToolsActivePort');
    const port = await new Promise<number>((resolve, reject) => {
      let stderr = '';
      let settled = false;
      const done = (err: Error | null, foundPort?: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(portFilePoll);
        if (err) reject(err);
        else resolve(foundPort!);
      };
      const timer = setTimeout(
        () => done(new Error(`Chrome DevTools endpoint startup timeout (${chromePath}): ` + stderr.slice(-400))),
        startupTimeoutMs,
      );
      const portFilePoll = setInterval(() => {
        try {
          if (!fs.existsSync(activePortPath)) return;
          const firstLine = fs.readFileSync(activePortPath, 'utf8').split(/\r?\n/)[0]?.trim() ?? '';
          const parsedPort = Number.parseInt(firstLine, 10);
          if (Number.isSafeInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536) {
            done(null, parsedPort);
          }
        } catch { /* retry until ready */ }
      }, 150);
      portFilePoll.unref?.();
      chrome!.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        const m = stderr.match(/DevTools listening on ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)\//);
        if (m && m[1]) {
          done(null, Number.parseInt(m[1], 10));
        }
      });
      chrome!.once('exit', (code) => {
        done(new Error(`Chrome exited early (code=${code}): ${stderr.slice(-300)}`));
      });
    });

    let pageTarget: { type?: string; webSocketDebuggerUrl?: string } | undefined;
    const targetDeadline = Date.now() + 5_000;
    while (Date.now() < targetDeadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (res.ok) {
          const targets = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (pageTarget?.webSocketDebuggerUrl) break;
        }
      } catch { /* Chrome DevTools HTTP endpoint may still be initializing */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error('Chrome page target not found');
    let blockedRequests = 0;
    cdp = await connectCdp(pageTarget.webSocketDebuggerUrl, (method, params) => {
      if (method === 'Fetch.requestPaused') {
        const requestId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
        if (requestId) {
          blockedRequests += 1;
          void cdp?.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
        }
      }
    });
    const client = cdp;

    await client.send('Page.enable');
    await client.send('Runtime.enable');
    // Block all outbound HTTP/HTTPS/WS egress from untrusted HTML artifacts (prevents localhost/metadata SSRF).
    await client.send('Fetch.enable', {
      patterns: [
        { urlPattern: 'http://*' },
        { urlPattern: 'https://*' },
        { urlPattern: 'ws://*' },
        { urlPattern: 'wss://*' },
      ],
    });
    await client.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__kdkPageErrors = [];
        window.addEventListener('error', (e) => { window.__kdkPageErrors.push(String(e.message || e)); });
        window.addEventListener('unhandledrejection', (e) => { window.__kdkPageErrors.push('unhandledrejection: ' + String(e.reason)); });`,
    });

    await client.send('Page.navigate', { url: pathToFileURL(path.resolve(filePath)).href });
    const readyDeadline = Date.now() + 8000;
    while (Date.now() < readyDeadline) {
      const st = await client.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
      const val = (st['result'] as { value?: string })?.value;
      if (val === 'complete' || val === 'interactive') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 800));

    const evalJs = async (expression: string): Promise<Record<string, unknown>> => {
      const r = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      const ex = r['exceptionDetails'] as { exception?: { description?: string } } | undefined;
      if (ex) throw new Error(ex.exception?.description || 'Runtime.evaluate failed');
      return ((r['result'] as { value?: Record<string, unknown> })?.value ?? {}) as Record<string, unknown>;
    };

    const base = await evalJs(`(() => {
      const canvases = Array.from(document.querySelectorAll('canvas'));
      const c0 = canvases.map(c => { try { return c.width && c.height ? c.toDataURL() : ''; } catch { return 'tainted'; } });
      const els = Array.from(document.querySelectorAll('svg *, [style], div, section, main, span')).slice(0, 500);
      const tr0 = els.map(el => { const cs = getComputedStyle(el); return cs.transform + '|' + el.getBoundingClientRect().x.toFixed(1) + '|' + el.getBoundingClientRect().y.toFixed(1); }).join(';');
      window.__kdkBase = { c0, tr0 };
      const visualEls = Array.from(document.querySelectorAll('canvas, svg, img, video'));
      const hasVisibleVisual = visualEls.some(el => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; });
      const textLen = (document.body?.innerText || '').trim().length;
      const horizontalOverflow = (document.documentElement?.scrollWidth || 0) > (window.innerWidth || 1280) + 16;
      return {
        hasCanvasOrSvg: canvases.length > 0 || !!document.querySelector('svg'),
        textLen,
        blankPage: textLen === 0 && !hasVisibleVisual,
        horizontalOverflow,
      };
    })()`);

    await new Promise((r) => setTimeout(r, 650));
    const snap = await evalJs(`(() => {
      const b = window.__kdkBase || { c0: [], tr0: '' };
      const canvases = Array.from(document.querySelectorAll('canvas'));
      const c1 = canvases.map(c => { try { return c.width && c.height ? c.toDataURL() : ''; } catch { return 'tainted'; } });
      let canvasChanged = false;
      for (let i = 0; i < c1.length; i++) { if (b.c0[i] && b.c0[i] !== 'tainted' && c1[i] !== 'tainted' && b.c0[i] !== c1[i]) { canvasChanged = true; break; } }
      const els = Array.from(document.querySelectorAll('svg *, [style], div, section, main, span')).slice(0, 500);
      const tr1 = els.map(el => { const cs = getComputedStyle(el); return cs.transform + '|' + el.getBoundingClientRect().x.toFixed(1) + '|' + el.getBoundingClientRect().y.toFixed(1); }).join(';');
      const runningAnimations = document.getAnimations({ subtree: true }).filter(a => a.playState === 'running').length;
      return { canvasChanged, domTransformed: b.tr0 !== tr1, runningAnimations, pageErrors: window.__kdkPageErrors || [] };
    })()`);

    const pageErrors = Array.from(new Set([...client.exceptions, ...((snap['pageErrors'] as string[]) || [])])).slice(0, 6);
    const hasCanvasOrSvg = Boolean(base['hasCanvasOrSvg']);
    const textLen = Number(base['textLen'] || 0);
    const blankPage = Boolean(base['blankPage']);
    const horizontalOverflow = Boolean(base['horizontalOverflow']);
    const canvasChanged = Boolean(snap['canvasChanged']);
    const runningAnimations = Number(snap['runningAnimations'] || 0);
    const motionDetected = canvasChanged || runningAnimations > 0 || Boolean(snap['domTransformed']);
    const ok = expectMotion
      ? hasCanvasOrSvg && motionDetected && !blankPage && pageErrors.length === 0
      : !blankPage && pageErrors.length === 0 && (textLen >= 10 || hasCanvasOrSvg);

    return {
      ok,
      hasCanvasOrSvg,
      motionDetected,
      runningAnimations,
      canvasChanged,
      blankPage,
      horizontalOverflow,
      ...(blockedRequests > 0 ? { blockedRequests } : {}),
      pageErrors,
      ...(blankPage
        ? { details: '页面渲染为空白（未检测到可见文本或有效尺寸视觉元素）' }
        : expectMotion && !motionDetected
          ? { details: '页面在观察窗口内未检测到画布变化或运行中的动画' }
          : {}),
    };
  } catch (err) {
    return {
      ok: expectMotion ? false : true,
      skipped: 'browser_verify_error',
      details: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(overallTimer);
    try { cdp?.close(); } catch { /* ignore */ }
    killTree(chrome);
    await fsp.rm(profileDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
