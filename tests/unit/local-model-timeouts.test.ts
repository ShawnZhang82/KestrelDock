import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computeTaskTimeoutSeconds,
  resolveLocalModelTimeoutMultiplier,
} from '../../dispatcher/core/timeout-policy.js';
import { createRuntimeDelegationHook } from '../../dispatcher/core/dispatcher/delegation-runtime.js';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { StateStore } from '../../dispatcher/core/state-store.js';

test('computeTaskTimeoutSeconds extends defaults for local model backends only and respects explicit override', () => {
  assert.equal(computeTaskTimeoutSeconds({ roleTimeoutSeconds: 300, backendIsLocal: true, adapterKind: 'model' }), 600);
  assert.equal(computeTaskTimeoutSeconds({ roleTimeoutSeconds: 900, backendIsLocal: true, adapterKind: 'model' }), 1800);
  assert.equal(computeTaskTimeoutSeconds({ roleTimeoutSeconds: 240, backendIsLocal: true, adapterKind: 'model' }), 480);
  assert.equal(computeTaskTimeoutSeconds({ roleTimeoutSeconds: 2400, backendIsLocal: true, adapterKind: 'model' }), 3600);
  assert.equal(computeTaskTimeoutSeconds({ roleTimeoutSeconds: 300, backendIsLocal: false, adapterKind: 'model' }), 300);
  assert.equal(computeTaskTimeoutSeconds({ roleTimeoutSeconds: 600, backendIsLocal: true, adapterKind: 'tool' }), 600);
  assert.equal(computeTaskTimeoutSeconds({ roleTimeoutSeconds: 300, requestedTimeoutSeconds: 45, backendIsLocal: true, adapterKind: 'model' }), 45);
  assert.equal(computeTaskTimeoutSeconds({ roleTimeoutSeconds: 300, backendIsLocal: true, adapterKind: 'model', multiplier: 1.5 }), 450);
  assert.equal(resolveLocalModelTimeoutMultiplier('bogus'), 2);
  assert.equal(resolveLocalModelTimeoutMultiplier('3'), 3);
  assert.equal(resolveLocalModelTimeoutMultiplier('99'), 4);
});

test('delegation hook waits for running child task to reach terminal instead of returning ok=false running', async () => {
  let polls = 0;
  const { hook } = createRuntimeDelegationHook({
    runId: 'parent_run',
    agentRegistry: { getAgent: () => null, listAgents: () => [] },
    roleRegistry: { resolve: () => null } as never,
    stateStore: { getTask: () => ({ timeoutSeconds: 300 }), listChildTasks: () => [] } as never,
    mode: 'team_members',
    parentDataPolicy: 'local_only',
    subagentPolicy: 'auto_all',
    delegateChildTaskFn: async () => ({
      decision: 'approved' as const,
      issues: [],
      child_task: { run_id: 'child_slow', status: 'running', summary: null, result: null },
    }) as never,
    getTaskViewAsync: async () => {
      polls += 1;
      return { run_id: 'child_slow', status: polls >= 3 ? 'succeeded' : 'running', summary: 'local model finished!', result: { ok: 1 } } as never;
    },
    childPollIntervalMs: 5,
  } as never);
  const res = await hook.delegateSubtask({ role: 'coding/writer', task: 'write match3.html', waitSeconds: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'succeeded');
  assert.equal(res.summary, 'local model finished!');
  assert.ok(polls >= 3);
});

test('delegation hook cancels and reports timed_out child when budget expires instead of leaking running orphan', async () => {
  let cancelledId: string | null = null;
  const { hook } = createRuntimeDelegationHook({
    runId: 'parent_run',
    agentRegistry: { getAgent: () => null, listAgents: () => [] },
    roleRegistry: { resolve: () => null } as never,
    stateStore: { getTask: () => ({ timeoutSeconds: 300 }), listChildTasks: () => [] } as never,
    mode: 'team_members',
    parentDataPolicy: 'local_only',
    subagentPolicy: 'auto_all',
    delegateChildTaskFn: async () => ({
      decision: 'approved' as const,
      issues: [],
      child_task: { run_id: 'child_stuck', status: 'running', summary: null, result: null },
    }) as never,
    getTaskViewAsync: async () => ({ run_id: 'child_stuck', status: 'running', summary: null, result: null }) as never,
    cancelTask: async (id: string) => { cancelledId = id; },
    childPollIntervalMs: 5,
    childMaxWaitMsOverride: 30,
  } as never);
  const res = await hook.delegateSubtask({ role: 'coding/writer', task: 'stuck child', waitSeconds: 1 });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'timed_out');
  assert.equal(cancelledId, 'child_stuck');
});

test('group member polling waits for slow local-model task budget while single-chat async handoff stays intact', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-grp-slow-poll-'));
  const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
  const start = Date.now();
  try {
    let taskPolls = 0;
    const svc = new AgentTeamService({
      stateStore: store,
      memberPollTimeoutMs: 30,
      completeText: async ({ prompt }) => {
        if (prompt.includes('严格只输出')) return '{"action":"delegate","assignments":[{"memberKey":"m1","subTask":"写三消","expectedDeliverable":"html","dependsOn":[]}]}';
        if (prompt.includes('调度验收')) return '{"verdicts":[{"memberKey":"m1","approved":true}]}';
        return '总结：match3.html 已完成交付。';
      },
      dispatchTask: async () => ({ run_id: 'grp_slow_1', role: 'general/kimi_code_writer', status: 'running', timeout_seconds: 120 } as never),
      getTaskAsync: async () => {
        taskPolls += 1;
        const done = taskPolls >= 3;
        return { run_id: 'grp_slow_1', role: 'general/kimi_code_writer', status: done ? 'succeeded' : 'running', summary: done ? '真实写完 match3.html（本地慢模型跑完了）' : null } as never;
      },
      resolveAgentTarget: (id) => ({ roleId: 'general/kimi_code_writer', agentId: id }),
      defaultWorkspace: () => dir,
    });
    svc.createTeam({
      teamId: 'team_slow_lm',
      name: '慢本地模型团队',
      leadAgentId: 'kimi_code_assistant',
      members: [{ memberId: 'm1', roleId: 'general/kimi_code_writer', agentId: 'kimi_code_assistant' } as never],
    });
    const st = svc.startGroupTurn({
      teamId: 'team_slow_lm',
      message: '写三消游戏',
      members: [{ memberKey: 'm1', agentId: 'kimi_code_assistant', roleId: 'general/kimi_code_writer', label: 'Kimi', isCoordinator: true }],
    });
    for (let i = 0; i < 600; i++) {
      if (store.getGroupTurn(st.turnId)?.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(Date.now() - start >= 60, 'group turn genuinely waited past 30ms memberPollTimeoutMs for slow local task');
    assert.equal(store.getGroupTurn(st.turnId)!.status, 'succeeded');
    const msgs = store.listChatMessages(st.threadId, { limit: 50 });
    assert.ok(msgs.some((m) => m.content.includes('本地慢模型跑完了')), 'completed local task summary propagated into group');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
