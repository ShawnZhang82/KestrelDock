import assert from 'node:assert/strict';
import test from 'node:test';
import { ScalingRecommendationManager, type ScalingLocalStatusInput } from '../../dispatcher/core/scaling-recommendations.js';
import type { NodeProbeResult } from '../../dispatcher/core/node-federation.js';
import type { NodeWorkerHealthProfile } from '../../dispatcher/core/types.js';

const START = Date.parse('2026-12-17T12:00:00.000Z');

function profile(state: NodeWorkerHealthProfile['state'], roles: NodeWorkerHealthProfile['role_readiness'] = []): NodeWorkerHealthProfile {
  return {
    schema_version: 1, sampled_at: new Date(START).toISOString(), state, reason_code: state,
    process: { state: 'running', pid: 100, uptime_seconds: 100 },
    backend_summary: { state: state === 'ready' ? 'ready' : state, configured: 1, ready: state === 'ready' ? 1 : 0, unavailable: state === 'ready' ? 0 : 1 },
    backends: [{ name: 'llm', state: state === 'ready' ? 'ready' : 'unavailable', latency_ms: 10 }],
    worker_slots: {
      model: { active: 2, limit: 2, available: 0, state: 'saturated' },
      tool: { active: 0, limit: 2, available: 2, state: 'ready' },
      queue: { queued: 2, limit: 20, available: 18, state: 'ready' },
    },
    role_readiness: roles,
  };
}

function localStatus(overrides: Partial<ScalingLocalStatusInput> = {}): ScalingLocalStatusInput {
  return {
    scheduler: {
      pressureLevel: 'normal', queuedTotal: 4, queuedModel: 4, queuedTool: 0,
      maxQueueSize: 20, activeModel: 2, effectiveModelLimit: 2,
      activeTool: 0, activeToolLimit: 2,
      roleQueues: [{ roleKey: 'coding/worker', priority: 2, active: 1, queued: 3, concurrencyLimit: 1 }],
    },
    resource_profile: { sampled_at: new Date(START).toISOString(), cpu: { load_average_1m_per_core: 0.4 }, memory: { used_percent: 55 } },
    worker_health: profile('ready', [{ role_id: 'coding/worker', capability: 'coding', backend: 'llm', state: 'ready', reason_code: 'ok' }]),
    roles: [{ id: 'coding/worker', enabled: true, capability: 'coding' }],
    ...overrides,
  };
}

function manager() {
  return new ScalingRecommendationManager({ minimumSamples: 3, minimumWindowMs: 120_000, sampleIntervalMs: 0, historyTtlMs: 600_000 });
}

function observe(m: ScalingRecommendationManager, local: ScalingLocalStatusInput, now: number, remotes: NodeProbeResult[] = []) {
  return m.observeFleet({ localNodeId: 'local', local, remotes, nowMs: now });
}

test('does not recommend scaling from one or two snapshots', () => {
  const m = manager();
  const first = observe(m, localStatus(), START);
  const second = observe(m, localStatus(), START + 60_000);
  assert.equal(first.recommendations.length, 0);
  assert.equal(second.recommendations.length, 0);
  assert.equal(second.coverage.nodes[0]?.quality, 'insufficient');
});

test('recommends reviewing additional worker capacity after sustained queue saturation with headroom', () => {
  const m = manager();
  observe(m, localStatus(), START);
  observe(m, localStatus(), START + 60_000);
  const result = observe(m, localStatus(), START + 120_000);
  const recommendation = result.recommendations.find((item) => item.category === 'worker_capacity');
  assert.ok(recommendation);
  assert.equal(recommendation.manual_only, true);
  assert.equal(result.policy.advisory_only, true);
  assert.equal(result.policy.manual_provisioning_required, true);
  assert.equal(recommendation.evidence['congested_samples'], 3);
});

test('recommends relieving resource pressure instead of adding worker slots', () => {
  const m = manager();
  const pressured = localStatus({
    scheduler: { ...localStatus().scheduler, pressureLevel: 'critical' },
    resource_profile: { cpu: { load_average_1m_per_core: 3 }, memory: { used_percent: 95 } },
  });
  observe(m, pressured, START);
  observe(m, pressured, START + 60_000);
  const result = observe(m, pressured, START + 120_000);
  assert.ok(result.recommendations.some((item) => item.category === 'resource_pressure'));
  assert.equal(result.recommendations.some((item) => item.category === 'worker_capacity'), false);
});

test('recommends a role concurrency review only after sustained role-cap saturation', () => {
  const m = manager();
  const base = localStatus();
  const roleCapped = {
    ...base,
    scheduler: {
      ...base.scheduler,
      queuedTotal: 3,
      queuedModel: 3,
      roleQueues: [{ roleKey: 'coding/worker', priority: 2, active: 1, queued: 3, concurrencyLimit: 1 }],
    },
  };
  observe(m, roleCapped, START);
  observe(m, roleCapped, START + 60_000);
  const result = observe(m, roleCapped, START + 120_000);
  assert.ok(result.recommendations.some((item) => item.category === 'role_concurrency'));
});

function remoteProbe(nodeId: string, options: { state?: 'ready' | 'degraded' | 'unavailable' | 'unknown' | 'stale'; roles?: NodeWorkerHealthProfile['role_readiness']; enabledRoles?: string[] } = {}): NodeProbeResult {
  const state = options.state ?? 'ready';
  const node = { id: nodeId, enabled: true, title: nodeId } as NodeProbeResult['node'];
  const wh = state === 'unknown' || state === 'stale' ? undefined : profile(state, options.roles);
  return {
    node, online: true, latencyMs: 4, checkedAt: new Date(START).toISOString(),
    health: {
      state, reason_code: `health_${state}`, sampled_at: wh?.sampled_at ?? null,
      checked_at: new Date(START).toISOString(), last_seen_at: new Date(START).toISOString(), heartbeat_state: state === 'stale' ? 'stale' : 'fresh',
    },
    info: {
      node_id: nodeId, profile: 'test', version: '1', pressure_level: 'normal',
      active_model_workers: 0, effective_model_limit: 2, active_tool_workers: 0, max_tool_workers: 2,
      queued_jobs: 0, max_queue_size: 20, backends_ok: state === 'ready', capabilities: [],
      enabled_roles: options.enabledRoles ?? [], readonly_roles: [], timestamp: new Date(START).toISOString(),
      worker_health: wh,
    },
  };
}

test('does not infer a capability gap while any online peer has unknown or stale health', () => {
  const m = manager();
  const local = localStatus({
    worker_health: profile('ready', [{ role_id: 'coding/worker', capability: 'coding', backend: 'llm', state: 'unavailable', reason_code: 'role_capability_missing' }]),
  });
  const remote = remoteProbe('legacy', { state: 'unknown' });
  const result = observe(m, local, START, [remote]);
  assert.equal(result.recommendations.some((item) => item.category === 'capability_gap'), false);
});

test('reports capability gap only when every known enabled node explicitly lacks role readiness', () => {
  const m = manager();
  const local = localStatus({
    worker_health: profile('ready', [{ role_id: 'coding/worker', capability: 'coding', backend: 'llm', state: 'unavailable', reason_code: 'backend_down' }]),
  });
  const remote = remoteProbe('remote', { state: 'ready', enabledRoles: [] });
  const result = observe(m, local, START, [remote]);
  assert.ok(result.recommendations.some((item) => item.category === 'capability_gap'));
});

test('bounds observation history and discards stale history outside retention window', () => {
  const m = new ScalingRecommendationManager({ minimumSamples: 2, minimumWindowMs: 0, sampleIntervalMs: 0, historyTtlMs: 1000, maxSamplesPerNode: 2 });
  observe(m, localStatus(), START);
  observe(m, localStatus(), START + 100);
  const result = observe(m, localStatus(), START + 200);
  assert.equal(result.coverage.nodes[0]?.sample_count, 2);
  const afterExpiry = observe(m, localStatus(), START + 5000);
  assert.equal(afterExpiry.coverage.nodes[0]?.sample_count, 1);
});

test('does not recommend adding capacity or nodes when the sustained blocker is an unavailable backend', () => {
  const m = manager();
  const down = localStatus({
    worker_health: profile('unavailable', [{ role_id: 'coding/worker', capability: 'coding', backend: 'llm', state: 'unavailable', reason_code: 'bound_backend_unavailable' }]),
  });
  observe(m, down, START);
  observe(m, down, START + 60_000);
  const result = observe(m, down, START + 120_000);
  assert.ok(result.recommendations.some((item) => item.category === 'backend_health'));
  assert.equal(result.recommendations.some((item) => ['worker_capacity', 'resource_pressure', 'capability_gap'].includes(item.category)), false);
});

test('treats warning-level scheduler pressure as a reason to relieve contention before adding workers', () => {
  const m = manager();
  const warned = localStatus({ scheduler: { ...localStatus().scheduler, pressureLevel: 'warn' } });
  observe(m, warned, START);
  observe(m, warned, START + 60_000);
  const result = observe(m, warned, START + 120_000);
  assert.ok(result.recommendations.some((item) => item.category === 'resource_pressure'));
  assert.equal(result.recommendations.some((item) => item.category === 'worker_capacity'), false);
});
