import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { OpsAutonomyConfig } from './ops-autonomy-config.js';
import { computeTrailingFailures } from './ops-autonomy-policy.js';
import { PolicyViolationError } from './policy.js';
import { redactSensitiveText } from './secret-hygiene.js';
import { applySandboxQuarantineCleanup, planSandboxQuarantineCleanup } from './runtime-hygiene.js';
import {
  evaluateOpsActionPreview,
  loadHostOpsAutonomyConfig,
  readOpsPreflightNodeFailures,
  resolveApprovalStageState,
  type OpsServiceHost,
} from './ops-fleet-service.js';

export interface OpsExecuteRequest {
  action_kind: string;
  step_key: string;
  idempotency_scope?: string;
  target_node_id?: string;
  params?: Record<string, unknown>;
  approval_node_id?: string;
  workflow_run_id?: string;
  human_approval?: {
    workflow_run_id: string;
    node_id: string;
    approver_id: string;
    approved_at: string;
    action_hash: string;
  };
  caller_node_id?: string;
}

export interface OpsExecuteOptions {
  localTaskRunId: string;
  localParentRunId: string | null;
  isOffHubForwarder?: boolean;
}

const STEP_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const RESTART_KIND = 'restart_managed_node_service';

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, canonicalize(record[key])]),
    );
  }
  return value;
}

/**
 * Canonical action hash: sha256 over stable JSON (keys sorted recursively) of
 * `{ action_kind, target_node_id, params }`. Pinned contract: the hash is
 * computed over the request params **as received** (before any enrichment),
 * so an off-Hub sender and the Hub compute identical hashes over identical
 * request bodies. Enriched params are stored separately in the ledger.
 */
export function computeOpsActionHash(
  actionKind: string,
  targetNodeId: string | undefined,
  params: Record<string, unknown> | undefined,
): string {
  const payload = { action_kind: actionKind, target_node_id: targetNodeId ?? null, params: params ?? {} };
  return createHash('sha256').update(JSON.stringify(canonicalize(payload))).digest('hex');
}

/**
 * Volatile restart-observation fields: refreshed from persisted preflight
 * evidence on every attempt, so a retry carrying newer observations for the
 * SAME action/target must still match the stored ledger row. Every other
 * param difference (`target_tag`, `target_nodes`, `scope`, `service`,
 * `max_bytes`, ...) fails the identity check.
 */
const VOLATILE_IDEMPOTENCY_PARAM_KEYS = new Set(['offline_seconds', 'consecutive_probe_failures']);

function stripVolatileIdempotencyParams(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (VOLATILE_IDEMPOTENCY_PARAM_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function canonicalParamsHash(params: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(params))).digest('hex');
}

interface OpsLedgerIdentity {
  actionKind: string;
  targetNodeId: string | null;
  params: Record<string, unknown>;
}

/**
 * An idempotency key must name ONE action identity. Without this check a
 * caller could reuse `idempotency_scope` + `step_key` for a different
 * action/target/params and either get a false `deduplicated: true` for a
 * succeeded row, or reopen a failed row of action A and execute action B
 * under A's `action_kind`/`params_json` columns (audit corruption).
 */
function assertLedgerIdentityMatches(
  ledger: OpsLedgerIdentity,
  actionKind: string,
  targetNodeId: string | null,
  params: Record<string, unknown> | undefined,
): void {
  const sameAction = ledger.actionKind === actionKind;
  const sameTarget = ledger.targetNodeId === (targetNodeId ?? null);
  const sameParams =
    canonicalParamsHash(stripVolatileIdempotencyParams(ledger.params ?? {})) ===
    canonicalParamsHash(stripVolatileIdempotencyParams(params ?? {}));
  if (!sameAction || !sameTarget || !sameParams) {
    throw new PolicyViolationError(
      'ops_idempotency_mismatch',
      'Idempotency key already used for a different action or parameters',
    );
  }
}

function safeFinishLedger(
  host: OpsServiceHost,
  ledgerId: string,
  status: 'succeeded' | 'failed' | 'blocked',
  result: Record<string, unknown>,
  verification: Record<string, unknown> | null,
): void {
  try {
    host.stateStore.opsFinishLedger(ledgerId, status, result, verification);
  } catch {
    // A ledger write failure must never mask the original execution outcome.
  }
}

/**
 * Refreshes the circuit row from trailing terminal ledger rows. `blocked`
 * policy refusals never reach this path (they finish as `blocked`, which
 * `opsListRecentTerminalByAction` excludes), so only real execution failures
 * trip the breaker. A verified success clears it (`openUntil: null`).
 */
function updateCircuitFromTrailing(
  host: OpsServiceHost,
  config: OpsAutonomyConfig,
  actionKind: string,
): void {
  const nowMs = Date.now();
  const windowMs = config.circuit_breaker.window_minutes * 60_000;
  const rows = host.stateStore.opsListRecentTerminalByAction(
    actionKind,
    new Date(nowMs - windowMs).toISOString(),
    50,
  );
  const failures = computeTrailingFailures(rows, windowMs, nowMs);
  const openUntil =
    failures >= config.circuit_breaker.max_consecutive_failures
      ? new Date(nowMs + config.circuit_breaker.open_minutes * 60_000).toISOString()
      : null;
  host.stateStore.opsUpsertCircuit(actionKind, openUntil, failures);
}

/**
 * Effective params recorded in the ledger. For restarts, persisted preflight
 * evidence (`ops-preflight-state.json`) is authoritative over caller-supplied
 * numbers so a caller cannot spoof anomaly thresholds.
 */
function buildEffectiveParams(
  host: OpsServiceHost,
  actionKind: string,
  targetNodeId: string | null,
  params: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const effective: Record<string, unknown> = { ...(params ?? {}) };
  if (actionKind === RESTART_KIND && targetNodeId) {
    const failure = readOpsPreflightNodeFailures(host)[targetNodeId];
    if (failure && failure.count > 0) {
      effective['consecutive_probe_failures'] = failure.count;
      effective['offline_seconds'] = Math.max(0, Math.floor((Date.now() - failure.since_ms) / 1000));
    }
  }
  return effective;
}

function positiveInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.floor(value);
  if (rounded < min || rounded > max) return undefined;
  return rounded;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

interface ActionOutcome {
  result: Record<string, unknown>;
  verification: Record<string, unknown>;
  verified: boolean;
}

async function runHygieneTempCleanup(
  host: OpsServiceHost,
  config: OpsAutonomyConfig,
  params: Record<string, unknown>,
): Promise<ActionOutcome> {
  const cfg = config.actions.hygiene_temp_cleanup;
  const tmpDir = host.getTmpDir?.() ?? os.tmpdir();
  const deps = { tmpDir, workspacesDir: host.getWorkspacesDir(), activeRunIds: host.listActiveRunIds() };
  const maxAgeMs = cfg.min_age_hours * 3600_000;
  // Clamp caller overrides to the configured per-run caps: `auto` policy was
  // vetted against `config.actions.*`, so execution may never exceed it.
  const maxItems = Math.min(
    positiveInt(params['max_items'], 1, 50) ?? cfg.max_items_per_run,
    cfg.max_items_per_run,
  );
  const maxBytes = Math.min(
    positiveNumber(params['max_bytes']) ?? cfg.max_bytes_per_run,
    cfg.max_bytes_per_run,
  );
  const planOptions = { maxAgeMs, maxItems, maxBytes };
  const prePlan = await planSandboxQuarantineCleanup(deps, planOptions);
  const quarantineRootDir = path.join(tmpDir, 'kestreldock-hygiene-quarantine');
  const applied = await applySandboxQuarantineCleanup(deps, {
    candidates: prePlan.candidates.map((c) => ({ location: c.location, name: c.name })),
    quarantineRootDir,
    minAgeMs: maxAgeMs,
  });
  const postPlan = await planSandboxQuarantineCleanup(deps, planOptions);
  // Verified when at least one candidate was quarantined, or the pre-plan was
  // already empty (verified no-op). Races that skip every candidate fail loud.
  const verified = applied.movedCount >= 1 || (prePlan.temp_items === 0 && applied.skippedNames.length === 0);
  return {
    result: {
      pre_items: prePlan.temp_items,
      pre_bytes: prePlan.temp_bytes,
      moved_count: applied.movedCount,
      moved_bytes: applied.movedBytes,
      skipped: applied.skippedNames,
      warnings: applied.warnings,
      job_dir: applied.jobDir,
      manifest_path: applied.manifestPath,
      quarantine_root: quarantineRootDir,
      post_items: postPlan.temp_items,
      post_bytes: postPlan.temp_bytes,
    },
    verification: { moved_count: applied.movedCount, pre_items: prePlan.temp_items, post_items: postPlan.temp_items },
    verified,
  };
}

async function runRetentionQuarantineApply(
  host: OpsServiceHost,
  config: OpsAutonomyConfig,
  params: Record<string, unknown>,
): Promise<ActionOutcome> {
  const retentionCfg = config.actions.retention_quarantine_apply;
  const maxBytes = Math.min(
    positiveNumber(params['max_bytes']) ?? retentionCfg.max_bytes_per_run,
    retentionCfg.max_bytes_per_run,
  );
  const prePlan: any = await host.runLifecyclePlan();
  const applied: any = await host.runLifecycleApplyBounded({ maxBytes });
  const postPlan: any = await host.runLifecyclePlan();
  const failures = Array.isArray(applied?.failures) ? applied.failures : [];
  const movedCount = Number(applied?.movedCount ?? 0);
  const preBytes = Number(prePlan?.candidateBytes ?? 0);
  const postBytes = Number(postPlan?.candidateBytes ?? 0);
  const verified = failures.length === 0 && (movedCount === 0 || postBytes < preBytes);
  return {
    result: {
      pre_candidate_bytes: preBytes,
      post_candidate_bytes: postBytes,
      moved_count: movedCount,
      moved_bytes: Number(applied?.movedBytes ?? 0),
      failures,
      job_id: applied?.jobId ?? null,
    },
    verification: { moved_count: movedCount, failure_count: failures.length },
    verified,
  };
}

async function runRestartManagedNode(
  host: OpsServiceHost,
  targetNodeId: string | null,
  ledgerId: string,
): Promise<ActionOutcome> {
  if (!targetNodeId) throw new Error('target_node_id is required for restart_managed_node_service');
  let restart: Record<string, unknown>;
  try {
    restart = await host.nodeFederation.restartNode(targetNodeId, {
      reason: 'ops-assistant remediation ' + ledgerId,
      timeoutMs: 12_000,
      waitForOnline: true,
      waitTimeoutMs: 90_000,
    });
  } catch (err) {
    if (err instanceof PolicyViolationError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/aborted|abort|timeout|timed out|fetch failed|ECONNREFUSED|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT/i.test(msg)) {
      const reason = /^This operation was aborted$/i.test(msg.trim())
        ? 'HTTP 请求超时未收到目标响应（底层连接被中止）'
        : msg;
      throw new PolicyViolationError(
        'restart_node_unreachable',
        `向目标节点 '${targetNodeId}' 投递 HTTP 自愈重启请求失败（目标当前离线或网络不可达，其 /ops/restart 接口无法送达）：${reason}。HTTP 重启接口由目标进程自身提供，请先恢复目标机器电源/休眠状态与网络/Tailscale 在线后重试。`,
      );
    }
    throw err;
  }
  let postProbe: Record<string, unknown> | null = null;
  try {
    postProbe = await host.nodeFederation.probeNode(targetNodeId, { forceRefresh: true, timeoutMs: 4000 });
  } catch {
    postProbe = null;
  }
  const postOnline = postProbe?.['online'] === true;
  return {
    result: {
      restart_ok: restart?.['ok'] !== false,
      online_after_restart: restart?.['online_after_restart'] ?? null,
      latency_ms: restart?.['latency_ms'] ?? null,
      post_probe_online: postOnline,
    },
    verification: { post_probe_online: postOnline, wait_for_online: true },
    verified: postOnline,
  };
}

async function runHubCacheWarm(host: OpsServiceHost, params: Record<string, unknown>): Promise<ActionOutcome> {
  let tag = typeof params['target_tag'] === 'string' && params['target_tag'].trim() ? params['target_tag'].trim() : null;
  if (!tag) {
    const audit = await host.auditReleaseCache();
    tag = typeof audit?.['latest_tag'] === 'string' && audit['latest_tag'] ? audit['latest_tag'] : null;
  }
  if (!tag) throw new Error('hub_cache_warm requires target_tag (no latest release tag known)');
  const res: any = await host.warmReleaseCache(tag);
  const cached = res?.cached === true;
  // Fail closed: only an explicit true counts as checksum-valid.
  const sha256Valid = res?.sha256Valid === true;
  return {
    result: { tag, cached, sha256_valid: sha256Valid },
    verification: { tag, cached, sha256_valid: sha256Valid },
    verified: cached && sha256Valid,
  };
}

async function runReleaseRollout(host: OpsServiceHost, params: Record<string, unknown>): Promise<ActionOutcome> {
  const res = await host.executeReleaseRollout(params);
  return {
    result: res.result ?? {},
    verification: res.verification ?? {},
    verified: res.verified === true,
  };
}

const HUB_SERVICE_UNITS = new Set(['kdk-serve.service', 'kdk-web.service']);

async function runHubServiceRestart(host: OpsServiceHost, params: Record<string, unknown>): Promise<ActionOutcome> {
  const service = params['service'];
  if (typeof service !== 'string' || !HUB_SERVICE_UNITS.has(service)) {
    throw new RangeError(`invalid hub service unit '${String(service)}'`);
  }
  const res = await host.executeHubServiceRestart({ service: service as 'kdk-serve.service' | 'kdk-web.service' });
  return {
    result: res.result ?? { service },
    verification: res.verification ?? {},
    verified: res.verified === true,
  };
}

async function runSetRoleConcurrencyLimit(
  host: OpsServiceHost,
  params: Record<string, unknown>,
): Promise<ActionOutcome> {
  const res = await host.setRoleConcurrencyLimit(params);
  return {
    result: res.result ?? {},
    verification: res.verification ?? {},
    verified: res.verified === true,
  };
}

async function executeAction(
  host: OpsServiceHost,
  config: OpsAutonomyConfig,
  actionKind: string,
  targetNodeId: string | null,
  effectiveParams: Record<string, unknown>,
  ledgerId: string,
): Promise<ActionOutcome> {
  switch (actionKind) {
    case 'hygiene_temp_cleanup':
      return runHygieneTempCleanup(host, config, effectiveParams);
    case 'retention_quarantine_apply':
      return runRetentionQuarantineApply(host, config, effectiveParams);
    case RESTART_KIND:
      return runRestartManagedNode(host, targetNodeId, ledgerId);
    case 'hub_cache_warm':
      return runHubCacheWarm(host, effectiveParams);
    case 'release_rollout':
      return runReleaseRollout(host, effectiveParams);
    case 'hub_service_restart':
      return runHubServiceRestart(host, effectiveParams);
    case 'set_role_concurrency_limit':
      return runSetRoleConcurrencyLimit(host, effectiveParams);
    default:
      throw new Error(`unsupported action_kind '${actionKind}'`);
  }
}

/**
 * Shared remediation executor: idempotent ledger CAS + live policy + approval
 * verification + anti-flap precheck + action dispatch + postcheck + circuit
 * maintenance. THROWS on every non-executed or unverified outcome (loud
 * failure contract); only success or verified idempotent dedup resolves.
 */
export async function executeOpsRemediateCore(
  host: OpsServiceHost,
  req: OpsExecuteRequest,
  opts: OpsExecuteOptions,
): Promise<Record<string, unknown>> {
  if (typeof req.step_key !== 'string' || !STEP_KEY_RE.test(req.step_key)) {
    throw new RangeError('step_key must be 1-64 chars matching [a-zA-Z0-9_-]');
  }
  const actionKind = req.action_kind;
  const targetNodeId = req.target_node_id ?? null;
  const parentScope = req.idempotency_scope ?? opts.localParentRunId ?? opts.localTaskRunId;
  const idempotencyKey = createHash('sha256').update(`${parentScope}:${req.step_key}`).digest('hex');
  const workflowRunId = req.workflow_run_id ?? opts.localParentRunId ?? null;
  const { config } = loadHostOpsAutonomyConfig(host);
  const store = host.stateStore;

  let ledger = store.opsGetLedgerByIdempotencyKey(idempotencyKey);
  if (ledger) {
    // Identity first, before any dedup return / reopen / in-progress throw,
    // and with zero side effects: a mismatched key must never reopen or
    // modify the stored row.
    assertLedgerIdentityMatches(ledger, actionKind, targetNodeId, req.params);
    if (ledger.status === 'succeeded' && ledger.verification?.['verified'] === true) {
      return {
        executed: false,
        deduplicated: true,
        action_kind: ledger.actionKind,
        decision: ledger.decision,
        verified: true,
        result: ledger.result ?? {},
        verification: ledger.verification,
        ledger_id: ledger.ledgerId,
      };
    }
    if (ledger.status === 'executing') throw new Error('ops_remediate_in_progress');
    if (ledger.status === 'pending_decision' || ledger.status === 'awaiting_approval') {
      // require_approval rows stay pending after a loud refusal so a retry
      // carrying valid approval can CAS forward; anything else in-flight is
      // a concurrent duplicate.
      if (ledger.decision !== 'require_approval') throw new Error('ops_remediate_in_progress');
    }
    if (ledger.status === 'failed' || ledger.status === 'blocked') {
      store.opsReopenFailedLedger(ledger.ledgerId);
      ledger = store.opsGetLedger(ledger.ledgerId);
    }
  }

  const effectiveParams = buildEffectiveParams(host, actionKind, targetNodeId, req.params);
  const preview = await evaluateOpsActionPreview(host, {
    action_kind: actionKind,
    target_node_id: targetNodeId ?? undefined,
    params: effectiveParams,
  });

  let ledgerId: string;
  if (ledger) {
    ledgerId = ledger.ledgerId;
  } else {
    ledgerId = randomUUID();
    store.opsInsertLedger({
      ledgerId,
      idempotencyKey,
      actionKind,
      targetNodeId,
      decision: preview.decision,
      status: 'pending_decision',
      reasons: preview.reasons,
      params: effectiveParams,
      result: null,
      verification: null,
      workflowRunId,
      approvalNodeId: req.approval_node_id ?? null,
      initiator: 'workflow',
      actor: 'ops-autonomy',
      startedAt: null,
      finishedAt: null,
    });
  }

  if (preview.decision === 'blocked') {
    safeFinishLedger(host, ledgerId, 'blocked', { reasons: preview.reasons }, null);
    throw new PolicyViolationError(
      'ops_action_blocked',
      preview.reasons.join(', ') || 'ops_action_blocked',
      preview.reasons,
    );
  }

  let approverId: string | null = null;
  if (preview.decision === 'require_approval') {
    const expectedHash = computeOpsActionHash(actionKind, targetNodeId ?? undefined, req.params);
    let valid = false;
    const envelope = req.human_approval;
    if (
      envelope &&
      typeof envelope.action_hash === 'string' &&
      envelope.action_hash === expectedHash &&
      typeof envelope.approver_id === 'string' &&
      envelope.approver_id.trim().length > 0
    ) {
      valid = true;
      approverId = envelope.approver_id.trim();
    } else if (workflowRunId && req.approval_node_id) {
      const stage = resolveApprovalStageState(host, workflowRunId, req.approval_node_id);
      if (stage && stage.status === 'succeeded' && stage.approvalStatus === 'approved') {
        valid = true;
        approverId = stage.approverId ?? null;
        // Approval→target binding: a restart approval is only usable for the
        // exact node the human reviewed (fail closed when the stage carries
        // no target binding, e.g. a custom workflow without the mapping).
        if (actionKind === RESTART_KIND && targetNodeId) {
          const approvedTarget = stage.reviewInputs?.['target_node_id'];
          if (approvedTarget !== targetNodeId) {
            throw new PolicyViolationError(
              'ops_approval_scope_mismatch',
              `restart target '${targetNodeId}' is not covered by the approved review inputs of stage '${req.approval_node_id}'`,
            );
          }
        }
        // P44 W4: a remaining-scope (params.scope === 'nodes') release rollout
        // must be covered by the approving stage's persisted review inputs —
        // every executed target node has to appear in the approved
        // `target_nodes` list (approve_phase1 carries the after-canary
        // remaining set, approve_remaining the manual-mode remaining set).
        // The phase1 scope ('all') check stays a plain stage-approval check.
        if (actionKind === 'release_rollout' && effectiveParams['scope'] === 'nodes') {
          const requestedTargets = Array.isArray(effectiveParams['target_nodes'])
            ? effectiveParams['target_nodes'].filter(
                (id): id is string => typeof id === 'string' && id.trim().length > 0,
              )
            : [];
          const approvedTargets = stage.reviewInputs?.['target_nodes'];
          const covered =
            requestedTargets.length > 0
            && Array.isArray(approvedTargets)
            && requestedTargets.every((id) => (approvedTargets as unknown[]).includes(id));
          if (!covered) {
            throw new PolicyViolationError(
              'ops_approval_scope_mismatch',
              `release_rollout scope 'nodes' targets (${requestedTargets.join(', ') || 'none'}) are not covered by the ` +
                `approved review inputs of stage '${req.approval_node_id}'`,
            );
          }
        }
      }
    }
    if (!valid) {
      // Zero side effects: the row stays `pending_decision` with decision
      // `require_approval` so the audit trail shows the refusal and a later
      // call carrying valid approval can claim the same row.
      throw new PolicyViolationError(
        'ops_approval_required',
        `action '${actionKind}' requires approval (reasons: ${preview.reasons.join(', ')})`,
        preview.reasons,
      );
    }
  }

  // Anti-flap precheck: never restart a node that recovered while waiting for
  // approval. Runs immediately before the execution claim.
  if (actionKind === RESTART_KIND && targetNodeId) {
    let fresh: Record<string, unknown> | null = null;
    try {
      fresh = await host.nodeFederation.probeNode(targetNodeId, { forceRefresh: true, timeoutMs: 4000 });
    } catch {
      fresh = null;
    }
    if (fresh && fresh['online'] === true) {
      safeFinishLedger(
        host,
        ledgerId,
        'failed',
        { error: 'ops_restart_aborted_target_healthy' },
        { verified: false, approver: approverId },
      );
      updateCircuitFromTrailing(host, config, actionKind);
      throw new Error('ops_restart_aborted_target_healthy');
    }
  }

  if (!store.opsClaimLedgerForExecution(ledgerId)) {
    throw new Error('ops_remediate_claim_conflict');
  }

  let result: Record<string, unknown> = {};
  let verification: Record<string, unknown> = { approver: approverId };
  let verified = false;
  try {
    const outcome = await executeAction(host, config, actionKind, targetNodeId, effectiveParams, ledgerId);
    result = outcome.result;
    verification = { ...outcome.verification, approver: approverId };
    verified = outcome.verified;
  } catch (err) {
    const message = redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 500);
    safeFinishLedger(
      host,
      ledgerId,
      'failed',
      { ...result, error: message },
      { ...verification, verified: false },
    );
    updateCircuitFromTrailing(host, config, actionKind);
    throw err;
  }

  if (!verified) {
    safeFinishLedger(host, ledgerId, 'failed', result, { ...verification, verified: false });
    updateCircuitFromTrailing(host, config, actionKind);
    throw new Error('ops_postcheck_failed');
  }

  const finalVerification = { ...verification, verified: true };
  safeFinishLedger(host, ledgerId, 'succeeded', result, finalVerification);
  updateCircuitFromTrailing(host, config, actionKind);
  return {
    executed: true,
    action_kind: actionKind,
    decision: preview.decision === 'auto' ? 'auto' : 'human_approved',
    verified: true,
    result,
    verification: finalVerification,
    ledger_id: ledgerId,
  };
}
