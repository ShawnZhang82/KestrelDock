import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { handleGatewayProjectsSessionsRoutes } from '../../dispatcher/web/routes/gateway-projects-sessions.js';
import { handleTasksTracesRoutes } from '../../dispatcher/web/routes/tasks-traces.js';

function makeMockReqRes(method: string, bodyObj?: unknown): {
  req: IncomingMessage;
  res: ServerResponse;
  done: Promise<{ status: number; headers: Record<string, string>; body: Buffer; json: Record<string, unknown> }>;
} {
  const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []) as unknown as IncomingMessage;
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  let status = 200;
  let headers: Record<string, string> = {};
  const chunks: Buffer[] = [];
  const stream = new PassThrough();
  stream.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  const done = new Promise<{ status: number; headers: Record<string, string>; body: Buffer; json: Record<string, unknown> }>((resolve) => {
    stream.on('end', () => {
      const body = Buffer.concat(chunks);
      let json: Record<string, unknown> = {};
      try { json = JSON.parse(body.toString('utf8') || '{}') as Record<string, unknown>; } catch { json = {}; }
      resolve({ status, headers, body, json });
    });
  });
  const res = Object.assign(stream, {
    headersSent: false,
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code;
      this.headersSent = true;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = String(v);
      }
      return this;
    },
  }) as unknown as ServerResponse;
  return { req, res, done };
}

test('BUG-126 & BUG-127: Sessions block cross-tenant project_id binding and POST /api/projects enforces allowlist before stat', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug126-'));
  const allowedWs = path.join(tmp, 'allowed');
  const secretDir = path.join(tmp, 'forbidden_existing');
  fs.mkdirSync(allowedWs, { recursive: true });
  fs.mkdirSync(secretDir, { recursive: true });
  try {
    let createSessionCalled = false;
    let updateSessionCalled = false;
    let attachCalled = false;
    let createProjCalled = false;

    const fakeDispatcher = {
      config: { security: { allowedWorkspaces: [allowedWs] } },
      nodeFederation: { localNodeId: 'local-node' },
      projectManager: {
        getProject: (pid: string, opts?: { tenantId?: string }) =>
          pid === 'proj_tenant_a' && opts?.tenantId === 'tenant_a' ? { id: 'proj_tenant_a' } : null,
        attachProject: async () => { attachCalled = true; return { id: 'a' }; },
        createProject: async () => { createProjCalled = true; return { id: 'c' }; },
      },
      createSession: () => { createSessionCalled = true; return { sessionId: 's1' }; },
      updateSession: () => { updateSessionCalled = true; return { sessionId: 's1' }; },
    };

    const tenantB = { platformWide: false, tenantId: 'tenant_b', clientId: 'cb', scopes: ['*'] };

    // BUG-126a: Tenant B cannot create a session bound to Tenant A's project
    const createIo = makeMockReqRes('POST', { title: 'hijack', work_mode: 'project', project_id: 'proj_tenant_a' });
    await handleGatewayProjectsSessionsRoutes({
      req: createIo.req,
      res: createIo.res,
      method: 'POST',
      pathname: '/api/sessions',
      url: new URL('http://127.0.0.1/api/sessions'),
      apiPrincipal: tenantB,
      dispatcher: fakeDispatcher,
    } as never);
    const createRes = await createIo.done;
    assert.equal(createRes.status, 404);
    assert.equal((createRes.json['error'] as { code: string }).code, 'project_not_found');
    assert.equal(createSessionCalled, false);

    // BUG-126b: Tenant B cannot PATCH an existing session onto Tenant A's project
    const patchIo = makeMockReqRes('PATCH', { project_id: 'proj_tenant_a' });
    await handleGatewayProjectsSessionsRoutes({
      req: patchIo.req,
      res: patchIo.res,
      method: 'PATCH',
      pathname: '/api/sessions/sess_b1',
      url: new URL('http://127.0.0.1/api/sessions/sess_b1'),
      apiPrincipal: tenantB,
      dispatcher: fakeDispatcher,
    } as never);
    const patchRes = await patchIo.done;
    assert.equal(patchRes.status, 404);
    assert.equal(updateSessionCalled, false);

    // BUG-127: POST /api/projects action='add' rejects disallowed path BEFORE stat/attach/create
    const addExistingIo = makeMockReqRes('POST', { action: 'add', title: 'probe1', path: secretDir });
    await handleGatewayProjectsSessionsRoutes({
      req: addExistingIo.req,
      res: addExistingIo.res,
      method: 'POST',
      pathname: '/api/projects',
      url: new URL('http://127.0.0.1/api/projects'),
      apiPrincipal: { platformWide: true, clientId: 'admin', scopes: ['*'] },
      dispatcher: fakeDispatcher,
    } as never);
    const addExistingRes = await addExistingIo.done;

    const addMissingIo = makeMockReqRes('POST', { action: 'add', title: 'probe2', path: path.join(tmp, 'forbidden_missing') });
    await handleGatewayProjectsSessionsRoutes({
      req: addMissingIo.req,
      res: addMissingIo.res,
      method: 'POST',
      pathname: '/api/projects',
      url: new URL('http://127.0.0.1/api/projects'),
      apiPrincipal: { platformWide: true, clientId: 'admin', scopes: ['*'] },
      dispatcher: fakeDispatcher,
    } as never);
    const addMissingRes = await addMissingIo.done;

    assert.equal(addExistingRes.status, 400);
    assert.equal(addMissingRes.status, 400);
    assert.equal(attachCalled, false);
    assert.equal(createProjCalled, false);
    assert.ok(String((addExistingRes.json['error'] as { message: string }).message).includes('allowed_workspaces'));
    assert.ok(String((addMissingRes.json['error'] as { message: string }).message).includes('allowed_workspaces'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-128: reconcilePendingChatMessages strictly filters by tenantId and tolerates corrupt local resultJson', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug128-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    store.appendChatMessage({
      threadId: 'cht_tenant_a',
      senderRole: 'assistant',
      targetKind: 'agent',
      targetId: 'general-assistant',
      content: 'running...',
      metadata: { taskRunId: 'run_ta', pendingTaskCompletion: true },
      tenantId: 'tenant_a',
    });
    store.appendChatMessage({
      threadId: 'cht_tenant_b',
      senderRole: 'assistant',
      targetKind: 'agent',
      targetId: 'general-assistant',
      content: 'running...',
      metadata: { taskRunId: 'run_tb_corrupt', pendingTaskCompletion: true },
      tenantId: 'tenant_b',
    });

    store.createTask({
      runId: 'run_tb_corrupt',
      batchId: null,
      role: 'general/researcher',
      task: 'test',
      requestJson: '{}',
      affinityKey: 'k1',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 60,
      sourceWorkspace: tmp,
    });
    store.transitionStatus('run_tb_corrupt', 'succeeded', { summary: 'recovered summary' });
    // Simulate corrupted result_json on disk
    (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } })
      .db.prepare('UPDATE tasks SET result_json = ? WHERE run_id = ?')
      .run('{not-valid-json', 'run_tb_corrupt');

    const queriedRunIds: string[] = [];
    const svc = new AgentTeamService({
      stateStore: store,
      dispatchTask: async () => { throw new Error('unused'); },
      getTaskAsync: async (rid) => {
        queriedRunIds.push(rid);
        return null;
      },
      defaultWorkspace: () => tmp,
      resolveAgentTarget: () => ({ roleId: 'general/researcher' }),
    });

    // Tenant B trying to reconcile Tenant A's thread MUST NOT query or touch Tenant A's pending task
    const crossCount = await svc.reconcilePendingChatMessages('cht_tenant_a', 'tenant_b');
    assert.equal(crossCount, 0);
    assert.deepEqual(queriedRunIds, []);

    // Tenant B reconciling its own thread with corrupt resultJson must not throw and should recover cleanly
    const ownCount = await svc.reconcilePendingChatMessages('cht_tenant_b', 'tenant_b');
    assert.equal(ownCount, 1);
    const msgs = store.listChatMessages('cht_tenant_b', { tenantId: 'tenant_b' });
    assert.equal(msgs[0]!.metadata['pendingTaskCompletion'], false);
    assert.ok(msgs[0]!.content.includes('recovered summary'));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-129 & BUG-130: Artifact download and ArtifactStore.readArtifactChunk reject symlinks escaping runDir and stream regular files with sandbox headers', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug129-'));
  const runsDir = path.join(tmp, 'runs');
  const outsideSecret = path.join(tmp, 'outside-secret.txt');
  fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_RUN_DIR', 'utf8');

  const store = new StateStore(path.join(tmp, 'state.sqlite'), runsDir);
  try {
    const runId = 'run_sym_test';
    store.createTask({
      runId,
      batchId: null,
      role: 'general/researcher',
      task: 'artifact test',
      requestJson: '{}',
      affinityKey: 'k1',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 60,
      sourceWorkspace: tmp,
    });
    const artifactsDir = path.join(store.getRunDir(runId), 'artifacts');
    fs.mkdirSync(artifactsDir, { recursive: true });
    fs.writeFileSync(path.join(artifactsDir, 'legit.txt'), 'LEGIT_ARTIFACT_CONTENT', 'utf8');
    fs.symlinkSync(outsideSecret, path.join(artifactsDir, 'escape.txt'));

    // BUG-130: ArtifactStore.readArtifactChunk rejects symlink escape and traversal, reads legit file
    await assert.rejects(
      () => store.readArtifactChunk(runId, 'escape.txt', 0, 1024),
      /not a regular file|escapes run directory/i,
    );
    await assert.rejects(
      () => store.readArtifactChunk(runId, '../outside-secret.txt', 0, 1024),
      /escapes run directory/i,
    );
    const legitChunk = await store.readArtifactChunk(runId, 'legit.txt', 0, 1024);
    assert.equal(legitChunk.content, 'LEGIT_ARTIFACT_CONTENT');

    // BUG-129: /api/tasks/:runId/artifacts/:name/download rejects symlink escape and streams legit file with sandbox headers
    const fakeDispatcher = { stateStore: store };
    const fakeAuth = { getAuthorizedTask: () => ({ run_id: runId }) };

    const symIo = makeMockReqRes('GET');
    await handleTasksTracesRoutes({
      req: symIo.req,
      res: symIo.res,
      method: 'GET',
      pathname: `/api/tasks/${runId}/artifacts/escape.txt/download`,
      url: new URL(`http://127.0.0.1/api/tasks/${runId}/artifacts/escape.txt/download`),
      apiPrincipal: { platformWide: true, clientId: 'admin', scopes: ['*'] },
      dispatcher: fakeDispatcher,
      auth: fakeAuth,
    } as never);
    const symRes = await symIo.done;
    assert.equal(symRes.status, 404);
    assert.ok(!symRes.body.toString('utf8').includes('TOP_SECRET_OUTSIDE_RUN_DIR'));

    const okIo = makeMockReqRes('GET');
    await handleTasksTracesRoutes({
      req: okIo.req,
      res: okIo.res,
      method: 'GET',
      pathname: `/api/tasks/${runId}/artifacts/legit.txt/download`,
      url: new URL(`http://127.0.0.1/api/tasks/${runId}/artifacts/legit.txt/download`),
      apiPrincipal: { platformWide: true, clientId: 'admin', scopes: ['*'] },
      dispatcher: fakeDispatcher,
      auth: fakeAuth,
    } as never);
    const okRes = await okIo.done;
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.toString('utf8'), 'LEGIT_ARTIFACT_CONTENT');
    assert.equal(okRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(okRes.headers['content-security-policy'], 'sandbox');
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
