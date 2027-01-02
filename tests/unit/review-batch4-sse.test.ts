import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { SseStreamManager } from '../../dispatcher/web/sse.js';
import { createWebModuleLoader } from '../helpers/web-test-harness.js';

class FakeRes extends EventEmitter {
  chunks: string[] = [];
  writableLength = 0;
  writableEnded = false;
  destroyed = false;
  writeHead(): void {}
  write(s: string): boolean { this.chunks.push(s); return true; }
  end(): void { this.writableEnded = true; this.emit('close'); }
}

class FakeReq extends EventEmitter {}

function parseSseFrames(chunks: string[]): Array<{ event: string; data: string }> {
  const frames: Array<{ event: string; data: string }> = [];
  for (const block of chunks.join('').split('\n\n')) {
    if (!block || block.startsWith(':')) continue;
    const lines = block.split('\n');
    let event = 'message';
    const dataLines: string[] = [];
    for (const l of lines) {
      if (l.startsWith('event:')) event = l.slice(6).trim();
      else if (l.startsWith('data:')) dataLines.push(l.startsWith('data: ') ? l.slice(6) : l.slice(5));
    }
    if (dataLines.length > 0 || event !== 'message') frames.push({ event, data: dataLines.join('\n') });
  }
  return frames;
}

test('BUG-066: task SSE preserves UTF-8 multibyte and lines across chunk boundaries and protects event envelope', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-sse-'));
  const logPath = path.join(tmp, 'worker.log');
  fs.writeFileSync(logPath, '', 'utf8');
  const events = [
    { id: 1, ts: '2026-12-29T00:00:00.000Z', eventType: 'status_changed', payload: { ts: 'spoofed-ts', event: 'spoofed-event', extra: 1 } },
  ];
  const fakeDispatcher = {
    getTask: (id: string) => ({ runId: id }),
    listTasks: () => [],
    getStatus: async () => ({}),
    stateStore: {
      getRunDir: () => tmp,
      getLatestEventId: () => 0,
      getEvents: (_runId: string, limit: number, afterId: number) => events.filter((e) => e.id > afterId).slice(0, limit),
    },
  };

  const mgr = new SseStreamManager({ dispatcher: fakeDispatcher as never, sseIntervalMs: 20, taskStreamIntervalMs: 20 });
  const req = new FakeReq() as unknown as IncomingMessage;
  const res = new FakeRes() as unknown as ServerResponse;
  try {
    mgr.handleTaskStreamSse(req, res, 'run_sse_utf8');
    const line1 = `${'x'.repeat(80)}中文测试🎉`;
    const line2 = 'second line 中文';
    const full = Buffer.from(`${line1}\n${line2}\n`, 'utf8');
    const mid = 80 + 2; // splits inside first 3-byte UTF-8 character '中'
    fs.appendFileSync(logPath, full.subarray(0, mid));
    await new Promise((r) => setTimeout(r, 80));
    fs.appendFileSync(logPath, full.subarray(mid));
    await new Promise((r) => setTimeout(r, 100));

    const frames = parseSseFrames((res as unknown as FakeRes).chunks);
    const taskEvent = frames.find((f) => f.event === 'task_event');
    assert.ok(taskEvent, 'task_event must be emitted');
    const parsed = JSON.parse(taskEvent!.data) as Record<string, unknown>;
    assert.equal(parsed['ts'], '2026-12-29T00:00:00.000Z');
    assert.equal(parsed['event'], 'status_changed');
    assert.equal(parsed['extra'], 1);

    const logLines = frames.filter((f) => f.event === 'worker_log').map((f) => f.data);
    assert.equal(logLines.join('\n'), `${line1}\n${line2}`, 'log lines must be reassembled without broken UTF-8 or split lines');
    assert.ok(!logLines.join('').includes(String.fromCharCode(0xfffd)));
  } finally {
    mgr.closeAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-066: task SSE pauses cursor advancement under backpressure, resumes losslessly and closes runaway clients', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-sse-bp-'));
  const logPath = path.join(tmp, 'worker.log');
  fs.writeFileSync(logPath, '', 'utf8');
  const fakeDispatcher = {
    getTask: (id: string) => ({ runId: id }),
    stateStore: { getRunDir: () => tmp, getLatestEventId: () => 0, getEvents: () => [] },
  };
  const mgr = new SseStreamManager({
    dispatcher: fakeDispatcher as never,
    sseIntervalMs: 20,
    taskStreamIntervalMs: 20,
    softBufferLimitBytes: 1024,
    hardBufferLimitBytes: 8192,
  });
  const req = new FakeReq() as unknown as IncomingMessage;
  const resObj = new FakeRes();
  const res = resObj as unknown as ServerResponse;
  try {
    mgr.handleTaskStreamSse(req, res, 'run_sse_bp');
    resObj.writableLength = 4096; // over soft limit
    fs.appendFileSync(logPath, 'held-back-line-1\n');
    await new Promise((r) => setTimeout(r, 120));
    const duringBacklog = parseSseFrames(resObj.chunks).filter((f) => f.event === 'worker_log');
    assert.equal(duringBacklog.length, 0, 'must not push frames while client buffer is over soft limit');

    resObj.writableLength = 0; // client drains
    await new Promise((r) => setTimeout(r, 120));
    const afterDrain = parseSseFrames(resObj.chunks).filter((f) => f.event === 'worker_log').map((f) => f.data);
    assert.ok(afterDrain.includes('held-back-line-1'), 'held-back log lines must be delivered after drain');

    resObj.writableLength = 16_384; // over hard limit
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(resObj.writableEnded, true, 'stream must close runaway client over hard limit');
  } finally {
    mgr.closeAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-072: TaskDetailModal cancel confirmation text follows current language prop', async () => {
  const confirmations: Array<{ title?: string; message?: string }> = [];
  const cancelledIds: string[] = [];
  const loader = createWebModuleLoader({
    mocks: {
      'lib/api': {
        api: {
          getTaskDetail: async (runId: string) => ({
            task: { runId, status: 'running', role: 'coding/writer', created_at: '2026-12-29T00:00:00Z', node_id: 'local' },
            events: [],
          }),
          getTaskDiff: async () => ({}),
          cancelTask: async (runId: string) => { cancelledIds.push(runId); return { ok: true }; },
        },
        artifactDownloadUrl: () => '/dl',
      },
      'components/GlobalFeedbackHost': {
        confirmAction: async (opts: { title?: string; message?: string }) => {
          confirmations.push(opts);
          return true;
        },
      },
      'components/InspectorDrawer': { ColoredDiff: () => null },
      'components/JsonViewer': { JsonViewer: () => null, JsonTextViewer: () => null },
    },
  });
  const { TaskDetailModal } = loader.load('web/src/features/work/TaskDetailModal.tsx');

  const zhModal = loader.mount(TaskDetailModal, {
    zh: true,
    runId: 'run_zh_72',
    onClose: () => {},
    onSelectRun: () => {},
    onRefreshList: () => {},
  });
  await new Promise((r) => setTimeout(r, 10));
  zhModal.rerender();
  assert.ok(zhModal.query('[data-cancel-task]'), 'running task shows cancel button in zh');
  zhModal.click('[data-cancel-task]');
  await new Promise((r) => setTimeout(r, 10));
  zhModal.unmount();

  const enModal = loader.mount(TaskDetailModal, {
    zh: false,
    runId: 'run_en_72',
    onClose: () => {},
    onSelectRun: () => {},
    onRefreshList: () => {},
  });
  await new Promise((r) => setTimeout(r, 10));
  enModal.rerender();
  assert.ok(enModal.query('[data-cancel-task]'), 'running task shows cancel button in en');
  enModal.click('[data-cancel-task]');
  await new Promise((r) => setTimeout(r, 10));
  enModal.unmount();

  assert.equal(confirmations[0]?.message, '确认取消任务 run_zh_72？');
  assert.equal(confirmations[1]?.message, 'Cancel task run_en_72?');
  assert.deepEqual(cancelledIds, ['run_zh_72', 'run_en_72']);
});
