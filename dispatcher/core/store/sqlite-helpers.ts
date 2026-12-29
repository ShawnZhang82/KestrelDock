import type { DatabaseSync } from 'node:sqlite';
import type {
  AgentExecutionCheckpointRecord,
  PersistedAgentLocalPlanRecord,
  PersistedRecoveryPlanRecord,
  PersistedTaskContractRecord,
  PersistedVerificationResultRecord,
} from '../execution-fabric-hook.js';
import { redactSensitiveJson, redactSensitiveText } from '../secret-hygiene.js';
import type {
  ApprovalStatus,
  TaskAuditContext,
  TaskRecord,
  TaskStatus,
} from '../types.js';

const SAFE_SAVEPOINT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function normalizeLimit(value: unknown, fallback: number, max: number, min = 1): number {
  const fb = Number.isFinite(fallback) ? Math.floor(fallback) : min;
  const safeFallback = Math.min(max, Math.max(min, fb));
  const num = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN);
  if (!Number.isFinite(num)) return safeFallback;
  return Math.min(max, Math.max(min, Math.floor(num)));
}

export function normalizeOffset(value: unknown, fallback = 0, max = Number.MAX_SAFE_INTEGER): number {
  const num = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN);
  if (!Number.isFinite(num)) return Math.min(max, Math.max(0, Math.floor(fallback)));
  return Math.min(max, Math.max(0, Math.floor(num)));
}

/**
 * Execute `fn` inside a `BEGIN IMMEDIATE ... COMMIT` SQLite transaction,
 * rolling back automatically on error.
 */
export function withImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* transaction may already be rolled back */
    }
    throw error;
  }
}

/**
 * Execute `fn` inside a named SQLite `SAVEPOINT` so write operations remain
 * atomic both standalone and when composed inside an outer transaction.
 */
export function withSavepoint<T>(db: DatabaseSync, savepointName: string, fn: () => T): T {
  if (!SAFE_SAVEPOINT_NAME.test(savepointName)) {
    throw new Error(`Invalid SQLite savepoint name: ${savepointName}`);
  }
  db.exec(`SAVEPOINT ${savepointName}`);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${savepointName}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
    } catch {
      /* savepoint may already be rolled back */
    }
    try {
      db.exec(`RELEASE SAVEPOINT ${savepointName}`);
    } catch {
      /* savepoint may already be released */
    }
    throw error;
  }
}

export interface RawTaskRow {
  run_id: string;
  batch_id: string | null;
  role: string;
  status: string;
  task: string;
  request_json: string;
  affinity_key: string;
  priority: number;
  attempts: number;
  max_retries: number;
  timeout_seconds: number;
  pid: number | null;
  pgid: number | null;
  worktree_path: string | null;
  source_workspace: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
  summary: string | null;
  result_json: string | null;
  error_code: string | null;
  error_message: string | null;
  audit_json: string | null;
  audit_context_json: string | null;
  audit_dedupe_key: string | null;
  metrics_json: string | null;
  artifacts_json: string | null;
  approval_status: string | null;
  approval_note: string | null;
  approved_at: string | null;
  review_run_id: string | null;
  task_contract_json: string | null;
  agent_checkpoint_json: string | null;
  agent_plan_json: string | null;
  verification_result_json: string | null;
  recovery_plan_json: string | null;
}

export function getAuditDedupeKey(context: TaskAuditContext): string {
  return JSON.stringify([
    context.initiator,
    context.initiatorId ?? '',
    context.correlationId,
  ]);
}

export function mapTaskRow(row: RawTaskRow): TaskRecord {
  return {
    runId: row.run_id,
    batchId: row.batch_id,
    role: row.role,
    status: row.status as TaskStatus,
    task: redactSensitiveText(row.task),
    requestJson: redactSensitiveJson(row.request_json),
    affinityKey: row.affinity_key,
    priority: row.priority,
    attempts: row.attempts,
    maxRetries: row.max_retries,
    timeoutSeconds: row.timeout_seconds,
    pid: row.pid,
    pgid: row.pgid,
    worktreePath: row.worktree_path,
    sourceWorkspace: row.source_workspace,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
    summary: row.summary ? redactSensitiveText(row.summary) : null,
    resultJson: row.result_json ? redactSensitiveJson(row.result_json) : null,
    errorCode: row.error_code,
    errorMessage: row.error_message ? redactSensitiveText(row.error_message) : null,
    auditJson: row.audit_json ? redactSensitiveJson(row.audit_json) : null,
    auditContext: row.audit_context_json
      ? (JSON.parse(redactSensitiveJson(row.audit_context_json)) as TaskAuditContext)
      : null,
    metricsJson: row.metrics_json,
    artifactsJson: row.artifacts_json ? redactSensitiveJson(row.artifacts_json) : null,
    approvalStatus: (row.approval_status as ApprovalStatus | null) ?? null,
    approvalNote: row.approval_note ? redactSensitiveText(row.approval_note) : null,
    approvedAt: row.approved_at ?? null,
    reviewRunId: row.review_run_id ?? null,
    taskContract: row.task_contract_json
      ? (JSON.parse(redactSensitiveJson(row.task_contract_json)) as PersistedTaskContractRecord)
      : null,
    agentCheckpoint: row.agent_checkpoint_json
      ? (JSON.parse(redactSensitiveJson(row.agent_checkpoint_json)) as AgentExecutionCheckpointRecord)
      : null,
    agentPlan: row.agent_plan_json
      ? (JSON.parse(redactSensitiveJson(row.agent_plan_json)) as PersistedAgentLocalPlanRecord)
      : null,
    verificationResult: row.verification_result_json
      ? (JSON.parse(redactSensitiveJson(row.verification_result_json)) as PersistedVerificationResultRecord)
      : null,
    recoveryPlan: row.recovery_plan_json
      ? (JSON.parse(redactSensitiveJson(row.recovery_plan_json)) as PersistedRecoveryPlanRecord)
      : null,
  };
}
