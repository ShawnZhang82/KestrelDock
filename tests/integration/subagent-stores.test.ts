import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';

async function makeStore(t: import('node:test').TestContext): Promise<{ store: StateStore; dir: string }> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-subagent-stores-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  t.after(async () => {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });
  return { store, dir };
}

test('SubagentInstanceRepository via StateStore supports CRUD, tenant scope, usage, archive, prune and cascade delete', async (t) => {
  const { store } = await makeStore(t);
  const created = store.createSubagentInstance({
    instanceId: 'sa_inst1',
    threadId: 'chat_t1',
    originRunId: 'run_p1',
    tenantId: 'tenant_a',
    baseRole: 'coding/scout',
    label: '影响面核查',
    spec: { role: 'coding/scout', persona_overlay: 'Focus on callers' },
  });
  assert.equal(created.instanceId, 'sa_inst1');
  assert.equal(created.threadId, 'chat_t1');
  assert.equal(created.tenantId, 'tenant_a');
  assert.equal(created.status, 'active');
  assert.equal(created.runCount, 0);
  assert.deepEqual(created.spec, { role: 'coding/scout', persona_overlay: 'Focus on callers' });

  store.createSubagentInstance({
    instanceId: 'sa_inst2',
    threadId: 'chat_t1',
    tenantId: 'tenant_a',
    baseRole: 'coding/reviewer',
    label: '代码审查',
    spec: { role: 'coding/reviewer' },
  });
  store.createSubagentInstance({
    instanceId: 'sa_inst3',
    threadId: 'chat_t1',
    tenantId: 'tenant_b',
    baseRole: 'coding/scout',
    label: '其他租户',
    spec: { role: 'coding/scout' },
  });
  store.createSubagentInstance({
    instanceId: 'sa_other_thread',
    threadId: 'chat_t2',
    tenantId: 'tenant_a',
    baseRole: 'coding/scout',
    label: '其它会话',
    spec: { role: 'coding/scout' },
  });

  assert.equal(store.getSubagentInstance('sa_missing'), null);
  assert.equal(store.getSubagentInstance('sa_inst1')?.label, '影响面核查');
  assert.deepEqual(
    store.listSubagentInstancesByThread('chat_t1', { tenantId: 'tenant_a' }).map((r) => r.instanceId).sort(),
    ['sa_inst1', 'sa_inst2'],
  );
  assert.equal(store.listSubagentInstancesByThread('chat_t1').length, 3);

  store.markSubagentInstanceUsed('sa_inst1');
  store.markSubagentInstanceUsed('sa_inst1');
  const used = store.getSubagentInstance('sa_inst1');
  assert.equal(used?.runCount, 2);
  assert.ok(used?.lastUsedAt);

  assert.equal(store.archiveSubagentInstance('sa_inst1'), true);
  assert.equal(store.getSubagentInstance('sa_inst1')?.status, 'archived');
  assert.equal(store.archiveSubagentInstance('sa_missing'), false);
  assert.equal(store.deleteSubagentInstancesByThread('chat_t1', 'tenant_b'), 1);
  assert.equal(store.getSubagentInstance('sa_inst3'), null);
  assert.equal(store.getSubagentInstance('sa_inst2')?.status, 'active');

  for (let i = 0; i < 5; i++) {
    store.createSubagentInstance({
      instanceId: `sa_arch_${i}`,
      threadId: 'chat_prune',
      baseRole: 'coding/scout',
      label: `p${i}`,
      spec: { role: 'coding/scout' },
    });
    store.archiveSubagentInstance(`sa_arch_${i}`);
  }
  assert.equal(store.archiveSubagentInstance('sa_other_thread'), true);
  assert.equal(store.pruneSubagentInstances(2), 5);
  assert.equal(store.getSubagentInstance('sa_inst2')?.status, 'active');
});

test('SubagentProposalRepository via StateStore supports atomic claim, item append cap, progress and cascade delete', async (t) => {
  const { store } = await makeStore(t);
  const p1 = store.createSubagentProposal({
    proposalId: 'sp_p1',
    threadId: 'chat_p1',
    parentRunId: 'run_parent_1',
    parentAgentId: 'general-assistant',
    parentRole: 'general/researcher',
    tenantId: 'tenant_a',
    policy: 'auto_review',
    reason: '需要并行写入子代理',
    items: [
      { itemId: 'it_1', kind: 'instance', agentId: null, instanceId: 'sa_a', role: 'coding/writer', label: '改A', task: '修改文件A', runId: null },
    ],
    originalRequest: '原始用户请求',
    workspace: '/tmp/ws',
  });
  assert.equal(p1.status, 'pending');
  assert.equal(p1.decision, null);
  assert.equal(p1.items.length, 1);
  assert.equal(p1.originMessageId, null);

  store.createSubagentProposal({
    proposalId: 'sp_p2',
    threadId: 'chat_p1',
    parentRunId: 'run_parent_1',
    parentAgentId: 'general-assistant',
    parentRole: 'general/researcher',
    tenantId: 'tenant_a',
    policy: 'auto_review',
    reason: '第二个提案',
    items: [
      { itemId: 'it_a', kind: 'agent', agentId: 'builtin:coding/reviewer', instanceId: null, role: 'coding/reviewer', label: '审查', task: '审查代码', runId: null },
    ],
    originalRequest: '原始用户请求 2',
  });

  assert.equal(store.listSubagentProposals({ threadId: 'chat_p1', tenantId: 'tenant_a' }).length, 2);
  assert.equal(store.listSubagentProposals({ threadId: 'chat_p1', tenantId: 'tenant_b' }).length, 0);
  assert.equal(store.listSubagentProposals({ parentRunId: 'run_parent_1' }).length, 2);

  const appended = store.appendItemsToPendingSubagentProposal(
    'sp_p1',
    [
      { itemId: 'it_2', kind: 'instance', agentId: null, instanceId: 'sa_b', role: 'coding/writer', label: '改B', task: '修改文件B', runId: null },
      { itemId: 'it_3', kind: 'instance', agentId: null, instanceId: 'sa_c', role: 'coding/writer', label: '改C', task: '修改文件C', runId: null },
    ],
    2,
  );
  assert.ok(appended);
  assert.equal(appended.items.length, 2, 'append must cap items at maxItems');
  assert.equal(appended.items[1]?.itemId, 'it_2');

  store.setSubagentProposalParentSummary('run_parent_1', '父级初步结论', 42);
  assert.equal(store.getSubagentProposal('sp_p1')?.parentSummary, '父级初步结论');
  assert.equal(store.getSubagentProposal('sp_p1')?.originMessageId, 42);
  store.setSubagentProposalParentSummary('run_parent_1', '更新后摘要', 99);
  assert.equal(store.getSubagentProposal('sp_p1')?.originMessageId, 42, 'origin_message_id must not be overwritten once set');
  assert.equal(store.getSubagentProposal('sp_p1')?.parentSummary, '更新后摘要');

  const firstClaim = store.claimSubagentProposalDecision('sp_p1', 'approve');
  assert.equal(firstClaim.ok, true);
  if (firstClaim.ok) {
    assert.equal(firstClaim.proposal.status, 'running');
    assert.equal(firstClaim.proposal.decision, 'approve');
    assert.ok(firstClaim.proposal.decidedAt);
  }
  const secondClaim = store.claimSubagentProposalDecision('sp_p1', 'approve');
  assert.deepEqual(secondClaim, { ok: false, code: 'already_decided' });
  assert.equal(appendItemsAfterDecision(store), null, 'cannot append items once proposal is running');
  const missingClaim = store.claimSubagentProposalDecision('sp_missing', 'approve');
  assert.equal(missingClaim.ok, false);
  if (!missingClaim.ok) assert.equal(missingClaim.code, 'not_found');

  const cancelClaim = store.claimSubagentProposalDecision('sp_p2', 'cancel');
  assert.equal(cancelClaim.ok, true);
  if (cancelClaim.ok) {
    assert.equal(cancelClaim.proposal.status, 'cancelled');
    assert.ok(cancelClaim.proposal.finishedAt);
  }

  store.updateSubagentProposalProgress('sp_p1', {
    items: [
      { itemId: 'it_1', kind: 'instance', agentId: null, instanceId: 'sa_a', role: 'coding/writer', label: '改A', task: '修改文件A', runId: 'run_child_1' },
      { itemId: 'it_2', kind: 'instance', agentId: null, instanceId: 'sa_b', role: 'coding/writer', label: '改B', task: '修改文件B', runId: 'run_child_2' },
    ],
    synthesisRunId: 'run_synth_1',
  });
  assert.equal(store.getSubagentProposal('sp_p1')?.items[0]?.runId, 'run_child_1');
  assert.equal(store.getSubagentProposal('sp_p1')?.synthesisRunId, 'run_synth_1');

  store.finishSubagentProposal('sp_p1', 'completed');
  assert.equal(store.getSubagentProposal('sp_p1')?.status, 'completed');
  assert.ok(store.getSubagentProposal('sp_p1')?.finishedAt);

  store.finishSubagentProposal('sp_err', 'failed', 'dummy');
  assert.equal(store.getSubagentProposal('sp_err'), null, 'finishing non-existent id is a no-op');
  store.createSubagentProposal({
    proposalId: 'sp_err2',
    threadId: 'chat_other',
    parentRunId: 'run_parent_x',
    parentRole: 'general/researcher',
    policy: 'always_ask',
    reason: 'x',
    items: [],
    originalRequest: 'x',
  });
  store.finishSubagentProposal('sp_err2', 'failed', 'boom');
  assert.equal(store.getSubagentProposal('sp_err2')?.status, 'failed');
  assert.equal(store.getSubagentProposal('sp_err2')?.error, 'boom');

  assert.equal(store.deleteSubagentProposalsByThread('chat_p1', 'tenant_a'), 2);
  assert.equal(store.getSubagentProposal('sp_p1'), null);
  assert.equal(store.getSubagentProposal('sp_p2'), null);
  assert.equal(store.getSubagentProposal('sp_err2')?.status, 'failed', 'other thread proposals remain');
});

function appendItemsAfterDecision(store: StateStore) {
  return store.appendItemsToPendingSubagentProposal('sp_p1', [
    { itemId: 'late', kind: 'agent', agentId: 'a', instanceId: null, role: 'r', label: 'l', task: 't', runId: null },
  ]);
}

test('SubagentProposalService sweeps interrupted running proposals on startup to terminal failed state', async (t) => {
  const { store } = await makeStore(t);
  store.createSubagentProposal({
    proposalId: 'sp_stuck_run',
    threadId: 'chat_stuck',
    parentRunId: 'run_stuck_parent',
    parentAgentId: 'general-assistant',
    parentRole: 'general/researcher',
    policy: 'auto_review',
    reason: 'stuck after restart',
    items: [],
    originalRequest: 'req',
  });
  const claim = store.claimSubagentProposalDecision('sp_stuck_run', 'approve', null);
  assert.equal(claim.ok, true);
  assert.equal(store.getSubagentProposal('sp_stuck_run')?.status, 'running');
  assert.equal(store.listSubagentProposals({ status: 'running' }).length, 1);

  store.createSubagentProposal({
    proposalId: 'sp_still_pending',
    threadId: 'chat_stuck',
    parentRunId: 'run_still_pending',
    parentRole: 'general/researcher',
    policy: 'always_ask',
    reason: 'still pending',
    items: [],
    originalRequest: 'req2',
  });

  const { SubagentProposalService } = await import('../../dispatcher/core/subagent-proposal-service.js');
  const freshService = new SubagentProposalService({
    stateStore: store,
    roleRegistry: {} as never,
    dispatchTask: async () => ({ run_id: 'never', status: 'succeeded' }),
  });
  assert.equal(freshService.getById('sp_stuck_run')?.status, 'running', 'construction alone must not sweep running proposals');
  assert.equal(freshService.recoverInterruptedProposals(), 1);
  assert.equal(freshService.getById('sp_stuck_run')?.status, 'failed');
  assert.ok(freshService.getById('sp_stuck_run')?.error?.includes('restart'));
  assert.equal(freshService.getById('sp_still_pending')?.status, 'pending', 'pending proposals awaiting user decision must NOT be swept');
  await assert.rejects(
    () => freshService.decide('sp_stuck_run', 'cancel'),
    (err: unknown) => (err as { code?: string })?.code === 'subagent_proposal_already_decided',
  );
});
