import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export const DASHBOARD_V3_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'";

/**
 * Resolves the compiled `dist/web/` directory from either compiled `dist/dispatcher/web/`
 * or source `dispatcher/web/` execution contexts.
 */
export function resolveWebDistDir(explicitDir?: string): string | null {
  const candidates = explicitDir
    ? [explicitDir]
    : [
        path.resolve(__dirname, '../../web'),
        path.resolve(__dirname, '../../dist/web'),
        path.resolve(process.cwd(), 'dist/web'),
      ];
  for (const dir of candidates) {
    try {
      const real = fs.realpathSync(dir);
      if (fs.existsSync(path.join(real, 'index.html'))) {
        return real;
      }
    } catch {
      // candidate not present
    }
  }
  return null;
}

/**
 * Safely serves static files from `dist/web/` under strict canonical path confinement
 * (rejecting traversal, null bytes, and symlinks escaping `webDistDir`).
 * Returns `true` if handled, `false` otherwise.
 */
export function serveDashboardV3Static(
  res: ServerResponse,
  pathname: string,
  mountPrefix: string,
  explicitDistDir?: string,
): boolean {
  if (pathname === mountPrefix && mountPrefix !== '/') {
    res.writeHead(302, { Location: `${mountPrefix}/`, 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }

  const normalizedPrefix = mountPrefix.endsWith('/') ? mountPrefix : `${mountPrefix}/`;
  if (!pathname.startsWith(normalizedPrefix)) {
    return false;
  }

  const webDistDir = resolveWebDistDir(explicitDistDir);
  if (!webDistDir) {
    res.writeHead(503, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(
      JSON.stringify({
        error: {
          code: 'dashboard_v3_not_built',
          message: 'Dashboard v3 static assets (dist/web) are not built. Run `npm run build:web`.',
        },
      }),
    );
    return true;
  }

  let relPath = pathname.slice(normalizedPrefix.length);
  try {
    relPath = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end('Malformed URI');
    return true;
  }

  if (relPath.includes('\0') || relPath.includes('\\')) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end('Invalid path');
    return true;
  }

  const trimmed = relPath.replace(/^\/+/, '');
  const segments = trimmed ? trimmed.split('/') : [];
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end('Forbidden');
    return true;
  }

  // SPA fallback to index.html for extension-less routes; exact file lookup for assets
  const requestedTarget = trimmed === '' ? 'index.html' : trimmed;
  const candidatePath = path.resolve(webDistDir, requestedTarget);
  const rootPrefix = webDistDir.endsWith(path.sep) ? webDistDir : `${webDistDir}${path.sep}`;
  if (candidatePath !== webDistDir && !candidatePath.startsWith(rootPrefix)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end('Forbidden');
    return true;
  }

  let finalPath = candidatePath;
  if (!fs.existsSync(finalPath) || fs.statSync(finalPath).isDirectory()) {
    // Only SPA-fallback if not requesting inside /assets/
    if (trimmed.startsWith('assets/') || path.extname(trimmed) !== '') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
      res.end('Not found');
      return true;
    }
    finalPath = path.join(webDistDir, 'index.html');
  }

  let realFinalPath: string;
  try {
    realFinalPath = fs.realpathSync(finalPath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end('Not found');
    return true;
  }

  if (!realFinalPath.startsWith(rootPrefix)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end('Forbidden');
    return true;
  }

  const ext = path.extname(realFinalPath).toLowerCase();
  const contentType = CONTENT_TYPES[ext] ?? 'application/octet-stream';
  const isHashedAsset = realFinalPath.startsWith(path.join(webDistDir, 'assets') + path.sep);
  const content = fs.readFileSync(realFinalPath);

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Security-Policy': DASHBOARD_V3_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-store',
  });
  res.end(content);
  return true;
}
