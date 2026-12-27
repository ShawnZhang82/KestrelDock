import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/agent-execution-fabric.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import type { WebRouteContext } from '../../dispatcher/web/http.js';
import { handleWorkflowsRoutes } from '../../dispatcher/web/routes/workflows.js';

const PROJECT_ROOT = process.cwd();

let tmpDir = '';
let prevAgentsFile: string | undefined;
let dispatcher: KestrelDockDispatcher | null = null;
let web: KestrelDockWebServer | null = null;
let baseUrl = '';

afterEach(async () => {
  await web?.close();
  web = null;
  dispatcher?.shutdown();
  dispatcher = null;
  if (prevAgentsFile === undefined) delete process.env['KESTRELDOCK_AGENTS_FILE'];
  else process.env['KESTRELDOCK_AGENTS_FILE'] = prevAgentsFile;
  if (tmpDir) await fsp.rm(tmpDir, { recursive: true, force: true });
  tmpDir = '';
});

async function setup() {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-wf-del-'));
  prevAgentsFile = process.env['KESTRELDOCK_AGENTS_FILE'];
  process.env['KESTRELDOCK_AGENTS_FILE'] = path.join(tmpDir, 'agents.yaml');
  const baseConfig = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseConfig.paths,
    userDataDir: tmpDir,
    runsDir: path.join(tmpDir, 'runs'),
    workspacesDir: path.join(tmpDir, 'workspaces'),
    outputsDir: path.join(tmpDir, 'outputs'),
    conversationsDir: path.join(tmpDir, 'conversations'),
    projectsDir: path.join(tmpDir, 'projects'),
    projectsFile: path.join(tmpDir, 'projects.yaml'),
    nodesFile: path.join(tmpDir, 'nodes.yaml'),
    gatewayFile: path.join(tmpDir, 'gateway.yaml'),
    backendsFile: path.join(tmpDir, 'backends.yaml'),
    customToolsDir: path.join(tmpDir, 'tools'),
    sqliteDb: path.join(tmpDir, 'state.sqlite'),
  };
  dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...baseConfig,
        paths,
        security: { ...baseConfig.security, allowedWorkspaces: [PROJECT_ROOT, tmpDir] },
      },
      stateStore: new StateStore(paths.sqliteDb, paths.runsDir, {
        outputsDir: paths.outputsDir,
        conversationsDir: paths.conversationsDir,
      }),
      platform: createGenericPlatformProvider(),
      executionFabric: new ProAgentExecutionFabric(),
      workflowPlatform: new ProWorkflowPlatformEngine(),
    },
  );
  await dispatcher.init();
  web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote: false });
  baseUrl = (await web.start()).url;
}

async function api(method: string, pathname: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body: json };
}

function toolWfDef(workflowId: string) {
  return {
    schemaVersion: 1,
    workflowId,
    name: workflowId,
    owner: 'local',
    description: 'hard delete test',
    tags: [],
    inputSchema: { fields: {} },
    outputSchema: { fields: {} },
    permissionRequirements: { maxTier: 'execute', allowedTools: ['shell_exec', 'fs_read'] },
    compatibility: { minKdkVersion: '0.11.0' },
    placement: { scope: 'fleet_portable', strategy: 'per_stage' },
    maxParallel: 1,
    failurePolicy: 'stop',
    nodes: [{ id: 'inspect_workspace', kind: 'worker_tool', dependsOn: [], toolName: 'shell_exec', toolArgs: { command: 'pwd' } }],
    edges: [],
  };
}

function approvalWfDef(workflowId: string) {
  return {
    schemaVersion: 1,
    workflowId,
    name: workflowId,
    owner: 'local',
    description: 'approval gate test',
    tags: [],
    inputSchema: { fields: {} },
    outputSchema: { fields: {} },
    permissionRequirements: { maxTier: 'read', allowedTools: [] },
    compatibility: { minKdkVersion: '0.11.0' },
    placement: { scope: 'fleet_portable', strategy: 'per_stage' },
    maxParallel: 1,
    failurePolicy: 'stop',
    nodes: [{ id: 'gate', kind: 'approval', dependsOn: [], approverPolicy: 'operator_manual', description: 'Review' }],
    edges: [],
  };
}

async function createAndPublish(workflowId: string, version: string, def: unknown) {
  const c = await api('POST', `/api/workflows/${encodeURIComponent(workflowId)}/drafts`, { version, definition: def });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  const v = await api('POST', `/api/workflows/${encodeURIComponent(workflowId)}/versions/${encodeURIComponent(version)}/validate`, {});
  assert.equal(v.status, 200, JSON.stringify(v.body));
  const p = await api('POST', `/api/workflows/${encodeURIComponent(workflowId)}/versions/${encodeURIComponent(version)}/publish`, { allow_breaking_upgrade: true });
  assert.equal(p.status, 200, JSON.stringify(p.body));
}

test('workflow version hard delete guards active version, preserves audit and returns 404 on repeat', async () => {
  await setup();
  await createAndPublish('e2e.del_v', '0.1.0', toolWfDef('e2e.del_v'));
  const c2 = await api('POST', '/api/workflows/e2e.del_v/drafts', { version: '0.2.0', definition: toolWfDef('e2e.del_v') });
  assert.equal(c2.status, 201, JSON.stringify(c2.body));

  const delActive = await api('DELETE', '/api/workflows/e2e.del_v/versions/0.1.0');
  assert.equal(delActive.status, 409, JSON.stringify(delActive.body));
  assert.equal((delActive.body.error as { code?: string })?.code, 'workflow_version_active');

  const delDraft = await api('DELETE', '/api/workflows/e2e.del_v/versions/0.2.0');
  assert.equal(delDraft.status, 200, JSON.stringify(delDraft.body));
  assert.equal(delDraft.body.deleted, true);
  assert.equal(dispatcher!.getWorkflowVersion('e2e.del_v', '0.2.0'), null);

  const evs = dispatcher!.getWorkflowCatalogEvents('e2e.del_v');
  assert.ok(evs.some((e) => (e.action as string) === 'version_deleted' && e.version === '0.2.0'), 'version_deleted audit event retained');

  const again = await api('DELETE', '/api/workflows/e2e.del_v/versions/0.2.0');
  assert.equal(again.status, 404);
});

test('subworkflow inbound references block version and whole delete until referencing workflow deleted', async () => {
  await setup();
  await createAndPublish('e2e.sub_target', '0.1.0', toolWfDef('e2e.sub_target'));
  await createAndPublish('e2e.sub_target', '0.2.0', toolWfDef('e2e.sub_target'));

  const parentDef = {
    ...toolWfDef('e2e.sub_parent'),
    nodes: [{ id: 'sub', kind: 'subworkflow', dependsOn: [], subworkflowId: 'e2e.sub_target', subworkflowVersion: '0.1.0', approvedSubworkflow: true }],
  };
  const cp = await api('POST', '/api/workflows/e2e.sub_parent/drafts', { version: '0.1.0', definition: parentDef });
  assert.equal(cp.status, 201, JSON.stringify(cp.body));

  const delVer = await api('DELETE', '/api/workflows/e2e.sub_target/versions/0.1.0');
  assert.equal(delVer.status, 409, JSON.stringify(delVer.body));
  assert.equal((delVer.body.error as { code?: string })?.code, 'workflow_version_in_use_by_workflow');
  const refs = (delVer.body.error as { references?: string[] })?.references ?? [];
  assert.ok(refs.some((r) => r.startsWith('e2e.sub_parent@')), JSON.stringify(refs));

  const delAll = await api('DELETE', '/api/workflows/e2e.sub_target');
  assert.equal(delAll.status, 409, JSON.stringify(delAll.body));
  assert.equal((delAll.body.error as { code?: string })?.code, 'workflow_referenced_by_subworkflow');

  const delParent = await api('DELETE', '/api/workflows/e2e.sub_parent');
  assert.equal(delParent.status, 200, JSON.stringify(delParent.body));

  // Whole workflow delete removes all versions including active when no active runs or refs exist
  const delTargetAll = await api('DELETE', '/api/workflows/e2e.sub_target');
  assert.equal(delTargetAll.status, 200, JSON.stringify(delTargetAll.body));
  const list = await api('GET', '/api/workflows');
  assert.ok(!(list.body.workflows as Array<{ workflowId: string }>).some((w) => w.workflowId === 'e2e.sub_target'));
});

test('whole workflow delete blocks non-terminal runs with runIds and keeps historical runs after delete', async () => {
  await setup();
  await createAndPublish('e2e.ap_wf', '1.0.0', approvalWfDef('e2e.ap_wf'));

  const start = await api('POST', '/api/workflows/e2e.ap_wf/runs', { inputs: {} });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  const runId = (start.body.run as { run_id?: string; runId?: string })?.run_id
    ?? (start.body.run as { runId?: string })?.runId;
  assert.ok(runId, JSON.stringify(start.body));

  let status = '';
  for (let i = 0; i < 30; i++) {
    const r = dispatcher!.getWorkflowRun(runId);
    status = r?.status ?? '';
    if (status === 'awaiting_approval') break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(status, 'awaiting_approval', `expected awaiting_approval, got ${status}`);

  const blocked = await api('DELETE', '/api/workflows/e2e.ap_wf');
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  const errObj = blocked.body.error as { code?: string; runIds?: string[] };
  assert.equal(errObj.code, 'workflow_runs_active');
  assert.ok(errObj.runIds?.includes(runId), JSON.stringify(errObj));

  const cancelled = await dispatcher!.cancelWorkflowRun(runId);
  assert.equal(cancelled?.status, 'cancelled');

  // Version pinned to cancelled run is non-active after cancelling? Active version stays active; whole delete removes active too once run terminal
  const delOk = await api('DELETE', '/api/workflows/e2e.ap_wf');
  assert.equal(delOk.status, 200, JSON.stringify(delOk.body));

  const hist = dispatcher!.getWorkflowRun(runId);
  assert.ok(hist, 'historical cancelled run must survive catalog delete');
  assert.equal(hist!.status, 'cancelled');
  assert.equal((hist!.snapshot.definition as { workflowId: string }).workflowId, 'e2e.ap_wf');
});

test('DELETE routes enforce tenant scoping', async () => {
  await setup();
  const def = toolWfDef('e2e.tenant_wf');
  const created = dispatcher!.createWorkflowDraft(def, '0.1.0', { tenantId: 'tenant_b', actor: 'tb' });
  assert.equal(created.tenantId, 'tenant_b');

  async function delWithTenant(tenantId: string) {
    const payload = { status: 0, text: '' };
    const req = Readable.from([]) as unknown as IncomingMessage;
    req.method = 'DELETE';
    req.url = '/api/workflows/e2e.tenant_wf';
    const res = {
      writeHead(s: number) { payload.status = s; },
      setHeader() { /* noop */ },
      end(c?: string) { if (c) payload.text += String(c); },
    } as unknown as ServerResponse;
    const ctx = {
      req, res, method: 'DELETE', url: new URL(`http://localhost/api/workflows/e2e.tenant_wf`),
      pathname: '/api/workflows/e2e.tenant_wf',
      apiPrincipal: { platformWide: false, tenantId, clientId: `user_${tenantId}` },
      dispatcher: dispatcher!,
    } as unknown as WebRouteContext;
    const handled = await handleWorkflowsRoutes(ctx);
    return { handled, status: payload.status, body: payload.text ? JSON.parse(payload.text) : null };
  }

  const wrong = await delWithTenant('tenant_a');
  assert.equal(wrong.status, 404, JSON.stringify(wrong.body));
  assert.ok(dispatcher!.getWorkflowVersion('e2e.tenant_wf', '0.1.0'));

  const right = await delWithTenant('tenant_b');
  assert.equal(right.status, 200, JSON.stringify(right.body));
  assert.equal(dispatcher!.getWorkflowVersion('e2e.tenant_wf', '0.1.0'), null);
});
