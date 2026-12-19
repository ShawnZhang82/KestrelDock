import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { StateStore } from '../../dispatcher/core/state-store.js';

const roots: string[] = [];
const stores: StateStore[] = [];

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-operations-incidents-'));
  roots.push(root);
  const dbPath = path.join(root, 'state.sqlite');
  const runsDir = path.join(root, 'runs');
  const store = new StateStore(dbPath, runsDir, { nodeId: 'node-incident-test' });
  stores.push(store);
  const runId = 'run_incident_store_001';
  store.createTask({
    runId, batchId: null, role: 'tester', task: 'incident fixture', requestJson: JSON.stringify({ prompt: 'fixture' }),
    affinityKey: 'incident-test', priority: 0, maxRetries: 0, timeoutSeconds: 30, sourceWorkspace: root,
  });
  return { root, dbPath, runsDir, store, runId };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('StateStore operations incident lifecycle', () => {
  it('deduplicates repeated failures, escalates severity, acknowledges and auto-resolves with evidence', () => {
    const { store, runId } = fixture();
    store.appendEvent(runId, 'task_outcome', { outcome: 'failed', errorCode: 'worker_timeout' }, { mirror: false });
    store.appendEvent(runId, 'retry_exhausted', { attempt: 3, maxRetries: 2, reasonCode: 'budget' }, { mirror: false });
    const opened = store.listOperationsIncidents({ status: 'open', category: 'task', runId, limit: 10 });
    assert.equal(opened.items.length, 1);
    const incidentId = opened.items[0]!.id;
    assert.equal(opened.items[0]!.incident.occurrenceCount, 2);
    assert.equal(opened.items[0]!.incident.evidence.length, 2);
    assert.equal(opened.items[0]!.incident.severity, 'error');

    const acknowledged = store.acknowledgeOperationsIncident(incidentId, 'operator-01');
    assert.equal(acknowledged.status, 'acknowledged');
    assert.equal(acknowledged.acknowledgedBy, 'operator-01');
    assert.equal(store.acknowledgeOperationsIncident(incidentId, 'operator-02').acknowledgedBy, 'operator-01');

    store.appendEvent(runId, 'task_outcome', { outcome: 'succeeded' }, { mirror: false });
    const resolved = store.getOperationsIncident(incidentId);
    assert.equal(resolved?.status, 'resolved');
    assert.equal(resolved?.resolvedBy, 'system');
    assert.equal(resolved?.resolutionCode, 'recovered');
    assert.equal(resolved?.occurrenceCount, 3);
    assert.equal(resolved?.evidence.length, 3);
    assert.equal(resolved?.lastEventKey, resolved?.evidence.at(-1)?.eventKey);
  });

  it('creates a new incident generation after resolution and supports manual resolve with strict transitions', () => {
    const { store, runId } = fixture();
    store.appendEvent(runId, 'task_outcome', { outcome: 'failed', errorCode: 'worker_timeout' }, { mirror: false });
    const first = store.listOperationsIncidents({ runId, limit: 10 }).items[0]!.incident;
    const manuallyResolved = store.resolveOperationsIncident(first.id, 'operator-01', 'fixed');
    assert.equal(manuallyResolved.status, 'resolved');
    assert.equal(manuallyResolved.resolvedBy, 'operator-01');
    assert.throws(() => store.resolveOperationsIncident(first.id, 'operator-02', 'duplicate'), /different resolution/);
    assert.throws(() => store.acknowledgeOperationsIncident(first.id, 'operator-01'), /cannot be acknowledged/);

    store.appendEvent(runId, 'task_outcome', { outcome: 'failed', errorCode: 'worker_timeout' }, { mirror: false });
    const all = store.listOperationsIncidents({ runId, limit: 10 });
    assert.equal(all.items.length, 2);
    assert.notEqual(all.items[0]!.id, all.items[1]!.id);
    assert.equal(all.items[1]!.incident.status, 'open');
    assert.equal(all.items[0]!.incident.status, 'resolved');
  });

  it('opens and auto-resolves node/backend incidents and opens critical SSRF incidents', () => {
    const { store } = fixture();
    store.recordOperationsEvent({
      sourceEventType: 'node_degraded', nodeId: 'node-incident-test',
      resource: { kind: 'node', id: 'gpu-a' }, details: { reasonCode: 'worker_degraded' },
    });
    const nodeDown = store.recordOperationsEvent({
      sourceEventType: 'node_unreachable', nodeId: 'node-incident-test',
      resource: { kind: 'node', id: 'gpu-a' }, details: { reasonCode: 'probe_offline' },
    });
    assert.equal(nodeDown.eventType, 'node.unreachable');
    const nodeIncident = store.listOperationsIncidents({ resourceKind: 'node', resourceId: 'gpu-a', status: 'open', limit: 10 }).items[0]!.incident;
    assert.equal(nodeIncident.severity, 'error', 'unreachable escalates a prior degraded incident');
    assert.equal(nodeIncident.occurrenceCount, 2);
    store.recordOperationsEvent({ sourceEventType: 'node_recovered', nodeId: 'node-incident-test', resource: { kind: 'node', id: 'gpu-a' } });
    assert.equal(store.getOperationsIncident(nodeIncident.id)?.status, 'resolved');

    store.recordOperationsEvent({ sourceEventType: 'backend_unavailable', nodeId: 'node-incident-test', resource: { kind: 'backend', id: 'openai-main' }, details: { backendCode: 'openai_compat' } });
    const backendIncident = store.listOperationsIncidents({ resourceKind: 'backend', resourceId: 'openai-main', limit: 10 }).items[0]!.incident;
    store.recordOperationsEvent({ sourceEventType: 'backend_recovered', nodeId: 'node-incident-test', resource: { kind: 'backend', id: 'openai-main' } });
    assert.equal(store.getOperationsIncident(backendIncident.id)?.status, 'resolved');

    store.recordOperationsEvent({ sourceEventType: 'ssrf_blocked', nodeId: 'node-incident-test', resource: { kind: 'tool', id: 'fetch_url' }, details: { policyCode: 'ssrf_blocked', url: 'secret' } });
    const security = store.listOperationsIncidents({ category: 'security', limit: 10 }).items[0]!.incident;
    assert.equal(security.severity, 'critical');
    assert.deepEqual(security.evidence[0]?.details, { policyCode: 'ssrf_blocked' });
  });

  it('supports incident filters and ID cursor pagination with strict input validation', () => {
    const { store, runId } = fixture();
    store.appendEvent(runId, 'task_outcome', { outcome: 'failed' }, { mirror: false });
    store.recordOperationsEvent({ sourceEventType: 'ssrf_blocked', nodeId: 'node-incident-test', resource: { kind: 'tool', id: 'fetch_url' }, details: { policyCode: 'ssrf_blocked' } });
    const first = store.listOperationsIncidents({ limit: 1 });
    assert.equal(first.items.length, 1);
    assert.equal(first.hasMore, true);
    const second = store.listOperationsIncidents({ afterId: first.nextAfterId, limit: 1 });
    assert.equal(second.items.length, 1);
    assert.ok(second.items[0]!.id > first.items[0]!.id);
    assert.equal(store.listOperationsIncidents({ category: 'security', severity: 'critical', limit: 10 }).items.length, 1);
    assert.throws(() => store.listOperationsIncidents({ limit: 501 }), /limit/);
    assert.throws(() => store.listOperationsIncidents({ status: 'pending' as never }), /status/);
    assert.throws(() => store.acknowledgeOperationsIncident(1, '../operator'), /acknowledgement/);
    assert.throws(() => store.resolveOperationsIncident(1, 'operator-01', 'unknown' as never), /resolution/);
  });

  it('rebuilds incident projections once from the durable event journal on upgrade', () => {
    const { dbPath, runsDir, store, runId } = fixture();
    store.appendEvent(runId, 'task_outcome', { outcome: 'failed', errorCode: 'worker_timeout' }, { mirror: false });
    assert.equal(store.listOperationsIncidents({ runId, limit: 10 }).items.length, 1);
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const raw = new DatabaseSync(dbPath);
    raw.exec('DELETE FROM operations_incidents; UPDATE operations_incident_state SET backfill_complete = 0 WHERE id = 1;');
    raw.close();
    const reopened = new StateStore(dbPath, runsDir, { nodeId: 'node-incident-test' });
    stores.push(reopened);
    assert.equal(reopened.listOperationsIncidents({ runId, limit: 10 }).items.length, 1);
    const occurrenceCount = reopened.listOperationsIncidents({ runId, limit: 10 }).items[0]!.incident.occurrenceCount;
    reopened.close();
    stores.splice(stores.indexOf(reopened), 1);
    const reopenedAgain = new StateStore(dbPath, runsDir, { nodeId: 'node-incident-test' });
    stores.push(reopenedAgain);
    assert.equal(reopenedAgain.listOperationsIncidents({ runId, limit: 10 }).items[0]!.incident.occurrenceCount, occurrenceCount);
  });
});
