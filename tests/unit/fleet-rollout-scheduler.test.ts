import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DeploymentProfileV1Schema,
  type DeploymentProfileV1,
} from '../../dispatcher/core/deployment-profile.js';
import {
  FleetAutoRolloutScheduler,
  isWithinMaintenanceWindows,
} from '../../dispatcher/core/fleet-rollout-scheduler.js';
import type { NodeProbeResult } from '../../dispatcher/core/node-federation.js';
import type { UpgradePlanPreview } from '../../dispatcher/core/release-updater.js';
import type { ComputeNodeConfig } from '../../dispatcher/core/types.js';

function makeNode(id: string, overrides: Partial<ComputeNodeConfig> = {}): ComputeNodeConfig {
  return {
    id,
    title: id,
    url: 'http://127.0.0.1:8790',
    enabled: true,
    readonly_only: false,
    trust_zone: 'private_lan',
    allow_private_http: true,
    priority: 10,
    tags: [],
    timeout_seconds: 60,
    description: '',
    ...overrides,
  };
}

function makeProfile(id: string, overrides: Partial<DeploymentProfileV1> = {}): DeploymentProfileV1 {
  return {
    schema_version: 1,
    node_id: id,
    owner: { scope: 'platform' },
    deploy_enabled: true,
    purpose: 'production',
    platform: { os: 'linux', architecture: 'x64', runtime: 'systemd' },
    adapter: 'linux_systemd',
    channel: 'stable',
    install: { service_name: 'kdk.service', service_manager: 'systemd', install_root: '/opt/kestreldock' },
    secret_refs: [],
    ...overrides,
  };
}

function makeProbe(id: string, active = 0, queued = 0): NodeProbeResult {
  const node = makeNode(id);
  return {
    node,
    online: true,
    latencyMs: 10,
    checkedAt: '2026-12-23T02:30:00.000Z',
    info: {
      node_id: id,
      profile: 'default',
      version: '0.9.2',
      git_commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      pressure_level: 'normal',
      active_model_workers: active,
      effective_model_limit: 2,
      active_tool_workers: 0,
      max_tool_workers: 2,
      queued_jobs: queued,
      max_queue_size: 8,
      backends_ok: true,
      capabilities: [],
      enabled_roles: ['general/tool_runner'],
      readonly_roles: ['general/tool_runner'],
      timestamp: '2026-12-23T02:30:00.000Z',
      deployment_runtime: { managed: true, active_release: 'v0.9.2' },
    },
  };
}

function makePlan(nodeIds: string[]): UpgradePlanPreview {
  return {
    generated_at: '2026-12-23T02:30:00.000Z',
    scope: 'nodes',
    target_tag: 'v0.9.3',
    target_version: '0.9.3',
    current_hub_version: '0.9.3',
    hub_update_needed: false,
    release: {
      checked_at: '2026-12-23T02:30:00.000Z',
      repo: 'ShawnZhang82/KestrelDock',
      current_version: '0.9.3',
      latest_version: '0.9.3',
      latest_tag: 'v0.9.3',
      update_available: false,
      release_name: 'v0.9.3',
      release_url: 'https://github.com/ShawnZhang82/KestrelDock/releases/tag/v0.9.3',
      published_at: null,
      release_notes: null,
      assets: [],
      error: null,
    },
    nodes: nodeIds.map((id) => ({
      node_id: id,
      title: id,
      online: true,
      current_version: '0.9.2',
      current_commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      platform: 'linux',
      arch: 'x64',
      action: 'upgrade',
      reason_code: 'eligible_agent_node',
      reason: 'eligible',
      deploy_method: 'federation_agent',
      profile_source: 'explicit',
    })),
    eligible_node_count: nodeIds.length,
    skipped_node_count: 0,
  };
}

test('P26.7 DeploymentProfile upgrade_policy rejects opt_in on development/disabled nodes and invalid windows', () => {
  const validOptIn = DeploymentProfileV1Schema.safeParse(
    makeProfile('prod-a', {
      upgrade_policy: {
        mode: 'opt_in',
        maintenance_windows: [{ days_of_week: [3], start_hour_utc: 2, end_hour_utc: 4 }],
        reconnect_backoff_seconds: 120,
        drain_timeout_seconds: 60,
        canary_first: true,
        auto_pause_on_failure: true,
      },
    }),
  );
  assert.equal(validOptIn.success, true);

  const devOptIn = DeploymentProfileV1Schema.safeParse(
    makeProfile('mac-m5', {
      purpose: 'development',
      deploy_enabled: false,
      upgrade_policy: {
        mode: 'opt_in',
        maintenance_windows: [],
        reconnect_backoff_seconds: 120,
        drain_timeout_seconds: 60,
        canary_first: true,
        auto_pause_on_failure: true,
      },
    }),
  );
  assert.equal(devOptIn.success, false);

  const badWindow = DeploymentProfileV1Schema.safeParse(
    makeProfile('prod-b', {
      upgrade_policy: {
        mode: 'opt_in',
        maintenance_windows: [{ days_of_week: [1], start_hour_utc: 5, end_hour_utc: 5 }],
        reconnect_backoff_seconds: 120,
        drain_timeout_seconds: 60,
        canary_first: true,
        auto_pause_on_failure: true,
      },
    }),
  );
  assert.equal(badWindow.success, false);
});

test('P26.7 FleetAutoRolloutScheduler stays plan_only by default and enforces window, backoff, drain, canary, and auto-pause', async () => {
  // 2026-12-23 is Wednesday (UTC day 3)
  let now = new Date('2026-12-23T02:30:00.000Z');
  assert.equal(isWithinMaintenanceWindows(now, [{ days_of_week: [3], start_hour_utc: 2, end_hour_utc: 4 }]), true);
  assert.equal(isWithinMaintenanceWindows(now, [{ days_of_week: [3], start_hour_utc: 4, end_hour_utc: 6 }]), false);

  const nodes = [
    makeNode('default-plan'),
    makeNode('opt-window-miss'),
    makeNode('opt-busy'),
    makeNode('opt-ready'),
    makeNode('opt-canary'),
  ];
  const profiles = new Map<string, DeploymentProfileV1>([
    ['default-plan', makeProfile('default-plan')],
    [
      'opt-window-miss',
      makeProfile('opt-window-miss', {
        upgrade_policy: {
          mode: 'opt_in',
          maintenance_windows: [{ days_of_week: [3], start_hour_utc: 5, end_hour_utc: 7 }],
          reconnect_backoff_seconds: 300,
          drain_timeout_seconds: 120,
          canary_first: true,
          auto_pause_on_failure: true,
        },
      }),
    ],
    [
      'opt-busy',
      makeProfile('opt-busy', {
        upgrade_policy: {
          mode: 'opt_in',
          maintenance_windows: [],
          reconnect_backoff_seconds: 300,
          drain_timeout_seconds: 120,
          canary_first: true,
          auto_pause_on_failure: true,
        },
      }),
    ],
    [
      'opt-ready',
      makeProfile('opt-ready', {
        channel: 'stable',
        upgrade_policy: {
          mode: 'opt_in',
          maintenance_windows: [{ days_of_week: [3], start_hour_utc: 2, end_hour_utc: 4 }],
          reconnect_backoff_seconds: 300,
          drain_timeout_seconds: 120,
          canary_first: true,
          auto_pause_on_failure: true,
        },
      }),
    ],
    [
      'opt-canary',
      makeProfile('opt-canary', {
        channel: 'canary',
        upgrade_policy: {
          mode: 'opt_in',
          maintenance_windows: [{ days_of_week: [3], start_hour_utc: 2, end_hour_utc: 4 }],
          reconnect_backoff_seconds: 300,
          drain_timeout_seconds: 120,
          canary_first: true,
          auto_pause_on_failure: true,
        },
      }),
    ],
  ]);
  const probes = [
    makeProbe('default-plan'),
    makeProbe('opt-window-miss'),
    makeProbe('opt-busy', 1, 0),
    makeProbe('opt-ready'),
    makeProbe('opt-canary'),
  ];
  const plan = makePlan(nodes.map((n) => n.id));

  // Default disabled scheduler must never trigger
  const disabledScheduler = new FleetAutoRolloutScheduler({ now: () => now });
  let invoked = false;
  const dryTick = await disabledScheduler.tick({
    plan,
    registeredNodes: nodes,
    profiles,
    probes,
    executeUpgrade: async () => {
      invoked = true;
      return { ok: true };
    },
  });
  assert.equal(dryTick.triggered, false);
  assert.equal(invoked, false);
  assert.equal(dryTick.evaluation.ready_node_ids.length, 0);

  // Enabled scheduler respects policy, window, busy, reconnect backoff, canary selection, and auto-pause on failure
  const scheduler = new FleetAutoRolloutScheduler({ enabled: true, now: () => now });
  const recentReconnect = new Map([['opt-ready', now.getTime() - 10_000]]);
  const eval1 = scheduler.evaluate({
    plan,
    registeredNodes: nodes,
    profiles,
    probes,
    reconnectedAtByNode: recentReconnect,
  });
  const byId = new Map(eval1.decisions.map((d) => [d.node_id, d]));
  assert.equal(byId.get('default-plan')?.reason_code, 'policy_plan_only');
  assert.equal(byId.get('opt-window-miss')?.reason_code, 'outside_maintenance_window');
  assert.equal(byId.get('opt-busy')?.reason_code, 'deferred_busy');
  assert.equal(byId.get('opt-ready')?.reason_code, 'reconnect_backoff_active');
  assert.equal(byId.get('opt-canary')?.reason_code, 'eligible_for_rollout');
  assert.equal(eval1.canary_node_id, 'opt-canary');

  // Advance clock past backoff so both opt-ready and opt-canary run, simulate failure -> auto-pause
  now = new Date('2026-12-23T02:40:00.000Z');
  const seenCalls: Array<{ nodeIds: string[]; canaryNodeId?: string }> = [];
  const failTick = await scheduler.tick({
    plan,
    registeredNodes: nodes,
    profiles,
    probes,
    executeUpgrade: async (args) => {
      seenCalls.push({ nodeIds: args.nodeIds, canaryNodeId: args.canaryNodeId });
      return { ok: false, message: 'canary_failed', failedNodes: ['opt-canary'] };
    },
  });
  assert.equal(failTick.triggered, true);
  assert.equal(failTick.trigger_result?.ok, false);
  assert.equal(seenCalls[0]?.canaryNodeId, 'opt-canary');
  assert.deepEqual(seenCalls[0]?.nodeIds, ['opt-ready', 'opt-canary']);
  assert.equal(scheduler.getState().paused, true);

  // Subsequent tick while paused must not trigger
  const pausedTick = await scheduler.tick({
    plan,
    registeredNodes: nodes,
    profiles,
    probes,
    executeUpgrade: async () => {
      seenCalls.push({ nodeIds: [] });
      return { ok: true };
    },
  });
  assert.equal(pausedTick.triggered, false);
  assert.equal(pausedTick.evaluation.paused, true);
  assert.equal(seenCalls.length, 1);

  // After explicit resume and waiting past backoff, scheduler can run again
  scheduler.resume();
  assert.equal(scheduler.getState().paused, false);
  now = new Date('2026-12-23T02:50:00.000Z');
  const resumedTick = await scheduler.tick({
    plan,
    registeredNodes: nodes,
    profiles,
    probes,
    executeUpgrade: async () => ({ ok: true }),
  });
  assert.equal(resumedTick.triggered, true);
  assert.equal(resumedTick.trigger_result?.ok, true);
});
