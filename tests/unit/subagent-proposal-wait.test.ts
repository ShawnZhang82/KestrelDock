import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SubagentProposalService,
  computeSubagentRunTimeoutMs,
} from '../../dispatcher/core/subagent-proposal-service.js';
import type { SubagentProposalItem, SubagentProposalRecord } from '../../dispatcher/core/store/subagent-proposal-repository.js';

function makeFakeStore() {
  const proposals = new Map<string, SubagentProposalRecord>();
  const tasks = new Map<string, any>();
  const messages: any[] = [];
  let seq = 0;

  const store = {
    tasks,
    messages,
    setTask(runId: string, script: Array<{ status: string; summary?: string | null }>) {
      tasks.set(runId, { runId, _script: [...script], status: script[0]?.status ?? 'running', summary: script[0]?.summary ?? null, maxRetries: 1, timeoutSeconds: 300 });
    },
    getTask(runId: string) {
      const t = tasks.get(runId);
      if (!t) return null;
      if (t._script.length > 1) t._script.shift();
      const head = t._script[0];
      return { ...t, status: head.status, summary: head.summary ?? t.summary ?? null };
    },
    createSubagentProposal(input: any): SubagentProposalRecord {
      seq += 1;
      const rec: SubagentProposalRecord = {
        proposalId: input.proposalId,
        threadId: input.threadId ?? null,
        parentRunId: input.parentRunId,
        parentAgentId: input.parentAgentId ?? null,
        parentRole: input.parentRole,
        tenantId: input.tenantId ?? null,
        status: 'pending',
        decision: null,
        policy: input.policy,
        reason: input.reason,
        items: input.items,
        originalRequest: input.originalRequest,
        parentSummary: null,
        workspace: input.workspace ?? null,
        originMessageId: 1,
        synthesisRunId: null,
        error: null,
        createdAt: new Date().toISOString(),
        decidedAt: null,
        finishedAt: null,
        ownerPid: null,
        selectionMode: input.selectionMode === 'single' ? 'single' : 'multi',
      };
      proposals.set(input.proposalId, rec);
      return rec;
    },
    getSubagentProposal(id: string) { return proposals.get(id) ?? null; },
    listSubagentProposals(opts: any = {}) {
      return Array.from(proposals.values()).filter((p) =>
        (opts.threadId === undefined || p.threadId === opts.threadId) &&
        (opts.parentRunId === undefined || p.parentRunId === opts.parentRunId) &&
        (opts.status === undefined || p.status === opts.status),
      );
    },
    claimSubagentProposalDecision(id: string, decision: any) {
      const p = proposals.get(id);
      if (!p) return { ok: false as const, code: 'not_found' as const };
      if (p.status !== 'pending') return { ok: false as const, code: 'already_decided' as const };
      p.decision = decision;
      p.status = decision === 'cancel' ? 'cancelled' : 'running';
      if (p.status === 'cancelled') p.finishedAt = new Date().toISOString();
      return { ok: true as const, proposal: { ...p } };
    },
    setSubagentProposalParentSummary() {},
    updateSubagentProposalProgress(id: string, patch: any) {
      const p = proposals.get(id);
      if (!p) return;
      if (patch.items) p.items = patch.items;
      if (patch.synthesisRunId !== undefined) p.synthesisRunId = patch.synthesisRunId;
    },
    finishSubagentProposal(id: string, status: 'completed' | 'failed', error?: string | null) {
      const p = proposals.get(id);
      if (!p) return;
      p.status = status;
      p.error = error ?? null;
      p.finishedAt = new Date().toISOString();
    },
    appendChatMessage(input: any) {
      messages.push(input);
      return { id: messages.length, ...input };
    },
    markSubagentInstanceUsed() {},
  };
  return store;
}

test('computeSubagentRunTimeoutMs budgets for maxRetries attempts plus margin, not single attempt', () => {
  assert.ok(computeSubagentRunTimeoutMs({ timeoutSeconds: 300, maxRetries: 1 }) >= 690_000);
  assert.ok(computeSubagentRunTimeoutMs({ timeoutSeconds: 60, maxRetries: 0 }) >= 120_000);
});

test('proposal pipeline waits through retry_wait until child reaches real terminal result before synthesizing', async () => {
  const store = makeFakeStore();
  store.setTask('child_1', [
    { status: 'queued' },
    { status: 'running' },
    { status: 'validating' },
    { status: 'retry_wait' },
    { status: 'retry_wait' },
    { status: 'running' },
    { status: 'succeeded', summary: 'attempt2 final summary' },
  ]);
  store.setTask('synth_1', [{ status: 'succeeded', summary: 'synthesized ok' }]);

  const order: string[] = [];
  const synthPrompts: string[] = [];
  const service = new SubagentProposalService({
    stateStore: store as never,
    roleRegistry: { resolve: () => ({ timeout_seconds: 300 }) } as never,
    dispatchTask: async (req: any) => {
      if (req.task.includes('[SubagentSynthesis]')) {
        order.push('synth');
        synthPrompts.push(req.task);
        return { run_id: 'synth_1', status: 'running' };
      }
      order.push('child');
      return { run_id: 'child_1', status: 'running' };
    },
  });

  const item: SubagentProposalItem = { itemId: 'it1', kind: 'agent', agentId: 'builtin:coding/reviewer', instanceId: null, role: 'coding/reviewer', label: 'reviewer', task: 'child task A', runId: null };
  store.createSubagentProposal({ proposalId: 'sp_wait1', threadId: 'chat_w1', parentRunId: 'run_p', parentRole: 'general/researcher', policy: 'auto_review', reason: 'r', items: [item], originalRequest: 'orig' });
  await service.decide('sp_wait1', 'approve');
  await service.waitForIdle('sp_wait1', 15_000);

  const done = service.getById('sp_wait1');
  assert.equal(done?.status, 'completed');
  assert.deepEqual(order, ['child', 'synth'], 'synthesis must only start after child finishes');
  assert.ok(synthPrompts[0]?.includes('attempt2 final summary'), 'synthesis must receive final attempt2 result');
  assert.ok(synthPrompts[0]?.includes('status=succeeded'));
  assert.equal(done?.items[0]?.run_status, 'succeeded');
});

test('hung child past extended timeout gets cancelled and never leaves non-terminal item on completed proposal', async () => {
  const store = makeFakeStore();
  store.setTask('hung_child', [{ status: 'running' }]);
  store.setTask('synth_hung', [{ status: 'succeeded', summary: 'partial synthesis ok' }]);
  const cancelledIds: string[] = [];
  const synthPrompts: string[] = [];

  const service = new SubagentProposalService({
    stateStore: store as never,
    roleRegistry: { resolve: () => ({ timeout_seconds: 300 }) } as never,
    runTimeoutMs: (t) => (t?.runId === 'hung_child' ? 900 : 10_000),
    cancelTask: async (runId: string) => {
      cancelledIds.push(runId);
      const t = store.tasks.get(runId);
      if (t) { t._script = [{ status: 'cancelled' }]; t.status = 'cancelled'; }
    },
    dispatchTask: async (req: any) => {
      if (req.task.includes('[SubagentSynthesis]')) {
        synthPrompts.push(req.task);
        return { run_id: 'synth_hung', status: 'running' };
      }
      return { run_id: 'hung_child', status: 'running' };
    },
  });

  const item: SubagentProposalItem = { itemId: 'it_hung', kind: 'agent', agentId: 'a', instanceId: null, role: 'r', label: 'hung one', task: 'hang forever task', runId: null };
  store.createSubagentProposal({ proposalId: 'sp_hung', threadId: 'chat_hung', parentRunId: 'run_h', parentRole: 'general/researcher', policy: 'auto_review', reason: 'r', items: [item], originalRequest: 'orig' });
  await service.decide('sp_hung', 'approve');
  await service.waitForIdle('sp_hung', 15_000);

  const done = service.getById('sp_hung');
  assert.deepEqual(cancelledIds, ['hung_child'], 'hung background child must be cancelled, not left burning tokens');
  assert.equal(done?.status, 'completed');
  assert.equal(done?.items[0]?.run_status, 'cancelled', 'completed proposal must not leave item in running status');
  assert.ok(synthPrompts[0]?.includes('status=cancelled'), 'synthesis prompt must report cancelled status honestly, got: ' + (synthPrompts[0] ?? '').slice(-400));
});
