import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Ajv, type ValidateFunction } from 'ajv';
import { parse as parseYaml } from 'yaml';
import { runDeterministicTool } from '../../dispatcher/adapters/tool-worker.js';
import {
  assertShellCommandPermission,
  assertToolPermission,
  DETERMINISTIC_TOOL_PERMISSIONS,
  validateDispatchRequest,
} from '../../dispatcher/core/policy.js';

// Dynamic imports use runtime-computed paths so the suite compiles before the
// modules under test exist (TDD RED), then exercises them at runtime (GREEN).
const CORE = '../../dispatcher/core/';
const ADAPTERS = '../../dispatcher/adapters/';

const OPS_READ_TOOLS = [
  'ops_fleet_snapshot',
  'ops_fleet_preflight',
  'ops_node_diagnostics',
  'ops_hub_cache_audit',
  'ops_hygiene_preflight',
  'ops_hygiene_plan',
  'ops_release_dry_run',
  'ops_suggest_action',
  'ops_policy_evaluate',
] as const;
const OPS_REMEDIATE_TOOL = 'ops_remediate';
const OPS_ALL_TOOLS = [...OPS_READ_TOOLS, OPS_REMEDIATE_TOOL] as const;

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

function onlineProbe(id: string, version: string): Record<string, unknown> {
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

const VPS_PROFILE_YAML = `schema_version: 1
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
  gcp-us:
    schema_version: 1
    node_id: gcp-us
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
      service_name: kestreldock-gcp-us.service
      service_manager: systemd
      install_root: /opt/kestreldock
    secret_refs: []
`;

interface TestEnv {
  tmp: string;
  userDataDir: string;
  nodesFile: string;
  store: any;
  host: any;
  config: any;
  probes: Map<string, any>;
  restartCalls: Array<{ id: string; options: Record<string, unknown> }>;
}

async function makeEnv(
  t: test.TestContext,
  opts: { localNodeId?: string; hubUrl?: string; hubToken?: string; preflightNodeFailures?: Record<string, { count: number; sinceMsAgo: number }> } = {},
): Promise<TestEnv> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-tool-worker-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const userDataDir = path.join(tmp, 'data');
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(tmp, 'workspaces'), { recursive: true });
  fs.writeFileSync(path.join(userDataDir, 'deployment-profiles.yaml'), VPS_PROFILE_YAML, {
    mode: 0o600,
  });

  if (opts.preflightNodeFailures) {
    const state: Record<string, unknown> = {
      updated_at: new Date(NOW_MS).toISOString(),
      node_failures: {},
    };
    for (const [id, entry] of Object.entries(opts.preflightNodeFailures)) {
      (state['node_failures'] as Record<string, unknown>)[id] = {
        count: entry.count,
        since_ms: NOW_MS - entry.sinceMsAgo,
      };
    }
    fs.writeFileSync(path.join(userDataDir, 'ops-preflight-state.json'), JSON.stringify(state), {
      mode: 0o600,
    });
  }

  if (opts.hubUrl) {
    const secretsDir = path.join(userDataDir, 'secrets');
    fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    const tokenPath = path.join(secretsDir, 'hub-token');
    fs.writeFileSync(tokenPath, opts.hubToken ?? 'hub-token-test', { mode: 0o600 });
    fs.writeFileSync(
      path.join(userDataDir, 'ops-hub.yaml'),
      [
        'version: 1',
        `hub_url: ${opts.hubUrl}`,
        'hub_node_id: kdk-hub',
        `token_file: ${tokenPath}`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
  }

  const { StateStore } = await import(CORE + 'state-store.js');
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  t.after(() => store.close());

  const nodesFile = path.join(userDataDir, 'nodes.yaml');
  const config = {
    paths: {
      nodesFile,
      userDataDir,
      runsDir: path.join(tmp, 'runs'),
    },
    lifecycle: {},
  };
  const probes = new Map<string, any>();
  const restartCalls: TestEnv['restartCalls'] = [];
  const localNodeId = opts.localNodeId ?? 'kdk-hub';

  const host: any = {
    nodeFederation: {
      localNodeId,
      listNodes: () => [
        { id: 'vps1', url: 'http://127.0.0.1:8791', enabled: true, title: 'VPS' },
        { id: 'gcp-us', url: 'http://127.0.0.1:8793', enabled: true, title: 'GCP' },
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
    config,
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
      release_check_error: null,
      cached_tags: ['v9.9.9'],
      archive_count: 1,
      invalid_archives: [],
      missing_for_latest: false,
      cache_healthy: true,
      all_cached_valid: true,
      cache_repairable: false,
      summary_detail: '1 cached tag(s), 1 archive(s), 0 invalid; latest=v9.9.9',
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

  return { tmp, userDataDir, nodesFile, store, host, config, probes, restartCalls };
}

async function buildRuntime(env: TestEnv, context: Record<string, unknown>): Promise<any> {
  const { buildOpsToolRuntime } = await import(CORE + 'ops-tool-runtime.js');
  const { KESTRELDOCK_VERSION } = await import(CORE + 'version.js');
  return buildOpsToolRuntime({
    config: env.config,
    stateStore: env.store,
    getLocalHost: () => env.host,
    releaseDryRun: async (params: Record<string, unknown> = {}) => ({
      plan_ok: true,
      target_tag_resolved: params['target_tag'] ?? 'v9.9.9',
      canary_node_id: 'gcp-us',
      canary_list: ['gcp-us'],
      remaining_node_ids: ['vps1'],
      remaining_count: 1,
      phase1_approval_target_nodes:
        params['promote_remaining'] === 'after_canary' ? ['vps1'] : ['gcp-us'],
      eligible_count: 2,
      plan_summary: 'Release v9.9.9: 2 eligible node(s), canary gcp-us, 1 remaining',
      skipped_summary: 'none',
      phase1_release_params: {
        scope: 'all',
        target_tag: params['target_tag'] ?? 'v9.9.9',
        target_nodes: ['gcp-us'],
      },
      remaining_release_params: {
        scope: 'nodes',
        target_tag: params['target_tag'] ?? 'v9.9.9',
        target_nodes: ['vps1'],
      },
    }),
    context: {
      taskRunId: 'run_t1',
      parentRunId: 'wf_run_t1',
      traceId: 'tr_t1',
      ...context,
    } as any,
  });
}

function loadToolRunnerSchema(): ValidateFunction {
  const schemaPath = path.join(process.cwd(), 'schemas', 'tool-runner-result.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as Record<string, unknown>;
  const ajv = new Ajv({ allErrors: true, strict: false });
  return ajv.compile(schema);
}

const structuredResultOf = (res: any): Record<string, unknown> => ({
  tool: res.tool,
  ok: res.ok,
  summary: res.summary,
  stats: res.stats,
  artifacts: res.artifacts.map((a: any) => a.name),
});

test('all 10 ops deterministic tools return schema-valid results matching OPS_TOOL_STATS_SAMPLE', async (t) => {
  const env = await makeEnv(t, { preflightNodeFailures: { vps1: { count: 3, sinceMsAgo: 250_000 } } });
  const { KESTRELDOCK_VERSION } = await import(CORE + 'version.js');
  env.probes.set('vps1', { ...offlineProbe('vps1', 3), info: { version: '0.0.1' } });
  env.probes.set('gcp-us', onlineProbe('gcp-us', KESTRELDOCK_VERSION));
  env.probes.set('mac-m5', onlineProbe('mac-m5', KESTRELDOCK_VERSION));
  const { OPS_TOOL_STATS_SAMPLE } = await import(ADAPTERS + 'ops-fleet-tools.js');
  const opsRuntime = await buildRuntime(env, {});
  const validate = loadToolRunnerSchema();

  // ops_remediate runs first: it needs the prefilled preflight evidence and
  // flips vps1 back online in the fake probe map.
  const cases: Array<{ tool: string; toolArgs: Record<string, unknown> }> = [
    {
      tool: 'ops_remediate',
      toolArgs: {
        action_kind: 'restart_managed_node_service',
        step_key: 'w3-restart-vps1',
        target_node_id: 'vps1',
        params: {},
      },
    },
    { tool: 'ops_fleet_snapshot', toolArgs: { refresh: true } },
    { tool: 'ops_fleet_preflight', toolArgs: {} },
    { tool: 'ops_node_diagnostics', toolArgs: { node_id: 'vps1' } },
    { tool: 'ops_hub_cache_audit', toolArgs: {} },
    { tool: 'ops_hygiene_preflight', toolArgs: {} },
    { tool: 'ops_hygiene_plan', toolArgs: {} },
    { tool: 'ops_release_dry_run', toolArgs: { target_tag: 'v9.9.9' } },
    {
      tool: 'ops_suggest_action',
      toolArgs: {
        requested_action: 'auto_suggest',
        node_id: 'vps1',
        online: false,
        managed: true,
        purpose: 'production',
        deploy_enabled: true,
        offline_seconds: 250,
        consecutive_probe_failures: 3,
      },
    },
    { tool: 'ops_policy_evaluate', toolArgs: { action_kind: 'none' } },
  ];

  for (const { tool, toolArgs } of cases) {
    const res = await runDeterministicTool(tool, {
      workdir: env.tmp,
      runId: 'run_t1',
      stateStore: env.store,
      toolArgs,
      permissionTier: 'execute',
      opsRuntime,
    });
    assert.equal(res.tool, tool);
    assert.equal(res.ok, true, `${tool} ok`);
    assert.ok(res.summary.length > 0, `${tool} summary non-empty`);
    assert.ok(validate(structuredResultOf(res)), `${tool} structuredResult valid: ${JSON.stringify(validate.errors)}`);
    const sample = OPS_TOOL_STATS_SAMPLE[tool];
    assert.ok(sample, `${tool} has OPS_TOOL_STATS_SAMPLE entry`);
    for (const key of Object.keys(sample)) {
      assert.ok(key in res.stats, `${tool} stats missing sample key '${key}'`);
    }
    assert.deepEqual(res.artifacts, [], `${tool} artifacts empty array`);
  }
});

test('ops_suggest_action decides purely from its input node facts (never the hub snapshot offender)', async (t) => {
  // The fleet snapshot's first offender is 'mac-offender'; suggestions must
  // still follow the node facts passed in toolArgs (W3 execution target
  // invariant: action matches $input.node_id, not the fleet-wide offender).
  const env = await makeEnv(t, { preflightNodeFailures: { 'mac-offender': { count: 5, sinceMsAgo: 400_000 } } });
  const { KESTRELDOCK_VERSION } = await import(CORE + 'version.js');
  env.probes.set('mac-offender', offlineProbe('mac-offender', 5));
  env.probes.set('vps1', offlineProbe('vps1', 3));
  env.probes.set('vps2', onlineProbe('vps2', KESTRELDOCK_VERSION));
  const opsRuntime = await buildRuntime(env, {});

  const suggest = (toolArgs: Record<string, unknown>) =>
    runDeterministicTool('ops_suggest_action', {
      workdir: env.tmp,
      runId: 'run_s1',
      stateStore: env.store,
      toolArgs,
      permissionTier: 'read',
      opsRuntime,
    }).then((res) => res.stats as Record<string, unknown>);

  // Offline managed deployable non-dev node → restart suggestion carrying the
  // probe facts, even though the hub snapshot's first offender is mac-offender.
  const offlineManaged = await suggest({
    node_id: 'vps1',
    online: false,
    managed: true,
    purpose: 'production',
    deploy_enabled: true,
    offline_seconds: 250,
    consecutive_probe_failures: 3,
  });
  assert.equal(offlineManaged['action_kind'], 'restart_managed_node_service');
  assert.deepEqual(offlineManaged['params'], { offline_seconds: 250, consecutive_probe_failures: 3 });
  assert.deepEqual(offlineManaged['reasons'], ['offline_managed_node_detected']);

  // Online node → none.
  const online = await suggest({
    node_id: 'vps2',
    online: true,
    managed: true,
    purpose: 'production',
    deploy_enabled: true,
  });
  assert.equal(online['action_kind'], 'none');
  assert.deepEqual(online['reasons'], ['no_matching_auto_action_for_node']);

  // diagnose_only → none even for an offline managed node (zero side effects).
  const diagnose = await suggest({
    requested_action: 'diagnose_only',
    node_id: 'vps1',
    online: false,
    managed: true,
    purpose: 'production',
    deploy_enabled: true,
  });
  assert.equal(diagnose['action_kind'], 'none');
  assert.deepEqual(diagnose['reasons'], ['diagnose_only_requested']);

  // Explicit restart → restart with zeroed probe facts; the policy gate still
  // enforces eligibility/cooldown/approval floors before execution.
  const explicit = await suggest({
    requested_action: 'restart_managed_node_service',
    node_id: 'vps1',
    online: true,
    managed: false,
    purpose: 'development',
    deploy_enabled: false,
  });
  assert.equal(explicit['action_kind'], 'restart_managed_node_service');
  assert.deepEqual(explicit['params'], { offline_seconds: 0, consecutive_probe_failures: 0 });
  assert.deepEqual(explicit['reasons'], ['explicit_restart_requested']);

  // Strict schema: missing node facts and unknown keys are rejected loudly.
  await assert.rejects(
    runDeterministicTool('ops_suggest_action', {
      workdir: env.tmp,
      runId: 'run_s2',
      stateStore: env.store,
      toolArgs: { node_id: 'vps1' },
      permissionTier: 'read',
      opsRuntime,
    }),
    /Invalid tool_args/,
  );
  await assert.rejects(
    runDeterministicTool('ops_suggest_action', {
      workdir: env.tmp,
      runId: 'run_s3',
      stateStore: env.store,
      toolArgs: {
        node_id: 'vps1',
        online: false,
        managed: true,
        deploy_enabled: true,
        bogus_key: 1,
      },
      permissionTier: 'read',
      opsRuntime,
    }),
    /Invalid tool_args/,
  );
});

test('ops_release_dry_run: promote_remaining selects the phase1 approval target set', async (t) => {
  const env = await makeEnv(t);
  const opsRuntime = await buildRuntime(env, {});
  const run = async (promoteRemaining?: string) => {
    const res = await runDeterministicTool('ops_release_dry_run', {
      workdir: env.tmp,
      runId: 'run_dr1',
      stateStore: env.store,
      toolArgs: promoteRemaining ? { promote_remaining: promoteRemaining } : {},
      permissionTier: 'read',
      opsRuntime,
    });
    return res.stats as Record<string, unknown>;
  };

  // Default (manual): phase1 approval covers only the canary list.
  const manual = await run();
  assert.equal(manual['remaining_count'], 1);
  assert.deepEqual(manual['phase1_approval_target_nodes'], ['gcp-us']);

  // after_canary: phase1 approval pre-authorizes the remaining node set.
  const afterCanary = await run('after_canary');
  assert.deepEqual(afterCanary['phase1_approval_target_nodes'], ['vps1']);

  // Unknown promote mode is rejected by the strict zod enum.
  await assert.rejects(
    runDeterministicTool('ops_release_dry_run', {
      workdir: env.tmp,
      runId: 'run_dr2',
      stateStore: env.store,
      toolArgs: { promote_remaining: 'whenever' },
      permissionTier: 'read',
      opsRuntime,
    }),
    /Invalid tool_args/,
  );
});

test('ops_fleet_preflight: baseline, cursor match, offline wake, state file mode, hub outage', async (t) => {
  const env = await makeEnv(t);
  const { KESTRELDOCK_VERSION } = await import(CORE + 'version.js');
  env.probes.set('vps1', onlineProbe('vps1', KESTRELDOCK_VERSION));
  env.probes.set('gcp-us', onlineProbe('gcp-us', KESTRELDOCK_VERSION));
  env.probes.set('mac-m5', onlineProbe('mac-m5', KESTRELDOCK_VERSION));
  const opsRuntime = await buildRuntime(env, {});
  const stateFile = path.join(env.userDataDir, 'ops-preflight-state.json');

  // First healthy run: silent baseline.
  const first = await runDeterministicTool('ops_fleet_preflight', {
    workdir: env.tmp,
    runId: 'run_p1',
    stateStore: env.store,
    toolArgs: {},
    permissionTier: 'read',
    opsRuntime,
  });
  assert.equal(first.ok, true);
  assert.equal(first.stats['should_wake'], false, 'healthy first run is silent baseline');
  assert.equal((first.stats['payload'] as Record<string, unknown>)['hub_unreachable'], false);
  assert.ok(fs.existsSync(stateFile), 'ops-preflight-state.json written');
  const mode = fs.statSync(stateFile).mode & 0o777;
  assert.equal(mode, 0o600, `state file mode 0o600, got 0o${mode.toString(8)}`);
  const firstCursors = first.stats['cursor_updates'] as Record<string, unknown>;
  assert.equal(typeof firstCursors['fleet_signature'], 'string');
  assert.deepEqual(firstCursors['node_failures'], {});

  // Same signature in _memory.cursors -> still silent.
  const second = await runDeterministicTool('ops_fleet_preflight', {
    workdir: env.tmp,
    runId: 'run_p2',
    stateStore: env.store,
    toolArgs: { _memory: { namespace: 'ops', cursors: { fleet_signature: firstCursors['fleet_signature'] }, semantic: [], episodic: [] } },
    permissionTier: 'read',
    opsRuntime,
  });
  assert.equal(second.stats['should_wake'], false, 'unchanged signature stays silent');

  // Node goes offline -> wake + node_failures tracking.
  env.probes.set('vps1', offlineProbe('vps1', 0));
  const third = await runDeterministicTool('ops_fleet_preflight', {
    workdir: env.tmp,
    runId: 'run_p3',
    stateStore: env.store,
    toolArgs: { _memory: { namespace: 'ops', cursors: { fleet_signature: firstCursors['fleet_signature'] }, semantic: [], episodic: [] } },
    permissionTier: 'read',
    opsRuntime,
  });
  assert.equal(third.stats['should_wake'], true, 'offline node wakes');
  const payload = third.stats['payload'] as Record<string, unknown>;
  assert.deepEqual(payload['offline_node_ids'], ['vps1']);
  assert.equal(payload['first_offender_node_id'], 'vps1');
  const failures = (third.stats['cursor_updates'] as Record<string, any>)['node_failures'];
  assert.equal(failures['vps1']['count'], 1);
  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(persisted['node_failures']['vps1']['count'], 1);
  assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);

  // Hub-client mode with dead Hub: ok=true, should_wake=true, hub_unreachable=true (no throw).
  const hubDownEnv = await makeEnv(t, { localNodeId: 'mac-m5', hubUrl: 'http://127.0.0.1:1' });
  const hubDownRuntime = await buildRuntime(hubDownEnv, {});
  assert.equal(hubDownRuntime.isHubClientMode(), true);
  const outage = await runDeterministicTool('ops_fleet_preflight', {
    workdir: hubDownEnv.tmp,
    runId: 'run_p4',
    stateStore: hubDownEnv.store,
    toolArgs: {},
    permissionTier: 'read',
    opsRuntime: hubDownRuntime,
  });
  assert.equal(outage.ok, true, 'hub outage still ok');
  assert.equal(outage.stats['should_wake'], true, 'hub outage wakes');
  assert.equal((outage.stats['payload'] as Record<string, unknown>)['hub_unreachable'], true);
});

test('ops_fleet_snapshot/preflight: hub health transition flips hub_healthy and wakes via fleet signature', async (t) => {
  const env = await makeEnv(t);
  const { KESTRELDOCK_VERSION } = await import(CORE + 'version.js');
  env.probes.set('vps1', onlineProbe('vps1', KESTRELDOCK_VERSION));
  env.probes.set('gcp-us', onlineProbe('gcp-us', KESTRELDOCK_VERSION));
  env.probes.set('mac-m5', onlineProbe('mac-m5', KESTRELDOCK_VERSION));
  let hubOk = true;
  env.host.probeLocalHubHealth = async () => ({ ok: hubOk, version: KESTRELDOCK_VERSION });
  const opsRuntime = await buildRuntime(env, {});

  const snapshotUp = await runDeterministicTool('ops_fleet_snapshot', {
    workdir: env.tmp,
    runId: 'run_h1',
    stateStore: env.store,
    toolArgs: { refresh: true },
    permissionTier: 'read',
    opsRuntime,
  });
  assert.equal(snapshotUp.stats['hub_healthy'], true);

  const first = await runDeterministicTool('ops_fleet_preflight', {
    workdir: env.tmp,
    runId: 'run_h2',
    stateStore: env.store,
    toolArgs: {},
    permissionTier: 'read',
    opsRuntime,
  });
  assert.equal(first.stats['should_wake'], false, 'healthy baseline stays silent');
  const signature = (first.stats['cursor_updates'] as Record<string, unknown>)['fleet_signature'];
  assert.equal(typeof signature, 'string');

  // kdk-serve dies: hub_healthy flips and the Hub entry reads back offline.
  hubOk = false;
  const snapshotDown = await runDeterministicTool('ops_fleet_snapshot', {
    workdir: env.tmp,
    runId: 'run_h3',
    stateStore: env.store,
    toolArgs: { refresh: true },
    permissionTier: 'read',
    opsRuntime,
  });
  assert.equal(snapshotDown.stats['hub_healthy'], false);
  const hubEntry = (snapshotDown.stats['nodes'] as Array<Record<string, unknown>>).find((n) => n['is_hub'] === true);
  assert.ok(hubEntry, 'snapshot must include the local Hub entry');
  assert.equal(hubEntry['online'], false);
  const downCounts = snapshotDown.stats['counts'] as Record<string, unknown>;
  assert.equal(downCounts['online'], 3, 'three remote nodes remain online');
  assert.equal(downCounts['offline'], 1, 'only the Hub entry is offline');

  const second = await runDeterministicTool('ops_fleet_preflight', {
    workdir: env.tmp,
    runId: 'run_h4',
    stateStore: env.store,
    toolArgs: { _memory: { namespace: 'ops', cursors: { fleet_signature: signature }, semantic: [], episodic: [] } },
    permissionTier: 'read',
    opsRuntime,
  });
  assert.equal(second.stats['should_wake'], true, 'hub health transition must wake the preflight');
});

test('ops_policy_evaluate and ops_remediate normalize null target_node_id/params', async (t) => {
  const env = await makeEnv(t);
  const opsRuntime = await buildRuntime(env, {});

  const evaluated = await runDeterministicTool('ops_policy_evaluate', {
    workdir: env.tmp,
    runId: 'run_n1',
    stateStore: env.store,
    toolArgs: { action_kind: 'none', target_node_id: null, params: null },
    permissionTier: 'read',
    opsRuntime,
  });
  assert.equal(evaluated.ok, true);
  assert.equal(evaluated.stats['empty'], true);
  assert.equal(evaluated.stats['decision'], 'blocked');

  // null target/params normalized (not a zod 'Invalid tool_args' rejection);
  // empty temp dir makes the policy require approval, proving evaluation ran.
  await assert.rejects(
    runDeterministicTool('ops_remediate', {
      workdir: env.tmp,
      runId: 'run_n2',
      stateStore: env.store,
      toolArgs: {
        action_kind: 'hygiene_temp_cleanup',
        step_key: 'w5-hygiene-null',
        target_node_id: null,
        params: null,
      },
      permissionTier: 'execute',
      opsRuntime,
    }),
    (err: any) => {
      assert.equal(err.name, 'PolicyViolationError');
      assert.equal(err.code, 'ops_approval_required');
      return true;
    },
  );
});

test('ops_remediate propagates runtime failures loudly; missing opsRuntime refused', async (t) => {
  const env = await makeEnv(t);
  const failingRuntime: any = {
    executeRemediate: async () => {
      throw new Error('ops_execute exploded');
    },
  };
  await assert.rejects(
    runDeterministicTool('ops_remediate', {
      workdir: env.tmp,
      runId: 'run_f1',
      stateStore: env.store,
      toolArgs: {
        action_kind: 'restart_managed_node_service',
        step_key: 'w3-restart',
        target_node_id: 'vps1',
        params: {},
      },
      permissionTier: 'execute',
      opsRuntime: failingRuntime,
    }),
    /ops_execute exploded/,
  );

  await assert.rejects(
    runDeterministicTool('ops_fleet_snapshot', {
      workdir: env.tmp,
      runId: 'run_f2',
      stateStore: env.store,
      toolArgs: {},
      permissionTier: 'read',
    }),
    (err: any) => {
      assert.equal(err.name, 'PolicyViolationError');
      assert.equal(err.code, 'ops_runtime_unavailable');
      return true;
    },
  );

  const opsRuntime = await buildRuntime(env, {});
  await assert.rejects(
    runDeterministicTool('ops_remediate', {
      workdir: env.tmp,
      runId: 'run_f3',
      stateStore: env.store,
      toolArgs: { action_kind: 'none', step_key: 'x' },
      permissionTier: 'execute',
      opsRuntime,
    }),
    /Invalid tool_args/,
  );
  await assert.rejects(
    runDeterministicTool('ops_node_diagnostics', {
      workdir: env.tmp,
      runId: 'run_f4',
      stateStore: env.store,
      toolArgs: {},
      permissionTier: 'read',
      opsRuntime,
    }),
    /Invalid tool_args/,
  );
});

// ---- Hub-client forwarding tests against a stub MCP Hub ----

interface RecordedToolCall {
  tool: string;
  args: Record<string, unknown>;
}

interface StubHub {
  baseUrl: string;
  calls: RecordedToolCall[];
  close: () => Promise<void>;
}

async function startStubHub(
  t: test.TestContext,
  handler: (args: Record<string, unknown>) => Record<string, unknown>,
): Promise<StubHub> {
  const { Server: McpSdkServer } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { StreamableHTTPServerTransport } = await import(
    '@modelcontextprotocol/sdk/server/streamableHttp.js'
  );
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import(
    '@modelcontextprotocol/sdk/types.js'
  );
  const calls: RecordedToolCall[] = [];
  const httpServer: Server = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url) {
      res.writeHead(405).end();
      return;
    }
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      void (async () => {
        const body = JSON.parse(raw);
        const server = new McpSdkServer({ name: 'stub-ops-hub', version: '1.0.0' }, { capabilities: { tools: {} } });
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [
            { name: 'ops_fleet_snapshot', description: 'stub', inputSchema: { type: 'object' as const, properties: {} } },
            { name: 'ops_execute_action', description: 'stub', inputSchema: { type: 'object' as const, properties: {} } },
          ],
        }));
        server.setRequestHandler(CallToolRequestSchema, async (request) => {
          const args = (request.params.arguments ?? {}) as Record<string, unknown>;
          calls.push({ tool: request.params.name, args });
          const payload = await handler(args);
          return { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }] };
        });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => {
          void transport.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      })().catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
        else res.end();
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const address = httpServer.address();
  assert.ok(address && typeof address === 'object');
  const stub: StubHub = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.closeAllConnections?.();
        httpServer.close(() => resolve());
      }),
  };
  t.after(() => stub.close());
  return stub;
}

function createApprovedWorkflowRun(
  store: any,
  runId: string,
  stageId: string,
  approverId: string,
  reviewInputs: Record<string, unknown> = {},
): void {
  const now = new Date().toISOString();
  store.createWorkflowRun({
    runId,
    workflowId: 'ops.reconcile',
    pinnedVersion: '1.0.0',
    tenantId: null,
    traceId: 'tr-hub',
    parentRunId: null,
    status: 'running',
    inputs: {},
    snapshot: {
      schemaVersion: 1,
      runId,
      workflowId: 'ops.reconcile',
      pinnedVersion: '1.0.0',
      definitionHash: 'd'.repeat(64),
      definition: {
        schemaVersion: 1,
        workflowId: 'ops.reconcile',
        name: 'Ops reconcile',
        owner: 'platform',
        description: 'test',
        tags: [],
        inputSchema: { fields: {} },
        outputSchema: { fields: {} },
        permissionRequirements: { maxTier: 'execute' },
        compatibility: {},
        placement: { scope: 'fleet_portable', strategy: 'per_stage' },
        maxParallel: 1,
        failurePolicy: 'stop',
        nodes: [{ id: stageId, kind: 'approval', dependsOn: [] }],
        edges: [],
      },
      stageBindings: [],
      placementSnapshot: {
        scope: 'fleet_portable',
        strategy: 'per_stage',
        resolution: { ok: true, strategy: 'per_stage', scope: 'fleet_portable', evaluatedAt: now, stages: [], issues: [] },
        stageAssignments: [],
        reassignmentHistory: [],
      },
      createdAt: now,
      snapshotHash: 's'.repeat(64),
    },
    stages: {
      [stageId]: {
        nodeId: stageId,
        kind: 'approval',
        status: 'succeeded',
        assignedNodeId: null,
        taskRunId: null,
        childWorkflowRunId: null,
        attempts: 1,
        reworkCount: 0,
        dispatchedToWorker: false,
        output: null,
        summary: 'approved by operator',
        errorCode: null,
        errorMessage: null,
        artifactIds: [],
        approvalDecision: { status: 'approved', approverId, decidedAt: now },
        // Persisted approval context: `reviewInputs` is what the approver
        // actually reviewed (e.g. the W3 human_gate target_node_id binding),
        // and the ops runtime verifies request coverage against it before
        // attaching a human_approval envelope.
        approvalContext: {
          workflowRunId: runId,
          workflowId: 'ops.reconcile',
          workflowVersion: '1.0.0',
          stageId,
          approverPolicy: 'ops_autonomy_review',
          description: null,
          summary: 'approved by operator',
          reviewInputs,
          upstreamSummaries: {},
          artifacts: [],
          availableActions: { approve: true, reject: true, allowedInputOverrideKeys: [] },
          requestedAt: now,
        },
        startedAt: now,
        finishedAt: now,
      },
    },
    outputs: null,
    errorCode: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
  });
}

test('hub-client executeRemediate: require_approval without local approval makes zero non-dry-run calls', async (t) => {
  const hub = await startStubHub(t, (args) => {
    if (args['dry_run'] === true) {
      return {
        decision: 'require_approval',
        reasons: ['circuit_open'],
        circuit_open_until: null,
        effective_limits: {},
        empty: false,
      };
    }
    return {
      ok: true,
      stats: {
        executed: true,
        action_kind: args['action_kind'],
        decision: 'human_approved',
        verified: true,
        result: {},
        verification: {},
        ledger_id: 'led-hub-1',
      },
    };
  });
  const env = await makeEnv(t, { localNodeId: 'mac-m5', hubUrl: hub.baseUrl, hubToken: 'tok-hub-123' });
  const { PolicyViolationError } = await import(CORE + 'policy.js');
  const runtime = await buildRuntime(env, { taskRunId: 'task-hub', parentRunId: 'wf-hub-1', traceId: 'tr-hub' });
  assert.equal(runtime.isHubClientMode(), true);

  await assert.rejects(
    runtime.executeRemediate({
      action_kind: 'restart_managed_node_service',
      step_key: 'w3-restart',
      target_node_id: 'vps1',
      params: {},
    }),
    (err: any) => {
      assert.ok(err instanceof PolicyViolationError);
      assert.equal(err.code, 'ops_approval_required');
      return true;
    },
  );
  const nonDry = hub.calls.filter((c) => c.tool === 'ops_execute_action' && c.args['dry_run'] !== true);
  assert.equal(nonDry.length, 0, 'no non-dry-run call without local approval');
  assert.equal(env.restartCalls.length, 0);
});

test('hub-client executeRemediate: approved local stage forwards human_approval with matching hash and idempotency_scope', async (t) => {
  const hub = await startStubHub(t, (args) => {
    if (args['dry_run'] === true) {
      return {
        decision: 'require_approval',
        reasons: ['circuit_open'],
        circuit_open_until: null,
        effective_limits: {},
        empty: false,
      };
    }
    return {
      ok: true,
      stats: {
        executed: true,
        action_kind: args['action_kind'],
        decision: 'human_approved',
        verified: true,
        result: {},
        verification: {},
        ledger_id: 'led-hub-2',
      },
    };
  });
  const env = await makeEnv(t, { localNodeId: 'mac-m5', hubUrl: hub.baseUrl, hubToken: 'tok-hub-123' });
  const { computeOpsActionHash } = await import(CORE + 'ops-remediate-executor.js');
  createApprovedWorkflowRun(env.store, 'wf-hub-1', 'approve_restart', 'operator-9', {
    target_node_id: 'vps1',
  });
  const runtime = await buildRuntime(env, { taskRunId: 'task-hub', parentRunId: 'wf-hub-1', traceId: 'tr-hub' });

  const stats = (await runtime.executeRemediate({
    action_kind: 'restart_managed_node_service',
    step_key: 'w3-restart',
    target_node_id: 'vps1',
    params: {},
    approval_node_id: 'approve_restart',
  })) as Record<string, unknown>;

  assert.equal(stats['verified'], true);
  const nonDry = hub.calls.filter((c) => c.tool === 'ops_execute_action' && c.args['dry_run'] !== true);
  assert.equal(nonDry.length, 1);
  const call = nonDry[0]!.args;
  assert.equal(call['action_kind'], 'restart_managed_node_service');
  assert.equal(call['step_key'], 'w3-restart');
  assert.equal(call['target_node_id'], 'vps1');
  assert.deepEqual(call['params'], {});
  assert.equal(call['caller_node_id'], 'mac-m5');
  assert.equal(call['idempotency_scope'], 'wf-hub-1');
  const approval = call['human_approval'] as Record<string, unknown>;
  assert.ok(approval, 'human_approval attached');
  assert.equal(approval['workflow_run_id'], 'wf-hub-1');
  assert.equal(approval['node_id'], 'approve_restart');
  assert.equal(approval['approver_id'], 'operator-9');
  assert.equal(
    approval['action_hash'],
    computeOpsActionHash('restart_managed_node_service', 'vps1', {}),
    'action_hash matches canonical hash over identical params',
  );
});

test('hub-client executeRemediate: approved stage for a different target node makes zero non-dry-run calls', async (t) => {
  const hub = await startStubHub(t, (args) => {
    if (args['dry_run'] === true) {
      return {
        decision: 'require_approval',
        reasons: ['circuit_open'],
        circuit_open_until: null,
        effective_limits: {},
        empty: false,
      };
    }
    return {
      ok: true,
      stats: {
        executed: true,
        action_kind: args['action_kind'],
        decision: 'human_approved',
        verified: true,
        result: {},
        verification: {},
        ledger_id: 'led-hub-scope',
      },
    };
  });
  const env = await makeEnv(t, { localNodeId: 'mac-m5', hubUrl: hub.baseUrl, hubToken: 'tok-hub-123' });
  const { PolicyViolationError } = await import(CORE + 'policy.js');
  // The human approved a restart for 'vps-other'; the request pivots to vps1.
  createApprovedWorkflowRun(env.store, 'wf-hub-9', 'approve_restart', 'operator-9', {
    target_node_id: 'vps-other',
  });
  const runtime = await buildRuntime(env, { taskRunId: 'task-hub', parentRunId: 'wf-hub-9', traceId: 'tr-hub' });

  await assert.rejects(
    runtime.executeRemediate({
      action_kind: 'restart_managed_node_service',
      step_key: 'w3-restart',
      target_node_id: 'vps1',
      params: {},
      approval_node_id: 'approve_restart',
    }),
    (err: any) => {
      assert.ok(err instanceof PolicyViolationError);
      assert.equal(err.code, 'ops_approval_scope_mismatch');
      return true;
    },
  );
  const nonDry = hub.calls.filter((c) => c.tool === 'ops_execute_action' && c.args['dry_run'] !== true);
  assert.equal(nonDry.length, 0, 'scope mismatch refuses before any non-dry-run Hub call');
  assert.equal(env.restartCalls.length, 0);
});

test('getFleetSnapshot: local-direct reports view local_direct; hub-client reports view hub_client', async (t) => {
  const hub = await startStubHub(t, (args) => {
    if (args['dry_run'] === true) {
      return { decision: 'auto', reasons: [], circuit_open_until: null, effective_limits: {}, empty: false };
    }
    // The Hub built this snapshot locally (its own view marker); the Mac
    // client must override it with the transport-mode marker.
    return { scope: 'hub_fleet', view: 'local_direct', hub_node_id: 'kdk-hub', counts: { total: 1 } };
  });

  // Local-direct: no ops-hub.yaml, local node IS the Hub.
  const localEnv = await makeEnv(t);
  const localRuntime = await buildRuntime(localEnv, {});
  assert.equal(localRuntime.isHubClientMode(), false);
  const localSnap = (await localRuntime.getFleetSnapshot({ refresh: false })) as Record<string, unknown>;
  assert.equal(localSnap['view'], 'local_direct');
  const localTool = await runDeterministicTool('ops_fleet_snapshot', {
    workdir: localEnv.tmp,
    runId: 'run_v1',
    stateStore: localEnv.store,
    toolArgs: {},
    permissionTier: 'read',
    opsRuntime: localRuntime,
  });
  assert.equal((localTool.stats as Record<string, unknown>)['view'], 'local_direct');

  // Hub-client: ops-hub.yaml points at a different node (the Hub).
  const clientEnv = await makeEnv(t, { localNodeId: 'mac-m5', hubUrl: hub.baseUrl, hubToken: 'tok-hub-123' });
  const clientRuntime = await buildRuntime(clientEnv, {});
  assert.equal(clientRuntime.isHubClientMode(), true);
  const clientSnap = (await clientRuntime.getFleetSnapshot({ refresh: false })) as Record<string, unknown>;
  assert.equal(clientSnap['view'], 'hub_client', 'hub-client snapshot carries the transport-mode marker');
  assert.equal(clientSnap['scope'], 'hub_fleet');
});

test('hub-client executeRemediate: release_rollout always carries approval and skips policy dry-run', async (t) => {
  const hub = await startStubHub(t, (args) => ({
    ok: true,
    stats: {
      executed: true,
      action_kind: args['action_kind'],
      decision: 'human_approved',
      verified: true,
      result: {},
      verification: {},
      ledger_id: 'led-hub-3',
    },
  }));
  const env = await makeEnv(t, { localNodeId: 'mac-m5', hubUrl: hub.baseUrl, hubToken: 'tok-hub-123' });
  const { computeOpsActionHash } = await import(CORE + 'ops-remediate-executor.js');
  createApprovedWorkflowRun(env.store, 'wf-hub-2', 'approve_release', 'operator-1');
  const runtime = await buildRuntime(env, { taskRunId: 'task-rel', parentRunId: 'wf-hub-2', traceId: 'tr-rel' });

  const stats = (await runtime.executeRemediate({
    action_kind: 'release_rollout',
    step_key: 'w4-release',
    params: { target_tag: 'v9.9.9' },
    approval_node_id: 'approve_release',
  })) as Record<string, unknown>;
  assert.equal(stats['verified'], true);

  const releaseCalls = hub.calls.filter((c) => c.tool === 'ops_execute_action' && c.args['action_kind'] === 'release_rollout');
  assert.equal(releaseCalls.length, 1, 'exactly one release_rollout call (no policy dry-run)');
  assert.equal(releaseCalls[0]!.args['dry_run'], false, 'single non-dry-run release call');
  const approval = releaseCalls[0]!.args['human_approval'] as Record<string, unknown>;
  assert.ok(approval, 'release_rollout carries human_approval');
  assert.equal(
    approval['action_hash'],
    computeOpsActionHash('release_rollout', undefined, { target_tag: 'v9.9.9' }),
  );
  assert.equal(releaseCalls[0]!.args['idempotency_scope'], 'wf-hub-2');
});

test('policy tiers, role allowlist, and dispatch admission accept all 10 ops tools', async (t) => {
  for (const tool of OPS_READ_TOOLS) {
    assert.equal(DETERMINISTIC_TOOL_PERMISSIONS[tool], 'read', `${tool} read tier`);
    assert.equal(assertToolPermission(tool, 'read', 'execution'), 'read');
    assert.equal(assertToolPermission(tool, undefined, 'dispatch_admission'), 'read');
  }
  assert.equal(DETERMINISTIC_TOOL_PERMISSIONS[OPS_REMEDIATE_TOOL], 'execute');
  assert.equal(assertToolPermission(OPS_REMEDIATE_TOOL, 'execute', 'execution'), 'execute');
  assert.equal(assertToolPermission(OPS_REMEDIATE_TOOL, 'deploy', 'dispatch_admission'), 'execute');
  assert.throws(
    () => assertToolPermission(OPS_REMEDIATE_TOOL, 'read', 'execution'),
    (err: any) => err.code === 'permission_denied',
  );
  assert.throws(
    () => assertToolPermission('ops_bogus', 'execute', 'execution'),
    (err: any) => err.code === 'tool_permission_unknown',
  );

  const roleYamlPath = path.join(process.cwd(), 'roles', 'general', 'tool_runner', 'role.yaml');
  const roleYaml = parseYaml(fs.readFileSync(roleYamlPath, 'utf8')) as { tools: string[]; permission_tier: string };
  for (const tool of OPS_ALL_TOOLS) {
    assert.ok(roleYaml.tools.includes(tool), `general/tool_runner role allows ${tool}`);
  }
  assert.equal(roleYaml.permission_tier, 'execute');

  const env = await makeEnv(t);
  const role: any = {
    name: 'general/tool_runner',
    adapter: 'tool_worker',
    permission_tier: 'execute',
    tools: [...roleYaml.tools],
    pre_pipeline: [],
    mcp_tools: [],
    write_access: 'workspace_direct',
    timeout_seconds: 600,
    max_turns: 1,
  };
  for (const tool of OPS_ALL_TOOLS) {
    const validated = validateDispatchRequest(
      { role: 'general/tool_runner', task: `run ${tool}`, inputs: { tool, tool_args: {} } },
      role,
      { defaultWorkspace: env.tmp, maxWaitSeconds: 1 },
    );
    assert.equal(validated.request.inputs?.['tool'], tool, `admission accepts ${tool}`);
  }
  assert.throws(
    () =>
      validateDispatchRequest(
        { role: 'general/tool_runner', task: 'x', inputs: { tool: 'ops_bogus', tool_args: {} } },
        role,
        { defaultWorkspace: env.tmp, maxWaitSeconds: 1 },
      ),
    (err: any) => err.code === 'tool_permission_unknown' || err.code === 'tool_not_allowed',
  );

  // Keep the shell policy import referenced (admission path shares it).
  assert.equal(typeof assertShellCommandPermission, 'function');
});
