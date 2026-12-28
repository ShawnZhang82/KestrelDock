import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { ScheduledTaskView } from '../../dispatcher/core/agent-scheduler.js';

test('sendChatMessage renders short general handoff plus separate ops-assistant bubbles in the same thread', async () => {
  const writes: Array<Record<string, unknown>> = [];
  const stateStore = {
    listRecentChatMessages: () => [],
    appendChatMessage: (input: Record<string, unknown>) => {
      writes.push(input);
      return { id: writes.length, ...input };
    },
    getEvents: (runId: string) => {
      if (runId === 'run_parent_1') {
        return [
          {
            eventType: 'ops_assistant_consulted',
            payload: {
              childRunId: 'run_child_ops_1',
              status: 'succeeded',
              summary: '## 节点在线\n6/7 在线，allen-laptop 离线',
              question: '各节点在线吗',
            },
          },
          { eventType: 'workflow_invoked', payload: { workflowRunId: 'wfr_child_1', workflowId: 'ops.node-remediate' } },
        ];
      }
      return [{ eventType: 'workflow_invoked', payload: { workflowRunId: 'wfr_child_1' } }];
    },
    listChildTasks: () => [
      { runId: 'run_child_ops_1', role: 'ops/operator', status: 'succeeded', summary: 'done', requestJson: JSON.stringify({ agent_id: 'ops-assistant' }) },
    ],
    isChatThreadDeleted: () => false,
  } as unknown as StateStore;

  const service = new AgentTeamService({
    stateStore,
    resolveAgentTarget: (targetId: string) => ({ roleId: 'general/researcher', agentId: targetId, chatExposure: 'assistant' }),
    dispatchTask: async () => ({
      run_id: 'run_parent_1',
      role: 'general/researcher',
      status: 'succeeded',
      result: { summary: '模型原本啰嗦的复述不应展示' },
      summary: '模型原本啰嗦的复述不应展示',
    } as ScheduledTaskView),
    getTaskAsync: async () => null,
    getWorkflowRunSummaryForAgent: async ({ runId }) => ({
      ok: true,
      run_id: runId,
      workflow_id: 'ops.node-remediate',
      status: 'awaiting_approval',
      awaiting_approval_stage: 'human_gate',
    }),
    defaultWorkspace: () => process.cwd(),
  });

  await service.sendChatMessage({ targetKind: 'agent', targetId: 'general-assistant', message: '查一下在线节点' });

  const assistantWrites = writes.filter((w) => w['senderRole'] === 'assistant');
  assert.equal(assistantWrites.length, 2);
  assert.equal(assistantWrites[0]?.['targetId'], 'general-assistant');
  assert.equal(assistantWrites[0]?.['content'], '已请运维管家协助处理，运维管家的回复如下：');
  assert.equal((assistantWrites[0]?.['metadata'] as Record<string, unknown>)['opsConsulted'], true);

  const opsBubble = assistantWrites[1]!;
  assert.equal(opsBubble['threadId'], (assistantWrites[0] as Record<string, unknown>)['threadId']);
  assert.equal(opsBubble['targetId'], 'ops-assistant');
  assert.equal(opsBubble['senderLabel'], 'ops-assistant');
  assert.equal(opsBubble['content'], '## 节点在线\n6/7 在线，allen-laptop 离线');
  const linked = (opsBubble['metadata'] as { linkedWorkflows?: Array<{ runId: string; status: string }> }).linkedWorkflows ?? [];
  assert.equal(linked.length, 1);
  assert.equal(linked[0]?.runId, 'wfr_child_1');
  assert.equal(linked[0]?.status, 'awaiting_approval');
});

test('listChatThreads keeps thread targetId from first user message even after ops-assistant bubble', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-thread-target-'));
  try {
    const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
    const base = { threadId: 'chat_fixed_target', targetKind: 'agent' as const, targetId: 'general-assistant' };
    store.appendChatMessage({ ...base, title: '查一下节点状态', senderRole: 'user', content: '查一下节点状态' });
    store.appendChatMessage({ ...base, senderRole: 'assistant', senderLabel: 'general-assistant', content: '已转交' });
    store.appendChatMessage({
      threadId: 'chat_fixed_target',
      targetKind: 'agent',
      targetId: 'ops-assistant',
      senderRole: 'assistant',
      senderLabel: 'ops-assistant',
      content: '节点全部在线',
    });
    const threads = store.listChatThreads(undefined, 10);
    assert.equal(threads.length, 1);
    assert.equal(threads[0]?.targetId, 'general-assistant');
    assert.equal(threads[0]?.targetKind, 'agent');
    assert.equal(threads[0]?.title, '查一下节点状态');
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
