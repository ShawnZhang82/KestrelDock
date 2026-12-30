import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import vm from 'node:vm';

function loadModel() {
  const file = path.resolve(process.cwd(), 'web/src/features/chat/group-chat-model.ts');
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: file,
  }).outputText;
  const mod = { exports: {} as Record<string, any> };
  vm.runInNewContext(`(function(exports, module){${js}\n})(exports, module);`, { exports: mod.exports, module: mod });
  return mod.exports;
}

const m = loadModel();

test('group policy labels and stage badges map cleanly in zh/en', () => {
  assert.equal(m.groupPolicyLabel('smart_host', true), '智能主持（调度自动分流）');
  assert.equal(m.groupPolicyLabel('all_discuss', true), '全员讨论后总结');
  assert.equal(m.groupPolicyLabel('coordinator_only', true), '仅调度员回答');
  assert.equal(m.groupStageBadgeLabel('plan', 'coordinator', true), '调度分派');
  assert.equal(m.groupStageBadgeLabel('review', 'coordinator', true), '验收结果');
  assert.equal(m.groupStageBadgeLabel('rework', 'member', true), '返工修订');
  assert.equal(m.groupStageBadgeLabel('summary', 'coordinator', true), '调度总结');
  assert.equal(m.groupStageBadgeLabel('reply', 'member', true), null);
  assert.equal(m.groupStageBadgeLabel('reply', 'coordinator', true), '调度员回复');
  assert.equal(m.groupStageBadgeLabel('reply', 'member', true, 1), '第 1 轮提案');
  assert.equal(m.groupStageBadgeLabel('discuss', 'member', true, 2), '第 2 轮互评');
  assert.equal(m.groupTurnStageLabel('discussing', true), '多轮讨论中');
  assert.equal(m.groupTurnStageLabel('consensus_checking', true), '共识确认中');
});

test('collectGroupMentionIds matches exact @labels without partial label collision', () => {
  const members = [
    { memberKey: 'k1', label: '小审' },
    { memberKey: 'k2', label: '小审Plus' },
  ];
  assert.deepEqual([...m.collectGroupMentionIds('@小审 看一下这个', members)], ['k1']);
  assert.deepEqual([...m.collectGroupMentionIds('@小审Plus @小写 一起来', [...members, { memberKey: 'k3', label: '小写' }])].sort(), ['k2', 'k3']);
  assert.deepEqual([...m.collectGroupMentionIds('没有点名任何人', members)], []);
});

test('previewGroupMembersFromTeam snapshots team members with coordinator from lead and color is deterministic', () => {
  const members = m.previewGroupMembersFromTeam({
    id: 't1',
    name: '测试团',
    members: [
      { memberId: 'a1', roleId: 'r/a', agentId: 'agent_a', label: '成员A' },
      { memberId: 'a2', roleId: 'r/b', agentId: 'agent_b', label: '成员B', responsibility: '审查' },
    ],
    leadAgentId: 'agent_b',
  });
  assert.equal(members.length, 2);
  assert.equal(members.find((x: any) => x.isCoordinator).label, '成员B');
  assert.equal(m.membersHasCoordinator(members), true);
  assert.equal(m.groupMemberColor('abc'), m.groupMemberColor('abc'));
});

test('formatGroupFailureMessage maps common failures to readable hints and keeps original detail', () => {
  const roleErr = m.formatGroupFailureMessage('本轮群聊执行失败：The supplied role does not match the selected Agent canonical Role', true);
  assert.ok(roleErr.includes('成员绑定的 Agent 与成员角色配置不一致'));
  assert.ok(roleErr.includes('原始错误：The supplied role does not match'));
  assert.ok(m.formatGroupFailureMessage('worker timed out', true).includes('超时'));
  assert.ok(m.formatGroupFailureMessage('', true).includes('请重试'));
  assert.equal(m.formatGroupFailureMessage('boom', false), 'Group turn failed: boom');
});

test('shouldSyncSettledGroupTurn syncs fast-failed turns once and skips running/duplicate turns', () => {
  const failedTurn = { turnId: 'g1', status: 'failed', stage: 'failed' };
  assert.equal(m.shouldSyncSettledGroupTurn({ members: [], policy: 'smart_host', activeTurn: { turnId: 'g1', status: 'running' }, latestTurn: failedTurn }, null), null);
  const key = m.shouldSyncSettledGroupTurn({ members: [], policy: 'smart_host', activeTurn: null, latestTurn: failedTurn }, null);
  assert.equal(key, 'g1:failed:failed');
  assert.equal(m.shouldSyncSettledGroupTurn({ members: [], policy: 'smart_host', activeTurn: null, latestTurn: failedTurn }, key), null);
  const okTurn = { turnId: 'g2', status: 'succeeded', stage: 'done' };
  assert.ok(m.shouldSyncSettledGroupTurn({ members: [], policy: 'smart_host', activeTurn: null, latestTurn: okTurn }, key));
});

test('Group UI wiring guards: composer group mention, bubble badges, App async group send', () => {
  const root = process.cwd();
  const comp = fs.readFileSync(path.join(root, 'web/src/features/chat/OmniComposer.tsx'), 'utf8');
  assert.ok(comp.includes('groupMembers'));
  assert.ok(comp.includes("'group_member'"));
  assert.ok(comp.includes('collectGroupMentionIds'));

  const stage = fs.readFileSync(path.join(root, 'web/src/components/ConversationStage.tsx'), 'utf8');
  assert.ok(stage.includes('groupStageBadgeLabel'));
  assert.ok(stage.includes('topSlot'));

  const app = fs.readFileSync(path.join(root, 'web/src/App.tsx'), 'utf8');
  assert.ok(app.includes('api.sendGroupMessage'));
  assert.ok(app.includes('useGroupChatController'));
});

test('groupTurnStageLabel renders readable Chinese/English labels for turn stages', () => {
  const m = loadModel();
  assert.equal(m.groupTurnStageLabel('planning', true), '规划分工中');
  assert.equal(m.groupTurnStageLabel('executing', true), '成员执行中');
  assert.equal(m.groupTurnStageLabel('reviewing', true), '调度验收中');
  assert.equal(m.groupTurnStageLabel('summarizing', true), '汇总交付中');
  assert.equal(m.groupTurnStageLabel(undefined, true), '执行中');
  assert.equal(m.groupTurnStageLabel('executing', false), 'Executing');
});
