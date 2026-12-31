import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isTaskRetryIdempotent } from '../../dispatcher/core/task-recovery.js';
import { TaskLifecycleRunner } from '../../dispatcher/core/dispatcher/execution/task-lifecycle-runner.js';
import {
  remediateMcpTimeoutMs,
  HUB_RESTART_REMEDIATE_TIMEOUT_MS,
  HUB_DEFAULT_REMEDIATE_TIMEOUT_MS,
} from '../../dispatcher/core/ops-tool-runtime.js';
import { OpsHubClient, OpsHubClientError } from '../../dispatcher/core/ops-hub-client.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { executeOpsRemediateCore, computeOpsActionHash } from '../../dispatcher/core/ops-remediate-executor.js';
import { buildHubAuthoritativeFleetSnapshot } from '../../dispatcher/core/ops-fleet-service.js';
import { StateStore } from '../../dispatcher/core/state-store.js';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('A1: ops_remediate and ops_execute_action are never treated as retry-idempotent even on idempotent roles', () => {
  assert.equal(isTaskRetryIdempotent(true, 'ops_remediate'), false);
  assert.equal(isTaskRetryIdempotent(true, 'ops_execute_action'), false);
  assert.equal(isTaskRetryIdempotent(true, 'shell_exec'), true);
  assert.equal(isTaskRetryIdempotent(false, 'shell_exec'), false);

  for (const [tool, expectedSchedule] of [['ops_remediate', false], ['shell_exec', true]] as const) {
    const retryTimers = new Map<string, NodeJS.Timeout>();
    const statuses: string[] = [];
    const fake = {
      retryTimers,
      isClosed: () => false,
      stateStore: {
        getTask: () => ({ status: 'running', maxRetries: 2, priority: 50 }),
        transitionStatus: (_id: string, st: string) => { statuses.push(st); return {}; },
        appendEvent: () => ({}),
      },
      config: { dispatcher: { retryBaseDelayMs: 1000 } },
      scheduler: { enqueue: () => Promise.resolve() },
    };
    const runner = new TaskLifecycleRunner(fake as never, {
      formatTaskView: () => ({} as never),
      dispatchTask: () => Promise.reject(new Error('unused')),
      cancelTask: () => Promise.resolve(null),
    });
    const ok = runner.tryScheduleRetry({
      runId: `run_${tool}`,
      role: { id: 'general/tool_runner', name: 'tool_runner', idempotent: true } as never,
      adapter: { id: 'tool', kind: 'tool' } as never,
      request: { inputs: { tool } } as never,
      workspacePath: process.cwd(),
      timeoutMs: 1000,
      attempt: 1,
      errorCode: 'worker_error',
      errorMessage: 'simulated timeout',
    });
    assert.equal(ok, expectedSchedule, `${tool} retry schedule mismatch`);
    assert.equal(retryTimers.size, expectedSchedule ? 1 : 0);
    if (expectedSchedule) {
      for (const t of retryTimers.values()) clearTimeout(t);
    } else {
      assert.ok(!statuses.includes('retry_wait'), 'non-replayable ops tool must never enter retry_wait');
    }
  }
});

test('A2: remediation MCP timeouts are budgeted above server restart wait and below stage timeout', () => {
  assert.equal(HUB_RESTART_REMEDIATE_TIMEOUT_MS, 150_000);
  assert.ok(HUB_RESTART_REMEDIATE_TIMEOUT_MS > 120_000);
  assert.ok(HUB_RESTART_REMEDIATE_TIMEOUT_MS < 180_000);
  assert.equal(remediateMcpTimeoutMs('restart_managed_node_service'), HUB_RESTART_REMEDIATE_TIMEOUT_MS);
  assert.equal(remediateMcpTimeoutMs('hygiene_temp_cleanup'), HUB_DEFAULT_REMEDIATE_TIMEOUT_MS);
});

test('A2: OpsHubClient surfaces clean inner ops error codes/messages and clear timeout reason', async () => {
  const c1 = new OpsHubClient({ hubUrl: 'http://127.0.0.1:8799/mcp', token: 'tok-test-12345678' });
  (c1 as unknown as Record<string, unknown>)['connectPromise'] = Promise.resolve();
  (c1 as unknown as Record<string, unknown>)['client'] = {
    callTool: async () => ({
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: { code: 'restart_node_unreachable', message: '目标节点 HTTP 不可达，请先恢复网络' } }, null, 2) }],
    }),
  };
  await assert.rejects(
    () => c1.callToolJson('ops_execute_action', {}),
    (err: unknown) => {
      assert.ok(err instanceof OpsHubClientError);
      assert.equal(err.code, 'restart_node_unreachable');
      assert.equal(err.message, '目标节点 HTTP 不可达，请先恢复网络');
      assert.ok(!err.message.includes('"error"'), 'message must not be a raw JSON error envelope');
      return true;
    },
  );

  const c2 = new OpsHubClient({ hubUrl: 'http://127.0.0.1:8799/mcp', token: 'tok-test-12345678' });
  (c2 as unknown as Record<string, unknown>)['connectPromise'] = Promise.resolve();
  (c2 as unknown as Record<string, unknown>)['client'] = {
    callTool: async () => {
      const e = new Error('Request timed out'); e.name = 'TimeoutError'; throw e;
    },
  };
  await assert.rejects(
    () => c2.callToolJson('ops_execute_action', {}, { timeoutMs: 150_000 }),
    (err: unknown) => {
      assert.ok(err instanceof OpsHubClientError);
      assert.equal(err.code, 'hub_unreachable');
      assert.ok(err.message.includes('timed out after 150000ms'));
      assert.ok(err.message.includes('outcome may be uncertain'));
      return true;
    },
  );
});

test('B1: NodeFederationManager.restartNode turns timeout and connection failure into restart_node_unreachable', async () => {
  const tmp = tmpDir('kdk-restart-b1-');
  const server = http.createServer(() => {
    // Intentionally never respond until aborted
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  // Reserve & close another port so we get a guaranteed refused port
  const closedSrv = http.createServer();
  await new Promise<void>((resolve) => closedSrv.listen(0, '127.0.0.1', () => resolve()));
  const closedPort = (closedSrv.address() as { port: number }).port;
  await new Promise<void>((resolve) => closedSrv.close(() => resolve()));

  try {
    const fed = new NodeFederationManager(path.join(tmp, 'nodes.yaml'), { localNodeId: 'hub-node' });
    await fed.saveNode({
      id: 'slow-target',
      url: `http://127.0.0.1:${port}`,
      token: 'tok-test-12345678',
      trust_zone: 'private_lan',
      allow_private_http: true,
    });
    await assert.rejects(
      () => fed.restartNode('slow-target', { timeoutMs: 350, waitForOnline: false }),
      (err: unknown) => {
        assert.ok(err instanceof PolicyViolationError);
        assert.equal(err.code, 'restart_node_unreachable');
        assert.ok(!err.message.includes('This operation was aborted'), 'opaque default AbortError message must not leak');
        assert.ok(err.message.includes('无响应'));
        return true;
      },
    );

    await fed.saveNode({
      id: 'dead-port-target',
      url: `http://127.0.0.1:${closedPort}`,
      token: 'tok-test-12345678',
      trust_zone: 'private_lan',
      allow_private_http: true,
    });
    await assert.rejects(
      () => fed.restartNode('dead-port-target', { timeoutMs: 1500, waitForOnline: false }),
      (err: unknown) => {
        assert.ok(err instanceof PolicyViolationError);
        assert.equal(err.code, 'restart_node_unreachable');
        assert.ok(err.message.includes('无法连接'));
        return true;
      },
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const PROFILE_YAML = `schema_version: 1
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
`;

function offlineProbe(id: string, failures = 4) {
  return {
    node: { id },
    online: false,
    latencyMs: 4001,
    info: undefined,
    error: 'probe timeout',
    checkedAt: new Date().toISOString(),
    circuit: { nodeId: id, state: failures >= 3 ? 'open' : 'closed', consecutiveFailures: failures, openUntil: null, lastError: 'probe timeout' },
  };
}

function makeOpsHost(tmp: string, store: StateStore) {
  const userDataDir = path.join(tmp, 'data');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(path.join(userDataDir, 'deployment-profiles.yaml'), PROFILE_YAML, { mode: 0o600 });
  // Deliberately NO ops-preflight-state.json — mirrors production Hub state.
  const probes = new Map<string, Record<string, unknown>>();
  const host: Record<string, any> = {
    nodeFederation: {
      localNodeId: 'kdk-hub',
      listNodes: () => [
        { id: 'vps1', url: 'http://127.0.0.1:1', enabled: true },
        { id: 'laptop2', url: 'http://127.0.0.1:2', enabled: true },
      ],
      probeAllNodes: async () => [],
      probeNode: async (id: string) => probes.get(id) ?? null,
      restartNode: async () => ({ ok: true }),
    },
    stateStore: store,
    config: { paths: { nodesFile: path.join(userDataDir, 'nodes.yaml'), userDataDir, runsDir: path.join(tmp, 'runs') }, lifecycle: {} },
    listActiveRunIds: () => new Set<string>(),
    getWorkspacesDir: () => path.join(tmp, 'workspaces'),
    runLifecyclePlan: async () => ({ candidateCount: 0, candidateBytes: 0 }),
    runLifecycleApplyBounded: async () => ({ movedCount: 0 }),
    auditReleaseCache: async () => ({}),
    warmReleaseCache: async () => ({}),
    executeReleaseRollout: async () => ({}),
    executeHubServiceRestart: async () => ({}),
    setRoleConcurrencyLimit: async () => ({}),
  };
  return { host, probes, userDataDir };
}

test('B2: ops-remediate executor translates raw restart abort into restart_node_unreachable and records failed ledger', async () => {
  const tmp = tmpDir('kdk-restart-b2-');
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    const { host, probes } = makeOpsHost(tmp, store);
    host.nodeFederation.restartNode = async () => { throw new Error('This operation was aborted'); };
    probes.set('vps1', offlineProbe('vps1', 4));

    const params = { offline_seconds: 200, consecutive_probe_failures: 4 };
    await assert.rejects(
      () => executeOpsRemediateCore(
        host as never,
        {
          action_kind: 'restart_managed_node_service',
          target_node_id: 'vps1',
          step_key: 'restart_test',
          params,
          human_approval: {
            workflow_run_id: 'wfr_test',
            node_id: 'gate',
            approver_id: 'tester',
            approved_at: new Date().toISOString(),
            action_hash: computeOpsActionHash('restart_managed_node_service', 'vps1', params),
          },
        },
        { localTaskRunId: 'run_test_b2', localParentRunId: null },
      ),
      (err: unknown) => {
        assert.ok(err instanceof PolicyViolationError);
        assert.equal(err.code, 'restart_node_unreachable');
        assert.ok(!err.message.includes('This operation was aborted'), `raw abort message leaked: ${err.message}`);
        assert.ok(err.message.includes('电源/休眠'));
        return true;
      },
    );

    const ledgers = store.opsListRecentLedger(5, 'restart_managed_node_service');
    assert.equal(ledgers.length, 1);
    assert.equal(ledgers[0]!.status, 'failed');
    assert.ok(String(ledgers[0]!.result?.['error'] ?? '').includes('目标节点'));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C: fleet snapshot derives truthful offline_seconds and consecutive failures without preflight state file', async () => {
  const tmp = tmpDir('kdk-snap-c-');
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    const { host, probes } = makeOpsHost(tmp, store);
    const lastSeen = new Date(Date.now() - 600_000).toISOString();
    probes.set('vps1', { ...offlineProbe('vps1', 4), health: { state: 'offline', last_seen_at: lastSeen } });
    probes.set('laptop2', offlineProbe('laptop2', 0)); // laptop2 unmanaged (no profile) -> not firstOffender

    const snap = (await buildHubAuthoritativeFleetSnapshot(host as never, { refresh: true })) as Record<string, any>;
    const vps1 = (snap.nodes as Array<Record<string, unknown>>).find((n) => n['id'] === 'vps1')!;
    const laptop2 = (snap.nodes as Array<Record<string, unknown>>).find((n) => n['id'] === 'laptop2')!;

    assert.equal(vps1['consecutive_probe_failures'], 4, 'circuit consecutive failures used when preflight file absent');
    assert.ok(Number(vps1['offline_seconds']) >= 595 && Number(vps1['offline_seconds']) <= 605, `offline_seconds from last_seen_at: ${vps1['offline_seconds']}`);
    assert.equal(laptop2['consecutive_probe_failures'], 1, 'failed probe never reports 0 consecutive failures');

    assert.equal(snap.suggested_remediation.target_node_id, 'vps1');
    assert.equal(snap.suggested_remediation.params.consecutive_probe_failures, 4);
    assert.ok(snap.suggested_remediation.params.offline_seconds >= 595);
    assert.equal(snap.suggested_remediation.channel, 'http_self_restart');
    assert.ok(typeof snap.suggested_remediation.hint === 'string' && snap.suggested_remediation.hint.length > 0);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('patrol advisory filter routes non-auto patrol restart advisories to noop while leaving auto and explicit restarts intact', async () => {
  const { applyPatrolAdvisoryFilter } = await import('../../dispatcher/core/ops-tool-runtime.js');
  const basePreview = {
    decision: 'require_approval' as const,
    reasons: ['anomaly_threshold_not_met'],
    circuit_open_until: null,
    effective_limits: { min_offline_seconds: 180 },
    empty: false,
  };

  const patrolOut = applyPatrolAdvisoryFilter(
    { action_kind: 'restart_managed_node_service', params: { suggestion_source: 'fleet_patrol_snapshot', offline_seconds: 0 } },
    basePreview,
  );
  assert.equal(patrolOut.empty, true, 'patrol-suggested restart must mark empty=true to hit cond_rem_noop');
  assert.ok(patrolOut.reasons.includes('patrol_advisory_observe_only'));
  assert.ok(patrolOut.reasons.includes('anomaly_threshold_not_met'));
  assert.equal(patrolOut.decision, basePreview.decision, 'decision field shape preserved');

  // Policy-approved auto decision stays executable (preserves patrol auto-remediation design)
  const patrolAuto = applyPatrolAdvisoryFilter(
    { action_kind: 'restart_managed_node_service', params: { suggestion_source: 'fleet_patrol_snapshot' } },
    { ...basePreview, decision: 'auto', reasons: ['whitelist_auto_allowed'] },
  );
  assert.equal(patrolAuto.empty, false);
  const patrolCircuitOpen = applyPatrolAdvisoryFilter(
    { action_kind: 'restart_managed_node_service', params: { suggestion_source: 'fleet_patrol_snapshot' } },
    { ...basePreview, reasons: ['circuit_open'] },
  );
  assert.equal(patrolCircuitOpen.empty, true, 'circuit_open non-auto patrol advisory also defers to noop report');
  assert.ok(patrolCircuitOpen.reasons.includes('circuit_open'), 'original circuit_open reason preserved in report');

  // Explicit ops.node-remediate suggestion has no suggestion_source -> preview unchanged
  const explicitOut = applyPatrolAdvisoryFilter(
    { action_kind: 'restart_managed_node_service', params: { offline_seconds: 0, consecutive_probe_failures: 0 } },
    basePreview,
  );
  assert.deepEqual(explicitOut, basePreview);

  // Non-restart kinds unaffected
  const hygieneOut = applyPatrolAdvisoryFilter(
    { action_kind: 'hygiene_temp_cleanup', params: { suggestion_source: 'fleet_patrol_snapshot' } },
    basePreview,
  );
  assert.deepEqual(hygieneOut, basePreview);
});

test('snapshot marks suggestion_source and parallelizes node probes (slow probe does not serialize with others)', async () => {
  const tmp = tmpDir('kdk-snap-par-');
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    const { host, probes } = makeOpsHost(tmp, store);
    // Add 3 extra online fast nodes; one offline slow probe takes 250ms while fast probes take 20ms each
    host.nodeFederation.listNodes = () => [
      { id: 'vps1', url: 'http://127.0.0.1:1', enabled: true },
      { id: 'fast-a', url: 'http://127.0.0.1:2', enabled: true },
      { id: 'fast-b', url: 'http://127.0.0.1:3', enabled: true },
      { id: 'fast-c', url: 'http://127.0.0.1:4', enabled: true },
    ];
    const onlineP = { online: true, latencyMs: 20, info: { version: '0.14.1' }, circuit: { state: 'closed', consecutiveFailures: 0 } };
    for (const id of ['fast-a', 'fast-b', 'fast-c']) {
      probes.set(id, onlineP);
    }
    probes.set('vps1', offlineProbe('vps1', 5));
    const origProbeNode = host.nodeFederation.probeNode;
    host.nodeFederation.probeNode = async (id: string) => {
      await new Promise((r) => setTimeout(r, id === 'vps1' ? 300 : 20));
      return origProbeNode(id);
    };
    const t0 = Date.now();
    const snap = (await buildHubAuthoritativeFleetSnapshot(host as never, { refresh: true })) as Record<string, any>;
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 600, `parallel probes should finish near slowest single probe (~300ms), got ${elapsed}ms`);
    assert.equal(snap.suggested_remediation.params.suggestion_source, 'fleet_patrol_snapshot');
    assert.equal(snap.nodes.length, 5, '4 registered + hub entry');
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('executeRemediate converts patrol-source restart_node_unreachable to advisory result while non-patrol stays loud', async () => {
  const { buildOpsToolRuntime } = await import('../../dispatcher/core/ops-tool-runtime.js');
  const unreachableErr = new PolicyViolationError('restart_node_unreachable', '目标节点重启接口 12 秒内无响应，HTTP 不可达');
  const rt = buildOpsToolRuntime({
    context: { taskRunId: 'run_pt_1', parentRunId: 'wfr_pt_1' },
    config: {},
  } as never) as unknown as Record<string, unknown>;
  rt['executeRemediateRaw'] = async () => { throw unreachableErr; };

  const execFn = (rt as unknown as { executeRemediate: (a: Record<string, unknown>) => Promise<Record<string, unknown>> }).executeRemediate.bind(rt);

  const advisory = await execFn({
    action_kind: 'restart_managed_node_service',
    params: { suggestion_source: 'fleet_patrol_snapshot' },
  });
  assert.equal(advisory['advisory_only'], true);
  assert.equal(advisory['executed'], false);
  assert.equal(advisory['reason_code'], 'restart_node_unreachable');
  assert.ok(String(advisory['summary']).includes('目标 HTTP 不可达'));

  await assert.rejects(
    () => execFn({ action_kind: 'restart_managed_node_service', params: { offline_seconds: 1 } }),
    (err: unknown) => err === unreachableErr,
  );

  // Other errors on patrol source are NOT swallowed (only unreachable restart delivery)
  const otherErr = new PolicyViolationError('ops_approval_required', 'approval missing');
  rt['executeRemediateRaw'] = async () => { throw otherErr; };
  await assert.rejects(
    () => execFn({ action_kind: 'restart_managed_node_service', params: { suggestion_source: 'fleet_patrol_snapshot' } }),
    (err: unknown) => err === otherErr,
  );
});
