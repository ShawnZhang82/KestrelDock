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
  assert.equal(unavailable.state, 'degraded');
  assert.equal(unavailable.reason_code, 'backend_unavailable_workers_ready');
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


const p27Roles = [
  {
    id: 'cloud/flex', enabled: true, adapter: 'generic_agent', capability: 'coding', data_policy: 'cloud_allowed' as const,
    allowed_workers: ['builtin:generic_agent', 'local_cli', 'proxy_cli'], default_worker: 'builtin:generic_agent',
  },
  {
    id: 'local/strict', enabled: true, adapter: 'generic_agent', capability: 'coding', data_policy: 'local_only' as const,
    allowed_workers: ['egress_cli'], default_worker: 'egress_cli',
  },
  {
    id: 'cloud/auth', enabled: true, adapter: 'generic_agent', capability: 'coding', data_policy: 'cloud_allowed' as const,
    allowed_workers: ['auth_cli'], default_worker: 'auth_cli',
  },
  {
    id: 'general/tool_runner', enabled: true, adapter: 'tool_worker', capability: null, data_policy: 'local_only' as const,
    allowed_workers: ['builtin:tool_worker'], default_worker: 'builtin:tool_worker',
  },
  {
    id: 'coding/tester', enabled: true, adapter: 'hybrid_two_stage', capability: 'coding', data_policy: 'local_only' as const,
    allowed_workers: ['builtin:hybrid_two_stage'], default_worker: 'builtin:hybrid_two_stage',
  },
];

const p27ExternalWorkers = [
  { id: 'local_cli', enabled: true, available: true, network_policy: 'local_only' as const, state: 'ready' as const, use_node_backend_proxy: false },
  { id: 'proxy_cli', enabled: true, available: true, network_policy: 'local_only' as const, state: 'ready' as const, use_node_backend_proxy: true },
  { id: 'egress_cli', enabled: true, available: true, network_policy: 'allow_egress' as const, state: 'ready' as const, use_node_backend_proxy: false },
  { id: 'auth_cli', enabled: true, available: false, network_policy: 'allow_egress' as const, state: 'auth_missing' as const, use_node_backend_proxy: false },
];

function buildP27Health(backendOk = false) {
  return buildNodeWorkerHealthProfile({
    backends: [backend('local_llm', backendOk)],
    roles: p27Roles,
    capabilityBindings: { coding: { backend: 'local_llm' } },
    externalWorkers: p27ExternalWorkers,
    scheduler: { activeModel: 0, effectiveModelLimit: 4, activeTool: 0, activeToolLimit: 4, queuedTotal: 0, maxQueueSize: 20 },
    sampledAt: new Date(NOW).toISOString(),
  });
}

test('P27.1 keeps independent CLI and deterministic tool capacity ready during backend outage', () => {
  const result = buildP27Health(false);
  const flex = result.role_readiness.find((role) => role.role_id === 'cloud/flex');
  assert.equal(flex?.state, 'ready');
  assert.equal(flex?.workers?.find((worker) => worker.worker_ref === 'builtin:generic_agent')?.state, 'unavailable');
  assert.equal(flex?.workers?.find((worker) => worker.worker_ref === 'local_cli')?.state, 'ready');
  assert.equal(flex?.workers?.find((worker) => worker.worker_ref === 'local_cli')?.requires_backend, false);
  assert.equal(result.role_readiness.find((role) => role.role_id === 'general/tool_runner')?.workers?.[0]?.state, 'ready');
  assert.equal(result.state, 'degraded');
  assert.equal(result.reason_code, 'backend_unavailable_workers_ready');
});

test('P27.1 marks proxy, egress-forbidden and unauthenticated CLI workers unavailable', () => {
  const result = buildP27Health(false);
  const flex = result.role_readiness.find((role) => role.role_id === 'cloud/flex');
  assert.equal(flex?.workers?.find((worker) => worker.worker_ref === 'proxy_cli')?.state, 'unavailable');
  assert.equal(flex?.workers?.find((worker) => worker.worker_ref === 'proxy_cli')?.reason_code, 'bound_backend_unavailable');
  const strict = result.role_readiness.find((role) => role.role_id === 'local/strict');
  assert.equal(strict?.state, 'unavailable');
  assert.equal(strict?.workers?.[0]?.reason_code, 'role_data_policy_forbids_egress');
  const auth = result.role_readiness.find((role) => role.role_id === 'cloud/auth');
  assert.equal(auth?.workers?.[0]?.state, 'unavailable');
  assert.equal(auth?.workers?.[0]?.reason_code, 'auth_missing');
});

test('P27.1 keeps two-stage deterministic tests ready while model diagnosis is degraded', () => {
  const result = buildP27Health(false);
  const tester = result.role_readiness.find((role) => role.role_id === 'coding/tester');
  assert.equal(tester?.state, 'ready');
  assert.equal(tester?.workers?.[0]?.state, 'ready');
  assert.equal(tester?.workers?.[0]?.reason_code, 'deterministic_stage_ready_model_unavailable');
});


function buildP27ModelHealth(options: { models: string[]; supportsTools?: boolean | null }) {
  const roles = [{
    id: 'cloud/model_flex', enabled: true, adapter: 'generic_agent', capability: 'coding', data_policy: 'cloud_allowed' as const,
    allowed_workers: ['builtin:generic_agent', 'local_cli'], default_worker: 'builtin:generic_agent', tools: ['read'],
  }];
  const bindings = {
    coding: { backend: 'local_llm', model_id: 'required-model', supports_tools: options.supportsTools },
  };
  const healthy = { ...backend('local_llm', true), models: options.models };
  return buildNodeWorkerHealthProfile({
    backends: [healthy],
    roles,
    capabilityBindings: bindings,
    externalWorkers: [p27ExternalWorkers[0]!],
    scheduler: { activeModel: 0, effectiveModelLimit: 4, activeTool: 0, activeToolLimit: 4, queuedTotal: 0, maxQueueSize: 20 },
    sampledAt: new Date(NOW).toISOString(),
  });
}

test('P27.4 rejects a healthy backend that does not advertise the bound model', () => {
  const result = buildP27ModelHealth({ models: ['other-model'], supportsTools: true });
  const modelFlex = result.role_readiness.find((role) => role.role_id === 'cloud/model_flex');
  const builtIn = modelFlex?.workers?.find((worker) => worker.worker_ref === 'builtin:generic_agent');
  assert.equal(builtIn?.state, 'unavailable');
  assert.equal(builtIn?.reason_code, 'bound_model_unavailable');
  assert.equal(modelFlex?.workers?.find((worker) => worker.worker_ref === 'local_cli')?.state, 'ready');
  assert.equal(modelFlex?.state, 'ready');
  assert.equal(JSON.stringify(result).includes('other-model'), false);
});

test('P27.4 rejects explicit tool incompatibility but preserves unknown tool support', () => {
  const unsupported = buildP27ModelHealth({ models: ['required-model'], supportsTools: false });
  const builtIn = unsupported.role_readiness[0]?.workers?.find((worker) => worker.worker_ref === 'builtin:generic_agent');
  assert.equal(builtIn?.state, 'unavailable');
  assert.equal(builtIn?.reason_code, 'bound_model_tools_unsupported');

  const unknown = buildP27ModelHealth({ models: ['required-model'], supportsTools: null });
  assert.equal(unknown.role_readiness[0]?.workers?.find((worker) => worker.worker_ref === 'builtin:generic_agent')?.state, 'ready');
});
