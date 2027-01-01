import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LifecycleManagerOptions } from './lifecycle-manager.js';
import type { StateStore } from './state-store.js';
import { DeploymentProfileStore } from './deployment-profile.js';
import { PolicyViolationError } from './policy.js';
import { redactSensitiveText } from './secret-hygiene.js';
import { KESTRELDOCK_VERSION } from './version.js';
import {
  loadOpsAutonomyConfig,
  type LoadedOpsAutonomyConfig,
  type OpsAutonomyConfig,
} from './ops-autonomy-config.js';
import { evaluateOpsActionAutonomy } from './ops-autonomy-policy.js';
import type { OpsPolicyPreview, OpsTargetSummary } from './ops-types.js';
import { planSandboxQuarantineCleanup } from './runtime-hygiene.js';
import type { PersistedWorkflowRunRecord } from './workflow-platform-hook.js';
import { computeOpsActionHash, executeOpsRemediateCore } from './ops-remediate-executor.js';

export { computeOpsActionHash, executeOpsRemediateCore };
export type { OpsExecuteOptions, OpsExecuteRequest } from './ops-remediate-executor.js';

export interface OpsApprovalStageState {
  status: string;
  approvalStatus: string | null;
  approverId?: string | null;
  /** Persisted approval review inputs (`approvalContext.reviewInputs`), e.g. covered target nodes. */
  reviewInputs?: Record<string, unknown> | null;
}

export interface OpsNodeFederationView {
  localNodeId: string;
  listNodes(): Array<{ id: string; url: string; enabled: boolean; title?: string }>;
  probeAllNodes(o?: { forceRefresh?: boolean; enabledOnly?: boolean }): Promise<Array<Record<string, unknown>>>;
  probeNode(id: string, o?: { forceRefresh?: boolean; timeoutMs?: number }): Promise<Record<string, unknown>>;
  restartNode(id: string, o?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface OpsNodeDeploymentInfo {
  managed: boolean;
  purpose: string | null;
  deploy_enabled: boolean;
}

/**
 * Structural dependency surface for the shared fleet-ops service. Implemented
 * by KestrelDockDispatcher (Task 8) and by test fakes. Everything adapter-
 * owned (network, release updater, scheduler, systemd) enters through these
 * injected methods so this module never imports from `dispatcher/adapters`.
 */
export interface OpsServiceHost {
  nodeFederation: OpsNodeFederationView;
  stateStore: StateStore;
  config: LifecycleManagerOptions['config'];
  projectManager?: LifecycleManagerOptions['projectManager'];
  listActiveRunIds(): ReadonlySet<string>;
  getWorkspacesDir(): string;
  getTmpDir?(): string;
  runLifecyclePlan(): Promise<unknown>;
  runLifecycleApplyBounded(o: { maxItems?: number; maxBytes?: number }): Promise<unknown>;
  auditReleaseCache(): Promise<Record<string, unknown>>;
  warmReleaseCache(tag: string): Promise<Record<string, unknown>>;
  executeReleaseRollout(params: Record<string, unknown>): Promise<{
    result: Record<string, unknown>;
    verification: Record<string, unknown>;
    verified: boolean;
  }>;
  executeHubServiceRestart(params: {
    service: 'kdk-serve.service' | 'kdk-web.service';
  }): Promise<{ result: Record<string, unknown>; verification: Record<string, unknown>; verified: boolean }>;
  executeHostShell?(
    args: import('./ops-types.js').OpsHostShellRequest & { approver_id?: string | null },
  ): Promise<Record<string, unknown>>;
  setRoleConcurrencyLimit(params: Record<string, unknown>): Promise<{
    result: Record<string, unknown>;
    verification: Record<string, unknown>;
    verified: boolean;
  }>;
  /**
   * Liveness probe for the local `kdk-serve` daemon (GET /health on the
   * loopback serve port). Drives the snapshot's `hub_healthy` and the local
   * Hub entry's `online` flag so a dead serve daemon is visible to the
   * guardian workflow. Optional: hosts without the hook default to healthy
   * (preserves legacy fakes); implementations must never throw.
   */
  probeLocalHubHealth?(): Promise<{ ok: boolean; version?: string | null }>;
  getApprovalStageState?(workflowRunId: string, stageId: string): OpsApprovalStageState | null;
  getWorkflowInput?(workflowRunId: string, key: string): unknown;
  getDeploymentInfo?(nodeId: string): OpsNodeDeploymentInfo;
}

export function opsUserDataDir(host: OpsServiceHost): string {
  return path.resolve(host.config.paths.userDataDir);
}

export function loadHostOpsAutonomyConfig(host: OpsServiceHost): LoadedOpsAutonomyConfig {
  return loadOpsAutonomyConfig(path.join(opsUserDataDir(host), 'ops-autonomy.yaml'));
}

interface PreflightNodeFailure {
  count: number;
  since_ms: number;
}

/**
 * Reads `<userDataDir>/ops-preflight-state.json` written by the fleet
 * preflight tool (Task 9). Missing or corrupt state yields an empty map.
 */
export function readOpsPreflightNodeFailures(host: OpsServiceHost): Record<string, PreflightNodeFailure> {
  try {
    const raw = fs.readFileSync(path.join(opsUserDataDir(host), 'ops-preflight-state.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const failures = (parsed as Record<string, unknown>)['node_failures'];
    if (!failures || typeof failures !== 'object' || Array.isArray(failures)) return {};
    const out: Record<string, PreflightNodeFailure> = {};
    for (const [id, entry] of Object.entries(failures as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object') continue;
      const count = (entry as Record<string, unknown>)['count'];
      const sinceMs = (entry as Record<string, unknown>)['since_ms'];
      if (typeof count === 'number' && Number.isFinite(count) && typeof sinceMs === 'number' && Number.isFinite(sinceMs)) {
        out[id] = { count, since_ms: sinceMs };
      }
    }
    return out;
  } catch {
    return {};
  }
}

const FALLBACK_DEPLOYMENT_INFO: OpsNodeDeploymentInfo = {
  managed: false,
  purpose: 'unknown',
  deploy_enabled: false,
};

function isPlaceholderDeploymentProfile(profile: {
  install?: { service_name?: string; install_root?: string };
}): boolean {
  const serviceName = profile.install?.service_name?.trim() ?? '';
  const installRoot = profile.install?.install_root?.trim() ?? '';
  return serviceName === 'not-configured' || installRoot === '/not-configured';
}

/**
 * Resolves managed/purpose/deploy_enabled for a node. Uses the host override
 * hook when present (tests, T8), otherwise the DeploymentProfileStore next to
 * `nodes.yaml`; a configured deployment profile marks the node Hub-managed.
 * Placeholder profiles (`not-configured`) only supply purpose/deploy_enabled
 * hints and defer `managed` to the probe's `deployment_runtime.managed` telemetry.
 */
export function resolveNodeDeploymentInfo(
  host: OpsServiceHost,
  nodeId: string,
  probeInfo?: unknown,
): OpsNodeDeploymentInfo {
  if (host.getDeploymentInfo) {
    try {
      const info = host.getDeploymentInfo(nodeId);
      if (info && typeof info === 'object') {
        return {
          managed: info.managed === true,
          purpose: typeof info.purpose === 'string' ? info.purpose : 'unknown',
          deploy_enabled: info.deploy_enabled === true,
        };
      }
    } catch {
      // fall through to profile-based resolution
    }
  }
  let profileHint: { purpose: string; deploy_enabled: boolean } | null = null;
  try {
    const store = new DeploymentProfileStore(
      path.join(path.dirname(host.config.paths.nodesFile), 'deployment-profiles.yaml'),
    );
    const registeredNodes = host.nodeFederation.listNodes().map((node) => ({
      id: node.id,
      enabled: node.enabled,
      readonly_only: false,
    }));
    const profile = store.getProfile(nodeId, registeredNodes);
    if (profile && !isPlaceholderDeploymentProfile(profile)) {
      return { managed: true, purpose: profile.purpose, deploy_enabled: profile.deploy_enabled };
    }
    if (profile) {
      profileHint = { purpose: profile.purpose, deploy_enabled: profile.deploy_enabled };
    }
  } catch {
    // fall through to probe telemetry / defaults
  }
  const runtime = (probeInfo as Record<string, unknown> | undefined)?.['deployment_runtime'];
  const managed = (runtime as Record<string, unknown> | undefined)?.['managed'];
  return {
    managed: typeof managed === 'boolean' ? managed : FALLBACK_DEPLOYMENT_INFO.managed,
    purpose: profileHint?.purpose ?? FALLBACK_DEPLOYMENT_INFO.purpose,
    deploy_enabled: profileHint?.deploy_enabled ?? FALLBACK_DEPLOYMENT_INFO.deploy_enabled,
  };
}

export async function buildOpsTargetSummary(host: OpsServiceHost, nodeId: string): Promise<OpsTargetSummary> {
  const is_hub = nodeId === host.nodeFederation.localNodeId;
  let online = is_hub;
  let probeInfo: unknown;
  if (!is_hub) {
    try {
      const probe = await host.nodeFederation.probeNode(nodeId, { forceRefresh: false });
      online = probe?.['online'] === true;
      probeInfo = probe?.['info'];
    } catch {
      online = false;
    }
  }
  const info = resolveNodeDeploymentInfo(host, nodeId, probeInfo);
  return {
    id: nodeId,
    online,
    managed: info.managed,
    purpose: info.purpose,
    deploy_enabled: info.deploy_enabled,
    is_hub,
  };
}

function hygieneDeps(host: OpsServiceHost): {
  tmpDir: string;
  workspacesDir: string;
  activeRunIds: ReadonlySet<string>;
} {
  return {
    tmpDir: host.getTmpDir?.() ?? os.tmpdir(),
    workspacesDir: host.getWorkspacesDir(),
    activeRunIds: host.listActiveRunIds(),
  };
}

/**
 * Live policy preview: gathers the target summary, ledger aggregates, and
 * circuit state, then defers to the pure Task 3 policy. Read-only — never
 * writes ledger rows, so previewing never pollutes execution history.
 */
export async function evaluateOpsActionPreview(
  host: OpsServiceHost,
  req: {
    action_kind: string;
    target_node_id?: string;
    params?: Record<string, unknown>;
    preview?: { items?: number; bytes?: number };
  },
): Promise<OpsPolicyPreview> {
  const { config } = loadHostOpsAutonomyConfig(host);
  const actionKind = req.action_kind;
  const target = req.target_node_id ? await buildOpsTargetSummary(host, req.target_node_id) : null;

  const nowMs = Date.now();
  const circuit = host.stateStore.opsGetCircuit(actionKind);
  let restartAttemptsLast24h = 0;
  let lastAttemptAtMs: number | null = null;
  if (req.target_node_id) {
    restartAttemptsLast24h = host.stateStore.opsCountAutoAttemptsSince(
      'restart_managed_node_service',
      req.target_node_id,
      new Date(nowMs - 24 * 3600_000).toISOString(),
    );
  }
  for (const row of host.stateStore.opsListRecentLedger(100, actionKind)) {
    if (req.target_node_id && row.targetNodeId !== req.target_node_id) continue;
    if (row.decision !== 'auto') continue;
    if (row.status !== 'executing' && row.status !== 'succeeded' && row.status !== 'failed') continue;
    const ms = Date.parse(row.createdAt);
    if (Number.isFinite(ms) && (lastAttemptAtMs === null || ms > lastAttemptAtMs)) lastAttemptAtMs = ms;
  }

  let preview = req.preview;
  if (!preview && actionKind === 'hygiene_temp_cleanup') {
    // Live read-only scan so an empty temp dir never auto-runs a cleanup.
    try {
      const plan = await planSandboxQuarantineCleanup(hygieneDeps(host), {
        maxAgeMs: config.actions.hygiene_temp_cleanup.min_age_hours * 3600_000,
        maxItems: config.actions.hygiene_temp_cleanup.max_items_per_run,
        maxBytes: config.actions.hygiene_temp_cleanup.max_bytes_per_run,
      });
      preview = { items: plan.temp_items, bytes: plan.temp_bytes };
    } catch {
      preview = undefined;
    }
  }
  if (!preview && actionKind === 'retention_quarantine_apply') {
    try {
      const plan: any = await host.runLifecyclePlan();
      const items = Number(plan?.candidateCount ?? NaN);
      const bytes = Number(plan?.candidateBytes ?? NaN);
      if (Number.isFinite(items) && Number.isFinite(bytes)) preview = { items, bytes };
    } catch {
      preview = undefined;
    }
  }

  return evaluateOpsActionAutonomy({
    actionKind,
    target,
    params: req.params,
    preview,
    aggregates: {
      consecutiveFailures: circuit?.consecutiveFailures ?? 0,
      circuitOpenUntil: circuit?.openUntil ?? null,
      restartAttemptsLast24h,
      lastAttemptAtMs,
    },
    config,
    nowMs,
  });
}

async function safeProbe(
  host: OpsServiceHost,
  nodeId: string,
  forceRefresh: boolean,
): Promise<Record<string, unknown> | null> {
  try {
    return (await host.nodeFederation.probeNode(nodeId, { forceRefresh, timeoutMs: 4000 })) ?? null;
  } catch {
    return null;
  }
}

interface SnapshotNodeEntry {
  id: string;
  online: boolean;
  version: string | null;
  git_commit: string | null;
  pressure_level: string | null;
  latency_ms: number | null;
  circuit_state: string | null;
  managed: boolean;
  purpose: string | null;
  deploy_enabled: boolean;
  is_hub: boolean;
  offline_seconds: number;
  consecutive_probe_failures: number;
}

function snapshotNodeEntry(
  host: OpsServiceHost,
  id: string,
  probe: Record<string, unknown> | null,
  failures: Record<string, PreflightNodeFailure>,
  nowMs: number,
  is_hub: boolean,
): SnapshotNodeEntry {
  const info = (probe?.['info'] as Record<string, unknown> | undefined) ?? undefined;
  const dep = resolveNodeDeploymentInfo(host, id, info);
  const online = is_hub || probe?.['online'] === true;
  const failure = failures[id];
  const circuit = probe?.['circuit'] as Record<string, unknown> | undefined;
  const health = probe?.['health'] as Record<string, unknown> | undefined;

  let offlineSeconds = 0;
  let consecutiveFailures = 0;
  if (!is_hub && !online) {
    const preflightCount = failure && typeof failure.count === 'number' && Number.isFinite(failure.count) ? failure.count : 0;
    const circuitCount =
      circuit && typeof circuit['consecutiveFailures'] === 'number' && Number.isFinite(circuit['consecutiveFailures'])
        ? Number(circuit['consecutiveFailures'])
        : 0;
    // Snapshot itself just observed a failed probe, so consecutive failures can never honestly be 0.
    consecutiveFailures = Math.max(1, preflightCount, circuitCount);

    if (failure && typeof failure.since_ms === 'number' && Number.isFinite(failure.since_ms) && failure.since_ms > 0) {
      offlineSeconds = Math.max(0, Math.floor((nowMs - failure.since_ms) / 1000));
    } else {
      const lastSeenRaw = health?.['last_seen_at'];
      const lastSeenMs = typeof lastSeenRaw === 'string' ? Date.parse(lastSeenRaw) : Number.NaN;
      if (Number.isFinite(lastSeenMs) && lastSeenMs > 0 && lastSeenMs < nowMs) {
        offlineSeconds = Math.max(0, Math.floor((nowMs - lastSeenMs) / 1000));
      }
    }
  }

  const latency = probe?.['latencyMs'];
  return {
    id,
    online,
    version: is_hub
      ? KESTRELDOCK_VERSION
      : typeof info?.['version'] === 'string'
        ? info['version']
        : null,
    git_commit: is_hub ? null : typeof info?.['git_commit'] === 'string' ? info['git_commit'] : null,
    pressure_level: is_hub ? 'normal' : typeof info?.['pressure_level'] === 'string' ? info['pressure_level'] : null,
    latency_ms: is_hub ? 0 : typeof latency === 'number' && Number.isFinite(latency) ? latency : null,
    circuit_state: is_hub ? 'closed' : typeof circuit?.['state'] === 'string' ? circuit['state'] : null,
    managed: dep.managed,
    purpose: dep.purpose,
    deploy_enabled: dep.deploy_enabled,
    is_hub,
    offline_seconds: offlineSeconds,
    consecutive_probe_failures: consecutiveFailures,
  };
}

// Deterministic offender formula: offline, non-hub, managed, deployable, non-dev.
function isOfflineManagedDeployable(entry: SnapshotNodeEntry): boolean {
  return !entry.is_hub && !entry.online && entry.managed && entry.purpose !== 'development' && entry.deploy_enabled;
}

/**
 * Resolves local Hub daemon health for the authoritative fleet snapshot.
 * Hosts without the optional hook default to healthy (legacy fakes); a
 * throwing hook fails closed (unhealthy) so a wedged probe can never mask a
 * real serve-daemon outage.
 */
async function resolveLocalHubHealth(host: OpsServiceHost): Promise<{ ok: boolean; version: string | null }> {
  if (!host.probeLocalHubHealth) return { ok: true, version: null };
  try {
    const result = await host.probeLocalHubHealth();
    return {
      ok: result?.ok === true,
      version: typeof result?.version === 'string' && result.version.trim() ? result.version.trim() : null,
    };
  } catch {
    return { ok: false, version: null };
  }
}

/**
 * Hub-authoritative fleet snapshot. Includes the local Hub node itself
 * (`is_hub: true`) alongside registered remote nodes, sorted by id. The Hub
 * entry's `online` flag and the top-level `hub_healthy` come from the local
 * serve-daemon health probe (`GET /health` on the kdk-serve port), so a dead
 * `kdk-serve` is reported unhealthy even while the coordinator process lives.
 */
export async function buildHubAuthoritativeFleetSnapshot(
  host: OpsServiceHost,
  opts?: { refresh?: boolean },
): Promise<Record<string, unknown>> {
  const refresh = opts?.refresh === true;
  const failures = readOpsPreflightNodeFailures(host);
  const nowMs = Date.now();
  const hubHealth = await resolveLocalHubHealth(host);

  const remoteEntries = host.nodeFederation.listNodes();
  const probes = await Promise.all(remoteEntries.map((entry) => safeProbe(host, entry.id, refresh)));
  const nodes: SnapshotNodeEntry[] = remoteEntries.map((entry, idx) =>
    snapshotNodeEntry(host, entry.id, probes[idx] ?? null, failures, nowMs, false),
  );
  const hubEntry = snapshotNodeEntry(host, host.nodeFederation.localNodeId, null, failures, nowMs, true);
  hubEntry.online = hubHealth.ok;
  if (hubHealth.version) hubEntry.version = hubHealth.version;
  nodes.push(hubEntry);
  nodes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const hubVersion = KESTRELDOCK_VERSION;
  const offlineNodeIds = nodes.filter((n) => !n.is_hub && !n.online).map((n) => n.id);
  // Version consistency baseline is the Hub's own build version.
  const versionMismatches = nodes
    .filter((n) => n.online && typeof n.version === 'string' && n.version.length > 0 && n.version !== hubVersion)
    .map((n) => n.id);
  const counts = {
    total: nodes.length,
    online: nodes.filter((n) => n.online).length,
    offline: nodes.filter((n) => !n.online).length,
    upgrade_eligible: nodes.filter(
      (n) => !n.is_hub && n.online && n.managed && n.purpose !== 'development' && n.deploy_enabled,
    ).length,
    version_mismatch_count: versionMismatches.length,
    newly_offline_managed_count: nodes.filter(isOfflineManagedDeployable).length,
  };
  const firstOffender = nodes.find(isOfflineManagedDeployable) ?? null;
  const suggestedRemediation = firstOffender
    ? {
        action_kind: 'restart_managed_node_service' as const,
        target_node_id: firstOffender.id,
        channel: 'http_self_restart',
        params: {
          offline_seconds: firstOffender.offline_seconds,
          consecutive_probe_failures: firstOffender.consecutive_probe_failures,
          suggestion_source: 'fleet_patrol_snapshot',
        },
        hint:
          'HTTP 自愈重启要求目标节点自身 HTTP 服务仍可达；若目标休眠/关机或 Tailscale 网络不可达，需先恢复电源与网络，HTTP /ops/restart 无法送达。' +
          (firstOffender.offline_seconds < 180 || firstOffender.consecutive_probe_failures < 3
            ? ' 当前观测离线时长/连续失败次数低于自治阈值，请确认后再决定是否人工批准。'
            : ''),
      }
    : { action_kind: 'none' as const, target_node_id: null, params: {} };
  const fleetSignature =
    nodes
      .map((n) => `${n.id}:${n.online ? 1 : 0}:${n.version ?? ''}:${n.pressure_level === 'critical' ? 1 : 0}`)
      .sort()
      .join('|') + `|hub:${hubHealth.ok ? 1 : 0}`;

  return {
    scope: 'hub_fleet',
    view: 'local_direct',
    hub_node_id: host.nodeFederation.localNodeId,
    hub_version: hubVersion,
    hub_healthy: hubHealth.ok,
    checked_at: new Date(nowMs).toISOString(),
    counts,
    first_offender_node_id: firstOffender?.id ?? null,
    suggested_remediation: suggestedRemediation,
    nodes,
    offline_node_ids: offlineNodeIds,
    version_mismatches: versionMismatches,
    fleet_signature: fleetSignature,
  };
}

const NODE_ID_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DIAGNOSTICS_SUMMARY_MAX_BYTES = 8 * 1024;

function compactSummary(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  try {
    const serialized = JSON.stringify(value);
    if (serialized.length > DIAGNOSTICS_SUMMARY_MAX_BYTES) return { truncated: true };
    return JSON.parse(serialized) as unknown;
  } catch {
    return null;
  }
}

/**
 * Per-node diagnostics for the `ops_node_diagnostics` tool contract. Rejects
 * unknown node ids with `PolicyViolationError('unknown_node')`; offline nodes
 * still return full stats with `online: false` and a redacted `error`.
 */
export async function buildHubNodeDiagnostics(
  host: OpsServiceHost,
  nodeId: string,
): Promise<Record<string, unknown>> {
  if (typeof nodeId !== 'string' || !NODE_ID_SAFE_RE.test(nodeId)) {
    throw new PolicyViolationError('invalid_node_id', `node_id must match ${NODE_ID_SAFE_RE.source}`);
  }
  const isHub = nodeId === host.nodeFederation.localNodeId;
  const registered = host.nodeFederation.listNodes().some((n) => n.id === nodeId);
  if (!isHub && !registered) {
    throw new PolicyViolationError('unknown_node', `Unknown node '${nodeId}'`);
  }

  const failures = readOpsPreflightNodeFailures(host);
  const nowMs = Date.now();
  let probe: Record<string, unknown> | null = null;
  let probeError: string | null = null;
  if (!isHub) {
    try {
      probe = await host.nodeFederation.probeNode(nodeId, { forceRefresh: true, timeoutMs: 4000 });
    } catch (err) {
      probeError = redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 300);
    }
  }

  const online = isHub || probe?.['online'] === true;
  const info = (probe?.['info'] as Record<string, unknown> | undefined) ?? undefined;
  const dep = resolveNodeDeploymentInfo(host, nodeId, info);
  const failure = failures[nodeId];
  const circuit = probe?.['circuit'] as Record<string, unknown> | undefined;
  const latency = probe?.['latencyMs'];
  const probeErr = probe?.['error'];

  return {
    node_id: nodeId,
    online,
    version: isHub ? KESTRELDOCK_VERSION : typeof info?.['version'] === 'string' ? info['version'] : null,
    git_commit: isHub ? null : typeof info?.['git_commit'] === 'string' ? info['git_commit'] : null,
    pressure_level: isHub ? 'normal' : typeof info?.['pressure_level'] === 'string' ? info['pressure_level'] : null,
    latency_ms: isHub ? 0 : typeof latency === 'number' && Number.isFinite(latency) ? latency : null,
    circuit_state: isHub ? 'closed' : typeof circuit?.['state'] === 'string' ? circuit['state'] : null,
    managed: dep.managed,
    purpose: dep.purpose,
    deploy_enabled: dep.deploy_enabled,
    offline_seconds:
      !online && failure && failure.count > 0 ? Math.max(0, Math.floor((nowMs - failure.since_ms) / 1000)) : 0,
    consecutive_probe_failures: !online && failure ? failure.count : 0,
    worker_health_summary: isHub ? null : compactSummary(info?.['worker_health']),
    resource_summary: isHub ? null : compactSummary(info?.['resource_profile']),
    error:
      probeError ??
      (typeof probeErr === 'string' ? redactSensitiveText(probeErr).slice(0, 300) : null),
    source_scope: isHub ? 'local' : 'hub_federation_probe',
    ...(isHub ? { is_hub_local: true } : {}),
  };
}

export async function buildHubCacheAudit(host: OpsServiceHost): Promise<Record<string, unknown>> {
  const audit = await host.auditReleaseCache();
  return { hub_node_id: host.nodeFederation.localNodeId, ...audit };
}

/**
 * Default workflow-stage approval lookup: reads the persisted workflow run
 * and inspects the target stage. Used unless the host overrides it.
 */
export function resolveApprovalStageState(
  host: OpsServiceHost,
  workflowRunId: string,
  stageId: string,
): OpsApprovalStageState | null {
  if (host.getApprovalStageState) return host.getApprovalStageState(workflowRunId, stageId);
  const run = host.stateStore.getWorkflowRun(workflowRunId) as PersistedWorkflowRunRecord | null;
  const stage = run?.stages?.[stageId];
  if (!stage) return null;
  return {
    status: stage.status,
    approvalStatus: stage.approvalDecision?.status ?? null,
    approverId: stage.approvalDecision?.approverId ?? null,
    reviewInputs: stage.approvalContext?.reviewInputs ?? null,
  };
}

export function resolveWorkflowInput(host: OpsServiceHost, workflowRunId: string, key: string): unknown {
  if (host.getWorkflowInput) return host.getWorkflowInput(workflowRunId, key);
  const run = host.stateStore.getWorkflowRun(workflowRunId) as PersistedWorkflowRunRecord | null;
  return run?.inputs?.[key];
}

export type { OpsAutonomyConfig };
