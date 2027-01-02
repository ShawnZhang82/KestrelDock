import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { createKestrelDockMcpServer } from '../../dispatcher/core/mcp-server.js';
import { bootstrapVpsNode } from '../../dispatcher/core/node-bootstrap.js';
import { executeNodeOpsShell } from '../../dispatcher/core/node-ops-shell.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { TaskExecutionEngine } from '../../dispatcher/core/dispatcher/task-execution-engine.js';
import { WorkflowApprovalArtifactService } from '../../dispatcher/core/workflow/approval-artifact-service.js';
import { WorkflowPlatformCoordinator } from '../../dispatcher/core/workflow-coordinator.js';
import { getWorkspaceFileResponseHeaders } from '../../dispatcher/core/chat-file-attachments.js';
import { SseStreamManager } from '../../dispatcher/web/sse.js';
import { handleTasksTracesRoutes } from '../../dispatcher/web/routes/tasks-traces.js';
import { OPS_WORKFLOW_DEFINITIONS } from '../../dispatcher/config/ops-workflows-definitions.js';

function getServerRequestHandler(server: any, method: string): (req: any) => Promise<any> {
  const handlers: Map<string, (req: any) => Promise<any>> | undefined = server?._requestHandlers;
  const handler = handlers?.get(method);
  assert.ok(handler, `expected MCP server handler for '${method}'`);
  return handler;
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('BUG-138: tenant MCP hides and blocks run_node_shell and list_nodes', async () => {
  const fakeDispatcher = {
    config: { security: { mcpToolGroups: ['core'], trustMode: 'personal' } },
    nodeFederation: { localNodeId: 'kdk-hub', listNodes: () => [], getNode: () => undefined },
    registry: { listGroups: () => [], listAll: () => [] },
    listNodes: async () => ({ local: { node_id: 'kdk-hub' }, nodes: [] }),
  } as unknown as KestrelDockDispatcher;

  const tenantServer = createKestrelDockMcpServer(fakeDispatcher, {
    auditContext: { initiator: 'remote_mcp', initiatorId: 'tenant-client', tenantId: 'tenant_a' },
  });
  const listHandler = getServerRequestHandler(tenantServer, ListToolsRequestSchema.shape.method.value);
  const callHandler = getServerRequestHandler(tenantServer, CallToolRequestSchema.shape.method.value);

  const listed = await listHandler({ method: 'tools/list', params: {} });
  const toolNames = new Set((listed.tools as Array<{ name: string }>).map((t) => t.name));
  assert.equal(toolNames.has('run_node_shell'), false, 'tenant must not see run_node_shell');
  assert.equal(toolNames.has('list_nodes'), false, 'tenant must not see list_nodes');
  assert.equal(toolNames.has('bootstrap_vps_node'), false, 'tenant must not see bootstrap_vps_node');

  for (const name of ['run_node_shell', 'list_nodes']) {
    const res = await callHandler({
      method: 'tools/call',
      params: { name, arguments: { target_node: 'tokyo-vps', command: 'id', reason: 'test' } },
    });
    assert.equal(res.isError, true, `tenant call to ${name} must fail`);
    assert.match(res.content[0].text, /platform_operator_required/);
  }
});

test('BUG-140: executeNodeOpsShell enforces allow_remote_shell=false and readonly_only even for requireReadOnlyCommand', async () => {
  const nodes: Record<string, any> = {
    'no-shell': {
      id: 'no-shell',
      enabled: true,
      readonly_only: false,
      allow_remote_shell: false,
      ops_ssh: { enabled: true, host: '100.93.0.2', port: 22, username: 'ubuntu', identity_file: '/tmp/id' },
    },
    'ro-node': {
      id: 'ro-node',
      enabled: true,
      readonly_only: true,
      allow_remote_shell: true,
      ops_ssh: { enabled: true, host: '100.93.0.3', port: 22, username: 'ubuntu', identity_file: '/tmp/id' },
    },
  };
  const fakeDispatcher = {
    config: { security: { trustMode: 'personal' } },
    nodeFederation: { localNodeId: 'kdk-hub', getNode: (id: string) => nodes[id] },
    stateStore: { recordOperationsEvent: () => {} },
  } as unknown as KestrelDockDispatcher;

  await assert.rejects(
    () =>
      executeNodeOpsShell(fakeDispatcher, {
        targetNode: 'no-shell',
        channel: 'ssh',
        command: 'id',
        reason: 'inspect',
        requireReadOnlyCommand: true,
        sshExec: async () => {
          throw new Error('should never invoke sshExec');
        },
      }),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'remote_shell_disabled',
  );

  await assert.rejects(
    () =>
      executeNodeOpsShell(fakeDispatcher, {
        targetNode: 'ro-node',
        channel: 'ssh',
        command: 'id',
        reason: 'inspect',
        requireReadOnlyCommand: true,
        sshExec: async () => {
          throw new Error('should never invoke sshExec');
        },
      }),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'readonly_node_violation',
  );
});

test('BUG-142: ops_host_change_review locks target_node/channel/apply_command/verify_command against input_overrides', () => {
  const hostChangeDef = OPS_WORKFLOW_DEFINITIONS.find((w) => w.workflowId === 'ops.host-change')!;
  assert.ok(hostChangeDef, 'expected ops.host-change workflow definition');
  const approveNode = hostChangeDef.nodes.find((n) => n.id === 'approve_change')!;

  let storedRun: any = {
    runId: 'wfr_hc_1',
    workflowId: 'ops.host-change',
    pinnedVersion: '1.0.0',
    status: 'awaiting_approval',
    tenantId: null,
    inputs: {
      target_node: 'tokyo-vps',
      channel: 'ssh',
      reason: 'update hy2',
      apply_command: 'systemctl reload hysteria-server',
      verify_command: 'systemctl is-active hysteria-server',
      rollback_command: 'systemctl restart hysteria-server',
    },
    snapshot: { definition: hostChangeDef },
    stages: {
      inspect_host: { nodeId: 'inspect_host', kind: 'worker_tool', status: 'succeeded', summary: 'ok', output: { stats: { channel: 'ssh', exit_code: 0, stdout: 'active' } }, attempts: 1, reworkCount: 0 },
      approve_change: { nodeId: 'approve_change', kind: 'approval', status: 'awaiting_approval', summary: 'wait', output: null, attempts: 1, reworkCount: 0 },
    },
  };

  const service = new WorkflowApprovalArtifactService(
    {
      stateStore: {
        listWorkflowArtifacts: () => [],
        listWorkflowRunArtifacts: () => [],
        getWorkflowRunEvents: () => [],
        updateWorkflowRun: (_id: string, patch: any) => {
          storedRun = { ...storedRun, ...patch };
          return storedRun;
        },
        appendWorkflowRunEvent: () => {},
      },
    } as any,
    {
      requirePlatform: () => ({
        resolveNodeInputs: (_n: any, inputs: any) => ({ resolved: inputs, missingReferences: [] }),
      }) as any,
      getWorkflowRun: () => storedRun,
      listWorkflowRuns: () => [],
      getRunOptions: () => ({}),
      launchWorkflowRun: () => {},
    },
  );

  const ctx = service.buildWorkflowApprovalContext(storedRun, approveNode, storedRun.stages.approve_change, {});
  for (const locked of ['target_node', 'channel', 'apply_command', 'verify_command']) {
    assert.equal(
      ctx.availableActions.allowedInputOverrideKeys.includes(locked),
      false,
      `locked key '${locked}' must be excluded from allowedInputOverrideKeys`,
    );
  }
  assert.equal(ctx.availableActions.allowedInputOverrideKeys.includes('rollback_command'), true);

  for (const locked of ['target_node', 'channel', 'apply_command', 'verify_command']) {
    assert.throws(
      () =>
        service.approveWorkflowStage('wfr_hc_1', 'approve_change', {
          status: 'approved',
          approverId: 'shawn',
          inputOverrides: { [locked]: 'tampered' },
        }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'approval_input_override_forbidden',
    );
  }
});

test('BUG-143: bootstrap_vps_node surfaces awaiting_tailscale_auth as completed=false and MCP isError=true', async () => {
  const fakeDispatcher = {
    config: { paths: { nodesFile: '/tmp/nodes.yaml' }, security: { mcpToolGroups: ['core'], trustMode: 'personal' } },
    nodeFederation: { localNodeId: 'kdk-hub' },
    registry: { listGroups: () => [], listAll: () => [] },
    stateStore: { recordOperationsEvent: () => {} },
  } as unknown as KestrelDockDispatcher;

  const res = await bootstrapVpsNode(fakeDispatcher, {
    nodeId: 'sg-vps',
    host: '203.0.113.10',
    authMode: 'key',
    reason: 'partial test',
    scriptRunner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: false,
        status: 'awaiting_tailscale_auth',
        node_id: 'sg-vps',
        message: 'Provide tailscale_auth_key and re-run',
      }),
      stderr: '',
      timedOut: false,
    }),
  });
  assert.equal(res['ok'], false);
  assert.equal(res['completed'], false);
  assert.equal(res['next_action_required'], 'provide_tailscale_auth_key');
});

test('BUG-141 + BUG-148: cancelWorkflowRun cancels in-flight taskRunId and terminal workflow runs cannot be overwritten', async () => {
  const dir = makeTempDir('kdk-bug-141-148-');
  const store = new StateStore(path.join(dir, 'state.db'), path.join(dir, 'runs'));
  try {
    const wfDef: any = {
      schemaVersion: 1,
      workflowId: 'test.cancel.wf',
      name: 'Cancel Test',
      description: 'Test',
      version: '1.0.0',
      maxParallel: 1,
      failurePolicy: 'stop',
      nodes: [
        {
          id: 'step1',
          kind: 'worker_tool',
          toolName: 'shell_exec',
          toolArgs: { command: 'sleep 10' },
          dependsOn: [],
          timeoutSeconds: 30,
        },
      ],
    };
    const snapshot: any = {
      schemaVersion: 1,
      workflowId: wfDef.workflowId,
      pinnedVersion: '1.0.0',
      snapshotHash: 'hash1',
      definition: wfDef,
      placementSnapshot: { stageAssignments: [{ nodeId: 'step1', assignedNodeId: 'local' }] },
      createdAt: new Date().toISOString(),
    };
    const nowIso = new Date().toISOString();
    const makeRunRecord = (runId: string) => ({
      runId,
      workflowId: wfDef.workflowId,
      pinnedVersion: '1.0.0',
      tenantId: null,
      traceId: `trace_${runId}`,
      parentRunId: null,
      sessionId: null,
      chatThreadId: null,
      status: 'queued' as const,
      inputs: { workspace: dir },
      snapshot,
      stages: {
        step1: {
          nodeId: 'step1',
          kind: 'worker_tool' as const,
          status: 'pending' as const,
          assignedNodeId: 'local',
          taskRunId: null,
          childWorkflowRunId: null,
          dispatchedToWorker: false,
          attempts: 0,
          reworkCount: 0,
          output: null,
          summary: null,
          artifactIds: [],
          errorCode: null,
          errorMessage: null,
          startedAt: null,
          finishedAt: null,
        },
      },
      outputs: null,
      errorCode: null,
      errorMessage: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null,
    });
    store.createWorkflowRun(makeRunRecord('wfr_term_1'));

    // BUG-148: terminal run cannot be overwritten back to running or succeeded
    store.updateWorkflowRun('wfr_term_1', { status: 'cancelled', errorCode: 'workflow_cancelled' });
    const afterAttempt = store.updateWorkflowRun('wfr_term_1', { status: 'running' });
    assert.equal(afterAttempt?.status, 'cancelled', 'cancelled run must not transition back to running');
    const afterAttempt2 = store.updateWorkflowRun('wfr_term_1', { status: 'succeeded' });
    assert.equal(afterAttempt2?.status, 'cancelled', 'cancelled run must not transition to succeeded');

    // BUG-141: cancelling while stage task is still in-flight cancels the dispatched taskRunId
    const cancelledTaskIds: string[] = [];
    let dispatchedSignal!: () => void;
    const dispatchedReady = new Promise<void>((r) => { dispatchedSignal = r; });
    const coordinator = new WorkflowPlatformCoordinator({
      config: { paths: { userDataDir: dir }, security: { allowedWorkspaces: [dir] } } as any,
      defaultWorkspace: () => dir,
      stateStore: store,
      registry: { getRole: () => undefined, listAll: () => [] } as any,
      nodeFederation: { localNodeId: 'local', getNode: () => undefined, listNodes: () => [] } as any,
      workflowPlatform: {
        resolveNodeInputs: (_n: any, inputs: any) => ({ resolved: inputs, missingReferences: [] }),
        evaluateConditionExpression: () => ({ ok: true, matched: true }),
      } as any,
      taskPollIntervalMs: 25,
      dispatchTask: async () => {
        setTimeout(() => dispatchedSignal(), 10);
        return {
          run_id: 'run_inflight_141',
          status: 'running',
          summary: '',
          artifacts: [],
        } as any;
      },
      getTaskAsync: async () => ({
        run_id: 'run_inflight_141',
        status: 'running',
        summary: '',
        artifacts: [],
      }) as any,
      cancelTask: async (taskRunId: string) => {
        cancelledTaskIds.push(taskRunId);
        return { run_id: taskRunId, status: 'cancelled' } as any;
      },
    } as any);

    store.createWorkflowRun(makeRunRecord('wfr_live_141'));

    (coordinator as any).launchWorkflowRun('wfr_live_141', {});
    const liveRunPromise: Promise<void> | undefined = (coordinator as any).activeRuns?.get('wfr_live_141')?.promise;
    let guardTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        dispatchedReady,
        new Promise((_, reject) => {
          guardTimer = setTimeout(
            () => reject(new Error(`dispatchTask not called; run=${JSON.stringify(store.getWorkflowRun('wfr_live_141'))}`)),
            2000,
          );
        }),
      ]);
    } finally {
      if (guardTimer) clearTimeout(guardTimer);
    }
    await new Promise((r) => setTimeout(r, 40));
    const midRun = store.getWorkflowRun('wfr_live_141');
    assert.equal(midRun?.stages['step1']?.taskRunId, 'run_inflight_141', 'in-flight taskRunId must be persisted while running');

    await coordinator.cancelWorkflowRun('wfr_live_141');
    assert.ok(cancelledTaskIds.includes('run_inflight_141'), 'cancelWorkflowRun must cancel the in-flight task');
    await liveRunPromise?.catch(() => {});
    assert.equal(store.getWorkflowRun('wfr_live_141')?.status, 'cancelled');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BUG-144: SSE strips inline CR from worker_log and sanitizes relayed remote event names', async () => {
  const dir = makeTempDir('kdk-bug-144-');
  const logPath = path.join(dir, 'worker.log');
  fs.writeFileSync(logPath, '', 'utf8');

  const chunks: string[] = [];
  const res: any = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    writeHead: () => {},
    write: (s: string) => { chunks.push(s); return true; },
    end: () => { res.writableEnded = true; },
  });
  const req: any = new EventEmitter();

  let capturedOnFrame: ((frame: { event: string; data: unknown }) => void) | undefined;
  const hub = new SseStreamManager({
    dispatcher: {
      getTask: () => ({ run_id: 'run_144', status: 'running' }),
      stateStore: {
        getRunDir: () => dir,
        getEvents: () => [],
        getLatestEventId: () => 0,
      },
      nodeFederation: {
        subscribeRemoteTaskStream: (opts: any) => {
          capturedOnFrame = opts.onFrame;
          return new Promise(() => {});
        },
      },
    } as any,
    sseIntervalMs: 1000,
    taskStreamIntervalMs: 20,
  });

  hub.handleTaskStreamSse(req, res, 'run_144');
  fs.appendFileSync(logPath, 'downloading 10%\rdownloading 50%\rdownloading 100%\n', 'utf8');
  await new Promise((r) => setTimeout(r, 80));
  req.emit('aborted');

  const logOutput = chunks.join('');
  assert.ok(logOutput.includes('data: downloading 100%\n\n'), 'expected split CR log segment');
  assert.equal(logOutput.includes('\r'), false, 'SSE data must never contain raw CR bytes');

  const remoteChunks: string[] = [];
  const res2: any = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    writeHead: () => {},
    write: (s: string) => { remoteChunks.push(s); return true; },
    end: () => { res2.writableEnded = true; },
  });
  const req2: any = new EventEmitter();
  hub.handleRemoteTaskStreamSse(req2, res2, 'tokyo-vps', 'run_r1');
  assert.equal(typeof capturedOnFrame, 'function');
  const sendFrame = capturedOnFrame as (frame: { event: string; data: unknown }) => void;
  sendFrame({ event: 'evil\ndata: injected', data: { ok: true } });
  sendFrame({ event: 'worker_log', data: 'clean' });
  req2.emit('aborted');

  const remoteOut = remoteChunks.join('');
  assert.equal(remoteOut.includes('event: evil'), false, 'invalid remote event name must be sanitized');
  assert.ok(remoteOut.includes('event: message\ndata: {"ok":true}\n\n'));
  assert.ok(remoteOut.includes('event: worker_log\ndata: "clean"\n\n'));

  hub.closeAll();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('BUG-146: formatTaskView degrades corrupted JSON columns cleanly without throwing', () => {
  const engine = new TaskExecutionEngine({
    config: { dispatcher: { pollHintMs: 500 } },
    stateStore: {
      getEvents: () => [],
      getExportedOutputFiles: () => [],
      getConversationLogPath: () => '/nonexistent',
    },
    projectManager: { getProject: () => null },
    scheduler: { getQueuePosition: () => null },
  } as any);

  const view = engine.formatTaskView({
    runId: 'run_corrupt_146',
    batchId: null,
    role: 'general/tool_runner',
    task: 'test',
    status: 'succeeded',
    timeoutSeconds: 30,
    createdAt: '2027-01-01T00:00:00.000Z',
    startedAt: '2027-01-01T00:00:01.000Z',
    finishedAt: '2027-01-01T00:00:02.000Z',
    summary: 'ok',
    artifactsJson: '{corrupted',
    auditJson: '{corrupted',
    resultJson: '{corrupted',
    metricsJson: '{corrupted',
    errorCode: null,
    errorMessage: null,
    approvalStatus: null,
    approvalNote: null,
    approvedAt: null,
    reviewRunId: null,
    worktreePath: null,
    auditContext: null,
  } as any);

  assert.deepEqual(view.artifacts, []);
  assert.equal(view.audit, null);
  assert.equal(view.result, null);
  assert.equal(view.metrics, null);
});

test('BUG-147 + BUG-150: local HTML artifact inline=1 serves sandboxed text/html and supports HEAD', async () => {
  const headers = getWorkspaceFileResponseHeaders('demo.html', true);
  assert.equal(headers['Content-Type'], 'text/html; charset=utf-8');
  assert.match(headers['Content-Disposition'] ?? '', /^inline;/);
  assert.match(headers['Content-Security-Policy'] ?? '', /sandbox/);

  const dir = makeTempDir('kdk-bug-147-150-');
  const artDir = path.join(dir, 'artifacts');
  fs.mkdirSync(artDir, { recursive: true });
  const htmlBody = '<!doctype html><h1>Hello</h1>';
  fs.writeFileSync(path.join(artDir, 'page.html'), htmlBody, 'utf8');

  try {
    const makeRes = () => {
      const state: { status: number; headers: Record<string, string>; body: Buffer[] } = {
        status: 0,
        headers: {},
        body: [],
      };
      const res: any = Object.assign(new EventEmitter(), {
        writeHead: (code: number, hdrs: Record<string, string>) => {
          state.status = code;
          state.headers = hdrs;
        },
        write: (chunk: Buffer | string) => {
          state.body.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          return true;
        },
        end: (chunk?: Buffer | string) => {
          if (chunk) state.body.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          res.emit('finish');
        },
      });
      return { res, state };
    };

    const routeCtx = (method: string, query = '') => {
      const { res, state } = makeRes();
      const pathname = '/api/tasks/run_html_1/artifacts/page.html/download';
      const url = new URL(`http://127.0.0.1${pathname}${query}`);
      return {
        state,
        ctx: {
          req: {} as any,
          res,
          method,
          pathname,
          url,
          apiPrincipal: { platformWide: true },
          auth: { getAuthorizedTask: () => ({ runId: 'run_html_1' }) },
          dispatcher: { stateStore: { getRunDir: () => dir } },
        } as any,
      };
    };

    const getCase = routeCtx('GET', '?inline=1');
    assert.equal(await handleTasksTracesRoutes(getCase.ctx), true);
    assert.equal(getCase.state.status, 200);
    assert.equal(getCase.state.headers['Content-Type'], 'text/html; charset=utf-8');
    assert.match(getCase.state.headers['Content-Disposition'] ?? '', /^inline;/);
    assert.match(getCase.state.headers['Content-Security-Policy'] ?? '', /sandbox/);
    assert.equal(Buffer.concat(getCase.state.body).toString('utf8'), htmlBody);

    const headCase = routeCtx('HEAD', '?inline=1');
    assert.equal(await handleTasksTracesRoutes(headCase.ctx), true);
    assert.equal(headCase.state.status, 200);
    assert.equal(headCase.state.headers['Content-Length'], String(Buffer.byteLength(htmlBody)));
    assert.equal(Buffer.concat(headCase.state.body).length, 0, 'HEAD response body must be empty');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BUG-149 + BUG-151: session timeline and task batch listing paginate cleanly beyond 100 items', () => {
  const dir = makeTempDir('kdk-bug-149-151-');
  const store = new StateStore(path.join(dir, 'state.db'), path.join(dir, 'runs'));
  try {
    const sess = store.createSession({ title: 'Long Session' });
    for (let i = 0; i < 120; i += 1) {
      const runId = `run_s_${String(i).padStart(3, '0')}`;
      store.createTask({
        runId,
        batchId: 'batch_151',
        role: 'general/tool_runner',
        task: `turn ${i}`,
        requestJson: '{}',
        affinityKey: 'local',
        priority: 0,
        maxRetries: 0,
        timeoutSeconds: 30,
        sourceWorkspace: dir,
      });
      store.attachTaskToSession(runId, sess.sessionId);
    }

    assert.equal(store.countTasksForSession(sess.sessionId), 120);
    const latest100 = store.listTasksForSession(sess.sessionId, undefined, 100, 20);
    assert.equal(latest100.length, 100);
    assert.equal(latest100[0]!.runId, 'run_s_020');
    assert.equal(latest100[99]!.runId, 'run_s_119');

    // BUG-151: listTasks supports offset pagination across >100 tasks in a batch
    const page1 = store.listTasks({ batchId: 'batch_151', limit: 70, offset: 0 });
    const page2 = store.listTasks({ batchId: 'batch_151', limit: 70, offset: 70 });
    assert.equal(page1.length, 70);
    assert.equal(page2.length, 50);
    const allIds = new Set([...page1, ...page2].map((t) => t.runId));
    assert.equal(allIds.size, 120);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
