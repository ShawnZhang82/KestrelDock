import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  adaptHtmlVerificationToFindings,
  formatSurgicalReworkPrompt,
  runDeliverableVerification,
  verifyReportCitationsAndPlaceholders,
} from '../../dispatcher/core/deliverable-verifiers.js';
import {
  assessDiscussionConvergence,
  GroupTurnBudgetTracker,
  resolveReworkEscalatedReasoningMode,
} from '../../dispatcher/core/group-turn-budget.js';
import {
  GroupChatOrchestrator,
  type GroupRunMemberParams,
} from '../../dispatcher/core/group-chat-orchestrator.js';
import {
  resolveChromeExecutable,
  verifyHtmlArtifactInBrowser,
} from '../../dispatcher/core/html-artifact-verifier.js';
import {
  saveProjectVerificationSpec,
  scaffoldVerificationSpecFromWorkspace,
} from '../../dispatcher/core/project-verification.js';
import { StateStore } from '../../dispatcher/core/state-store.js';

const REPO_ROOT = process.cwd();

test('P52.1: report citation verifier validates real files/lines, flags missing/OOB citations and placeholders, and ignores outside symlinks', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p52-cite-'));
  const ws = path.join(tmp, 'ws');
  const outside = path.join(tmp, 'secret.ts');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'demo.ts'), 'line1\nline2\nline3\nline4\nline5\n', 'utf8');
  fs.writeFileSync(outside, 'export const secret = 1;\n', 'utf8');
  fs.symlinkSync(outside, path.join(ws, 'src', 'escape.ts'));
  try {
    const clean = verifyReportCitationsAndPlaceholders(
      '已核实 `src/demo.ts:3` 与 `src/demo.ts#L1-L5`，逻辑完整。',
      ws,
    );
    assert.equal(clean.findings.length, 0);
    assert.ok(clean.passedChecks.includes('report_no_placeholders'));
    assert.ok(clean.passedChecks.some((c) => c.startsWith('verified_citations:')));

    const bad = verifyReportCitationsAndPlaceholders(
      [
        '参考 `src/ghost.ts:10` 和 `src/demo.ts:99` 以及 `src/escape.ts:1`。',
        'TODO: 后续补充剩余章节',
      ].join('\n'),
      ws,
    );
    assert.ok(bad.findings.some((f) => f.location === 'src/ghost.ts' && f.severity === 'high'));
    assert.ok(bad.findings.some((f) => f.location === 'src/demo.ts:99' && f.severity === 'high'));
    assert.ok(bad.findings.some((f) => f.id.startsWith('placeholder_') && f.severity === 'medium'));
    assert.equal(
      bad.findings.some((f) => f.location.includes('escape.ts')),
      false,
      'symlink escaping workspace must not be read or leaked',
    );
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P52.1: structured JSON, secret-hygiene, and project verification contract verifiers produce blocking findings', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p52-struct-'));
  try {
    fs.writeFileSync(path.join(tmp, 'bad.json'), '{ "broken": true, }', 'utf8');
    fs.writeFileSync(path.join(tmp, 'good.json'), '{"ok":true}', 'utf8');
    const spec = scaffoldVerificationSpecFromWorkspace(tmp, 'demo-p52');
    saveProjectVerificationSpec(tmp, spec);

    const leaked = ['ghp_', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'].join('');
    const report = runDeliverableVerification({
      workspaceDir: tmp,
      targetRelPaths: ['bad.json', 'good.json'],
      reportText: `输出 token=${leaked}`,
      checkProjectContract: true,
    });
    assert.equal(report.ok, false);
    assert.ok(report.blockingCount >= 2);
    assert.ok(report.findings.some((f) => f.id.startsWith('invalid_json_') && f.location === 'bad.json'));
    assert.ok(report.findings.some((f) => f.id === 'secret_leak_report' && f.severity === 'critical'));
    assert.ok(report.passedChecks.includes('json_valid:good.json'));
    assert.ok(report.passedChecks.includes('project_contract_valid:demo-p52'));
    assert.equal(JSON.stringify(report).includes(leaked), false, 'report must never echo leaked secret');
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P52.1: HTML browser verifier detects blankPage and horizontalOverflow and adapts to findings', async (t) => {
  const chrome = resolveChromeExecutable();
  if (!chrome) {
    t.skip('Chrome/Chromium binary not available on this host');
    return;
  }
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p52-html-'));
  try {
    const blankPath = path.join(tmp, 'blank.html');
    fs.writeFileSync(blankPath, '<!doctype html><html><body></body></html>', 'utf8');
    const rBlank = await verifyHtmlArtifactInBrowser(blankPath, { expectMotion: false, chromePath: chrome });
    assert.equal(rBlank.skipped, undefined);
    assert.equal(rBlank.blankPage, true);
    assert.equal(rBlank.ok, false);
    const blankAdapted = adaptHtmlVerificationToFindings('blank.html', rBlank, false);
    assert.ok(blankAdapted.findings.some((f) => f.id === 'html_blank_page' && f.severity === 'high'));

    const widePath = path.join(tmp, 'wide.html');
    fs.writeFileSync(
      widePath,
      '<!doctype html><html><body><div style="width:2600px;height:60px">Wide layout content for test</div></body></html>',
      'utf8',
    );
    const rWide = await verifyHtmlArtifactInBrowser(widePath, { expectMotion: false, chromePath: chrome });
    assert.equal(rWide.skipped, undefined);
    assert.equal(rWide.blankPage, false);
    assert.equal(rWide.horizontalOverflow, true);
    const wideAdapted = adaptHtmlVerificationToFindings('wide.html', rWide, false);
    assert.ok(wideAdapted.findings.some((f) => f.id === 'html_horizontal_overflow' && f.severity === 'medium'));
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P52.2: deterministic verification forces surgical rework with escalated high reasoningMode even if LLM reviewer approves', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p52-rework-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'real.ts'), 'export const ok = true;\n', 'utf8');
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    const threadId = 'chat_p52_rework';
    store.replaceGroupMembers(threadId, {
      members: [
        { memberKey: 'lead', roleId: 'general/researcher', label: 'Lead', isCoordinator: true },
        { memberKey: 'coder', roleId: 'coding/writer', label: 'Coder', isCoordinator: false },
      ],
      policy: 'smart_host',
    });
    const turn = store.createGroupTurn({
      threadId,
      prompt: '检查代码并输出分析报告',
      mentionMemberIds: [],
      mode: 'host_plan',
    });

    const calls: GroupRunMemberParams[] = [];
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        calls.push(p);
        if (p.purpose === 'plan') {
          return {
            taskRunId: null,
            status: 'succeeded',
            summary: JSON.stringify({
              action: 'delegate',
              assignments: [{ memberKey: 'coder', subTask: '输出分析报告', expectedDeliverable: '报告', dependsOn: [] }],
            }),
            tokensUsed: 400,
          };
        }
        if (p.purpose === 'execute') {
          return {
            taskRunId: 'run_exec_1',
            status: 'succeeded',
            summary: '初稿分析参考了不存在的文件 `src/does_not_exist.ts:42`。',
            tokensUsed: 1200,
          };
        }
        if (p.purpose === 'review') {
          // LLM reviewer rubber-stamps it, but deterministic citation verifier MUST block it!
          return {
            taskRunId: null,
            status: 'succeeded',
            summary: JSON.stringify({ verdicts: [{ memberKey: 'coder', approved: true, issues: '', reworkHint: '' }] }),
            tokensUsed: 300,
          };
        }
        if (p.purpose === 'rework') {
          return {
            taskRunId: 'run_rework_1',
            status: 'succeeded',
            summary: '已定点修正引用为真实存在的 `src/real.ts:1`，检查通过。',
            tokensUsed: 1500,
          };
        }
        return {
          taskRunId: null,
          status: 'succeeded',
          summary: '最终结论：已核实 `src/real.ts:1`，交付验收通过。',
          tokensUsed: 500,
        };
      },
    });

    await orch.runTurn(turn.turnId, {
      targetId: 'team_p52',
      workspace: ws,
      maxReworkRounds: 1,
    });

    const reworkCall = calls.find((c) => c.purpose === 'rework');
    assert.ok(reworkCall, 'deterministic finding must trigger surgical rework even when LLM reviewer approved');
    assert.equal(reworkCall.reworkRound, 1);
    assert.equal(reworkCall.reasoningModeOverride, resolveReworkEscalatedReasoningMode(1));
    assert.equal(reworkCall.reasoningModeOverride, 'high');
    assert.ok(reworkCall.prompt.includes('结构化定点修复指令'));
    assert.ok(reworkCall.prompt.includes('src/does_not_exist.ts'));

    const msgs = store.listChatMessages(threadId, { limit: 30 });
    const summaryMsg = msgs.find((m) => (m.metadata as Record<string, unknown>)['stage'] === 'summary');
    assert.ok(summaryMsg);
    const meta = summaryMsg.metadata as Record<string, any>;
    assert.equal(meta.deliverableVerification?.ok, true);
    assert.equal(meta.deliverableVerification?.reworked, true);
    assert.equal(meta.deliverableVerification?.escalatedReasoningMode, 'high');
    assert.equal(meta.turnBudget?.tokensUsed, 3900);
  } finally {
    store.close();
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P52.3: group budget tracker & convergence early-stop halt redundant discussion rounds cleanly', async () => {
  // 1. Unit assertions for budget tracker & convergence detector
  let fakeNow = 1_000;
  const tracker = new GroupTurnBudgetTracker(
    { maxWallClockMs: 100_000, maxTotalTokens: 10_000, earlyStopOnConvergence: true },
    () => fakeNow,
  );
  tracker.recordTokens(7_500);
  assert.equal(tracker.shouldEarlyStopDiscussion(0.3).stop, true);
  assert.equal(tracker.isExhausted().exhausted, false);
  tracker.recordTokens(3_000);
  assert.equal(tracker.isExhausted().exhausted, true);

  const conv = assessDiscussionConvergence({
    prevSpeeches: ['采用模块化拆分方案并增加确定性校验门禁与返工升档机制'],
    currentSpeeches: ['采用模块化拆分方案并增加确定性校验门禁与返工升档机制，无剩余分歧'],
    openIssues: '',
  });
  assert.equal(conv.converged, true);
  assert.ok(conv.similarity > 0.68);

  const surgical = formatSurgicalReworkPrompt({
    findings: [{
      id: 'f1',
      verifierId: 'report_citation_verifier',
      severity: 'high',
      location: 'src/a.ts:99',
      expected: '1..10',
      observed: '99 out of range',
    }],
    passedChecks: ['report_secret_clean'],
    reworkRound: 1,
    escalatedReasoningMode: 'high',
  });
  assert.ok(surgical.includes('推理档位已自动升档至 high'));
  assert.ok(surgical.includes('✓ report_secret_clean'));

  // 2. End-to-end all_discuss early stop when round 1 burns >70% of maxTotalTokens
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p52-budget-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    const threadId = 'chat_p52_budget';
    store.replaceGroupMembers(threadId, {
      members: [
        { memberKey: 'lead', roleId: 'general/researcher', label: 'Lead', isCoordinator: true },
        { memberKey: 'm1', roleId: 'general/researcher', label: 'Architect', isCoordinator: false },
        { memberKey: 'm2', roleId: 'coding/reviewer', label: 'Reviewer', isCoordinator: false },
      ],
      policy: 'all_discuss',
    });
    const turn = store.createGroupTurn({
      threadId,
      prompt: '讨论一下系统缓存方案设计，先给方案文档',
      mentionMemberIds: [],
      mode: 'all_discuss',
    });

    let discussionCalls = 0;
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        if (p.purpose === 'discussion') {
          discussionCalls += 1;
          return { taskRunId: null, status: 'succeeded', summary: '建议分层缓存 + TTL 校验方案。', tokensUsed: 1200 };
        }
        if (p.purpose === 'consensus') {
          return {
            taskRunId: null,
            status: 'succeeded',
            summary: JSON.stringify({ consensusReached: false, openIssues: '细节待细化', convergedPlan: '分层缓存方案' }),
            tokensUsed: 300,
          };
        }
        return {
          taskRunId: null,
          status: 'succeeded',
          summary: JSON.stringify({ action: 'direct', directReply: '# 分层缓存定稿方案\n\n采用两级缓存与 TTL 校验。', assignments: [] }),
          tokensUsed: 200,
        };
      },
    });

    await orch.runTurn(turn.turnId, {
      targetId: 'team_p52_b',
      discussionRounds: 3,
      maxTotalTokens: 3000, // round 1 uses 1200+1200+300 = 2700 (90% -> remaining 10% < 30%) -> early stop before round 2!
      artifactWorkspaceDir: path.join(tmp, 'art'),
    });

    assert.equal(discussionCalls, 2, 'budget early-stop must skip rounds 2 and 3 after round 1 exceeds 70% token budget');
    const msgs = store.listChatMessages(threadId, { limit: 30 });
    assert.ok(msgs.some((m) => m.senderRole === 'system' && m.content.includes('预算早停')));
  } finally {
    store.close();
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P52.4: ConversationStage renders deliverable verification and turn budget badges', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'web/src/components/ConversationStage.tsx'), 'utf8');
  assert.ok(src.includes('data-deliverable-verification-badge'));
  assert.ok(src.includes('data-turn-budget-badge'));
});
