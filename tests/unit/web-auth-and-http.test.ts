import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import {
  DASHBOARD_SESSION_COOKIE,
  dashboardSessionCookie,
  isSameOriginRequest,
  isTenantScopedApiPath,
  readCookie,
  shouldUseSecureCookie,
} from '../../dispatcher/web/auth.js';
import {
  HttpRequestError,
  readJsonBody,
  safeDecodePathSegment,
  sendJson,
} from '../../dispatcher/web/http.js';

function makeFakeReq(options: {
  headers?: Record<string, string>;
  remoteAddress?: string;
  encrypted?: boolean;
  body?: string | Buffer;
} = {}): IncomingMessage {
  const chunks = options.body !== undefined ? [Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body, 'utf8')] : [];
  const stream = Readable.from(chunks) as unknown as IncomingMessage & {
    headers: Record<string, string>;
    socket: { remoteAddress?: string; encrypted?: boolean };
  };
  stream.headers = Object.fromEntries(
    Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  stream.socket = {
    remoteAddress: options.remoteAddress,
    encrypted: options.encrypted,
  } as unknown as IncomingMessage['socket'];
  return stream;
}

function makeFakeRes(): {
  res: ServerResponse;
  statusCode: number;
  headers: Record<string, string>;
  body: string;
} {
  const capture = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: '',
    res: null as unknown as ServerResponse,
  };
  capture.res = {
    writeHead(status: number, headers?: Record<string, string>) {
      capture.statusCode = status;
      capture.headers = { ...(headers ?? {}) };
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        capture.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      }
      return this;
    },
  } as unknown as ServerResponse;
  return capture;
}

describe('dispatcher/web/http helpers', () => {
  it('decodes valid URI segments and rejects malformed encodings with HTTP 400', () => {
    assert.equal(safeDecodePathSegment('hello%20world'), 'hello world');
    assert.equal(safeDecodePathSegment('a%2Fb'), 'a/b');
    assert.throws(
      () => safeDecodePathSegment('%E0%A4%A'),
      (err: unknown) =>
        err instanceof HttpRequestError &&
        err.statusCode === 400 &&
        err.code === 'invalid_path_encoding',
    );
  });

  it('parses JSON objects, treats empty or non-object JSON as {}, and enforces size/syntax limits', async () => {
    const obj = await readJsonBody(makeFakeReq({ body: '{"a":1,"nested":{"ok":true}}' }));
    assert.deepEqual(obj, { a: 1, nested: { ok: true } });

    assert.deepEqual(await readJsonBody(makeFakeReq({ body: '   ' })), {});
    assert.deepEqual(await readJsonBody(makeFakeReq({ body: '[1,2,3]' })), {});
    assert.deepEqual(await readJsonBody(makeFakeReq({ body: '"hello"' })), {});

    await assert.rejects(
      readJsonBody(makeFakeReq({ body: '{invalid' })),
      (err: unknown) =>
        err instanceof HttpRequestError &&
        err.statusCode === 400 &&
        err.code === 'invalid_json',
    );

    await assert.rejects(
      readJsonBody(makeFakeReq({ body: 'x'.repeat(128) }), 64),
      (err: unknown) =>
        err instanceof HttpRequestError &&
        err.statusCode === 413 &&
        err.code === 'payload_too_large',
    );
  });

  it('writes JSON response with no-store cache headers via sendJson', () => {
    const capture = makeFakeRes();
    sendJson(capture.res, 201, { ok: true, id: 'item-1' });
    assert.equal(capture.statusCode, 201);
    assert.equal(capture.headers['Content-Type'], 'application/json; charset=utf-8');
    assert.equal(capture.headers['Cache-Control'], 'no-store');
    assert.deepEqual(JSON.parse(capture.body), { ok: true, id: 'item-1' });
  });
});

describe('dispatcher/web/auth cookie, CSRF, Secure-cookie, and tenant scope helpers', () => {
  it('parses named cookies including values containing equals signs', () => {
    const req = makeFakeReq({
      headers: { cookie: `theme=dark; ${DASHBOARD_SESSION_COOKIE}=abc=def==; lang=zh` },
    });
    assert.equal(readCookie(req, DASHBOARD_SESSION_COOKIE), 'abc=def==');
    assert.equal(readCookie(req, 'theme'), 'dark');
    assert.equal(readCookie(req, 'missing'), null);
    assert.equal(readCookie(makeFakeReq(), 'theme'), null);
  });

  it('enforces exact same-origin matching for CSRF defense', () => {
    assert.equal(
      isSameOriginRequest(
        makeFakeReq({ headers: { origin: 'https://Hub.Example.com:8443', host: 'hub.example.com:8443' } }),
      ),
      true,
    );
    assert.equal(
      isSameOriginRequest(
        makeFakeReq({ headers: { origin: 'http://127.0.0.1:8787', host: '127.0.0.1:8787' } }),
      ),
      true,
    );
    assert.equal(
      isSameOriginRequest(
        makeFakeReq({ headers: { origin: 'https://evil.example', host: 'hub.example.com' } }),
      ),
      false,
    );
    assert.equal(
      isSameOriginRequest(
        makeFakeReq({ headers: { origin: 'http://127.0.0.1:9999', host: '127.0.0.1:8787' } }),
      ),
      false,
    );
    assert.equal(
      isSameOriginRequest(
        makeFakeReq({ headers: { origin: 'javascript://127.0.0.1:8787', host: '127.0.0.1:8787' } }),
      ),
      false,
    );
    assert.equal(isSameOriginRequest(makeFakeReq({ headers: { host: '127.0.0.1:8787' } })), false);
  });

  it('sets Secure cookie attribute for TLS sockets, trusted proxy HTTPS, and same-origin HTTPS only', () => {
    assert.equal(shouldUseSecureCookie(makeFakeReq({ encrypted: true })), true);
    assert.equal(
      shouldUseSecureCookie(
        makeFakeReq({
          remoteAddress: '127.0.0.1',
          headers: { 'x-forwarded-proto': 'https, http' },
        }),
      ),
      true,
    );
    assert.equal(
      shouldUseSecureCookie(
        makeFakeReq({
          remoteAddress: '::ffff:127.0.0.1',
          headers: { 'x-forwarded-proto': 'https' },
        }),
      ),
      true,
    );
    // Untrusted peer spoofing X-Forwarded-Proto must NOT trigger Secure
    assert.equal(
      shouldUseSecureCookie(
        makeFakeReq({
          remoteAddress: '203.0.113.42',
          headers: { 'x-forwarded-proto': 'https' },
        }),
      ),
      false,
    );
    // Same-origin HTTPS Origin triggers Secure; cross-origin HTTPS Origin does not
    assert.equal(
      shouldUseSecureCookie(
        makeFakeReq({
          remoteAddress: '203.0.113.42',
          headers: { origin: 'https://dash.example.com', host: 'dash.example.com' },
        }),
      ),
      true,
    );
    assert.equal(
      shouldUseSecureCookie(
        makeFakeReq({
          remoteAddress: '203.0.113.42',
          headers: { origin: 'https://evil.example.com', host: 'dash.example.com' },
        }),
      ),
      false,
    );

    const activeCookie = dashboardSessionCookie(
      makeFakeReq({ remoteAddress: '127.0.0.1', headers: { 'x-forwarded-proto': 'https' } }),
      'sess_123',
      3600,
    );
    assert.ok(activeCookie.includes(`${DASHBOARD_SESSION_COOKIE}=sess_123`));
    assert.ok(activeCookie.includes('HttpOnly'));
    assert.ok(activeCookie.includes('SameSite=Strict'));
    assert.ok(activeCookie.includes('Max-Age=3600'));
    assert.ok(activeCookie.includes('Secure'));
    assert.equal(activeCookie.includes('Expires='), false);

    const clearedCookie = dashboardSessionCookie(makeFakeReq({ remoteAddress: '127.0.0.1' }), '', 0);
    assert.ok(clearedCookie.includes('Max-Age=0'));
    assert.ok(clearedCookie.includes('Expires=Thu, 01 Jan 1970 00:00:00 GMT'));
    assert.equal(clearedCookie.includes('Secure'), false);
  });

  it('distinguishes tenant-scoped API paths from platform-operator routes', () => {
    // Allowed tenant-scoped paths
    assert.equal(isTenantScopedApiPath('GET', '/api/tasks'), true);
    assert.equal(isTenantScopedApiPath('GET', '/api/tasks/run_1/events'), true);
    assert.equal(isTenantScopedApiPath('GET', '/api/tasks/run_1/artifacts/report.md/download'), true);
    assert.equal(isTenantScopedApiPath('POST', '/api/tasks/run_1/cancel'), true);
    assert.equal(isTenantScopedApiPath('GET', '/api/sessions'), true);
    assert.equal(isTenantScopedApiPath('POST', '/api/sessions/sess_1/dispatch'), true);
    assert.equal(isTenantScopedApiPath('POST', '/api/workflows/wf_1/runs'), true);
    assert.equal(isTenantScopedApiPath('GET', '/api/projects/p1'), true);
    assert.equal(isTenantScopedApiPath('GET', '/api/assets/duplicates'), true);

    // Disallowed methods or platform-only routes
    assert.equal(isTenantScopedApiPath('DELETE', '/api/tasks/run_1'), false);
    assert.equal(isTenantScopedApiPath('POST', '/api/tasks/run_1/approve'), false);
    assert.equal(isTenantScopedApiPath('GET', '/api/nodes'), false);
    assert.equal(isTenantScopedApiPath('POST', '/api/system/upgrade'), false);
    assert.equal(isTenantScopedApiPath('GET', '/api/gateway'), false);
    assert.equal(isTenantScopedApiPath('GET', '/api/backends'), false);
    assert.equal(isTenantScopedApiPath('POST', '/api/roles'), false);
  });
});
