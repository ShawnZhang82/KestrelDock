/**
 * P26.7 — Opt-In Fleet Auto-Rollout Scheduler.
 *
 * Disabled by default (`enabled: false`) and defaults every node without an explicit
 * `upgrade_policy` to `plan_only`. Protects development/readonly/unmanaged nodes,
 * enforces UTC maintenance windows, reconnect debounce/backoff, task drain checks,
 * canary-first ordering, and automatic pause on rollout failure.
 */
import type { DeploymentMaintenanceWindow, DeploymentProfileV1, DeploymentUpgradePolicy } from './deployment-profile.js';
import type { NodeProbeResult } from './node-federation.js';
import type { UpgradePlanPreview } from './release-updater.js';
import type { ComputeNodeConfig } from './types.js';

export type RolloutScheduleDecisionCode =
  | 'scheduler_paused'
  | 'scheduler_disabled'
  | 'policy_disabled'
  | 'policy_plan_only'
  | 'node_ineligible'
  | 'outside_maintenance_window'
  | 'reconnect_backoff_active'
  | 'deferred_busy'
  | 'eligible_for_rollout';

export interface RolloutScheduleNodeDecision {
  node_id: string;
  action: 'upgrade' | 'plan_only' | 'defer' | 'skip';
  reason_code: RolloutScheduleDecisionCode;
  reason: string;
  policy_mode: DeploymentUpgradePolicy['mode'];
  channel: DeploymentProfileV1['channel'] | null;
  canary_first: boolean;
}

export interface FleetRolloutSchedulerState {
  enabled: boolean;
  paused: boolean;
  pause_reason: string | null;
  paused_at: string | null;
  last_tick_at: string | null;
  last_target_tag: string | null;
  consecutive_failures: number;
  last_attempt_by_node: Record<string, string>;
}

export interface FleetRolloutEvaluation {
  evaluated_at: string;
  target_tag: string | null;
  paused: boolean;
  pause_reason: string | null;
  enabled: boolean;
  decisions: RolloutScheduleNodeDecision[];
  ready_node_ids: string[];
  canary_node_id: string | null;
}

export interface FleetRolloutTickResult {
  evaluation: FleetRolloutEvaluation;
  triggered: boolean;
  trigger_result?: {
    ok: boolean;
    message?: string;
    failed_nodes?: string[];
  };
}

export function isWithinMaintenanceWindows(
  now: Date,
  windows: readonly DeploymentMaintenanceWindow[],
): boolean {
  if (!windows || windows.length === 0) return true;
  const day = now.getUTCDay();
  const hour = now.getUTCHours();
  return windows.some(
    (win) =>
      win.days_of_week.includes(day) &&
      hour >= win.start_hour_utc &&
      hour < win.end_hour_utc,
  );
}

function getEffectivePolicy(profile: DeploymentProfileV1 | undefined): DeploymentUpgradePolicy {
  return (
    profile?.upgrade_policy ?? {
      mode: 'plan_only',
      maintenance_windows: [],
      reconnect_backoff_seconds: 300,
      drain_timeout_seconds: 120,
      canary_first: true,
      auto_pause_on_failure: true,
    }
  );
}

export class FleetAutoRolloutScheduler {
  private readonly enabled: boolean;
  private readonly autoPauseOnFailure: boolean;
  private readonly clock: () => Date;
  private readonly lastAttemptAt = new Map<string, number>();
  private paused = false;
  private pauseReason: string | null = null;
  private pausedAt: string | null = null;
  private lastTickAt: string | null = null;
  private lastTargetTag: string | null = null;
  private consecutiveFailures = 0;

  constructor(options: {
    enabled?: boolean;
    autoPauseOnFailure?: boolean;
    now?: () => Date;
  } = {}) {
    this.enabled = options.enabled === true;
    this.autoPauseOnFailure = options.autoPauseOnFailure !== false;
    this.clock = options.now ?? (() => new Date());
  }

  public getState(): FleetRolloutSchedulerState {
    const attempts: Record<string, string> = {};
    for (const [nodeId, ts] of this.lastAttemptAt.entries()) {
      attempts[nodeId] = new Date(ts).toISOString();
    }
    return {
      enabled: this.enabled,
      paused: this.paused,
      pause_reason: this.pauseReason,
      paused_at: this.pausedAt,
      last_tick_at: this.lastTickAt,
      last_target_tag: this.lastTargetTag,
      consecutive_failures: this.consecutiveFailures,
      last_attempt_by_node: attempts,
    };
  }

  public recordFailure(reason: string): void {
    this.consecutiveFailures += 1;
    if (this.autoPauseOnFailure) {
      this.paused = true;
      this.pauseReason = reason.slice(0, 256);
      this.pausedAt = this.clock().toISOString();
    }
  }

  public recordNodeAttempt(nodeId: string, at: Date = this.clock()): void {
    this.lastAttemptAt.set(nodeId, at.getTime());
  }

  public resume(): void {
    this.paused = false;
    this.pauseReason = null;
    this.pausedAt = null;
    this.consecutiveFailures = 0;
  }

  public evaluate(params: {
    plan: UpgradePlanPreview;
    registeredNodes: readonly ComputeNodeConfig[];
    profiles: ReadonlyMap<string, DeploymentProfileV1>;
    probes: readonly NodeProbeResult[];
    reconnectedAtByNode?: ReadonlyMap<string, number>;
  }): FleetRolloutEvaluation {
    const now = this.clock();
    const nowMs = now.getTime();
    const nodeById = new Map(params.registeredNodes.map((n) => [n.id, n]));
    const probeById = new Map(params.probes.map((p) => [p.node.id, p]));
    const decisions: RolloutScheduleNodeDecision[] = [];

    for (const entry of params.plan.nodes) {
      const node = nodeById.get(entry.node_id);
      const profile = params.profiles.get(entry.node_id);
      const probe = probeById.get(entry.node_id);
      const policy = getEffectivePolicy(profile);
      const channel = profile?.channel ?? null;

      if (entry.action !== 'upgrade' || !node || !node.enabled || node.readonly_only || (profile && (profile.purpose === 'development' || !profile.deploy_enabled))) {
        decisions.push({
          node_id: entry.node_id,
          action: 'skip',
          reason_code: 'node_ineligible',
          reason: entry.reason,
          policy_mode: policy.mode,
          channel,
          canary_first: policy.canary_first,
        });
        continue;
      }

      if (this.paused) {
        decisions.push({
          node_id: entry.node_id,
          action: 'defer',
          reason_code: 'scheduler_paused',
          reason: `Scheduler is paused: ${this.pauseReason ?? 'previous rollout failure'}.`,
          policy_mode: policy.mode,
          channel,
          canary_first: policy.canary_first,
        });
        continue;
      }

      if (policy.mode === 'disabled') {
        decisions.push({
          node_id: entry.node_id,
          action: 'skip',
          reason_code: 'policy_disabled',
          reason: 'Node upgrade_policy.mode is disabled.',
          policy_mode: policy.mode,
          channel,
          canary_first: policy.canary_first,
        });
        continue;
      }

      if (!this.enabled) {
        decisions.push({
          node_id: entry.node_id,
          action: 'plan_only',
          reason_code: 'scheduler_disabled',
          reason: 'Auto-rollout scheduler is disabled globally (plan_only mode).',
          policy_mode: policy.mode,
          channel,
          canary_first: policy.canary_first,
        });
        continue;
      }

      if (policy.mode !== 'opt_in') {
        decisions.push({
          node_id: entry.node_id,
          action: 'plan_only',
          reason_code: 'policy_plan_only',
          reason: 'Node upgrade_policy.mode is plan_only; explicit approval required.',
          policy_mode: policy.mode,
          channel,
          canary_first: policy.canary_first,
        });
        continue;
      }

      if (!isWithinMaintenanceWindows(now, policy.maintenance_windows)) {
        decisions.push({
          node_id: entry.node_id,
          action: 'defer',
          reason_code: 'outside_maintenance_window',
          reason: 'Current UTC time is outside the configured maintenance_windows.',
          policy_mode: policy.mode,
          channel,
          canary_first: policy.canary_first,
        });
        continue;
      }

      const backoffMs = policy.reconnect_backoff_seconds * 1000;
      const lastAttempt = this.lastAttemptAt.get(entry.node_id);
      const reconnectedAt = params.reconnectedAtByNode?.get(entry.node_id);
      const anchorMs = Math.max(lastAttempt ?? 0, reconnectedAt ?? 0);
      if (anchorMs > 0 && nowMs - anchorMs < backoffMs) {
        const remainingSec = Math.ceil((backoffMs - (nowMs - anchorMs)) / 1000);
        decisions.push({
          node_id: entry.node_id,
          action: 'defer',
          reason_code: 'reconnect_backoff_active',
          reason: `Reconnect/retry backoff active (${remainingSec}s remaining).`,
          policy_mode: policy.mode,
          channel,
          canary_first: policy.canary_first,
        });
        continue;
      }

      const info = probe?.info;
      const activeJobs = (info?.active_model_workers ?? 0) + (info?.active_tool_workers ?? 0);
      const queuedJobs = info?.queued_jobs ?? 0;
      if (activeJobs > 0 || queuedJobs > 0) {
        decisions.push({
          node_id: entry.node_id,
          action: 'defer',
          reason_code: 'deferred_busy',
          reason: `Node is busy (active=${activeJobs}, queued=${queuedJobs}); waiting to drain (timeout=${policy.drain_timeout_seconds}s).`,
          policy_mode: policy.mode,
          channel,
          canary_first: policy.canary_first,
        });
        continue;
      }

      decisions.push({
        node_id: entry.node_id,
        action: 'upgrade',
        reason_code: 'eligible_for_rollout',
        reason: `Eligible for opt-in rollout (${entry.current_version ?? 'unknown'} -> ${params.plan.target_version ?? params.plan.target_tag ?? 'latest'}).`,
        policy_mode: policy.mode,
        channel,
        canary_first: policy.canary_first,
      });
    }

    const ready = decisions.filter((d) => d.action === 'upgrade');
    // Pick canary-channel node first if present, otherwise first ready node when canary_first is requested
    const canaryCandidate =
      ready.find((d) => d.channel === 'canary') ??
      (ready.some((d) => d.canary_first) ? ready[0] : undefined);

    return {
      evaluated_at: now.toISOString(),
      target_tag: params.plan.target_tag,
      paused: this.paused,
      pause_reason: this.pauseReason,
      enabled: this.enabled,
      decisions,
      ready_node_ids: ready.map((d) => d.node_id),
      canary_node_id: canaryCandidate?.node_id ?? null,
    };
  }

  public async tick(params: {
    plan: UpgradePlanPreview;
    registeredNodes: readonly ComputeNodeConfig[];
    profiles: ReadonlyMap<string, DeploymentProfileV1>;
    probes: readonly NodeProbeResult[];
    reconnectedAtByNode?: ReadonlyMap<string, number>;
    batchSize?: number;
    executeUpgrade: (args: {
      targetTag: string;
      nodeIds: string[];
      canaryNodeId?: string;
      batchSize?: number;
    }) => Promise<{ ok: boolean; message?: string; failedNodes?: string[] }>;
  }): Promise<FleetRolloutTickResult> {
    const now = this.clock();
    this.lastTickAt = now.toISOString();
    this.lastTargetTag = params.plan.target_tag;
    const evaluation = this.evaluate(params);

    if (!this.enabled || this.paused || !params.plan.target_tag || evaluation.ready_node_ids.length === 0) {
      return { evaluation, triggered: false };
    }

    for (const nodeId of evaluation.ready_node_ids) {
      this.recordNodeAttempt(nodeId, now);
    }

    try {
      const result = await params.executeUpgrade({
        targetTag: params.plan.target_tag,
        nodeIds: evaluation.ready_node_ids,
        ...(evaluation.canary_node_id ? { canaryNodeId: evaluation.canary_node_id } : {}),
        ...(params.batchSize !== undefined ? { batchSize: params.batchSize } : {}),
      });
      if (!result.ok) {
        this.recordFailure(result.message ?? `rollout_failed:${(result.failedNodes ?? []).join(',')}`);
      } else {
        this.consecutiveFailures = 0;
      }
      return {
        evaluation,
        triggered: true,
        trigger_result: {
          ok: result.ok,
          ...(result.message ? { message: result.message } : {}),
          ...(result.failedNodes ? { failed_nodes: result.failedNodes } : {}),
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.recordFailure(message);
      return {
        evaluation,
        triggered: true,
        trigger_result: {
          ok: false,
          message,
          failed_nodes: evaluation.ready_node_ids,
        },
      };
    }
  }
}
