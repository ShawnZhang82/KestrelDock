import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StateStore, type GroupChatMemberRecord } from '../../dispatcher/core/state-store.js';
import {
  GroupChatOrchestrator,
  decideGroupRouting,
  extractJsonObjectFromText,
  parsePlanAssignments,
  topoBatches,
  type GroupRunMemberParams,
} from '../../dispatcher/core/group-chat-orchestrator.js';

async function setupStore() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-group-orch-'));
  const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
  store.appendChatMessage({ threadId: 'gth_a', targetKind: 'team', targetId: 'team_t', senderRole: 'user', content: '初始问题' });
  store.replaceGroupMembers('gth_a', {
    members: [
      { memberKey: 'coord', agentId: 'lead_agent', roleId: 'r/lead', label: '小调', responsibility: '统筹与验收', isCoordinator: true },
      { memberKey: 'm_writer', agentId: 'writer_agent', roleId: 'r/writer', label: '小写', responsibility: '撰写方案' },
      { memberKey: 'm_rev', agentId: 'rev_agent', roleId: 'r/rev', label: '小审', responsibility: '审查质量' },
    ],
    policy: 'smart_host',
  });
  return { dir, store, cleanup: () => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) };
}

test('pure helpers: JSON extraction, mention routing, plan sanitization and topo batches', () => {
  assert.deepEqual(extractJsonObjectFromText('```json\n{"action":"direct","note":{"x":1}}\n```'), { action: 'direct', note: { x: 1 } });
  assert.deepEqual(extractJsonObjectFromText('前置说明 {"a":2} 后置'), { a: 2 });
  assert.equal(extractJsonObjectFromText('not json'), null);

  assert.equal(decideGroupRouting({ mentionMemberIds: ['m1'], coordinatorKey: 'coord', policy: 'smart_host' }), 'direct_mentions');
  assert.equal(decideGroupRouting({ mentionMemberIds: ['coord'], coordinatorKey: 'coord', policy: 'all_discuss' }), 'coordinator_loop');
  assert.equal(decideGroupRouting({ mentionMemberIds: [], coordinatorKey: 'coord', policy: 'all_discuss' }), 'all_discuss');
  assert.equal(decideGroupRouting({ mentionMemberIds: [], coordinatorKey: 'coord', policy: 'coordinator_only' }), 'coordinator_only');
  assert.equal(decideGroupRouting({ mentionMemberIds: [], coordinatorKey: 'coord', policy: 'smart_host' }), 'host_plan');

  const valid = new Set(['m_writer', 'm_rev']);
  const plan = parsePlanAssignments(
    {
      action: 'delegate',
      assignments: [
        { memberKey: 'm_writer', subTask: '写稿', expectedDeliverable: '稿子', dependsOn: ['m_rev', 'unknown'] },
        { memberKey: 'ghost', subTask: '不存在的人', dependsOn: [] },
        { memberKey: 'm_rev', subTask: '审稿', expectedDeliverable: '意见', dependsOn: ['m_writer'] },
      ],
    },
    valid,
  );
  assert.equal(plan.action, 'delegate');
  assert.equal(plan.assignments.length, 2);
  assert.deepEqual(plan.assignments[0]!.dependsOn, ['m_rev'], 'unknown dependency stripped, valid kept');
  const batches = topoBatches(plan.assignments);
  assert.deepEqual(batches, [['m_writer'], ['m_rev']]);

  const cycleBatches = topoBatches([
    { memberKey: 'a', subTask: 'a', expectedDeliverable: '', dependsOn: ['b'] },
    { memberKey: 'b', subTask: 'b', expectedDeliverable: '', dependsOn: ['a'] },
  ]);
  assert.deepEqual(cycleBatches.flat().sort(), ['a', 'b'], 'cycle terminates with all items placed');
});

test('direct_mentions runs ONLY mentioned member and writes its own chat bubble without coordinator summary', async () => {
  const { store, cleanup } = await setupStore();
  try {
    const calls: GroupRunMemberParams[] = [];
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        calls.push(p);
        return { taskRunId: `run_${p.member.memberKey}`, status: 'succeeded', summary: '成员独立回复' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_a', prompt: '@小写 只写一句', mentionMemberIds: ['m_writer'], mode: 'direct_mentions' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', maxReworkRounds: 1 });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.member.memberKey, 'm_writer');
    const done = store.getGroupTurn(turn.turnId)!;
    assert.equal(done.status, 'succeeded');
    const msgs = store.listChatMessages('gth_a', { limit: 50 }).filter((m) => m.senderRole === 'assistant');
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]!.senderLabel, '小写');
    assert.equal(msgs[0]!.content, '成员独立回复');
    assert.equal(msgs[0]!.metadata['speakerKind'], 'member');
  } finally {
    await cleanup();
  }
});

test('smart_host direct answer bypasses member execution and writes one coordinator bubble', async () => {
  const { store, cleanup } = await setupStore();
  try {
    const calls: GroupRunMemberParams[] = [];
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        calls.push(p);
        assert.equal(p.purpose, 'plan');
        return { taskRunId: 'run_plan', status: 'succeeded', summary: '{"action":"direct","directReply":"今天适合喝茶。"}' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_a', prompt: '闲聊一句', mode: 'host_plan' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', maxReworkRounds: 1 });
    assert.equal(calls.length, 1);
    const msgs = store.listChatMessages('gth_a', { limit: 50 }).filter((m) => m.senderRole === 'assistant');
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]!.content, '今天适合喝茶。');
    assert.equal(msgs[0]!.metadata['speakerKind'], 'coordinator');
  } finally {
    await cleanup();
  }
});

test('host_plan full delegate -> topo execute -> review reject -> rework -> summary writes progressive per-speaker bubbles', async () => {
  const { store, cleanup } = await setupStore();
  try {
    const calls: GroupRunMemberParams[] = [];
    let writerRuns = 0;
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        calls.push(p);
        if (p.purpose === 'plan') {
          return {
            taskRunId: 'run_plan',
            status: 'succeeded',
            summary: JSON.stringify({
              action: 'delegate',
              assignments: [
                { memberKey: 'm_rev', subTask: '审查方案', expectedDeliverable: '审查结论', dependsOn: ['m_writer'] },
                { memberKey: 'm_writer', subTask: '撰写方案', expectedDeliverable: '含测试用例的方案', dependsOn: [] },
              ],
            }),
          };
        }
        if (p.purpose === 'review') {
          return {
            taskRunId: 'run_rev',
            status: 'succeeded',
            summary: '{"verdicts":[{"memberKey":"m_writer","approved":false,"issues":"缺少边界用例","reworkHint":"补充异常分支用例"},{"memberKey":"m_rev","approved":true,"issues":"","reworkHint":""}]}',
          };
        }
        if (p.purpose === 'rework') {
          assert.ok(p.prompt.includes('缺少边界用例'), 'rework prompt must include review issues');
          return { taskRunId: 'run_rw', status: 'succeeded', summary: '方案V2（已含边界用例）' };
        }
        if (p.purpose === 'summary') {
          return { taskRunId: 'run_sum', status: 'succeeded', summary: '最终交付总结报告' };
        }
        if (p.member.memberKey === 'm_writer') {
          writerRuns += 1;
          return { taskRunId: `run_w${writerRuns}`, status: 'succeeded', summary: '方案V1初稿' };
        }
        return { taskRunId: 'run_r', status: 'succeeded', summary: '审稿意见OK' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_a', prompt: '做一个新功能方案', mode: 'host_plan' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', maxReworkRounds: 1 });

    assert.equal(store.getGroupTurn(turn.turnId)!.status, 'succeeded');
    assert.ok(store.getGroupTurn(turn.turnId)!.plan);
    assert.equal(writerRuns, 1, 'initial writer ran once (rework counted separately in purpose)');

    const msgs = store.listChatMessages('gth_a', { limit: 100 }).filter((m) => m.senderRole === 'assistant');
    const stages = msgs.map((m) => m.metadata['stage']);
    assert.deepEqual(stages, ['plan', 'reply', 'reply', 'review', 'rework', 'summary'], `unexpected stage order: ${JSON.stringify(stages)}`);
    // writer reply must come before reviewer reply because reviewer dependsOn writer
    assert.equal(msgs[1]!.senderLabel, '小写');
    assert.equal(msgs[1]!.content, '方案V1初稿');
    assert.equal(msgs[2]!.senderLabel, '小审');
    assert.equal(msgs[4]!.senderLabel, '小写');
    assert.equal(msgs[4]!.content, '方案V2（已含边界用例）');
    assert.equal(msgs[5]!.content, '最终交付总结报告');
    assert.equal(msgs[5]!.metadata['speakerKind'], 'coordinator');
  } finally {
    await cleanup();
  }
});

test('coordinator_loop (@coordinator) still delegates when model returns action=direct with valid assignments', async () => {
  const { store, cleanup } = await setupStore();
  try {
    const purposes: string[] = [];
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p: GroupRunMemberParams) => {
        purposes.push(`${p.purpose}:${p.member.memberKey}`);
        if (p.purpose === 'plan') {
          return { taskRunId: 'r_p', status: 'succeeded', summary: '{"action":"direct","directReply":"我直接答","assignments":[{"memberKey":"m_writer","subTask":"写一句诗","expectedDeliverable":"一句五言","dependsOn":[]}]}' };
        }
        if (p.purpose === 'summary') return { taskRunId: 'r_s', status: 'succeeded', summary: '汇总完成' };
        return { taskRunId: 'r_w', status: 'succeeded', summary: '春眠不觉晓' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_a', prompt: '@小调 安排小写写诗', mode: 'coordinator_loop' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', maxReworkRounds: 0 });
    assert.equal(store.getGroupTurn(turn.turnId)!.status, 'succeeded');
    assert.ok(purposes.includes('execute:m_writer'), `expected writer execution, got ${JSON.stringify(purposes)}`);
    assert.ok(purposes.includes('summary:coord'), `expected coordinator summary, got ${JSON.stringify(purposes)}`);
  } finally {
    await cleanup();
  }
});

test('cooperative cancel stops orchestration between stages and marks turn cancelled', async () => {
  const { store, cleanup } = await setupStore();
  try {
    let orchRef: GroupChatOrchestrator | null = null;
    const purposes: string[] = [];
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        purposes.push(p.purpose);
        if (p.purpose === 'plan') {
          setTimeout(() => orchRef?.cancelTurn(turn.turnId), 5);
          return { taskRunId: 'r', status: 'succeeded', summary: '{"action":"delegate","assignments":[{"memberKey":"m_writer","subTask":"x","expectedDeliverable":"y","dependsOn":[]}]}' };
        }
        await new Promise((r) => setTimeout(r, 30));
        return { taskRunId: 'r2', status: 'succeeded', summary: 'member work' };
      },
    });
    orchRef = orch;
    const turn = store.createGroupTurn({ threadId: 'gth_a', prompt: '任务', mode: 'host_plan' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', maxReworkRounds: 1 });
    assert.equal(store.getGroupTurn(turn.turnId)!.status, 'cancelled');
    assert.ok(!purposes.includes('summary'), 'summary must not run after cancel');
  } finally {
    await cleanup();
  }
});

import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';

test('1-member coordinator group self-delegates execution tasks and keeps taskRunId/status on bubbles', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-group-self-'));
  const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
  try {
    store.replaceGroupMembers('gth_one', {
      members: [{ memberKey: 'm1', agentId: 'kimi_code_assistant', roleId: 'general/kimi_code_writer', label: 'Kimi', isCoordinator: true }],
      policy: 'smart_host',
    });
    const calls: GroupRunMemberParams[] = [];
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        calls.push(p);
        if (p.purpose === 'plan') {
          assert.equal(p.prompt.includes('非协调者成员'), false, 'plan prompt must not forbid delegating to coordinator');
          return { taskRunId: null, status: 'succeeded', summary: '{"action":"delegate","assignments":[{"memberKey":"m1","subTask":"制作 match3.html","expectedDeliverable":"HTML 可直接运行","dependsOn":[]}]}' };
        }
        if (p.purpose === 'execute') return { taskRunId: 'run_exec_match3', status: 'succeeded', summary: '已写好 match3.html 并做语法检查' };
        if (p.purpose === 'review') return { taskRunId: null, status: 'succeeded', summary: '{"verdicts":[{"memberKey":"m1","approved":true,"issues":"","reworkHint":""}]}' };
        return { taskRunId: null, status: 'succeeded', summary: '三消游戏 match3.html 已完成，可直接打开游玩。' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_one', prompt: '帮我设计一款三消游戏 html', mentionMemberIds: [], mode: 'host_plan' });
    await orch.runTurn(turn.turnId, { targetId: 'team_1' });
    assert.equal(store.getGroupTurn(turn.turnId)!.status, 'succeeded');
    const execCalls = calls.filter((c) => c.purpose === 'execute');
    assert.equal(execCalls.length, 1, 'coordinator self-assignment must actually execute once');
    assert.equal(execCalls[0]!.member.memberKey, 'm1');
    const msgs = store.listChatMessages('gth_one', { limit: 50 }).filter((m) => m.senderRole === 'assistant');
    const memberBubble = msgs.find((m) => m.metadata['stage'] === 'reply');
    assert.ok(memberBubble, 'member execution bubble exists');
    assert.equal(memberBubble!.metadata['taskRunId'], 'run_exec_match3');
    assert.equal(memberBubble!.metadata['status'], 'succeeded');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('failed member execution marks group turn failed with error banner and honest summary prompt', async () => {
  const { store, cleanup } = await setupStore();
  try {
    let summaryPrompt = '';
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        if (p.purpose === 'plan') return { taskRunId: null, status: 'succeeded', summary: '{"action":"delegate","assignments":[{"memberKey":"m_writer","subTask":"写游戏","expectedDeliverable":"html","dependsOn":[]}]}' };
        if (p.purpose === 'execute') return { taskRunId: 'run_fail_1', status: 'timed_out', summary: 'Error: Task timed out' };
        if (p.purpose === 'summary') { summaryPrompt = p.prompt; return { taskRunId: null, status: 'succeeded', summary: '部分任务超时未完成。' }; }
        return { taskRunId: null, status: 'succeeded', summary: '{"verdicts":[{"memberKey":"m_writer","approved":false,"issues":"超时","reworkHint":"简化"}]}' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_a', prompt: '做三消游戏', mentionMemberIds: [], mode: 'host_plan' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', maxReworkRounds: 0 });
    assert.equal(store.getGroupTurn(turn.turnId)!.status, 'failed', 'timed_out member task must not yield succeeded turn');
    assert.ok(summaryPrompt.includes('timed_out'), 'summary prompt includes actual member execution status');
    const sysErr = store.listChatMessages('gth_a', { limit: 50 }).find((m) => m.senderRole === 'system');
    assert.ok(sysErr, 'failed turn writes a visible system error bubble');
  } finally {
    await cleanup();
  }
});

test('failed planning run aborts group turn with failed status instead of executing blindly', async () => {
  const { store, cleanup } = await setupStore();
  try {
    const purposes: string[] = [];
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        purposes.push(p.purpose);
        return { taskRunId: 'run_plan_fail', status: 'failed', summary: 'Error: model backend unavailable' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_a', prompt: '做个游戏', mentionMemberIds: [], mode: 'host_plan' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t' });
    assert.equal(store.getGroupTurn(turn.turnId)!.status, 'failed');
    assert.deepEqual(purposes, ['plan'], 'must not run execute/direct after plan failed');
  } finally {
    await cleanup();
  }
});

test('AgentTeamService routes plan/review/summary via completeText without tool worker side effects and reports executed taskRunId', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-team-complete-text-'));
  const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
  const dispatchedPrompts: string[] = [];
  const textPrompts: string[] = [];
  const textReplies = [
    '{"action":"delegate","assignments":[{"memberKey":"m1","subTask":"制作 match3.html","expectedDeliverable":"可直接运行","dependsOn":[]}]}',
    '{"verdicts":[{"memberKey":"m1","approved":true,"issues":"","reworkHint":""}]}',
    '三消游戏已做好，文件 match3.html 已生成并附文件卡。',
  ];
  const svc = new AgentTeamService({
    stateStore: store,
    completeText: async ({ prompt }: { prompt: string }) => {
      textPrompts.push(prompt);
      return textReplies.shift() ?? 'done';
    },
    dispatchTask: async (req: Record<string, unknown>) => {
      dispatchedPrompts.push(String((req as { task?: string }).task ?? ''));
      return { run_id: 'run_real_exec_1', status: 'succeeded', summary: 'match3.html 已生成' } as never;
    },
    getTaskAsync: async () => ({ run_id: 'run_real_exec_1', status: 'succeeded', summary: 'match3.html 已生成' }) as never,
    resolveAgentTarget: (id: string) => ({ roleId: 'general/kimi_code_writer', agentId: id }),
    defaultWorkspace: () => dir,
  } as unknown as ConstructorParameters<typeof AgentTeamService>[0]);
  try {
    svc.createTeam({
      teamId: 'team_cs1',
      name: '测试团队',
      coordinationMode: 'collaborative',
      leadAgentId: 'kimi_code_assistant',
      members: [{ memberId: 'm1', roleId: 'general/kimi_code_writer', agentId: 'kimi_code_assistant' } as never],
    });
    const started = svc.startGroupTurn({
      teamId: 'team_cs1',
      message: '帮我做一个三消游戏 html',
      members: [{ memberKey: 'm1', agentId: 'kimi_code_assistant', roleId: 'general/kimi_code_writer', label: 'Kimi', isCoordinator: true }],
    });
    for (let i = 0; i < 100; i++) {
      if (store.getGroupTurn(started.turnId)?.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(store.getGroupTurn(started.turnId)!.status, 'succeeded');
    assert.equal(dispatchedPrompts.length, 1, `only member execute should dispatch a tool worker task, got ${dispatchedPrompts.length}`);
    assert.ok(dispatchedPrompts[0]!.includes('制作 match3.html'));
    assert.equal(textPrompts.length, 3, 'plan + review + summary should go through pure text completion');
    const msgs = store.listChatMessages(started.threadId, { limit: 50 }).filter((m) => m.senderRole === 'assistant');
    const execBubble = msgs.find((m) => m.metadata['stage'] === 'reply' && m.metadata['speakerKind'] === 'member');
    assert.ok(execBubble, 'executed member bubble present');
    assert.equal(execBubble!.metadata['taskRunId'], 'run_real_exec_1');
    assert.equal(execBubble!.metadata['status'], 'succeeded');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('anti-promise guard converts unfulfilled directReply promises into real execute runs', async () => {
  for (const badReply of [
    '当前群里只有协调者本人。这个三消游戏可以直接由我在当前工作区制作：我会生成一个可独立运行的 HTML 文件。',
    '还没有。上一条只说明了制作计划，HTML 文件目前尚未生成。',
  ]) {
    const { store, cleanup } = await setupStore();
    try {
      const purposes: string[] = [];
      const orch = new GroupChatOrchestrator({
        stateStore: store,
        runMember: async (p) => {
          purposes.push(p.purpose);
          if (p.purpose === 'plan') {
            return { taskRunId: null, status: 'succeeded', summary: JSON.stringify({ action: 'direct', directReply: badReply }) };
          }
          return { taskRunId: 'run_real_from_promise', status: 'succeeded', summary: 'match3.html 已真实写入工作区' };
        },
      });
      const turn = store.createGroupTurn({ threadId: 'gth_a', prompt: '帮我做一个三消游戏 html', mentionMemberIds: [], mode: 'host_plan' });
      await orch.runTurn(turn.turnId, { targetId: 'team_t' });
      assert.ok(purposes.includes('execute'), `promise reply must trigger real execute, purposes=${JSON.stringify(purposes)}`);
      assert.equal(store.getGroupTurn(turn.turnId)!.status, 'succeeded');
      const replyBubble = store.listChatMessages('gth_a', { limit: 50 }).find((m) => m.metadata['stage'] === 'reply');
      assert.equal(replyBubble!.metadata['taskRunId'], 'run_real_from_promise');
      assert.equal(replyBubble!.content, 'match3.html 已真实写入工作区');
    } finally {
      await cleanup();
    }
  }
});

test('capability description directReply is NOT misclassified as a promise', async () => {
  const { store, cleanup } = await setupStore();
  try {
    const purposes: string[] = [];
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        purposes.push(p.purpose);
        return { taskRunId: null, status: 'succeeded', summary: '{"action":"direct","directReply":"我可以帮你回答常识、编写或修改代码、梳理方案，请直接告诉我需求。"}' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_a', prompt: '你们能做什么？', mentionMemberIds: [], mode: 'host_plan' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t' });
    assert.deepEqual(purposes, ['plan'], 'pure capability answer stays a direct answer without extra task');
  } finally {
    await cleanup();
  }
});
