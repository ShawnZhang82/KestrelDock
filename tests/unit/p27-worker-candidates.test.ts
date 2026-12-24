import assert from 'node:assert/strict';
import test from 'node:test';
import { compileRoleWorkerRequirements, evaluateRoleWorkerCandidate } from '../../dispatcher/core/worker-candidates.js';
import { buildNodeCapabilitySnapshotFromSources } from '../../dispatcher/core/node-capability-sources.js';
import { resolveWorkflowPlacementV1 } from '../../dispatcher/pro/workflow-definition.js';
import type {
  NodeRoleWorkerReadiness,
  NodeWorkerHealthProfile,
  RoleDefinition,
} from '../../dispatcher/core/types.js';

const role = {
  id: 'cloud/flex',
  name: 'flex',
  adapter: 'generic_agent',
  capability: 'coding',
  data_policy: 'cloud_allowed',
} as unknown as RoleDefinition;

function worker(
  workerRef: string,
  state: NodeRoleWorkerReadiness['state'],
  overrides: Partial<NodeRoleWorkerReadiness> = {},
): NodeRoleWorkerReadiness {
  const isBuiltin = workerRef.startsWith('builtin:');
  return {
    worker_ref: workerRef,
    adapter: isBuiltin ? 'generic_agent' : 'cli_worker',
    worker_id: isBuiltin ? null : workerRef,
    state,
    reason_code: state === 'ready' ? 'worker_ready' : 'bound_backend_unavailable',
    backend: 'local_llm',
    model_id: 'mock-model',
    effective_network_policy: 'local_only',
    requires_backend: isBuiltin,
    ...overrides,
  };
}

function profile(
  workers: NodeRoleWorkerReadiness[] | undefined,
  overrides: Partial<NodeWorkerHealthProfile['role_readiness'][number]> = {},
): NodeWorkerHealthProfile {
  return {
    schema_version: 1,
    sampled_at: new Date().toISOString(),
    state: 'degraded',
    reason_code: 'backend_unavailable_workers_ready',
    process: { state: 'running', pid: 1, uptime_seconds: 1 },
    backend_summary: { state: 'unavailable', configured: 1, ready: 0, unavailable: 1 },
    backends: [{ name: 'local_llm', state: 'unavailable', latency_ms: null }],
    worker_slots: {
      model: { active: 0, limit: 2, available: 2, state: 'ready' },
      tool: { active: 0, limit: 2, available: 2, state: 'ready' },
      queue: { queued: 0, limit: 10, available: 10, state: 'ready' },
    },
    role_readiness: [{
      role_id: role.id,
      capability: 'coding',
      backend: 'local_llm',
      state: workers?.some((item) => item.state === 'ready') ? 'ready' : 'unavailable',
      reason_code: 'worker_ready',
      allowed_workers: ['builtin:generic_agent', 'local_cli', 'second_cli'],
      default_worker: 'builtin:generic_agent',
      ...(workers ? { workers } : {}),
      ...overrides,
    }],
  };
}

const defaultWorkers = () => [
  worker('builtin:generic_agent', 'unavailable'),
  worker('local_cli', 'ready'),
  worker('second_cli', 'ready'),
];

test('P27.2 selects an explicit ready task worker without requiring the default backend', () => {
  const result = evaluateRoleWorkerCandidate({
    role,
    profile: profile(defaultWorkers()),
    preference: { workerRef: 'local_cli', selectionReason: 'task_constraint', allowAlternative: false, networkScope: 'any' },
  });
  assert.equal(result.state, 'ready');
  assert.deepEqual(result.selectedWorker, { workerRef: 'local_cli', selectionReason: 'task_constraint' });
});

test('P27.2 fails an unavailable explicit pin instead of selecting an alternate', () => {
  const result = evaluateRoleWorkerCandidate({
    role,
    profile: profile(defaultWorkers()),
    preference: { workerRef: 'builtin:generic_agent', selectionReason: 'agent_preference', allowAlternative: false, networkScope: 'any' },
  });
  assert.equal(result.state, 'not_ready');
  assert.equal(result.selectedWorker, undefined);
  assert.equal(result.reasonCode, 'bound_backend_unavailable');
});

test('P27.2 falls back from an unavailable Role default in allowlist order', () => {
  const result = evaluateRoleWorkerCandidate({
    role,
    profile: profile([...defaultWorkers()].reverse()),
    preference: { workerRef: 'builtin:generic_agent', selectionReason: 'role_default', allowAlternative: true, networkScope: 'any' },
  });
  assert.equal(result.state, 'ready');
  assert.deepEqual(result.selectedWorker, { workerRef: 'local_cli', selectionReason: 'role_available_fallback' });
});

test('P27.2 reports no eligible worker when every candidate is unavailable', () => {
  const result = evaluateRoleWorkerCandidate({
    role,
    profile: profile([
      worker('builtin:generic_agent', 'unavailable'),
      worker('local_cli', 'auth_missing' as never),
      worker('second_cli', 'unavailable'),
    ]),
  });
  assert.equal(result.state, 'not_ready');
  assert.equal(result.selectedWorker, undefined);
});

test('P27.2 rejects egress workers when the effective task scope is local_only', () => {
  const result = evaluateRoleWorkerCandidate({
    role,
    profile: profile([
      worker('egress_cli', 'ready', { effective_network_policy: 'allow_egress', requires_backend: false }),
    ], { allowed_workers: ['egress_cli'], default_worker: 'egress_cli' }),
    preference: { workerRef: 'egress_cli', selectionReason: 'role_default', allowAlternative: true, networkScope: 'local_only' },
  });
  assert.equal(result.state, 'not_ready');
  assert.equal(result.reasonCode, 'network_scope_forbids_egress');
});

test('P27.2 preserves proxy dependency and malformed readiness failures', () => {
  const proxy = evaluateRoleWorkerCandidate({
    role,
    profile: profile([
      worker('proxy_cli', 'unavailable', { requires_backend: true, reason_code: 'bound_backend_unavailable' }),
    ], { allowed_workers: ['proxy_cli'], default_worker: 'proxy_cli' }),
  });
  assert.equal(proxy.state, 'not_ready');
  assert.equal(proxy.reasonCode, 'bound_backend_unavailable');

  const missing = evaluateRoleWorkerCandidate({ role, profile: profile(undefined, { role_id: 'other/role' }) });
  assert.equal(missing.state, 'not_ready');
});

test('P27.2 projects legacy Role readiness without pinning a Role default for old peers', () => {
  const ready = evaluateRoleWorkerCandidate({
    role,
    profile: profile(undefined, { state: 'ready', reason_code: 'bound_backend_ready', allowed_workers: undefined, default_worker: undefined }),
    legacyBackendReady: true,
  });
  assert.equal(ready.state, 'ready');
  assert.equal(ready.selectedWorker, undefined);

  const explicit = evaluateRoleWorkerCandidate({
    role,
    profile: profile(undefined, { state: 'ready', reason_code: 'bound_backend_ready', allowed_workers: undefined, default_worker: undefined }),
    preference: { workerRef: 'local_cli', selectionReason: 'task_constraint', allowAlternative: false, networkScope: 'any' },
    legacyBackendReady: true,
  });
  assert.equal(explicit.state, 'ready');
  assert.deepEqual(explicit.selectedWorker, { workerRef: 'local_cli', selectionReason: 'task_constraint' });

  const unavailable = evaluateRoleWorkerCandidate({
    role,
    profile: profile(undefined, { state: 'unavailable', reason_code: 'bound_backend_unavailable' }),
    legacyBackendReady: false,
  });
  assert.equal(unavailable.state, 'not_ready');
  assert.equal(unavailable.selectedWorker, undefined);
});


test('P27.4 Workflow placement consumes alternate-worker readiness and rejects model-only failure', () => {
  const readyHealth = profile(defaultWorkers());
  const modelFailedHealth = profile([
    worker('builtin:generic_agent', 'unavailable', { reason_code: 'bound_model_unavailable' }),
  ], { allowed_workers: ['builtin:generic_agent'], default_worker: 'builtin:generic_agent' });
  const snapshot = (nodeId: string, health: NodeWorkerHealthProfile) => buildNodeCapabilitySnapshotFromSources({
    nodeId,
    trustZone: 'private_lan',
    producerVersion: '0.9.2',
    probeVersion: '1.0.0',
    sourceMode: 'local',
    workerHealth: health,
  });
  const resolution = resolveWorkflowPlacementV1({
    schemaVersion: 1,
    workflowId: 'p27-worker-readiness',
    name: 'P27 Worker Readiness',
    description: 'P27 core acceptance',
    tags: ['p27'],
    compatibility: { minKdkVersion: '0.9.0' },
    owner: 'test',
    failurePolicy: 'stop',
    maxParallel: 1,
    inputSchema: { fields: {} },
    outputSchema: { fields: {} },
    permissionRequirements: { maxTier: 'read', allowedTools: ['read'], requireHumanApprovalForWrites: false },
    placement: { scope: 'fleet_portable', strategy: 'per_stage' },
    nodes: [{
      id: 'stage_flex',
      kind: 'agent',
      roleId: role.id,
      dependsOn: [],
      taskPrompt: 'Run flex role',
      requiredPermissionTier: 'read',
    }],
    edges: [],
  }, [
    { nodeId: 'node-model-failed', snapshot: snapshot('node-model-failed', modelFailedHealth) },
    { nodeId: 'node-cli-ready', snapshot: snapshot('node-cli-ready', readyHealth) },
  ]);
  assert.equal(resolution.ok, true);
  assert.deepEqual(resolution.stages[0]?.eligibleNodeIds, ['node-cli-ready']);
  assert.equal(resolution.stages[0]?.selectedNodeId, 'node-cli-ready');
  assert.deepEqual(resolution.stages[0]?.selectedWorker, { workerRef: 'local_cli', selectionReason: 'role_available_fallback' });
  assert.equal(resolution.stages[0]?.requirementSnapshot?.schemaVersion, 1);
  const readySnapshot = snapshot('node-cli-ready', readyHealth);
  const readyWorkers = readySnapshot.capabilities.find((fact) => fact.key === 'worker.role.cloud_flex.ready_workers');
  assert.deepEqual(readyWorkers?.value, ['local_cli', 'second_cli']);
});


test('P27.2 compiles Role and explicit external Worker requirements', () => {
  const requirements = compileRoleWorkerRequirements(role, {
    workerRef: 'local_cli', selectionReason: 'task_constraint', allowAlternative: false, networkScope: 'any',
  });
  assert.deepEqual(requirements, {
    schemaVersion: 1,
    hardRequirements: [
      { key: 'worker.role.cloud_flex.readiness', operator: 'equals', value: 'ready', unit: 'none', minimumEvidenceState: 'declared' },
      { key: 'worker.external.local_cli.available', operator: 'equals', value: true, unit: 'none', minimumEvidenceState: 'declared' },
    ],
    softPreferences: [],
  });
});

test('P27.2 compiles explicit pi evidence while other built-ins use aggregate Role readiness', () => {
  const pi = compileRoleWorkerRequirements(role, {
    workerRef: 'builtin:pi_worker', selectionReason: 'agent_preference', allowAlternative: false, networkScope: 'any',
  });
  assert.equal(pi.hardRequirements[1]?.key, 'worker.adapter.pi_worker.available');
  const generic = compileRoleWorkerRequirements(role, {
    workerRef: 'builtin:generic_agent', selectionReason: 'task_constraint', allowAlternative: false, networkScope: 'any',
  });
  assert.equal(generic.hardRequirements.length, 1);
});


test('P27.3 single_node re-resolves every stage worker from the common node', () => {
  const healthFor = (workerRef: string) => profile([
    worker('builtin:generic_agent', 'unavailable'),
    worker(workerRef, 'ready'),
  ], { allowed_workers: ['builtin:generic_agent', workerRef], default_worker: 'builtin:generic_agent' });
  const snapshot = (nodeId: string, health: NodeWorkerHealthProfile) => buildNodeCapabilitySnapshotFromSources({
    nodeId, trustZone: 'private_lan', producerVersion: '0.9.2', probeVersion: '1.0.0',
    sourceMode: 'local', workerHealth: health,
  });
  const resolution = resolveWorkflowPlacementV1({
    schemaVersion: 1,
    workflowId: 'p27-single-node-pair', name: 'P27 Single Node Pair', description: 'P27 regression',
    tags: ['p27'], compatibility: { minKdkVersion: '0.9.0' }, owner: 'test', failurePolicy: 'stop', maxParallel: 1,
    inputSchema: { fields: {} }, outputSchema: { fields: {} },
    permissionRequirements: { maxTier: 'read', allowedTools: ['read'], requireHumanApprovalForWrites: false },
    placement: { scope: 'fleet_portable', strategy: 'single_node' },
    nodes: [
      { id: 'stage_shared', kind: 'agent', roleId: role.id, dependsOn: [], taskPrompt: 'Shared', requiredPermissionTier: 'read' },
      { id: 'stage_b_only', kind: 'agent', roleId: role.id, dependsOn: [], taskPrompt: 'B only', requiredPermissionTier: 'read', allowedNodes: ['node-b'] },
    ],
    edges: [],
  }, [
    { nodeId: 'node-a', snapshot: snapshot('node-a', healthFor('cli_a')) },
    { nodeId: 'node-b', snapshot: snapshot('node-b', healthFor('cli_b')) },
  ]);
  assert.equal(resolution.ok, true);
  assert.equal(resolution.selectedSingleNodeId, 'node-b');
  assert.equal(resolution.stages[0]?.selectedNodeId, 'node-b');
  assert.equal(resolution.stages[1]?.selectedNodeId, 'node-b');
  assert.deepEqual(resolution.stages[0]?.selectedWorker, { workerRef: 'cli_b', selectionReason: 'role_available_fallback' });
  assert.deepEqual(resolution.stages[1]?.selectedWorker, { workerRef: 'cli_b', selectionReason: 'role_available_fallback' });
});


test('P30 explicit model requirements select only matching reasoning Workers', () => {
  const preference = {
    workerRef: 'local_model_cli',
    selectionReason: 'agent_preference' as const,
    allowAlternative: true,
    networkScope: 'any' as const,
    requiredBackend: 'local_primary',
    requiredModelId: 'required-model',
  };
  const matching = evaluateRoleWorkerCandidate({
    role,
    profile: profile([
      worker('local_model_cli', 'ready', {
        backend: 'local_primary',
        model_id: 'required-model',
        requires_backend: true,
      }),
    ], { allowed_workers: ['local_model_cli'], default_worker: 'local_model_cli' }),
    preference,
  });
  assert.equal(matching.state, 'ready');
  assert.equal(matching.selectedWorker?.workerRef, 'local_model_cli');

  for (const workerRef of ['cloud_cli', 'legacy_local']) {
    const rejected = evaluateRoleWorkerCandidate({
      role,
      profile: profile([
        worker(workerRef, 'ready', { backend: null, model_id: null, requires_backend: false }),
      ], { allowed_workers: [workerRef], default_worker: workerRef }),
      preference: { ...preference, workerRef },
    });
    assert.equal(rejected.state, 'not_ready');
    assert.equal(rejected.reasonCode, 'explicit_backend_mismatch');
    assert.equal(rejected.selectedWorker, undefined);
  }
});

test('P30 explicit model mismatch fails a strict Worker pin without substitution', () => {
  const result = evaluateRoleWorkerCandidate({
    role,
    profile: profile([
      worker('wrong_model', 'ready', { backend: 'local_primary', model_id: 'other-model', requires_backend: true }),
      worker('right_model', 'ready', { backend: 'local_primary', model_id: 'required-model', requires_backend: true }),
    ], { allowed_workers: ['wrong_model', 'right_model'], default_worker: 'wrong_model' }),
    preference: {
      workerRef: 'wrong_model',
      selectionReason: 'task_constraint',
      allowAlternative: false,
      networkScope: 'any',
      requiredBackend: 'local_primary',
      requiredModelId: 'required-model',
    },
  });
  assert.equal(result.state, 'not_ready');
  assert.equal(result.reasonCode, 'explicit_model_mismatch');
  assert.equal(result.selectedWorker, undefined);
});
