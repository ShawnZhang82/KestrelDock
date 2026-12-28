import type { DatabaseSync } from 'node:sqlite';
import { redactSensitiveJson, redactSensitiveText } from '../secret-hygiene.js';

export type OpsLedgerDecision = 'auto' | 'require_approval' | 'blocked';
export type OpsLedgerStatus =
  | 'pending_decision'
  | 'awaiting_approval'
  | 'executing'
  | 'succeeded'
  | 'failed'
  | 'blocked';

export interface OpsLedgerRecord {
  ledgerId: string;
  idempotencyKey: string;
  actionKind: string;
  targetNodeId: string | null;
  decision: OpsLedgerDecision;
  status: OpsLedgerStatus;
  reasons: string[];
  params: Record<string, unknown>;
  result: Record<string, unknown> | null;
  verification: Record<string, unknown> | null;
  workflowRunId: string | null;
  approvalNodeId: string | null;
  initiator: string;
  actor: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface OpsCircuitState {
  openUntil: string | null;
  consecutiveFailures: number;
}

const VALID_DECISIONS = new Set<OpsLedgerDecision>(['auto', 'require_approval', 'blocked']);
const VALID_STATUSES = new Set<OpsLedgerStatus>([
  'pending_decision',
  'awaiting_approval',
  'executing',
  'succeeded',
  'failed',
  'blocked',
]);

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeReasons(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => String(entry)).filter((entry) => entry.length > 0);
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return 50;
  return Math.max(1, Math.min(200, Math.round(limit)));
}

export class OpsAutonomyRepository {
  constructor(private readonly db: DatabaseSync) {}

  private mapRow(row: Record<string, unknown>): OpsLedgerRecord {
    const decisionRaw = String(row['decision'] ?? '') as OpsLedgerDecision;
    const statusRaw = String(row['status'] ?? '') as OpsLedgerStatus;
    let reasons: string[] = [];
    try {
      reasons = normalizeReasons(JSON.parse(String(row['reasons_json'] ?? '[]')));
    } catch {
      reasons = [];
    }
    return {
      ledgerId: String(row['ledger_id']),
      idempotencyKey: String(row['idempotency_key']),
      actionKind: String(row['action_kind']),
      targetNodeId: typeof row['target_node_id'] === 'string' && row['target_node_id'] ? row['target_node_id'] : null,
      decision: VALID_DECISIONS.has(decisionRaw) ? decisionRaw : 'blocked',
      status: VALID_STATUSES.has(statusRaw) ? statusRaw : 'pending_decision',
      reasons,
      params: parseJsonObject(row['params_json']) ?? {},
      result: parseJsonObject(row['result_json']),
      verification: parseJsonObject(row['verification_json']),
      workflowRunId: typeof row['workflow_run_id'] === 'string' && row['workflow_run_id'] ? row['workflow_run_id'] : null,
      approvalNodeId: typeof row['approval_node_id'] === 'string' && row['approval_node_id'] ? row['approval_node_id'] : null,
      initiator: String(row['initiator'] ?? ''),
      actor: String(row['actor'] ?? ''),
      createdAt: String(row['created_at'] ?? ''),
      startedAt: typeof row['started_at'] === 'string' && row['started_at'] ? row['started_at'] : null,
      finishedAt: typeof row['finished_at'] === 'string' && row['finished_at'] ? row['finished_at'] : null,
    };
  }

  public getLedgerByIdempotencyKey(key: string): OpsLedgerRecord | null {
    const row = this.db.prepare('SELECT * FROM ops_autonomy_ledger WHERE idempotency_key = ?').get(key) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRow(row) : null;
  }

  public insertLedger(rec: Omit<OpsLedgerRecord, 'createdAt'> & { createdAt?: string }): void {
    const ledgerId = rec.ledgerId.trim();
    const idempotencyKey = rec.idempotencyKey.trim();
    if (!ledgerId || !idempotencyKey || !rec.actionKind.trim() || !rec.initiator.trim() || !rec.actor.trim()) {
      throw new Error('ledgerId, idempotencyKey, actionKind, initiator and actor are required');
    }
    const createdAt = rec.createdAt ?? new Date().toISOString();
    const reasons = redactSensitiveJson(JSON.stringify(normalizeReasons(rec.reasons)));
    const params = redactSensitiveJson(JSON.stringify(rec.params ?? {}));
    this.db
      .prepare(
        `INSERT INTO ops_autonomy_ledger (
          ledger_id, idempotency_key, action_kind, target_node_id, decision, status,
          reasons_json, params_json, result_json, verification_json,
          workflow_run_id, approval_node_id, initiator, actor,
          created_at, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        ledgerId,
        idempotencyKey,
        rec.actionKind.trim(),
        rec.targetNodeId?.trim() || null,
        rec.decision,
        rec.status,
        reasons,
        params,
        rec.workflowRunId?.trim() || null,
        rec.approvalNodeId?.trim() || null,
        rec.initiator.trim(),
        redactSensitiveText(String(rec.actor)).slice(0, 500),
        createdAt,
      );
  }

  public getLedger(ledgerId: string): OpsLedgerRecord | null {
    const row = this.db.prepare('SELECT * FROM ops_autonomy_ledger WHERE ledger_id = ?').get(ledgerId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRow(row) : null;
  }

  public claimLedgerForExecution(ledgerId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE ops_autonomy_ledger
         SET status = 'executing', started_at = ?
         WHERE ledger_id = ? AND status IN ('pending_decision', 'awaiting_approval')`,
      )
      .run(new Date().toISOString(), ledgerId);
    return Number(res.changes ?? 0) === 1;
  }

  public finishLedger(
    ledgerId: string,
    status: 'succeeded' | 'failed' | 'blocked',
    resultJson: unknown,
    verificationJson: unknown,
  ): void {
    const result = resultJson === null || resultJson === undefined
      ? null
      : redactSensitiveJson(JSON.stringify(resultJson));
    const verification = verificationJson === null || verificationJson === undefined
      ? null
      : redactSensitiveJson(JSON.stringify(verificationJson));
    this.db
      .prepare(
        `UPDATE ops_autonomy_ledger
         SET status = ?, result_json = ?, verification_json = ?, finished_at = ?
         WHERE ledger_id = ?`,
      )
      .run(status, result, verification, new Date().toISOString(), ledgerId);
  }

  /**
   * Reaps `executing` rows whose start (or, when the claim never recorded a
   * start, whose creation) predates `olderThanIso` — e.g. a process crash
   * between claim and finish. The row is failed with an explicit reaped
   * marker so a retry with the same idempotency key can reopen and re-claim
   * it instead of hitting `ops_remediate_in_progress` forever. Only ever
   * touches `executing` rows: pending/awaiting/terminal rows are never
   * modified. Returns the number of rows reaped.
   */
  public reapStaleExecutingLedger(olderThanIso: string, nowIso?: string): number {
    const finishedAt = nowIso ?? new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE ops_autonomy_ledger
         SET status = 'failed', finished_at = ?, result_json = ?, verification_json = ?
         WHERE status = 'executing' AND COALESCE(started_at, created_at) < ?`,
      )
      .run(
        finishedAt,
        JSON.stringify({ error: 'ops_stale_executing_reaped' }),
        JSON.stringify({ verified: false, reaped: true }),
        olderThanIso,
      );
    return Number(res.changes ?? 0);
  }

  public reopenFailedLedger(ledgerId: string): void {
    this.db
      .prepare(
        `UPDATE ops_autonomy_ledger
         SET status = 'pending_decision', started_at = NULL, finished_at = NULL,
             result_json = NULL, verification_json = NULL
         WHERE ledger_id = ? AND status IN ('failed', 'blocked')`,
      )
      .run(ledgerId);
  }

  public listRecentLedger(limit: number, actionKind?: string): OpsLedgerRecord[] {
    const clamped = clampLimit(limit);
    const rows = actionKind !== undefined
      ? this.db
          .prepare(
            `SELECT * FROM ops_autonomy_ledger WHERE action_kind = ?
             ORDER BY created_at DESC, rowid DESC LIMIT ?`,
          )
          .all(actionKind, clamped)
      : this.db
          .prepare('SELECT * FROM ops_autonomy_ledger ORDER BY created_at DESC, rowid DESC LIMIT ?')
          .all(clamped);
    return (rows as Array<Record<string, unknown>>).map((r) => this.mapRow(r));
  }

  public listRecentTerminalByAction(
    actionKind: string,
    sinceIso: string,
    limit: number,
  ): Array<{ status: 'succeeded' | 'failed'; finishedAt: string | null }> {
    const rows = this.db
      .prepare(
        `SELECT status, finished_at FROM ops_autonomy_ledger
         WHERE action_kind = ? AND status IN ('succeeded', 'failed') AND finished_at >= ?
         ORDER BY finished_at DESC, rowid DESC LIMIT ?`,
      )
      .all(actionKind, sinceIso, clampLimit(limit)) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      status: row['status'] === 'failed' ? 'failed' : 'succeeded',
      finishedAt: typeof row['finished_at'] === 'string' ? row['finished_at'] : null,
    }));
  }

  public countAutoAttemptsSince(actionKind: string, targetNodeId: string, sinceIso: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS attempts FROM ops_autonomy_ledger
         WHERE action_kind = ? AND target_node_id = ? AND decision = 'auto'
           AND status IN ('executing', 'succeeded', 'failed')
           AND created_at >= ?`,
      )
      .get(actionKind, targetNodeId, sinceIso) as { attempts: number } | undefined;
    return Number(row?.attempts ?? 0);
  }

  public getCircuit(actionKind: string): OpsCircuitState | null {
    const row = this.db
      .prepare('SELECT open_until, consecutive_failures FROM ops_autonomy_circuit WHERE action_kind = ?')
      .get(actionKind) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      openUntil: typeof row['open_until'] === 'string' && row['open_until'] ? row['open_until'] : null,
      consecutiveFailures: Number(row['consecutive_failures'] ?? 0),
    };
  }

  public upsertCircuit(actionKind: string, openUntil: string | null, consecutiveFailures: number): void {
    this.db
      .prepare(
        `INSERT INTO ops_autonomy_circuit (action_kind, open_until, consecutive_failures)
         VALUES (?, ?, ?)
         ON CONFLICT(action_kind) DO UPDATE SET
           open_until = excluded.open_until,
           consecutive_failures = excluded.consecutive_failures`,
      )
      .run(actionKind, openUntil, Math.max(0, Math.round(consecutiveFailures)));
  }
}
