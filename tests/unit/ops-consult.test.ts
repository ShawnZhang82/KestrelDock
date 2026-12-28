import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OPS_ASSISTANT_AGENT_ID,
  OPS_ASSISTANT_ROLE_ID,
  OPS_CONSULT_EVENT,
  runOpsAssistantConsult,
} from '../../dispatcher/core/ops-consult.js';

test('runOpsAssistantConsult dispatches ops-assistant child in same chat thread and emits result event on completion', async () => {
  const dispatchCalls: Array<{ req: Record<string, unknown>; opts: Record<string, unknown> }> = [];
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  let polls = 0;

  const result = await runOpsAssistantConsult(
    {
      dispatchTask: async (req, opts) => {
        dispatchCalls.push({ req, opts: opts as unknown as Record<string, unknown> });
        return { run_id: 'run_ops_child_1' };
      },
      getTask: () => {
        polls += 1;
        return polls < 3
          ? { status: 'running', summary: null, resultJson: null, errorMessage: null }
          : { status: 'succeeded', summary: '## 节点状态\n全部在线', resultJson: null, errorMessage: null };
      },
      getParentTask: () => ({
        runId: 'run_parent_general',
        auditContext: {
          chatThreadId: 'chat_thread_123',
          tenantId: null,
          traceId: 'trace-abc',
          platformOperator: true,
        } as never,
      }),
      listThreadMessages: () => [
        { senderRole: 'user', content: '先聊了点别的' },
        { senderRole: 'assistant', senderLabel: 'general-assistant', content: '好的' },
      ],
      appendParentEvent: (type, payload) => { events.push({ type, payload }); },
      sleep: async () => {},
      maxWaitMs: 5000,
    },
    { question: '查看各节点在线状态' },
  );

  assert.equal(result.ok, true);
  assert.equal(result.answer, '## 节点状态\n全部在线');
  assert.equal(result.child_run_id, 'run_ops_child_1');
  assert.equal(dispatchCalls.length, 1);
  assert.equal(dispatchCalls[0]?.req['agent_id'], OPS_ASSISTANT_AGENT_ID);
  assert.equal(dispatchCalls[0]?.req['role'], OPS_ASSISTANT_ROLE_ID);
  const childPrompt = String(dispatchCalls[0]?.req['task']);
  assert.match(childPrompt, /先聊了点别的/);
  assert.match(childPrompt, /查看各节点在线状态/);
  const audit = dispatchCalls[0]?.opts['auditContext'] as Record<string, unknown>;
  assert.equal(audit['chatThreadId'], 'chat_thread_123');
  assert.equal(audit['parentRunId'], 'run_parent_general');
  assert.equal(audit['initiator'], 'system');
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, OPS_CONSULT_EVENT);
  assert.equal(events[0]?.payload['childRunId'], 'run_ops_child_1');
});

test('runOpsAssistantConsult handles invalid question and child failure/timeout without hanging', async () => {
  const empty = await runOpsAssistantConsult(
    {
      dispatchTask: async () => ({ run_id: 'x' }),
      getTask: () => null,
      getParentTask: () => ({ runId: 'p' }),
      listThreadMessages: () => [],
      appendParentEvent: () => {},
    },
    { question: '   ' },
  );
  assert.equal(empty.ok, false);
  assert.equal(empty.errorCode, 'invalid_question');

  const events: Array<Record<string, unknown>> = [];
  const failed = await runOpsAssistantConsult(
    {
      dispatchTask: async () => ({ run_id: 'child_fail' }),
      getTask: () => ({ status: 'failed', summary: null, resultJson: null, errorMessage: 'model timeout' }),
      getParentTask: () => ({ runId: 'p' }),
      listThreadMessages: () => [],
      appendParentEvent: (_t, p) => { events.push(p); },
      sleep: async () => {},
    },
    { question: '诊断' },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 'failed');
  assert.match(failed.answer, /model timeout/);
  assert.equal(events.length, 1);

  let timeoutTicks = 0;
  const timedOut = await runOpsAssistantConsult(
    {
      dispatchTask: async () => ({ run_id: 'child_stuck' }),
      getTask: () => ({ status: 'running', summary: null, resultJson: null, errorMessage: null }),
      getParentTask: () => ({ runId: 'p' }),
      listThreadMessages: () => [],
      appendParentEvent: () => { timeoutTicks += 1; },
      sleep: async () => { await new Promise((r) => setTimeout(r, 15)); },
      maxWaitMs: 30,
    },
    { question: '慢查询' },
  );
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.status, 'timeout');
  assert.equal(timeoutTicks, 0, 'non-terminal timeout must not emit misleading consult completion event');
});
