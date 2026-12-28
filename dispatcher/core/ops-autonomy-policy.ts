import type { OpsAutonomyConfig } from './ops-autonomy-config.js';
import { OPS_ACTION_KINDS, type OpsActionKind, type OpsPolicyPreview, type OpsTargetSummary } from './ops-types.js';

export { defaultOpsAutonomyConfig } from './ops-autonomy-config.js';

export interface OpsActionAggregates {
  consecutiveFailures: number;
  circuitOpenUntil: string | null;
  restartAttemptsLast24h: number;
  lastAttemptAtMs: number | null;
}

export interface EvaluateOpsAutonomyInput {
  actionKind: string;
  target: OpsTargetSummary | null;
  params?: Record<string, unknown>;
  preview?: { items?: number; bytes?: number };
  aggregates: OpsActionAggregates;
  config: OpsAutonomyConfig;
  nowMs?: number;
}

const CLEANUP_KINDS = new Set<string>(['hygiene_temp_cleanup', 'retention_quarantine_apply']);

function isOpsActionKind(kind: string): kind is OpsActionKind {
  return (OPS_ACTION_KINDS as readonly string[]).includes(kind);
}

function effectiveLimitsFor(kind: OpsActionKind, config: OpsAutonomyConfig): Record<string, number> {
  switch (kind) {
    case 'hygiene_temp_cleanup':
      return {
        min_age_hours: config.actions.hygiene_temp_cleanup.min_age_hours,
        max_items_per_run: config.actions.hygiene_temp_cleanup.max_items_per_run,
        max_bytes_per_run: config.actions.hygiene_temp_cleanup.max_bytes_per_run,
      };
    case 'retention_quarantine_apply':
      return {
        max_bytes_per_run: config.actions.retention_quarantine_apply.max_bytes_per_run,
      };
    case 'restart_managed_node_service': {
      const restart = config.actions.restart_managed_node_service;
      return {
        min_consecutive_probe_failures: restart.min_consecutive_probe_failures,
        min_offline_seconds: restart.min_offline_seconds,
        cooldown_minutes: restart.cooldown_minutes,
        max_per_node_per_day: restart.max_per_node_per_day,
      };
    }
    default:
      return {};
  }
}

function numberParam(params: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = params?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Pure autonomy policy: given an action suggestion, target facts, run
 * aggregates, and the autonomy config, decide whether the action may run
 * automatically, requires operator approval, or is blocked outright.
 *
 * Evaluation order is fixed and security-relevant — do not reorder:
 * no-op/unknown → target hard blocks → hard floors → circuit breaker →
 * whitelist → per-action limits → auto.
 */
export function evaluateOpsActionAutonomy(input: EvaluateOpsAutonomyInput): OpsPolicyPreview {
  const { actionKind, target, params, aggregates, config } = input;
  const nowMs = input.nowMs ?? Date.now();

  if (actionKind === 'none') {
    return {
      decision: 'blocked',
      reasons: ['no_action_suggested'],
      circuit_open_until: null,
      effective_limits: {},
      empty: true,
    };
  }

  if (!isOpsActionKind(actionKind)) {
    return {
      decision: 'blocked',
      reasons: ['unknown_action_kind'],
      circuit_open_until: null,
      effective_limits: {},
      empty: true,
    };
  }

  const effective_limits = effectiveLimitsFor(actionKind, config);

  if (actionKind === 'restart_managed_node_service') {
    if (!target) {
      return {
        decision: 'blocked',
        reasons: ['target_unknown'],
        circuit_open_until: null,
        effective_limits,
        empty: false,
      };
    }
    if (target.is_hub) {
      return {
        decision: 'blocked',
        reasons: ['hub_node_requires_hub_restart_kind'],
        circuit_open_until: null,
        effective_limits,
        empty: false,
      };
    }
    if (!target.managed || target.purpose === 'development' || !target.deploy_enabled) {
      return {
        decision: 'blocked',
        reasons: ['protected_or_unmanaged_target'],
        circuit_open_until: null,
        effective_limits,
        empty: false,
      };
    }
  }

  const previewOf = (reason: string): OpsPolicyPreview => ({
    decision: 'require_approval',
    reasons: [reason],
    circuit_open_until: null,
    effective_limits,
    empty: false,
  });

  if (
    actionKind === 'set_role_concurrency_limit' ||
    actionKind === 'release_rollout' ||
    actionKind === 'hub_service_restart'
  ) {
    return previewOf('hard_floor_requires_approval');
  }

  const circuitOpenUntilMs = aggregates.circuitOpenUntil
    ? Date.parse(aggregates.circuitOpenUntil)
    : NaN;
  const circuitOpen = circuitOpenUntilMs > nowMs;
  const circuitTripped =
    aggregates.consecutiveFailures >= config.circuit_breaker.max_consecutive_failures;
  if (circuitOpen || circuitTripped) {
    return {
      decision: 'require_approval',
      reasons: ['circuit_open'],
      circuit_open_until: circuitOpen ? aggregates.circuitOpenUntil : null,
      effective_limits,
      empty: false,
    };
  }

  const actionConfig = config.actions[actionKind];
  if (config.enabled === false || actionConfig.auto !== true) {
    return previewOf('whitelist_disabled');
  }

  if (CLEANUP_KINDS.has(actionKind)) {
    // A cleanup run must have a size estimate — from the caller's trusted
    // preview, or numeric params from diagnostics — so we never auto-run a
    // blind cleanup of unknown scope.
    const fallbackItems = numberParam(params, 'items') ?? numberParam(params, 'max_items');
    const fallbackBytes = numberParam(params, 'bytes');
    const estimate =
      input.preview ??
      (fallbackItems !== undefined || fallbackBytes !== undefined
        ? {
            ...(fallbackItems !== undefined ? { items: fallbackItems } : {}),
            ...(fallbackBytes !== undefined ? { bytes: fallbackBytes } : {}),
          }
        : undefined);

    if (!estimate) {
      return previewOf('missing_cleanup_estimate');
    }

    if (estimate.items === 0 || estimate.bytes === 0) {
      return {
        decision: 'require_approval',
        reasons: ['nothing_to_clean'],
        circuit_open_until: null,
        effective_limits,
        empty: true,
      };
    }

    const maxBytes = effective_limits['max_bytes_per_run'];
    if (maxBytes !== undefined && estimate.bytes !== undefined && estimate.bytes > maxBytes) {
      return previewOf('over_cleanup_cap');
    }
    const maxItems = effective_limits['max_items_per_run'];
    if (maxItems !== undefined && estimate.items !== undefined && estimate.items > maxItems) {
      return previewOf('over_cleanup_cap');
    }

    return {
      decision: 'auto',
      reasons: ['whitelist_auto_allowed'],
      circuit_open_until: null,
      effective_limits,
      empty: false,
    };
  }

  if (actionKind === 'restart_managed_node_service') {
    const restart = config.actions.restart_managed_node_service;
    const probeFailures = numberParam(params, 'consecutive_probe_failures') ?? 0;
    const offlineSeconds = numberParam(params, 'offline_seconds') ?? 0;
    if (
      probeFailures < restart.min_consecutive_probe_failures ||
      offlineSeconds < restart.min_offline_seconds
    ) {
      return previewOf('anomaly_threshold_not_met');
    }
    if (aggregates.restartAttemptsLast24h >= restart.max_per_node_per_day) {
      return previewOf('daily_cap_reached');
    }
    if (
      aggregates.lastAttemptAtMs !== null &&
      nowMs - aggregates.lastAttemptAtMs < restart.cooldown_minutes * 60_000
    ) {
      return previewOf('cooldown_active');
    }
  }

  return {
    decision: 'auto',
    reasons: ['whitelist_auto_allowed'],
    circuit_open_until: null,
    effective_limits,
    empty: false,
  };
}

/**
 * Counts consecutive failed runs inside a trailing window. `rows` must be
 * pre-sorted newest `finishedAt` first; rows with null/unparseable
 * `finishedAt` are skipped, and the count stops at the first row outside the
 * window or the first non-failed status.
 */
export function computeTrailingFailures(
  rows: Array<{ status: string; finishedAt: string | null }>,
  windowMs: number,
  nowMs: number,
): number {
  let count = 0;
  for (const row of rows) {
    if (row.finishedAt === null) continue;
    const finishedMs = Date.parse(row.finishedAt);
    if (!Number.isFinite(finishedMs)) continue;
    if (finishedMs < nowMs - windowMs) break;
    if (row.status !== 'failed') break;
    count += 1;
  }
  return count;
}
