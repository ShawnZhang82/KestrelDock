import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  normalizeTaskEvent,
  TASK_EVENT_DEFINITIONS,
  validateOperationsEventV1,
} from '../../dispatcher/core/operations-events.js';

const basePayload = {
  run_id: 'run_ops_event_001',
  node_id: 'node-hub-01',
  source: 'worker',
  correlation_id: 'corr_ops_event_001',
  audit_context: {
    traceId: 'trace_ops_event_001',
    workflowId: 'wf_ops_event_001',
    workflowNodeId: 'execute',
  },
};

describe('OperationsEventV1 normalization', () => {
  it('maps terminal failures to error severity and preserves trusted trace/resource links', () => {
    const event = normalizeTaskEvent({
      id: 17,
      ts: '2026-12-19T01:00:00.000Z',
      eventType: 'task_outcome',
      payload: { ...basePayload, outcome: 'failed', errorCode: 'worker_timeout', attempts: 2, prompt: 'must never appear' },
    });
    assert.ok(event);
    assert.equal(event.eventType, 'task.outcome');
    assert.equal(event.severity, 'error');
    assert.equal(event.source, 'hub', 'producer source comes from the trusted event registry, not payload.source');
    assert.equal(event.eventKey, 'node-hub-01:17');
    assert.equal(event.traceId, 'trace_ops_event_001');
    assert.equal(event.correlationId, 'corr_ops_event_001');
    assert.deepEqual(event.relatedResources, [
      { kind: 'workflow', id: 'wf_ops_event_001' },
      { kind: 'workflow_node', id: 'execute' },
    ]);
    assert.deepEqual(event.details, { outcome: 'failed', errorCode: 'worker_timeout', attempts: 2 });
    assert.equal(JSON.stringify(event).includes('must never appear'), false);
  });

  it('classifies success, cancellation and intermediate status changes deterministically', () => {
    const make = (eventType: string, payload: Record<string, unknown>) => normalizeTaskEvent({
      id: 18, ts: '2026-12-19T01:00:00.000Z', eventType, payload: { ...basePayload, ...payload },
    });
    assert.equal(make('task_outcome', { outcome: 'succeeded' })?.severity, 'info');
    assert.equal(make('task_outcome', { outcome: 'cancelled' })?.severity, 'warning');
    assert.equal(make('status_changed', { from: 'running', to: 'timed_out' })?.severity, 'error');
    assert.equal(make('status_changed', { from: 'queued', to: 'running' })?.severity, 'info');
  });

  it('normalizes known producers while refusing unknown event types and malformed records', () => {
    assert.equal(Object.keys(TASK_EVENT_DEFINITIONS).length >= 20, true);
    assert.equal(normalizeTaskEvent({
      id: 19, ts: '2026-12-19T01:00:00.000Z', eventType: 'adapter_custom_unregistered', payload: basePayload,
    }), null);
    assert.equal(normalizeTaskEvent({
      id: 0, ts: '2026-12-19T01:00:00.000Z', eventType: 'task_outcome', payload: basePayload,
    }), null);
    assert.equal(normalizeTaskEvent({
      id: 20, ts: 'not-a-date', eventType: 'task_outcome', payload: basePayload,
    }), null);
    assert.equal(normalizeTaskEvent({
      id: 21, ts: '2026-12-19T01:00:00.000Z', eventType: 'task_outcome', payload: { ...basePayload, node_id: '../unsafe' },
    }), null);
  });

  it('does not project artifact paths or caller-controlled producer attribution', () => {
    const event = normalizeTaskEvent({
      id: 23,
      ts: '2026-12-19T01:00:00.000Z',
      eventType: 'artifact_written',
      payload: { ...basePayload, source: 'agent', name: '/home/private/output/result.json', sizeBytes: 42 },
    });
    assert.ok(event);
    assert.equal(event.source, 'hub');
    assert.deepEqual(event.details, { sizeBytes: 42 });
    assert.equal(JSON.stringify(event).includes('/home/private'), false);
  });

  it('validates the public contract and rejects extra or unsafe fields', () => {
    const event = normalizeTaskEvent({
      id: 22, ts: '2026-12-19T01:00:00.000Z', eventType: 'dispatch_admitted',
      payload: { ...basePayload, decision: 'allowed', role: 'tool_runner' },
    });
    assert.ok(event);
    assert.equal(validateOperationsEventV1(event)?.eventKey, event.eventKey);
    assert.equal(validateOperationsEventV1({ ...event, privatePath: '/secret' }), null);
    assert.equal(validateOperationsEventV1({ ...event, severity: 'emergency' }), null);
    assert.equal(validateOperationsEventV1({ ...event, eventKey: 'forged:999' }), null);
    assert.equal(validateOperationsEventV1({ ...event, details: { rawPrompt: 'x'.repeat(300) } }), null);
    assert.equal(validateOperationsEventV1({ ...event, relatedResources: Array.from({ length: 17 }, () => ({ kind: 'agent', id: 'agent-01' })) }), null);
  });
});
