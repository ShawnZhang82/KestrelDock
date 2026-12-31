import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import type { KestrelDockDispatcher } from '../core/dispatcher.js';
import type { ScalingRecommendationManager } from '../core/scaling-recommendations.js';
import type { DashboardAuthManager, WebApiPrincipal } from './auth.js';
import type { SseStreamManager } from './sse.js';

export interface WebRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  url: URL;
  pathname: string;
  apiPrincipal: WebApiPrincipal | null;
  dispatcher: KestrelDockDispatcher;
  scalingRecommendationManager: ScalingRecommendationManager;
  auth: DashboardAuthManager;
  sse: SseStreamManager;
}

export type WebRouteHandler = (ctx: WebRouteContext) => Promise<boolean>;

export function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * Streams a local file to an HTTP ServerResponse without blocking the event loop,
 * falling back cleanly for minimal non-stream mock response objects in unit tests.
 */
export async function streamFileToResponse(filePath: string, res: ServerResponse): Promise<void> {
  const isWritableStream =
    typeof (res as unknown as { on?: unknown }).on === 'function'
    && typeof (res as unknown as { write?: unknown }).write === 'function';
  if (!isWritableStream) {
    const data = await fs.promises.readFile(filePath);
    res.end(data);
    return;
  }
  try {
    await pipeline(fs.createReadStream(filePath), res);
  } catch {
    if (!res.writableEnded && typeof res.destroy === 'function') {
      res.destroy();
    }
  }
}

export const MAX_WORKFLOW_BUNDLE_REQUEST_BYTES = 10 * 1024 * 1024 + 256 * 1024;
export const MAX_SSE_LOG_CHUNK_BYTES = 256 * 1024;

export class HttpRequestError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpRequestError';
  }
}

export function safeDecodePathSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpRequestError(400, 'invalid_path_encoding', 'Malformed URL path encoding');
  }
}

export async function readJsonBody(req: IncomingMessage, maxBytes = 65536): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new HttpRequestError(413, 'payload_too_large', `Request body exceeds ${maxBytes} byte limit`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpRequestError(400, 'invalid_json', 'Request body must be valid JSON');
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}
