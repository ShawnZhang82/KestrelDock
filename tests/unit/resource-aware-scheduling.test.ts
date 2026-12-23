import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateResourceProfileEligibility,
  NodeFederationManager,
} from '../../dispatcher/core/node-federation.js';
import type {
  ComputeNodeConfig,
  NodeFederationInfo,
  NodeResourceProfile,
  NodeRoleWorkerReadiness,
  NodeWorkerHealthProfile,
  RoleDefinition,
} from '../../dispatcher/core/types.js';

const NOW = Date.now();

function profile(overrides: {
  loadPerCore?: number | null;
  memoryFreeBytes?: number | null;
  memoryUsedPercent?: number | null;
  cores?: number | null;
  gpuState?: NodeResourceProfile['gpu']['state'];
  gpuReady?: boolean;
  sampledAt?: number;
} = {}): NodeResourceProfile {
  const load = overrides.loadPerCore === undefined ? 0.4 : overrides.loadPerCore;
  return {
    schema_version: 1,
    state: 'ok',
    sampled_at: new Date(overrides.sampledAt ?? NOW).toISOString(),
    freshness_ttl_ms: 30_000,
    platform: { os: 'linux', release: '6.x', architecture: 'x64', hostname: 'worker' },
    cpu: {
      model: 'Test CPU',
      logical_cores: overrides.cores === undefined ? 8 : overrides.cores,
      load_average_1m: load === null ? null : load * 8,
      load_average_5m: 0.4,
      load_average_15m: 0.3,
      load_average_1m_per_core: load,
    },
    memory: {
      total_bytes: 32 * 1024 ** 3,
      free_bytes: overrides.memoryFreeBytes === undefined ? 16 * 1024 ** 3 : overrides.memoryFreeBytes,
      used_bytes: 16 * 1024 ** 3,
      used_percent: overrides.memoryUsedPercent === undefined ? 50 : overrides.memoryUsedPercent,
    },
    disk: null,
    gpu: {
      state: overrides.gpuState ?? 'detected',
      hint: 'Test GPU',
      backend_ready: overrides.gpuReady ?? true,
      runtime_metrics_state: 'unavailable',
      vram_total_bytes: null,
      vram_free_bytes: null,
      utilization_percent: null,
    },
    workers: {
      active_model: 0,
      active_tool: 0,
      queued_total: 0,
      queued_model: 0,
      queued_tool: 0,
      model_limit: 4,
      tool_limit: 4,
      queue_limit: 20,
    },
    confidence: {
      platform: 'measured',
      cpu: 'measured',
      memory: 'measured',
      disk: 'unavailable',
      gpu: 'partial',
      workers: 'measured',
    },
  };
}

function makeNode(id: string, priority = 0): ComputeNodeConfig {
  return {
    id,
    title: id,
    enabled: true,
    url: 'http://100.64.0.10:8790',
    readonly_only: false,
    trust_zone: 'private_lan',
    allow_private_http: false,
    priority,
    tags: [],
    timeout_seconds: 10,
  };
}

function makeInfo(id: string, resourceProfile?: NodeResourceProfile): NodeFederationInfo {
  return {
    node_id: id,
    profile: 'test',
    version: '0.4.0',
    pressure_level: 'normal',
    active_model_workers: 0,
    effective_model_limit: 4,
    active_tool_workers: 0,
    max_tool_workers: 4,
    queued_jobs: 0,
    max_queue_size: 20,
    backends_ok: true,
    capabilities: [],
    enabled_roles: ['test-role'],
    readonly_roles: ['test-role'],
    timestamp: new Date(NOW).toISOString(),
    ...(resourceProfile ? { resource_profile: resourceProfile } : {}),
  };
}

function workerHealth(state: 'ready' | 'unavailable'): NodeWorkerHealthProfile {
  return {
    schema_version: 1,
    sampled_at: new Date(NOW).toISOString(),
    state: 'degraded',
    reason_code: 'partial_backend_outage',
    process: { state: 'running', pid: 123, uptime_seconds: 50 },
    backend_summary: { state: 'degraded', configured: 2, ready: 1, unavailable: 1 },
    backends: [
      { name: 'primary', state: state === 'ready' ? 'ready' : 'unavailable', latency_ms: 10 },
      { name: 'other', state: state === 'ready' ? 'unavailable' : 'ready', latency_ms: 10 },
    ],
    worker_slots: {
      model: { active: 0, limit: 4, available: 4, state: 'ready' },
      tool: { active: 0, limit: 4, available: 4, state: 'ready' },
      queue: { queued: 0, limit: 20, available: 20, state: 'ready' },
    },
    role_readiness: [{
      role_id: 'test-role', capability: 'coding', backend: 'primary',
      state, reason_code: state === 'ready' ? 'bound_backend_ready' : 'bound_backend_unavailable',
    }],
  };
}

const role = {
  id: 'test-role',
  name: 'test-role',
  adapter: 'tool_worker',
  data_policy: 'local_only',
  write_access: 'workspace',
} as unknown as RoleDefinition;

function federation(probes: Array<{
  node: ComputeNodeConfig;
  online: boolean;
  info?: NodeFederationInfo;
  health?: { state: 'ready' | 'degraded' | 'unavailable' | 'unknown' | 'stale' | 'offline' | 'disabled'; heartbeat_state: 'fresh' | 'stale' | 'missed' | 'unknown' };
}>): NodeFederationManager {
  return {
    localNodeId: 'hub',
    probeAllNodes: async () => probes,
    assertRoleAllowedOnNode: () => undefined,
  } as unknown as NodeFederationManager;
}

const baseLocalStats = {
  pressureLevel: 'normal' as const,
  activeModelWorkers: 0,
  effectiveModelLimit: 4,
  activeToolWorkers: 0,
  maxToolWorkers: 4,
  queuedJobs: 0,
  backendsOk: true,
};

test('scores fresh CPU and memory pressure without calling load average CPU utilization', () => {
  const healthy = evaluateResourceProfileEligibility(profile(), null, NOW);
  const pressured = evaluateResourceProfileEligibility(profile({
    loadPerCore: 2.5,
    memoryUsedPercent: 96,
  }), null, NOW);
  assert.equal(healthy.eligible, true);
  assert.equal(healthy.scoreAdjustment, 0);
  assert.equal(pressured.eligible, true);
  assert.equal(pressured.scoreAdjustment, -60);
  assert.ok(pressured.reason.includes('load/core=2.5'));
  assert.match(pressured.reason, /memory=96%/);
});

test('requires fresh, explicit metrics when a task declares resource constraints', () => {
  const noProfile = evaluateResourceProfileEligibility(undefined, {
    minimum_free_memory_bytes: 1024,
  }, NOW);
  const stale = evaluateResourceProfileEligibility(profile({
    sampledAt: NOW - 31_000,
  }), { minimum_cpu_cores: 4 }, NOW);
  const freshUnknown = evaluateResourceProfileEligibility(profile({
    memoryFreeBytes: null,
  }), { minimum_free_memory_bytes: 1024 }, NOW);
  assert.equal(noProfile.eligible, false);
  assert.equal(stale.eligible, false);
  assert.equal(freshUnknown.eligible, false);
  assert.match(freshUnknown.reason, /unknown/);
  assert.equal(evaluateResourceProfileEligibility(undefined, null, NOW).eligible, true);
});

test('enforces free-memory, CPU-core, load, memory-pressure and GPU requirements', () => {
  const enough = evaluateResourceProfileEligibility(profile(), {
    minimum_free_memory_bytes: 4 * 1024 ** 3,
    minimum_cpu_cores: 8,
    maximum_load_per_core: 1,
    maximum_memory_used_percent: 80,
    requires_gpu: true,
  }, NOW);
  assert.equal(enough.eligible, true);

  assert.equal(evaluateResourceProfileEligibility(profile({
    memoryFreeBytes: 1_000,
  }), { minimum_free_memory_bytes: 2_000 }, NOW).eligible, false);
  assert.equal(evaluateResourceProfileEligibility(profile({
    cores: 2,
  }), { minimum_cpu_cores: 4 }, NOW).eligible, false);
  assert.equal(evaluateResourceProfileEligibility(profile({
    loadPerCore: 2,
  }), { maximum_load_per_core: 1 }, NOW).eligible, false);
  assert.equal(evaluateResourceProfileEligibility(profile({
    memoryUsedPercent: 91,
  }), { maximum_memory_used_percent: 90 }, NOW).eligible, false);
  assert.equal(evaluateResourceProfileEligibility(profile({
    gpuState: 'unknown',
  }), { requires_gpu: true }, NOW).eligible, false);
  assert.equal(evaluateResourceProfileEligibility(profile({
    gpuReady: false,
  }), { requires_gpu: true }, NOW).eligible, false);
});

test('routes away from a resource-pressured local node to a healthier remote', async () => {
  const remote = makeNode('remote');
  const manager = federation([{
    node: remote,
    online: true,
    info: makeInfo('remote', profile()),
  }]);
  const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(
    manager,
    {
      role,
      localStats: {
        ...baseLocalStats,
        resourceProfile: profile({ loadPerCore: 2.5, memoryUsedPercent: 96 }),
      },
    },
  );
  assert.equal(decision.target, 'remote');
  assert.equal(decision.reasonCode, 'selected_node');
  assert.match(decision.reason, /resource=normal/);
});

test('selects only nodes satisfying explicit memory and CPU requirements', async () => {
  const insufficient = makeNode('insufficient', 100);
  const capable = makeNode('capable');
  const manager = federation([
    { node: insufficient, online: true, info: makeInfo('insufficient', profile({ memoryFreeBytes: 1024, cores: 2 })) },
    { node: capable, online: true, info: makeInfo('capable', profile({ memoryFreeBytes: 8 * 1024 ** 3, cores: 8 })) },
  ]);
  const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(
    manager,
    {
      role,
      resourceRequirements: {
        minimum_free_memory_bytes: 4 * 1024 ** 3,
        minimum_cpu_cores: 4,
      },
      localStats: {
        ...baseLocalStats,
        resourceProfile: profile({ memoryFreeBytes: 1024, cores: 2 }),
      },
    },
  );
  assert.equal(decision.target, 'capable');
  assert.equal(decision.reasonCode, 'selected_node');
});

test('legacy peers without resource_profile remain compatible for unconstrained tasks', async () => {
  const legacy = makeNode('legacy');
  const manager = federation([{
    node: legacy,
    online: true,
    info: makeInfo('legacy'),
  }]);
  const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(
    manager,
    {
      role,
      localStats: { ...baseLocalStats, pressureLevel: 'critical' },
    },
  );
  assert.equal(decision.target, 'legacy');
  assert.match(decision.reason, /resource=unknown/);
});

test('uses stable lexical tie-breaking independent of peer enumeration order', async () => {
  const zed = makeNode('z-node');
  const alpha = makeNode('a-node');
  const probes = [
    { node: zed, online: true, info: makeInfo('z-node', profile()) },
    { node: alpha, online: true, info: makeInfo('a-node', profile()) },
  ];
  const manager = federation(probes);
  const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(
    manager,
    {
      role,
      localStats: {
        ...baseLocalStats,
        pressureLevel: 'critical',
        resourceProfile: profile(),
      },
    },
  );
  assert.equal(decision.target, 'a-node');
  assert.equal(decision.reasonCode, 'selected_node');
});

test('returns a machine-readable no-eligible-node reason for missing constrained telemetry', async () => {
  const legacy = makeNode('legacy');
  const manager = federation([{
    node: legacy,
    online: true,
    info: makeInfo('legacy'),
  }]);
  const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(
    manager,
    {
      role,
      resourceRequirements: { minimum_cpu_cores: 2 },
      localStats: {
        ...baseLocalStats,
        resourceProfile: undefined,
      },
    },
  );
  assert.equal(decision.target, null);
  assert.equal(decision.reasonCode, 'no_eligible_node_for_resources');
});

test('uses role-specific backend readiness instead of aggregate backends_ok', async () => {
  const unavailable = makeNode('unavailable-role');
  const ready = makeNode('ready-role');
  const manager = federation([
    { node: unavailable, online: true, info: { ...makeInfo('unavailable-role'), worker_health: workerHealth('unavailable') }, health: { state: 'degraded', heartbeat_state: 'fresh' } },
    { node: ready, online: true, info: { ...makeInfo('ready-role'), worker_health: workerHealth('ready') }, health: { state: 'degraded', heartbeat_state: 'fresh' } },
  ]);
  const modelRole = { ...role, adapter: 'generic_agent', capability: 'coding' } as unknown as RoleDefinition;
  const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(
    manager,
    { role: modelRole, localStats: { ...baseLocalStats, backendsOk: false } },
  );
  assert.equal(decision.target, 'ready-role');
});

test('does not schedule to a peer whose worker health heartbeat is stale', async () => {
  const stale = makeNode('stale-node');
  const manager = federation([{
    node: stale,
    online: true,
    info: { ...makeInfo('stale-node'), worker_health: workerHealth('ready') },
    health: { state: 'stale', heartbeat_state: 'stale' },
  }]);
  const modelRole = { ...role, adapter: 'generic_agent', capability: 'coding' } as unknown as RoleDefinition;
  const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(
    manager,
    { role: modelRole, localStats: { ...baseLocalStats, backendsOk: false } },
  );
  assert.equal(decision.target, null);
  assert.equal(decision.reasonCode, 'no_eligible_node');
  const staleCandidate = decision.candidates.find((candidate) => candidate.nodeId === 'stale-node');
  assert.equal(staleCandidate?.eligible, false);
  assert.equal(staleCandidate?.evidenceState, 'stale');
  assert.ok(staleCandidate?.reasonCodes.includes('health_telemetry_stale'));
});


function pairWorkerHealth(defaultState: 'ready' | 'unavailable'): NodeWorkerHealthProfile {
  const health = workerHealth(defaultState);
  health.role_readiness[0] = {
    ...health.role_readiness[0]!,
    state: 'ready',
    reason_code: 'worker_ready',
    allowed_workers: ['builtin:generic_agent', 'local_cli'],
    default_worker: 'builtin:generic_agent',
    workers: [
      {
        worker_ref: 'builtin:generic_agent', adapter: 'generic_agent', worker_id: null,
        state: 'unavailable', reason_code: 'bound_backend_unavailable', backend: 'primary', model_id: 'mock-model',
        effective_network_policy: 'local_only', requires_backend: true,
      },
      {
        worker_ref: 'local_cli', adapter: 'cli_worker', worker_id: 'local_cli',
        state: 'ready', reason_code: 'worker_ready', backend: 'primary', model_id: null,
        effective_network_policy: 'local_only', requires_backend: false,
      },
    ],
  };
  return health;
}

test('P27.2 returns the selected alternate worker with a local node decision', async () => {
  const manager = federation([]);
  const modelRole = { ...role, adapter: 'generic_agent', capability: 'coding' } as unknown as RoleDefinition;
  const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(manager, {
    role: modelRole,
    localStats: { ...baseLocalStats, backendsOk: false, workerHealth: pairWorkerHealth('unavailable') },
    workerPreference: {
      workerRef: 'builtin:generic_agent', selectionReason: 'role_default', allowAlternative: true, networkScope: 'any',
    },
  });
  assert.equal(decision.target, 'local');
  assert.deepEqual(decision.selectedWorker, { workerRef: 'local_cli', selectionReason: 'role_available_fallback' });
  assert.match(decision.reason, /worker=local_cli/);
});

test('P27.2 returns the selected worker with a remote node decision', async () => {
  const remote = makeNode('remote-cli');
  const manager = federation([{
    node: remote,
    online: true,
    info: { ...makeInfo('remote-cli'), worker_health: pairWorkerHealth('ready') },
    health: { state: 'degraded', heartbeat_state: 'fresh' },
  }]);
  const modelRole = { ...role, adapter: 'generic_agent', capability: 'coding' } as unknown as RoleDefinition;
  const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(manager, {
    role: modelRole,
    localStats: { ...baseLocalStats, pressureLevel: 'critical' },
    workerPreference: {
      workerRef: 'builtin:generic_agent', selectionReason: 'role_default', allowAlternative: true, networkScope: 'any',
    },
  });
  assert.equal(decision.target, 'remote-cli');
  assert.deepEqual(decision.selectedWorker, { workerRef: 'local_cli', selectionReason: 'role_available_fallback' });
  assert.equal(decision.requirements.schemaVersion, 1);
  assert.equal(decision.candidates[0]?.nodeId, 'remote-cli');
  assert.equal(decision.candidates[0]?.eligible, true);
  assert.equal(decision.candidates[0]?.evidenceState, 'fresh');
});


test('P27.2 bounds candidate evidence without losing the selected winner', async () => {
  const probes = Array.from({ length: 101 }, (_, index) => {
    const id = index === 100 ? 'zz-winner' : `node-${String(index).padStart(3, '0')}`;
    const node = makeNode(id, index === 100 ? 100 : 0);
    return { node, online: true, info: makeInfo(id) };
  });
  const manager = federation(probes);
  const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(manager, {
    role,
    localStats: { ...baseLocalStats, pressureLevel: 'critical' },
  });
  assert.equal(decision.target, 'zz-winner');
  assert.equal(decision.candidates.length, 100);
  assert.equal(decision.candidates[0]?.nodeId, 'zz-winner');
  assert.equal(decision.candidates.filter((candidate) => candidate.nodeId === 'zz-winner').length, 1);
  assert.deepEqual(
    decision.candidates.slice(1).map((candidate) => candidate.nodeId),
    decision.candidates.slice(1).map((candidate) => candidate.nodeId).sort(),
  );
});


function scoringHealth(worker: NodeRoleWorkerReadiness): NodeWorkerHealthProfile {
  const health = workerHealth('ready');
  health.role_readiness[0] = {
    ...health.role_readiness[0]!,
    state: 'ready', reason_code: 'worker_ready',
    allowed_workers: [worker.worker_ref], default_worker: worker.worker_ref,
    workers: [worker],
  };
  return health;
}

const localModelWorker: NodeRoleWorkerReadiness = {
  worker_ref: 'builtin:generic_agent', adapter: 'generic_agent', worker_id: null,
  state: 'ready', reason_code: 'bound_backend_ready', backend: 'primary', model_id: 'local-model',
  effective_network_policy: 'local_only', requires_backend: true,
};
const independentCliWorker: NodeRoleWorkerReadiness = {
  worker_ref: 'local_cli', adapter: 'cli_worker', worker_id: 'local_cli',
  state: 'ready', reason_code: 'worker_ready', backend: 'primary', model_id: null,
  effective_network_policy: 'local_only', requires_backend: false,
};

function scoringManager(options: { modelCores?: number } = {}) {
  const cliNode = makeNode('cli-node');
  const modelNode = makeNode('model-node');
  return federation([
    {
      node: cliNode, online: true,
      info: { ...makeInfo('cli-node', profile({ cores: 8 })), worker_health: scoringHealth(independentCliWorker) },
      health: { state: 'ready', heartbeat_state: 'fresh' },
    },
    {
      node: modelNode, online: true,
      info: { ...makeInfo('model-node', profile({ cores: options.modelCores ?? 8 })), worker_health: scoringHealth(localModelWorker) },
      health: { state: 'ready', heartbeat_state: 'fresh' },
    },
  ]);
}

test('P27.4 prefers an eligible local model over an independent CLI at equal load', async () => {
  const modelRole = { ...role, adapter: 'generic_agent', capability: 'coding' } as unknown as RoleDefinition;
  const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(scoringManager(), {
    role: modelRole,
    localStats: { ...baseLocalStats, pressureLevel: 'critical' },
  });
  assert.equal(decision.target, 'model-node');
  assert.equal(decision.selectedWorker?.workerRef, 'builtin:generic_agent');
  const modelEvidence = decision.candidates.find((candidate) => candidate.nodeId === 'model-node');
  const cliEvidence = decision.candidates.find((candidate) => candidate.nodeId === 'cli-node');
  assert.equal((modelEvidence?.score ?? 0) - (cliEvidence?.score ?? 0), 20);
});

test('P27.4 local model bonus does not override explicit pins or resource eligibility', async () => {
  const modelRole = { ...role, adapter: 'generic_agent', capability: 'coding' } as unknown as RoleDefinition;
  const explicit = await NodeFederationManager.prototype.selectBestNodeForRole.call(scoringManager(), {
    role: modelRole,
    localStats: { ...baseLocalStats, pressureLevel: 'critical' },
    workerPreference: { workerRef: 'local_cli', selectionReason: 'task_constraint', allowAlternative: false, networkScope: 'any' },
  });
  assert.equal(explicit.target, 'cli-node');

  const resource = await NodeFederationManager.prototype.selectBestNodeForRole.call(scoringManager({ modelCores: 2 }), {
    role: modelRole,
    localStats: { ...baseLocalStats, pressureLevel: 'critical' },
    resourceRequirements: { minimum_cpu_cores: 4 },
  });
  assert.equal(resource.target, 'cli-node');
});


test('P27.7 explicit model and CLI pins select only their eligible execution plane', async () => {
  const modelRole = { ...role, adapter: 'generic_agent', capability: 'coding' } as unknown as RoleDefinition;
  const selectPinned = (workerRef: string) => NodeFederationManager.prototype.selectBestNodeForRole.call(scoringManager(), {
    role: modelRole,
    localStats: { ...baseLocalStats, pressureLevel: 'critical' },
    workerPreference: { workerRef, selectionReason: 'task_constraint', allowAlternative: false, networkScope: 'any' },
  });

  const modelRoute = await selectPinned('builtin:generic_agent');
  assert.equal(modelRoute.target, 'model-node');
  assert.deepEqual(modelRoute.selectedWorker, { workerRef: 'builtin:generic_agent', selectionReason: 'task_constraint' });
  assert.equal(modelRoute.candidates.find((candidate) => candidate.nodeId === 'model-node')?.eligible, true);
  assert.equal(modelRoute.candidates.find((candidate) => candidate.nodeId === 'cli-node')?.eligible, false);

  const cliRoute = await selectPinned('local_cli');
  assert.equal(cliRoute.target, 'cli-node');
  assert.deepEqual(cliRoute.selectedWorker, { workerRef: 'local_cli', selectionReason: 'task_constraint' });
  assert.equal(cliRoute.candidates.find((candidate) => candidate.nodeId === 'cli-node')?.eligible, true);
  assert.equal(cliRoute.candidates.find((candidate) => candidate.nodeId === 'model-node')?.eligible, false);
});

test('P27.7 stale worker health cannot win a model or CLI route', async () => {
  const modelRole = { ...role, adapter: 'generic_agent', capability: 'coding' } as unknown as RoleDefinition;
  for (const worker of [localModelWorker, independentCliWorker]) {
    const staleHealth = {
      ...scoringHealth(worker),
      sampled_at: new Date(Date.now() - 31_000).toISOString(),
    };
    const manager = federation([{
      node: makeNode('stale-worker'), online: true,
      info: { ...makeInfo('stale-worker'), worker_health: staleHealth },
      health: { state: 'ready', heartbeat_state: 'fresh' },
    }]);
    const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(manager, {
      role: modelRole,
      localStats: { ...baseLocalStats, pressureLevel: 'critical' },
      workerPreference: {
        workerRef: worker.worker_ref, selectionReason: 'task_constraint', allowAlternative: false, networkScope: 'any',
      },
    });
    assert.equal(decision.target, null);
    const candidate = decision.candidates.find((item) => item.nodeId === 'stale-worker');
    assert.equal(candidate?.eligible, false);
    assert.equal(candidate?.evidenceState, 'stale');
    assert.ok(candidate?.reasonCodes.includes('health_telemetry_stale'));

    const localDecision = await NodeFederationManager.prototype.selectBestNodeForRole.call(federation([]), {
      role: modelRole,
      localStats: { ...baseLocalStats, backendsOk: false, workerHealth: staleHealth },
      workerPreference: {
        workerRef: worker.worker_ref, selectionReason: 'task_constraint', allowAlternative: false, networkScope: 'any',
      },
    });
    assert.equal(localDecision.target, null);
    const localCandidate = localDecision.candidates.find((item) => item.nodeId === 'hub');
    assert.equal(localCandidate?.eligible, false);
    assert.equal(localCandidate?.evidenceState, 'stale');
    assert.ok(localCandidate?.reasonCodes.includes('health_telemetry_stale'));
  }
});
