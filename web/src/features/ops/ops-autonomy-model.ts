/**
 * P44 Task 15 — Pure view-model for the 运维自动化 (Ops Automation) panel.
 *
 * ZERO runtime imports: this file is loaded standalone by the VM unit test
 * (tests/unit/ops-autonomy-view-model.test.ts), so it may only contain inline
 * type declarations and plain functions. All types are erased at transpile.
 */

export const FIVE_GIB = 5 * 1024 ** 3; // 5368709120

export interface HygieneTempCleanupAction {
  auto: boolean;
  min_age_hours: number;
  max_items_per_run: number;
  max_bytes_per_run: number;
}

export interface RetentionQuarantineApplyAction {
  auto: boolean;
  max_bytes_per_run: number;
}

export interface RestartManagedNodeServiceAction {
  auto: boolean;
  min_consecutive_probe_failures: number;
  min_offline_seconds: number;
  cooldown_minutes: number;
  max_per_node_per_day: number;
}

export interface HubCacheWarmAction {
  auto: boolean;
}

export interface HardFloorAction {
  auto: false;
}

export interface OpsAutonomyActions {
  hygiene_temp_cleanup: HygieneTempCleanupAction;
  retention_quarantine_apply: RetentionQuarantineApplyAction;
  restart_managed_node_service: RestartManagedNodeServiceAction;
  hub_cache_warm: HubCacheWarmAction;
  set_role_concurrency_limit: HardFloorAction;
  release_rollout: HardFloorAction;
  hub_service_restart: HardFloorAction;
}

export interface OpsCircuitBreaker {
  max_consecutive_failures: number;
  window_minutes: number;
  open_minutes: number;
}

export interface OpsAutonomyConfig {
  version: 1;
  enabled: boolean;
  default_policy: 'require_approval';
  actions: OpsAutonomyActions;
  circuit_breaker: OpsCircuitBreaker;
}

/** Actions whose `auto` flag the operator may toggle. */
const AUTO_EDITABLE_ACTION_KEYS: readonly string[] = [
  'hygiene_temp_cleanup',
  'retention_quarantine_apply',
  'restart_managed_node_service',
  'hub_cache_warm',
];

/** Actions that always require human approval; schema refuses auto:true. */
const HARD_FLOOR_ACTION_KEYS: readonly string[] = [
  'release_rollout',
  'hub_service_restart',
  'set_role_concurrency_limit',
];

export function isAutoEditableActionKey(key: string): boolean {
  return AUTO_EDITABLE_ACTION_KEYS.includes(key);
}

export function getDefaultAutonomyDraft(): OpsAutonomyConfig {
  return {
    version: 1,
    enabled: true,
    default_policy: 'require_approval',
    actions: {
      hygiene_temp_cleanup: {
        auto: true,
        min_age_hours: 24,
        max_items_per_run: 30,
        max_bytes_per_run: FIVE_GIB,
      },
      retention_quarantine_apply: {
        auto: true,
        max_bytes_per_run: FIVE_GIB,
      },
      restart_managed_node_service: {
        auto: true,
        min_consecutive_probe_failures: 3,
        min_offline_seconds: 180,
        cooldown_minutes: 45,
        max_per_node_per_day: 2,
      },
      hub_cache_warm: { auto: true },
      set_role_concurrency_limit: { auto: false },
      release_rollout: { auto: false },
      hub_service_restart: { auto: false },
    },
    circuit_breaker: {
      max_consecutive_failures: 2,
      window_minutes: 60,
      open_minutes: 60,
    },
  };
}

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

/**
 * Safely merge an API-returned (possibly partial or malformed) config onto the
 * server defaults. Missing nested keys never surface as undefined in form
 * inputs, and the three hard-floor actions always come back auto:false even if
 * the raw payload claimed true (UI defense-in-depth; the backend schema also
 * refuses them).
 */
export function mergeAutonomyDraft(raw: unknown): OpsAutonomyConfig {
  const base = getDefaultAutonomyDraft();
  const top = rec(raw);
  const actions = rec(top['actions']);

  const hygiene = rec(actions['hygiene_temp_cleanup']);
  const retention = rec(actions['retention_quarantine_apply']);
  const restart = rec(actions['restart_managed_node_service']);
  const hubWarm = rec(actions['hub_cache_warm']);
  const breaker = rec(top['circuit_breaker']);

  return {
    version: 1,
    enabled: bool(top['enabled'], base.enabled),
    default_policy: 'require_approval',
    actions: {
      hygiene_temp_cleanup: {
        auto: bool(hygiene['auto'], base.actions.hygiene_temp_cleanup.auto),
        min_age_hours: num(hygiene['min_age_hours'], base.actions.hygiene_temp_cleanup.min_age_hours),
        max_items_per_run: num(hygiene['max_items_per_run'], base.actions.hygiene_temp_cleanup.max_items_per_run),
        max_bytes_per_run: num(hygiene['max_bytes_per_run'], base.actions.hygiene_temp_cleanup.max_bytes_per_run),
      },
      retention_quarantine_apply: {
        auto: bool(retention['auto'], base.actions.retention_quarantine_apply.auto),
        max_bytes_per_run: num(retention['max_bytes_per_run'], base.actions.retention_quarantine_apply.max_bytes_per_run),
      },
      restart_managed_node_service: {
        auto: bool(restart['auto'], base.actions.restart_managed_node_service.auto),
        min_consecutive_probe_failures: num(restart['min_consecutive_probe_failures'], base.actions.restart_managed_node_service.min_consecutive_probe_failures),
        min_offline_seconds: num(restart['min_offline_seconds'], base.actions.restart_managed_node_service.min_offline_seconds),
        cooldown_minutes: num(restart['cooldown_minutes'], base.actions.restart_managed_node_service.cooldown_minutes),
        max_per_node_per_day: num(restart['max_per_node_per_day'], base.actions.restart_managed_node_service.max_per_node_per_day),
      },
      hub_cache_warm: {
        auto: bool(hubWarm['auto'], base.actions.hub_cache_warm.auto),
      },
      set_role_concurrency_limit: { auto: false },
      release_rollout: { auto: false },
      hub_service_restart: { auto: false },
    },
    circuit_breaker: {
      max_consecutive_failures: num(breaker['max_consecutive_failures'], base.circuit_breaker.max_consecutive_failures),
      window_minutes: num(breaker['window_minutes'], base.circuit_breaker.window_minutes),
      open_minutes: num(breaker['open_minutes'], base.circuit_breaker.open_minutes),
    },
  };
}

function isIntInRange(v: number, min: number, max: number): boolean {
  return Number.isInteger(v) && v >= min && v <= max;
}

/**
 * Client-side pre-check mirroring the server zod schema (Task 3/14), so the
 * operator gets Chinese error text instead of a surprise 400. Returns [] when
 * valid.
 */
export function validateAutonomyDraftLocal(draft: OpsAutonomyConfig): string[] {
  const errors: string[] = [];
  const hygiene = draft.actions.hygiene_temp_cleanup;
  const retention = draft.actions.retention_quarantine_apply;
  const restart = draft.actions.restart_managed_node_service;
  const breaker = draft.circuit_breaker;

  if (!(hygiene.min_age_hours >= 24)) {
    errors.push(`临时沙箱隔离清理：文件最短保留时间必须 ≥ 24 小时（当前 ${hygiene.min_age_hours}）`);
  }
  if (!isIntInRange(hygiene.max_items_per_run, 1, 50)) {
    errors.push(`临时沙箱隔离清理：单次处理条目数必须是 1–50 的整数（当前 ${hygiene.max_items_per_run}）`);
  }
  if (!Number.isFinite(hygiene.max_bytes_per_run) || hygiene.max_bytes_per_run < 0 || hygiene.max_bytes_per_run > FIVE_GIB) {
    errors.push(`临时沙箱隔离清理：单次字节上限必须在 0 ~ 5 GiB（5368709120 字节）之间`);
  }
  if (!Number.isFinite(retention.max_bytes_per_run) || retention.max_bytes_per_run < 0 || retention.max_bytes_per_run > FIVE_GIB) {
    errors.push(`过期输出隔离清理：单次字节上限必须在 0 ~ 5 GiB（5368709120 字节）之间`);
  }
  if (!(restart.min_consecutive_probe_failures >= 3)) {
    errors.push(`托管节点服务异常重启：连续探活失败次数必须 ≥ 3（当前 ${restart.min_consecutive_probe_failures}）`);
  }
  if (!(restart.min_offline_seconds >= 180)) {
    errors.push(`托管节点服务异常重启：最短离线时长必须 ≥ 180 秒（当前 ${restart.min_offline_seconds}）`);
  }
  if (!(restart.cooldown_minutes >= 30)) {
    errors.push(`托管节点服务异常重启：冷却时间必须 ≥ 30 分钟（当前 ${restart.cooldown_minutes}）`);
  }
  if (!isIntInRange(restart.max_per_node_per_day, 1, 2)) {
    errors.push(`托管节点服务异常重启：每节点每日次数必须是 1–2 的整数（当前 ${restart.max_per_node_per_day}）`);
  }
  if (!isIntInRange(breaker.max_consecutive_failures, 1, 5)) {
    errors.push(`熔断器：连续失败阈值必须是 1–5 的整数（当前 ${breaker.max_consecutive_failures}）`);
  }
  return errors;
}

/**
 * Deep clone + force the three hard-floor actions to auto:false. Safe to send
 * to api.saveOpsAutonomy (backend enforces the same floor).
 */
export function normalizeAutonomyDraftForSave(draft: OpsAutonomyConfig): OpsAutonomyConfig {
  const out = JSON.parse(JSON.stringify(draft)) as OpsAutonomyConfig;
  out.actions.release_rollout = { auto: false };
  out.actions.hub_service_restart = { auto: false };
  out.actions.set_role_concurrency_limit = { auto: false };
  out.version = 1;
  out.default_policy = 'require_approval';
  return out;
}

/**
 * Build the PUT /api/ops/hub-connection body. Blank token/token_env are
 * omitted so the server preserves the saved token file; strings are trimmed.
 */
export function buildHubConnectionPayload(input: {
  hub_url: string;
  hub_node_id?: string;
  token_env?: string;
  token?: string;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = { hub_url: String(input.hub_url ?? '').trim() };
  const hubNodeId = String(input.hub_node_id ?? '').trim();
  const tokenEnv = String(input.token_env ?? '').trim();
  const token = String(input.token ?? '').trim();
  if (hubNodeId) payload['hub_node_id'] = hubNodeId;
  if (tokenEnv) payload['token_env'] = tokenEnv;
  if (token) payload['token'] = token;
  return payload;
}

export const OPS_EXCLUSIVE_WORKFLOW_IDS: readonly string[] = [
  'ops.fleet-patrol',
  'ops.hub-guardian',
  'ops.node-remediate',
  'ops.release-rollout-supervisor',
  'ops.system-hygiene',
];

export const OPS_HARDFLOOR_ACTION_KEYS: readonly string[] = HARD_FLOOR_ACTION_KEYS;
