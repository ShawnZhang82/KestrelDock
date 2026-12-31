import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { consolidateAgentMemoryEntry } from '../../dispatcher/core/agent-memory-consolidator.js';
import { NodeQualityLedger } from '../../dispatcher/core/federation-quality-routing.js';
import { GoldenEvalStore } from '../../dispatcher/core/golden-eval-harness.js';
import { GroupChatOrchestrator } from '../../dispatcher/core/group-chat-orchestrator.js';
import { encodeFederatedRunId } from '../../dispatcher/core/node-federation.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { handleP55EvalDistillRoutes } from '../../dispatcher/web/routes/p55-eval-distill.js';

const PROJECT_ROOT = process.cwd();

function makeMockReqRes(method: string, bodyObj?: unknown): {
  req: IncomingMessage;
  res: ServerResponse;
  getResult: () => { status: number; json: Record<string, unknown> };
} {
  const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []) as unknown as IncomingMessage;
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    writeHead(code: number) {
      status = code;
      return this;
    },
    end(data?: string | Buffer) {
      if (data) chunks.push(typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
    },
  } as unknown as ServerResponse;
  return {
    req,
    res,
    getResult: () => ({
      status,
      json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>,
    }),
  };
}

test('P56.1 & P56.3: Eval runner executes team cases via runTeamTask and task timeline works for federated remote runs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p56-13-'));
  try {
    const evalStore = new GoldenEvalStore(tmp, undefined);
    evalStore.saveSuite({
      schemaVersion: 1,
      suiteId: 'team_suite',
      name: 'Team Suite',
      description: '',
      cases: [
        {
          caseId: 'case_team_1',
          title: 'Team collaboration case',
          prompt: '产出评审结论',
          targetKind: 'team',
          targetId: 'team_review',
          assertions: { mustContain: ['团队结论'], deterministicVerify: false },
          tags: ['team'],
        },
      ],
    });

    let runTeamCalledWith = '';
    const fedRunId = encodeFederatedRunId('tokyo-vps', 'run_remote_tl');
    const fakeDispatcher = {
      config: { paths: { userDataDir: tmp } },
      agentTeams: {
        runTeamTask: async (teamId: string) => {
          runTeamCalledWith = teamId;
          return {
            status: 'succeeded',
            results: {
              [teamId]: { finalSummary: '这是来自真实团队的团队结论。' },
            },
          };
        },
      },
      getTaskAsync: async (rid: string) =>
        rid === fedRunId
          ? {
              run_id: fedRunId,
              status: 'succeeded',
              created_at: '2026-12-31T00:00:00.000Z',
              finished_at: '2026-12-31T00:00:05.000Z',
              audit_context: { tenantId: null },
            }
          : null,
      getTaskEvents: async (rid: string) =>
        rid === fedRunId
          ? {
              events: [
                { id: 1, ts: '2026-12-31T00:00:00.000Z', eventType: 'task_dispatched', payload: {} },
                { id: 2, ts: '2026-12-31T00:00:01.000Z', eventType: 'pi_tool_start', payload: { tool: 'read' } },
                { id: 3, ts: '2026-12-31T00:00:04.000Z', eventType: 'llm_inference', payload: {} },
              ],
            }
          : null,
      stateStore: { getEvents: () => [] },
    } as unknown as import('../../dispatcher/core/dispatcher.js').KestrelDockDispatcher;

    // P56.1: run team eval case
    const runIo = makeMockReqRes('POST', { label: 'v1' });
    const handledRun = await handleP55EvalDistillRoutes({
      req: runIo.req,
      res: runIo.res,
      method: 'POST',
      pathname: '/api/evals/suites/team_suite/run',
      url: new URL('http://127.0.0.1/api/evals/suites/team_suite/run'),
      apiPrincipal: { platformWide: true, clientId: 'test', scopes: ['*'] } as never,
      dispatcher: fakeDispatcher,
    } as never);
    assert.equal(handledRun, true);
    assert.equal(runTeamCalledWith, 'team_review');
    const runRes = runIo.getResult();
    assert.equal(runRes.status, 200);
    assert.equal((runRes.json['report'] as Record<string, unknown>)['passedCases'], 1);

    // P56.3: federated task timeline returns 200 with categorized durations
    const tlIo = makeMockReqRes('GET');
    const tlPath = `/api/tasks/${encodeURIComponent(fedRunId)}/timeline`;
    const handledTl = await handleP55EvalDistillRoutes({
      req: tlIo.req,
      res: tlIo.res,
      method: 'GET',
      pathname: tlPath,
      url: new URL(`http://127.0.0.1${tlPath}`),
      apiPrincipal: { platformWide: true, clientId: 'test', scopes: ['*'] } as never,
      dispatcher: fakeDispatcher,
    } as never);
    assert.equal(handledTl, true);
    const tlRes = tlIo.getResult();
    assert.equal(tlRes.status, 200);
    const byCat = ((tlRes.json['timeline'] as Record<string, unknown>)['byCategoryMs'] as Record<string, number>);
    assert.ok(byCat['tool']! >= 2900);
    assert.ok(byCat['llm']! >= 900);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P56.4: consolidator rule_proposals and steerTurn automatically create unconfirmed proposed rules', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p56-4-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    const out = consolidateAgentMemoryEntry({
      stateStore: store,
      memoryNamespace: 'agent:ops-auto',
      source: 'chat',
      prompt: '检查发布脚本',
      replySummary: '已修复',
      result: {
        rule_proposals: [
          '发布前必须先执行 npm run typecheck 再打 tag',
          { key: 'rule_backup_first', rule: '修改生产配置前必须先备份原文件' },
        ],
      },
    });
    assert.equal(out.proposedRuleKeys.length, 2);
    const rules = store.listAgentMemoryEntries('agent:ops-auto', { kind: 'rule', limit: 10 });
    assert.equal(rules.length, 2);
    assert.ok(rules.every((r) => r.status === 'proposed'));

    // Group steering also proposes a team-scoped rule without auto-confirming
    const threadId = 'cht_p56_steer';
    store.replaceGroupMembers(threadId, {
      members: [{ memberKey: 'coord', roleId: 'general/researcher', label: 'Lead', isCoordinator: true }],
      policy: 'smart_host',
    });
    const turn = store.createGroupTurn({ threadId, prompt: '写页面', mentionMemberIds: [], mode: 'host_plan', tenantId: null });
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async () => {
        orch.steerTurn(turn.turnId, '以后所有图表默认使用深色高对比度配色');
        return { taskRunId: null, status: 'succeeded', summary: JSON.stringify({ action: 'direct', directReply: 'ok', assignments: [] }) };
      },
    });
    await orch.runTurn(turn.turnId, { targetId: 'team_viz', workspace: tmp });

    const teamRules = store.listAgentMemoryEntries('team:team_viz', { kind: 'rule', limit: 10 });
    assert.equal(teamRules.length, 1);
    assert.equal(teamRules[0]!.status, 'proposed');
    assert.ok(teamRules[0]!.summary?.includes('深色高对比度配色'));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P56.5 & P56.6: NodeQualityLedger persists across restarts and fires onCircuitOpened callback on trip', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p56-56-'));
  const storagePath = path.join(tmp, 'node-quality-ledger.json');
  try {
    let now = 500_000;
    const openedEvents: Array<{ nodeId: string; consecutiveFailures: number }> = [];
    const ledger1 = new NodeQualityLedger({
      failureThreshold: 3,
      cooldownMs: 60_000,
      storagePath,
      nowFn: () => now,
      onCircuitOpened: (info) => openedEvents.push({ nodeId: info.nodeId, consecutiveFailures: info.consecutiveFailures }),
    });
    ledger1.recordOutcome('nanjing-vps', false, { roleId: 'coding/writer', latencyMs: 5000 });
    ledger1.recordOutcome('nanjing-vps', false, { roleId: 'coding/writer', latencyMs: 5000 });
    assert.equal(openedEvents.length, 0);
    ledger1.recordOutcome('nanjing-vps', false, { roleId: 'coding/writer', latencyMs: 5000 });
    assert.equal(openedEvents.length, 1);
    assert.equal(openedEvents[0]!.nodeId, 'nanjing-vps');
    assert.ok(fs.existsSync(storagePath));

    // Simulate Hub restart: new instance loads persisted circuit & latency state
    const ledger2 = new NodeQualityLedger({
      failureThreshold: 3,
      cooldownMs: 60_000,
      storagePath,
      nowFn: () => now + 5_000,
    });
    const ev = ledger2.evaluate('nanjing-vps', 'coding/writer');
    assert.equal(ev.circuitOpen, true);
    assert.equal(ev.eligible, false);
    assert.equal(ev.emaLatencyMs, 5000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P56.7 & P56.2 UI: remote peer deliverable is pulled into Hub workspace for HTML browser verification and UI hooks exist', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p56-7-'));
  const ws = path.join(tmp, 'hub-ws');
  fs.mkdirSync(ws, { recursive: true });
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    const threadId = 'cht_remote_pull';
    store.replaceGroupMembers(threadId, {
      members: [
        { memberKey: 'lead', roleId: 'general/researcher', label: 'Lead', isCoordinator: true },
        { memberKey: 'remote_dev', roleId: 'coding/writer', label: 'MacDev', nodeId: 'mac-m5', isCoordinator: false },
      ],
      policy: 'all_discuss',
    });
    const turn = store.createGroupTurn({
      threadId,
      prompt: '制作一个动态星系动画 HTML 页面',
      mentionMemberIds: [],
      mode: 'all_discuss',
      tenantId: null,
    });

    const remoteRunId = encodeFederatedRunId('mac-m5', 'run_mac_html');
    let pulledFromNode = '';
    let verifiedPath = '';
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      fetchRemoteWorkspaceFile: async ({ nodeId, pathOrName }) => {
        pulledFromNode = `${nodeId}:${pathOrName}`;
        return { body: Buffer.from('<html><body><canvas id="c" width="400" height="400"></canvas></body></html>', 'utf8') };
      },
      verifyHtmlArtifact: async (absPath) => {
        verifiedPath = absPath;
        return { ok: true, hasCanvasOrSvg: true, motionDetected: true, blankPage: false, horizontalOverflow: false, pageErrors: [], details: 'ok' };
      },
      runMember: async (p) => {
        if (p.purpose === 'discussion') return { taskRunId: null, status: 'succeeded', summary: '在 mac-m5 用 Canvas 绘制星系动画，无剩余分歧。' };
        if (p.purpose === 'plan') {
          return {
            taskRunId: null,
            status: 'succeeded',
            summary: JSON.stringify({
              action: 'delegate',
              directReply: '由远端 mac-m5 制作 galaxy.html',
              targetFileName: 'galaxy.html',
              assignments: [{ memberKey: 'remote_dev', subTask: '编写 galaxy.html', expectedDeliverable: 'galaxy.html', dependsOn: [] }],
            }),
          };
        }
        if (p.purpose === 'execute') {
          return {
            taskRunId: remoteRunId,
            status: 'succeeded',
            summary: '已在 mac-m5 生成 galaxy.html',
            files: [{ source: 'workspace' as const, runId: remoteRunId, name: 'galaxy.html', relativePath: 'galaxy.html', sizeBytes: 80, downloadUrl: `/api/tasks/${encodeURIComponent(remoteRunId)}/workspace-file?path=galaxy.html` }],
          };
        }
        return { taskRunId: null, status: 'succeeded', summary: '已完成远端 galaxy.html 交付并通过 Hub 浏览器验收。' };
      },
    });
    await orch.runTurn(turn.turnId, { targetId: 'team_remote', discussionRounds: 1, artifactWorkspaceDir: ws });

    assert.equal(pulledFromNode, 'mac-m5:galaxy.html');
    assert.ok(verifiedPath.endsWith('galaxy.html'), `expected Hub browser verification on pulled file, got ${verifiedPath}`);
    assert.ok(fs.existsSync(path.join(ws, 'galaxy.html')));

    // Verify P56.1 & P56.2 Dashboard UI hooks
    const opsUi = fs.readFileSync(path.join(PROJECT_ROOT, 'web/src/features/agents/ops/AgentOpsPanel.tsx'), 'utf8');
    assert.ok(opsUi.includes('GoldenEvalSection'));
    const evalUi = fs.readFileSync(path.join(PROJECT_ROOT, 'web/src/features/agents/ops/GoldenEvalSection.tsx'), 'utf8');
    assert.ok(evalUi.includes('data-golden-eval-section') && evalUi.includes('data-eval-run-btn'));
    const hdrUi = fs.readFileSync(path.join(PROJECT_ROOT, 'web/src/features/chat/AgentChatHeader.tsx'), 'utf8');
    assert.ok(hdrUi.includes('data-agent-distill-workflow') && hdrUi.includes('data-agent-capture-eval') && hdrUi.includes('data-agent-cost-ledger'));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
