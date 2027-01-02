import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LoadedConfig } from './config.js';
import type { StateStore } from './state-store.js';
import { PolicyViolationError } from './policy.js';
import { OpsHubClient, OpsHubClientError } from './ops-hub-client.js';
import { loadOpsHubConfig, resolveOpsHubToken } from './ops-hub-config.js';
import {
  buildHubAuthoritativeFleetSnapshot,
  buildHubCacheAudit,
  buildHubNodeDiagnostics,
  computeOpsActionHash,
  evaluateOpsActionPreview,
  executeOpsRemediateCore,
  loadHostOpsAutonomyConfig,
  readOpsPreflightNodeFailures,
  resolveApprovalStageState,
  type OpsServiceHost,
} from './ops-fleet-service.js';
import { planSandboxQuarantineCleanup } from './runtime-hygiene.js';
import {
  OPS_ACTION_KINDS,
  type OpsActionKind,
  type OpsHostShellRequest,
  type OpsPolicyPreview,
  type OpsPreflightResult,
  type OpsToolRuntime,
  type OpsToolRuntimeContext,
} from './ops-types.js';

export interface OpsToolRuntimeDeps {
  config: LoadedConfig;
  stateStore: StateStore;
  getLocalHost: () => OpsServiceHost;
  /** Local-direct `ops_release_dry_run` seam (dispatcher binds buildOpsReleaseDryRun). */
  releaseDryRun: (params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  context: OpsToolRuntimeContext;
}

const LOCAL_FS_ACTIONS = new Set<string>(['hygiene_temp_cleanup', 'retention_quarantine_apply']);
const HUB_CONTROL_ACTIONS = new Set<string>(
  OPS_ACTION_KINDS.filter((kind) => !LOCAL_FS_ACTIONS.has(kind)),
);
const HUB_CALL_TIMEOUT_MS = 20_000;
export const HUB_DRY_RUN_TIMEOUT_MS = 30_000;
export const HUB_RESTART_REMEDIATE_TIMEOUT_MS = 150_000;
export const HUB_DEFAULT_REMEDIATE_TIMEOUT_MS = 120_000;
export const HUB_ROLLOUT_REMEDIATE_TIMEOUT_MS = 480_000;

/** MCP timeout budget for mutating ops_remediate calls, bounded well inside workflow stage timeouts. */

/**
 * Non-auto patrol restart advisories (sub-threshold, circuit_open, cooldown, daily
 * cap, require_approval) route to the observe-only noop branch (empty=true) with
 * original reasons preserved; policy-approved `auto` restarts stay executable.
 * Explicit single-node ops.node-remediate has no suggestion_source and is never altered.
 */
export function applyPatrolAdvisoryFilter(
  args: { action_kind: string; params?: Record<string, unknown> },
  preview: OpsPolicyPreview,
): OpsPolicyPreview {
  const params = args.params ?? {};
  if (
    args.action_kind === 'restart_managed_node_service' &&
    params['suggestion_source'] === 'fleet_patrol_snapshot' &&
    preview.decision !== 'auto'
  ) {
    const reasons = preview.reasons.includes('patrol_advisory_observe_only')
      ? preview.reasons
      : [...preview.reasons, 'patrol_advisory_observe_only'];
    return { ...preview, empty: true, reasons };
  }
  return preview;
}

export function buildPatrolUnreachableAdvisoryStats(message: string): Record<string, unknown> {
  return {
    executed: false,
    advisory_only: true,
    verified: false,
    reason_code: 'restart_node_unreachable',
    summary: `巡检已归档：目标 HTTP 不可达，未投递重启（${message}）。请恢复目标电源/休眠与网络/Tailscale 后再执行显式修复。`,
    result: {
      restart_ok: false,
      online_after_restart: false,
      post_probe_online: false,
      skipped_reason: 'restart_node_unreachable',
      error_message: message,
    },
    verification: {
      post_probe_online: false,
      verified: false,
      note: 'Patrol fault-tolerant advisory: target HTTP unreachable for /ops/restart',
    },
  };
}

export function isRestartUnreachableError(err: unknown): boolean {
  const code = err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return code === 'restart_node_unreachable' || /restart_node_unreachable|投递 HTTP 自愈重启请求失败|重启接口.*无响应/i.test(msg);
}

export function remediateMcpTimeoutMs(kind: string): number {
  if (kind === 'restart_managed_node_service') return HUB_RESTART_REMEDIATE_TIMEOUT_MS;
  if (kind === 'release_rollout') return HUB_ROLLOUT_REMEDIATE_TIMEOUT_MS;
  return HUB_DEFAULT_REMEDIATE_TIMEOUT_MS;
}
const HYGIENE_WAKE_BYTES = 2 * 1024 ** 3;
const HYGIENE_STALE_MS = 36 * 3600_000;
const PREFLIGHT_STATE_FILE = 'ops-preflight-state.json';

function isHubOutageError(err: unknown): boolean {
  return (
    err instanceof OpsHubClientError &&
    (err.code === 'hub_unreachable' || err.code === 'hub_ops_tools_unavailable')
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

class DefaultOpsToolRuntime implements OpsToolRuntime {
  public readonly context: OpsToolRuntimeContext;
  private readonly deps: OpsToolRuntimeDeps;

  constructor(deps: OpsToolRuntimeDeps) {
    this.deps = deps;
    this.context = deps.context;
  }

  private get config(): LoadedConfig {
    return this.deps.config;
  }

  private localHost(): OpsServiceHost {
    return this.deps.getLocalHost();
  }

  private localNodeId(): string {
    return this.localHost().nodeFederation.localNodeId;
  }

  private hubConfig() {
    return loadOpsHubConfig(this.config.paths.userDataDir);
  }

  public isHubClientMode(): boolean {
    const hubCfg = this.hubConfig();
    return hubCfg !== null && hubCfg.hub_node_id !== this.localNodeId();
  }

  public isHubControlMode(): boolean {
    return !this.isHubClientMode();
  }

  private async withHubClient<T>(
    fn: (client: OpsHubClient) => Promise<T>,
    timeoutMs: number = HUB_CALL_TIMEOUT_MS,
  ): Promise<T> {
    const hubCfg = this.hubConfig();
    if (!hubCfg) {
      throw new OpsHubClientError('hub_unreachable', 'ops-hub.yaml is not configured');
    }
    const client = new OpsHubClient({
      hubUrl: hubCfg.hub_url,
      token: resolveOpsHubToken(hubCfg),
      timeoutMs,
    });
    try {
      return await fn(client);
    } finally {
      await client.close().catch(() => {});
    }
  }

  // ---- Read tools ----

  public async getFleetSnapshot(args: { refresh?: boolean }): Promise<Record<string, unknown>> {
    if (this.isHubClientMode()) {
      const snapshot = await this.withHubClient((client) =>
        client.callToolJson<Record<string, unknown>>(
          'ops_fleet_snapshot',
          { refresh: args.refresh === true },
          { timeoutMs: HUB_CALL_TIMEOUT_MS },
        ),
      );
      if (snapshot?.['scope'] !== 'hub_fleet') {
        throw new OpsHubClientError(
          'hub_mcp_invalid_response',
          'Hub ops_fleet_snapshot result missing scope hub_fleet',
        );
      }
      // Explicit transport marker so consumers can always tell a Hub-authoritative
      // snapshot (MCP forwarding) apart from a locally-built one.
      return { ...snapshot, view: 'hub_client' };
    }
    const localSnapshot = await buildHubAuthoritativeFleetSnapshot(this.localHost(), {
      refresh: args.refresh === true,
    });
    return { ...localSnapshot, view: 'local_direct' };
  }

  public async getNodeDiagnostics(args: { node_id: string }): Promise<Record<string, unknown>> {
    if (this.isHubClientMode()) {
      return this.withHubClient((client) =>
        client.callToolJson<Record<string, unknown>>(
          'ops_node_diagnostics',
          { node_id: args.node_id },
          { timeoutMs: HUB_CALL_TIMEOUT_MS },
        ),
      );
    }
    return buildHubNodeDiagnostics(this.localHost(), args.node_id);
  }

  public async auditHubCache(): Promise<Record<string, unknown>> {
    if (this.isHubClientMode()) {
      return this.withHubClient((client) =>
        client.callToolJson<Record<string, unknown>>(
          'ops_hub_cache_audit',
          {},
          { timeoutMs: HUB_CALL_TIMEOUT_MS },
        ),
      );
    }
    return buildHubCacheAudit(this.localHost());
  }

  public async getReleaseDryRun(params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.isHubClientMode()) {
      return this.withHubClient((client) =>
        client.callToolJson<Record<string, unknown>>(
          'ops_execute_action',
          { action_kind: 'release_rollout', dry_run: true, params: params ?? {} },
          { timeoutMs: HUB_CALL_TIMEOUT_MS },
        ),
      );
    }
    return this.deps.releaseDryRun(params);
  }

  /**
   * Pure rule over the validated node facts in `args` — NEVER reads the Hub
   * snapshot, so the suggestion always matches the node the workflow mapped in
   * (`$input.node_id` + `diag.stats.*`), even when the fleet snapshot's first
   * offender is a different node. The autonomy policy engine still decides
   * auto/approval/blocked on eligibility and thresholds.
   */
  public async suggestAction(args: Record<string, unknown> = {}): Promise<{
    action_kind: string;
    params: Record<string, unknown>;
    reasons: string[];
  }> {
    const offlineSeconds = typeof args['offline_seconds'] === 'number' ? args['offline_seconds'] : 0;
    const probeFailures = typeof args['consecutive_probe_failures'] === 'number' ? args['consecutive_probe_failures'] : 0;
    const restartParams = { offline_seconds: offlineSeconds, consecutive_probe_failures: probeFailures };

    // `diagnose_only` never proposes a mutating action; the workflow then
    // routes to the noop report with zero side effects.
    if (args['requested_action'] === 'diagnose_only') {
      return { action_kind: 'none', params: {}, reasons: ['diagnose_only_requested'] };
    }
    // Explicit restart request: the policy gate still enforces eligibility,
    // cooldowns and approval floors before anything executes.
    if (args['requested_action'] === 'restart_managed_node_service') {
      return { action_kind: 'restart_managed_node_service', params: restartParams, reasons: ['explicit_restart_requested'] };
    }
    const eligibleAutoTarget =
      args['online'] !== true
      && args['managed'] === true
      && args['purpose'] !== 'development'
      && args['deploy_enabled'] === true;
    if (eligibleAutoTarget) {
      return { action_kind: 'restart_managed_node_service', params: restartParams, reasons: ['offline_managed_node_detected'] };
    }
    return { action_kind: 'none', params: {}, reasons: ['no_matching_auto_action_for_node'] };
  }

  public async evaluatePolicy(args: {
    action_kind: string;
    target_node_id?: string;
    params?: Record<string, unknown>;
    preview?: { items?: number; bytes?: number };
  }): Promise<OpsPolicyPreview> {
    const preview = await this.evaluatePolicyRaw(args);
    return applyPatrolAdvisoryFilter(args, preview);
  }

  private async evaluatePolicyRaw(args: {
    action_kind: string;
    target_node_id?: string;
    params?: Record<string, unknown>;
    preview?: { items?: number; bytes?: number };
  }): Promise<OpsPolicyPreview> {
    const kind = args.action_kind;
    const previewRequest = {
      action_kind: kind,
      ...(args.target_node_id ? { target_node_id: args.target_node_id } : {}),
      ...(args.params ? { params: args.params } : {}),
      ...(args.preview ? { preview: args.preview } : {}),
    };
    // Local-filesystem actions always evaluate against local policy and local
    // cleanup state, even when fleet control is forwarded to a Hub.
    if (LOCAL_FS_ACTIONS.has(kind) || !this.isHubClientMode()) {
      return evaluateOpsActionPreview(this.localHost(), previewRequest);
    }
    if (kind === 'release_rollout') {
      // release_rollout dry_run on the Hub returns a rollout plan, not an
      // OpsPolicyPreview; the hard floor is require_approval regardless.
      return {
        decision: 'require_approval',
        reasons: ['hard_floor_requires_approval'],
        circuit_open_until: null,
        effective_limits: {},
        empty: false,
      };
    }
    if (!HUB_CONTROL_ACTIONS.has(kind)) {
      // 'none' / unknown kinds: local preview produces the pinned blocked/empty shape.
      return evaluateOpsActionPreview(this.localHost(), previewRequest);
    }
    try {
      return await this.withHubClient((client) =>
        client.callToolJson<OpsPolicyPreview>(
          'ops_execute_action',
          {
            action_kind: kind,
            dry_run: true,
            target_node_id: args.target_node_id ?? null,
            params: args.params ?? {},
          },
          { timeoutMs: HUB_CALL_TIMEOUT_MS },
        ),
      );
    } catch (err) {
      if (isHubOutageError(err)) {
        // Conservative routing: the workflow policy stage falls through to
        // manual approval / blocked report instead of crashing.
        return {
          decision: 'require_approval',
          reasons: ['hub_policy_preview_unavailable'],
          circuit_open_until: null,
          effective_limits: {},
          empty: false,
        };
      }
      throw err;
    }
  }

  // ---- Hygiene ----

  public async planLocalHygiene(): Promise<Record<string, unknown>> {
    const host = this.localHost();
    const { config } = loadHostOpsAutonomyConfig(host);
    const tempCfg = config.actions.hygiene_temp_cleanup;
    const retentionCfg = config.actions.retention_quarantine_apply;
    const deps = {
      tmpDir: host.getTmpDir?.() ?? os.tmpdir(),
      workspacesDir: host.getWorkspacesDir(),
      activeRunIds: host.listActiveRunIds(),
    };
    const tempPlan = await planSandboxQuarantineCleanup(deps, {
      maxAgeMs: tempCfg.min_age_hours * 3600_000,
      maxItems: tempCfg.max_items_per_run,
      maxBytes: tempCfg.max_bytes_per_run,
    });
    let retentionItems = 0;
    let retentionBytes = 0;
    try {
      const plan = (await host.runLifecyclePlan()) as Record<string, unknown> | null;
      retentionItems = numberOrZero(plan?.['candidateCount']);
      retentionBytes = numberOrZero(plan?.['candidateBytes']);
    } catch {
      // A retention scan failure never blocks the temp portion of the plan.
    }
    const summaryText =
      `Hygiene plan: ${tempPlan.temp_items} temp item(s) (${tempPlan.temp_bytes} bytes) eligible ` +
      `for quarantine; ${retentionItems} retention candidate(s) (${retentionBytes} bytes).`;
    return {
      temp_items: tempPlan.temp_items,
      temp_bytes: tempPlan.temp_bytes,
      temp_preview: { items: tempPlan.temp_items, bytes: tempPlan.temp_bytes },
      temp_apply_params: {
        max_items: tempCfg.max_items_per_run,
        max_bytes: tempCfg.max_bytes_per_run,
      },
      retention_items: retentionItems,
      retention_bytes: retentionBytes,
      retention_preview: { items: retentionItems, bytes: retentionBytes },
      retention_apply_params: { max_bytes: retentionCfg.max_bytes_per_run },
      summary_text: summaryText,
    };
  }

  public async runHygienePreflight(): Promise<OpsPreflightResult> {
    const plan = await this.planLocalHygiene();
    let lastSuccessMs: number | null = null;
    for (const row of this.deps.stateStore.opsListRecentLedger(50, 'hygiene_temp_cleanup')) {
      if (row.status !== 'succeeded' || row.verification?.['verified'] !== true) continue;
      const ms = Date.parse(row.finishedAt ?? row.createdAt);
      if (Number.isFinite(ms) && (lastSuccessMs === null || ms > lastSuccessMs)) lastSuccessMs = ms;
    }
    const stale = lastSuccessMs === null || Date.now() - lastSuccessMs > HYGIENE_STALE_MS;
    const shouldWake = numberOrZero(plan['temp_bytes']) > HYGIENE_WAKE_BYTES || stale;
    const payload: Record<string, unknown> = {
      temp_items: numberOrZero(plan['temp_items']),
      temp_bytes: numberOrZero(plan['temp_bytes']),
      retention_items: numberOrZero(plan['retention_items']),
      retention_bytes: numberOrZero(plan['retention_bytes']),
      last_cleanup_at: lastSuccessMs === null ? null : new Date(lastSuccessMs).toISOString(),
      stale_hours:
        lastSuccessMs === null ? null : Math.floor((Date.now() - lastSuccessMs) / 3600_000),
    };
    return {
      summary: shouldWake
        ? `Hygiene preflight: attention required (temp ${payload['temp_bytes']} bytes, cleanup ${stale ? 'stale' : 'fresh'})`
        : 'Hygiene preflight: within thresholds',
      stats: { should_wake: shouldWake, payload, cursor_updates: {} },
    };
  }

  // ---- Fleet preflight ----

  public async runFleetPreflight(args: Record<string, unknown>): Promise<OpsPreflightResult> {
    const memory = asRecord(args['_memory']);
    const cursors = asRecord(memory?.['cursors']) ?? {};
    let snapshot: Record<string, unknown>;
    try {
      snapshot = await this.getFleetSnapshot({ refresh: true });
    } catch (err) {
      if (this.isHubClientMode() && isHubOutageError(err)) {
        return {
          summary: `Fleet preflight: Hub unreachable (${(err as OpsHubClientError).code})`,
          stats: {
            should_wake: true,
            payload: {
              offline_node_ids: [],
              version_mismatches: [],
              newly_offline_managed_count: 0,
              hub_unreachable: true,
              first_offender_node_id: null,
            },
            cursor_updates: {},
          },
        };
      }
      throw err;
    }

    const nodes = Array.isArray(snapshot['nodes']) ? snapshot['nodes'] : [];
    const hubHealthyBit = snapshot['hub_healthy'] === false ? 0 : 1;
    const currentSignature =
      typeof snapshot['fleet_signature'] === 'string'
        ? snapshot['fleet_signature']
        : nodes
            .map((node) => {
              const entry = asRecord(node);
              if (!entry || typeof entry['id'] !== 'string') return null;
              return `${entry['id']}:${entry['online'] === true ? 1 : 0}:${
                typeof entry['version'] === 'string' ? entry['version'] : ''
              }:${entry['pressure_level'] === 'critical' ? 1 : 0}`;
            })
            .filter((part): part is string => part !== null)
            .sort()
            .join('|') + `|hub:${hubHealthyBit}`;
    const counts = asRecord(snapshot['counts']) ?? {};
    const offlineManagedCount = numberOrZero(counts['newly_offline_managed_count']);
    const prevSignature =
      typeof cursors['fleet_signature'] === 'string' ? cursors['fleet_signature'] : undefined;
    const shouldWake = prevSignature === undefined ? offlineManagedCount > 0 : currentSignature !== prevSignature;

    // Per-node consecutive-failure evidence consumed by the T7 remediation core.
    const host = this.localHost();
    const previousFailures = readOpsPreflightNodeFailures(host);
    const nowMs = Date.now();
    const updatedFailures: Record<string, { count: number; since_ms: number }> = {};
    for (const node of nodes) {
      const entry = asRecord(node);
      if (!entry || typeof entry['id'] !== 'string') continue;
      if (entry['online'] === true) continue; // online nodes carry no failure entry
      const prev = previousFailures[entry['id']];
      updatedFailures[entry['id']] = {
        count: (prev?.count ?? 0) + 1,
        since_ms: prev?.since_ms ?? nowMs,
      };
    }
    this.writePreflightStateFile(updatedFailures, nowMs);

    const offlineNodeIds = Array.isArray(snapshot['offline_node_ids'])
      ? snapshot['offline_node_ids'].filter((id): id is string => typeof id === 'string')
      : [];
    const versionMismatches = Array.isArray(snapshot['version_mismatches'])
      ? snapshot['version_mismatches'].filter((id): id is string => typeof id === 'string')
      : [];
    const firstOffender =
      typeof snapshot['first_offender_node_id'] === 'string' ? snapshot['first_offender_node_id'] : null;

    return {
      summary:
        `Fleet preflight: ${offlineNodeIds.length} offline, ${versionMismatches.length} version mismatch(es)` +
        (shouldWake ? ' — wake' : ' — silent'),
      stats: {
        should_wake: shouldWake,
        payload: {
          offline_node_ids: offlineNodeIds,
          version_mismatches: versionMismatches,
          newly_offline_managed_count: offlineManagedCount,
          hub_unreachable: false,
          first_offender_node_id: firstOffender,
        },
        cursor_updates: {
          fleet_signature: currentSignature,
          node_failures: updatedFailures,
        },
      },
    };
  }

  private writePreflightStateFile(
    nodeFailures: Record<string, { count: number; since_ms: number }>,
    nowMs: number,
  ): void {
    const userDataDir = path.resolve(this.config.paths.userDataDir);
    fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    const filePath = path.join(userDataDir, PREFLIGHT_STATE_FILE);
    const tmpPath = `${filePath}.tmp-${process.pid}`;
    const body = JSON.stringify(
      { updated_at: new Date(nowMs).toISOString(), node_failures: nodeFailures },
      null,
      2,
    );
    fs.writeFileSync(tmpPath, body, { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    fs.chmodSync(filePath, 0o600);
  }

  public async executeHostShell(args: OpsHostShellRequest): Promise<Record<string, unknown>> {
    const host = this.localHost();
    if (!host.executeHostShell) {
      throw new PolicyViolationError(
        'ops_host_shell_unavailable',
        'Host shell execution seam is unavailable on this node',
      );
    }
    let approverId: string | null = null;
    if (args.mode === 'apply') {
      const workflowRunId = this.context.parentRunId;
      const approvalNodeId = args.approval_node_id;
      if (!workflowRunId || !approvalNodeId) {
        throw new PolicyViolationError(
          'ops_approval_required',
          'ops_host_shell(mode="apply") requires an approved workflow stage (approval_node_id + parent workflow run)',
        );
      }
      const stage = resolveApprovalStageState(host, workflowRunId, approvalNodeId);
      if (!stage || stage.status !== 'succeeded' || stage.approvalStatus !== 'approved') {
        throw new PolicyViolationError(
          'ops_approval_required',
          `approval stage '${approvalNodeId}' is not approved in workflow run '${workflowRunId}'`,
        );
      }
      const reviewInputs = stage.reviewInputs ?? null;
      const approvedChannel =
        typeof reviewInputs?.['channel'] === 'string' && reviewInputs['channel'].trim()
          ? reviewInputs['channel'].trim()
          : undefined;
      const requestedChannel = (args.channel ?? 'auto').trim();
      const approvedVerify =
        reviewInputs && Object.prototype.hasOwnProperty.call(reviewInputs, 'verify_command')
          ? String(reviewInputs['verify_command'] ?? '').trim()
          : undefined;
      const requestedVerify = String(args.verify_command ?? '').trim();
      if (
        reviewInputs?.['target_node'] !== args.target_node ||
        reviewInputs?.['apply_command'] !== args.command ||
        (approvedChannel !== undefined && approvedChannel !== requestedChannel) ||
        (approvedVerify !== undefined && approvedVerify !== requestedVerify)
      ) {
        throw new PolicyViolationError(
          'ops_approval_scope_mismatch',
          `ops_host_shell apply parameters (target/channel/command/verify) do not match approved review inputs of stage '${approvalNodeId}'`,
        );
      }
      approverId = stage.approverId ?? 'operator';
    }
    return host.executeHostShell({
      ...args,
      approver_id: approverId,
    });
  }

  // ---- Remediation ----

  public async executeRemediate(args: {
    action_kind: OpsActionKind;
    step_key: string;
    target_node_id?: string;
    params?: Record<string, unknown>;
    approval_node_id?: string;
  }): Promise<Record<string, unknown>> {
    try {
      return await this.executeRemediateRaw(args);
    } catch (err) {
      // Patrol-only fault tolerance: a failed HTTP self-restart delivery on an
      // offline target must not fail the whole patrol run. Explicit ops_remediate
      // calls (without suggestion_source) keep the loud failure contract.
      if (
        args.action_kind === 'restart_managed_node_service' &&
        (args.params ?? {})['suggestion_source'] === 'fleet_patrol_snapshot' &&
        isRestartUnreachableError(err)
      ) {
        return buildPatrolUnreachableAdvisoryStats(err instanceof Error ? err.message : String(err));
      }
      throw err;
    }
  }

  private async executeRemediateRaw(args: {
    action_kind: OpsActionKind;
    step_key: string;
    target_node_id?: string;
    params?: Record<string, unknown>;
    approval_node_id?: string;
  }): Promise<Record<string, unknown>> {
    const kind = args.action_kind;
    const reqParams = args.params ?? {};
    const idempotencyScope = this.context.parentRunId ?? this.context.taskRunId;

    if (LOCAL_FS_ACTIONS.has(kind) || !this.isHubClientMode()) {
      return executeOpsRemediateCore(
        this.localHost(),
        {
          action_kind: kind,
          step_key: args.step_key,
          ...(args.target_node_id ? { target_node_id: args.target_node_id } : {}),
          params: reqParams,
          approval_node_id: args.approval_node_id,
          workflow_run_id: this.context.parentRunId ?? undefined,
          idempotency_scope: idempotencyScope,
        },
        {
          localTaskRunId: this.context.taskRunId,
          localParentRunId: this.context.parentRunId,
        },
      );
    }

    // Hub-client mode, Hub-control action.
    let humanApproval: {
      workflow_run_id: string;
      node_id: string;
      approver_id: string;
      approved_at: string;
      action_hash: string;
    } | undefined;

    if (kind === 'release_rollout') {
      // Hard-floor require_approval: skip the Hub policy dry-run (which would
      // return a rollout plan, not an OpsPolicyPreview) and verify the local
      // workflow approval stage directly.
      humanApproval = this.buildHumanApproval(args, reqParams);
    } else {
      const preview = await this.withHubClient((client) =>
        client.callToolJson<OpsPolicyPreview>(
          'ops_execute_action',
          {
            action_kind: kind,
            dry_run: true,
            target_node_id: args.target_node_id ?? null,
            params: reqParams,
          },
          { timeoutMs: HUB_DRY_RUN_TIMEOUT_MS },
        ),
        HUB_DRY_RUN_TIMEOUT_MS,
      );
      if (preview.decision === 'blocked') {
        throw new PolicyViolationError(
          'ops_action_blocked',
          preview.reasons.join(', ') || 'ops_action_blocked',
          preview.reasons,
        );
      }
      if (preview.decision === 'require_approval') {
        humanApproval = this.buildHumanApproval(args, reqParams);
      }
      // 'auto' executes without an approval envelope; the Hub re-evaluates
      // live and refuses loudly if the decision was downgraded.
    }

    const remediateTimeoutMs = remediateMcpTimeoutMs(kind);
    const res = await this.withHubClient((client) =>
      client.callToolJson<{ ok: boolean; stats?: Record<string, unknown> }>(
        'ops_execute_action',
        {
          action_kind: kind,
          dry_run: false,
          step_key: args.step_key,
          ...(args.target_node_id ? { target_node_id: args.target_node_id } : {}),
          params: reqParams,
          caller_node_id: this.localNodeId(),
          idempotency_scope: idempotencyScope,
          ...(humanApproval ? { human_approval: humanApproval } : {}),
        },
        { timeoutMs: remediateTimeoutMs },
      ),
      remediateTimeoutMs,
    );
    const stats = asRecord(res?.stats);
    if (!stats || stats['verified'] !== true) {
      throw new Error(
        `Hub ops_execute_action('${kind}') did not return a verified stats envelope`,
      );
    }
    return stats;
  }

  /**
   * Verifies the local workflow approval stage and builds the human_approval
   * envelope. Hub recomputes `action_hash` over the request params, so the
   * hash here covers the exact object sent in the MCP call.
   *
   * Before any envelope is attached (and therefore before any non-dry-run Hub
   * call), the approved stage's persisted `reviewInputs` must cover this
   * exact request — same restart target node, or full `target_nodes`
   * coverage for a nodes-scope release rollout. A stage approved for one
   * target must not be pivotable onto a different eligible node, so a stage
   * without these bindings fails closed.
   */
  private buildHumanApproval(
    args: { action_kind: OpsActionKind; target_node_id?: string; params?: Record<string, unknown>; approval_node_id?: string },
    reqParams: Record<string, unknown>,
  ): {
    workflow_run_id: string;
    node_id: string;
    approver_id: string;
    approved_at: string;
    action_hash: string;
  } {
    const workflowRunId = this.context.parentRunId;
    const approvalNodeId = args.approval_node_id;
    if (!workflowRunId || !approvalNodeId) {
      throw new PolicyViolationError(
        'ops_approval_required',
        `action '${args.action_kind}' requires an approved workflow stage (approval_node_id + parent workflow run)`,
        [],
      );
    }
    const stage = resolveApprovalStageState(this.localHost(), workflowRunId, approvalNodeId);
    if (!stage || stage.status !== 'succeeded' || stage.approvalStatus !== 'approved') {
      throw new PolicyViolationError(
        'ops_approval_required',
        `approval stage '${approvalNodeId}' is not approved in local workflow run '${workflowRunId}'`,
        [],
      );
    }
    const reviewInputs = stage.reviewInputs ?? null;
    if (args.action_kind === 'restart_managed_node_service') {
      if (!args.target_node_id || reviewInputs?.['target_node_id'] !== args.target_node_id) {
        throw new PolicyViolationError(
          'ops_approval_scope_mismatch',
          `restart target '${args.target_node_id ?? ''}' is not covered by the approved review inputs of stage '${approvalNodeId}'`,
          [],
        );
      }
    } else if (args.action_kind === 'release_rollout' && reqParams['scope'] === 'nodes') {
      const requestedTargets = Array.isArray(reqParams['target_nodes'])
        ? reqParams['target_nodes'].filter(
            (id): id is string => typeof id === 'string' && id.trim().length > 0,
          )
        : [];
      const approvedTargets = reviewInputs?.['target_nodes'];
      const covered =
        requestedTargets.length > 0
        && Array.isArray(approvedTargets)
        && requestedTargets.every((id) => (approvedTargets as unknown[]).includes(id));
      if (!covered) {
        throw new PolicyViolationError(
          'ops_approval_scope_mismatch',
          `release_rollout scope 'nodes' targets (${requestedTargets.join(', ') || 'none'}) are not covered by the ` +
            `approved review inputs of stage '${approvalNodeId}'`,
          [],
        );
      }
    }
    return {
      workflow_run_id: workflowRunId,
      node_id: approvalNodeId,
      approver_id: stage.approverId ?? 'operator',
      approved_at: new Date().toISOString(),
      action_hash: computeOpsActionHash(args.action_kind, args.target_node_id, reqParams),
    };
  }
}

/**
 * Builds the per-task ops runtime backing the deterministic fleet-ops tools.
 * Hub mode is resolved per call from `ops-hub.yaml`: present and pointing at a
 * different node id than the local one → Hub-client (MCP forwarding);
 * otherwise local-direct (works both on the Hub itself and on unconfigured
 * single nodes). A fresh `OpsHubClient` is created per tool call and closed in
 * `finally` — zero leaked sockets across tasks at 5-minute preflight cadence.
 */
export function buildOpsToolRuntime(deps: OpsToolRuntimeDeps): OpsToolRuntime {
  return new DefaultOpsToolRuntime(deps);
}
