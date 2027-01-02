import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { KestrelDockDispatcher } from '../core/dispatcher.js';
import { MAX_SSE_LOG_CHUNK_BYTES, sendJson } from './http.js';

export interface SseStreamManagerOptions {
  dispatcher: KestrelDockDispatcher;
  sseIntervalMs: number;
  taskStreamIntervalMs?: number;
  softBufferLimitBytes?: number;
  hardBufferLimitBytes?: number;
}

export const SSE_SOFT_BUFFER_LIMIT_BYTES = 2 * 1024 * 1024;
export const SSE_HARD_BUFFER_LIMIT_BYTES = 16 * 1024 * 1024;
const MAX_LOG_LINE_BUFFER_CHARS = MAX_SSE_LOG_CHUNK_BYTES;

export class SseStreamManager {
  private readonly dispatcher: KestrelDockDispatcher;
  private readonly sseIntervalMs: number;
  private readonly taskStreamIntervalMs: number;
  private readonly softBufferLimitBytes: number;
  private readonly hardBufferLimitBytes: number;
  private readonly activeStreams = new Set<() => void>();

  constructor(options: SseStreamManagerOptions) {
    this.dispatcher = options.dispatcher;
    this.sseIntervalMs = options.sseIntervalMs;
    this.taskStreamIntervalMs = options.taskStreamIntervalMs ?? 500;
    this.softBufferLimitBytes = options.softBufferLimitBytes ?? SSE_SOFT_BUFFER_LIMIT_BYTES;
    this.hardBufferLimitBytes = options.hardBufferLimitBytes ?? SSE_HARD_BUFFER_LIMIT_BYTES;
  }

  public closeAll(): void {
    for (const cleanup of Array.from(this.activeStreams)) {
      cleanup();
    }
    this.activeStreams.clear();
  }

  public handleGlobalSse(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');

    let closed = false;
    let inFlight = false;
    const pushSnapshot = async () => {
      if (closed || inFlight) return;
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      if ((res.writableLength ?? 0) > this.hardBufferLimitBytes) {
        cleanup();
        return;
      }
      if ((res.writableLength ?? 0) > this.softBufferLimitBytes) return;
      inFlight = true;
      try {
        const status = await this.dispatcher.getStatus();
        const tasks = this.dispatcher.listTasks({ limit: 100 });
        if (!closed && !res.writableEnded && (res.writableLength ?? 0) <= this.softBufferLimitBytes) {
          res.write(`event: snapshot\ndata: ${JSON.stringify({ status, tasks })}\n\n`);
        }
      } catch {
        // ignore transient poll error while stream is closing
      } finally {
        inFlight = false;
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
    res.once('close', cleanup);
    req.once('aborted', cleanup);
  }

  public handleTaskStreamSse(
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
    const logPath = path.join(runDir, 'worker.log');
    let eventCursor = this.dispatcher.stateStore.getLatestEventId(runId);
    let logOffset = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
    let logIdentity = fs.existsSync(logPath)
      ? (() => { const stat = fs.statSync(logPath); return String(stat.dev) + ':' + String(stat.ino); })()
      : null;
    let logDecoder = new StringDecoder('utf8');
    let logRemainder = '';
    let closed = false;

    const readBytesDelta = (filePath: string, currentOffset: number): { nextOffset: number; bytes: Buffer | null } => {
      let fd: number;
      try {
        fd = fs.openSync(filePath, 'r');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { nextOffset: 0, bytes: null };
        }
        throw error;
      }
      try {
        const stat = fs.fstatSync(fd);
        const size = stat.size;
        const nextIdentity = String(stat.dev) + ':' + String(stat.ino);
        const identityChanged = filePath === logPath && logIdentity !== null && logIdentity !== nextIdentity;
        if (filePath === logPath) logIdentity = nextIdentity;
        const startOffset = identityChanged || size < currentOffset ? 0 : currentOffset;
        if (size <= startOffset) return { nextOffset: startOffset, bytes: null };
        const readLen = Math.min(size - startOffset, MAX_SSE_LOG_CHUNK_BYTES);
        const buf = Buffer.alloc(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, startOffset);
        return {
          nextOffset: startOffset + bytesRead,
          bytes: bytesRead > 0 ? buf.subarray(0, bytesRead) : null,
        };
      } finally {
        fs.closeSync(fd);
      }
    };

    const emitLogLine = (line: string) => {
      // BUG-144: Strip/split CR so inline carriage returns from progress bars never break SSE frame boundaries.
      const trimmed = line.replace(/\r+$/, '');
      for (const segment of trimmed.split('\r')) {
        const clean = segment.replace(/[\r\n]/g, ' ');
        res.write(`event: worker_log\ndata: ${clean}\n\n`);
      }
    };

    let unsubscribeTextDelta: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      unsubscribeTextDelta?.();
      if (timer) clearInterval(timer);
      this.activeStreams.delete(cleanup);
      try {
        res.end();
      } catch {
        // ignore
      }
    };

    unsubscribeTextDelta = this.dispatcher.liveTextStream?.subscribe(runId, (chunk) => {
      if (closed || res.writableEnded || res.destroyed) return;
      try {
        if ((res.writableLength ?? 0) > this.hardBufferLimitBytes) {
          cleanup();
          return;
        }
        res.write(`event: text_delta\ndata: ${JSON.stringify(chunk)}\n\n`);
      } catch {
        cleanup();
      }
    });

    timer = setInterval(() => {
      if (closed) return;
      try {
        if (res.writableEnded || res.destroyed) {
          cleanup();
          return;
        }
        const bufferedBytes = res.writableLength ?? 0;
        if (bufferedBytes > this.hardBufferLimitBytes) {
          cleanup();
          return;
        }
        // Pause cursor advancement while client output is backlogged so nothing is lost.
        if (bufferedBytes > this.softBufferLimitBytes) return;

        try {
          const events = this.dispatcher.stateStore.getEvents(runId, 500, eventCursor);
          for (const event of events) {
            const line = JSON.stringify({ ...event.payload, ts: event.ts, event: event.eventType });
            res.write(`event: task_event\ndata: ${line}\n\n`);
            eventCursor = event.id;
          }
        } catch {
          // The stream remains open; SQLite read failures are surfaced through
          // the task's normal status/health endpoints without fabricating events.
        }

        try {
          const delta = readBytesDelta(logPath, logOffset);
          logOffset = delta.nextOffset;
          if (delta.bytes) {
            const decoded = logDecoder.write(delta.bytes);
            const combined = logRemainder + decoded;
            const parts = combined.split('\n');
            logRemainder = parts.pop() ?? '';
            for (const part of parts) {
              if (part.length > 0 || combined.length > 0) emitLogLine(part);
            }
            if (logRemainder.length > MAX_LOG_LINE_BUFFER_CHARS) {
              emitLogLine(logRemainder);
              logRemainder = '';
            }
          }
        } catch {
          // Non-ENOENT filesystem errors must not crash the SSE interval loop.
        }
      } catch {
        cleanup();
      }
    }, this.taskStreamIntervalMs);
    timer.unref();

    this.activeStreams.add(cleanup);
    res.once('close', cleanup);
    req.once('aborted', cleanup);
  }

  /**
   * P54.1: Relay a federated peer's SSE task stream directly to a Dashboard browser client.
   */
  public handleRemoteTaskStreamSse(
    req: IncomingMessage,
    res: ServerResponse,
    nodeId: string,
    remoteRunId: string,
  ): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(': remote-task-stream-connected\n\n');

    const abortCtrl = new AbortController();
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      abortCtrl.abort();
      this.activeStreams.delete(cleanup);
      try {
        if (!res.writableEnded) res.end();
      } catch { /* ignore */ }
    };

    this.activeStreams.add(cleanup);
    res.once('close', cleanup);
    req.once('aborted', cleanup);

    void this.dispatcher.nodeFederation
      .subscribeRemoteTaskStream({
        nodeId,
        remoteRunId,
        timeoutMs: 30 * 60_000,
        signal: abortCtrl.signal,
        onFrame: (frame) => {
          if (closed || res.writableEnded || res.destroyed) return;
          try {
            if (frame.event === 'task_event' && frame.data && typeof frame.data === 'object') {
              const ev = frame.data as Record<string, unknown>;
              const payload = ev['payload'] && typeof ev['payload'] === 'object' ? (ev['payload'] as Record<string, unknown>) : {};
              const line = JSON.stringify({ ...payload, ts: ev['ts'], event: ev['eventType'] ?? 'task_event' });
              res.write(`event: task_event\ndata: ${line}\n\n`);
            } else {
              // BUG-144: Restrict relayed remote SSE event names to safe token characters.
              const safeEvent = /^[A-Za-z0-9_-]{1,64}$/.test(frame.event) ? frame.event : 'message';
              res.write(`event: ${safeEvent}\ndata: ${JSON.stringify(frame.data)}\n\n`);
            }
          } catch {
            cleanup();
          }
        },
      })
      .catch(() => {
        if (!closed && !res.writableEnded && !res.destroyed) {
          try {
            res.write('event: stream_error\ndata: {"error":"remote_stream_unavailable"}\n\n');
          } catch { /* ignore */ }
        }
      })
      .finally(() => {
        cleanup();
      });
  }
}
