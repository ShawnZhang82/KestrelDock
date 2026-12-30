import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { GroupChatOrchestrator, type GroupRunMemberParams } from '../../dispatcher/core/group-chat-orchestrator.js';
import {
  classifyGroupArtifactIntent,
  writeSpecVersion,
  resolveThreadOriginalGoal,
  buildGroupDeliverableContract,
  assessSpecFidelity,
} from '../../dispatcher/core/group-artifact-store.js';
import type { HtmlArtifactVerification } from '../../dispatcher/core/html-artifact-verifier.js';

async function makeEnv(opts?: { goal?: string; activeSpec?: string; activeStage?: 'discussion' | 'delivery' }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-gar-goal-'));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
  const threadId = 'gth_' + Math.random().toString(36).slice(2, 10);
  store.appendChatMessage({
    threadId,
    targetKind: 'team',
    targetId: 'team_t',
    senderRole: 'user',
    content: opts?.goal ?? 'hi',
  });
  store.replaceGroupMembers(threadId, {
    members: [
      { memberKey: 'lead', agentId: 'general-assistant', roleId: 'general/researcher', label: '旺财', isCoordinator: true },
      { memberKey: 'm_kimi', agentId: 'kimi_code_assistant', roleId: 'general/kimi_code_writer', label: 'Kimi' },
    ],
    policy: 'all_discuss',
  });
  if (opts?.activeSpec) {
    if (opts.activeStage === 'delivery') {
      const fileRel = 'tetris.html';
      fs.writeFileSync(path.join(ws, fileRel), opts.activeSpec, 'utf8');
      store.setThreadArtifact(threadId, { path: fileRel, version: 1, stage: 'delivery', workspaceDir: ws });
    } else {
      const s = writeSpecVersion(ws, opts.activeSpec, 1);
      store.setThreadArtifact(threadId, { path: s.relPath, version: 1, stage: 'discussion', workspaceDir: ws });
    }
  }
  return {
    dir,
    ws,
    store,
    threadId,
    cleanup: () => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}),
  };
}

test('classifyGroupArtifactIntent handles status queries, 设计/做 HTML prompts, and negated generation', () => {
  assert.equal(classifyGroupArtifactIntent('任务还在继续吗？', 'discussion'), 'status_query');
  assert.equal(classifyGroupArtifactIntent('任务还在继续吗？', null), 'status_query');
  assert.equal(classifyGroupArtifactIntent('HTML 生成任务还在跑吗？', 'delivery'), 'status_query');
  assert.equal(classifyGroupArtifactIntent('设计一款高水平鹈鹕骑车html动画', null), 'direct_deliver');
  assert.equal(classifyGroupArtifactIntent('做一个俄罗斯方块网页', null), 'fresh_discussion');
  assert.equal(classifyGroupArtifactIntent('不要生成html文件，只讨论思路', 'discussion'), 'artifact_crud');
  assert.equal(classifyGroupArtifactIntent('讨论如何设计俄罗斯方块方案', null), 'fresh_discussion');
});

test('resolveThreadOriginalGoal skips greetings independent of order and builds motion contract', () => {
  const messages = [
    { id: 3, senderRole: 'user', content: '基于方案生成交付html' },
    { id: 1, senderRole: 'user', content: 'hi' },
    { id: 2, senderRole: 'user', content: '设计一款高水平的鹈鹕骑车html动画' },
    { id: 4, senderRole: 'assistant', content: '方案...' },
  ];
  assert.equal(resolveThreadOriginalGoal(messages as never, '基于方案生成交付html'), '设计一款高水平的鹈鹕骑车html动画');

  const c = buildGroupDeliverableContract('设计一款高水平的鹈鹕骑车html动画', '基于方案生成交付html');
  assert.equal(c.deliverableKind, 'html_animation');
  assert.equal(c.expectMotion, true);
  assert.equal(c.wantsArtifactByDefault, true);

  const doc = buildGroupDeliverableContract('写一份新能源汽车行业分析报告', '继续优化方案');
  assert.equal(doc.deliverableKind, 'doc');
  assert.equal(doc.wantsArtifactByDefault, false);
});

test('assessSpecFidelity rejects static downgrade for motion goals and allows real specs', () => {
  const c = buildGroupDeliverableContract('设计一款鹈鹕骑车动画 html', '交付html');
  const bad = assessSpecFidelity('# 方案\n场景叙事：静态骑行姿态展示（非动态场景），降低工作量。交付 D1 三视图与工程参数表。', c);
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.length > 0);

  const good = assessSpecFidelity('# 方案\n使用 Canvas + requestAnimationFrame 持续渲染鹈鹕蹬踏、车轮旋转与背景视差滚动动画。', c);
  assert.equal(good.ok, true);

  const docC = buildGroupDeliverableContract('写一份行业分析报告方案', '只讨论方案');
  assert.equal(assessSpecFidelity('# 方案\n只做方案文档，不写代码。', docC).ok, true);
});

test('status_query answers real child task status without discussion or artifact version bump', async () => {
  const { ws, store, threadId, cleanup } = await makeEnv({ goal: '做鹈鹕骑车html动画', activeSpec: '# 方案 v1\n参数A' });
  try {
    store.createTask({
      runId: 'run_bg_status_1',
      batchId: null,
      role: 'general/kimi_code_writer',
      task: 'generate html',
      requestJson: JSON.stringify({ role: 'general/kimi_code_writer', task: 'generate html', inputs: {} }),
      affinityKey: 'a',
      priority: 1,
      maxRetries: 0,
      timeoutSeconds: 300,
      sourceWorkspace: ws,
    });
    store.appendChatMessage({
      threadId,
      targetKind: 'team',
      targetId: 'team_t',
      senderRole: 'assistant',
      content: '已开始生成 HTML',
      metadata: { taskRunId: 'run_bg_status_1', status: 'running' },
    });
    let runMemberCalls = 0;
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async () => {
        runMemberCalls += 1;
        return { taskRunId: null, status: 'succeeded', summary: 'should not be called' };
      },
    });
    const turn = store.createGroupTurn({ threadId, prompt: '任务还在继续吗？', mentionMemberIds: [], mode: 'all_discuss' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', artifactWorkspaceDir: ws });

    assert.equal(runMemberCalls, 0, 'status query must not invoke multi-round LLM discussion');
    assert.equal(store.getThreadArtifact(threadId)?.version, 1, 'status query must not bump version');
    const summary = store.listChatMessages(threadId, { limit: 20 }).find((m) => m.metadata['stage'] === 'summary')!;
    assert.ok(summary, 'summary bubble written');
    assert.equal(summary.metadata['statusQuery'], true);
    assert.ok(summary.content.includes('run_bg_status_1'));
    assert.ok(summary.content.includes('queued'), `content includes actual task status: ${summary.content}`);
    assert.equal(store.getGroupTurn(turn.turnId)?.status, 'succeeded');
  } finally {
    store.close();
    await cleanup();
  }
});

test('fresh HTML animation request delivers runnable animation artifact in same turn with goal contract', async () => {
  const { ws, store, threadId, cleanup } = await makeEnv({ goal: '设计一款高水平的鹈鹕骑车html动画' });
  try {
    let execPrompt = '';
    const discPrompts: string[] = [];
    const verifyCalls: Array<{ absPath: string; expectMotion?: boolean }> = [];
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      verifyHtmlArtifact: async (absPath, opts) => {
        verifyCalls.push({ absPath, expectMotion: opts?.expectMotion });
        return { ok: true, hasCanvasOrSvg: true, motionDetected: true, canvasChanged: true, runningAnimations: 0, pageErrors: [] };
      },
      runMember: async (p: GroupRunMemberParams) => {
        if (p.purpose === 'discussion') {
          discPrompts.push(p.prompt);
          return { taskRunId: null, status: 'succeeded', summary: '用 Canvas 画鹈鹕蹬车与车轮旋转，背景视差移动。' };
        }
        if (p.purpose === 'consensus') return { taskRunId: null, status: 'succeeded', summary: '{"consensusReached":true,"openIssues":"","convergedPlan":"Canvas 动态动画"}' };
        if (p.purpose === 'plan') {
          if (p.prompt.includes('方案规格文档')) {
            return {
              taskRunId: null,
              status: 'succeeded',
              summary: JSON.stringify({
                action: 'direct',
                directReply: '# 鹈鹕动画方案\n使用 Canvas 与 requestAnimationFrame 持续渲染鹈鹕踩踏板和车轮转动动画。',
                assignments: [],
              }),
            };
          }
          return {
            taskRunId: null,
            status: 'succeeded',
            summary: JSON.stringify({
              action: 'delegate',
              directReply: '分派 Kimi 制作动画页面',
              targetFileName: 'pelican-bike.html',
              assignments: [{ memberKey: 'm_kimi', subTask: '生成 pelican-bike.html 动画文件', expectedDeliverable: '可直接打开播放的动画 HTML', dependsOn: [] }],
            }),
          };
        }
        if (p.purpose === 'execute') {
          execPrompt = p.prompt;
          fs.writeFileSync(path.join(ws, 'pelican-bike.html'), '<html><canvas id="c"></canvas><script>/* rAF anim */</script></html>', 'utf8');
          return { taskRunId: 'run_anim_exec_1', status: 'succeeded', summary: '已生成 pelican-bike.html' };
        }
        if (p.purpose === 'summary') return { taskRunId: null, status: 'succeeded', summary: '已生成动态动画 HTML：pelican-bike.html。' };
        return { taskRunId: null, status: 'succeeded', summary: 'x' };
      },
    });
    const turn = store.createGroupTurn({ threadId, prompt: '设计一款高水平的鹈鹕骑车html动画', mentionMemberIds: [], mode: 'all_discuss' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', discussionRounds: 2, artifactWorkspaceDir: ws });

    const art = store.getThreadArtifact(threadId);
    assert.ok(art, 'artifact registered');
    assert.equal(art.stage, 'delivery');
    assert.equal(art.path, 'pelican-bike.html');
    assert.ok(execPrompt.includes('设计一款高水平的鹈鹕骑车html动画'), 'executor receives original user goal');
    assert.ok(execPrompt.includes('requestAnimationFrame') || execPrompt.includes('持续'), 'executor receives motion contract');
    assert.ok(execPrompt.includes('严禁') || execPrompt.includes('不得'), 'executor receives anti-doc-page guard');
    assert.ok(discPrompts.length >= 2, 'discussion ran before delivery');
    assert.ok(discPrompts[0]!.includes('视觉') && discPrompts[0]!.includes('运动') || discPrompts[0]!.includes('动画机制') || discPrompts[0]!.includes('造型'), `visual HTML discussion prompt focuses on art & motion, got: ${discPrompts[0]!.slice(0, 500)}`);
    assert.ok(!discPrompts[0]!.includes('关键取舍与理由'), 'visual HTML discussion does not use engineering tradeoff template');
    assert.equal(verifyCalls.length, 1, 'animation verified in browser once');
    assert.equal(verifyCalls[0]!.expectMotion, true);

    const summaries = store.listChatMessages(threadId, { limit: 50 }).filter((m) => m.metadata['stage'] === 'summary');
    const finalSummary = summaries[summaries.length - 1]!;
    const v = finalSummary.metadata['animationVerification'] as Record<string, unknown>;
    assert.ok(v && v['ok'] === true, 'summary carries passing animation verification metadata');
    assert.equal(store.getGroupTurn(turn.turnId)?.status, 'succeeded');
  } finally {
    store.close();
    await cleanup();
  }
});

test('spec fidelity gate explicitly voids static-only spec clauses in delivery prompt', async () => {
  const tailMarker = 'SPEC_REFERENCE_TAIL_KEEP_ME_42';
  const badSpec = `# 机械方案\n\n场景叙事：静态骑行姿态展示（非动态场景）。\n交付物：工程参数表与三视图说明。\n\n${tailMarker}\n`;
  const { ws, store, threadId, cleanup } = await makeEnv({ goal: '做一个鹈鹕骑车的 HTML 动画，要持续运动', activeSpec: badSpec });
  try {
    let execPrompt = '';
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      verifyHtmlArtifact: async () => ({ ok: true, hasCanvasOrSvg: true, motionDetected: true, canvasChanged: true, runningAnimations: 0, pageErrors: [] }),
      runMember: async (p) => {
        if (p.purpose === 'plan') {
          return {
            taskRunId: null,
            status: 'succeeded',
            summary: JSON.stringify({
              action: 'delegate',
              targetFileName: 'pelican-anim.html',
              directReply: '按方案交付',
              assignments: [{ memberKey: 'm_kimi', subTask: '生成 pelican-anim.html', expectedDeliverable: 'pelican-anim.html', dependsOn: [] }],
            }),
          };
        }
        if (p.purpose === 'execute') {
          execPrompt = p.prompt;
          fs.writeFileSync(path.join(ws, 'pelican-anim.html'), '<canvas></canvas><script>requestAnimationFrame(()=>{})</script>', 'utf8');
          return { taskRunId: 'run_fid_1', status: 'succeeded', summary: '已生成动画' };
        }
        if (p.purpose === 'summary') return { taskRunId: null, status: 'succeeded', summary: '动画已生成并通过验收。' };
        return { taskRunId: null, status: 'succeeded', summary: 'x' };
      },
    });
    const turn = store.createGroupTurn({ threadId, prompt: '基于方案生成交付html动画', mentionMemberIds: [], mode: 'all_discuss' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', artifactWorkspaceDir: ws });

    assert.ok(execPrompt.includes(tailMarker), 'spec text still passed as reference');
    assert.ok(execPrompt.includes('偏差纠正') || execPrompt.includes('作废'), 'delivery prompt marks conflicting spec clauses void');
    assert.ok(execPrompt.includes('原始用户目标') || execPrompt.includes('原始目标'));
    const summaries = store.listChatMessages(threadId, { limit: 50 }).filter((m) => m.metadata['stage'] === 'summary');
    const finalSummary = summaries[summaries.length - 1]!;
    const fid = finalSummary.metadata['specFidelity'] as Record<string, unknown>;
    assert.ok(fid && fid['ok'] === false, 'specFidelity recorded on summary metadata');
  } finally {
    store.close();
    await cleanup();
  }
});

test('failed browser motion verification triggers one rework and records final passing verification', async () => {
  const { ws, store, threadId, cleanup } = await makeEnv({ goal: '做一个鹈鹕骑车动画html' });
  try {
    let verifyCalls = 0;
    let reworkCalls = 0;
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      verifyHtmlArtifact: async () => {
        verifyCalls += 1;
        if (verifyCalls === 1) {
          return { ok: false, hasCanvasOrSvg: true, motionDetected: false, canvasChanged: false, runningAnimations: 0, pageErrors: ['ReferenceError: pedal is not defined'] };
        }
        return { ok: true, hasCanvasOrSvg: true, motionDetected: true, canvasChanged: true, runningAnimations: 0, pageErrors: [] };
      },
      runMember: async (p) => {
        if (p.purpose === 'plan') {
          return {
            taskRunId: null,
            status: 'succeeded',
            summary: JSON.stringify({
              action: 'delegate',
              targetFileName: 'pelican-rw.html',
              directReply: '生成动画',
              assignments: [{ memberKey: 'm_kimi', subTask: '生成 pelican-rw.html', expectedDeliverable: 'pelican-rw.html', dependsOn: [] }],
            }),
          };
        }
        if (p.purpose === 'execute') {
          fs.writeFileSync(path.join(ws, 'pelican-rw.html'), '<html><body>BROKEN_V1</body></html>', 'utf8');
          return { taskRunId: 'run_rw_exec', status: 'succeeded', summary: '初版已写出' };
        }
        if (p.purpose === 'rework') {
          reworkCalls += 1;
          assert.ok(p.prompt.includes('pedal is not defined'), 'rework prompt carries concrete browser error');
          fs.writeFileSync(path.join(ws, 'pelican-rw.html'), '<html><body>FIXED_ANIM_V2</body><canvas></canvas></html>', 'utf8');
          return { taskRunId: 'run_rw_fix', status: 'succeeded', summary: '已修复 pedal 引用错误并恢复动画循环' };
        }
        if (p.purpose === 'summary') return { taskRunId: null, status: 'succeeded', summary: '动画已修复并通过浏览器实测。' };
        return { taskRunId: null, status: 'succeeded', summary: 'ok' };
      },
    });
    const turn = store.createGroupTurn({ threadId, prompt: '基于方案生成交付html动画', mentionMemberIds: [], mode: 'all_discuss' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', artifactWorkspaceDir: ws });

    assert.equal(reworkCalls, 1, 'exactly one rework attempt triggered');
    assert.equal(verifyCalls, 2, 're-verified once after rework');
    const art = store.getThreadArtifact(threadId);
    assert.equal(art?.stage, 'delivery');
    assert.ok(fs.readFileSync(path.join(ws, art!.path), 'utf8').includes('FIXED_ANIM_V2'));
    const summaries = store.listChatMessages(threadId, { limit: 50 }).filter((m) => m.metadata['stage'] === 'summary');
    const v = summaries[summaries.length - 1]!.metadata['animationVerification'] as Record<string, unknown>;
    assert.ok(v && v['ok'] === true && v['reworked'] === true, `verification metadata recorded: ${JSON.stringify(v)}`);
  } finally {
    store.close();
    await cleanup();
  }
});
