import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { KestrelDockDispatcher } from '../core/dispatcher.js';
import { MAX_SSE_LOG_CHUNK_BYTES, sendJson } from './http.js';

export interface SseStreamManagerOptions {
  dispatcher: KestrelDockDispatcher;
  sseIntervalMs: number;
}

export class SseStreamManager {
  private readonly dispatcher: KestrelDockDispatcher;
  private readonly sseIntervalMs: number;
  private readonly activeStreams = new Set<() => void>();

  constructor(options: SseStreamManagerOptions) {
    this.dispatcher = options.dispatcher;
    this.sseIntervalMs = options.sseIntervalMs;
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
      inFlight = true;
      try {
        const status = await this.dispatcher.getStatus();
        const tasks = this.dispatcher.listTasks({ limit: 100 });
        if (!closed && !res.writableEnded) {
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
    let closed = false;

    const readDelta = (filePath: string, currentOffset: number): { nextOffset: number; text: string } => {
      let fd: number;
      try {
        fd = fs.openSync(filePath, 'r');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { nextOffset: 0, text: '' };
        }
        throw error;
      }
      try {
        // fstat/read on one descriptor avoids a rotate/rename race between
        // examining the path and opening the bytes being tailed.
        const stat = fs.fstatSync(fd);
        const size = stat.size;
        const nextIdentity = String(stat.dev) + ':' + String(stat.ino);
        const identityChanged = filePath === logPath && logIdentity !== null && logIdentity !== nextIdentity;
        if (filePath === logPath) logIdentity = nextIdentity;
        const startOffset = identityChanged || size < currentOffset ? 0 : currentOffset;
        if (size <= startOffset) return { nextOffset: startOffset, text: '' };
        const readLen = Math.min(size - startOffset, MAX_SSE_LOG_CHUNK_BYTES);
        const buf = Buffer.alloc(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, startOffset);
        return {
          nextOffset: startOffset + bytesRead,
          text: bytesRead > 0 ? buf.subarray(0, bytesRead).toString('utf8') : '',
        };
      } finally {
        fs.closeSync(fd);
      }
    };

    const timer = setInterval(() => {
      if (closed) return;
      try {
        try {
          const events = this.dispatcher.stateStore.getEvents(runId, 500, eventCursor);
          for (const event of events) {
            const line = JSON.stringify({ ts: event.ts, event: event.eventType, ...event.payload });
            res.write(`event: task_event\ndata: ${line}\n\n`);
            eventCursor = event.id;
          }
        } catch {
          // The stream remains open; SQLite read failures are surfaced through
          // the task's normal status/health endpoints without fabricating events.
        }

        let logDelta: { nextOffset: number; text: string } | null = null;
        try {
          logDelta = readDelta(logPath, logOffset);
        } catch {
          // Non-ENOENT filesystem errors must not crash the SSE interval loop.
        }
        if (logDelta) {
          logOffset = logDelta.nextOffset;
          if (logDelta.text) {
            for (const line of logDelta.text.split('\n')) {
              if (line.length > 0) {
                res.write(`event: worker_log\ndata: ${line}\n\n`);
              }
            }
          }
        }
      } catch {
        cleanup();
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
    res.once('close', cleanup);
    req.once('aborted', cleanup);
  }
}
