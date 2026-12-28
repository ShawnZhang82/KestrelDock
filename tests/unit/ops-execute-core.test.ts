import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Dynamic imports use runtime-computed paths so the suite compiles before the
// modules under test exist (TDD RED), then exercises them at runtime (GREEN).
const CORE = '../../dispatcher/core/';

const NOW_MS = Date.now();

function offlineProbe(id: string, failures = 0): Record<string, unknown> {
  return {
    node: { id },
    online: false,
    latencyMs: 25,
    info: undefined,
    error: 'probe timeout',
    checkedAt: new Date(NOW_MS).toISOString(),
    circuit: {
      nodeId: id,
      state: failures > 0 ? 'open' : 'closed',
      consecutiveFailures: failures,
      openUntil: null,
      lastError: 'probe timeout',
    },
  };
}

function onlineProbe(id: string, version = '0.13.0'): Record<string, unknown> {
  return {
    node: { id },
    online: true,
    latencyMs: 12,
    info: {
      node_id: id,
      version,
      git_commit: 'a'.repeat(40),
      pressure_level: 'normal',
      worker_health: { process: { pid: 4242 }, backends: [{ name: 'local', state: 'ready' }] },
      resource_profile: null,
    },
    checkedAt: new Date(NOW_MS).toISOString(),
    circuit: { nodeId: id, state: 'closed', consecutiveFailures: 0, openUntil: null, lastError: null },
  };
}

interface TestEnv {
  tmp: string;
  userDataDir: string;
  nodesFile: string;
  store: any;
  host: any;
  probes: Map<string, any>;
  restartCalls: Array<{ id: string; options: Record<string, unknown> }>;
}

const VPS1_PROFILE_YAML = `schema_version: 1
profiles:
  vps1:
    schema_version: 1
    node_id: vps1
    owner:
      scope: platform
    deploy_enabled: true
    purpose: production
    platform:
      os: linux
      architecture: x86_64
      runtime: node-v26.15.0
    adapter: linux_systemd
    channel: stable
    install:
      service_name: kestreldock-vps1.service
      service_manager: systemd
      install_root: /opt/kestreldock
    secret_refs: []
  vps2:
    schema_version: 1
    node_id: vps2
    owner:
      scope: platform
    deploy_enabled: true
    purpose: production
    platform:
      os: linux
      architecture: x86_64
      runtime: node-v26.15.0
    adapter: linux_systemd
    channel: stable
    install:
      service_name: kestreldock-vps2.service
      service_manager: systemd
      install_root: /opt/kestreldock
    secret_refs: []
`;

async function makeEnv(t: test.TestContext, preflightNodeFailures: Record<string, unknown> = {}): Promise<TestEnv> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-execute-core-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const userDataDir = path.join(tmp, 'data');
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(tmp, 'workspaces'), { recursive: true });

  // Valid deployment profile for the managed VPS node (mac-m5 stays profile-less).
  fs.writeFileSync(path.join(userDataDir, 'deployment-profiles.yaml'), VPS1_PROFILE_YAML, { mode: 0o600 });

  // Persisted preflight failure evidence (T9 preflight writes this file).
  const state: Record<string, unknown> = {
    updated_at: new Date(NOW_MS).toISOString(),
    node_failures: {},
  };
  for (const [id, entry] of Object.entries(preflightNodeFailures)) {
    const { count, sinceMsAgo } = entry as { count: number; sinceMsAgo: number };
    (state['node_failures'] as Record<string, unknown>)[id] = {
      count,
      since_ms: NOW_MS - sinceMsAgo,
    };
  }
  fs.writeFileSync(path.join(userDataDir, 'ops-preflight-state.json'), JSON.stringify(state), {
    mode: 0o600,
  });

  const { StateStore } = await import(CORE + 'state-store.js');
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  t.after(() => store.close());

  const nodesFile = path.join(userDataDir, 'nodes.yaml');
  const probes = new Map<string, any>();
  const restartCalls: TestEnv['restartCalls'] = [];

  const host: any = {
    nodeFederation: {
      localNodeId: 'kdk-hub',
      listNodes: () => [
        { id: 'vps1', url: 'http://127.0.0.1:8791', enabled: true, title: 'VPS' },
        { id: 'vps2', url: 'http://127.0.0.1:8793', enabled: true, title: 'VPS 2' },
        { id: 'mac-m5', url: 'http://127.0.0.1:8792', enabled: true, title: 'Mac' },
      ],
      probeAllNodes: async () => [],
      probeNode: async (id: string) => {
        const probe = probes.get(id);
        if (probe === undefined) throw new Error(`unknown node ${id}`);
        if (probe instanceof Error) throw probe;
        return probe;
      },
      restartNode: async (id: string, options: Record<string, unknown>) => {
        restartCalls.push({ id, options });
        const probe = probes.get(id);
        if (probe && probe.__restartError instanceof Error) throw probe.__restartError;
        if (probe && typeof probe === 'object') probe.online = true;
        return { ok: true, online_after_restart: true, latency_ms: 5 };
      },
    },
    stateStore: store,
    config: {
      paths: {
        nodesFile,
        userDataDir,
        runsDir: path.join(tmp, 'runs'),
      },
      lifecycle: {},
    },
    listActiveRunIds: () => new Set<string>(),
    getWorkspacesDir: () => path.join(tmp, 'workspaces'),
    runLifecyclePlan: async () => ({
      generatedAt: new Date().toISOString(),
      mode: 'dry_run',
      candidateCount: 0,
      candidateBytes: 0,
      protectedCount: 0,
      skippedCount: 0,
      candidates: [],
      inventory: {},
      warnings: [],
    }),
    runLifecycleApplyBounded: async () => ({
      jobId: 'job-test',
      movedCount: 0,
      movedBytes: 0,
      quarantineUntil: new Date(Date.now() + 86_400_000).toISOString(),
      failures: [],
    }),
    auditReleaseCache: async () => ({
      latest_tag: 'v9.9.9',
      cached_tags: ['v9.9.9'],
      cache_healthy: true,
      all_cached_valid: true,
      cache_repairable: false,
    }),
    warmReleaseCache: async (tag: string) => ({ tag, cached: true, sha256Valid: true }),
    executeReleaseRollout: async (params: Record<string, unknown>) => ({
      result: { ok: true, params },
      verification: { node_results: [] },
      verified: true,
    }),
    executeHubServiceRestart: async (params: { service: string }) => ({
      result: { service: params.service },
      verification: {},
      verified: true,
    }),
    setRoleConcurrencyLimit: async (params: Record<string, unknown>) => ({
      result: { params },
      verification: {},
      verified: true,
    }),
  };

  return { tmp, userDataDir, nodesFile, store, host, probes, restartCalls };
}

test('restart on unmanaged development node is blocked before any side effect', async (t) => {
  const env = await makeEnv(t, { vps1: { count: 3, sinceMsAgo: 200_000 } });
  env.probes.set('mac-m5', offlineProbe('mac-m5', 5));
  const { executeOpsRemediateCore } = await import(CORE + 'ops-remediate-executor.js');

  await assert.rejects(
    executeOpsRemediateCore(
      env.host,
      {
        action_kind: 'restart_managed_node_service',
        step_key: 'w3-restart-mac',
        target_node_id: 'mac-m5',
        params: { consecutive_probe_failures: 9, offline_seconds: 3600 },
      },
      { localTaskRunId: 'task-mac', localParentRunId: 'run-mac' },
    ),
    (err: any) => {
      assert.equal(err.name, 'PolicyViolationError');
      assert.equal(err.code, 'ops_action_blocked');
      return true;
    },
  );
  assert.equal(env.restartCalls.length, 0);
  const rows = env.store.opsListRecentLedger(10, 'restart_managed_node_service');
  const row = rows.find((r: any) => r.targetNodeId === 'mac-m5');
  assert.ok(row, 'ledger row recorded');
  assert.equal(row.status, 'blocked');
});

test('auto-eligible managed node restart executes, verifies, and closes the circuit', async (t) => {
  const env = await makeEnv(t, { vps1: { count: 3, sinceMsAgo: 200_000 } });
  env.probes.set('vps1', offlineProbe('vps1', 3));
  const { executeOpsRemediateCore } = await import(CORE + 'ops-remediate-executor.js');

  const stats = (await executeOpsRemediateCore(
    env.host,
    {
      action_kind: 'restart_managed_node_service',
      step_key: 'w3-restart-vps1',
      target_node_id: 'vps1',
      params: {},
    },
    { localTaskRunId: 'task-1', localParentRunId: 'run-1' },
  )) as any;

  assert.equal(stats.executed, true);
  assert.equal(stats.verified, true);
  assert.equal(stats.action_kind, 'restart_managed_node_service');
  assert.equal(stats.decision, 'auto');
  assert.equal(env.restartCalls.length, 1);
  assert.equal(env.restartCalls[0]?.id, 'vps1');
  assert.equal(env.restartCalls[0]?.options.waitForOnline, true);
  assert.ok(typeof stats.ledger_id === 'string' && stats.ledger_id.length > 0);

  const circuit = env.store.opsGetCircuit('restart_managed_node_service');
  assert.ok(circuit === null || circuit.openUntil === null, 'circuit stays closed after success');
});

test('same step_key and parent run returns deduplicated result without re-executing', async (t) => {
  const env = await makeEnv(t, { vps1: { count: 3, sinceMsAgo: 200_000 } });
  env.probes.set('vps1', offlineProbe('vps1', 3));
  const { executeOpsRemediateCore } = await import(CORE + 'ops-remediate-executor.js');
  const req = {
    action_kind: 'restart_managed_node_service',
    step_key: 'w3-restart-vps1',
    target_node_id: 'vps1',
    params: {},
  };
  const opts = { localTaskRunId: 'task-1', localParentRunId: 'run-1' };

  const first = (await executeOpsRemediateCore(env.host, req, opts)) as any;
  assert.equal(first.executed, true);
  const second = (await executeOpsRemediateCore(env.host, req, opts)) as any;
  assert.equal(second.executed, false);
  assert.equal(second.deduplicated, true);
  assert.equal(second.verified, true);
  assert.equal(second.ledger_id, first.ledger_id);
  assert.equal(env.restartCalls.length, 1, 'restartNode still called exactly once');
});

test('anti-flap precheck aborts restart when target recovered while waiting', async (t) => {
  const env = await makeEnv(t, { vps1: { count: 3, sinceMsAgo: 200_000 } });
  env.probes.set('vps1', onlineProbe('vps1'));
  const { executeOpsRemediateCore } = await import(CORE + 'ops-remediate-executor.js');

  await assert.rejects(
    executeOpsRemediateCore(
      env.host,
      {
        action_kind: 'restart_managed_node_service',
        step_key: 'w3-restart-vps1',
        target_node_id: 'vps1',
        params: {},
      },
      { localTaskRunId: 'task-1', localParentRunId: 'run-1' },
    ),
    /ops_restart_aborted_target_healthy/,
  );
  assert.equal(env.restartCalls.length, 0, 'restartNode NOT called on recovered node');
  const rows = env.store.opsListRecentLedger(10, 'restart_managed_node_service');
  assert.ok(rows.some((r: any) => r.status === 'failed'));
});

test('require_approval without valid approval refuses loudly; valid human_approval envelope executes', async (t) => {
  const env = await makeEnv(t, { vps1: { count: 1, sinceMsAgo: 30_000 } });
  env.probes.set('vps1', offlineProbe('vps1', 1));
  const { executeOpsRemediateCore, computeOpsActionHash } = await import(
    CORE + 'ops-remediate-executor.js'
  );
  const baseReq = {
    action_kind: 'restart_managed_node_service',
    target_node_id: 'vps1',
    params: {},
  };
  const opts = { localTaskRunId: 'task-2', localParentRunId: 'run-2' };

  // Below anomaly threshold -> require_approval; no approval proof -> loud refusal.
  await assert.rejects(
    executeOpsRemediateCore(env.host, { ...baseReq, step_key: 'w3-restart-approval' }, opts),
    (err: any) => {
      assert.equal(err.name, 'PolicyViolationError');
      assert.equal(err.code, 'ops_approval_required');
      return true;
    },
  );
  assert.equal(env.restartCalls.length, 0);

  // Approval envelope with wrong action hash -> refused.
  const wrongHash = computeOpsActionHash('restart_managed_node_service', 'vps1', { bogus: 1 });
  await assert.rejects(
    executeOpsRemediateCore(
      env.host,
      {
        ...baseReq,
        step_key: 'w3-restart-approval',
        human_approval: {
          workflow_run_id: 'run-2',
          node_id: 'approve_restart',
          approver_id: 'operator-1',
          approved_at: new Date().toISOString(),
          action_hash: wrongHash,
        },
      },
      opts,
    ),
    (err: any) => err.code === 'ops_approval_required',
  );
  assert.equal(env.restartCalls.length, 0);

  // Valid approval envelope (hash over params as received) -> executes and records approver.
  env.probes.set('vps1', offlineProbe('vps1', 1));
  const actionHash = computeOpsActionHash('restart_managed_node_service', 'vps1', baseReq.params);
  const stats = (await executeOpsRemediateCore(
    env.host,
    {
      ...baseReq,
      step_key: 'w3-restart-approval',
      human_approval: {
        workflow_run_id: 'run-2',
        node_id: 'approve_restart',
        approver_id: 'operator-1',
        approved_at: new Date().toISOString(),
        action_hash: actionHash,
      },
    },
    opts,
  )) as any;
  assert.equal(stats.executed, true);
  assert.equal(stats.verified, true);
  assert.equal(stats.decision, 'human_approved');
  assert.equal(stats.verification?.['approver'], 'operator-1');
  assert.equal(env.restartCalls.length, 1);

  // Workflow-stage approval path via host.getApprovalStageState override.
  const env2 = await makeEnv(t, { vps1: { count: 1, sinceMsAgo: 30_000 } });
  env2.probes.set('vps1', offlineProbe('vps1', 1));
  env2.host.getApprovalStageState = () => ({
    status: 'succeeded',
    approvalStatus: 'approved',
    approverId: 'operator-2',
    reviewInputs: { target_node_id: 'vps1' },
  });
  const stats2 = (await executeOpsRemediateCore(
    env2.host,
    {
      ...baseReq,
      step_key: 'w3-restart-stage-approval',
      workflow_run_id: 'run-3',
      approval_node_id: 'approve_restart',
    },
    { localTaskRunId: 'task-3', localParentRunId: 'run-3' },
  )) as any;
  assert.equal(stats2.executed, true);
  assert.equal(stats2.verification?.['approver'], 'operator-2');
  assert.equal(env2.restartCalls.length, 1);
});

test('release_rollout scope nodes requires approved stage reviewInputs.target_nodes coverage', async (t) => {
  const env = await makeEnv(t);
  const { executeOpsRemediateCore } = await import(CORE + 'ops-remediate-executor.js');
  const baseReq = {
    action_kind: 'release_rollout',
    step_key: 'w4-remaining',
    params: { scope: 'nodes', target_tag: 'v9.9.9', target_nodes: ['vps1', 'vps2'] },
    workflow_run_id: 'wfr-release-1',
    approval_node_id: 'approve_remaining',
  };
  const opts = { localTaskRunId: 'task-r1', localParentRunId: 'wfr-release-1' };

  // Approved stage but review inputs do not cover every executed target node.
  env.host.getApprovalStageState = () => ({
    status: 'succeeded',
    approvalStatus: 'approved',
    approverId: 'release-manager-1',
    reviewInputs: { target_nodes: ['vps1'] },
  });
  await assert.rejects(
    executeOpsRemediateCore(env.host, baseReq, opts),
    (err: any) => {
      assert.equal(err.name, 'PolicyViolationError');
      assert.equal(err.code, 'ops_approval_scope_mismatch');
      return true;
    },
  );

  // Missing target_nodes review inputs entirely -> still refused.
  env.host.getApprovalStageState = () => ({
    status: 'succeeded',
    approvalStatus: 'approved',
    approverId: 'release-manager-1',
    reviewInputs: { plan_summary: 'x' },
  });
  await assert.rejects(
    executeOpsRemediateCore(env.host, { ...baseReq, step_key: 'w4-remaining-b' }, opts),
    (err: any) => err.code === 'ops_approval_scope_mismatch',
  );

  // Empty target list for a nodes-scope rollout -> refused (never an empty rollout).
  await assert.rejects(
    executeOpsRemediateCore(
      env.host,
      {
        ...baseReq,
        step_key: 'w4-remaining-c',
        params: { scope: 'nodes', target_tag: 'v9.9.9', target_nodes: [] },
      },
      opts,
    ),
    (err: any) => err.code === 'ops_approval_scope_mismatch',
  );

  // Full coverage (approve_remaining semantics: remaining_node_ids) -> executes.
  env.host.getApprovalStageState = () => ({
    status: 'succeeded',
    approvalStatus: 'approved',
    approverId: 'release-manager-1',
    reviewInputs: { target_nodes: ['vps1', 'vps2'], promote_remaining: 'manual' },
  });
  const stats = (await executeOpsRemediateCore(
    env.host,
    { ...baseReq, step_key: 'w4-remaining-d' },
    opts,
  )) as any;
  assert.equal(stats.executed, true);
  assert.equal(stats.verified, true);
  assert.equal(stats.verification?.['approver'], 'release-manager-1');
  assert.deepEqual(stats.result?.['params']?.['target_nodes'], ['vps1', 'vps2']);

  // after_canary auto-promotion: approve_phase1 review inputs carry the
  // remaining set (phase1_approval_target_nodes) -> covered without a second stage.
  env.host.getApprovalStageState = () => ({
    status: 'succeeded',
    approvalStatus: 'approved',
    approverId: 'release-manager-1',
    reviewInputs: { target_nodes: ['vps1', 'vps2'], promote_remaining: 'after_canary' },
  });
  const stats2 = (await executeOpsRemediateCore(
    env.host,
    { ...baseReq, step_key: 'w4-remaining-e', approval_node_id: 'approve_phase1' },
    opts,
  )) as any;
  assert.equal(stats2.executed, true);

  // Phase1 (scope 'all') stays a plain stage-approval check: no target_nodes
  // coverage required on the approval review inputs.
  env.host.getApprovalStageState = () => ({
    status: 'succeeded',
    approvalStatus: 'approved',
    approverId: 'release-manager-1',
    reviewInputs: { target_nodes: ['gcp-us'], promote_remaining: 'manual' },
  });
  const stats3 = (await executeOpsRemediateCore(
    env.host,
    {
      action_kind: 'release_rollout',
      step_key: 'w4-phase1',
      params: { scope: 'all', target_tag: 'v9.9.9', target_nodes: ['gcp-us'] },
      workflow_run_id: 'wfr-release-1',
      approval_node_id: 'approve_phase1',
    },
    opts,
  )) as any;
  assert.equal(stats3.executed, true);
});

test('two consecutive failures open the circuit persisted in SQLite', async (t) => {
  const env = await makeEnv(t, {
    vps1: { count: 3, sinceMsAgo: 200_000 },
    vps2: { count: 3, sinceMsAgo: 200_000 },
  });
  // Cooldown and daily caps are per-node, while the circuit is per action
  // kind: two failing auto restarts on different nodes trip the breaker.
  for (const id of ['vps1', 'vps2']) {
    const failing = offlineProbe(id, 3);
    failing.__restartError = new Error('restart transport exploded');
    env.probes.set(id, failing);
  }
  const { executeOpsRemediateCore } = await import(CORE + 'ops-remediate-executor.js');
  const { evaluateOpsActionPreview } = await import(CORE + 'ops-fleet-service.js');

  for (const [stepKey, nodeId] of [
    ['w3-restart-a', 'vps1'],
    ['w3-restart-b', 'vps2'],
  ] as const) {
    await assert.rejects(
      executeOpsRemediateCore(
        env.host,
        {
          action_kind: 'restart_managed_node_service',
          step_key: stepKey,
          target_node_id: nodeId,
          params: {},
        },
        { localTaskRunId: 'task-cb', localParentRunId: 'run-cb' },
      ),
      /restart transport exploded|ops_postcheck_failed/,
    );
  }
  assert.equal(env.restartCalls.length, 2);

  // Simulated service restart: same stateStore, fresh call -> circuit_open demands approval.
  const preview = (await evaluateOpsActionPreview(env.host, {
    action_kind: 'restart_managed_node_service',
    target_node_id: 'vps1',
    params: { consecutive_probe_failures: 5, offline_seconds: 900 },
  })) as any;
  assert.equal(preview.decision, 'require_approval');
  assert.ok(preview.reasons.includes('circuit_open'));
});

test('fleet snapshot carries counts, offenders, signature, and suggested remediation', async (t) => {
  const { KESTRELDOCK_VERSION } = await import(CORE + 'version.js');
  const env = await makeEnv(t, { vps1: { count: 3, sinceMsAgo: 250_000 } });
  env.probes.set('vps1', { ...offlineProbe('vps1', 3), info: { version: '0.0.1' } });
  env.probes.set('vps2', onlineProbe('vps2', KESTRELDOCK_VERSION));
  env.probes.set('mac-m5', onlineProbe('mac-m5', KESTRELDOCK_VERSION));
  const { buildHubAuthoritativeFleetSnapshot } = await import(CORE + 'ops-fleet-service.js');

  const snapshot = (await buildHubAuthoritativeFleetSnapshot(env.host, { refresh: true })) as any;

  assert.equal(snapshot.scope, 'hub_fleet');
  assert.equal(snapshot.view, 'local_direct');
  assert.equal(snapshot.hub_node_id, 'kdk-hub');
  assert.equal(snapshot.hub_version, KESTRELDOCK_VERSION);
  assert.equal(snapshot.hub_healthy, true);
  assert.equal(snapshot.counts.total, 4);
  assert.equal(snapshot.counts.online, 3);
  assert.equal(snapshot.counts.offline, 1);
  assert.equal(snapshot.counts.newly_offline_managed_count, 1);
  assert.equal(snapshot.first_offender_node_id, 'vps1');
  assert.equal(snapshot.suggested_remediation.action_kind, 'restart_managed_node_service');
  assert.equal(snapshot.suggested_remediation.target_node_id, 'vps1');
  assert.ok(snapshot.suggested_remediation.params.offline_seconds >= 180);
  assert.ok(snapshot.suggested_remediation.params.consecutive_probe_failures >= 3);
  assert.ok(typeof snapshot.fleet_signature === 'string' && snapshot.fleet_signature.length > 0);
  assert.deepEqual(snapshot.offline_node_ids, ['vps1']);
  assert.ok(Array.isArray(snapshot.version_mismatches));

  const hubEntry = snapshot.nodes.find((n: any) => n.id === 'kdk-hub');
  assert.ok(hubEntry, 'local Hub node included');
  assert.equal(hubEntry.is_hub, true);
  assert.equal(hubEntry.online, true);
  assert.equal(hubEntry.version, KESTRELDOCK_VERSION);

  const vpsEntry = snapshot.nodes.find((n: any) => n.id === 'vps1');
  assert.equal(vpsEntry.managed, true);
  assert.equal(vpsEntry.purpose, 'production');
  assert.equal(vpsEntry.deploy_enabled, true);
  assert.equal(vpsEntry.consecutive_probe_failures, 3);
  assert.ok(vpsEntry.offline_seconds >= 200);
});

test('node diagnostics rejects unknown nodes and reports safety metadata', async (t) => {
  const env = await makeEnv(t, { vps1: { count: 3, sinceMsAgo: 220_000 } });
  env.probes.set('vps1', offlineProbe('vps1', 3));
  const { buildHubNodeDiagnostics } = await import(CORE + 'ops-fleet-service.js');

  await assert.rejects(
    buildHubNodeDiagnostics(env.host, 'not-a-node'),
    (err: any) => {
      assert.equal(err.name, 'PolicyViolationError');
      assert.equal(err.code, 'unknown_node');
      return true;
    },
  );

  const stats = (await buildHubNodeDiagnostics(env.host, 'vps1')) as any;
  assert.equal(stats.node_id, 'vps1');
  assert.equal(stats.online, false);
  assert.equal(stats.managed, true);
  assert.equal(stats.purpose, 'production');
  assert.equal(stats.deploy_enabled, true);
  assert.equal(stats.consecutive_probe_failures, 3);
  assert.ok(stats.offline_seconds >= 200);
  assert.equal(stats.source_scope, 'hub_federation_probe');
});

test("policy preview for action_kind 'none' is empty and blocked", async (t) => {
  const env = await makeEnv(t);
  const { evaluateOpsActionPreview } = await import(CORE + 'ops-fleet-service.js');
  const preview = (await evaluateOpsActionPreview(env.host, { action_kind: 'none' })) as any;
  assert.equal(preview.empty, true);
  assert.equal(preview.decision, 'blocked');
  assert.deepEqual(preview.reasons, ['no_action_suggested']);
});

test('computeOpsActionHash is order-independent over canonical JSON', async (t) => {
  const { computeOpsActionHash } = await import(CORE + 'ops-remediate-executor.js');
  const h1 = computeOpsActionHash('restart_managed_node_service', 'vps1', {
    offline_seconds: 300,
    nested: { b: 2, a: 1 },
  });
  const h2 = computeOpsActionHash('restart_managed_node_service', 'vps1', {
    nested: { a: 1, b: 2 },
    offline_seconds: 300,
  });
  assert.equal(h1, h2);
  const h3 = computeOpsActionHash('restart_managed_node_service', 'vps1', { offline_seconds: 301 });
  assert.notEqual(h1, h3);
  assert.match(h1, /^[0-9a-f]{64}$/);
});

test('hygiene_temp_cleanup plans and quarantines stale sandbox dirs with real verification', async (t) => {
  const env = await makeEnv(t);
  const tmpRoot = path.join(env.tmp, 'tmp-root');
  fs.mkdirSync(tmpRoot, { recursive: true });
  env.host.getTmpDir = () => tmpRoot;
  const staleDir = path.join(tmpRoot, 'kestreldock-sandbox-run-dir-stale01');
  fs.mkdirSync(staleDir, { recursive: true });
  fs.writeFileSync(path.join(staleDir, 'leftover.txt'), 'x');
  const staleMs = Date.now() - 25 * 60 * 60 * 1000;
  fs.utimesSync(staleDir, new Date(staleMs), new Date(staleMs));

  const { executeOpsRemediateCore } = await import(CORE + 'ops-remediate-executor.js');
  const stats = (await executeOpsRemediateCore(
    env.host,
    {
      action_kind: 'hygiene_temp_cleanup',
      step_key: 'w5-hygiene-temp',
      params: {},
    },
    { localTaskRunId: 'task-hy', localParentRunId: 'run-hy' },
  )) as any;

  assert.equal(stats.executed, true);
  assert.equal(stats.verified, true);
  assert.equal(stats.result.moved_count, 1);
  assert.equal(fs.existsSync(staleDir), false, 'stale dir moved to quarantine');
  assert.ok(fs.existsSync(stats.result.job_dir));
});

test('idempotency_scope dedups across different localTaskRunId values', async (t) => {
  const env = await makeEnv(t, { vps1: { count: 3, sinceMsAgo: 200_000 } });
  env.probes.set('vps1', offlineProbe('vps1', 3));
  const { executeOpsRemediateCore } = await import(CORE + 'ops-remediate-executor.js');

  const first = (await executeOpsRemediateCore(
    env.host,
    {
      action_kind: 'restart_managed_node_service',
      step_key: 'w6-restart-vps1',
      target_node_id: 'vps1',
      idempotency_scope: 'wf-run-42',
      params: {},
    },
    { localTaskRunId: 'task-A', localParentRunId: null },
  )) as any;
  assert.equal(first.executed, true);
  assert.equal(first.verified, true);

  const second = (await executeOpsRemediateCore(
    env.host,
    {
      action_kind: 'restart_managed_node_service',
      step_key: 'w6-restart-vps1',
      target_node_id: 'vps1',
      idempotency_scope: 'wf-run-42',
      params: {},
    },
    { localTaskRunId: 'task-B', localParentRunId: 'run-B' },
  )) as any;
  assert.equal(second.executed, false);
  assert.equal(second.deduplicated, true);
  assert.equal(second.verified, true);
  assert.equal(env.restartCalls.length, 1, 'restart ran exactly once across scopes');
});

test('idempotency key reuse for a different action or params rejects with ops_idempotency_mismatch', async (t) => {
  const env = await makeEnv(t, { vps1: { count: 3, sinceMsAgo: 200_000 } });
  env.probes.set('vps1', offlineProbe('vps1', 3));
  const { executeOpsRemediateCore } = await import(CORE + 'ops-remediate-executor.js');
  const opts = { localTaskRunId: 'task-idem', localParentRunId: 'run-idem' };

  // Succeeded restart row for vps1 under key ('run-idem:step-idem').
  const first = (await executeOpsRemediateCore(
    env.host,
    {
      action_kind: 'restart_managed_node_service',
      step_key: 'step-idem',
      target_node_id: 'vps1',
      params: {},
    },
    opts,
  )) as any;
  assert.equal(first.executed, true);

  // Same key, DIFFERENT target node -> identity mismatch, zero side effects.
  await assert.rejects(
    executeOpsRemediateCore(
      env.host,
      {
        action_kind: 'restart_managed_node_service',
        step_key: 'step-idem',
        target_node_id: 'vps2',
        params: {},
      },
      opts,
    ),
    (err: any) => {
      assert.equal(err.name, 'PolicyViolationError');
      assert.equal(err.code, 'ops_idempotency_mismatch');
      return true;
    },
  );
  assert.equal(env.restartCalls.length, 1, 'restartNode NOT called on mismatched key');

  // Same key, DIFFERENT action kind -> identity mismatch.
  await assert.rejects(
    executeOpsRemediateCore(
      env.host,
      { action_kind: 'hub_cache_warm', step_key: 'step-idem', params: { target_tag: 'v9.9.9' } },
      opts,
    ),
    (err: any) => err.code === 'ops_idempotency_mismatch',
  );

  // release_rollout: same action but DIFFERENT target_tag param -> mismatch.
  let releaseCalls = 0;
  env.host.executeReleaseRollout = async (params: Record<string, unknown>) => {
    releaseCalls += 1;
    return { result: { ok: true, params }, verification: {}, verified: true };
  };
  const { createHash } = await import('node:crypto');
  const idemKey = createHash('sha256').update('run-idem-rel:step-idem-rel').digest('hex');
  env.store.opsInsertLedger({
    ledgerId: 'led-idem-rel',
    idempotencyKey: idemKey,
    actionKind: 'release_rollout',
    targetNodeId: null,
    decision: 'require_approval',
    status: 'succeeded',
    reasons: [],
    params: { scope: 'all', target_tag: 'v9.9.9', target_nodes: ['gcp-us'] },
    result: {},
    verification: { verified: true },
    workflowRunId: null,
    approvalNodeId: null,
    initiator: 'workflow',
    actor: 'ops-autonomy',
    startedAt: null,
    finishedAt: null,
  });
  await assert.rejects(
    executeOpsRemediateCore(
      env.host,
      {
        action_kind: 'release_rollout',
        step_key: 'step-idem-rel',
        params: { scope: 'all', target_tag: 'v9.9.10', target_nodes: ['gcp-us'] },
      },
      { localTaskRunId: 'task-idem-rel', localParentRunId: 'run-idem-rel' },
    ),
    (err: any) => err.code === 'ops_idempotency_mismatch',
  );
  assert.equal(releaseCalls, 0, 'executeReleaseRollout NOT called on mismatched key');

  // Positive regression: a failed row reopens when only the volatile
  // restart-observation fields changed between attempts. The failed attempt
  // trips the 45-minute cooldown, so the retry carries a valid approval
  // envelope; the identity check must still match the stored row.
  const env2 = await makeEnv(t, { vps1: { count: 3, sinceMsAgo: 200_000 } });
  const failing = offlineProbe('vps1', 3);
  failing.__restartError = new Error('restart transport exploded');
  env2.probes.set('vps1', failing);
  const { computeOpsActionHash } = await import(CORE + 'ops-remediate-executor.js');
  const retryOpts = { localTaskRunId: 'task-idem2', localParentRunId: 'run-idem2' };
  await assert.rejects(
    executeOpsRemediateCore(
      env2.host,
      {
        action_kind: 'restart_managed_node_service',
        step_key: 'step-idem2',
        target_node_id: 'vps1',
        params: { offline_seconds: 200 },
      },
      retryOpts,
    ),
    /restart transport exploded/,
  );
  delete failing.__restartError;
  const retryParams = { offline_seconds: 950, consecutive_probe_failures: 5 };
  const retried = (await executeOpsRemediateCore(
    env2.host,
    {
      action_kind: 'restart_managed_node_service',
      step_key: 'step-idem2',
      target_node_id: 'vps1',
      // Fresh observation numbers after a restart-condition refresh: must
      // still match the stored row (volatile keys are stripped).
      params: retryParams,
      human_approval: {
        workflow_run_id: 'run-idem2',
        node_id: 'approve_restart',
        approver_id: 'operator-3',
        approved_at: new Date().toISOString(),
        action_hash: computeOpsActionHash('restart_managed_node_service', 'vps1', retryParams),
      },
    },
    retryOpts,
  )) as any;
  assert.equal(retried.executed, true);
  assert.equal(retried.verified, true);
  // The failed attempt also recorded its restartNode call (the mock pushes
  // before throwing); the retry is the second call.
  assert.equal(env2.restartCalls.length, 2);
  assert.equal(env2.restartCalls[1]?.id, 'vps1');
});

test('restart stage approval binds to the approved target node (fail closed on mismatch)', async (t) => {
  const env = await makeEnv(t, { vps1: { count: 1, sinceMsAgo: 30_000 } });
  env.probes.set('vps1', offlineProbe('vps1', 1));
  const { executeOpsRemediateCore } = await import(CORE + 'ops-remediate-executor.js');
  const baseReq = {
    action_kind: 'restart_managed_node_service',
    target_node_id: 'vps1',
    params: {},
    workflow_run_id: 'wfr-restart-1',
    approval_node_id: 'human_gate',
  };
  const opts = { localTaskRunId: 'task-s1', localParentRunId: 'wfr-restart-1' };

  // Approved stage that bound a DIFFERENT node -> refuse, zero restarts.
  env.host.getApprovalStageState = () => ({
    status: 'succeeded',
    approvalStatus: 'approved',
    approverId: 'operator-7',
    reviewInputs: { target_node_id: 'vps-other' },
  });
  await assert.rejects(
    executeOpsRemediateCore(env.host, { ...baseReq, step_key: 'w3-restart-s1' }, opts),
    (err: any) => {
      assert.equal(err.name, 'PolicyViolationError');
      assert.equal(err.code, 'ops_approval_scope_mismatch');
      return true;
    },
  );
  assert.equal(env.restartCalls.length, 0, 'restartNode NOT called for mismatched approval target');

  // Stage without any target binding (custom workflow) -> fail closed.
  env.host.getApprovalStageState = () => ({
    status: 'succeeded',
    approvalStatus: 'approved',
    approverId: 'operator-7',
    reviewInputs: { reasons: ['x'] },
  });
  await assert.rejects(
    executeOpsRemediateCore(env.host, { ...baseReq, step_key: 'w3-restart-s1b' }, opts),
    (err: any) => err.code === 'ops_approval_scope_mismatch',
  );
  assert.equal(env.restartCalls.length, 0);

  // Matching target binding -> executes under the human_approved decision.
  env.host.getApprovalStageState = () => ({
    status: 'succeeded',
    approvalStatus: 'approved',
    approverId: 'operator-7',
    reviewInputs: { target_node_id: 'vps1', reasons: ['r'] },
  });
  const stats = (await executeOpsRemediateCore(
    env.host,
    { ...baseReq, step_key: 'w3-restart-s1c' },
    opts,
  )) as any;
  assert.equal(stats.executed, true);
  assert.equal(stats.decision, 'human_approved');
  assert.equal(stats.verification?.['approver'], 'operator-7');
  assert.equal(env.restartCalls.length, 1);
});

test('cleanup execution clamps caller max_bytes/max_items to configured policy caps', async (t) => {
  const env = await makeEnv(t);
  const { saveOpsAutonomyConfig, defaultOpsAutonomyConfig } = await import(
    CORE + 'ops-autonomy-config.js'
  );
  const base = defaultOpsAutonomyConfig();
  saveOpsAutonomyConfig(path.join(env.userDataDir, 'ops-autonomy.yaml'), {
    ...base,
    actions: {
      ...base.actions,
      hygiene_temp_cleanup: {
        ...base.actions.hygiene_temp_cleanup,
        max_items_per_run: 30,
        max_bytes_per_run: 2048,
      },
      retention_quarantine_apply: {
        ...base.actions.retention_quarantine_apply,
        max_bytes_per_run: 2048,
      },
    },
  });
  const { executeOpsRemediateCore } = await import(CORE + 'ops-remediate-executor.js');

  // hygiene_temp_cleanup: 40 stale dirs × 100 bytes each; the caller asks for
  // 1e15 bytes / 1000 items, but the cfg caps (2048 bytes / 30 items) win.
  const tmpRoot = path.join(env.tmp, 'tmp-clamp-root');
  fs.mkdirSync(tmpRoot, { recursive: true });
  env.host.getTmpDir = () => tmpRoot;
  const staleMs = Date.now() - 25 * 60 * 60 * 1000;
  for (let i = 0; i < 40; i += 1) {
    const dir = path.join(tmpRoot, `kestreldock-sandbox-run-dir-clamp${String(i).padStart(2, '0')}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'leftover.bin'), 'x'.repeat(100));
    fs.utimesSync(dir, new Date(staleMs), new Date(staleMs));
  }
  const hygiene = (await executeOpsRemediateCore(
    env.host,
    {
      action_kind: 'hygiene_temp_cleanup',
      step_key: 'w5-hygiene-clamp',
      params: { max_bytes: 1e15, max_items: 1000 },
    },
    { localTaskRunId: 'task-clamp-1', localParentRunId: 'run-clamp-1' },
  )) as any;
  assert.equal(hygiene.executed, true);
  assert.ok(hygiene.result.moved_count <= 30, `moved_count ${hygiene.result.moved_count} <= 30`);
  assert.ok(hygiene.result.moved_bytes <= 2048, `moved_bytes ${hygiene.result.moved_bytes} <= 2048`);

  // retention_quarantine_apply: the bounded apply seam receives the clamped
  // cap — with the caller override, and with the caller omitting it. The
  // plan bytes drop after the apply so the postcheck verifies a real move.
  const applyCalls: Array<Record<string, unknown>> = [];
  // Per execution the plan runs three times: policy preview, pre-plan, post-plan.
  const planScript = [100, 100, 0, 100, 100, 0];
  let planCalls = 0;
  env.host.runLifecyclePlan = async () => {
    const remaining = planScript[Math.min(planCalls, planScript.length - 1)]!;
    planCalls += 1;
    return {
      generatedAt: new Date().toISOString(),
      mode: 'dry_run',
      candidateCount: remaining > 0 ? 1 : 0,
      candidateBytes: remaining,
      protectedCount: 0,
      skippedCount: 0,
      candidates: [],
      inventory: {},
      warnings: [],
    };
  };
  env.host.runLifecycleApplyBounded = async (opts: Record<string, unknown>) => {
    applyCalls.push(opts);
    return {
      jobId: 'job-clamp',
      movedCount: 1,
      movedBytes: 100,
      quarantineUntil: new Date(Date.now() + 86_400_000).toISOString(),
      failures: [],
    };
  };
  const retention = (await executeOpsRemediateCore(
    env.host,
    {
      action_kind: 'retention_quarantine_apply',
      step_key: 'w5-retention-clamp',
      params: { max_bytes: 1e15 },
    },
    { localTaskRunId: 'task-clamp-2', localParentRunId: 'run-clamp-2' },
  )) as any;
  assert.equal(retention.executed, true);
  assert.equal(applyCalls.length, 1);
  assert.ok(Number(applyCalls[0]?.['maxBytes']) <= 2048, 'caller 1e15 clamped to the cfg cap');

  const retentionDefault = (await executeOpsRemediateCore(
    env.host,
    {
      action_kind: 'retention_quarantine_apply',
      step_key: 'w5-retention-clamp-default',
      params: {},
    },
    { localTaskRunId: 'task-clamp-3', localParentRunId: 'run-clamp-3' },
  )) as any;
  assert.equal(retentionDefault.executed, true);
  assert.equal(applyCalls.length, 2);
  assert.equal(applyCalls[1]?.['maxBytes'], 2048, 'omitted caller cap falls back to the cfg cap');
});
