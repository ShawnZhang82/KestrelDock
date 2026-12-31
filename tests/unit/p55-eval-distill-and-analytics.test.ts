import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  captureGoldenEvalCaseFromThread,
  compareGoldenEvalRuns,
  GoldenEvalStore,
  runGoldenEvalSuite,
} from '../../dispatcher/core/golden-eval-harness.js';
import { distillThreadToWorkflowDraft } from '../../dispatcher/core/agent-workflow-distiller.js';
import {
  buildTaskTraceTimeline,
  computeReworkCostLedger,
} from '../../dispatcher/core/trace-cost-analytics.js';
import { isTenantScopedApiPath } from '../../dispatcher/web/auth.js';
import { handleP55EvalDistillRoutes } from '../../dispatcher/web/routes/p55-eval-distill.js';
import type { AgentChatMessageRecord } from '../../dispatcher/core/state-store.js';

const REPO_ROOT = process.cwd();

function mkMsg(partial: Partial<AgentChatMessageRecord> & { id: number; senderRole: 'user' | 'assistant' | 'system'; content: string }): AgentChatMessageRecord {
  return {
    id: partial.id,
    threadId: partial.threadId ?? 'chat_p55_1',
    title: partial.title ?? 'Demo',
    targetKind: partial.targetKind ?? 'team',
    targetId: partial.targetId ?? 'team_1',
    senderRole: partial.senderRole,
    senderLabel: partial.senderLabel ?? 'Agent',
    content: partial.content,
    metadata: partial.metadata ?? {},
    tenantId: partial.tenantId ?? null,
    createdAt: partial.createdAt ?? new Date().toISOString(),
  };
}

test('P55.1: Golden Eval harness persists suites, runs deterministic verification, and computes A/B comparison verdicts', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p55-eval-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'ok.ts'), 'export const ok = 1;\n', 'utf8');
  try {
    const store = new GoldenEvalStore(tmp);
    const captured = captureGoldenEvalCaseFromThread({
      threadId: 'chat_p55_1',
      messages: [mkMsg({ id: 1, senderRole: 'user', targetKind: 'agent', targetId: 'general-assistant', content: '分析 src/ok.ts 并给出建议' })],
      mustContain: ['src/ok.ts'],
    });
    const saved = store.saveSuite({
      suiteId: 'core_regression',
      name: 'Core Agent Regression',
      cases: [
        captured,
        {
          caseId: 'no_leak',
          title: 'Zero secret leak check',
          prompt: '输出健康摘要',
          targetKind: 'agent',
          targetId: 'ops-assistant',
          assertions: { mustContain: ['healthy'], deterministicVerify: true, maxLatencyMs: 5000 },
        },
      ],
    });
    assert.equal(saved.cases.length, 2);
    assert.equal(store.listSuites().length, 1);

    const baseline = await runGoldenEvalSuite(saved, async (c) => {
      if (c.caseId === 'no_leak') return { outputText: 'status: healthy', durationMs: 600, tokensUsed: 200 };
      // Baseline cites a nonexistent file -> deterministic verifier catches it
      return { outputText: '参考 `src/missing.ts:9` 与 `src/ok.ts:1`', durationMs: 1200, tokensUsed: 800, workspaceDir: ws };
    }, 'baseline-v1');

    const candidate = await runGoldenEvalSuite(saved, async (c) => {
      if (c.caseId === 'no_leak') return { outputText: 'status: healthy', durationMs: 450, tokensUsed: 180 };
      return { outputText: '已核实 `src/ok.ts:1`，逻辑清晰。', durationMs: 900, tokensUsed: 600, workspaceDir: ws };
    }, 'candidate-v2');

    assert.equal(baseline.passedCases, 1);
    assert.equal(candidate.passedCases, 2);
    const cmp = compareGoldenEvalRuns(baseline, candidate);
    assert.equal(cmp.verdict, 'improved');
    assert.ok(cmp.improvements.includes(captured.caseId));
    assert.equal(cmp.regressions.length, 0);
    assert.ok(cmp.passRateDelta > 0);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P55.2: distillThreadToWorkflowDraft turns a group chat plan + verification + artifact trajectory into a schema-valid DAG', () => {
  const messages: AgentChatMessageRecord[] = [
    mkMsg({ id: 1, senderRole: 'user', content: '调研竞品并生成对比 HTML 报告' }),
    mkMsg({
      id: 2,
      senderRole: 'assistant',
      senderLabel: 'Lead',
      content: '已拆解任务',
      metadata: {
        stage: 'plan',
        plan: [
          { memberKey: 'researcher', subTask: '收集竞品特性', expectedDeliverable: '要点清单', dependsOn: [] },
          { memberKey: 'writer', subTask: '生成对比 HTML 报告', expectedDeliverable: 'report.html', dependsOn: ['researcher'] },
        ],
      },
    }),
    mkMsg({
      id: 3,
      senderRole: 'assistant',
      senderLabel: 'Writer',
      content: '已完成',
      metadata: {
        stage: 'summary',
        deliverableVerification: { ok: true },
        files: [{ name: 'comparison.html', downloadUrl: '/dl' }],
      },
    }),
  ];
  const distilled = distillThreadToWorkflowDraft({
    threadId: 'chat_p55_group',
    messages,
    groupMembers: [
      { threadId: 'chat_p55_group', memberKey: 'researcher', agentId: null, roleId: 'general/researcher', label: 'Researcher', responsibility: null, workerRef: null, nodeId: null, remoteAgentId: null, isCoordinator: false, sortOrder: 0 },
      { threadId: 'chat_p55_group', memberKey: 'writer', agentId: null, roleId: 'coding/writer', label: 'Writer', responsibility: null, workerRef: null, nodeId: null, remoteAgentId: null, isCoordinator: false, sortOrder: 1 },
    ],
  });

  assert.equal(distilled.sourceKind, 'group_plan');
  assert.equal(distilled.draft.schemaVersion, 1);
  assert.ok(distilled.draft.workflowId.startsWith('custom.'));
  assert.equal(distilled.draft.nodes.length, 4); // 2 agent nodes + quality_gate + artifact
  assert.ok(distilled.draft.nodes.some((n) => n.kind === 'quality_gate'));
  assert.ok(distilled.draft.nodes.some((n) => n.kind === 'artifact' && n.artifactName === 'comparison.html'));
  assert.ok(distilled.draft.edges.length >= 3);
});

test('P55.3: Trace timeline & Rework cost ledger compute category durations and waste ratios, and routes/UI are wired', async () => {
  const timeline = buildTaskTraceTimeline({
    runId: 'run_p55_tl',
    createdAt: '2026-12-31T10:00:00.000Z',
    finishedAt: '2026-12-31T10:00:10.000Z',
    events: [
      { id: 1, ts: '2026-12-31T10:00:00.500Z', eventType: 'cli_worker_acp_thinking', payload: {} },
      { id: 2, ts: '2026-12-31T10:00:04.500Z', eventType: 'mcp_tool_call_start', payload: { server: 'context7', tool: 'query-docs' } },
      { id: 3, ts: '2026-12-31T10:00:07.500Z', eventType: 'pi_tool_call', payload: { tool: 'fs_write' } },
    ],
  });
  assert.equal(timeline.totalMs, 10_000);
  assert.equal(timeline.spans.length, 3);
  assert.equal(timeline.byCategoryMs.llm, 4_000);
  assert.equal(timeline.byCategoryMs.mcp, 3_000);
  assert.equal(timeline.byCategoryMs.tool, 2_500);
  assert.equal(timeline.spans[1]!.label, 'context7/query-docs');

  const ledger = computeReworkCostLedger({
    threadId: 'chat_p55_cost',
    messages: [
      mkMsg({ id: 1, senderRole: 'assistant', content: 'draft', metadata: { stage: 'reply', taskRunId: 'r1' } }),
      mkMsg({ id: 2, senderRole: 'system', content: 'steer', metadata: { stage: 'steering' } }),
      mkMsg({ id: 3, senderRole: 'assistant', content: 'fix', metadata: { stage: 'rework', taskRunId: 'r2' } }),
      mkMsg({ id: 4, senderRole: 'assistant', content: 'sum', metadata: { stage: 'summary', deliverableVerification: { ok: true }, turnBudget: { earlyStopped: true, tokensUsed: 4000 } } }),
    ],
    taskTokensByRunId: new Map([['r1', 3000], ['r2', 1000]]),
  });
  assert.equal(ledger.totalTokens, 4000);
  assert.equal(ledger.reworkTokens, 1000);
  assert.equal(ledger.reworkWasteRatio, 0.25);
  assert.equal(ledger.reworkBubbles, 1);
  assert.equal(ledger.earlyStoppedTurns, 1);
  assert.equal(ledger.steeringCount, 1);
  assert.equal(ledger.verifiedPasses, 1);

  // Verify auth whitelist & HTTP route dispatch + Dashboard UI hooks
  assert.equal(isTenantScopedApiPath('POST', '/api/agent-chat/threads/c1/distill-workflow'), true);
  assert.equal(isTenantScopedApiPath('GET', '/api/agent-chat/threads/c1/analytics'), true);
  assert.equal(isTenantScopedApiPath('GET', '/api/tasks/run_1/timeline'), true);
  assert.equal(isTenantScopedApiPath('POST', '/api/evals/compare'), true);

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p55-route-'));
  try {
    let status = 0;
    let body = '';
    const req = Readable.from([JSON.stringify({ save_draft: false })]) as any;
    req.method = 'POST';
    req.url = '/api/agent-chat/threads/chat_p55_1/distill-workflow';
    const res = {
      writeHead(s: number) { status = s; return this; },
      setHeader() {},
      end(c?: unknown) { if (c) body = String(c); },
    } as any;
    const handled = await handleP55EvalDistillRoutes({
      req,
      res,
      method: 'POST',
      url: new URL('http://localhost' + req.url),
      pathname: '/api/agent-chat/threads/chat_p55_1/distill-workflow',
      apiPrincipal: { platformWide: true, tenantId: null, principalId: 'op' },
      dispatcher: {
        config: { paths: { userDataDir: tmp } },
        agentTeams: {
          listChatMessages: () => [mkMsg({ id: 1, senderRole: 'user', content: '生成周报' })],
          getGroupConfig: () => ({ members: [] }),
        },
      },
    } as any);
    assert.equal(handled, true);
    assert.equal(status, 200);
    const parsed = JSON.parse(body) as { workflowId: string; draft: { nodes: unknown[] } };
    assert.ok(parsed.workflowId.startsWith('custom.'));
    assert.ok(parsed.draft.nodes.length >= 1);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }

  const barSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/src/features/chat/GroupChatBar.tsx'), 'utf8');
  assert.ok(barSrc.includes('data-group-distill-workflow'));
  const modalSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/src/features/work/TaskDetailModal.tsx'), 'utf8');
  assert.ok(modalSrc.includes('data-task-trace-timeline'));
});
