import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AgentScheduleService } from '../../dispatcher/core/agent-scheduler.js';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import {
  resolveWorkflowPlacementV1,
  type WorkflowDefinitionV1,
} from '../../dispatcher/pro/workflow-definition.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import { renderCommandCenterClientScript } from '../../dispatcher/web/ui/views/command-center.js';
import { makeSyntheticCapabilityCandidate } from '../helpers/workflow-harness.js';

const PROJECT_ROOT = path.resolve(process.cwd());

test('BUG-011 agent_memory_entries partitions PK by tenant_scope, prevents cross-tenant overwrite/eviction & migrates legacy tables', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug011-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const runsDir = path.join(dir, 'runs');
  try {
    // 1. Seed a legacy DB with old PRIMARY KEY (namespace, entry_key) without tenant_scope
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE agent_memory_entries (
        namespace TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'episodic',
        value_json TEXT NOT NULL,
        summary TEXT NULL,
        tenant_id TEXT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT NULL,
        PRIMARY KEY (namespace, entry_key)
      );
      INSERT INTO agent_memory_entries VALUES (
        'agent:shared', 'legacy_key', 'semantic', '"legacy_val"', 'legacy', 'tenant_a', '2026-12-26T00:00:00.000Z', NULL
      );
    `);
    legacyDb.close();

    // 2. Open with StateStore -> forward migration runs cleanly preserving legacy row
    const store = new StateStore(dbPath, runsDir);
    try {
      const migrated = store.getAgentMemoryEntry('agent:shared', 'legacy_key', 'tenant_a');
      assert.equal(migrated?.value, 'legacy_val');

      // 3. Tenant B writes the EXACT same (namespace, entry_key) -> must NOT overwrite or hijack Tenant A!
      store.putAgentMemoryEntry({
        namespace: 'agent:shared',
        entryKey: 'legacy_key',
        kind: 'semantic',
        value: 'tenant_b_val',
        tenantId: 'tenant_b',
      });
      assert.equal(store.getAgentMemoryEntry('agent:shared', 'legacy_key', 'tenant_a')?.value, 'legacy_val');
      assert.equal(store.getAgentMemoryEntry('agent:shared', 'legacy_key', 'tenant_b')?.value, 'tenant_b_val');

      // Platform-wide entry (tenantId: null) also coexists cleanly
      store.putAgentMemoryEntry({
        namespace: 'agent:shared',
        entryKey: 'legacy_key',
        kind: 'semantic',
        value: 'platform_val',
        tenantId: null,
      });
      assert.equal(store.getAgentMemoryEntry('agent:shared', 'legacy_key')?.value, 'platform_val');
      assert.equal(store.getAgentMemoryEntry('agent:shared', 'legacy_key', 'tenant_a')?.value, 'legacy_val');

      // 4. Tenant B hitting 200-entry cap must NOT evict Tenant A's episodic entries
      store.putAgentMemoryEntry({
        namespace: 'agent:shared',
        entryKey: 'ta_ep_old',
        kind: 'episodic',
        value: 'keep_me',
        tenantId: 'tenant_a',
      });
      for (let i = 0; i < 205; i += 1) {
        store.putAgentMemoryEntry({
          namespace: 'agent:shared',
          entryKey: `tb_ep_${i}`,
          kind: 'episodic',
          value: i,
          tenantId: 'tenant_b',
        });
      }
      assert.equal(store.getAgentMemoryEntry('agent:shared', 'ta_ep_old', 'tenant_a')?.value, 'keep_me');
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BUG-012 Workflow team stage propagates workflowNestingDepth & workflowCallStack to block recursive cycles', async () => {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug012-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseCfg.paths,
    userDataDir: dir,
    runsDir: path.join(dir, 'runs'),
    outputsDir: path.join(dir, 'outputs'),
    conversationsDir: path.join(dir, 'conversations'),
    workspacesDir: path.join(dir, 'workspaces'),
    agentsFile: path.join(dir, 'agents.yaml'),
    nodesFile: path.join(dir, 'nodes.yaml'),
    gatewayFile: path.join(dir, 'gateway.yaml'),
    sqliteDb: path.join(dir, 'state.sqlite'),
  };
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: { ...baseCfg, paths },
      stateStore: new StateStore(paths.sqliteDb, paths.runsDir),
      workflowPlatform: new ProWorkflowPlatformEngine(),
    },
  );
  try {
    await dispatcher.init();
    const localNodeId = dispatcher.nodeFederation.localNodeId;
    const team = dispatcher.agentTeams.createTeam({
      name: 'Cycle Check Squad',
      coordinationMode: 'collaborative',
      members: [{ memberId: 'm1', label: 'Coord', roleId: 'coding/reviewer' }],
    });
    let capturedAudit: Record<string, unknown> | undefined;
    dispatcher.dispatchTask = (async (_req: unknown, opts?: { auditContext?: Record<string, unknown> }) => {
      capturedAudit = opts?.auditContext;
      return {
        run_id: 'run_bug012_1',
        role: 'coding/reviewer',
        status: 'succeeded' as const,
        summary: 'ok',
        result: { summary: 'ok' },
        artifacts: [],
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        duration_ms: 5,
        cost_usd: 0,
      };
    }) as unknown as typeof dispatcher.dispatchTask;

    const wfDef: WorkflowDefinitionV1 = {
      schemaVersion: 1,
      workflowId: 'bug012-team-wf',
      name: 'BUG-012 Team Propagation WF',
      owner: 'qa',
      description: 'Verifies team stage propagates call stack',
      tags: ['bug012'],
      compatibility: {},
      maxParallel: 1,
      inputSchema: { fields: {} },
      outputSchema: { fields: {} },
      permissionRequirements: { maxTier: 'read' },
      placement: { scope: 'fleet_portable', strategy: 'single_node', roleReadinessPolicy: 'off' },
      failurePolicy: 'stop',
      nodes: [
        {
          id: 'team_step',
          kind: 'team',
          dependsOn: [],
          teamConfig: { teamId: team.teamId },
          taskPrompt: 'Check recursion context',
        },
      ],
    };
    dispatcher.createWorkflowDraft(wfDef, '1.0.0');
    dispatcher.validateWorkflowVersion('bug012-team-wf', '1.0.0');
    dispatcher.publishWorkflowVersion('bug012-team-wf', '1.0.0');

    const started = await dispatcher.startWorkflowRun('bug012-team-wf', {
      version: '1.0.0',
      inputs: {},
      depth: 1,
      workflowCallStack: ['parent-wf'],
      placementCandidates: [makeSyntheticCapabilityCandidate({ nodeId: localNodeId })],
      nodePoolsByNodeId: { [localNodeId]: ['local', 'default'] },
    });
    const done = await dispatcher.waitForWorkflowRun(started.runId, 10);
    assert.equal(done?.status, 'succeeded');
    assert.equal(capturedAudit?.['workflowNestingDepth'], 1);
    assert.deepEqual(capturedAudit?.['workflowCallStack'], ['parent-wf', 'bug012-team-wf']);
  } finally {
    dispatcher.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});

test('BUG-013 & BUG-014 Chat threads enforce tenant ownership, valid thread_id, and fetch true recent messages past 20 turns', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug013-014-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  try {
    // BUG-013: Invalid thread_id rejected
    assert.throws(() =>
      store.appendChatMessage({
        threadId: 'bad thread with spaces / ../',
        targetKind: 'agent',
        targetId: 'coding/reviewer',
        senderRole: 'user',
        content: 'hi',
        tenantId: 'tenant_a',
      }),
    );

    // BUG-013: Tenant B cannot append to Tenant A's thread_id
    store.appendChatMessage({
      threadId: 'shared_thread_1',
      targetKind: 'agent',
      targetId: 'coding/reviewer',
      senderRole: 'user',
      content: 'Tenant A secret',
      tenantId: 'tenant_a',
    });
    assert.throws(
      () =>
        store.appendChatMessage({
          threadId: 'shared_thread_1',
          targetKind: 'agent',
          targetId: 'coding/reviewer',
          senderRole: 'user',
          content: 'Tenant B hijack',
          tenantId: 'tenant_b',
        }),
      /another tenant scope/,
    );

    // BUG-014: Populate 26 messages in one thread and verify sendChatMessage sees #21..#26 (NOT #15..#20!)
    for (let i = 1; i <= 26; i += 1) {
      store.appendChatMessage({
        threadId: 'long_thread_26',
        targetKind: 'agent',
        targetId: 'coding/reviewer',
        senderRole: i % 2 === 1 ? 'user' : 'assistant',
        content: `TURN_MARKER_${i}`,
        tenantId: null,
      });
    }
    let capturedPrompt = '';
    const svc = new AgentTeamService({
      stateStore: store,
      dispatchTask: async (req) => {
        capturedPrompt = String(req['task'] ?? '');
        return { run_id: 'r1', status: 'succeeded', summary: 'ok', result: { summary: 'ok' } };
      },
      getTaskAsync: async () => null,
      resolveAgentTarget: () => ({ roleId: 'coding/reviewer' }),
      defaultWorkspace: () => process.cwd(),
    });
    await svc.sendChatMessage({
      threadId: 'long_thread_26',
      targetKind: 'agent',
      targetId: 'coding/reviewer',
      message: 'What was my last marker?',
    });
    assert.match(capturedPrompt, /TURN_MARKER_26/);
    assert.match(capturedPrompt, /TURN_MARKER_21/);
    assert.doesNotMatch(capturedPrompt, /TURN_MARKER_15/);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BUG-015, BUG-016, BUG-017, BUG-018: local dispatch tenantId=null, preflight local pin, Command Center kdkFetch, and periodic pruning', async () => {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-bug015-018-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseCfg.paths,
    userDataDir: dir,
    runsDir: path.join(dir, 'runs'),
    outputsDir: path.join(dir, 'outputs'),
    conversationsDir: path.join(dir, 'conversations'),
    workspacesDir: path.join(dir, 'workspaces'),
    agentsFile: path.join(dir, 'agents.yaml'),
    nodesFile: path.join(dir, 'nodes.yaml'),
    gatewayFile: path.join(dir, 'gateway.yaml'),
    sqliteDb: path.join(dir, 'state.sqlite'),
  };
  const store = new StateStore(paths.sqliteDb, paths.runsDir);
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    { config: { ...baseCfg, paths }, stateStore: store },
  );
  const server = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0 });
  try {
    // BUG-015: Verify POST /api/dispatch and POST /api/sessions/:id/dispatch pass tenantId: null & platformOperator: true in local mode
    const capturedAudits: Array<Record<string, unknown>> = [];
    dispatcher.dispatchTask = (async (_req: unknown, opts?: { auditContext?: Record<string, unknown> }) => {
      capturedAudits.push(opts?.auditContext ?? {});
      return {
        run_id: `run_local_${capturedAudits.length}`,
        role: 'coding/reviewer',
        status: 'succeeded' as const,
        summary: 'ok',
        result: { summary: 'ok' },
        artifacts: [],
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        duration_ms: 5,
        cost_usd: 0,
      };
    }) as unknown as typeof dispatcher.dispatchTask;

    const { url } = await server.start();
    const r1 = await fetch(`${url}/api/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'coding/reviewer', task: 'local dispatch check' }),
    });
    assert.equal(r1.status, 201);
    assert.equal(capturedAudits[0]?.['tenantId'], null);
    assert.equal(capturedAudits[0]?.['platformOperator'], true);

    const sess = dispatcher.createSession({ title: 'BUG-015 Session' });
    const r2 = await fetch(`${url}/api/sessions/${encodeURIComponent(sess.sessionId)}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'coding/reviewer', task: 'session dispatch check' }),
    });
    assert.equal(r2.status, 202);
    assert.equal(capturedAudits[1]?.['tenantId'], null);
    assert.equal(capturedAudits[1]?.['platformOperator'], true);

    // BUG-016: executeDefaultPreflight pins target_node: 'local'
    let preflightReq: Record<string, unknown> | null = null;
    const schedSvc = new AgentScheduleService({
      stateStore: store,
      dispatchTask: async (req) => {
        preflightReq = req;
        return { run_id: 'pf_1', status: 'succeeded', result: { should_wake: false } };
      },
      getTaskAsync: async () => null,
      startWorkflowRun: async () => ({ runId: 'w', status: 'succeeded' }),
      defaultWorkspace: () => '/home/ubuntu/workspace',
    });
    const sch = schedSvc.createSchedule({
      name: 'Preflight Pin Check',
      targetKind: 'agent',
      targetId: 'coding/reviewer',
      triggerKind: 'interval',
      intervalSeconds: 300,
      preflightTool: 'repo_snapshot',
      enabled: false,
    });
    await schedSvc.triggerNow(sch.scheduleId, { reason: 'manual' });
    assert.equal((preflightReq as Record<string, unknown> | null)?.['target_node'], 'local');

    // BUG-017: Command Center approval & refresh use kdkFetch (no raw fetch('/api/workflow-runs/...'))
    const cmdJs = renderCommandCenterClientScript();
    assert.doesNotMatch(cmdJs, /fetch\(['"]\/api\/workflow-runs\//);
    assert.match(cmdJs, /kdkFetch\(['"]\/api\/workflow-runs\//);
    assert.doesNotThrow(() => new Function(cmdJs));

    // BUG-018: Hourly maintenance prunes expired memory & aged schedule/team runs
    store.putAgentMemoryEntry({
      namespace: 'agent:prune_test',
      entryKey: 'expired_item',
      kind: 'episodic',
      value: 'old',
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    store.recordScheduleRun({
      scheduleId: sch.scheduleId,
      triggerReason: 'scheduled',
      status: 'succeeded',
      startedAt: '2020-01-01T00:00:00.000Z',
      finishedAt: '2020-01-01T00:00:01.000Z',
    });
    const oldTeamRun = store.createTeamRun({
      mode: 'single_team',
      prompt: 'old team run',
      teamIds: ['t1'],
    });
    store.updateTeamRun(oldTeamRun.teamRunId, { status: 'succeeded', finishedAt: '2020-01-01T00:00:05.000Z' });
    // Backdate created_at for deterministic pruning test via pruneOldTeamRuns(nowMs = far future)
    const prunedTeams = store.pruneOldTeamRuns({ nowMs: Date.now() + 40 * 86_400_000, maxAgeDays: 30 });
    assert.ok(prunedTeams >= 1);

    await schedSvc.tick(new Date());
    assert.equal(store.getAgentMemoryEntry('agent:prune_test', 'expired_item'), null);
    const remainingRuns = store.listScheduleRuns(sch.scheduleId, { limit: 50 });
    assert.ok(!remainingRuns.some((r) => r.startedAt.startsWith('2020-')));
  } finally {
    await server.close();
    dispatcher.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});

test('Low-spec VPS & Fleet Workflow Optimization: wave-aware load spreading, queue-aware timeout/auto-cancel, and per-node concurrency pacing', async () => {
  // 1. Wave-aware load spreading spreads 3 parallel Stage-0 agent nodes across 3 distinct eligible nodes
  const def3: WorkflowDefinitionV1 = {
    schemaVersion: 1,
    workflowId: 'wf-spread-test',
    name: 'Wave Spread Test',
    owner: 'qa',
    description: 'Verifies 3 parallel agent stages spread across gcp-us, mac-m5, tokyo-vps',
    tags: ['opt'],
    compatibility: {},
    maxParallel: 4,
    inputSchema: { fields: {} },
    outputSchema: { fields: {} },
    permissionRequirements: { maxTier: 'read' },
    placement: { scope: 'fleet_portable', strategy: 'per_stage', roleReadinessPolicy: 'off' },
    failurePolicy: 'stop',
    nodes: [
      { id: 's1', kind: 'agent', roleId: 'coding/reviewer', dependsOn: [], taskPrompt: 'Stage 1' },
      { id: 's2', kind: 'agent', roleId: 'coding/reviewer', dependsOn: [], taskPrompt: 'Stage 2' },
      { id: 's3', kind: 'agent', roleId: 'coding/reviewer', dependsOn: [], taskPrompt: 'Stage 3' },
    ],
  };
  const plan = resolveWorkflowPlacementV1(def3, [
    makeSyntheticCapabilityCandidate({ nodeId: 'gcp-us' }),
    makeSyntheticCapabilityCandidate({ nodeId: 'mac-m5' }),
    makeSyntheticCapabilityCandidate({ nodeId: 'tokyo-vps' }),
  ]);
  assert.equal(plan.ok, true);
  const assignedNodes = plan.stages.map((s) => s.selectedNodeId);
  assert.equal(new Set(assignedNodes).size, 3, `Expected 3 distinct nodes, got ${JSON.stringify(assignedNodes)}`);

  // 1b. Single-stage heavy LLM node prefers GPU/high-RAM node (mac-m5) over alphabetically-first 1GB CPU VPS (gcp-us)
  const singleStageDef: WorkflowDefinitionV1 = {
    ...def3,
    workflowId: 'wf-hw-tiebreak',
    nodes: [{ id: 'review', kind: 'agent', roleId: 'copywriting/copy_editor', dependsOn: [], taskPrompt: 'Review' }],
  };
  const hwPlan = resolveWorkflowPlacementV1(singleStageDef, [
    makeSyntheticCapabilityCandidate({ nodeId: 'gcp-us', gpu: false, cpuCores: 2, freeMemoryBytes: 1 * 1024 ** 3 }),
    makeSyntheticCapabilityCandidate({ nodeId: 'mac-m5', gpu: true, cpuCores: 18, freeMemoryBytes: 128 * 1024 ** 3 }),
    makeSyntheticCapabilityCandidate({ nodeId: 'tokyo-vps', gpu: false, cpuCores: 2, freeMemoryBytes: 2 * 1024 ** 3 }),
  ]);
  assert.equal(hwPlan.ok, true);
  assert.equal(
    hwPlan.stages[0]?.selectedNodeId,
    'mac-m5',
    `Expected GPU/high-RAM mac-m5 over 1GB gcp-us, got ${hwPlan.stages[0]?.selectedNodeId}`,
  );

  // 2. Per-node low-spec pacing + auto-cancel on real timeout
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-vps-opt-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseCfg.paths,
    userDataDir: dir,
    runsDir: path.join(dir, 'runs'),
    outputsDir: path.join(dir, 'outputs'),
    conversationsDir: path.join(dir, 'conversations'),
    workspacesDir: path.join(dir, 'workspaces'),
    agentsFile: path.join(dir, 'agents.yaml'),
    nodesFile: path.join(dir, 'nodes.yaml'),
    gatewayFile: path.join(dir, 'gateway.yaml'),
    sqliteDb: path.join(dir, 'state.sqlite'),
  };
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: { ...baseCfg, paths },
      stateStore: new StateStore(paths.sqliteDb, paths.runsDir),
      workflowPlatform: new ProWorkflowPlatformEngine(),
    },
  );
  try {
    await dispatcher.init();
    const localNodeId = dispatcher.nodeFederation.localNodeId;

    // Verify per-node cap <= 2 concurrent heavy stages on a single low-spec node
    let activeNow = 0;
    let peakConcurrent = 0;
    const cancelledRunIds: string[] = [];
    dispatcher.dispatchTask = (async () => {
      activeNow += 1;
      peakConcurrent = Math.max(peakConcurrent, activeNow);
      await new Promise((r) => setTimeout(r, 80));
      activeNow -= 1;
      return {
        run_id: `run_paced_${Math.random().toString(36).slice(2, 8)}`,
        role: 'coding/reviewer',
        status: 'succeeded' as const,
        summary: 'ok',
        result: { summary: 'ok' },
        artifacts: [],
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        duration_ms: 80,
        cost_usd: 0,
      };
    }) as unknown as typeof dispatcher.dispatchTask;

    dispatcher.createWorkflowDraft(def3, '1.0.0');
    dispatcher.validateWorkflowVersion('wf-spread-test', '1.0.0');
    dispatcher.publishWorkflowVersion('wf-spread-test', '1.0.0');
    const pacedStart = await dispatcher.startWorkflowRun('wf-spread-test', {
      version: '1.0.0',
      inputs: {},
      placementCandidates: [makeSyntheticCapabilityCandidate({ nodeId: localNodeId })],
      nodePoolsByNodeId: { [localNodeId]: ['local', 'default'] },
    });
    const pacedDone = await dispatcher.waitForWorkflowRun(pacedStart.runId, 15);
    assert.equal(pacedDone?.status, 'succeeded');
    assert.ok(peakConcurrent <= 2, `Expected peakConcurrent <= 2 on single node, got ${peakConcurrent}`);

    // Verify real timeout invokes cancelTask to free remote worker slots
    const timeoutDef: WorkflowDefinitionV1 = {
      ...def3,
      workflowId: 'wf-timeout-cancel',
      name: 'Timeout Cancel Test',
      nodes: [
        { id: 'slow1', kind: 'agent', roleId: 'coding/reviewer', dependsOn: [], timeoutSeconds: 1, taskPrompt: 'Slow' },
      ],
    };
    dispatcher.createWorkflowDraft(timeoutDef, '1.0.0');
    dispatcher.validateWorkflowVersion('wf-timeout-cancel', '1.0.0');
    dispatcher.publishWorkflowVersion('wf-timeout-cancel', '1.0.0');
    dispatcher.dispatchTask = (async () => ({
      run_id: 'run_stuck_remote_1',
      role: 'coding/reviewer',
      status: 'running' as const,
      summary: null,
      result: null,
      artifacts: [],
      started_at: new Date().toISOString(),
      finished_at: null,
      duration_ms: 0,
      cost_usd: 0,
    })) as unknown as typeof dispatcher.dispatchTask;
    dispatcher.getTaskAsync = (async () => ({
      run_id: 'run_stuck_remote_1',
      role: 'coding/reviewer',
      status: 'running' as const,
      summary: null,
      result: null,
      artifacts: [],
      started_at: new Date().toISOString(),
      finished_at: null,
      duration_ms: 0,
      cost_usd: 0,
    })) as unknown as typeof dispatcher.getTaskAsync;
    dispatcher.cancelTask = (async (rid: string) => {
      cancelledRunIds.push(rid);
      return { cancelled: true };
    }) as unknown as typeof dispatcher.cancelTask;

    const toStart = await dispatcher.startWorkflowRun('wf-timeout-cancel', {
      version: '1.0.0',
      inputs: {},
      maxStageAttempts: 1,
      placementCandidates: [makeSyntheticCapabilityCandidate({ nodeId: localNodeId })],
      nodePoolsByNodeId: { [localNodeId]: ['local', 'default'] },
    });
    const toDone = await dispatcher.waitForWorkflowRun(toStart.runId, 15);
    assert.equal(toDone?.status, 'failed');
    assert.equal(toDone?.stages['slow1']?.status, 'timed_out');
    assert.ok(cancelledRunIds.includes('run_stuck_remote_1'), 'Timed-out workflow stage must auto-cancel worker task');
  } finally {
    dispatcher.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});
