import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { registerSecretForRedaction } from '../core/secret-hygiene.js';

const MAX_BROKER_BODY_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_UPSTREAM_TIMEOUT_MS = 120_000;
const MAX_UNIX_SOCKET_PATH_BYTES = 104;

async function createBrokerSocketDir(
  requestedParentDir: string,
): Promise<{ socketDir: string; socketPath: string }> {
  const candidates: Array<{ parent: string; prefix: string; filename: string }> = [
    { parent: requestedParentDir, prefix: 'kdk-broker-', filename: 'inference.sock' },
    { parent: requestedParentDir, prefix: 'kb-', filename: 'i.sock' },
  ];
  const fallbackParents = [os.tmpdir(), '/tmp'].filter(
    (dir, idx, arr) => Boolean(dir) && dir !== requestedParentDir && arr.indexOf(dir) === idx,
  );
  for (const fallback of fallbackParents) {
    candidates.push(
      { parent: fallback, prefix: 'kdk-broker-', filename: 'inference.sock' },
      { parent: fallback, prefix: 'kb-', filename: 'i.sock' },
    );
  }

  for (const candidate of candidates) {
    // mkdtemp appends 6 random ASCII characters to the prefix.
    const estimatedPath = path.join(candidate.parent, `${candidate.prefix}XXXXXX`, candidate.filename);
    if (Buffer.byteLength(estimatedPath, 'utf8') > MAX_UNIX_SOCKET_PATH_BYTES) {
      continue;
    }
    try {
      const socketDir = await fsp.mkdtemp(path.join(candidate.parent, candidate.prefix));
      await fsp.chmod(socketDir, 0o700);
      const socketPath = path.join(socketDir, candidate.filename);
      if (Buffer.byteLength(socketPath, 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES) {
        return { socketDir, socketPath };
      }
      await fsp.rm(socketDir, { recursive: true, force: true }).catch(() => {});
    } catch {
      // Try next shorter or writable fallback candidate
    }
  }

  throw new Error(
    `Unable to create Linux inference broker Unix socket within ${MAX_UNIX_SOCKET_PATH_BYTES}-byte AF_UNIX path limit (requested parent: '${requestedParentDir}')`,
  );
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const ALLOWED_INFERENCE_ROUTES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['GET', new Set(['/v1/models', '/models'])],
  ['POST', new Set(['/v1/chat/completions', '/chat/completions'])],
]);

export interface ValidatedLoopbackUpstream {
  origin: string;
  hostname: string;
  port: number;
  basePath: string;
}

/**
 * Strictly validates that the broker upstream is a local loopback HTTP
 * inference endpoint. Rejects remote hosts, LAN IPs, non-HTTP schemes,
 * embedded credentials, and query/fragment smuggling.
 */
export function assertLoopbackInferenceUpstream(rawBaseUrl: string): ValidatedLoopbackUpstream {
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl.trim());
  } catch {
    throw new Error(`Invalid local inference broker upstream URL: '${rawBaseUrl}'`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`Local inference broker upstream must use loopback http:, got '${parsed.protocol}'`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Local inference broker upstream must not contain embedded credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Local inference broker upstream must not contain query or fragment');
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Local inference broker refuses non-loopback upstream host '${parsed.hostname}'; only 127.0.0.1/::1/localhost are permitted`,
    );
  }
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid local inference broker upstream port: '${parsed.port}'`);
  }
  const normalizedBasePath = parsed.pathname.replace(/\/+$/, '');
  return {
    origin: `http://${host === 'localhost' ? '127.0.0.1' : host}:${port}`,
    hostname: host === 'localhost' ? '127.0.0.1' : host.replace(/^\[|\]$/g, ''),
    port,
    basePath: normalizedBasePath,
  };
}

export interface LinuxInferenceBrokerOptions {
  /** Local loopback inference base URL (e.g. `http://127.0.0.1:8000/v1` or `http://127.0.0.1:8080`). */
  upstreamBaseUrl: string;
  /** Optional upstream API key injected server-side (never exposed inside sandbox). */
  upstreamApiKey?: string;
  /** Optional socket directory base (defaults to `os.tmpdir()`). */
  socketParentDir?: string;
  /** Max request payload size in bytes (default 16 MiB). */
  maxBodyBytes?: number;
  /** Upstream request timeout in ms (default 120s). */
  upstreamTimeoutMs?: number;
}

export interface LinuxInferenceBrokerHandle {
  readonly socketPath: string;
  readonly socketDir: string;
  readonly token: string;
  readonly upstream: ValidatedLoopbackUpstream;
  close(): Promise<void>;
}

function safeTokenEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function extractBearerToken(req: IncomingMessage): string {
  const header = req.headers['authorization'];
  if (typeof header !== 'string') return '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? '';
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function normalizeAndValidateBrokerPath(rawUrl: string | undefined): {
  ok: boolean;
  pathname: string;
  reason?: string;
} {
  if (!rawUrl || !rawUrl.startsWith('/')) {
    return { ok: false, pathname: '', reason: 'proxy_absolute_uri_forbidden' };
  }
  if (rawUrl.includes('?') || rawUrl.includes('#') || rawUrl.includes('\\')) {
    return { ok: false, pathname: '', reason: 'query_or_escape_forbidden' };
  }
  if (rawUrl.includes('..') || rawUrl.includes('%2e') || rawUrl.includes('%2E') || rawUrl.includes('%2f') || rawUrl.includes('%2F')) {
    return { ok: false, pathname: '', reason: 'path_traversal_forbidden' };
  }
  const normalized = path.posix.normalize(rawUrl);
  if (normalized !== rawUrl) {
    return { ok: false, pathname: '', reason: 'non_canonical_path_forbidden' };
  }
  return { ok: true, pathname: normalized };
}

function resolveUpstreamPath(basePath: string, brokerPathname: string): string {
  // Avoid double `/v1/v1/...` when upstreamBaseUrl already ends with `/v1`.
  if (basePath.endsWith('/v1') && brokerPathname.startsWith('/v1/')) {
    return `${basePath}${brokerPathname.slice(3)}`;
  }
  if (basePath && !brokerPathname.startsWith(`${basePath}/`)) {
    return `${basePath}${brokerPathname}`;
  }
  return brokerPathname;
}

/**
 * Constrained Unix-domain-socket Local Inference Broker for Linux `bwrap --unshare-net`.
 *
 * Security invariants:
 * - Bridges ONLY allowlisted OpenAI-compatible local inference routes
 *   (`GET /v1/models`, `POST /v1/chat/completions`) across a `bwrap --unshare-net`
 *   network namespace boundary via a single per-run `0600` Unix domain socket.
 * - Strictly forbids HTTP `CONNECT`, absolute-URI proxying, path traversal,
 *   arbitrary HTTP verbs/paths, and non-loopback upstreams so it can NEVER act
 *   as a general-purpose network tunnel.
 * - Requires a per-run random Bearer token and injects any upstream API key
 *   only on the host side outside the sandbox.
 */
export async function startLinuxInferenceBroker(
  options: LinuxInferenceBrokerOptions,
): Promise<LinuxInferenceBrokerHandle> {
  const upstream = assertLoopbackInferenceUpstream(options.upstreamBaseUrl);
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BROKER_BODY_BYTES;
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const token = `kdk_broker_${randomBytes(24).toString('hex')}`;
  registerSecretForRedaction(token);

  const parentDir = options.socketParentDir ?? os.tmpdir();
  const { socketDir, socketPath } = await createBrokerSocketDir(parentDir);

  const server = http.createServer((req, res) => {
    void handleBrokerRequest(req, res, {
      token,
      upstream,
      upstreamApiKey: options.upstreamApiKey,
      maxBodyBytes,
      upstreamTimeoutMs,
    });
  });

  // Explicitly refuse HTTP CONNECT tunneling requests at the server level.
  server.on('connect', (_req, clientSocket) => {
    clientSocket.write('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    await fsp.chmod(socketPath, 0o600);
    server.unref();
  } catch (error) {
    await fsp.rm(socketDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  let closed = false;
  return {
    socketPath,
    socketDir,
    token,
    upstream,
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await fsp.rm(socketDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

async function handleBrokerRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: {
    token: string;
    upstream: ValidatedLoopbackUpstream;
    upstreamApiKey?: string;
    maxBodyBytes: number;
    upstreamTimeoutMs: number;
  },
): Promise<void> {
  const method = (req.method ?? '').toUpperCase();
  const allowedPaths = ALLOWED_INFERENCE_ROUTES.get(method);
  if (!allowedPaths) {
    sendJson(res, 405, {
      error: {
        code: 'broker_method_not_allowed',
        message: `Local inference broker forbids HTTP method '${method}'`,
      },
    });
    return;
  }

  const providedToken = extractBearerToken(req);
  if (!providedToken || !safeTokenEqual(providedToken, ctx.token)) {
    sendJson(res, 401, {
      error: {
        code: 'broker_unauthorized',
        message: 'Missing or invalid local inference broker token',
      },
    });
    return;
  }

  const checkedPath = normalizeAndValidateBrokerPath(req.url);
  if (!checkedPath.ok || !allowedPaths.has(checkedPath.pathname)) {
    sendJson(res, 403, {
      error: {
        code: checkedPath.reason ?? 'broker_route_forbidden',
        message: 'Route is not on the local inference broker allowlist',
      },
    });
    return;
  }

  let bodyBuf: Buffer | null = null;
  if (method === 'POST') {
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > ctx.maxBodyBytes) {
          sendJson(res, 413, {
            error: {
              code: 'broker_payload_too_large',
              message: `Request body exceeds ${ctx.maxBodyBytes} byte broker limit`,
            },
          });
          return;
        }
        chunks.push(buf);
      }
      bodyBuf = Buffer.concat(chunks);
    } catch {
      sendJson(res, 400, {
        error: { code: 'broker_read_error', message: 'Failed to read request body' },
      });
      return;
    }
  }

  const upstreamPath = resolveUpstreamPath(ctx.upstream.basePath, checkedPath.pathname);
  const upstreamHeaders: Record<string, string> = {
    Accept: typeof req.headers['accept'] === 'string' ? req.headers['accept'] : 'application/json',
  };
  if (method === 'POST') {
    upstreamHeaders['Content-Type'] = 'application/json; charset=utf-8';
    upstreamHeaders['Content-Length'] = String(bodyBuf?.byteLength ?? 0);
  }
  if (ctx.upstreamApiKey) {
    upstreamHeaders['Authorization'] = `Bearer ${ctx.upstreamApiKey}`;
  }

  await new Promise<void>((resolve) => {
    const upReq = http.request(
      {
        hostname: ctx.upstream.hostname,
        port: ctx.upstream.port,
        method,
        path: upstreamPath,
        headers: upstreamHeaders,
        timeout: ctx.upstreamTimeoutMs,
      },
      (upRes) => {
        const contentType = upRes.headers['content-type'] ?? 'application/json; charset=utf-8';
        res.writeHead(upRes.statusCode ?? 502, {
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
        });
        upRes.pipe(res);
        upRes.once('end', () => resolve());
        upRes.once('error', () => {
          if (!res.writableEnded) res.end();
          resolve();
        });
      },
    );

    upReq.once('timeout', () => {
      upReq.destroy(new Error('Upstream inference request timed out'));
    });

    upReq.once('error', () => {
      sendJson(res, 502, {
        error: {
          code: 'broker_upstream_error',
          message: 'Local inference upstream is unreachable',
        },
      });
      resolve();
    });

    req.once('close', () => {
      if (!res.writableEnded) upReq.destroy();
    });

    if (bodyBuf) upReq.write(bodyBuf);
    upReq.end();
  });
}

/**
 * Validates that a host-side broker socket path is a real Unix domain socket
 * (never a symlink) before bind-mounting it into a Bubblewrap namespace.
 */
export function assertCanonicalBrokerSocket(socketPath: string): string {
  const absolute = path.resolve(socketPath);
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(absolute);
  } catch {
    throw new Error(`Linux inference broker socket does not exist: ${absolute}`);
  }
  if (lstat.isSymbolicLink()) {
    throw new Error('Linux inference broker socket must not be a symbolic link');
  }
  if (!lstat.isSocket()) {
    throw new Error('Linux inference broker path must be a Unix domain socket');
  }
  return fs.realpathSync(absolute);
}
