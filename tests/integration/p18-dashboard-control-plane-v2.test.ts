import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { GatewayAuthStore } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/agent-execution-fabric.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('P18 Web Dashboard Control Plane v2 (Phase 0-3: Modular UI, Agent/Workflow Studio, Node Ops, Session Hub)', () => {
  let tmpDir = '';
  let prevAgentsFile: string | undefined;
  let dispatcher: KestrelDockDispatcher | null = null;
  let web: KestrelDockWebServer | null = null;

  afterEach(async () => {
    await web?.close();
    web = null;
    dispatcher?.shutdown();
    dispatcher = null;
    if (prevAgentsFile === undefined) delete process.env['KESTRELDOCK_AGENTS_FILE'];
    else process.env['KESTRELDOCK_AGENTS_FILE'] = prevAgentsFile;
    if (tmpDir) {
      await fsp.rm(tmpDir, { recursive: true, force: true });
      tmpDir = '';
    }
  });

  async function setup(allowRemote: boolean) {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p18-cpv2-'));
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
      sqliteDb: path.join(tmpDir, 'state.sqlite'),
    };
    const createdDispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: {
          ...baseConfig,
          paths,
          security: {
            ...baseConfig.security,
            allowedWorkspaces: [PROJECT_ROOT, tmpDir],
          },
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
    dispatcher = createdDispatcher;
    await createdDispatcher.init();
    web = new KestrelDockWebServer(createdDispatcher, { host: '127.0.0.1', port: 0, allowRemote });
    const baseUrl = (await web.start()).url;
    return { paths, baseUrl, dispatcher: createdDispatcher };
  }

  async function seedSessionTask(options: {
    sessionId: string;
    runId: string;
    tenantId?: string;
    defaultNodeId?: string;
    status?: 'queued' | 'succeeded';
    artifact?: boolean;
  }): Promise<{ requestPath: string; artifactPath: string }> {
    const current = dispatcher!;
    current.createSession({
      sessionId: options.sessionId,
      title: `Disposable ${options.sessionId}`,
      tenantId: options.tenantId,
      defaultNodeId: options.defaultNodeId ?? current.nodeFederation.localNodeId,
    });
    current.stateStore.createTask({
      runId: options.runId,
      batchId: null,
      role: 'general/tool_runner',
      task: `task ${options.runId}`,
      requestJson: '{}',
      affinityKey: 'test',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 30,
      sourceWorkspace: PROJECT_ROOT,
      auditContext: {
        traceId: `trace_${options.runId}`,
        correlationId: `corr_${options.runId}`,
        initiator: 'local_api',
        initiatorId: 'test',
        tenantId: options.tenantId,
        originNodeId: current.nodeFederation.localNodeId,
        parentRunId: null,
      },
    });
    const artifacts = options.artifact
      ? [await current.stateStore.writeArtifact(options.runId, 'report.txt', `contents:${options.runId}`)]
      : null;
    if (options.status !== 'queued') {
      current.stateStore.transitionStatus(options.runId, 'succeeded', { result: { ok: true }, artifacts });
    }
    current.stateStore.attachTaskToSession(options.runId, options.sessionId);
    return {
      requestPath: path.join(current.stateStore.getRunDir(options.runId), 'request.json'),
      artifactPath: path.join(current.stateStore.getRunDir(options.runId), 'artifacts', 'report.txt'),
    };
  }

  it('serves modular Dashboard v2 HTML with valid JS, Agent/Workflow Studio APIs, Node Circuit Reset & Sync Plan, and Session Hub lifecycle', async () => {
    const { baseUrl, dispatcher: current } = await setup(false);

    // Phase 0: Modular Dashboard v2 HTML markup & syntax compilation (available at /legacy)
    const htmlRes = await fetch(`${baseUrl}/legacy`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    for (const marker of [
      'id="navDomainWorkspace"',
      'id="navDomainStudio"',
      'id="navNodes"',
      'id="navDomainProviders"',
      'id="navDomainObservability"',
      'id="domainSubTabs"',
      'id="railCollapseBtn"',
      'function esc(str)',
      'id="navSessions"',
      'id="navWorkflows"',
      'id="sessionsView"',
      'id="workflowsView"',
      'id="agentsTabStudio"',
      'id="agentsTabRoute"',
      'id="nodesFleetOpsPanel"',
    ]) {
      assert.ok(html.includes(marker), `Dashboard HTML must contain ${marker}`);
    }
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch?.[1]);
    assert.doesNotThrow(() => new Function(scriptMatch![1]!));

    // Phase 1a: Agent Studio PUT /api/agents/:id + DELETE /api/agents/:id
    const upsertRes = await fetch(`${baseUrl}/api/agents/custom_ops_helper`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'general/tool_runner',
        version: '1.0.0',
        owner: 'local',
        description: 'Custom ops helper',
      }),
    });
    assert.equal(upsertRes.status, 200);
    const upserted = (await upsertRes.json()) as { agent: { id: string; role: string } };
    assert.equal(upserted.agent.id, 'custom_ops_helper');
    assert.equal(upserted.agent.role, 'general/tool_runner');

    const protectedGaDelete = await fetch(`${baseUrl}/api/agents/general-assistant`, { method: 'DELETE' });
    assert.equal(protectedGaDelete.status, 409);
    const tombstoneBuiltin = await fetch(`${baseUrl}/api/agents/builtin%3Ageneral%2Ftool_runner`, {
      method: 'DELETE',
    });
    assert.equal(tombstoneBuiltin.status, 200);
    const restoreBuiltin = await fetch(`${baseUrl}/api/agents/builtin%3Ageneral%2Ftool_runner/restore-default`, {
      method: 'POST',
    });
    assert.equal(restoreBuiltin.status, 200);

    const delCustom = await fetch(`${baseUrl}/api/agents/custom_ops_helper`, { method: 'DELETE' });
    assert.equal(delCustom.status, 200);

    // Phase 1b: Workflow Studio templates + validate + draft + publish
    const tplRes = await fetch(`${baseUrl}/api/workflows/templates`);
    assert.equal(tplRes.status, 200);
    const tplBody = (await tplRes.json()) as {
      templates: Array<{ id: string; version: string; definition: Record<string, unknown> }>;
    };
    assert.ok(tplBody.templates.length >= 3);
    const firstTpl = tplBody.templates[0]!;
    const valRes = await fetch(`${baseUrl}/api/workflows/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ definition: firstTpl.definition }),
    });
    assert.equal(valRes.status, 200);
    const valJson = (await valRes.json()) as { validation: { ok: boolean } };
    assert.equal(valJson.validation.ok, true);

    const draftRes = await fetch(`${baseUrl}/api/workflows/${encodeURIComponent(firstTpl.id)}/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: firstTpl.version, definition: firstTpl.definition }),
    });
    assert.equal(draftRes.status, 201);
    const valVerRes = await fetch(
      `${baseUrl}/api/workflows/${encodeURIComponent(firstTpl.id)}/versions/${encodeURIComponent(firstTpl.version)}/validate`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );
    assert.equal(valVerRes.status, 200);
    const pubRes = await fetch(
      `${baseUrl}/api/workflows/${encodeURIComponent(firstTpl.id)}/versions/${encodeURIComponent(firstTpl.version)}/publish`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );
    assert.equal(pubRes.status, 200);

    // Phase 2: Node circuit reset + dry-run fleet sync plan
    await dispatcher!.nodeFederation.saveNode({
      id: 'worker-a',
      title: 'Worker A',
      url: 'http://127.0.0.1:1',
      trust_zone: 'private_lan',
      allow_private_http: true,
    });
    await dispatcher!.nodeFederation.saveNode({
      id: 'mac-m5',
      title: 'Mac Dev',
      url: 'http://127.0.0.1:2',
      trust_zone: 'private_lan',
      allow_private_http: true,
      enabled: false,
    });
    dispatcher!.nodeFederation.recordNodeFailure('worker-a', 'econnrefused');
    dispatcher!.nodeFederation.recordNodeFailure('worker-a', 'econnrefused');
    dispatcher!.nodeFederation.recordNodeFailure('worker-a', 'econnrefused');
    assert.equal(dispatcher!.nodeFederation.getNodeCircuitState('worker-a').state, 'open');

    const resetRes = await fetch(`${baseUrl}/api/nodes/worker-a/circuit-reset`, { method: 'POST' });
    assert.equal(resetRes.status, 200);
    const resetBody = (await resetRes.json()) as { circuit: { state: string; consecutiveFailures: number } };
    assert.equal(resetBody.circuit.state, 'closed');
    assert.equal(resetBody.circuit.consecutiveFailures, 0);
    assert.equal((await fetch(`${baseUrl}/api/nodes/unknown-node/circuit-reset`, { method: 'POST' })).status, 404);

    const planRes = await fetch(`${baseUrl}/api/fleet/sync/plan`);
    assert.equal(planRes.status, 200);
    const planBody = (await planRes.json()) as {
      mode: string;
      plan: { targets: Array<{ node_id: string }>; skipped: Array<{ node_id: string }> };
    };
    assert.equal(planBody.mode, 'dry_run');
    assert.ok(planBody.plan.targets.some((t) => t.node_id === 'worker-a'));
    assert.ok(planBody.plan.skipped.some((s) => s.node_id === 'mac-m5'));

    // Phase 3: Session Hub create -> patch -> dispatch -> timeline -> promote -> delete
    const createSess = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Daily Research Chat', client_id: 'gemini-web', tags: ['daily'] }),
    });
    assert.equal(createSess.status, 201);
    const created = (await createSess.json()) as { session: { sessionId: string; workMode: string } };
    const sid = created.session.sessionId;
    assert.equal(created.session.workMode, 'session');

    const patchSess = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sid)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true, title: 'Daily Research Chat (Pinned)' }),
    });
    assert.equal(patchSess.status, 200);

    const dispRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sid)}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'general/tool_runner',
        task: 'Snapshot workspace repository',
        inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
        wait_seconds: 5,
      }),
    });
    assert.equal(dispRes.status, 202);
    const dispBody = (await dispRes.json()) as { task: { run_id: string } };
    assert.ok(dispBody.task.run_id);

    const tlRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sid)}/timeline`);
    assert.equal(tlRes.status, 200);
    const tlBody = (await tlRes.json()) as {
      session: { pinned: boolean; taskCount: number };
      turns: Array<{ runId: string }>;
    };
    assert.equal(tlBody.session.pinned, true);
    assert.equal(tlBody.session.taskCount, 1);
    assert.equal(tlBody.turns.length, 1);
    assert.equal(tlBody.turns[0]?.runId, dispBody.task.run_id);

    const promoRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sid)}/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Research Project Alpha' }),
    });
    assert.equal(promoRes.status, 200);
    const promoBody = (await promoRes.json()) as {
      session: { workMode: string; projectId: string | null };
      project: { id: string };
    };
    assert.equal(promoBody.session.workMode, 'project');
    assert.equal(promoBody.session.projectId, promoBody.project.id);

    const legacyRequestPath = path.join(current.stateStore.getRunDir(dispBody.task.run_id), 'request.json');
    await fsp.access(legacyRequestPath);
    const delSess = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sid)}`, { method: 'DELETE' });
    assert.equal(delSess.status, 200);
    assert.equal((await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sid)}`)).status, 404);
    assert.ok(current.stateStore.getTask(dispBody.task.run_id));
    await fsp.access(legacyRequestPath);
  });

  it('supports preview, file cleanup, permanent deletion, and deletion blockers through real HTTP', async () => {
    const { baseUrl, dispatcher: current } = await setup(false);
    const cleanup = await seedSessionTask({ sessionId: 'sess_cleanup', runId: 'run_cleanup', artifact: true });

    assert.equal((await fetch(`${baseUrl}/api/sessions/sess_cleanup/deletion-preview`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/sessions/sess_cleanup/deletion-preview?mode=invalid`)).status, 400);
    const previewRes = await fetch(`${baseUrl}/api/sessions/sess_cleanup/deletion-preview?mode=cleanup`);
    assert.equal(previewRes.status, 200);
    const preview = await previewRes.json() as { taskCount: number; fileCount: number; totalBytes: number; deletable: boolean };
    assert.equal(preview.taskCount, 1);
    assert.ok(preview.fileCount >= 4);
    assert.ok(preview.totalBytes > 0);
    assert.equal(preview.deletable, true);

    const cleanupRes = await fetch(`${baseUrl}/api/sessions/sess_cleanup?mode=cleanup`, { method: 'DELETE' });
    assert.equal(cleanupRes.status, 200);
    const cleanupBody = await cleanupRes.json() as { mode: string; taskCount: number; quarantineJobId: string | null };
    assert.equal(cleanupBody.mode, 'cleanup');
    assert.equal(cleanupBody.taskCount, 1);
    assert.ok(cleanupBody.quarantineJobId);
    await assert.rejects(fsp.access(cleanup.requestPath));
    await assert.rejects(fsp.access(cleanup.artifactPath));
    assert.ok(current.stateStore.getTask('run_cleanup'));
    assert.ok(current.stateStore.getEventCount('run_cleanup') > 0);
    current.stateStore.syncUnlinkedTasksToSessions(current.nodeFederation.localNodeId);
    assert.equal(current.getSession('sess_cleanup'), null);

    const permanent = await seedSessionTask({ sessionId: 'sess_all', runId: 'run_all', artifact: true });
    const allRes = await fetch(`${baseUrl}/api/sessions/sess_all?mode=all`, { method: 'DELETE' });
    assert.equal(allRes.status, 200);
    assert.equal((await allRes.json() as { mode: string }).mode, 'all');
    assert.equal(current.stateStore.getTask('run_all'), null);
    assert.equal(current.stateStore.getEventCount('run_all'), 0);
    await assert.rejects(fsp.access(permanent.requestPath));
    await assert.rejects(fsp.access(permanent.artifactPath));

    current.createSession({ sessionId: 'sess_empty', title: 'Empty' });
    const emptyRes = await fetch(`${baseUrl}/api/sessions/sess_empty?mode=cleanup`, { method: 'DELETE' });
    assert.equal(emptyRes.status, 200);
    assert.equal((await emptyRes.json() as { quarantineJobId: string | null }).quarantineJobId, null);

    const active = await seedSessionTask({ sessionId: 'sess_active', runId: 'run_active', status: 'queued' });
    assert.equal((await fetch(`${baseUrl}/api/sessions/sess_active?mode=cleanup`, { method: 'DELETE' })).status, 409);
    await fsp.access(active.requestPath);
    current.stateStore.transitionStatus('run_active', 'succeeded');
    current.stateStore.updateApproval('run_active', 'pending_approval', null);
    assert.equal((await fetch(`${baseUrl}/api/sessions/sess_active?mode=all`, { method: 'DELETE' })).status, 409);
    await fsp.access(active.requestPath);

    const remote = await seedSessionTask({
      sessionId: 'sess_remote_delete', runId: 'run_remote_delete', defaultNodeId: 'node-remote', artifact: true,
    });
    assert.equal((await fetch(`${baseUrl}/api/sessions/sess_remote_delete?mode=cleanup`, { method: 'DELETE' })).status, 409);
    assert.equal((await fetch(`${baseUrl}/api/sessions/sess_remote_delete?mode=all`, { method: 'DELETE' })).status, 409);
    await fsp.access(remote.artifactPath);
    assert.equal((await fetch(`${baseUrl}/api/sessions/sess_remote_delete`, { method: 'DELETE' })).status, 200);
    assert.ok(current.stateStore.getTask('run_remote_delete'));
    await fsp.access(remote.requestPath);
  });

  it('enforces tenant isolation on /api/sessions and platform-operator ACL on agent/node ops when allowRemote=true', async () => {
    const { paths, baseUrl, dispatcher: current } = await setup(true);
    const authStore = new GatewayAuthStore(paths.gatewayFile);
    const masterToken = authStore.rotateMasterToken().master_token;
    const cA = authStore.createOAuthClient({ name: 'tenant-a', readOnly: false, tenantId: 'tenant-a' });
    const cB = authStore.createOAuthClient({ name: 'tenant-b', readOnly: false, tenantId: 'tenant-b' });
    const tokA = authStore.issueAccessToken({ clientId: cA.client_id, readOnly: false, tenantId: 'tenant-a' }).access_token;
    const tokB = authStore.issueAccessToken({ clientId: cB.client_id, readOnly: false, tenantId: 'tenant-b' }).access_token;

    // Unauthenticated rejected
    assert.equal((await fetch(`${baseUrl}/api/sessions`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/fleet/sync/plan`)).status, 401);

    const tenantFiles = await seedSessionTask({
      sessionId: 'sess_tenant_files', runId: 'run_tenant_files', tenantId: 'tenant-a', artifact: true,
    });
    assert.equal((await fetch(`${baseUrl}/api/sessions/sess_tenant_files/deletion-preview?mode=cleanup`, {
      headers: { Authorization: `Bearer ${tokB}` },
    })).status, 404);
    for (const mode of ['cleanup', 'all']) {
      assert.equal((await fetch(`${baseUrl}/api/sessions/sess_tenant_files?mode=${mode}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${tokB}` },
      })).status, 404);
    }
    await fsp.access(tenantFiles.requestPath);
    await fsp.access(tenantFiles.artifactPath);
    assert.ok(current.stateStore.getTask('run_tenant_files'));

    // Tenant A creates a session; Tenant B cannot read or mutate it (404)
    const createdRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Tenant A Private Session' }),
    });
    assert.equal(createdRes.status, 201);
    const { session } = (await createdRes.json()) as { session: { sessionId: string } };
    assert.equal(
      (await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(session.sessionId)}`, {
        headers: { Authorization: `Bearer ${tokA}` },
      })).status,
      200,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(session.sessionId)}`, {
        headers: { Authorization: `Bearer ${tokB}` },
      })).status,
      404,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(session.sessionId)}/timeline`, {
        headers: { Authorization: `Bearer ${tokB}` },
      })).status,
      404,
    );

    // Platform-only Agent / Node Ops routes reject non-operator tenant tokens (403) and allow master (200)
    assert.equal(
      (await fetch(`${baseUrl}/api/fleet/sync/plan`, { headers: { Authorization: `Bearer ${tokA}` } })).status,
      403,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/agents/custom.forbidden`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${tokA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'general/tool_runner' }),
      })).status,
      403,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/fleet/sync/plan`, { headers: { Authorization: `Bearer ${masterToken}` } })).status,
      200,
    );
  });

  it('auto-materializes sessions for regular dispatched tasks and defaults /api/sessions to current node', async () => {
    const { dispatcher, baseUrl } = await setup(false);
    const localNodeId = dispatcher.nodeFederation.localNodeId;

    // Dispatch a normal task without manually creating a session first
    const dispatched = await dispatcher.dispatchTask(
      {
        role: 'general/tool_runner',
        task: 'Auto-session verification snapshot',
        inputs: { workspace: PROJECT_ROOT, tool: 'repo_snapshot' },
        wait_seconds: 5,
      },
      {
        auditContext: {
          initiator: 'mcp_client',
          initiatorId: 'gemini-mcp',
        },
      },
    );
    assert.ok(dispatched.run_id);

    // Also create a session explicitly bound to a different remote node
    const remoteSessRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Remote Mac Session',
        work_mode: 'session',
        client_id: 'web',
        default_node_id: 'mac-m5',
      }),
    });
    assert.equal(remoteSessRes.status, 201);

    // Default GET /api/sessions returns current node sessions (including the auto-materialized one), excluding mac-m5
    const defaultListRes = await fetch(`${baseUrl}/api/sessions`);
    assert.equal(defaultListRes.status, 200);
    const defaultBody = (await defaultListRes.json()) as {
      current_node_id: string;
      node_filter: string;
      sessions: Array<{
        sessionId: string;
        clientId: string | null;
        defaultNodeId: string | null;
        taskCount: number;
        lastTaskStatus: string | null;
      }>;
    };
    assert.equal(defaultBody.current_node_id, localNodeId);
    const autoSess = defaultBody.sessions.find((s) => s.clientId === 'gemini-mcp');
    assert.ok(autoSess, 'Expected auto-materialized session for gemini-mcp task');
    assert.equal(autoSess.taskCount, 1);
    assert.ok(autoSess.lastTaskStatus);
    assert.equal(
      defaultBody.sessions.some((s) => s.defaultNodeId === 'mac-m5'),
      false,
      'Default node scope should exclude sessions pinned to another node',
    );

    // node_id=all returns both current node and remote node sessions
    const allListRes = await fetch(`${baseUrl}/api/sessions?node_id=all`);
    assert.equal(allListRes.status, 200);
    const allBody = (await allListRes.json()) as {
      sessions: Array<{ sessionId: string; defaultNodeId: string | null }>;
    };
    assert.equal(allBody.sessions.some((s) => s.defaultNodeId === 'mac-m5'), true);
    assert.equal(allBody.sessions.some((s) => s.sessionId === autoSess.sessionId), true);

    // Deleting the auto-materialized session should not cause it to be resurrected by sync
    const delRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(autoSess.sessionId)}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    const afterDelRes = await fetch(`${baseUrl}/api/sessions`);
    const afterDelBody = (await afterDelRes.json()) as { sessions: Array<{ sessionId: string }> };
    assert.equal(
      afterDelBody.sessions.some((s) => s.sessionId === autoSess.sessionId),
      false,
      'Deleted auto session must not be resurrected by syncUnlinkedTasksToSessions',
    );
  });
});
