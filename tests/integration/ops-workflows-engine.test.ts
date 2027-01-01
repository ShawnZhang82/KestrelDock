/**
 * P44 Task 13 — Real engine runs of the 5 exclusive ops workflows.
 *
 * Every test boots an isolated real `KestrelDockDispatcher` (temp config /
 * state / user dirs via the P15 harness) and publishes W1–W5 through the real
 * `ensureOpsBuiltinAssets` bootstrap. W2/W3/W4/W5 run with ZERO
 * `stageExecutorOverride` — every deterministic `worker_tool` stage executes
 * through the real `tool_worker` adapter and the real `opsRuntime`
 * (`ops_fleet_snapshot`, `ops_node_diagnostics`, `ops_suggest_action`,
 * `ops_policy_evaluate`, `ops_hygiene_plan`, `ops_release_dry_run`,
 * `ops_remediate`) against the temp state store. Only side-effect boundaries
 * are stubbed: `nodeFederation.probeNode/restartNode` (no real network) and
 * host `auditReleaseCache/warmReleaseCache/executeReleaseRollout/executeHubServiceRestart`
 * + `previewReleaseUpgrade` (no real release downloads/restarts). W1 is the
 * only workflow with an `agent` node (`analyze_patrol`): a selective
 * `stageExecutorOverride` returns scripted output for that node ONLY and
 * returns `null` for every other node so all `worker_tool` stages still
 * execute for real (the override falls through to the real executor when it
 * returns a falsy result — see `invokeStageExecutor`).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensureOpsBuiltinAssets } from '../../dispatcher/core/ops-builtin-assets.js';
import { defaultOpsAutonomyConfig, saveOpsAutonomyConfig } from '../../dispatcher/core/ops-autonomy-config.js';
import type { OpsServiceHost } from '../../dispatcher/core/ops-fleet-service.js';
import type { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import type {
  PersistedWorkflowRunRecord,
  WorkflowRunStatusRecord,
} from '../../dispatcher/core/workflow-platform-hook.js';
import {
  createWorkflowTestHarness,
  makeSyntheticCapabilityCandidate,
  type WorkflowTestHarness,
} from '../helpers/workflow-harness.js';

const LOCAL_ACTION_TIMEOUT_MS = 60_000;

const VPS_PROFILE_YAML = `\
schema_version: 1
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

interface FederationStubs {
  probeCalls: string[];
  restartCalls: string[];
  setOnline(online: boolean): void;
  getOnline(): boolean;
}

interface EngineEnv {
  harness: WorkflowTestHarness;
  dispatcher: KestrelDockDispatcher;
  host: OpsServiceHost;
  federation: FederationStubs;
  localCandidate: ReturnType<typeof makeSyntheticCapabilityCandidate>;
  localNodeId: string;
  writeAutonomyConfig(mutate?: (config: ReturnType<typeof defaultOpsAutonomyConfig>) => void): void;
}

async function bootEngineEnv(t: test.TestContext): Promise<EngineEnv> {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const harness = await createWorkflowTestHarness();
  t.after(async () => {
    await harness.cleanup();
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  });

  const dispatcher = harness.dispatcher;
  const localNodeId = dispatcher.nodeFederation.localNodeId;
  await dispatcher.nodeFederation.saveNode({ id: 'vps1', url: 'http://127.0.0.1:59991', enabled: true, title: 'VPS' });
  fs.writeFileSync(path.join(harness.tmpDir, 'deployment-profiles.yaml'), VPS_PROFILE_YAML, { mode: 0o600 });
  // Preflight failure state: vps1 crossed the auto threshold (4 failures, 250s).
  fs.writeFileSync(
    path.join(harness.tmpDir, 'ops-preflight-state.json'),
    JSON.stringify({
      updated_at: new Date().toISOString(),
      node_failures: { vps1: { count: 4, since_ms: Date.now() - 250_000 } },
    }),
    { mode: 0o600 },
  );

  let online = true;
  const probeCalls: string[] = [];
  const restartCalls: string[] = [];
  const realProbeNode = dispatcher.nodeFederation.probeNode.bind(dispatcher.nodeFederation);
  const realRestartNode = dispatcher.nodeFederation.restartNode.bind(dispatcher.nodeFederation);
  dispatcher.nodeFederation.probeNode = (async (id: string, _opts?: unknown) => {
    probeCalls.push(String(id));
    if (id === 'vps1') return { online, info: { version: '0.9.9', pressure_level: 'normal' } };
    return realProbeNode(id, _opts as never);
  }) as typeof dispatcher.nodeFederation.probeNode;
  dispatcher.nodeFederation.restartNode = (async (id: string, _opts?: unknown) => {
    restartCalls.push(String(id));
    if (id === 'vps1') {
      online = true;
      return { ok: true, online_after_restart: true, latency_ms: 5 };
    }
    return realRestartNode(id, _opts as never);
  }) as typeof dispatcher.nodeFederation.restartNode;

  await ensureOpsBuiltinAssets({ dispatcher });

  // Test isolation: never let the real host probe hit the developer machine's
  // loopback serve port (KESTRELDOCK_SERVE_PORT/8790) — assertions about Hub
  // health must depend only on the stub below; individual tests override it.
  const host = dispatcher.getOpsServiceHost() as OpsServiceHost & {
    probeLocalHubHealth(): Promise<{ ok: boolean; version: string | null }>;
  };
  host.probeLocalHubHealth = async () => ({ ok: true, version: '0.13.0' });

  const writeAutonomyConfig = (mutate?: (config: ReturnType<typeof defaultOpsAutonomyConfig>) => void): void => {
    const config = defaultOpsAutonomyConfig();
    mutate?.(config);
    saveOpsAutonomyConfig(path.join(harness.tmpDir, 'ops-autonomy.yaml'), config);
  };

  return {
    harness,
    dispatcher,
    host,
    federation: {
      probeCalls,
      restartCalls,
      setOnline: (value) => {
        online = value;
      },
      getOnline: () => online,
    },
    localCandidate: makeSyntheticCapabilityCandidate({ nodeId: localNodeId }),
    localNodeId,
    writeAutonomyConfig,
  };
}

function stageStatuses(run: PersistedWorkflowRunRecord): Record<string, string> {
  return Object.fromEntries(Object.entries(run.stages).map(([id, st]) => [id, st.status]));
}

async function waitForRun(
  dispatcher: KestrelDockDispatcher,
  runId: string,
  predicate: (run: PersistedWorkflowRunRecord) => boolean,
  timeoutMs = LOCAL_ACTION_TIMEOUT_MS,
): Promise<PersistedWorkflowRunRecord> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = dispatcher.getWorkflowRun(runId);
    if (run && predicate(run)) return run;
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for workflow run ${runId}; last status='${run?.status}' stages=${JSON.stringify(run ? stageStatuses(run) : null)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function assertStages(run: PersistedWorkflowRunRecord, expected: Record<string, string>): void {
  const actual = stageStatuses(run);
  for (const [stageId, status] of Object.entries(expected)) {
    assert.equal(actual[stageId] ?? '<missing>', status, `stage '${stageId}' expected '${status}'`);
  }
}

// ---------------------------------------------------------------------------
// W1 — ops.fleet-patrol (agent node overridden; every other stage is REAL)
// ---------------------------------------------------------------------------

test('W1 fleet patrol: healthy fleet archives report, remediation branches skipped (agent node selectively overridden)', async (t) => {
  const env = await bootEngineEnv(t);
  env.federation.setOnline(true);

  const started = await env.dispatcher.startWorkflowRun('ops.fleet-patrol', {
    inputs: { unexpected_preflight_key: 'scheduler payloads are tolerated' },
    placementCandidates: [env.localCandidate],
    stageExecutorOverride: async ({ node }) =>
      node.id === 'analyze_patrol'
        ? { status: 'succeeded', output: { summary: '巡检摘要：机群健康' }, summary: '巡检摘要：机群健康' }
        : null,
  });
  assert.equal(started.inputs['unexpected_preflight_key'], 'scheduler payloads are tolerated');
  const run = await waitForRun(env.dispatcher, started.runId, (r) => ['succeeded', 'failed'].includes(r.status));

  assert.equal(run.status, 'succeeded', JSON.stringify(stageStatuses(run), null, 2));
  assertStages(run, {
    collect_snapshot: 'succeeded',
    analyze_patrol: 'succeeded',
    save_report: 'succeeded',
    cond_has_critical: 'succeeded',
    rem_policy: 'skipped',
    cond_rem_noop: 'skipped',
    cond_rem_auto: 'skipped',
    cond_rem_manual: 'skipped',
    rem_noop_report: 'skipped',
    exec_rem_auto: 'skipped',
    rem_auto_report: 'skipped',
    rem_human_gate: 'skipped',
    exec_rem_manual: 'skipped',
    rem_manual_report: 'skipped',
  });
  assert.equal(env.federation.restartCalls.length, 0);
  // Real snapshot stage executed against the real federation view.
  const snapshot = run.stages['collect_snapshot']?.output as { stats?: { counts?: { offline?: number } } } | null;
  assert.equal(snapshot?.stats?.counts?.offline ?? 0, 0);
});

test('W1 fleet patrol: offline managed node triggers real auto-remediation via snapshot suggestion', async (t) => {
  const env = await bootEngineEnv(t);
  env.federation.setOnline(false);

  const started = await env.dispatcher.startWorkflowRun('ops.fleet-patrol', {
    placementCandidates: [env.localCandidate],
    stageExecutorOverride: async ({ node }) =>
      node.id === 'analyze_patrol'
        ? { status: 'succeeded', output: { summary: '巡检摘要：vps1 离线，建议重启' }, summary: '巡检摘要：vps1 离线，建议重启' }
        : null,
  });
  const run = await waitForRun(env.dispatcher, started.runId, (r) => ['succeeded', 'failed'].includes(r.status));

  assert.equal(run.status, 'succeeded', JSON.stringify(stageStatuses(run), null, 2));
  assertStages(run, {
    collect_snapshot: 'succeeded',
    analyze_patrol: 'succeeded',
    save_report: 'succeeded',
    cond_has_critical: 'succeeded',
    rem_policy: 'succeeded',
    cond_rem_auto: 'succeeded',
    exec_rem_auto: 'succeeded',
    rem_auto_report: 'succeeded',
    cond_rem_noop: 'succeeded',
    cond_rem_manual: 'succeeded',
    rem_noop_report: 'skipped',
    rem_human_gate: 'skipped',
    exec_rem_manual: 'skipped',
    rem_manual_report: 'skipped',
  });
  assert.deepEqual(env.federation.restartCalls, ['vps1']);
  assert.equal(run.stages['exec_rem_auto']?.assignedNodeId, env.localNodeId);
  const snapshot = run.stages['collect_snapshot']?.output as {
    stats?: { counts?: { newly_offline_managed_count?: number }; suggested_remediation?: { target_node_id?: string | null } };
  } | null;
  assert.equal(snapshot?.stats?.counts?.newly_offline_managed_count, 1);
  assert.equal(snapshot?.stats?.suggested_remediation?.target_node_id, 'vps1');
  // Post-restart the node reads back online (stateful stub flipped by restartNode).
  assert.equal(env.federation.getOnline(), true);
});

// ---------------------------------------------------------------------------
// W2 — ops.hub-guardian (zero agent nodes, 100% real tool execution)
// ---------------------------------------------------------------------------

function stubW2Host(env: EngineEnv, opts: { cacheHealthy: boolean; warmedTags: string[] }): void {
  const host = env.host as OpsServiceHost & {
    auditReleaseCache(): Promise<Record<string, unknown>>;
    warmReleaseCache(tag: string): Promise<Record<string, unknown>>;
  };
  host.auditReleaseCache = async () => ({
    latest_tag: 'v9.9.9',
    release_check_error: null,
    cached_tags: ['v9.9.9'],
    archive_count: 1,
    invalid_archives: [],
    missing_for_latest: false,
    cache_healthy: opts.cacheHealthy,
    all_cached_valid: opts.cacheHealthy,
    cache_repairable: !opts.cacheHealthy,
    summary_detail: `simulated cache audit (healthy=${opts.cacheHealthy})`,
  });
  host.warmReleaseCache = async (tag: string) => {
    opts.warmedTags.push(tag);
    return { tag, cached: true, sha256Valid: true };
  };
}

test('W2 hub guardian: healthy cache archives ok report, all repair branches skipped', async (t) => {
  const env = await bootEngineEnv(t);
  env.federation.setOnline(true);
  const warmedTags: string[] = [];
  stubW2Host(env, { cacheHealthy: true, warmedTags });

  const started = await env.dispatcher.startWorkflowRun('ops.hub-guardian', {
    placementCandidates: [env.localCandidate],
  });
  const run = await waitForRun(env.dispatcher, started.runId, (r) => ['succeeded', 'failed'].includes(r.status));

  assert.equal(run.status, 'succeeded', JSON.stringify(stageStatuses(run), null, 2));
  assertStages(run, {
    cache_audit: 'succeeded',
    hub_probe: 'succeeded',
    cond_ok: 'succeeded',
    ok_report: 'succeeded',
    cond_cache_repair: 'succeeded',
    cond_service_issue: 'succeeded',
    warm_policy: 'skipped',
    warm_auto: 'skipped',
    warm_approval: 'skipped',
    warm_manual: 'skipped',
    restart_hub_policy: 'skipped',
    restart_hub_approval: 'skipped',
    restart_hub_exec: 'skipped',
  });
  assert.equal(warmedTags.length, 0);
});

test('W2 hub guardian: unhealthy cache routes through policy to real auto cache warm', async (t) => {
  const env = await bootEngineEnv(t);
  env.federation.setOnline(true);
  const warmedTags: string[] = [];
  stubW2Host(env, { cacheHealthy: false, warmedTags });

  const started = await env.dispatcher.startWorkflowRun('ops.hub-guardian', {
    placementCandidates: [env.localCandidate],
  });
  const run = await waitForRun(env.dispatcher, started.runId, (r) => ['succeeded', 'failed'].includes(r.status));

  assert.equal(run.status, 'succeeded', JSON.stringify(stageStatuses(run), null, 2));
  assertStages(run, {
    cache_audit: 'succeeded',
    hub_probe: 'succeeded',
    cond_ok: 'succeeded',
    cond_cache_repair: 'succeeded',
    warm_policy: 'succeeded',
    cond_warm_auto: 'succeeded',
    warm_auto: 'succeeded',
    warm_auto_report: 'succeeded',
    cond_warm_manual: 'succeeded',
    warm_approval: 'skipped',
    warm_manual: 'skipped',
    ok_report: 'skipped',
    restart_hub_policy: 'skipped',
  });
  assert.deepEqual(warmedTags, ['v9.9.9']);
  const warmResult = run.stages['warm_auto']?.output as { stats?: { result?: { tag?: string; cached?: boolean } } } | null;
  assert.equal(warmResult?.stats?.result?.tag, 'v9.9.9');
  assert.equal(warmResult?.stats?.result?.cached, true);
});

test('W2 hub guardian: dead kdk-serve routes to hub service restart approval chain (service-issue branch)', async (t) => {
  const env = await bootEngineEnv(t);
  env.federation.setOnline(true);
  const warmedTags: string[] = [];
  stubW2Host(env, { cacheHealthy: true, warmedTags });

  // Simulate the kdk-serve daemon (port 8790) being down; the restart spy
  // brings it back so any post-restart observation reads healthy.
  const host = env.host as OpsServiceHost & {
    probeLocalHubHealth(): Promise<{ ok: boolean; version: string | null }>;
    executeHubServiceRestart(params: { service: string }): Promise<{
      result: Record<string, unknown>;
      verification: Record<string, unknown>;
      verified: boolean;
    }>;
  };
  let hubHealthy = false;
  host.probeLocalHubHealth = async () => ({ ok: hubHealthy, version: hubHealthy ? '0.13.0' : null });
  const restartCalls: Array<{ service: string }> = [];
  host.executeHubServiceRestart = async (params: { service: string }) => {
    restartCalls.push(params);
    hubHealthy = true;
    return {
      result: { restarted: params.service },
      verification: { ok: true, active: true },
      verified: true,
    };
  };

  const started = await env.dispatcher.startWorkflowRun('ops.hub-guardian', {
    placementCandidates: [env.localCandidate],
  });
  const paused = await waitForRun(env.dispatcher, started.runId, (r) => r.status === 'awaiting_approval');
  assertStages(paused, {
    cache_audit: 'succeeded',
    hub_probe: 'succeeded',
    cond_ok: 'succeeded',
    cond_cache_repair: 'succeeded',
    cond_service_issue: 'succeeded',
    restart_hub_policy: 'succeeded',
    restart_hub_approval: 'awaiting_approval',
    ok_report: 'skipped',
    warm_policy: 'skipped',
  });
  assert.notEqual(paused.stages['restart_hub_exec']?.status, 'succeeded');
  assert.equal(restartCalls.length, 0);
  // The real snapshot reports the Hub unhealthy through the health hook.
  const probe = paused.stages['hub_probe']?.output as { stats?: { hub_healthy?: boolean } } | null;
  assert.equal(probe?.stats?.hub_healthy, false);

  env.dispatcher.approveWorkflowStage(started.runId, 'restart_hub_approval', {
    status: 'approved',
    approverId: 'op',
    note: 'restart serve',
  });
  const finished = await waitForRun(env.dispatcher, started.runId, (r) => ['succeeded', 'failed'].includes(r.status));
  assert.equal(finished.status, 'succeeded', JSON.stringify(stageStatuses(finished), null, 2));
  assertStages(finished, {
    restart_hub_approval: 'succeeded',
    restart_hub_exec: 'succeeded',
    restart_hub_report: 'succeeded',
    warm_policy: 'skipped',
    warm_auto: 'skipped',
    ok_report: 'skipped',
  });
  assert.deepEqual(restartCalls, [{ service: 'kdk-serve.service' }]);
  assert.equal(hubHealthy, true);
});

// ---------------------------------------------------------------------------
// W3 — ops.node-remediate (zero agent nodes, 100% real tool execution)
// ---------------------------------------------------------------------------

test('W3 node remediate: auto path restarts offline managed node once and succeeds', async (t) => {
  const env = await bootEngineEnv(t);
  env.federation.setOnline(false);

  const started = await env.dispatcher.startWorkflowRun('ops.node-remediate', {
    inputs: { node_id: 'vps1', requested_action: 'restart_managed_node_service' },
    placementCandidates: [env.localCandidate],
  });
  const run = await waitForRun(env.dispatcher, started.runId, (r) => ['succeeded', 'failed'].includes(r.status));

  assert.equal(run.status, 'succeeded', JSON.stringify(stageStatuses(run), null, 2));
  assertStages(run, {
    diag: 'succeeded',
    suggest_action: 'succeeded',
    policy_gate: 'succeeded',
    cond_auto: 'succeeded',
    exec_auto: 'succeeded',
    report_auto: 'succeeded',
    cond_noop: 'succeeded',
    cond_manual: 'succeeded',
    report_noop: 'skipped',
    human_gate: 'skipped',
    exec_manual: 'skipped',
    report_manual: 'skipped',
  });
  assert.deepEqual(env.federation.restartCalls, ['vps1']);
  assert.equal(run.stages['exec_auto']?.assignedNodeId, env.localNodeId);
  const diag = run.stages['diag']?.output as { stats?: { online?: boolean; managed?: boolean; offline_seconds?: number; consecutive_probe_failures?: number } } | null;
  assert.equal(diag?.stats?.online, false);
  assert.equal(diag?.stats?.managed, true);
  assert.ok((diag?.stats?.offline_seconds ?? 0) >= 180);
  assert.ok((diag?.stats?.consecutive_probe_failures ?? 0) >= 3);
});

test('W3 node remediate: manual policy pauses at human gate; rejection executes nothing', async (t) => {
  const env = await bootEngineEnv(t);
  env.federation.setOnline(false);
  env.writeAutonomyConfig((config) => {
    config.actions.restart_managed_node_service.auto = false;
  });

  const rejectRun = await env.dispatcher.startWorkflowRun('ops.node-remediate', {
    inputs: { node_id: 'vps1', requested_action: 'restart_managed_node_service' },
    placementCandidates: [env.localCandidate],
  });
  const paused = await waitForRun(env.dispatcher, rejectRun.runId, (r) => r.status === 'awaiting_approval');
  assertStages(paused, {
    human_gate: 'awaiting_approval',
    exec_auto: 'skipped',
    report_noop: 'skipped',
  });
  assert.equal(env.federation.restartCalls.length, 0);

  env.dispatcher.approveWorkflowStage(rejectRun.runId, 'human_gate', {
    status: 'rejected',
    approverId: 'op',
    note: 'reject',
  });
  const rejected = await waitForRun(env.dispatcher, rejectRun.runId, (r) => ['succeeded', 'failed', 'partial', 'cancelled'].includes(r.status));
  assert.equal(rejected.status, 'failed');
  assertStages(rejected, { human_gate: 'failed' });
  // A rejected approval never runs the gated stage; unmet deps stay pending.
  assert.equal(rejected.stages['exec_manual']?.status, 'pending');
  assert.equal(env.federation.restartCalls.length, 0);

  // Fresh run with approval: manual execution performs exactly one restart.
  const approveRun = await env.dispatcher.startWorkflowRun('ops.node-remediate', {
    inputs: { node_id: 'vps1', requested_action: 'restart_managed_node_service' },
    placementCandidates: [env.localCandidate],
  });
  await waitForRun(env.dispatcher, approveRun.runId, (r) => r.status === 'awaiting_approval');
  env.dispatcher.approveWorkflowStage(approveRun.runId, 'human_gate', {
    status: 'approved',
    approverId: 'op',
    note: 'go',
  });
  const approved = await waitForRun(env.dispatcher, approveRun.runId, (r) => ['succeeded', 'failed'].includes(r.status));
  assert.equal(approved.status, 'succeeded', JSON.stringify(stageStatuses(approved), null, 2));
  assertStages(approved, {
    human_gate: 'succeeded',
    exec_manual: 'succeeded',
    report_manual: 'succeeded',
    exec_auto: 'skipped',
    report_noop: 'skipped',
  });
  assert.deepEqual(env.federation.restartCalls, ['vps1']);
});

test('W3 node remediate: diagnose_only is a zero-side-effect noop report', async (t) => {
  const env = await bootEngineEnv(t);
  env.federation.setOnline(false);

  const started = await env.dispatcher.startWorkflowRun('ops.node-remediate', {
    inputs: { node_id: 'vps1', requested_action: 'diagnose_only' },
    placementCandidates: [env.localCandidate],
  });
  const run = await waitForRun(env.dispatcher, started.runId, (r) => ['succeeded', 'failed'].includes(r.status));

  assert.equal(run.status, 'succeeded', JSON.stringify(stageStatuses(run), null, 2));
  assertStages(run, {
    diag: 'succeeded',
    suggest_action: 'succeeded',
    policy_gate: 'succeeded',
    cond_noop: 'succeeded',
    report_noop: 'succeeded',
    cond_auto: 'succeeded',
    cond_manual: 'succeeded',
    exec_auto: 'skipped',
    human_gate: 'skipped',
    exec_manual: 'skipped',
  });
  assert.equal(env.federation.restartCalls.length, 0);
  const noop = run.stages['report_noop']?.output as { decision?: string; reasons?: string[] } | null;
  assert.equal(noop?.decision, 'blocked');
  assert.deepEqual(noop?.reasons, ['no_action_suggested']);
});

test('W3 node remediate: omitted optional inputs resolve declared defaults (auto_suggest) without mapping failures', async (t) => {
  const env = await bootEngineEnv(t);
  env.federation.setOnline(false);
  env.writeAutonomyConfig((config) => {
    config.actions.restart_managed_node_service.auto = false;
  });

  const started = await env.dispatcher.startWorkflowRun('ops.node-remediate', {
    inputs: { node_id: 'vps1' },
    placementCandidates: [env.localCandidate],
  });
  assert.equal(started.inputs['requested_action'], 'auto_suggest');
  assert.equal(started.inputs['symptom'], '');

  const paused = await waitForRun(env.dispatcher, started.runId, (r) => r.status === 'awaiting_approval');
  assertStages(paused, {
    diag: 'succeeded',
    suggest_action: 'succeeded',
    policy_gate: 'succeeded',
    human_gate: 'awaiting_approval',
  });
  const suggestion = paused.stages['suggest_action']?.output as { stats?: { action_kind?: string; reasons?: string[] } } | null;
  assert.equal(suggestion?.stats?.action_kind, 'restart_managed_node_service');
  assert.deepEqual(suggestion?.stats?.reasons, ['offline_managed_node_detected']);
  assert.equal(env.federation.restartCalls.length, 0);
});

// ---------------------------------------------------------------------------
// W5 — ops.system-hygiene (zero agent nodes, 100% real tool execution)
// ---------------------------------------------------------------------------

test('W5 system hygiene: independent trees — retention noop completes while temp branch awaits approval, then real quarantine moves the stale dir', async (t) => {
  const env = await bootEngineEnv(t);
  env.federation.setOnline(true);
  env.writeAutonomyConfig((config) => {
    // temp over-cap → manual approval; retention keeps its default auto
    // policy so its empty preview routes to the deterministic noop branch.
    config.actions.hygiene_temp_cleanup.auto = false;
  });

  // Hygiene tmp dir with exactly one stale KestrelDock sandbox dir (>24h old).
  const hygieneTmp = path.join(env.harness.tmpDir, 'hygiene-tmp');
  const staleDir = path.join(hygieneTmp, 'kestreldock-sandbox-stale-fixed');
  fs.mkdirSync(staleDir, { recursive: true });
  fs.writeFileSync(path.join(staleDir, 'leftover.txt'), 'stale sandbox payload');
  const staleTime = new Date(Date.now() - 25 * 3600_000);
  fs.utimesSync(staleDir, staleTime, staleTime);
  const hostWithTmp = env.host as OpsServiceHost & { getTmpDir(): string };
  hostWithTmp.getTmpDir = () => hygieneTmp;

  const started = await env.dispatcher.startWorkflowRun('ops.system-hygiene', {
    placementCandidates: [env.localCandidate],
  });
  const paused = await waitForRun(env.dispatcher, started.runId, (r) => r.status === 'awaiting_approval');

  // Retention sibling branch resolved independently to its noop terminal.
  assertStages(paused, {
    plan_clean: 'succeeded',
    temp_policy: 'succeeded',
    cond_temp_manual: 'succeeded',
    temp_human_gate: 'awaiting_approval',
    exec_temp_auto: 'skipped',
    ret_policy: 'succeeded',
    cond_ret_noop: 'succeeded',
    ret_noop_report: 'succeeded',
  });
  // The retention branch must not have executed any mutating stage while the
  // temp branch is paused (later stages may still be pending in this pass).
  assert.notEqual(paused.stages['exec_ret_auto']?.status, 'succeeded');
  assert.notEqual(paused.stages['exec_ret_manual']?.status, 'succeeded');
  assert.equal(paused.stages['exec_temp_manual']?.status, 'pending');
  const plan = paused.stages['plan_clean']?.output as { stats?: { temp_items?: number } } | null;
  assert.equal(plan?.stats?.temp_items, 1);
  assert.ok(fs.existsSync(staleDir), 'stale dir must not move before approval');

  env.dispatcher.approveWorkflowStage(started.runId, 'temp_human_gate', {
    status: 'approved',
    approverId: 'op',
    note: 'clean it',
  });
  const finished = await waitForRun(env.dispatcher, started.runId, (r) => ['succeeded', 'failed'].includes(r.status));
  assert.equal(finished.status, 'succeeded', JSON.stringify(stageStatuses(finished), null, 2));
  assertStages(finished, {
    temp_human_gate: 'succeeded',
    exec_temp_manual: 'succeeded',
    temp_manual_report: 'succeeded',
    ret_noop_report: 'succeeded',
    exec_ret_auto: 'skipped',
    exec_ret_manual: 'skipped',
    ret_human_gate: 'skipped',
  });

  // Real quarantine: the stale dir moved under the reserved quarantine root.
  assert.equal(fs.existsSync(staleDir), false);
  const quarantineRoot = path.join(hygieneTmp, 'kestreldock-hygiene-quarantine');
  const moved = finished.stages['exec_temp_manual']?.output as {
    stats?: { result?: { moved_count?: number; quarantine_root?: string; manifest_path?: string } };
  } | null;
  assert.equal(moved?.stats?.result?.moved_count, 1);
  assert.equal(moved?.stats?.result?.quarantine_root, quarantineRoot);
  assert.ok(moved?.stats?.result?.manifest_path);
  assert.ok(fs.existsSync(moved!.stats!.result!.manifest_path!));
  const quarantinedEntries = await fsp.readdir(quarantineRoot);
  let quarantinedNames: string[] = [];
  for (const entry of quarantinedEntries) {
    const full = path.join(quarantineRoot, entry);
    if (fs.statSync(full).isDirectory()) quarantinedNames.push(...fs.readdirSync(full));
  }
  assert.ok(
    quarantinedNames.some((name) => name.includes('kestreldock-sandbox-stale-fixed')),
    `expected quarantined stale dir, got ${JSON.stringify(quarantinedEntries)}`,
  );
});

// ---------------------------------------------------------------------------
// W4 — ops.release-rollout-supervisor (zero agent nodes, 100% real tool
// execution; release primitives stubbed at the host boundary)
// ---------------------------------------------------------------------------

interface W4RolloutCall {
  scope?: unknown;
  target_tag?: unknown;
  target_nodes?: unknown;
}

function stubW4Host(env: EngineEnv, rolloutCalls: W4RolloutCall[], opts: { failCanary?: boolean } = {}): void {
  const dispatcher = env.dispatcher as KestrelDockDispatcher & {
    previewReleaseUpgrade(options: unknown): Promise<unknown>;
  };
  dispatcher.previewReleaseUpgrade = (async (_options: unknown) => ({
    generated_at: new Date().toISOString(),
    scope: 'all',
    target_tag: 'v9.9.9',
    target_version: '9.9.9',
    current_hub_version: '0.9.8',
    hub_update_needed: false,
    release: { latest_tag: 'v9.9.9', error: null },
    nodes: [
      { node_id: 'gcp-us', action: 'upgrade', reason_code: null },
      { node_id: 'vps1', action: 'upgrade', reason_code: null },
      { node_id: 'mac-m5', action: 'skip', reason_code: 'protected_node' },
    ],
    eligible_node_count: 2,
    skipped_node_count: 1,
  })) as typeof dispatcher.previewReleaseUpgrade;

  const host = env.host as OpsServiceHost & {
    executeReleaseRollout(params: Record<string, unknown>): Promise<{
      result: Record<string, unknown>;
      verification: Record<string, unknown>;
      verified: boolean;
    }>;
  };
  let callIndex = 0;
  host.executeReleaseRollout = async (params: Record<string, unknown>) => {
    rolloutCalls.push({ scope: params['scope'], target_tag: params['target_tag'], target_nodes: params['target_nodes'] });
    callIndex += 1;
    // Deterministic canary failure by scope: the coordinator may retry a
    // failed stage (maxStageAttempts=2), so index-based failing would flip.
    const verified = !(opts.failCanary === true && params['scope'] === 'all');
    return {
      result: { ok: verified, simulated: true, params },
      verification: { verified, simulated: true },
      verified,
    };
  };
}

test('W4 release supervisor: manual promote pauses for second approval; both rollouts verified', async (t) => {
  const env = await bootEngineEnv(t);
  env.federation.setOnline(true);
  const rolloutCalls: W4RolloutCall[] = [];
  stubW4Host(env, rolloutCalls);

  const started = await env.dispatcher.startWorkflowRun('ops.release-rollout-supervisor', {
    inputs: { target_tag: 'v9.9.9' },
    placementCandidates: [env.localCandidate],
  });
  const firstPause = await waitForRun(env.dispatcher, started.runId, (r) => r.status === 'awaiting_approval');
  assertStages(firstPause, {
    dry_plan: 'succeeded',
    cond_plan_ok: 'succeeded',
    approve_phase1: 'awaiting_approval',
  });
  assert.equal(firstPause.stages['exec_phase1']?.status, 'pending');

  env.dispatcher.approveWorkflowStage(started.runId, 'approve_phase1', {
    status: 'approved',
    approverId: 'release-manager',
    note: 'phase1 ok',
  });
  const secondPause = await waitForRun(env.dispatcher, started.runId, (r) => r.status === 'awaiting_approval');
  assertStages(secondPause, {
    exec_phase1: 'succeeded',
    cond_canary_ok: 'succeeded',
    cond_manual_promote: 'succeeded',
    approve_remaining: 'awaiting_approval',
    // deps of an unapproved approval stay pending; only the not-taken branch skips
    exec_remaining_auto: 'skipped',
  });
  assert.equal(secondPause.stages['exec_remaining']?.status, 'pending');
  assert.equal(rolloutCalls.length, 1);
  assert.equal(rolloutCalls[0]?.scope, 'all');
  assert.deepEqual(rolloutCalls[0]?.target_nodes, ['gcp-us']);

  env.dispatcher.approveWorkflowStage(started.runId, 'approve_remaining', {
    status: 'approved',
    approverId: 'release-manager',
    note: 'promote rest',
  });
  const finished = await waitForRun(env.dispatcher, started.runId, (r) => ['succeeded', 'failed'].includes(r.status));
  assert.equal(finished.status, 'succeeded', JSON.stringify(stageStatuses(finished), null, 2));
  assertStages(finished, {
    exec_remaining: 'succeeded',
    report_manual: 'succeeded',
    exec_remaining_auto: 'skipped',
    report_auto: 'skipped',
    approve_remaining: 'succeeded',
    canary_fail_report: 'skipped',
    plan_empty_report: 'skipped',
  });
  assert.equal(rolloutCalls.length, 2);
  assert.equal(rolloutCalls[1]?.scope, 'nodes');
  assert.deepEqual(rolloutCalls[1]?.target_nodes, ['vps1']);
});

test('W4 release supervisor: after_canary promotes remaining nodes on the first approval alone', async (t) => {
  const env = await bootEngineEnv(t);
  env.federation.setOnline(true);
  const rolloutCalls: W4RolloutCall[] = [];
  stubW4Host(env, rolloutCalls);

  const started = await env.dispatcher.startWorkflowRun('ops.release-rollout-supervisor', {
    inputs: { target_tag: 'v9.9.9', promote_remaining: 'after_canary' },
    placementCandidates: [env.localCandidate],
  });
  await waitForRun(env.dispatcher, started.runId, (r) => r.status === 'awaiting_approval');
  env.dispatcher.approveWorkflowStage(started.runId, 'approve_phase1', {
    status: 'approved',
    approverId: 'release-manager',
    note: 'phase1 + auto promote',
  });

  const finished = await waitForRun(env.dispatcher, started.runId, (r) => ['succeeded', 'failed'].includes(r.status));
  assert.equal(finished.status, 'succeeded', JSON.stringify(stageStatuses(finished), null, 2));
  assertStages(finished, {
    exec_phase1: 'succeeded',
    cond_canary_ok: 'succeeded',
    cond_after_canary_promote: 'succeeded',
    exec_remaining_auto: 'succeeded',
    report_auto: 'succeeded',
    approve_remaining: 'skipped',
    exec_remaining: 'skipped',
    report_manual: 'skipped',
    cond_manual_promote: 'succeeded',
  });
  assert.equal(rolloutCalls.length, 2);
  assert.equal(rolloutCalls[0]?.scope, 'all');
  assert.deepEqual(rolloutCalls[1]?.target_nodes, ['vps1']);
});

test('W4 release supervisor: canary failure stops the run before any remaining rollout', async (t) => {
  const env = await bootEngineEnv(t);
  env.federation.setOnline(true);
  const rolloutCalls: W4RolloutCall[] = [];
  stubW4Host(env, rolloutCalls, { failCanary: true });

  const started = await env.dispatcher.startWorkflowRun('ops.release-rollout-supervisor', {
    inputs: { target_tag: 'v9.9.9' },
    placementCandidates: [env.localCandidate],
  });
  await waitForRun(env.dispatcher, started.runId, (r) => r.status === 'awaiting_approval');
  env.dispatcher.approveWorkflowStage(started.runId, 'approve_phase1', {
    status: 'approved',
    approverId: 'release-manager',
    note: 'phase1 ok',
  });

  const finished = await waitForRun(env.dispatcher, started.runId, (r) => ['succeeded', 'failed'].includes(r.status));
  assert.equal(finished.status, 'failed');
  // failurePolicy 'stop' halts the loop at the failed canary stage: every
  // downstream stage stays pending and the failure terminal report never runs.
  assertStages(finished, { exec_phase1: 'failed' });
  for (const stageId of ['cond_canary_ok', 'canary_fail_report', 'approve_remaining', 'exec_remaining', 'exec_remaining_auto']) {
    assert.equal(finished.stages[stageId]?.status, 'pending', `stage ${stageId} must stay pending`);
  }
  assert.ok(
    rolloutCalls.length >= 1 && rolloutCalls.every((call) => call.scope === 'all'),
    `only phase1 (scope 'all') rollouts may execute, got ${JSON.stringify(rolloutCalls)}`,
  );
});

// ---------------------------------------------------------------------------
// Cross-cutting engine facts
// ---------------------------------------------------------------------------

test('W1 is the only workflow with an agent node; W1/W2/W5 tolerate extra input keys from scheduler preflight payloads', async (t) => {
  const env = await bootEngineEnv(t);
  const { OPS_WORKFLOW_DEFINITIONS } = await import('../../dispatcher/config/ops-workflows-definitions.js');
  const agentCounts = Object.fromEntries(
    OPS_WORKFLOW_DEFINITIONS.map((def) => [
      def.workflowId,
      def.nodes.filter((node) => node.kind === 'agent').length,
    ]),
  );
  assert.deepEqual(agentCounts, {
    'ops.fleet-patrol': 1,
    'ops.hub-guardian': 0,
    'ops.node-remediate': 0,
    'ops.release-rollout-supervisor': 0,
    'ops.system-hygiene': 0,
    'ops.host-change': 0,
  });
  assert.ok(
    OPS_WORKFLOW_DEFINITIONS.every((def) => !def.nodes.some((node) => node.kind === 'subworkflow')),
  );

  // Extra keys not declared in inputSchema.fields are tolerated (preflight
  // payload merge safety for the P35 schedules). The hygiene tmp dir is
  // pointed at an empty temp dir so the auto-policy run stays a clean noop.
  const hygieneTmp = path.join(env.harness.tmpDir, 'hygiene-tmp-empty');
  fs.mkdirSync(hygieneTmp, { recursive: true });
  const hostWithTmp = env.host as OpsServiceHost & { getTmpDir(): string };
  hostWithTmp.getTmpDir = () => hygieneTmp;

  const w5Run = await env.dispatcher.startWorkflowRun('ops.system-hygiene', {
    inputs: { temp_items: 0, stale_hours: 3, unexpected: 'ok' },
    placementCandidates: [env.localCandidate],
  });
  assert.equal(w5Run.inputs['unexpected'], 'ok');
  const finished = await waitForRun(env.dispatcher, w5Run.runId, (r) => ['succeeded', 'failed'].includes(r.status));
  assert.equal(finished.status, 'succeeded', JSON.stringify(stageStatuses(finished), null, 2));
  assertStages(finished, {
    plan_clean: 'succeeded',
    temp_noop_report: 'succeeded',
    ret_noop_report: 'succeeded',
    exec_temp_auto: 'skipped',
    exec_ret_auto: 'skipped',
  });
});
