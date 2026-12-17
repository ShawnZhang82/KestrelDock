import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateStorageCapacityEligibility,
  NodeFederationManager,
} from '../../dispatcher/core/node-federation.js';
import type {
  ComputeNodeConfig,
  NodeFederationInfo,
  NodeStorageCapacity,
  RoleDefinition,
} from '../../dispatcher/core/types.js';

const NOW = Date.now();

function capacity(
  availableBytes: number,
  pressure: NodeStorageCapacity['pressure_level'] = 'normal',
  sampledAt = new Date(NOW).toISOString(),
): NodeStorageCapacity {
  return {
    state: 'ok',
    total_bytes: 10_000,
    available_bytes: availableBytes,
    used_percent: 50,
    pressure_level: pressure,
    sampled_at: sampledAt,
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

function makeInfo(
  id: string,
  storage?: NodeStorageCapacity,
  overrides: Partial<NodeFederationInfo> = {},
): NodeFederationInfo {
  return {
    node_id: id,
    profile: 'test',
    version: '0.3.6',
    pressure_level: 'normal',
    active_model_workers: 0,
    effective_model_limit: 2,
    active_tool_workers: 0,
    max_tool_workers: 2,
    queued_jobs: 0,
    max_queue_size: 10,
    backends_ok: true,
    capabilities: [],
    enabled_roles: ['test-role'],
    readonly_roles: ['test-role'],
    timestamp: new Date(NOW).toISOString(),
    ...(storage ? { storage_capacity: storage } : {}),
    ...overrides,
  };
}

const role = {
  id: 'test-role',
  name: 'test-role',
  adapter: 'tool_worker',
  data_policy: 'local_only',
  write_access: 'workspace',
} as unknown as RoleDefinition;

function makeFederation(probes: Array<{
  node: ComputeNodeConfig;
  online: boolean;
  info?: NodeFederationInfo;
}>): NodeFederationManager {
  return {
    probeAllNodes: async () => probes,
    assertRoleAllowedOnNode: () => undefined,
  } as unknown as NodeFederationManager;
}

const baseLocalStats = {
  pressureLevel: 'normal' as const,
  activeModelWorkers: 0,
  effectiveModelLimit: 2,
  activeToolWorkers: 0,
  maxToolWorkers: 2,
  queuedJobs: 0,
  backendsOk: true,
  storageCapacity: capacity(5_000),
};

test('rejects insufficient, emergency, stale, and unverifiable storage capacity', () => {
  const insufficient = evaluateStorageCapacityEligibility(capacity(99), 100, NOW);
  assert.equal(insufficient.eligible, false);
  assert.match(insufficient.reason, /insufficient/);

  const emergency = evaluateStorageCapacityEligibility(capacity(9_000, 'emergency'), null, NOW);
  assert.equal(emergency.eligible, false);
  assert.equal(emergency.reason, 'storage=emergency');

  const stale = evaluateStorageCapacityEligibility(
    capacity(9_000, 'normal', new Date(NOW - 60_001).toISOString()),
    100,
    NOW,
  );
  assert.equal(stale.eligible, false);
  assert.match(stale.reason, /unknown/);

  const unavailable = evaluateStorageCapacityEligibility({
    state: 'unavailable',
    total_bytes: null,
    available_bytes: null,
    used_percent: null,
    pressure_level: null,
    sampled_at: null,
  }, 100, NOW);
  assert.equal(unavailable.eligible, false);
});

test('allows legacy unknown-capacity nodes only when no storage estimate is declared', () => {
  const noCapacity = evaluateStorageCapacityEligibility(undefined, null, NOW);
  assert.equal(noCapacity.eligible, true);
  assert.match(noCapacity.reason, /no estimate required/);

  const required = evaluateStorageCapacityEligibility(undefined, 1, NOW);
  assert.equal(required.eligible, false);
});

test('applies disk pressure penalties without changing basic eligibility', () => {
  const warning = evaluateStorageCapacityEligibility(capacity(5_000, 'warning'), null, NOW);
  const cleanup = evaluateStorageCapacityEligibility(capacity(5_000, 'cleanup'), null, NOW);
  const normal = evaluateStorageCapacityEligibility(capacity(5_000, 'normal'), null, NOW);
  assert.equal(warning.eligible, true);
  assert.equal(cleanup.eligible, true);
  assert.equal(warning.scoreAdjustment, -20);
  assert.equal(cleanup.scoreAdjustment, -60);
  assert.equal(normal.scoreAdjustment, 0);
});

test('routes an estimated-storage task away from a local node without enough space', async () => {
  const remote = makeNode('remote', 0);
  const federation = makeFederation([{
    node: remote,
    online: true,
    info: makeInfo('remote', capacity(2_000)),
  }]);

  const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(
    federation,
    {
      role,
      requiredAvailableBytes: 1_000,
      localStats: { ...baseLocalStats, storageCapacity: capacity(500) },
    },
  );
  assert.equal(decision.target, 'remote');
  assert.match(decision.reason, /storage=normal/);
});

test('returns no eligible node when all candidates have unknown capacity for a required task', async () => {
  const remote = makeNode('remote');
  const federation = makeFederation([{
    node: remote,
    online: true,
    info: makeInfo('remote'),
  }]);

  const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(
    federation,
    {
      role,
      requiredAvailableBytes: 100,
      localStats: { ...baseLocalStats, storageCapacity: undefined },
    },
  );
  assert.equal(decision.target, null);
  assert.match(decision.reason, /fresh verified filesystem sample/);
});

test('preserves legacy automatic routing for an old peer when no estimate is supplied', async () => {
  const remote = makeNode('remote', 10);
  const federation = makeFederation([{
    node: remote,
    online: true,
    info: makeInfo('remote'),
  }]);

  const decision = await NodeFederationManager.prototype.selectBestNodeForRole.call(
    federation,
    {
      role,
      localStats: {
        ...baseLocalStats,
        activeToolWorkers: 2,
        storageCapacity: undefined,
      },
    },
  );
  assert.equal(decision.target, 'remote');
  assert.match(decision.reason, /storage=unknown/);
});
