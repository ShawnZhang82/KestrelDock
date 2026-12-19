import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { normalizeTaskEvent } from '../../dispatcher/core/operations-events.js';

const roots: string[] = [];
const stores: StateStore[] = [];

function fixture(options: { maxEvents?: number; retentionDays?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-operations-events-'));
  roots.push(root);
  const runsDir = path.join(root, 'runs');
  const dbPath = path.join(root, 'state.sqlite');
  const store = new StateStore(dbPath, runsDir, {
    nodeId: 'node-ops-test',
    operationsEventMaxEvents: options.maxEvents ?? 100,
    operationsEventRetentionDays: options.retentionDays ?? 90,
  });
  stores.push(store);
  const runId = 'run_ops_store_001';
  store.createTask({
    runId,
    batchId: null,
    role: 'tester',
    task: 'operations event journal fixture',
    requestJson: JSON.stringify({ prompt: 'fixture' }),
    affinityKey: 'operations-event-test',
    priority: 0,
    maxRetries: 0,
    timeoutSeconds: 30,
    sourceWorkspace: root,
  });
  return { root, runsDir, dbPath, store, runId };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('StateStore operations-event journal', () => {
  it('projects task events transactionally and deduplicates by stable eventKey', () => {
    const { store, runId } = fixture();
    assert.equal(store.getOperationsEventCount(), 1, 'createTask status_changed should be normalized');
    const source = store.getEvents(runId, 10)[0];
    assert.ok(source);
    const normalized = normalizeTaskEvent(source);
    assert.ok(normalized);
    assert.equal(store.appendOperationsEvent(normalized), false, 'replaying the same source event must be idempotent');
    store.appendEvent(runId, 'task_outcome', { outcome: 'failed', errorCode: 'test_failure' }, { mirror: false });
    assert.equal(store.getOperationsEventCount(), 2);
    const listed = store.listOperationsEvents({ runId, limit: 10 });
    assert.deepEqual(listed.items.map((item) => item.event.eventType), ['task.status_changed', 'task.outcome']);
    assert.equal(listed.hasMore, false);
  });

  it('records non-task policy events with generated source identity and allowlisted details', () => {
    const { store, runId } = fixture();
    const event = store.recordOperationsEvent({
      sourceEventType: 'policy_denied',
      nodeId: 'node-ops-test',
      resource: { kind: 'system', id: 'dispatcher' },
      correlationId: 'corr_policy_001',
      details: { policyCode: 'permission_denied', message: 'must not be stored', rawPath: '/private' },
    });
    assert.equal(event.eventType, 'policy.denied');
    assert.equal(event.category, 'policy');
    assert.equal(event.severity, 'warning');
    assert.equal(event.runId, undefined);
    assert.equal(event.eventKey, `node-ops-test:${event.sourceEventId}`);
    assert.deepEqual(event.details, { policyCode: 'permission_denied' });
    assert.ok(event.sourceEventId > 1, 'system source sequence must not collide with task event IDs');
    assert.equal(store.getOperationsEventCount(), 2);
    assert.equal(store.listOperationsEvents({ runId, limit: 10 }).items.length, 1);
    assert.equal(store.getLatestOperationsEventByResource('system', 'dispatcher')?.event.eventType, 'policy.denied');
    assert.equal(store.getLatestOperationsEventByResource('backend', 'missing-backend'), null);
    assert.throws(() => store.getLatestOperationsEventByResource('backend', '../unsafe'), /resource lookup/);
    assert.throws(() => store.recordOperationsEvent({
      sourceEventType: 'unregistered_policy_event', nodeId: 'node-ops-test',
      resource: { kind: 'system', id: 'dispatcher' },
    }), /Unregistered or invalid/);
    const ssrf = store.recordOperationsEvent({
      sourceEventType: 'ssrf_blocked', nodeId: 'node-ops-test',
      resource: { kind: 'tool', id: 'fetch_url' },
      details: { policyCode: 'ssrf_blocked', url: 'http://127.0.0.1/private' },
    });
    assert.equal(ssrf.severity, 'critical');
    assert.equal(ssrf.category, 'security');
    assert.deepEqual(ssrf.details, { policyCode: 'ssrf_blocked' });
  });

  it('rolls back the source task event if its normalized projection cannot be persisted', () => {
    const { store, runId } = fixture();
    const db = (store as unknown as { db: DatabaseSync }).db;
    db.exec(`CREATE TRIGGER fail_operations_event_insert BEFORE INSERT ON operations_events
      WHEN NEW.event_type = 'task.outcome' BEGIN SELECT RAISE(ABORT, 'injected operations journal failure'); END;`);
    assert.throws(() => store.appendEvent(runId, 'task_outcome', { outcome: 'failed' }, { mirror: false }), /injected operations journal failure/);
    assert.equal(store.getEvents(runId, 10).some((event) => event.eventType === 'task_outcome'), false);
    assert.equal(store.getOperationsEventCount(), 1);
  });

  it('backfills recent legacy task events once when the normalized journal is first enabled', () => {
    const { dbPath, runsDir, store, runId } = fixture();
    store.appendEvent(runId, 'retry_scheduled', { attempt: 1, delayMs: 500, reasonCode: 'transient' }, { mirror: false });
    const expectedCount = store.getOperationsEventCount();
    assert.ok(expectedCount >= 2);
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const raw = new DatabaseSync(dbPath);
    raw.exec('DELETE FROM operations_events; UPDATE operations_event_state SET event_count = 0, backfill_complete = 0 WHERE id = 1; ALTER TABLE operations_event_state DROP COLUMN next_source_event_id;');
    raw.close();

    const reopened = new StateStore(dbPath, runsDir, { nodeId: 'node-ops-test' });
    stores.push(reopened);
    assert.equal(reopened.getOperationsEventCount(), expectedCount);
    const after = reopened.listOperationsEvents({ runId, limit: 10 });
    assert.ok(after.items.some((item) => item.event.eventType === 'task.retry_scheduled'));
    reopened.close();
    stores.splice(stores.indexOf(reopened), 1);
    const reopenedAgain = new StateStore(dbPath, runsDir, { nodeId: 'node-ops-test' });
    stores.push(reopenedAgain);
    assert.equal(reopenedAgain.getOperationsEventCount(), expectedCount, 'backfill marker prevents repeated import');
  });

  it('supports allowlisted filters and bounded ID-cursor pagination', () => {
    const { store, runId } = fixture();
    store.appendEvent(runId, 'retry_scheduled', { attempt: 1, delayMs: 250, reasonCode: 'transient' }, { mirror: false });
    store.appendEvent(runId, 'retry_declined', { attempt: 1, reasonCode: 'not_idempotent' }, { mirror: false });
    store.appendEvent(runId, 'retry_exhausted', { attempt: 3, maxRetries: 2, reasonCode: 'budget' }, { mirror: false });
    const filtered = store.listOperationsEvents({
      category: 'task', severity: 'warning', source: 'hub', eventType: 'task.retry_scheduled',
      resourceKind: 'task', resourceId: runId, runId, nodeId: 'node-ops-test', limit: 10,
    });
    assert.equal(filtered.items.length, 1);
    assert.equal(filtered.items[0]?.event.details['reasonCode'], 'transient');

    const first = store.listOperationsEvents({ runId, limit: 1 });
    assert.equal(first.items.length, 1);
    assert.equal(first.hasMore, true);
    const second = store.listOperationsEvents({ runId, afterId: first.nextAfterId, limit: 1 });
    assert.equal(second.items.length, 1);
    assert.ok(second.items[0]!.id > first.items[0]!.id);
    assert.throws(() => store.listOperationsEvents({ limit: 501 }), /limit/);
    assert.throws(() => store.listOperationsEvents({ severity: 'emergency' as never }), /severity/);
    assert.throws(() => store.listOperationsEvents({ since: 'yesterday' }), /since/);
    assert.throws(() => store.listOperationsEvents({ runId: '../escape' }), /runId/);
    assert.throws(() => store.listOperationsEvents({ eventType: 'status_changed' }), /eventType/);
  });

  it('enforces the hard event cap and age-based retention with O(1) count tracking', () => {
    const { store, runId } = fixture({ maxEvents: 3, retentionDays: 2 });
    store.appendEvent(runId, 'retry_scheduled', { attempt: 1, delayMs: 100, reasonCode: 'a' }, { mirror: false });
    store.appendEvent(runId, 'retry_scheduled', { attempt: 2, delayMs: 200, reasonCode: 'b' }, { mirror: false });
    store.appendEvent(runId, 'retry_scheduled', { attempt: 3, delayMs: 300, reasonCode: 'c' }, { mirror: false });
    assert.equal(store.getOperationsEventCount(), 3);
    const newest = store.listOperationsEvents({ runId, limit: 10 });
    assert.equal(newest.items.length, 3);
    assert.equal(newest.items[0]?.event.eventType, 'task.retry_scheduled', 'oldest row is evicted when the hard cap is exceeded');
    const pruned = store.pruneOperationsEvents(Date.now() + 3 * 24 * 60 * 60 * 1000);
    assert.equal(pruned.expiredDeleted, 3);
    assert.equal(store.getOperationsEventCount(), 0);
    assert.throws(() => store.pruneOperationsEvents(Number.NaN), /finite/);
  });
});


describe('StateStore operation audit event journal', () => {
  it('persists allowlisted operation audit events and retrieves them by proposal resource', () => {
    const { store } = fixture();
    const proposalId = 'operator:proposal_store_001';
    const event = store.recordOperationsEvent({
      sourceEventType: 'operation_proposal_approved',
      nodeId: 'node-ops-test',
      resource: { kind: 'system', id: proposalId },
      details: {
        proposalId, proposalFingerprint: 'b'.repeat(64), approverId: 'kdk_client_approver_01',
        policyDecision: 'approval_required', policyVersion: '1.0.0', approvalNote: 'do not persist',
      },
    });
    assert.equal(event.eventType, 'operation.proposal_approved');
    const listed = store.listOperationsEvents({ resourceKind: 'system', resourceId: proposalId, limit: 10 });
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0]?.event.eventKey, event.eventKey);
    assert.deepEqual(listed.items[0]?.event.details, {
      proposalId, proposalFingerprint: 'b'.repeat(64), approverId: 'kdk_client_approver_01',
      policyDecision: 'approval_required', policyVersion: '1.0.0',
    });
    assert.equal(JSON.stringify(listed).includes('do not persist'), false);
  });
});


describe('StateStore Operations Tenant ownership', () => {
  it('derives event and incident ownership from persisted Task audit context and conceals cross-Tenant records', () => {
    const { root, dbPath, store, runId: runA } = fixture();
    const runB = 'run_ops_store_tenant_b';
    store.createTask({
      runId: runB, batchId: null, role: 'tester', task: 'tenant B event fixture',
      requestJson: JSON.stringify({ prompt: 'fixture' }), affinityKey: 'operations-event-test-tenant-b',
      priority: 0, maxRetries: 0, timeoutSeconds: 30, sourceWorkspace: root,
    });
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE tasks SET audit_context_json = ? WHERE run_id = ?')
      .run(JSON.stringify({ tenantId: 'tenant-ops-a' }), runA);
    db.prepare('UPDATE tasks SET audit_context_json = ? WHERE run_id = ?')
      .run(JSON.stringify({ tenantId: 'tenant-ops-b' }), runB);
    db.close();

    const eventA = store.recordOperationsEvent({
      sourceEventType: 'node_unreachable', nodeId: 'node-ops-test',
      resource: { kind: 'node', id: 'shared-node-tenant-resource' }, runId: runA,
    });
    const eventB = store.recordOperationsEvent({
      sourceEventType: 'node_unreachable', nodeId: 'node-ops-test',
      resource: { kind: 'node', id: 'shared-node-tenant-resource' }, runId: runB,
    });

    const eventsA = store.listOperationsEvents({ tenantId: 'tenant-ops-a', limit: 100 });
    const eventsB = store.listOperationsEvents({ tenantId: 'tenant-ops-b', limit: 100 });
    const platformEvents = store.listOperationsEvents({ tenantId: null, limit: 100 });
    assert.ok(eventsA.items.some((item) => item.event.eventKey === eventA.eventKey));
    assert.ok(!eventsA.items.some((item) => item.event.eventKey === eventB.eventKey));
    assert.ok(eventsB.items.some((item) => item.event.eventKey === eventB.eventKey));
    assert.ok(!eventsB.items.some((item) => item.event.eventKey === eventA.eventKey));
    assert.ok(!platformEvents.items.some((item) => [eventA.eventKey, eventB.eventKey].includes(item.event.eventKey)));

    const incidentsA = store.listOperationsIncidents({ tenantId: 'tenant-ops-a', limit: 10 }).items;
    const incidentsB = store.listOperationsIncidents({ tenantId: 'tenant-ops-b', limit: 10 }).items;
    assert.equal(incidentsA.length, 1);
    assert.equal(incidentsB.length, 1);
    const incidentA = incidentsA[0]!.incident;
    const incidentB = incidentsB[0]!.incident;
    assert.notEqual(incidentA.id, incidentB.id, 'identical incident keys are partitioned by Tenant');
    assert.equal(store.getOperationsIncident(incidentA.id, 'tenant-ops-b'), null);
    assert.equal(store.getOperationsIncident(incidentB.id, 'tenant-ops-a'), null);
    assert.throws(
      () => store.acknowledgeOperationsIncident(incidentA.id, 'tenant-ops-b-actor', new Date().toISOString(), 'tenant-ops-b'),
      /Operations incident not found/,
    );
    assert.equal(
      store.acknowledgeOperationsIncident(incidentA.id, 'tenant-ops-a-actor', new Date().toISOString(), 'tenant-ops-a').status,
      'acknowledged',
    );
  });
});


describe('StateStore Operations Tenant schema migration', () => {
  it('adds Tenant owner columns to legacy Operations tables and leaves ambiguous legacy records unowned', () => {
    const { dbPath, runsDir, store } = fixture();
    store.recordOperationsEvent({
      sourceEventType: 'node_unreachable', nodeId: 'node-ops-test',
      resource: { kind: 'node', id: 'legacy-unowned-node' },
    });
    assert.equal(store.listOperationsIncidents({ tenantId: null, resourceId: 'legacy-unowned-node' }).items.length, 1);
    store.close();
    const storeIndex = stores.indexOf(store);
    if (storeIndex >= 0) stores.splice(storeIndex, 1);

    const db = new DatabaseSync(dbPath);
    db.exec(`
      DROP INDEX IF EXISTS idx_operations_events_tenant_id;
      DROP INDEX IF EXISTS idx_operations_incidents_tenant_id;
      DROP INDEX IF EXISTS idx_operation_proposals_tenant_time;
      DROP INDEX IF EXISTS idx_operation_runbook_executions_tenant_time;
      DROP INDEX IF EXISTS idx_operations_incidents_active_platform_key;
      DROP INDEX IF EXISTS idx_operations_incidents_active_tenant_key;
      ALTER TABLE operations_events DROP COLUMN tenant_id;
      ALTER TABLE operations_incidents DROP COLUMN tenant_id;
      ALTER TABLE operation_proposals DROP COLUMN tenant_id;
      ALTER TABLE operation_runbook_executions DROP COLUMN tenant_id;
    `);
    db.close();

    const reopened = new StateStore(dbPath, runsDir, { nodeId: 'node-ops-test' });
    stores.push(reopened);
    assert.equal(reopened.listOperationsEvents({ tenantId: null, limit: 100 }).items.some((item) =>
      item.event.resource.id === 'legacy-unowned-node'), true);
    assert.equal(reopened.listOperationsEvents({ tenantId: 'tenant-migration-a', limit: 100 }).items.some((item) =>
      item.event.resource.id === 'legacy-unowned-node'), false);
    assert.equal(reopened.listOperationsIncidents({ tenantId: null, resourceId: 'legacy-unowned-node' }).items.length, 1);
    assert.equal(reopened.listOperationsIncidents({ tenantId: 'tenant-migration-a', resourceId: 'legacy-unowned-node' }).items.length, 0);
  });
});
