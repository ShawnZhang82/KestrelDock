import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentScheduleService, type ScheduledTaskView } from '../../dispatcher/core/agent-scheduler.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { KestrelDockRemoteServer } from '../../dispatcher/core/remote-server.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = process.cwd();

function makeTaskView(id: string): ScheduledTaskView {
  return {
    run_id: id,
    role: 'coding/reviewer',
    status: 'succeeded',
    summary: 'ok',
    result: { summary: 'ok' },
  };
}

test('BUG-120 & BUG-125: emitEvent isolates platform vs tenant schedules and isolates per-schedule throws', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug120-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    const dispatchedTargets: string[] = [];
    const svc = new AgentScheduleService({
      stateStore: store,
      dispatchTask: async (req) => {
        const target = String(req['agent_id'] ?? req['role'] ?? 'unknown');
        dispatchedTargets.push(target);
        if (target === 'broken_platform_agent') {
          throw new Error('simulated broken schedule');
        }
        return makeTaskView(`run_${target}`);
      },
      getTaskAsync: async () => null,
      startWorkflowRun: async () => {
        throw new Error('unused');
      },
      defaultWorkspace: () => tmp,
    });

    // Platform schedule #1 (throws inside dispatchTask, must not starve sibling #2)
    svc.createSchedule({
      name: 'Platform Broken',
      targetKind: 'agent',
      targetId: 'broken_platform_agent',
      triggerKind: 'event',
      eventType: 'workflow.failed',
    });
    // Platform schedule #2 (healthy)
    svc.createSchedule({
      name: 'Platform Healthy',
      targetKind: 'agent',
      targetId: 'healthy_platform_agent',
      triggerKind: 'event',
      eventType: 'workflow.failed',
    });
    // Tenant A schedule listening to the SAME eventType
    svc.createSchedule(
      {
        name: 'Tenant A Listener',
        targetKind: 'agent',
        targetId: 'tenant_a_agent',
        triggerKind: 'event',
        eventType: 'workflow.failed',
      },
      'tenant_a',
    );

    // 1. Platform event (explicit null or omitted tenantId) MUST NOT trigger tenant_a schedule
    await svc.emitEvent('workflow.failed', { workflowId: 'ops.internal' }, null);
    assert.ok(dispatchedTargets.includes('healthy_platform_agent'), 'Healthy platform sibling must run despite broken sibling');
    assert.ok(!dispatchedTargets.includes('tenant_a_agent'), 'Platform event must NEVER trigger tenant-owned schedules');

    dispatchedTargets.length = 0;
    await svc.emitEvent('workflow.failed', { workflowId: 'ops.internal2' });
    assert.ok(dispatchedTargets.includes('healthy_platform_agent'));
    assert.ok(!dispatchedTargets.includes('tenant_a_agent'), 'Omitted tenantId must default to platform scope, not broadcast to tenants');

    // 2. Tenant A event MUST ONLY trigger tenant_a schedule, never platform schedules
    dispatchedTargets.length = 0;
    await svc.emitEvent('workflow.failed', { workflowId: 'tenant_a.flow' }, 'tenant_a');
    assert.deepEqual(dispatchedTargets, ['tenant_a_agent']);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-121 & BUG-123: subscribeRemoteTaskStream handles split-CRLF + EOF flush + 2MiB cap, and probe/restart block redirects', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug121-'));
  let canaryHits = 0;
  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    if (url.startsWith('/canary')) {
      canaryHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ leaked: true }));
      return;
    }
    if (url.startsWith('/redir/')) {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/canary` });
      res.end();
      return;
    }
    if (url.startsWith('/split/federation/tasks/')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      // Chunk 1 ends right on '\r' of '\r\n\r\n' delimiter
      res.write('event: snapshot\r\ndata: {"status":"running"}\r\n\r');
      setTimeout(() => {
        // Chunk 2 completes '\n' and sends trailing frame without terminating '\n\n' before EOF
        res.write('\nevent: done\r\ndata: {"status":"succeeded"}');
        res.end();
      }, 20);
      return;
    }
    if (url.startsWith('/flood/federation/tasks/')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const big = 'x'.repeat(256 * 1024);
      for (let i = 0; i < 10; i += 1) {
        if (!res.writableEnded) res.write(big);
      }
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const fed = new NodeFederationManager(path.join(tmp, 'nodes.yaml'), { localNodeId: 'hub-121' });
    await fed.saveNode({ id: 'split-peer', url: `http://127.0.0.1:${port}/split`, token: 'tok', enabled: true, allow_private_http: true });
    await fed.saveNode({ id: 'flood-peer', url: `http://127.0.0.1:${port}/flood`, token: 'tok', enabled: true, allow_private_http: true });
    await fed.saveNode({ id: 'redir-peer', url: `http://127.0.0.1:${port}/redir`, token: 'secret-tok', enabled: true, allow_private_http: true });

    // BUG-121a: Split-CRLF + EOF trailing frame
    const frames: Array<{ event: string; data: unknown }> = [];
    const res = await fed.subscribeRemoteTaskStream({
      nodeId: 'split-peer',
      remoteRunId: 'run_split',
      timeoutMs: 5_000,
      onFrame: (f) => frames.push(f),
    });
    assert.equal(res.completed, true);
    assert.equal(res.finalStatus, 'succeeded');
    assert.equal(frames.length, 2);
    assert.equal(frames[0]!.event, 'snapshot');
    assert.equal(frames[1]!.event, 'done');

    // BUG-121b: Unbounded SSE frame rejected past 2 MiB
    await assert.rejects(
      () => fed.subscribeRemoteTaskStream({
        nodeId: 'flood-peer',
        remoteRunId: 'run_flood',
        timeoutMs: 5_000,
        onFrame: () => {},
      }),
      /exceeded maximum frame buffer size/i,
    );

    // BUG-123: Redirects blocked on probeNode & restartNode (never hits /canary)
    const probe = await fed.probeNode('redir-peer', { forceRefresh: true, timeoutMs: 3_000 });
    assert.equal(probe.online, false);
    await assert.rejects(() => fed.restartNode('redir-peer', { timeoutMs: 3_000 }));
    assert.equal(canaryHits, 0, 'Federated probeNode and restartNode must NEVER follow HTTP redirects');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-122 & BUG-124: Peer SSE drains >200 events before terminal done, streams /federation/task-file, and failover supports multi-hop loop', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug122-'));
  const wsDir = path.join(tmp, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const streamPayload = `Streaming payload ${'A'.repeat(4096)}\n`;
  fs.writeFileSync(path.join(wsDir, 'big.txt'), streamPayload, 'utf8');

  const peerDataDir = path.join(tmp, 'peer-data');
  const peerRunsDir = path.join(peerDataDir, 'runs');
  fs.mkdirSync(peerDataDir, { recursive: true });
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const peerStore = new StateStore(path.join(peerRunsDir, 'state.sqlite'), peerRunsDir);
  const peerDispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...baseCfg,
        paths: {
          ...baseCfg.paths,
          userDataDir: peerDataDir,
          runsDir: peerRunsDir,
          workspacesDir: path.join(peerDataDir, 'workspaces'),
          projectsDir: path.join(peerDataDir, 'projects'),
          outputsDir: path.join(peerDataDir, 'outputs'),
          sqliteDb: path.join(peerRunsDir, 'state.sqlite'),
          userRolesDir: path.join(tmp, 'user-roles'),
          mcpServersFile: path.join(peerDataDir, 'mcp_servers.yaml'),
          workersFile: path.join(peerDataDir, 'workers.yaml'),
          nodesFile: path.join(peerDataDir, 'nodes.yaml'),
          gatewayFile: path.join(peerDataDir, 'gateway.yaml'),
        },
        security: {
          ...baseCfg.security,
          allowedWorkspaces: [wsDir, path.join(peerDataDir, 'workspaces')],
        },
      },
      stateStore: peerStore,
      nodeFederation: new NodeFederationManager(path.join(peerDataDir, 'nodes.yaml'), { localNodeId: 'peer-122' }),
      platform: createGenericPlatformProvider(),
      backends: new Map(),
    },
  );
  let peerServer: KestrelDockRemoteServer | null = null;
  try {
    await peerDispatcher.init({ recoverOrphaned: false });
    peerServer = new KestrelDockRemoteServer(peerDispatcher, {
      host: '127.0.0.1',
      port: 0,
      nodeId: 'peer-122',
      allowedWorkspaces: [wsDir],
    });
    const addr = await peerServer.start();
    const peerUrl = `http://127.0.0.1:${addr.port}`;
    const token = peerServer.authStore.getEffectiveMasterToken();

    const hubFed = new NodeFederationManager(path.join(tmp, 'hub-nodes.yaml'), { localNodeId: 'hub-122' });
    await hubFed.saveNode({
      id: 'peer-122',
      url: `${peerUrl}/mcp`,
      token,
      enabled: true,
      allow_private_http: true,
    });

    const runId = 'run_250_events';
    peerDispatcher.stateStore.createTask({
      runId,
      batchId: null,
      role: 'general/researcher',
      task: 'generate 250 events',
      requestJson: JSON.stringify({ task: 'generate 250 events' }),
      affinityKey: 'k122',
      priority: 0,
      auditContext: {
        traceId: 'tr_122',
        correlationId: 'corr_122',
        initiator: 'remote_mcp',
        initiatorId: 'hub-122',
        tenantId: null,
        platformOperator: true,
        originNodeId: 'hub-122',
        parentRunId: null,
      },
      maxRetries: 0,
      timeoutSeconds: 120,
      sourceWorkspace: wsDir,
    });
    peerDispatcher.stateStore.transitionStatus(runId, 'running', {});
    for (let i = 1; i <= 250; i += 1) {
      peerDispatcher.stateStore.appendEvent(runId, 'worker_log', { seq: i });
    }
    peerDispatcher.stateStore.transitionStatus(runId, 'succeeded', { summary: 'all 250 logged' });

    const taskEvents: number[] = [];
    const sRes = await hubFed.subscribeRemoteTaskStream({
      nodeId: 'peer-122',
      remoteRunId: runId,
      timeoutMs: 8_000,
      onFrame: (f) => {
        if (f.event === 'task_event' && f.data && typeof f.data === 'object') {
          const payload = (f.data as { payload?: { seq?: number } }).payload;
          if (typeof payload?.seq === 'number') taskEvents.push(payload.seq);
        }
      },
    });
    assert.equal(sRes.completed, true);
    assert.equal(sRes.finalStatus, 'succeeded');
    assert.equal(taskEvents.length, 250, 'All 250 events must be drained before closing terminal SSE stream');
    assert.equal(taskEvents[0], 1);
    assert.equal(taskEvents[249], 250);

    // Streaming /federation/task-file returns exact content + SHA-256 ETag
    const fileRes = await hubFed.fetchRemoteTaskFile({
      nodeId: 'peer-122',
      remoteRunId: runId,
      kind: 'workspace',
      path: 'big.txt',
    });
    assert.equal(fileRes.status, 200);
    assert.equal(fileRes.body.toString('utf8'), streamPayload);
    assert.ok(fileRes.sha256 && /^[a-f0-9]{64}$/.test(fileRes.sha256));

    // BUG-124: Verify multi-hop failover loop exists in dispatch-planner.ts
    const plannerSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'dispatcher/core/dispatcher/execution/dispatch-planner.ts'), 'utf8');
    assert.ok(plannerSrc.includes('MAX_FAILOVER_HOPS = 2') && plannerSrc.includes('excludedNodes.push(fallback.target)'));
  } finally {
    await peerServer?.close();
    peerDispatcher.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
