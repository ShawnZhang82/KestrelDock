import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { executeReadOnlyOperationRunbook, listReadOnlyOperationRunbooks } from '../../dispatcher/core/operation-runbooks.js';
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
});
