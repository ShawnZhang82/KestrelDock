import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { GroupChatOrchestrator, type GroupRunMemberParams } from '../../dispatcher/core/group-chat-orchestrator.js';
import { writeSpecVersion, snapshotTargetVersion } from '../../dispatcher/core/group-artifact-store.js';

async function setup(opts?: { stage?: 'discussion' | 'delivery'; specText?: string }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-artflow-'));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
  store.appendChatMessage({ threadId: 'gth_a', targetKind: 'team', targetId: 'team_t', senderRole: 'user', content: 'hi' });
  store.replaceGroupMembers('gth_a', {
    members: [
      { memberKey: 'lead', agentId: 'general-assistant', roleId: 'general/researcher', label: '旺财', isCoordinator: true },
      { memberKey: 'm_kimi', agentId: 'kimi_code_assistant', roleId: 'general/kimi_code_writer', label: 'Kimi' },
      { memberKey: 'm_rev', agentId: 'rev_a', roleId: 'general/researcher', label: '远端G' },
    ],
    policy: 'all_discuss',
  });
  if (opts?.stage === 'discussion') {
    const s = writeSpecVersion(ws, opts.specText ?? '# 方案 v1\n标准 DAS 120ms', 1);
    store.setThreadArtifact('gth_a', { path: s.relPath, version: 1, stage: 'discussion', workspaceDir: ws });
  } else if (opts?.stage === 'delivery') {
    fs.writeFileSync(path.join(ws, 'tetris.html'), '<html>v2 DAS=120</html>');
    const s = snapshotTargetVersion(ws, 'tetris.html', 2);
    store.setThreadArtifact('gth_a', { path: s.relPath, version: 2, stage: 'delivery', workspaceDir: ws });
  }
  return { dir, ws, store, cleanup: () => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) };
}

test('fresh discussion summary produces versioned plan.md file card (not text-only)', async () => {
  const { ws, store, cleanup } = await setup();
  try {
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        if (p.purpose === 'discussion') return { taskRunId: null, status: 'succeeded', summary: '独立提案观点' };
        if (p.purpose === 'consensus') return { taskRunId: null, status: 'succeeded', summary: '{"consensusReached":false,"openIssues":"细节分歧","convergedPlan":"要点"}' };
        if (p.purpose === 'plan') return { taskRunId: null, status: 'succeeded', summary: '{"action":"direct","directReply":"# 定稿方案\\n\\n- 规则 7-bag\\n- 标准 DAS 120","assignments":[]}' };
        return { taskRunId: null, status: 'succeeded', summary: 'unexpected execute' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_a', prompt: '讨论如何设计俄罗斯方块方案', mentionMemberIds: [], mode: 'all_discuss' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', discussionRounds: 2, artifactWorkspaceDir: ws });

    const summary = store.listChatMessages('gth_a', { limit: 50 }).find((m) => m.metadata['stage'] === 'summary')!;
    assert.ok(summary, 'summary bubble exists');
    const files = (summary.metadata['files'] as Array<{ name: string; downloadUrl: string }>) ?? [];
    assert.equal(files.length, 1, 'summary bubble must carry spec file card');
    assert.equal(files[0]!.name, 'plan-v1.md');
    assert.equal(summary.metadata['artifactVersion'], 1);
    assert.equal(summary.metadata['artifactStage'], 'discussion');
    assert.equal(fs.readFileSync(path.join(ws, 'versions/plan-v1.md'), 'utf8'), summary.content);
    assert.equal(store.getThreadArtifact('gth_a')?.path, 'plan.md');
    assert.equal(store.getThreadArtifact('gth_a')?.version, 1);
    assert.equal(store.getThreadArtifact('gth_a')?.stage, 'discussion');
  } finally {
    store.close();
    await cleanup();
  }
});

test('direct_deliver with existing plan.md skips discussion and injects full spec text into executor', async () => {
  const tailMarker = 'UNIQUE_TAIL_CLAUSE_安全边界条款_XYZ_99';
  const spec = '# 定稿方案\n\nDAS 160ms\n\n' + '填充说明文字\n'.repeat(120) + `\n\n## 安全与边界\n${tailMarker}\n`;
  const { ws, store, cleanup } = await setup({ stage: 'discussion', specText: spec });
  try {
    let discussionCalls = 0;
    let execPrompt = '';
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p: GroupRunMemberParams) => {
        if (p.purpose === 'discussion') { discussionCalls += 1; return { taskRunId: null, status: 'succeeded', summary: '不应出现' }; }
        if (p.purpose === 'plan') {
          return { taskRunId: null, status: 'succeeded', summary: JSON.stringify({
            action: 'delegate', directReply: '按定稿方案生成 HTML', targetFileName: 'tetris.html',
            assignments: [{ memberKey: 'm_kimi', subTask: '按方案生成 tetris.html', expectedDeliverable: 'tetris.html', dependsOn: [] }],
          }) };
        }
        if (p.purpose === 'execute') {
          execPrompt = p.prompt;
          fs.writeFileSync(path.join(ws, 'tetris.html'), '<html>EXECUTED FROM FULL SPEC</html>');
          return { taskRunId: 'run_exec_art', status: 'succeeded', summary: '已生成 tetris.html' };
        }
        if (p.purpose === 'summary') return { taskRunId: null, status: 'succeeded', summary: '已按定稿方案生成可执行 HTML。' };
        return { taskRunId: null, status: 'succeeded', summary: 'x' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_a', prompt: '按方案生成可执行 HTML', mentionMemberIds: [], mode: 'all_discuss' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', artifactWorkspaceDir: ws });

    assert.equal(discussionCalls, 0, 'direct_deliver must not re-run discussion when plan.md exists');
    assert.ok(execPrompt.includes(tailMarker), 'executor receives FULL plan.md text including tail clause beyond 200 chars');
    const art = store.getThreadArtifact('gth_a');
    assert.equal(art?.path, 'tetris.html');
    assert.equal(art?.stage, 'delivery');
    assert.equal(art?.version, 2);
    assert.equal(fs.readFileSync(path.join(ws, 'versions/tetris-v2.html'), 'utf8'), '<html>EXECUTED FROM FULL SPEC</html>');
    const summary = store.listChatMessages('gth_a', { limit: 50 }).find((m) => m.metadata['stage'] === 'summary')!;
    const files = (summary.metadata['files'] as Array<{ name: string; downloadUrl: string }>) ?? [];
    assert.ok(files.length >= 1);
    assert.ok(files[0]!.downloadUrl.includes('artifact-file'), 'summary card points to versioned snapshot URL');
  } finally {
    store.close();
    await cleanup();
  }
});

test('spec artifact_crud injects full plan.md and writes revised full v2 while preserving unchanged clause', async () => {
  const tailClause = 'UNCHANGED_TAIL_保护条款_不得删除_77';
  const specV1 = '# 方案 v1\n\n- 标准档 DAS：120ms\n\n' + '其他章节说明\n'.repeat(80) + `\n\n${tailClause}\n`;
  const { ws, store, cleanup } = await setup({ stage: 'discussion', specText: specV1 });
  try {
    let discPrompts: string[] = [];
    let executeCalls = 0;
    let consensusCalls = 0;
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        if (p.purpose === 'discussion') {
          discPrompts.push(p.prompt);
          return { taskRunId: null, status: 'succeeded', summary: '建议仅将标准档 DAS 改为 115ms，其余不变' };
        }
        if (p.purpose === 'consensus') {
          consensusCalls += 1;
          return { taskRunId: null, status: 'succeeded', summary: consensusCalls === 1
            ? '{"consensusReached":false,"openIssues":"确认其余不变","convergedPlan":"DAS 改115"}'
            : '{"consensusReached":true,"openIssues":"","convergedPlan":"仅 DAS 115"}' };
        }
        if (p.purpose === 'plan') {
          const revised = specV1.replace('120ms', '115ms').replace('# 方案 v1', '# 方案 v2');
          return { taskRunId: null, status: 'succeeded', summary: JSON.stringify({ action: 'direct', directReply: revised, assignments: [] }) };
        }
        if (p.purpose === 'execute') { executeCalls += 1; return { taskRunId: null, status: 'succeeded', summary: 'no' }; }
        return { taskRunId: null, status: 'succeeded', summary: 'x' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_a', prompt: '把标准档 DAS 改成 115ms', mentionMemberIds: [], mode: 'all_discuss' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', discussionRounds: 2, artifactWorkspaceDir: ws });

    assert.ok(discPrompts.length >= 2, 'CRUD discussion rounds run');
    assert.ok(discPrompts[0]!.includes(tailClause), 'CRUD prompt injects full current spec text');
    assert.equal(executeCalls, 0, 'spec CRUD never spawns code execution');
    const next = fs.readFileSync(path.join(ws, 'plan.md'), 'utf8');
    assert.ok(next.includes('115ms') && next.includes(tailClause));
    assert.ok(fs.readFileSync(path.join(ws, 'versions/plan-v1.md'), 'utf8').includes('120ms'));
    assert.ok(fs.readFileSync(path.join(ws, 'versions/plan-v2.md'), 'utf8').includes('115ms'));
    assert.equal(store.getThreadArtifact('gth_a')?.version, 2);
  } finally {
    store.close();
    await cleanup();
  }
});

test('delivery artifact_crud edits target HTML in place without discussion and snapshots new version', async () => {
  const { ws, store, cleanup } = await setup({ stage: 'delivery' });
  try {
    let discussionCalls = 0;
    let execMemberKey = '';
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        if (p.purpose === 'discussion') { discussionCalls += 1; return { taskRunId: null, status: 'succeeded', summary: 'no' }; }
        if (p.purpose === 'execute') {
          execMemberKey = p.member.memberKey;
          fs.writeFileSync(path.join(ws, 'tetris.html'), '<html>v3 DAS=115</html>');
          return { taskRunId: 'run_edit_html', status: 'succeeded', summary: '已把标准档 DAS 改为 115 并通过自测' };
        }
        if (p.purpose === 'summary') return { taskRunId: null, status: 'succeeded', summary: '已更新标准档 DAS 为 115ms（v3）。' };
        return { taskRunId: null, status: 'succeeded', summary: 'unexpected plan' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_a', prompt: '把标准档 DAS 改成 115ms', mentionMemberIds: [], mode: 'all_discuss' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', artifactWorkspaceDir: ws });

    assert.equal(discussionCalls, 0, 'direct edit on delivery artifact skips discussion');
    assert.equal(execMemberKey, 'm_kimi', 'code writer member chosen as primary writer');
    assert.equal(fs.readFileSync(path.join(ws, 'versions/tetris-v2.html'), 'utf8'), '<html>v2 DAS=120</html>');
    assert.equal(fs.readFileSync(path.join(ws, 'versions/tetris-v3.html'), 'utf8'), '<html>v3 DAS=115</html>');
    assert.equal(store.getThreadArtifact('gth_a')?.version, 3);
    const summary = store.listChatMessages('gth_a', { limit: 50 }).find((m) => m.metadata['stage'] === 'summary')!;
    const files = (summary.metadata['files'] as Array<{ name: string }>) ?? [];
    assert.equal(files[0]?.name, 'tetris-v3.html');
  } finally {
    store.close();
    await cleanup();
  }
});

test('artifact_query answers from artifact without version bump and still attaches card', async () => {
  const { store, cleanup } = await setup({ stage: 'discussion', specText: '# 方案\n标准 DAS 120ms' });
  try {
    let nonSummaryCalls = 0;
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        if (p.purpose !== 'summary') { nonSummaryCalls += 1; return { taskRunId: null, status: 'succeeded', summary: 'x' }; }
        return { taskRunId: null, status: 'succeeded', summary: '当前标准档 DAS 是 120ms。' };
      },
    });
    const turn = store.createGroupTurn({ threadId: 'gth_a', prompt: '当前标准档 DAS 是多少？', mentionMemberIds: [], mode: 'all_discuss' });
    await orch.runTurn(turn.turnId, { targetId: 'team_t', artifactWorkspaceDir: (store.getThreadArtifact('gth_a')?.workspaceDir ?? '') });
    assert.equal(nonSummaryCalls, 0);
    assert.equal(store.getThreadArtifact('gth_a')?.version, 1);
    const summary = store.listChatMessages('gth_a', { limit: 50 }).find((m) => m.metadata['stage'] === 'summary')!;
    assert.equal(summary.content, '当前标准档 DAS 是 120ms。');
    assert.equal(((summary.metadata['files'] as unknown[]) ?? []).length, 1);
  } finally {
    store.close();
    await cleanup();
  }
});
