import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { executeApprovedRoleConcurrencyChange, executeReadOnlyOperationRunbook, listReadOnlyOperationRunbooks, prepareRoleConcurrencyChangeProposal, rollbackRoleConcurrencyRunbook } from '../../dispatcher/core/operation-runbooks.js';
import { fingerprintOperationProposal } from '../../dispatcher/core/operation-proposal-policy.js';
import type { DiagnosticBundleV1 } from '../../dispatcher/core/diagnostics.js';

const bundle: DiagnosticBundleV1 = {
  schemaVersion: 1,
  generatedAt: '2026-12-19T00:00:00.000Z',
  nodeId: 'local-node',
  scope: 'local_node',
  sizeBytes: 512,
  truncated: false,
  truncatedSections: [],
  redactionCount: 0,
  sections: {
    health: { state: 'ready' },
    scheduler: { queuedTotal: 2 },
    taskCounts: { running: 1 },
    backends: [{ name: 'backend-1' }],
    nodes: [{ id: 'local-node' }],
    incidents: [{ id: 'incident-1' }],
    recentEvents: [{ eventKey: 'event-1' }],
    metrics: [{ name: 'queue_depth', value: 2 }],
  },
};
const fakeDispatcher = { getDiagnosticBundle: async () => bundle } as never;

function createRoleConcurrencyDispatcher(options: { pressure?: string; active?: number; queued?: number; limit?: number; nodeId?: string; initialOverride?: number | null } = {}) {
  let override: number | null = options.initialOverride ?? null;
  let pressure = options.pressure ?? 'normal';
  const roleKey = 'general/tool_runner';
  const scheduler = {
    refreshResourcePressure: async () => ({ pressureLevel: pressure }),
    getStats: () => ({
      pressureLevel: pressure,
      roleQueues: [{ roleKey, active: options.active ?? 2, queued: options.queued ?? 1, concurrencyLimit: override ?? (options.limit ?? 2) }],
    }),
    getRoleConcurrencyOverride: () => override,
    setRoleConcurrencyOverride: (_role: string, limit: number | null) => {
      const previous = override;
      override = limit;
      return previous;
    },
  };
  const dispatcher = { scheduler, nodeFederation: { localNodeId: options.nodeId ?? 'node-1' } } as never;
  return { dispatcher, scheduler, setPressure: (value: string) => { pressure = value; }, getOverride: () => override };
}

describe('P13.6.4.1 read-only operation runbooks', () => {
  it('registers a small explicit catalog of read-only runbooks', () => {
    const runbooks = listReadOnlyOperationRunbooks();
    assert.equal(runbooks.length, 4);
    assert.equal(new Set(runbooks.map((item) => item.id)).size, 4);
    assert.ok(runbooks.every((item) => item.mode === 'read_only' && item.risk === 'read_only' && !item.requiresApproval));
  });

  it('collects the full sanitized local diagnostic bundle without mutation', async () => {
    const result = await executeReadOnlyOperationRunbook(fakeDispatcher, 'collect_local_diagnostics', { maxBytes: 4096 });
    assert.equal(result.status, 'completed');
    assert.equal(result.mode, 'read_only');
    assert.equal(result.preconditions.localOnly, true);
    assert.equal(result.preconditions.noMutationPerformed, true);
    assert.equal(result.result.nodeId, 'local-node');
    assert.ok(result.outputBytes <= 4096);
    assert.equal(result.outputBytes, Buffer.byteLength(JSON.stringify(result), 'utf8'));
    assert.deepEqual(Object.keys(result.result.sections), ['health', 'scheduler', 'taskCounts', 'backends', 'nodes', 'incidents', 'recentEvents', 'metrics']);
  });

  it('returns only the allowlisted sections for focused runbooks', async () => {
    const scheduler = await executeReadOnlyOperationRunbook(fakeDispatcher, 'inspect_scheduler_pressure');
    assert.deepEqual(Object.keys(scheduler.result.sections), ['health', 'scheduler', 'taskCounts', 'nodes']);
    const incidents = await executeReadOnlyOperationRunbook(fakeDispatcher, 'inspect_recent_operations');
    assert.deepEqual(Object.keys(incidents.result.sections), ['incidents', 'recentEvents']);
    const metrics = await executeReadOnlyOperationRunbook(fakeDispatcher, 'inspect_metrics_window');
    assert.deepEqual(Object.keys(metrics.result.sections), ['metrics']);
  });

  it('rejects unknown runbooks and unbounded output requests', async () => {
    await assert.rejects(() => executeReadOnlyOperationRunbook(fakeDispatcher, 'arbitrary_shell'), RangeError);
    await assert.rejects(() => executeReadOnlyOperationRunbook(fakeDispatcher, 'collect_local_diagnostics', { maxBytes: 2048 }), RangeError);
    await assert.rejects(() => executeReadOnlyOperationRunbook(fakeDispatcher, 'collect_local_diagnostics', { maxBytes: 200_000 }), RangeError);
    const nonLocal = { getDiagnosticBundle: async () => ({ ...bundle, scope: 'federated_fleet' }) } as never;
    await assert.rejects(() => executeReadOnlyOperationRunbook(nonLocal, 'collect_local_diagnostics'), /local-node/);
  });

  it('prepares and executes only an approved one-step reversible role concurrency change', async () => {
    const fake = createRoleConcurrencyDispatcher();
    const proposal = await prepareRoleConcurrencyChangeProposal(fake.dispatcher, {
      requestId: 'operator:role_concurrency:node-1:general/tool_runner:runbook-001',
      roleKey: 'general/tool_runner', generatedAt: new Date().toISOString(),
    });
    assert.equal(proposal.action.parameters.previousLimit, 2);
    assert.equal(proposal.action.parameters.targetLimit, 3);
    const fingerprint = fingerprintOperationProposal(proposal)!;
    const result = await executeApprovedRoleConcurrencyChange(fake.dispatcher, {
      proposal, fingerprint, approvalStatus: 'approved', approvedBy: 'kdk_client_approver_01', executedBy: 'kdk_client_executor_01',
    });
    assert.equal(result.status, 'applied');
    assert.equal(result.targetLimit, 3);
    assert.equal(result.persistence, 'runtime_only');
    assert.equal(result.rollback.available, true);
    assert.equal(fake.getOverride(), 3);
    await assert.rejects(() => executeApprovedRoleConcurrencyChange(fake.dispatcher, {
      proposal, fingerprint, approvalStatus: 'approved', approvedBy: 'kdk_client_approver_01', executedBy: 'kdk_client_executor_01',
    }), /Role queue state changed/);
  });

  it('rejects role concurrency runbooks when fresh safety preconditions fail', async () => {
    const pressure = createRoleConcurrencyDispatcher({ pressure: 'warn' });
    await assert.rejects(() => prepareRoleConcurrencyChangeProposal(pressure.dispatcher, {
      requestId: 'operator:role_concurrency:node-1:general/tool_runner:pressure', roleKey: 'general/tool_runner', generatedAt: new Date().toISOString(),
    }), /pressure must be normal/);
    const notSaturated = createRoleConcurrencyDispatcher({ active: 1 });
    await assert.rejects(() => prepareRoleConcurrencyChangeProposal(notSaturated.dispatcher, {
      requestId: 'operator:role_concurrency:node-1:general/tool_runner:active', roleKey: 'general/tool_runner', generatedAt: new Date().toISOString(),
    }), /saturated/);
    const noQueued = createRoleConcurrencyDispatcher({ queued: 0 });
    await assert.rejects(() => prepareRoleConcurrencyChangeProposal(noQueued.dispatcher, {
      requestId: 'operator:role_concurrency:node-1:general/tool_runner:queued', roleKey: 'general/tool_runner', generatedAt: new Date().toISOString(),
    }), /saturated/);
    const maxed = createRoleConcurrencyDispatcher({ active: 64, limit: 64 });
    await assert.rejects(() => prepareRoleConcurrencyChangeProposal(maxed.dispatcher, {
      requestId: 'operator:role_concurrency:node-1:general/tool_runner:max', roleKey: 'general/tool_runner', generatedAt: new Date().toISOString(),
    }), /preconditions/);
  });

  it('rolls back only the exact applied override and treats an already-restored value idempotently', async () => {
    const fake = createRoleConcurrencyDispatcher();
    const proposal = await prepareRoleConcurrencyChangeProposal(fake.dispatcher, {
      requestId: 'operator:role_concurrency:node-1:general/tool_runner:rollback', roleKey: 'general/tool_runner', generatedAt: new Date().toISOString(),
    });
    const fingerprint = fingerprintOperationProposal(proposal)!;
    await executeApprovedRoleConcurrencyChange(fake.dispatcher, {
      proposal, fingerprint, approvalStatus: 'approved', approvedBy: 'kdk_client_approver_01', executedBy: 'kdk_client_executor_01',
    });
    const input = {
      executionId: `${proposal.id}:${fingerprint}`, proposalId: proposal.id, nodeId: 'node-1', roleKey: 'general/tool_runner',
      previousLimit: 2, targetLimit: 3, previousOverride: null, status: 'applied', rollbackBy: 'kdk_client_rollback_01',
    };
    const rolledBack = rollbackRoleConcurrencyRunbook(fake.dispatcher, input);
    assert.equal(rolledBack.status, 'rolled_back');
    assert.equal(rolledBack.restoredOverride, null);
    assert.equal(fake.getOverride(), null);
    const repeated = rollbackRoleConcurrencyRunbook(fake.dispatcher, input);
    assert.equal(repeated.idempotent, true);
    assert.throws(() => rollbackRoleConcurrencyRunbook(fake.dispatcher, { ...input, targetLimit: 4 }), /Stored rollback parameters|differs/);
  });

  it('restores a prior non-null override after the runtime value was lost', async () => {
    const fake = createRoleConcurrencyDispatcher({ initialOverride: 2 });
    const proposal = await prepareRoleConcurrencyChangeProposal(fake.dispatcher, {
      requestId: 'operator:role_concurrency:node-1:general/tool_runner:rollback-restart', roleKey: 'general/tool_runner', generatedAt: new Date().toISOString(),
    });
    const fingerprint = fingerprintOperationProposal(proposal)!;
    await executeApprovedRoleConcurrencyChange(fake.dispatcher, {
      proposal, fingerprint, approvalStatus: 'approved', approvedBy: 'kdk_client_approver_01', executedBy: 'kdk_client_executor_01',
    });
    assert.equal(fake.getOverride(), 3);
    fake.scheduler.setRoleConcurrencyOverride('general/tool_runner', null);
    const rollback = rollbackRoleConcurrencyRunbook(fake.dispatcher, {
      executionId: `${proposal.id}:${fingerprint}`, proposalId: proposal.id, nodeId: 'node-1', roleKey: 'general/tool_runner',
      previousLimit: 2, targetLimit: 3, previousOverride: 2, status: 'applied', rollbackBy: 'kdk_client_rollback_01',
    });
    assert.equal(rollback.restoredOverride, 2);
    assert.equal(fake.getOverride(), 2);
  });

  it('requires approval, exact fingerprint and local node scope before execution', async () => {
    const fake = createRoleConcurrencyDispatcher();
    const proposal = await prepareRoleConcurrencyChangeProposal(fake.dispatcher, {
      requestId: 'operator:role_concurrency:node-1:general/tool_runner:guards', roleKey: 'general/tool_runner', generatedAt: new Date().toISOString(),
    });
    const fingerprint = fingerprintOperationProposal(proposal)!;
    const input = { proposal, fingerprint, approvedBy: 'kdk_client_approver_01', executedBy: 'kdk_client_executor_01' };
    await assert.rejects(() => executeApprovedRoleConcurrencyChange(fake.dispatcher, { ...input, approvalStatus: 'proposed' }), /approved proposal/);
    await assert.rejects(() => executeApprovedRoleConcurrencyChange(fake.dispatcher, { ...input, fingerprint: '0'.repeat(64), approvalStatus: 'approved' }), /fingerprint mismatch/);
    const remote = createRoleConcurrencyDispatcher({ nodeId: 'node-2' });
    await assert.rejects(() => executeApprovedRoleConcurrencyChange(remote.dispatcher, { ...input, approvalStatus: 'approved' }), /local-node-only/);
  });

});
