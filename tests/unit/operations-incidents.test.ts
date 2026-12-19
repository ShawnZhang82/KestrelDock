import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyOperationsIncidentEvent, validateOperationsIncidentV1 } from '../../dispatcher/core/operations-incidents.js';
import { normalizeTaskEvent } from '../../dispatcher/core/operations-events.js';

const event = normalizeTaskEvent({
  id: 1,
  ts: '2026-12-19T01:00:00.000Z',
  eventType: 'task_outcome',
  payload: { run_id: 'run_incident_001', node_id: 'node-hub-01', outcome: 'failed', errorCode: 'worker_timeout' },
});

describe('operations incident policy', () => {
  it('opens task execution incidents for failures and resolves them on success', () => {
    assert.ok(event);
    const opened = classifyOperationsIncidentEvent(event);
    assert.equal(opened?.action, 'open');
    if (opened?.action === 'open') {
      assert.equal(opened.incidentKey, 'task:run_incident_001:execution');
      assert.equal(opened.titleCode, 'operations.incidents.task_execution_failure');
    }
    const success = normalizeTaskEvent({
      id: 2, ts: '2026-12-19T01:01:00.000Z', eventType: 'task_outcome',
      payload: { run_id: 'run_incident_001', node_id: 'node-hub-01', outcome: 'succeeded' },
    });
    assert.ok(success);
    assert.deepEqual(classifyOperationsIncidentEvent(success), {
      action: 'resolve', incidentKey: 'task:run_incident_001:execution', resolutionCode: 'recovered',
    });
  });

  it('opens critical security incidents but ignores ordinary policy denials and informational events', () => {
    const ssrf = {
      schemaVersion: 1 as const, eventKey: 'node-hub-01:4', sourceEventId: 4, sourceEventType: 'ssrf_blocked',
      eventType: 'security.ssrf_blocked', summaryCode: 'operations.events.ssrf_blocked', category: 'security' as const,
      severity: 'critical' as const, source: 'policy' as const, occurredAt: '2026-12-19T01:00:00.000Z',
      resource: { kind: 'tool' as const, id: 'fetch_url' }, relatedResources: [], nodeId: 'node-hub-01',
      details: { policyCode: 'ssrf_blocked' },
    };
    assert.equal(classifyOperationsIncidentEvent(ssrf)?.action, 'open');
    const policy = { ...ssrf, eventType: 'policy.denied', sourceEventType: 'policy_denied', category: 'policy' as const, severity: 'warning' as const };
    assert.equal(classifyOperationsIncidentEvent(policy), null);
    const disabled = { ...ssrf, eventType: 'node.disabled', sourceEventType: 'node_disabled', category: 'node' as const, severity: 'warning' as const };
    assert.equal(classifyOperationsIncidentEvent(disabled), null);
  });

  it('validates incident lifecycle invariants and rejects malformed evidence', () => {
    const valid = {
      schemaVersion: 1, id: 1, incidentKey: 'task:run_incident_001:execution',
      titleCode: 'operations.incidents.task_execution_failure', category: 'task', severity: 'error', status: 'open',
      resource: { kind: 'task', id: 'run_incident_001' }, runId: 'run_incident_001', nodeId: 'node-hub-01',
      firstSeenAt: '2026-12-19T01:00:00.000Z', lastSeenAt: '2026-12-19T01:00:00.000Z', occurrenceCount: 1,
      firstEventKey: 'node-hub-01:1', lastEventKey: 'node-hub-01:1',
      evidence: [{ eventKey: 'node-hub-01:1', eventType: 'task.outcome', summaryCode: 'operations.events.task_outcome',
        severity: 'error', occurredAt: '2026-12-19T01:00:00.000Z', details: { outcome: 'failed' } }],
    };
    assert.ok(validateOperationsIncidentV1(valid));
    assert.equal(validateOperationsIncidentV1({ ...valid, status: 'resolved' }), null);
    assert.equal(validateOperationsIncidentV1({ ...valid, evidence: [{ ...valid.evidence[0], details: { prompt: 'x'.repeat(300) } }] }), null);
  });
});
