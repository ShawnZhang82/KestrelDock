import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { GroupChatOrchestrator } from '../../dispatcher/core/group-chat-orchestrator.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { TaskExecutionEngine } from '../../dispatcher/core/dispatcher/task-execution-engine.js';
import type { AgentDefinition } from '../../dispatcher/core/agent-registry.js';

function withTmp(fn: (tmp: string) => Promise<void> | void): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-chat-labels-'));
  return Promise.resolve(fn(tmp)).finally(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
}

test('single chat assistant message persists nickname senderLabel and avatar metadata', () =>
  withTmp(async (tmp) => {
    const store = new StateStore(path.join(tmp, 'state.db'), path.join(tmp, 'runs'));
    const svc = new AgentTeamService({
      stateStore: store,
      dispatchTask: async () => ({
        run_id: 'run_nick_1',
        status: 'succeeded',
        summary: '你好，我是小 A',
        result: { answer: '你好，我是小 A' },
      } as never),
      getTaskAsync: async () => null,
      resolveAgentTarget: (targetId) => ({
        roleId: 'general/researcher',
        agentId: targetId,
        displayName: '小 A',
        avatar: '🦊',
        chatExposure: 'assistant',
        delegationEnabled: false,
      }),
      defaultWorkspace: () => tmp,
    });

    const res = await svc.sendChatMessage({
      targetKind: 'agent',
      targetId: 'helper_x',
      message: '打个招呼',
      workspace: tmp,
    });
    assert.equal(res.assistantMessage.senderLabel, '小 A');
    assert.equal(res.assistantMessage.metadata?.['agentId'], 'helper_x');
    assert.equal(res.assistantMessage.metadata?.['senderAvatar'], '🦊');
    store.close?.();
  }));

test('group writeBubble attaches member agentId to message metadata when resolvable', () => {
  const appended: Array<Record<string, unknown>> = [];
  const orch = Object.create(GroupChatOrchestrator.prototype) as GroupChatOrchestrator;
  (orch as unknown as Record<string, unknown>)['deps'] = {
    stateStore: {
      getGroupConfig: () => ({
        members: [
          { memberKey: 'm1', label: '成员一号', agentId: 'agent_m1' },
          { memberKey: 'm2', label: '无绑定成员', agentId: null },
        ],
      }),
      appendChatMessage: (input: Record<string, unknown>) => {
        appended.push(input);
        return input;
      },
    },
  };
  (orch as unknown as { writeBubble: (...args: unknown[]) => void }).writeBubble(
    'th_1', 'team_1', 'gt_1', 'member', '成员一号', 'm1', 'reply', '内容', {},
  );
  (orch as unknown as { writeBubble: (...args: unknown[]) => void }).writeBubble(
    'th_1', 'team_1', 'gt_1', 'member', '无绑定成员', 'm2', 'reply', '内容2', {},
  );
  assert.equal((appended[0]?.metadata as Record<string, unknown>)['agentId'], 'agent_m1');
  assert.equal('agentId' in (appended[1]?.metadata as Record<string, unknown>), false);
});

test('remote dispatch payload injects custom Agent Soul before profile overlay and skips when blank', () => {
  const engine = Object.create(TaskExecutionEngine.prototype) as TaskExecutionEngine;
  (engine as unknown as Record<string, unknown>)['nodeFederation'] = {
    getNode: () => ({ id: 'node_2', enabled: true, default_workspace: '' }),
    assertRoleAllowedOnNode: () => {},
  };
  const baseAgent = {
    id: 'remote_helper',
    version: '1.0.0',
    owner: 'local',
    role: 'general/researcher',
    enabled: true,
    description: '',
    compatibility: { platforms: [], architectures: [] },
    persona_overlay: '回答简洁',
  } as unknown as AgentDefinition;

  const run = (agent: AgentDefinition) =>
    (engine as unknown as {
      prepareRemoteDispatch: (...args: unknown[]) => { remotePayload: Record<string, unknown> };
    }).prepareRemoteDispatch('node_2', { task: '用户问题' }, undefined, undefined, undefined, agent, undefined).remotePayload;

  const withSoul = run({ ...baseAgent, soul: '你是星际飞船大副，称呼自己为大副。' }).task as string;
  assert.ok(withSoul.includes('## Agent Soul'), 'custom soul section present');
  assert.ok(withSoul.includes('你是星际飞船大副，称呼自己为大副。'));
  assert.ok(withSoul.indexOf('## Agent Soul') < withSoul.indexOf('## Agent Profile:'), 'soul precedes profile overlay');
  assert.ok(withSoul.endsWith('### User Request\n用户问题'));

  const withoutSoul = run(baseAgent).task as string;
  assert.ok(!withoutSoul.includes('## Agent Soul'), 'no soul block when custom soul is blank');
  assert.ok(withoutSoul.includes('## Agent Profile:'));
});
