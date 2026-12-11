import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { KestrelDockDispatcher } from '../core/dispatcher.js';
import type { TaskStatus } from '../core/types.js';
import { renderDashboardHtml } from './ui.js';

export interface WebServerOptions {
  host?: string;
  port?: number;
  allowRemote?: boolean;
  sseIntervalMs?: number;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > 65536) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

export class KestrelDockWebServer {
  private readonly dispatcher: KestrelDockDispatcher;
  private readonly host: string;
  private readonly port: number;
  private readonly sseIntervalMs: number;
  private readonly server: http.Server;
  private readonly activeStreams = new Set<() => void>();

  constructor(dispatcher: KestrelDockDispatcher, options: WebServerOptions = {}) {
    this.dispatcher = dispatcher;
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 8787;
    this.sseIntervalMs = options.sseIntervalMs ?? 1500;

    if (!options.allowRemote && !LOOPBACK_HOSTS.has(this.host)) {
      throw new Error(
        `Refusing to bind KestrelDock Web dashboard to non-loopback host '${this.host}' without explicit allowRemote=true`,
      );
    }

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  public async start(): Promise<{ host: string; port: number; url: string }> {
    await this.dispatcher.init();
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    const addr = this.server.address() as AddressInfo;
    const actualPort = addr?.port ?? this.port;
    return {
      host: this.host,
      port: actualPort,
      url: `http://${this.host}:${actualPort}`,
    };
  }

  public async close(): Promise<void> {
    for (const cleanup of Array.from(this.activeStreams)) {
      cleanup();
    }
    this.activeStreams.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', `http://${this.host}:${this.port}`);
      const pathname = url.pathname;

      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderDashboardHtml());
        return;
      }

      if (method === 'GET' && pathname === '/api/status') {
        const status = await this.dispatcher.getStatus();
        sendJson(res, 200, status);
        return;
      }

      if (method === 'GET' && pathname === '/api/tasks') {
        const role = url.searchParams.get('role') ?? undefined;
        const status = (url.searchParams.get('status') as TaskStatus | null) ?? undefined;
        const batchId = url.searchParams.get('batch_id') ?? undefined;
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
        const tasks = this.dispatcher.listTasks({
          role: role || undefined,
          status: status || undefined,
          batchId: batchId || undefined,
          limit: Number.isFinite(limit) ? limit : 50,
        });
        sendJson(res, 200, { tasks });
        return;
      }

      if (method === 'GET' && pathname === '/api/stream') {
        this.handleGlobalSse(req, res);
        return;
      }

      // /api/tasks/:runId/stream
      const streamMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/stream$/);
      if (method === 'GET' && streamMatch?.[1]) {
        const runId = decodeURIComponent(streamMatch[1]);
        this.handleTaskStreamSse(req, res, runId);
        return;
      }

      // /api/tasks/:runId/cancel
      const cancelMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
      if (method === 'POST' && cancelMatch?.[1]) {
        const runId = decodeURIComponent(cancelMatch[1]);
        const updated = await this.dispatcher.cancelTask(runId);
        if (!updated) {
          sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
          return;
        }
        sendJson(res, 200, { task: updated });
        return;
      }

      // /api/tasks/:runId/diff
      const diffMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/diff$/);
      if (method === 'GET' && diffMatch?.[1]) {
        const runId = decodeURIComponent(diffMatch[1]);
        try {
          const preview = await this.dispatcher.getPatchPreview(runId);
          sendJson(res, 200, preview);
        } catch (err) {
          sendJson(res, 404, {
            error: { code: 'not_found', message: err instanceof Error ? err.message : String(err) },
          });
        }
        return;
      }

      // /api/tasks/:runId/review
      const reviewMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/review$/);
      if (method === 'POST' && reviewMatch?.[1]) {
        const runId = decodeURIComponent(reviewMatch[1]);
        try {
          const reviewTask = await this.dispatcher.requestReviewForWriter(runId);
          sendJson(res, 200, { review_task: reviewTask });
        } catch (err) {
          sendJson(res, 400, {
            error: {
              code: 'review_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      // /api/tasks/:runId/approve
      const approveMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/approve$/);
      if (method === 'POST' && approveMatch?.[1]) {
        const runId = decodeURIComponent(approveMatch[1]);
        const body = await readJsonBody(req);
        const note = typeof body['note'] === 'string' ? body['note'] : undefined;
        try {
          const resData = await this.dispatcher.approveAndMerge(runId, { note });
          sendJson(res, 200, resData);
        } catch (err) {
          sendJson(res, 400, {
            error: {
              code: 'approval_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      // /api/tasks/:runId/reject
      const rejectMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/reject$/);
      if (method === 'POST' && rejectMatch?.[1]) {
        const runId = decodeURIComponent(rejectMatch[1]);
        const body = await readJsonBody(req);
        const note = typeof body['note'] === 'string' ? body['note'] : undefined;
        try {
          const task = await this.dispatcher.rejectPatch(runId, { note });
          sendJson(res, 200, { task });
        } catch (err) {
          sendJson(res, 400, {
            error: {
              code: 'rejection_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      // /api/tasks/:runId/artifacts/:name
      const artMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/artifacts\/([^/]+)$/);
      if (method === 'GET' && artMatch?.[1] && artMatch[2]) {
        const runId = decodeURIComponent(artMatch[1]);
        const name = decodeURIComponent(artMatch[2]);
        const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10) || 0;
        const maxBytes = Number.parseInt(url.searchParams.get('max_bytes') ?? '65536', 10) || 65536;
        try {
          const chunk = await this.dispatcher.getArtifact(runId, name, offset, maxBytes);
          sendJson(res, 200, chunk);
        } catch (err) {
          sendJson(res, 404, {
            error: {
              code: 'artifact_not_found',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      // /api/tasks/:runId
      const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (method === 'GET' && taskMatch?.[1]) {
        const runId = decodeURIComponent(taskMatch[1]);
        const task = this.dispatcher.getTask(runId);
        if (!task) {
          sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
          return;
        }
        const events = this.dispatcher.stateStore.getEvents(runId, 200);
        sendJson(res, 200, { task, events });
        return;
      }

      sendJson(res, 404, { error: { code: 'not_found', message: `Route not found: ${method} ${pathname}` } });
    } catch (err) {
      sendJson(res, 500, {
        error: {
          code: 'internal_error',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  private handleGlobalSse(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');

    let closed = false;
    const pushSnapshot = async () => {
      if (closed) return;
      try {
        const status = await this.dispatcher.getStatus();
        const tasks = this.dispatcher.listTasks({ limit: 100 });
        if (!closed) {
          res.write(`event: snapshot\ndata: ${JSON.stringify({ status, tasks })}\n\n`);
        }
      } catch {
        // ignore transient poll error while stream is closing
      }
    };

    void pushSnapshot();
    const timer = setInterval(() => {
      void pushSnapshot();
    }, this.sseIntervalMs);
    timer.unref();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      this.activeStreams.delete(cleanup);
      try {
        res.end();
      } catch {
        // ignore
      }
    };

    this.activeStreams.add(cleanup);
    req.once('close', cleanup);
  }

  private handleTaskStreamSse(
    req: IncomingMessage,
    res: ServerResponse,
    runId: string,
  ): void {
    const task = this.dispatcher.getTask(runId);
    if (!task) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Task not found: ${runId}` } });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(': task-stream-connected\n\n');

    const runDir = this.dispatcher.stateStore.getRunDir(runId);
    const eventsPath = path.join(runDir, 'events.jsonl');
    const logPath = path.join(runDir, 'worker.log');
    let eventsOffset = fs.existsSync(eventsPath) ? fs.statSync(eventsPath).size : 0;
    let logOffset = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
    let closed = false;

    const readDelta = (filePath: string, currentOffset: number): { nextOffset: number; text: string } => {
      if (!fs.existsSync(filePath)) return { nextOffset: currentOffset, text: '' };
      const size = fs.statSync(filePath).size;
      if (size <= currentOffset) return { nextOffset: currentOffset, text: '' };
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(size - currentOffset);
        fs.readSync(fd, buf, 0, buf.length, currentOffset);
        return { nextOffset: size, text: buf.toString('utf8') };
      } finally {
        fs.closeSync(fd);
      }
    };

    const timer = setInterval(() => {
      if (closed) return;
      const evDelta = readDelta(eventsPath, eventsOffset);
      eventsOffset = evDelta.nextOffset;
      if (evDelta.text) {
        for (const line of evDelta.text.split('\n')) {
          if (line.trim()) {
            res.write(`event: task_event\ndata: ${line}\n\n`);
          }
        }
      }

      const logDelta = readDelta(logPath, logOffset);
      logOffset = logDelta.nextOffset;
      if (logDelta.text) {
        for (const line of logDelta.text.split('\n')) {
          if (line.length > 0) {
            res.write(`event: worker_log\ndata: ${line}\n\n`);
          }
        }
      }
    }, 500);
    timer.unref();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      this.activeStreams.delete(cleanup);
      try {
        res.end();
      } catch {
        // ignore
      }
    };

    this.activeStreams.add(cleanup);
    req.once('close', cleanup);
  }
}
