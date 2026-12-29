import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const KESTRELDOCK_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <defs>
    <linearGradient id="kdk-bg" x1="0%" y1="100%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#0F172A" />
      <stop offset="55%" stop-color="#1D4ED8" />
      <stop offset="100%" stop-color="#2563EB" />
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="15" fill="url(#kdk-bg)" />
  <path
    fill="#FFFFFF"
    d="M32 22 L35.5 24 L37.5 29.5 L43 25 L56 15 L53.5 23 L45 29 L53 25.5 L49.5 34 L37 41 L42 47.5 L38.5 50.5 L35.5 45.5 L36.5 52 L32 55.5 L27.5 52 L28.5 45.5 L25.5 50.5 L22 47.5 L27 41 L14.5 34 L11 25.5 L19 29 L10.5 23 L8 15 L21 25 L26.5 29.5 L28.5 24 Z"
  />
  <circle cx="32" cy="35" r="4.2" fill="#38BDF8" />
</svg>
`;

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

const HASHED_ASSET_CACHE = new Map<string, { mtimeMs: number; size: number; content: Buffer }>();
const MAX_HASHED_ASSET_CACHE_ENTRIES = 64;

function readStaticFileBuffer(realFinalPath: string, isHashedAsset: boolean): Buffer {
  if (!isHashedAsset) return fs.readFileSync(realFinalPath);
  const stat = fs.statSync(realFinalPath);
  const cached = HASHED_ASSET_CACHE.get(realFinalPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.content;
  }
  const content = fs.readFileSync(realFinalPath);
  if (HASHED_ASSET_CACHE.size >= MAX_HASHED_ASSET_CACHE_ENTRIES) {
    const oldest = HASHED_ASSET_CACHE.keys().next().value;
    if (oldest !== undefined) HASHED_ASSET_CACHE.delete(oldest);
  }
  HASHED_ASSET_CACHE.set(realFinalPath, { mtimeMs: stat.mtimeMs, size: stat.size, content });
  return content;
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
  headOnly = false,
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
  const content = readStaticFileBuffer(realFinalPath, isHashedAsset);

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': content.byteLength,
    'Content-Security-Policy': DASHBOARD_V3_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-store',
  });
  res.end(headOnly ? undefined : content);
  return true;
}
