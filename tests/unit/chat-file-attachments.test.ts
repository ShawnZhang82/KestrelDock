import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import {
  buildTaskFileAttachments,
  getWorkspaceFileResponseHeaders,
  resolveSafeWorkspaceFileForDelivery,
} from '../../dispatcher/core/chat-file-attachments.js';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { handleTasksTracesRoutes } from '../../dispatcher/web/routes/tasks-traces.js';
import type { TaskRecord } from '../../dispatcher/core/types.js';
import type { WebRouteContext } from '../../dispatcher/web/http.js';

function makeTask(tmp: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    runId: 'run_files_1', batchId: null, role: 'tool_runner', status: 'succeeded', task: 'write tetris',
    requestJson: '{}', affinityKey: 'k', priority: 0, attempts: 1, maxRetries: 0, timeoutSeconds: 600,
    pid: null, pgid: null, worktreePath: null, sourceWorkspace: tmp, createdAt: '2026-12-29T00:00:00Z',
    startedAt: null, finishedAt: null, updatedAt: '2026-12-29T00:00:00Z', summary: "Wrote 'tetris.html'",
    resultJson: JSON.stringify({ tool: 'fs_write', ok: true, summary: "Wrote 'tetris.html' (12335 bytes).", stats: { path: 'tetris.html', bytes: 12335 }, artifacts: ['fs-write.md'] }),
    errorCode: null, errorMessage: null, auditJson: null, metricsJson: null,
    artifactsJson: JSON.stringify([
      { name: 'fs-write.md', relativePath: 'artifacts/fs-write.md', sizeBytes: 40, sha256: 'x', mimeType: 'text/markdown' },
      { name: 'rag-context.md', relativePath: 'artifacts/rag-context.md', sizeBytes: 100, sha256: 'y', mimeType: 'text/markdown' },
      { name: 'report.md', relativePath: 'artifacts/report.md', sizeBytes: 200, sha256: 'z', mimeType: 'text/markdown' },
    ]),
    approvalStatus: null, approvalNote: null, approvedAt: null, reviewRunId: null,
    ...overrides,
  } as TaskRecord;
}

test('buildTaskFileAttachments surfaces fs_write workspace file and skips internal log artifacts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-attach-'));
  try {
    fs.writeFileSync(path.join(tmp, 'tetris.html'), '<html>tetris</html>');
    const files = buildTaskFileAttachments(makeTask(tmp));
    assert.equal(files.length, 1);
    assert.equal(files[0]!.name, 'tetris.html');
    assert.equal(files[0]!.source, 'workspace');
    assert.equal(files[0]!.runId, 'run_files_1');
    assert.equal(files[0]!.sizeBytes, Buffer.byteLength('<html>tetris</html>'));
    assert.ok(files[0]!.downloadUrl.includes('/api/tasks/run_files_1/workspace-file/download?path='));
    assert.ok(files[0]!.previewUrl?.includes('inline=1'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildTaskFileAttachments rejects traversal and symlink escapes, keeps real registered artifacts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-attach-sec-'));
  try {
    fs.writeFileSync(path.join(tmp, 'report.html'), '<html>x</html>');
    const outsideFile = path.join(path.dirname(tmp), `secret_${path.basename(tmp)}.txt`);
    fs.writeFileSync(outsideFile, 'secret');
    try {
      fs.symlinkSync(outsideFile, path.join(tmp, 'link.txt'));
      const trav = buildTaskFileAttachments(makeTask(tmp, { resultJson: JSON.stringify({ stats: { path: '../' + path.basename(outsideFile) } }) }));
      assert.equal(trav.length, 0, 'traversal path outside workspace excluded');
      const sym = buildTaskFileAttachments(makeTask(tmp, { resultJson: JSON.stringify({ stats: { path: 'link.txt' } }) }));
      assert.equal(sym.length, 0, 'symlink escaping workspace excluded');
      const artTask = makeTask(tmp, {
        resultJson: '{}',
        artifactsJson: JSON.stringify([{ name: 'out.docx', relativePath: 'artifacts/out.docx', sizeBytes: 2048, mimeType: 'application/octet-stream' }]),
      });
      const art = buildTaskFileAttachments(artTask);
      assert.equal(art.length, 1);
      assert.equal(art[0]!.source, 'artifact');
      assert.equal(art[0]!.downloadUrl, '/api/tasks/run_files_1/artifacts/out.docx/download');
    } finally {
      fs.rmSync(outsideFile, { force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSafeWorkspaceFileForDelivery enforces workspace and allowedWorkspaces boundaries', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-wsdel-'));
  try {
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(ws);
    fs.writeFileSync(path.join(ws, 'tetris.html'), '<html>ok</html>');
    assert.equal(resolveSafeWorkspaceFileForDelivery([ws], ws, 'tetris.html').ok, true);
    assert.equal(resolveSafeWorkspaceFileForDelivery([ws], ws, '../secret.txt').ok, false);
    assert.equal(resolveSafeWorkspaceFileForDelivery([ws], ws, '/etc/passwd').ok, false);
    assert.equal(resolveSafeWorkspaceFileForDelivery([path.join(tmp, 'other')], ws, 'tetris.html').ok, false, 'workspace outside allowedWorkspaces rejected');
    assert.equal(resolveSafeWorkspaceFileForDelivery([ws], ws, 'missing.html').ok, false);
    assert.equal(resolveSafeWorkspaceFileForDelivery([], ws, 'tetris.html').ok, true, 'empty allowlist matches policy.ts unrestricted-workspace semantics');
    assert.equal(resolveSafeWorkspaceFileForDelivery([], ws, '../secret.txt').ok, false, 'even with empty allowlist traversal outside sourceWorkspace is blocked');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('getWorkspaceFileResponseHeaders forces download or sandboxed inline preview without same-origin', () => {
  const dl = getWorkspaceFileResponseHeaders('tetris.html', false);
  assert.match(String(dl['Content-Disposition']), /^attachment;/);
  assert.equal(dl['X-Content-Type-Options'], 'nosniff');

  const inlineHtml = getWorkspaceFileResponseHeaders('tetris.html', true);
  assert.match(String(inlineHtml['Content-Type']), /text\/html/);
  const csp = String(inlineHtml['Content-Security-Policy']);
  assert.ok(csp.includes('sandbox') && csp.includes('allow-scripts'), 'html preview can run game scripts');
  assert.ok(!csp.includes('allow-same-origin'), 'sandbox must never allow same-origin access to dashboard');
  assert.match(String(inlineHtml['Content-Disposition']), /^inline;/);

  const svg = getWorkspaceFileResponseHeaders('x.svg', true);
  assert.ok(!String(svg['Content-Type']).includes('image/svg'), 'svg never served as active inline image');
});

test('AgentTeamService.listChatMessages backfills files for historical childRuns bubbles and route serves file safely', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-chatfiles-e2e-'));
  try {
    fs.writeFileSync(path.join(tmp, 'tetris.html'), '<html><script>const x=1;</script></html>');
    const childTask = makeTask(tmp, { runId: 'run_child_w' });
    const fakeStore = {
      listChatMessages: () => [{
        id: 207, threadId: 'chat_1', title: null, targetKind: 'agent', targetId: 'general-assistant',
        senderRole: 'assistant', senderLabel: 'general-assistant', content: '已写入 tetris.html',
        metadata: { childRuns: [{ run_id: 'run_child_w', role: 'general/tool_runner', status: 'succeeded' }] },
        tenantId: null, createdAt: '2026-12-29T00:00:01Z',
      }],
      getTask: (runId: string) => (runId === 'run_child_w' ? childTask : null),
      listChildTasks: () => [],
    };
    const svc = Object.create(AgentTeamService.prototype) as AgentTeamService;
    (svc as unknown as Record<string, unknown>)['deps'] = { stateStore: fakeStore };
    const msgs = svc.listChatMessages('chat_1');
    const files = msgs[0]?.metadata['files'] as Array<{ name: string; downloadUrl: string }> | undefined;
    assert.ok(Array.isArray(files) && files.length === 1, 'historical message enriched with downloadable files');
    assert.equal(files![0]!.name, 'tetris.html');

    // Serve via real route handler
    const urlStr = files![0]!.downloadUrl + '&inline=1';
    const url = new URL(`http://localhost${urlStr}`);
    const payload: { status: number; headers: Record<string, unknown>; body: Buffer } = { status: 0, headers: {}, body: Buffer.alloc(0) };
    const req = Readable.from([]) as unknown as IncomingMessage;
    req.method = 'GET'; req.url = url.pathname + url.search;
    const res = {
      writeHead(status: number, headers?: Record<string, unknown>) { payload.status = status; payload.headers = headers ?? {}; },
      setHeader(k: string, v: unknown) { payload.headers[k] = v; },
      end(chunk?: Buffer | string) { if (chunk) payload.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); },
    } as unknown as ServerResponse;
    const ctx = {
      req, res, method: 'GET', url, pathname: url.pathname, apiPrincipal: null,
      auth: { getAuthorizedTask: (rid: string) => (rid === 'run_child_w' ? childTask : null) },
      dispatcher: { stateStore: fakeStore, config: { security: { allowedWorkspaces: [tmp] } } },
    } as unknown as WebRouteContext;
    const handled = await handleTasksTracesRoutes(ctx);
    assert.equal(handled, true);
    assert.equal(payload.status, 200);
    assert.match(String(payload.headers['Content-Type']), /text\/html/);
    assert.equal(payload.body.toString('utf8'), '<html><script>const x=1;</script></html>');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
