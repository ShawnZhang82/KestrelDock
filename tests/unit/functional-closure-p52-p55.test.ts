import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAgentProfileOverlayText } from '../../dispatcher/core/agent-registry.js';
import { AgentScheduleService } from '../../dispatcher/core/agent-scheduler.js';
import { GroupChatOrchestrator } from '../../dispatcher/core/group-chat-orchestrator.js';
import { GoldenEvalStore, type GoldenEvalRunReport } from '../../dispatcher/core/golden-eval-harness.js';
import { NodeQualityLedger } from '../../dispatcher/core/federation-quality-routing.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { distillThreadToWorkflowDraft } from '../../dispatcher/core/agent-workflow-distiller.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { encodeFederatedRunId, NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';

const PROJECT_ROOT = process.cwd();

test('Functional #1: Distilled workflow quality_gate runs built-in deliverable_deterministic_check end-to-end (pass & secret block)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-func1-'));
  const runsDir = path.join(tmp, 'runs');
  const store = new StateStore(path.join(runsDir, 'state.sqlite'), runsDir);
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...baseCfg,
        paths: {
          ...baseCfg.paths,
          userDataDir: tmp,
          runsDir,
          workspacesDir: path.join(tmp, 'workspaces'),
          projectsDir: path.join(tmp, 'projects'),
          outputsDir: path.join(tmp, 'outputs'),
          sqliteDb: path.join(runsDir, 'state.sqlite'),
          userRolesDir: path.join(tmp, 'user-roles'),
          mcpServersFile: path.join(tmp, 'mcp_servers.yaml'),
          workersFile: path.join(tmp, 'workers.yaml'),
          nodesFile: path.join(tmp, 'nodes.yaml'),
          gatewayFile: path.join(tmp, 'gateway.yaml'),
        },
      },
      stateStore: store,
      nodeFederation: new NodeFederationManager(path.join(tmp, 'nodes.yaml'), { localNodeId: 'hub-func1' }),
      platform: createGenericPlatformProvider(),
      workflowPlatform: new ProWorkflowPlatformEngine(),
      backends: new Map(),
    },
  );
  try {
    await dispatcher.init({ recoverOrphaned: false });
    const distilled = distillThreadToWorkflowDraft({
      threadId: 'cht_func1',
      workflowId: 'custom.func1_gate_test',
      messages: [
        {
          id: 1,
          threadId: 'cht_func1',
          targetKind: 'team',
          targetId: 'team_1',
          title: null,
          senderRole: 'user',
          senderLabel: 'You',
          content: '生成分析报告',
          metadata: {},
          tenantId: null,
          createdAt: new Date().toISOString(),
        },
        {
          id: 2,
          threadId: 'cht_func1',
          targetKind: 'team',
          targetId: 'team_1',
          title: null,
          senderRole: 'assistant',
          senderLabel: 'Agent',
          content: '完成',
          metadata: { stage: 'summary', deliverableVerification: { ok: true, blockingCount: 0, findingCount: 0 } },
          tenantId: null,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const testDraft = {
      ...distilled.draft,
      placement: { ...distilled.draft.placement, roleReadinessPolicy: 'off' as const },
    };
    dispatcher.createWorkflowDraft(testDraft, '1.0.0', { actor: 'test' });
    await dispatcher.validateWorkflowVersion('custom.func1_gate_test', '1.0.0', { actor: 'test' });
    dispatcher.publishWorkflowVersion('custom.func1_gate_test', '1.0.0', { actor: 'test' });

    // Clean upstream output should PASS the quality_gate automatically!
    const startedPass = await dispatcher.workflowCoordinator.startWorkflowRun('custom.func1_gate_test', {
      version: '1.0.0',
      inputs: { request: 'hello' },
      stageExecutorOverride: async ({ node }) => {
        if (node.kind === 'agent') {
          return { status: 'succeeded', summary: '所有模块审查通过，无异常。', output: { summary: '所有模块审查通过，无异常。' } };
        }
        return null; // Let real quality_gate execute!
      },
    });
    const passRun = await dispatcher.workflowCoordinator.waitForWorkflowRun(startedPass.runId, 10);
    assert.ok(passRun);
    assert.equal(passRun.status, 'succeeded');
    assert.equal(passRun.stages['quality_check']?.status, 'succeeded');
    assert.equal(passRun.stages['quality_check']?.qualityGateResult?.canDeliverFinalOutput, true);

    // Upstream output citing a fabricated non-existent workspace file should be REJECTED by quality_gate!
    const startedReject = await dispatcher.workflowCoordinator.startWorkflowRun('custom.func1_gate_test', {
      version: '1.0.0',
      inputs: { request: 'hello', workspace: tmp },
      stageExecutorOverride: async ({ node }) => {
        if (node.kind === 'agent') {
          const fake = '已修改 `dispatcher/core/definitely_nonexistent_file_999.ts:42` 并完成验证。';
          return { status: 'succeeded', summary: fake, output: { summary: fake } };
        }
        return null;
      },
    });
    const rejectRun = await dispatcher.workflowCoordinator.waitForWorkflowRun(startedReject.runId, 10);
    assert.ok(rejectRun);
    assert.notEqual(rejectRun.status, 'succeeded');
    assert.equal(rejectRun.stages['quality_check']?.qualityGateResult?.canDeliverFinalOutput, false);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Functional #2: buildAgentProfileOverlayText and schedule memory strictly exclude proposed rules and prioritize active rules', () => {
  const block = buildAgentProfileOverlayText(
    { id: 'ops-bot', memory_namespace: 'agent:ops-bot' },
    [
      { entryKey: 'ep_1', kind: 'episodic', status: 'active', value: 'checked disk', summary: 'checked disk' },
      { entryKey: 'rule_unconfirmed', kind: 'rule', status: 'proposed', value: 'NEVER_INJECT_UNCONFIRMED', summary: 'NEVER_INJECT_UNCONFIRMED' },
      { entryKey: 'rule_confirmed', kind: 'rule', status: 'active', value: 'ALWAYS_CHECK_HEALTH', summary: 'ALWAYS_CHECK_HEALTH' },
    ],
  );
  assert.ok(block.includes('### Confirmed Rules'));
  assert.ok(block.includes('ALWAYS_CHECK_HEALTH'));
  assert.ok(!block.includes('NEVER_INJECT_UNCONFIRMED'), 'proposed rule must never enter prompt overlay');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-func2-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    store.proposeAgentRuleMemory({ namespace: 'agent:sch', ruleText: 'PROPOSED_SECRET_RULE', entryKey: 'r_prop' });
    store.proposeAgentRuleMemory({ namespace: 'agent:sch', ruleText: 'ACTIVE_RULE_OK', entryKey: 'r_act', autoConfirm: true });
    const svc = new AgentScheduleService({
      stateStore: store,
      dispatchTask: async () => ({ run_id: 'r1', status: 'succeeded' } as never),
      getTaskAsync: async () => ({ run_id: 'r1', status: 'succeeded' } as never),
      startWorkflowRun: async () => ({ runId: 'wfr_1', status: 'succeeded' } as never),
      defaultWorkspace: () => tmp,
    });
    const snap = svc.buildMemorySnapshot('agent:sch');
    const serialized = JSON.stringify(snap);
    assert.ok(serialized.includes('ACTIVE_RULE_OK'));
    assert.ok(!serialized.includes('PROPOSED_SECRET_RULE'));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Functional #3 & #4: runFreshDiscussion runs deliverable verification and remote group member skips Hub-local file checks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-func34-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    // Part A (#3): runFreshDiscussion delegate path runs verifyHtmlArtifact & attaches deliverableVerification
    const threadA = 'cht_fresh_verify';
    store.replaceGroupMembers(threadA, {
      members: [
        { memberKey: 'lead', roleId: 'general/researcher', label: 'Lead', isCoordinator: true },
        { memberKey: 'dev', roleId: 'coding/writer', label: 'Dev', isCoordinator: false },
      ],
      policy: 'all_discuss',
    });
    const turnA = store.createGroupTurn({ threadId: threadA, prompt: '制作一个动态行星动画 HTML 页面', mentionMemberIds: [], mode: 'all_discuss', tenantId: null });
    let verifyCalled = 0;
    const orchA = new GroupChatOrchestrator({
      stateStore: store,
      verifyHtmlArtifact: async () => {
        verifyCalled += 1;
        return { ok: true, hasCanvasOrSvg: true, motionDetected: true, blankPage: false, horizontalOverflow: false, pageErrors: [], details: 'verified' };
      },
      runMember: async (p) => {
        if (p.purpose === 'discussion') return { taskRunId: null, status: 'succeeded', summary: '使用 Canvas 绘制行星轨道动画，无剩余分歧。' };
        if (p.purpose === 'plan') {
          return {
            taskRunId: null,
            status: 'succeeded',
            summary: JSON.stringify({
              action: 'delegate',
              directReply: '定稿并交付',
              targetFileName: 'planet.html',
              assignments: [{ memberKey: 'dev', subTask: '编写 planet.html', expectedDeliverable: 'planet.html', dependsOn: [] }],
            }),
          };
        }
        if (p.purpose === 'execute') {
          fs.writeFileSync(path.join(ws, 'planet.html'), '<html><body><canvas></canvas></body></html>', 'utf8');
          return { taskRunId: 'run_dev', status: 'succeeded', summary: '已生成 planet.html' };
        }
        return { taskRunId: null, status: 'succeeded', summary: '已完成 planet.html 并通过浏览器动画验证。' };
      },
    });
    await orchA.runTurn(turnA.turnId, { targetId: 'team_a', discussionRounds: 1, artifactWorkspaceDir: ws });
    assert.equal(verifyCalled, 1, 'runFreshDiscussion delegate branch must run verifyHtmlArtifact');
    const summaryMsgA = [...store.listChatMessages(threadA, { limit: 30 })]
      .reverse()
      .find((m) => (m.metadata as Record<string, unknown>)['stage'] === 'summary');
    assert.ok(summaryMsgA);
    const dvA = (summaryMsgA.metadata as Record<string, unknown>)['deliverableVerification'] as Record<string, unknown>;
    assert.equal(dvA?.['ok'], true);

    // Part B (#4): remote member referencing a path only existing on remote peer must NOT be flagged as missing on Hub
    const threadB = 'cht_remote_cite';
    store.replaceGroupMembers(threadB, {
      members: [
        { memberKey: 'lead', roleId: 'general/researcher', label: 'Lead', isCoordinator: true },
        { memberKey: 'rem', roleId: 'general/researcher', label: 'RemotePeer', nodeId: 'tokyo-vps', isCoordinator: false },
      ],
      policy: 'smart_host',
    });
    const turnB = store.createGroupTurn({ threadId: threadB, prompt: '巡检远端服务', mentionMemberIds: [], mode: 'host_plan', tenantId: null });
    let reworkCount = 0;
    const orchB = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        if (p.purpose === 'plan') {
          return {
            taskRunId: null,
            status: 'succeeded',
            summary: JSON.stringify({
              action: 'delegate',
              assignments: [{ memberKey: 'rem', subTask: '检查远端代码', expectedDeliverable: '报告', dependsOn: [] }],
            }),
          };
        }
        if (p.purpose === 'execute') {
          return { taskRunId: encodeFederatedRunId('tokyo-vps', 'run_remote_1'), status: 'succeeded', summary: '已核查远端 `src/only_on_tokyo_peer.ts:42`，运行正常。' };
        }
        if (p.purpose === 'rework') {
          reworkCount += 1;
          return { taskRunId: null, status: 'succeeded', summary: 'reworked' };
        }
        if (p.purpose === 'review') {
          return { taskRunId: null, status: 'succeeded', summary: JSON.stringify({ verdicts: [{ memberKey: 'rem', approved: true, issues: '', reworkHint: '' }] }) };
        }
        return { taskRunId: null, status: 'succeeded', summary: '远端巡检完成。' };
      },
    });
    await orchB.runTurn(turnB.turnId, { targetId: 'team_b', workspace: ws, maxReworkRounds: 1 });
    assert.equal(reworkCount, 0, 'remote member citing peer-local paths must not trigger false missing-file rework on Hub');
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Functional #5, #6, #7, #8: Quality reset, AgentTeamService SSE await, Eval run report storage, and group budget persistence', async () => {
  // #5: NodeQualityLedger.resetNode clears open circuit
  const ledger = new NodeQualityLedger({ failureThreshold: 2, cooldownMs: 60_000 });
  ledger.recordOutcome('peer-x', false, { roleId: 'general/researcher' });
  ledger.recordOutcome('peer-x', false, { roleId: 'general/researcher' });
  assert.equal(ledger.evaluate('peer-x', 'general/researcher').circuitOpen, true);
  assert.ok(ledger.resetNode('peer-x') >= 1);
  assert.equal(ledger.evaluate('peer-x', 'general/researcher').circuitOpen, false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-func5678-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    // #6: AgentTeamService uses subscribeRemoteTaskStream for federated runs
    let sseSubCalls = 0;
    let pollCalls = 0;
    const fedRunId = encodeFederatedRunId('tokyo-vps', 'run_99');
    const teamSvc = new AgentTeamService({
      stateStore: store,
      dispatchTask: async () => ({ run_id: fedRunId, status: 'queued', role: 'general/researcher' } as never),
      getTaskAsync: async () => {
        pollCalls += 1;
        return { run_id: fedRunId, status: 'succeeded', result: { summary: 'sse ok' } } as never;
      },
      subscribeRemoteTaskStream: async (params) => {
        sseSubCalls += 1;
        assert.equal(params.nodeId, 'tokyo-vps');
        assert.equal(params.remoteRunId, 'run_99');
        params.onFrame({ event: 'done', data: { status: 'succeeded' } });
        return { completed: true, finalStatus: 'succeeded' };
      },
      resolveAgentTarget: () => ({ roleId: 'general/researcher' }),
      defaultWorkspace: () => tmp,
    });
    const chatRes = await teamSvc.sendChatMessage({
      targetKind: 'agent',
      targetId: 'general/researcher',
      message: 'test federated sse',
    });
    assert.equal(sseSubCalls, 1, 'AgentTeamService must subscribe to peer SSE for federated task');
    assert.equal(pollCalls, 1, 'AgentTeamService should fetch terminal view once after SSE done');
    assert.ok(chatRes.assistantMessage.content.includes('sse ok'));

    // #7: GoldenEvalStore run report persistence respects tenant scope
    const evalA = new GoldenEvalStore(tmp, 'tenant-a');
    const evalB = new GoldenEvalStore(tmp, 'tenant-b');
    const sampleReport: GoldenEvalRunReport = {
      runId: 'eval_run_1',
      suiteId: 'smoke_suite',
      label: 'v1',
      recordedAt: new Date().toISOString(),
      totalCases: 1,
      passedCases: 1,
      passRate: 1,
      avgScore: 100,
      avgLatencyMs: 250,
      p95LatencyMs: 250,
      avgTokens: 120,
      results: [{ caseId: 'c1', passed: true, score: 100, durationMs: 250, tokensUsed: 120, failures: [] }],
    };
    evalA.saveRunReport(sampleReport);
    assert.equal(evalA.listRunReports('smoke_suite').length, 1);
    assert.equal(evalB.listRunReports('smoke_suite').length, 0);

    // #8: Group budget persistence round-trip
    store.setGroupBudget('cht_budget_1', { maxWallClockMs: 600_000, maxTotalTokens: 90_000, earlyStopOnConvergence: false });
    const cfg = store.getGroupConfig('cht_budget_1');
    assert.deepEqual(cfg.budget, { maxWallClockMs: 600_000, maxTotalTokens: 90_000, earlyStopOnConvergence: false });

    // Dashboard UI closure checks
    const memUi = fs.readFileSync(path.join(PROJECT_ROOT, 'web/src/features/agents/MemoryPanel.tsx'), 'utf8');
    assert.ok(memUi.includes('data-memory-search-input') && memUi.includes('data-confirm-memory-rule'));
    const fleetUi = fs.readFileSync(path.join(PROJECT_ROOT, 'web/src/features/fleet/nodes/NodesGatewaySection.tsx'), 'utf8');
    assert.ok(fleetUi.includes('data-node-quality-chip'));
    const modalUi = fs.readFileSync(path.join(PROJECT_ROOT, 'web/src/features/work/TaskDetailModal.tsx'), 'utf8');
    assert.ok(modalUi.includes('data-task-timeline-categories'));
    const barUi = fs.readFileSync(path.join(PROJECT_ROOT, 'web/src/features/chat/GroupChatBar.tsx'), 'utf8');
    assert.ok(barUi.includes('data-group-cost-ledger') && barUi.includes('data-group-capture-eval'));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
