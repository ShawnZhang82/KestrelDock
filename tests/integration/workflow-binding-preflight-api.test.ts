import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/agent-execution-fabric.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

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
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-wf-preflight-'));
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
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

function agentWf(workflowId: string, agentId?: string, roleId?: string) {
  const node: Record<string, unknown> = {
    id: 'exec',
    kind: 'agent',
    dependsOn: [],
    taskPrompt: 'Do the task',
    ...(agentId ? { agentId } : {}),
    ...(roleId ? { roleId } : {}),
  };
  return {
    schemaVersion: 1,
    workflowId,
    name: workflowId,
    owner: 'local',
    description: 'binding preflight test',
    tags: [],
    inputSchema: { fields: {} },
    outputSchema: { fields: {} },
    permissionRequirements: { maxTier: 'read', allowedTools: [] },
    compatibility: { minKdkVersion: '0.11.0' },
    placement: { scope: 'fleet_portable', strategy: 'per_stage' },
    maxParallel: 1,
    failurePolicy: 'stop',
    nodes: [node],
    edges: [],
  };
}

test('draft save allowed, validate blocks bindings, publish enforces subagent/role boundary on HTTP and coordinator', async () => {
  await setup();
  const badDef = agentWf('e2e.bind_wf', 'general-assistant');

  // 1) Draft save allowed (unblocked)
  const c = await api('POST', '/api/workflows/e2e.bind_wf/drafts', { version: '0.1.0', definition: badDef });
  assert.equal(c.status, 201, JSON.stringify(c.body));

  // 2) /api/workflows/validate returns HTTP 200 with validation.ok false + issue code
  const v = await api('POST', '/api/workflows/validate', { definition: badDef });
  assert.equal(v.status, 200);
  const val1 = v.body.validation as { ok: boolean; issues: Array<{ code: string }> };
  assert.equal(val1.ok, false);
  assert.ok(val1.issues.some((i) => i.code === 'workflow_agent_not_subagent'), JSON.stringify(val1.issues));

  // 3) version validate returns 409 with issues and keeps state draft
  const vv = await api('POST', '/api/workflows/e2e.bind_wf/versions/0.1.0/validate', {});
  assert.equal(vv.status, 409, JSON.stringify(vv.body));
  assert.equal((vv.body.error as { code?: string }).code, 'workflow_validation_failed');
  const vvIssues = ((vv.body.error as { issues?: Array<{ code: string }> }).issues ?? (vv.body.issues as Array<{ code: string }>)) ?? [];
  assert.ok(vvIssues.some((i) => i.code === 'workflow_agent_not_subagent'), JSON.stringify(vv.body));
  assert.equal(dispatcher!.getWorkflowVersion('e2e.bind_wf', '0.1.0')?.state, 'draft');

  // 4) Fix to subagent -> validate & publish succeed
  const fixedDef = agentWf('e2e.bind_wf', 'builtin:coding/scout');
  const put = await api('PUT', '/api/workflows/e2e.bind_wf/versions/0.1.0', { definition: fixedDef });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal((await api('POST', '/api/workflows/e2e.bind_wf/versions/0.1.0/validate', {})).status, 200);
  const pub = await api('POST', '/api/workflows/e2e.bind_wf/versions/0.1.0/publish', { allow_breaking_upgrade: false });
  assert.equal(pub.status, 200, JSON.stringify(pub.body));

  // 5) Defense-in-depth on already 'validated' row: tamper definition to assistant and attempt publish
  const def2 = agentWf('e2e.bind_wf', 'builtin:coding/scout');
  await api('POST', '/api/workflows/e2e.bind_wf/drafts', { version: '0.2.0', definition: def2 });
  await api('POST', '/api/workflows/e2e.bind_wf/versions/0.2.0/validate', {});
  const store = (dispatcher as unknown as { stateStore: StateStore }).stateStore;
  const rec = store.getWorkflowCatalogVersion('e2e.bind_wf', '0.2.0')!;
  assert.equal(rec.state, 'validated');
  store.upsertWorkflowCatalogVersion({
    ...rec,
    definition: agentWf('e2e.bind_wf', 'general-assistant') as unknown as typeof rec.definition,
  });

  assert.throws(
    () => dispatcher!.publishWorkflowVersion('e2e.bind_wf', '0.2.0', { allowBreakingUpgrade: false }),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'workflow_agent_binding_invalid',
  );
  const httpPub = await api('POST', '/api/workflows/e2e.bind_wf/versions/0.2.0/publish', { allow_breaking_upgrade: false });
  assert.equal(httpPub.status, 422, JSON.stringify(httpPub.body));
  assert.equal((httpPub.body.error as { code?: string }).code, 'workflow_agent_binding_invalid');
  assert.equal(dispatcher!.getWorkflowVersion('e2e.bind_wf', '0.2.0')?.state, 'validated');
});

test('roleId existence and tombstoned subagent bindings are caught at validate', async () => {
  await setup();
  const badRole = await api('POST', '/api/workflows/validate', { definition: agentWf('e2e.role_chk', undefined, 'coding/no_such') });
  assert.equal(badRole.status, 200);
  const issues1 = (badRole.body.validation as { issues: Array<{ code: string }> }).issues;
  assert.ok(issues1.some((i) => i.code === 'workflow_role_not_found'));

  const agentReg = (dispatcher as unknown as { agentRegistry: { deleteAgent: (id: string) => unknown; resetAgentOverride: (id: string) => unknown; getAgent: (id: string) => unknown } }).agentRegistry;
  agentReg.deleteAgent('builtin:coding/tester');
  try {
    assert.equal(agentReg.getAgent('builtin:coding/tester'), undefined);
    const tombRes = await api('POST', '/api/workflows/validate', { definition: agentWf('e2e.tomb_chk', 'builtin:coding/tester') });
    assert.equal(tombRes.status, 200);
    const issues2 = (tombRes.body.validation as { issues: Array<{ code: string }> }).issues;
    assert.ok(issues2.some((i) => i.code === 'workflow_agent_not_found'), JSON.stringify(issues2));
  } finally {
    agentReg.resetAgentOverride('builtin:coding/tester');
  }
});
