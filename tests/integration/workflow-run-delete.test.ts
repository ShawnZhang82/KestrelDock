import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import ts from 'typescript';
import vm from 'node:vm';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import { isTenantScopedApiPath } from '../../dispatcher/web/auth.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';

const PROJECT_ROOT = process.cwd();

function loadWorkflowActions(): Record<string, unknown> {
  const file = path.resolve(PROJECT_ROOT, 'web/src/features/workflows/workflow-actions.ts');
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: file,
  }).outputText;
  const m = { exports: {} as Record<string, unknown> };
  new vm.Script(js, { filename: file }).runInNewContext({
    module: m,
    exports: m.exports,
    require: (id: string) => { throw new Error(`Unexpected runtime import: ${id}`); },
  });
  return m.exports;
}

function seedRun(store: StateStore, runId: string, status: string, tenantId = 'default', workflowId = 'wf_run_del_test') {
  const now = new Date().toISOString();
  store.createWorkflowRun({
    schemaVersion: 1,
    runId,
    workflowId,
    pinnedVersion: '1.0.0',
    tenantId,
    traceId: `tr_${runId}`,
    parentRunId: null,
    sessionId: null,
    chatThreadId: null,
    status,
    inputs: { seed: runId },
    snapshot: { workflowId, version: '1.0.0', definition: {} },
    stages: {},
    outputs: { result: runId },
    errorCode: status === 'failed' ? 'test_failure' : null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: ['succeeded', 'failed', 'cancelled'].includes(status) ? now : null,
  } as unknown as Parameters<StateStore['createWorkflowRun']>[0]);

  store.appendWorkflowRunEvent(runId, workflowId, 'workflow_run_created', { seed: runId });
  store.appendWorkflowRunEvent(runId, workflowId, 'workflow_run_started', {});
  store.putWorkflowArtifact({
    schemaVersion: 1,
    artifactId: `art_${runId}`,
    role: 'deliverable',
    uri: `kdk://workflow/${runId}/report`,
    sha256: 'a'.repeat(64),
    sizeBytes: 42,
    mimeType: 'application/json',
    producer: { nodeId: 'local', workerToolName: 'workflow_artifact', workerToolVersion: '1' },
    workflowId,
    runId,
    stageId: 'save',
    version: 1,
    retentionClass: 'deliverable',
    tenantId,
    dataPolicy: 'local_only',
    trustZone: 'private_lan',
    strictLocalOnly: false,
    parentArtifactIds: [],
    validationEvidenceIds: [],
    createdAt: now,
  } as unknown as Parameters<StateStore['putWorkflowArtifact']>[0]);

  const { runDir } = store.ensureRunDirs(runId);
  fs.writeFileSync(path.join(runDir, 'run-local-marker.txt'), runId, 'utf8');
}

test('per-item workflow run delete API removes terminal run rows/events/artifacts/dir and blocks active runs', async (t) => {
  const prevSched = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const tmp = fs.mkdtempSync(path.join(PROJECT_ROOT, '.tmp-wfrdel-'));
  t.after(() => {
    if (prevSched === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevSched;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseCfg.paths,
    userDataDir: tmp,
    runsDir: path.join(tmp, 'runs'),
    outputsDir: path.join(tmp, 'outputs'),
    conversationsDir: path.join(tmp, 'conversations'),
    workspacesDir: path.join(tmp, 'workspaces'),
    gatewayFile: path.join(tmp, 'gateway.yaml'),
    nodesFile: path.join(tmp, 'nodes.yaml'),
    sqliteDb: path.join(tmp, 'state.sqlite'),
  };
  const store = new StateStore(paths.sqliteDb, paths.runsDir, { outputsDir: paths.outputsDir, conversationsDir: paths.conversationsDir });
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    { config: { ...baseCfg, paths }, stateStore: store, workflowPlatform: new ProWorkflowPlatformEngine() },
  );
  await dispatcher.init();
  const server = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close().catch(() => {});
    dispatcher.shutdown();
  });
  const { url } = await server.start();

  const httpJson = async (method: string, p: string) => {
    const res = await fetch(`${url}${p}`, { method });
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  };

  for (const status of ['succeeded', 'failed', 'cancelled']) {
    const rid = `wfr_del_${status}`;
    seedRun(store, rid, status);
    const runDir = store.getRunDir(rid);
    assert.ok(fs.existsSync(runDir));

    const del = await httpJson('DELETE', `/api/workflow-runs/${rid}`);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(del.body.deleted, true);
    assert.equal(del.body.runId, rid);
    assert.equal(Number(del.body.removedArtifacts), 1);
    assert.equal(Number(del.body.removedEvents), 2);

    assert.equal(store.getWorkflowRun(rid), null);
    assert.equal(store.getWorkflowRunEvents(rid, 50, 0).length, 0);
    assert.equal(store.listWorkflowArtifacts({ runId: rid }).length, 0);
    assert.equal(fs.existsSync(runDir), false, 'run-local directory must be removed');
    assert.equal((await httpJson('GET', `/api/workflow-runs/${rid}`)).status, 404);

    // Second delete is a clean 404, never a crash
    assert.equal((await httpJson('DELETE', `/api/workflow-runs/${rid}`)).status, 404);
  }

  for (const status of ['running', 'queued', 'awaiting_approval', 'partial']) {
    const rid = `wfr_keep_${status}`;
    seedRun(store, rid, status);
    const del = await httpJson('DELETE', `/api/workflow-runs/${rid}`);
    assert.equal(del.status, 409, `${status} must return 409`);
    assert.equal((del.body.error as { code?: string } | undefined)?.code, 'workflow_run_active');
    assert.ok(store.getWorkflowRun(rid), `${status} run must remain`);
  }

  assert.equal((await httpJson('DELETE', '/api/workflow-runs/wfr_never_existed')).status, 404);

  // Terminal runs for other workflows or non-target runs were untouched
  assert.ok(store.getWorkflowRun('wfr_keep_running'));
});

test('workflow run delete enforces tenant isolation and pure/UI contract helpers', () => {
  const tmp = fs.mkdtempSync(path.join(PROJECT_ROOT, '.tmp-wfrten-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    seedRun(store, 'wfr_tenant_a', 'succeeded', 'tenant-a');
    const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
    const dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      { config: { ...baseCfg, paths: { ...baseCfg.paths, userDataDir: tmp, runsDir: path.join(tmp, 'runs'), sqliteDb: path.join(tmp, 'state.sqlite') } }, stateStore: store },
    );
    assert.throws(
      () => dispatcher.deleteWorkflowRun('wfr_tenant_a', { tenantId: 'tenant-b' }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'workflow_run_not_found',
    );
    assert.ok(store.getWorkflowRun('wfr_tenant_a'), 'cross-tenant attempt must not delete row');

    const ok = dispatcher.deleteWorkflowRun('wfr_tenant_a', { tenantId: 'tenant-a' });
    assert.equal(ok.deleted, true);
    dispatcher.shutdown();
  } finally {
    try { store.close(); } catch { /* already closed by dispatcher */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  assert.equal(isTenantScopedApiPath('DELETE', '/api/workflow-runs/wfr_x'), true);
  assert.equal(isTenantScopedApiPath('POST', '/api/workflow-runs/wfr_x'), false);

  const actions = loadWorkflowActions();
  const canDelete = actions['canDeleteWorkflowRunRecord'] as (s: string) => boolean;
  assert.equal(canDelete('succeeded'), true);
  assert.equal(canDelete('failed'), true);
  assert.equal(canDelete('cancelled'), true);
  assert.equal(canDelete('running'), false);
  assert.equal(canDelete('queued'), false);
  assert.equal(canDelete('awaiting_approval'), false);
  assert.equal(canDelete('partial'), false);

  const uiSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'web/src/features/workflows/WorkflowRunConsole.tsx'), 'utf8');
  assert.ok(uiSrc.includes('data-delete-wf-run='));
  assert.ok(uiSrc.includes('data-wf-run-delete-dialog='));
  assert.ok(uiSrc.includes('api.deleteWorkflowRun('));
  assert.ok(!uiSrc.includes('innerHTML'));

  const runnerSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts/run-tests.mjs'), 'utf8');
  assert.ok(runnerSrc.includes("'integration/workflow-run-delete.test.js'"));
});
