import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackendHealth } from '../../dispatcher/core/types.js';
import { buildNodeWorkerHealthProfile, evaluateNodeHealthObservation } from '../../dispatcher/core/worker-health.js';

const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const sampledAt = new Date(NOW).toISOString();
const scheduler = { activeModel: 1, effectiveModelLimit: 4, activeTool: 1, activeToolLimit: 4, queuedTotal: 0, maxQueueSize: 20 };
const backend = (name: string, ok: boolean): BackendHealth => ({ backend: name, driver: 'llamacpp_openai', baseUrl: 'http://secret.invalid', latencyMs: 12, models: ['private-model'], ok, ...(ok ? {} : { error: 'sensitive backend error' }) });
const roles = [
  { id: 'coding/worker', enabled: true, adapter: 'generic_agent', capability: 'coding' },
  { id: 'office/xlsx', enabled: true, adapter: 'tool_worker', capability: null },
  { id: 'video/disabled', enabled: false, adapter: 'generic_agent', capability: 'video' },
  { id: 'video/unknown', enabled: true, adapter: 'generic_agent', capability: 'missing' },
  { id: 'general/no-capability', enabled: true, adapter: 'generic_agent', capability: null },
];
const bindings = { coding: { backend: 'local_llm' } };

function build(backends: BackendHealth[], overrides: Partial<typeof scheduler> = {}) {
  return buildNodeWorkerHealthProfile({
    backends, roles, capabilityBindings: bindings,
    scheduler: { ...scheduler, ...overrides }, sampledAt, pid: 123, uptimeSeconds: 42,
  });
}

test('reports healthy backends, worker slots and process readiness', () => {
  const result = build([backend('local_llm', true)]);
  assert.equal(result.state, 'ready');
  assert.equal(result.process.pid, 123);
  assert.equal(result.backend_summary.ready, 1);
  assert.equal(result.worker_slots.model.available, 3);
  assert.equal(result.role_readiness.find((role) => role.role_id === 'coding/worker')?.state, 'ready');
});

test('distinguishes partial and total backend outages without leaking backend details', () => {
  const partial = build([backend('local_llm', true), backend('backup', false)]);
  assert.equal(partial.state, 'degraded');
  assert.equal(partial.backend_summary.unavailable, 1);
  const unavailable = build([backend('local_llm', false)]);
  assert.equal(unavailable.state, 'unavailable');
  assert.equal(unavailable.role_readiness.find((role) => role.role_id === 'coding/worker')?.reason_code, 'bound_backend_unavailable');
  assert.equal(JSON.stringify(unavailable).includes('secret.invalid'), false);
  assert.equal(JSON.stringify(unavailable).includes('private-model'), false);
  assert.equal(JSON.stringify(unavailable).includes('sensitive backend error'), false);
});

test('treats zero configured backends as not required for tool-only roles', () => {
  const result = build([]);
  assert.equal(result.state, 'ready');
  assert.equal(result.backend_summary.state, 'not_required');
  assert.equal(result.role_readiness.find((role) => role.role_id === 'office/xlsx')?.state, 'ready');
});

test('distinguishes disabled and undeclared role dependencies', () => {
  const result = build([backend('local_llm', true)]);
  assert.equal(result.role_readiness.find((role) => role.role_id === 'video/disabled')?.state, 'disabled');
  assert.equal(result.role_readiness.find((role) => role.role_id === 'video/unknown')?.state, 'unknown');
  assert.equal(result.role_readiness.find((role) => role.role_id === 'general/no-capability')?.state, 'unknown');
});

test('reports saturated model/tool slots and a full task queue', () => {
  const result = build([backend('local_llm', true)], {
    activeModel: 4, activeTool: 4, effectiveModelLimit: 4, activeToolLimit: 4, queuedTotal: 20, maxQueueSize: 20,
  });
  assert.equal(result.state, 'degraded');
  assert.equal(result.worker_slots.model.state, 'saturated');
  assert.equal(result.worker_slots.tool.state, 'saturated');
  assert.equal(result.worker_slots.queue.state, 'saturated');
  assert.equal(result.role_readiness.find((role) => role.role_id === 'office/xlsx')?.state, 'busy');
});

test('marks missing legacy health telemetry unknown while heartbeat is fresh', () => {
  const result = evaluateNodeHealthObservation({ online: true, checkedAt: sampledAt, nowMs: NOW });
  assert.equal(result.state, 'unknown');
  assert.equal(result.heartbeat_state, 'unknown');
  assert.equal(result.reason_code, 'health_telemetry_unavailable');
});

test('marks stale health samples and failed probes separately', () => {
  const stale = evaluateNodeHealthObservation({
    online: true, sampledAt: new Date(NOW - 31_000).toISOString(), healthState: 'ready', checkedAt: sampledAt, nowMs: NOW,
  });
  assert.equal(stale.state, 'stale');
  const offline = evaluateNodeHealthObservation({
    online: false, sampledAt, healthState: 'ready', checkedAt: sampledAt, nowMs: NOW,
    previousLastSeenAt: sampledAt,
  });
  assert.equal(offline.state, 'offline');
  assert.equal(offline.heartbeat_state, 'missed');
  assert.equal(offline.last_seen_at, sampledAt);
});

test('emits a health transition when the observed state changes', () => {
  const result = evaluateNodeHealthObservation({
    online: true, sampledAt, healthState: 'degraded', checkedAt: sampledAt,
    previousState: 'ready', nowMs: NOW,
  });
  assert.deepEqual(result.transition, {
    from: 'ready', to: 'degraded', changed_at: sampledAt, reason_code: 'health_degraded',
  });
});
