import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AgentExecutionCheckpointRecord,
  PersistedAgentLocalPlanRecord,
  PersistedRecoveryPlanRecord,
  PersistedTaskContractRecord,
  PersistedVerificationResultRecord,
  ScopedContextEntryRecord,
} from '../execution-fabric-hook.js';
import { taskMetricsToSamples } from '../metrics.js';
import { normalizeTaskEvent } from '../operations-events.js';
import { redactSensitiveJson, redactSensitiveText, redactSensitiveValue } from '../secret-hygiene.js';
import type {
  ApprovalStatus,
  ArtifactEntry,
  RunAuditRecord,
  TaskAuditContext,
  TaskMetrics,
  TaskRecord,
  TaskStatus,
  WorkspaceProvider,
} from '../types.js';
import type { ArtifactStore } from './artifact-store.js';
import type { MetricsRepository } from './metrics-repository.js';
import type { OperationsRepository } from './operations-repository.js';
import { getAuditDedupeKey, mapTaskRow as mapRow, normalizeLimit, type RawTaskRow } from './sqlite-helpers.js';
import { TERMINAL_TASK_STATUSES } from '../types.js';

export interface CreateTaskInput {
  runId: string;
  batchId: string | null;
  role: string;
  task: string;
  requestJson: string;
  affinityKey: string;
  priority: number;
  auditContext?: TaskAuditContext | null;
  taskContract?: PersistedTaskContractRecord | null;
  maxRetries: number;
  timeoutSeconds: number;
  sourceWorkspace: string;
}

export interface AgentQualityTaskSample {
  runId: string;
  role: string;
  status: TaskStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  attempts: number;
  metricsJson: string | null;
  auditJson: string | null;
  resultJson: string | null;
  approvalStatus: ApprovalStatus | null;
  reviewRunId: string | null;
  routePayloadJson: string | null;
}

export interface AgentQualityTaskSamplePage {
  samples: AgentQualityTaskSample[];
  truncated: boolean;
}

export interface ListTasksFilter {
  batchId?: string;
  role?: string;
  status?: TaskStatus;
  tenantId?: string;
  approvalStatus?: ApprovalStatus;
  limit?: number;
  offset?: number;
}

export interface TaskRepositoryOptions {
  nodeId: string | null;
  artifactStore: ArtifactStore;
  operationsRepo: OperationsRepository;
  metricsRepo: MetricsRepository;
  appendMetricSamples?: (values: readonly unknown[]) => unknown;
}

export class TaskRepository {
  private readonly db: DatabaseSync;
  private readonly nodeId: string | null;
  private readonly artifactStore: ArtifactStore;
  private readonly operationsRepo: OperationsRepository;
  private readonly appendMetricSamplesFn: (values: readonly unknown[]) => unknown;

  constructor(db: DatabaseSync, options: TaskRepositoryOptions) {
    this.db = db;
    this.nodeId = options.nodeId;
    this.artifactStore = options.artifactStore;
    this.operationsRepo = options.operationsRepo;
    this.appendMetricSamplesFn =
      options.appendMetricSamples ?? ((values) => options.metricsRepo.appendMetricSamples(values));
  }

  public createTask(input: CreateTaskInput): TaskRecord {
    const now = new Date().toISOString();
    const { runDir } = this.artifactStore.ensureRunDirs(input.runId);
    const safeTask = redactSensitiveText(input.task);
    const safeRequestJson = redactSensitiveJson(input.requestJson);
    fs.writeFileSync(path.join(runDir, 'request.json'), safeRequestJson, 'utf8');

    const stmt = this.db.prepare(`
      INSERT INTO tasks (
        run_id, batch_id, role, status, task, request_json, audit_context_json, audit_dedupe_key, affinity_key,
        priority, attempts, max_retries, timeout_seconds, source_workspace, task_contract_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      stmt.run(
        input.runId,
        input.batchId,
        input.role,
        safeTask,
        safeRequestJson,
        input.auditContext ? JSON.stringify(input.auditContext) : null,
        input.auditContext ? getAuditDedupeKey(input.auditContext) : null,
        input.affinityKey,
        input.priority,
        input.maxRetries,
        input.timeoutSeconds,
        input.sourceWorkspace,
        input.taskContract ? redactSensitiveJson(JSON.stringify(input.taskContract)) : null,
        now,
        now,
      );

      if (input.taskContract) {
        this.appendEvent(input.runId, 'task_contract_frozen', {
          contractId: input.taskContract.contractId,
          contractHash: input.taskContract.contractHash,
          executionMode: input.taskContract.executionMode,
          placementScope: input.taskContract.placementScope,
          placementStrategy: input.taskContract.placementStrategy,
        }, { mirror: false });
      }

      if (input.auditContext) {
        this.appendEvent(input.runId, 'audit_context_established', {
          correlationId: input.auditContext.correlationId,
          initiator: input.auditContext.initiator,
          initiatorId: input.auditContext.initiatorId,
          originNodeId: input.auditContext.originNodeId,
          parentRunId: input.auditContext.parentRunId,
          ...(input.auditContext.workflowId ? { workflowId: input.auditContext.workflowId } : {}),
          ...(input.auditContext.workflowNodeId ? { workflowNodeId: input.auditContext.workflowNodeId } : {}),
        }, { mirror: false });
      }
      this.appendEvent(input.runId, 'status_changed', {
        from: null,
        to: 'queued',
        role: input.role,
      }, { mirror: false });
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw error;
    }

    try { this.artifactStore.reconcileEventMirrorForRun(input.runId); } catch { /* SQLite is canonical; startup reconciliation retries the mirror. */ }
    const created = this.getTask(input.runId);
    if (!created) throw new Error(`Failed to reload newly created task ${input.runId}`);
    return created;
  }

  public getTask(runId: string): TaskRecord | null {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE run_id = ?')
      .get(runId) as unknown as RawTaskRow | undefined;
    return row ? mapRow(row) : null;
  }

  /** Return the task for the same trusted initiator + correlation tuple, if any. */
  public getTaskByAuditContext(context: TaskAuditContext): TaskRecord | null {
    const dedupeKey = getAuditDedupeKey(context);
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE audit_dedupe_key = ?')
      .get(dedupeKey) as unknown as RawTaskRow | undefined;
    return row ? mapRow(row) : null;
  }

  public listTasks(filter: ListTasksFilter = {}): TaskRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.batchId) {
      clauses.push('batch_id = ?');
      params.push(filter.batchId);
    }
    if (filter.role) {
      clauses.push('role = ?');
      params.push(filter.role);
    }
    if (filter.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.approvalStatus) {
      clauses.push('approval_status = ?');
      params.push(filter.approvalStatus);
    }
    if (filter.tenantId) {
      clauses.push("json_extract(audit_context_json, '$.tenantId') = ?");
      params.push(filter.tenantId);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = normalizeLimit(filter.limit, 50, 1000);
    const offset =
      typeof filter.offset === 'number' && Number.isFinite(filter.offset) && filter.offset > 0
        ? Math.floor(filter.offset)
        : 0;
    params.push(limit);
    const offsetSql = offset > 0 ? ' OFFSET ?' : '';
    if (offset > 0) params.push(offset);

    const rows = this.db
      .prepare(`SELECT * FROM tasks ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?${offsetSql}`)
      .all(...params) as unknown as RawTaskRow[];
    return rows.map(mapRow);
  }

  /** Unbounded by API page limits: run IDs whose sandbox/worktree must never be hygiene-cleaned. */
  public listProtectedSandboxRunIds(): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT run_id FROM tasks
         WHERE status IN ('queued', 'preparing', 'running', 'validating', 'retry_wait')
            OR (status = 'succeeded' AND approval_status = 'pending_approval' AND worktree_path IS NOT NULL AND worktree_path != '')`,
      )
      .all() as unknown as Array<{ run_id: string }>;
    return new Set(rows.map((r) => String(r.run_id)));
  }

  /**
   * Read-only bounded quality samples for tasks with explicit Agent attribution.
   * Metrics/audit/route JSON and Tester-only result JSON are byte-capped before parsing;
   * oversized evidence becomes invalid/unavailable rather than an unbounded memory read.
   * No raw task text or request JSON is selected.
   */
  public listAgentQualitySamples(sinceIso: string, limit = 2000): AgentQualityTaskSamplePage {
    const sinceMs = Date.parse(sinceIso);
    if (!Number.isFinite(sinceMs)) throw new Error('Invalid Agent quality report window start');
    const safeLimit = Math.max(1, Math.min(5000, Math.floor(Number.isFinite(limit) ? limit : 2000)));
    const rows = this.db.prepare(`
      SELECT
        t.run_id,
        t.role,
        t.status,
        t.created_at,
        t.started_at,
        t.finished_at,
        t.attempts,
        substr(t.metrics_json, 1, 16384) AS metrics_json,
        substr(t.audit_json, 1, 32768) AS audit_json,
        CASE WHEN t.role = 'coding/tester' THEN substr(t.result_json, 1, 65536) ELSE NULL END AS result_json,
        t.approval_status,
        t.review_run_id,
        (
          SELECT substr(e.payload_json, 1, 8192) FROM task_events e
          WHERE e.run_id = t.run_id AND e.event_type = 'agent_route_selected'
            AND json_valid(e.payload_json)
            AND json_type(e.payload_json, '$.agentId') = 'text'
            AND json_extract(e.payload_json, '$.agentId') <> ''
          ORDER BY e.id ASC LIMIT 1
        ) AS route_payload_json
      FROM tasks t
      WHERE t.created_at >= ?
        AND EXISTS (
          SELECT 1 FROM task_events e
          WHERE e.run_id = t.run_id AND e.event_type = 'agent_route_selected'
            AND json_valid(e.payload_json)
            AND json_type(e.payload_json, '$.agentId') = 'text'
            AND json_extract(e.payload_json, '$.agentId') <> ''
        )
      ORDER BY t.created_at DESC, t.run_id DESC
      LIMIT ?
    `).all(new Date(sinceMs).toISOString(), safeLimit + 1) as unknown as Array<{
      run_id: string;
      role: string;
      status: string;
      created_at: string;
      started_at: string | null;
      finished_at: string | null;
      attempts: number;
      metrics_json: string | null;
      audit_json: string | null;
      result_json: string | null;
      approval_status: string | null;
      review_run_id: string | null;
      route_payload_json: string | null;
    }>;
    const pageRows = rows.slice(0, safeLimit);
    return {
      truncated: rows.length > safeLimit,
      samples: pageRows.map((row) => ({
        runId: row.run_id,
        role: row.role,
        status: row.status as TaskStatus,
        createdAt: row.created_at,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        attempts: Number(row.attempts),
        metricsJson: row.metrics_json ? redactSensitiveJson(row.metrics_json) : null,
        auditJson: row.audit_json ? redactSensitiveJson(row.audit_json) : null,
        resultJson: row.result_json ? redactSensitiveJson(row.result_json) : null,
        approvalStatus: (row.approval_status as ApprovalStatus | null) ?? null,
        reviewRunId: row.review_run_id,
        routePayloadJson: row.route_payload_json ? redactSensitiveJson(row.route_payload_json) : null,
      })),
    };
  }

  public listAllTasks(): TaskRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks ORDER BY created_at DESC, run_id DESC')
      .all() as unknown as RawTaskRow[];
    return rows.map(mapRow);
  }

  public getEventCount(runId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM task_events WHERE run_id = ?')
      .get(runId) as unknown as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  public countByStatus(): Record<string, number> {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) as cnt FROM tasks GROUP BY status')
      .all() as unknown as Array<{ status: string; cnt: number }>;
    const counts: Record<string, number> = {};
    for (const r of rows) {
      counts[r.status] = Number(r.cnt);
    }
    return counts;
  }

  public transitionStatus(
    runId: string,
    nextStatus: TaskStatus,
    patch: {
      attempts?: number;
      pid?: number | null;
      pgid?: number | null;
      worktreePath?: string | null;
      summary?: string | null;
      result?: Record<string, unknown> | null;
      errorCode?: string | null;
      errorMessage?: string | null;
      audit?: RunAuditRecord | null;
      metrics?: TaskMetrics | null;
      artifacts?: ArtifactEntry[] | null;
    } = {},
  ): TaskRecord | null {
    this.db.exec('BEGIN IMMEDIATE');
    const now = new Date().toISOString();
    try {
    const existing = this.getTask(runId);
    if (!existing) {
      this.db.exec('COMMIT');
      return null;
    }
    const isSameStatusPatch = existing.status === nextStatus;
    if (TERMINAL_TASK_STATUSES.has(existing.status) && nextStatus !== existing.status && nextStatus !== 'queued' && nextStatus !== 'retry_wait') {
      this.db.exec('COMMIT');
      return existing;
    }

    const sets: string[] = ['status = ?', 'updated_at = ?'];
    const params: Array<string | number | null> = [nextStatus, now];

    if (nextStatus === 'preparing' && !existing.startedAt) {
      sets.push('started_at = ?');
      params.push(now);
    }
    if (!isSameStatusPatch && TERMINAL_TASK_STATUSES.has(nextStatus)) {
      sets.push('finished_at = ?');
      params.push(now);
    } else if (!TERMINAL_TASK_STATUSES.has(nextStatus)) {
      sets.push('finished_at = NULL');
    }

    if (patch.attempts !== undefined) {
      sets.push('attempts = ?');
      params.push(patch.attempts);
    }
    if (patch.pid !== undefined) {
      sets.push('pid = ?');
      params.push(patch.pid);
    }
    if (patch.pgid !== undefined) {
      sets.push('pgid = ?');
      params.push(patch.pgid);
    }
    if (patch.worktreePath !== undefined) {
      sets.push('worktree_path = ?');
      params.push(patch.worktreePath);
    }
    if (patch.summary !== undefined) {
      sets.push('summary = ?');
      params.push(patch.summary === null ? null : redactSensitiveText(patch.summary));
    }
    if (patch.result !== undefined) {
      const jsonStr = patch.result ? redactSensitiveJson(JSON.stringify(patch.result, null, 2)) : null;
      sets.push('result_json = ?');
      params.push(jsonStr);
      if (jsonStr) {
        const { runDir } = this.artifactStore.ensureRunDirs(runId);
        fs.writeFileSync(path.join(runDir, 'result.json'), jsonStr, 'utf8');
      }
    }
    if (patch.errorCode !== undefined) {
      sets.push('error_code = ?');
      params.push(patch.errorCode);
    } else if (nextStatus === 'succeeded') {
      sets.push('error_code = ?');
      params.push(null);
    }
    if (patch.errorMessage !== undefined) {
      sets.push('error_message = ?');
      params.push(patch.errorMessage === null ? null : redactSensitiveText(patch.errorMessage));
    } else if (nextStatus === 'succeeded') {
      sets.push('error_message = ?');
      params.push(null);
    }
    if (patch.audit !== undefined) {
      sets.push('audit_json = ?');
      params.push(patch.audit ? redactSensitiveJson(JSON.stringify(patch.audit)) : null);
    }
    if (patch.metrics !== undefined) {
      sets.push('metrics_json = ?');
      params.push(patch.metrics ? JSON.stringify(patch.metrics) : null);
    }
    if (patch.artifacts !== undefined) {
      sets.push('artifacts_json = ?');
      params.push(patch.artifacts ? redactSensitiveJson(JSON.stringify(patch.artifacts)) : null);
    }

    params.push(runId);
      this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE run_id = ?`).run(...params);

      if (!isSameStatusPatch) {
        this.appendEvent(runId, 'status_changed', {
          from: existing.status,
          to: nextStatus,
          ...(patch.errorCode ? { errorCode: patch.errorCode } : {}),
        }, { mirror: false });
      }

      const isTerminal =
        nextStatus === 'succeeded' || nextStatus === 'failed' ||
        nextStatus === 'cancelled' || nextStatus === 'timed_out';
      if (isTerminal && !isSameStatusPatch) {
        const startedAtMs = Date.parse(existing.startedAt ?? existing.createdAt);
        this.appendEvent(runId, 'task_outcome', {
          outcome: nextStatus,
          ...(patch.errorCode ? { errorCode: patch.errorCode } : {}),
          durationMs: Number.isFinite(startedAtMs) ? Math.max(0, Date.now() - startedAtMs) : null,
          attempts: patch.attempts ?? existing.attempts,
        }, { mirror: false });
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw error;
    }

    try { this.artifactStore.reconcileEventMirrorForRun(runId); } catch { /* SQLite is canonical; startup reconciliation retries the mirror. */ }
    const updated = this.getTask(runId);
    if (updated && patch.metrics) {
      const auditContext = updated.auditContext;
      const samples = taskMetricsToSamples(patch.metrics, {
        runId,
        nodeId: this.nodeId ?? auditContext?.originNodeId,
        roleId: updated.role,
        traceId: auditContext?.traceId,
        parentRunId: auditContext?.parentRunId,
        workflowId: auditContext?.workflowId,
        workflowNodeId: auditContext?.workflowNodeId,
        agentId: auditContext?.agentId,
      }, now);
      if (samples.length > 0) {
        try {
          this.appendMetricSamplesFn(samples);
        } catch {
          // Metrics are a telemetry sidecar; an observability write must never reverse a task outcome.
          try { this.appendEvent(runId, 'metric_samples_write_failed', { sampleCount: samples.length }, { mirror: false }); } catch { /* storage failure also blocks diagnostic event */ }
        }
      }
    }
    if (
      updated &&
      (nextStatus === 'succeeded' ||
        nextStatus === 'failed' ||
        nextStatus === 'cancelled' ||
        nextStatus === 'timed_out')
    ) {
      this.artifactStore.exportTaskOutputsAndConversation(updated);
    }
    return updated;
  }

  public updateProcessInfo(runId: string, pid: number | null, pgid: number | null): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE tasks SET pid = ?, pgid = ?, updated_at = ? WHERE run_id = ?')
      .run(pid, pgid, now, runId);
  }

  public updateWorktreePath(runId: string, worktreePath: string | null): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE tasks SET worktree_path = ?, updated_at = ? WHERE run_id = ?')
      .run(worktreePath, now, runId);
  }

  public updateAgentCheckpoint(runId: string, checkpoint: AgentExecutionCheckpointRecord): void {
    const now = new Date().toISOString();
    const safeJson = redactSensitiveJson(JSON.stringify(checkpoint));
    this.db
      .prepare('UPDATE tasks SET agent_checkpoint_json = ?, updated_at = ? WHERE run_id = ?')
      .run(safeJson, now, runId);
  }

  public updateAgentPlan(runId: string, plan: PersistedAgentLocalPlanRecord): void {
    const now = new Date().toISOString();
    const safeJson = redactSensitiveJson(JSON.stringify(plan));
    this.db
      .prepare('UPDATE tasks SET agent_plan_json = ?, updated_at = ? WHERE run_id = ?')
      .run(safeJson, now, runId);
  }

  public updateVerificationResult(
    runId: string,
    verification: PersistedVerificationResultRecord,
  ): void {
    const now = new Date().toISOString();
    const safeJson = redactSensitiveJson(JSON.stringify(verification));
    this.db
      .prepare('UPDATE tasks SET verification_result_json = ?, updated_at = ? WHERE run_id = ?')
      .run(safeJson, now, runId);
  }

  public updateRecoveryPlan(runId: string, recovery: PersistedRecoveryPlanRecord): void {
    const now = new Date().toISOString();
    const safeJson = redactSensitiveJson(JSON.stringify(recovery));
    this.db
      .prepare('UPDATE tasks SET recovery_plan_json = ?, updated_at = ? WHERE run_id = ?')
      .run(safeJson, now, runId);
  }

  public listChildTasks(parentRunId: string): TaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE audit_context_json IS NOT NULL
           AND json_valid(audit_context_json)
           AND json_extract(audit_context_json, '$.parentRunId') = ?
         ORDER BY created_at ASC, rowid ASC, run_id ASC`,
      )
      .all(parentRunId) as unknown as RawTaskRow[];
    return rows.map((row) => mapRow(row));
  }

  public putContextEntry(entry: ScopedContextEntryRecord): void {
    const now = new Date().toISOString();
    const safeProvenance = redactSensitiveJson(JSON.stringify(entry.provenance));
    const safePayload = redactSensitiveJson(JSON.stringify(entry.payload));
    this.db
      .prepare(
        `INSERT INTO agent_context_entries (
          id, scope, tenant_id, run_id, agent_id, workflow_id,
          priority, expires_at, provenance_json, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          scope = excluded.scope,
          tenant_id = excluded.tenant_id,
          run_id = excluded.run_id,
          agent_id = excluded.agent_id,
          workflow_id = excluded.workflow_id,
          priority = excluded.priority,
          expires_at = excluded.expires_at,
          provenance_json = excluded.provenance_json,
          payload_json = excluded.payload_json,
          created_at = excluded.created_at`,
      )
      .run(
        entry.id,
        entry.scope,
        entry.tenantId ?? null,
        entry.runId ?? null,
        entry.agentId ?? null,
        entry.workflowId ?? null,
        Number.isFinite(entry.priority) ? Math.trunc(entry.priority!) : 0,
        entry.expiresAt ?? null,
        safeProvenance,
        safePayload,
        now,
      );
  }

  public listContextEntries(filter: {
    runId?: string;
    workflowId?: string;
    includeLongTerm?: boolean;
    limit?: number;
  }): ScopedContextEntryRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.runId) {
      clauses.push("(scope IN ('task', 'agent_local') AND run_id = ?)");
      params.push(filter.runId);
    }
    if (filter.workflowId) {
      clauses.push("(scope = 'workflow_shared' AND workflow_id = ?)");
      params.push(filter.workflowId);
    }
    if (filter.includeLongTerm) {
      clauses.push("scope = 'long_term'");
    }
    if (clauses.length === 0) return [];
    const limit = normalizeLimit(filter.limit, 256, 512);
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_context_entries
         WHERE ${clauses.join(' OR ')}
         ORDER BY priority DESC, created_at ASC
         LIMIT ?`,
      )
      .all(...params, limit) as unknown as Array<{
      id: string;
      scope: ScopedContextEntryRecord['scope'];
      tenant_id: string | null;
      run_id: string | null;
      agent_id: string | null;
      workflow_id: string | null;
      priority: number;
      expires_at: string | null;
      provenance_json: string;
      payload_json: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      scope: row.scope,
      tenantId: row.tenant_id,
      ...(row.run_id ? { runId: row.run_id } : {}),
      ...(row.agent_id ? { agentId: row.agent_id } : {}),
      ...(row.workflow_id ? { workflowId: row.workflow_id } : {}),
      priority: row.priority,
      ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
      provenance: JSON.parse(redactSensitiveJson(row.provenance_json)) as ScopedContextEntryRecord['provenance'],
      payload: JSON.parse(redactSensitiveJson(row.payload_json)) as ScopedContextEntryRecord['payload'],
    }));
  }

  public deleteContextEntry(id: string, tenantId: string | null): boolean {
    const res =
      tenantId === null
        ? this.db
            .prepare('DELETE FROM agent_context_entries WHERE id = ? AND tenant_id IS NULL')
            .run(id)
        : this.db
            .prepare('DELETE FROM agent_context_entries WHERE id = ? AND tenant_id = ?')
            .run(id, tenantId);
    return Number(res.changes ?? 0) > 0;
  }

  public updateApproval(
    runId: string,
    approvalStatus: ApprovalStatus,
    note?: string | null,
  ): TaskRecord | null {
    const now = new Date().toISOString();
    const approvedAt =
      approvalStatus === 'approved' || approvalStatus === 'rejected' ? now : null;
    this.db
      .prepare(
        'UPDATE tasks SET approval_status = ?, approval_note = ?, approved_at = ?, updated_at = ? WHERE run_id = ?',
      )
      .run(approvalStatus, note == null ? null : redactSensitiveText(note), approvedAt, now, runId);
    return this.getTask(runId);
  }

  public setReviewRunId(runId: string, reviewRunId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE tasks SET review_run_id = ?, updated_at = ? WHERE run_id = ?')
      .run(reviewRunId, now, runId);
  }

  public appendEvent(
    runId: string,
    eventType: string,
    payload: Record<string, unknown>,
    options: { mirror?: boolean; source?: 'hub' | 'worker' | 'agent' } = {},
  ): void {
    const ts = new Date().toISOString();
    // Every event carries the immutable task audit context so a standalone event
    // page can be correlated without relying on mutable task summary fields.
    const auditContext = this.getTask(runId)?.auditContext ?? null;
    // Trusted structural metadata is appended after the caller payload so a
    // forged correlation_id/agent_id in the payload cannot override it.
    const correlationId = auditContext?.correlationId
      ?? (typeof payload.correlation_id === 'string' ? payload.correlation_id : null)
      ?? (typeof payload.correlationId === 'string' ? payload.correlationId : null);
    const agentId = typeof payload.agent_id === 'string' ? payload.agent_id
      : typeof payload.agentId === 'string' ? payload.agentId
      : null;
    // Producer attribution is supplied only by trusted internal call sites.
    // Adapter/user payloads cannot label their own events as Hub, Worker, or Agent.
    const source = options.source === 'worker' || options.source === 'agent'
      ? options.source
      : 'hub';
    const metadata = {
      schema_version: 1,
      run_id: runId,
      node_id: this.nodeId,
      correlation_id: correlationId,
      agent_id: agentId,
    };
    const enrichedPayload = {
      ...payload,
      source,
      ...metadata,
      ...(auditContext ? { audit_context: auditContext } : {}),
    };
    const safePayload = redactSensitiveValue(enrichedPayload) as Record<string, unknown>;
    const payloadJson = JSON.stringify(safePayload);
    this.db.exec('SAVEPOINT append_task_event');
    try {
      const insertedEvent = this.db
        .prepare(
          'INSERT INTO task_events (run_id, ts, event_type, payload_json) VALUES (?, ?, ?, ?)',
        )
        .run(runId, ts, eventType, payloadJson);
      const sourceEventId = Number(insertedEvent.lastInsertRowid);
      this.db.prepare(`UPDATE operations_event_state SET next_source_event_id = MAX(next_source_event_id, ?) WHERE id = 1`)
        .run(sourceEventId + 1);
      const normalizedEvent = normalizeTaskEvent({
        id: sourceEventId, ts, eventType, payload: safePayload,
      });
      if (normalizedEvent && this.operationsRepo.insertOperationsEvent(normalizedEvent)) {
        this.operationsRepo.pruneOperationsEventsInTransaction(Date.now());
      }
      this.db.exec('RELEASE SAVEPOINT append_task_event');
    } catch (error) {
      try { this.db.exec('ROLLBACK TO SAVEPOINT append_task_event'); } catch { /* savepoint may already be rolled back */ }
      try { this.db.exec('RELEASE SAVEPOINT append_task_event'); } catch { /* savepoint may already be released */ }
      throw error;
    }

    if (options.mirror === false) return;
    try {
      const { runDir } = this.artifactStore.ensureRunDirs(runId);
      const mirrorPath = path.join(runDir, 'events.jsonl');
      const line = JSON.stringify({ ts, event: eventType, ...safePayload }) + '\n';
      const lineBytes = Buffer.byteLength(line, 'utf8');
      // Oversized individual events remain in the canonical SQLite journal but
      // are not mirrored, so one record cannot exceed the configured file cap.
      if (lineBytes > this.artifactStore.eventMirrorMaxFileBytes) return;
      let currentSize = 0;
      try {
        const stat = fs.lstatSync(mirrorPath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new Error('Event mirror path must be a regular file');
        }
        currentSize = stat.size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (currentSize > 0 && currentSize + lineBytes > this.artifactStore.eventMirrorMaxFileBytes) {
        this.artifactStore.rotateEventMirror(runDir, mirrorPath);
      }
      fs.appendFileSync(mirrorPath, line, 'utf8');
    } catch {
      // Non-fatal if run dir was externally cleaned
    }
  }

  public hasEvent(runId: string, eventType: string): boolean {
    return Boolean(this.db.prepare(
      'SELECT 1 FROM task_events WHERE run_id = ? AND event_type = ? LIMIT 1',
    ).get(runId, eventType));
  }

  public getLatestEventId(runId: string): number {
    const row = this.db.prepare(
      'SELECT COALESCE(MAX(id), 0) AS latest_id FROM task_events WHERE run_id = ?',
    ).get(runId) as { latest_id: number };
    return Number(row.latest_id);
  }

  public getEvents(
    runId: string,
    limit = 100,
    afterId = 0,
  ): Array<{ id: number; ts: string; eventType: string; payload: Record<string, unknown> }> {
    const safeLimit = Math.max(1, Math.min(501, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const safeAfterId = Math.max(0, Math.floor(Number.isFinite(afterId) ? afterId : 0));
    const rows = this.db
      .prepare(
        'SELECT id, ts, event_type, payload_json FROM task_events WHERE run_id = ? AND id > ? ORDER BY id ASC LIMIT ?',
      )
      .all(runId, safeAfterId, safeLimit) as unknown as Array<{
      id: number;
      ts: string;
      event_type: string;
      payload_json: string;
    }>;
    return rows.map((r) => ({
      id: Number(r.id),
      ts: r.ts,
      eventType: r.event_type,
      payload: redactSensitiveValue(JSON.parse(r.payload_json)) as Record<string, unknown>,
    }));
  }

  /** Return bounded, non-prompt run metadata for the parent/child timeline of a trace. */
  public getTraceRuns(traceId: string, limit = 500): Array<{
    runId: string; role: string; status: string; createdAt: string; startedAt: string | null; finishedAt: string | null;
    parentRunId: string | null; workflowId: string | null; workflowNodeId: string | null; agentId: string | null; originNodeId: string | null;
  }> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,95}$/.test(traceId)) throw new Error('Invalid trace ID');
    const safeLimit = Math.max(1, Math.min(501, Math.floor(Number.isFinite(limit) ? limit : 500)));
    const rows = this.db.prepare(`
      SELECT run_id, role, status, created_at, started_at, finished_at,
        json_extract(audit_context_json, '$.parentRunId') AS parent_run_id,
        json_extract(audit_context_json, '$.workflowId') AS workflow_id,
        json_extract(audit_context_json, '$.workflowNodeId') AS workflow_node_id,
        json_extract(audit_context_json, '$.agentId') AS agent_id,
        json_extract(audit_context_json, '$.originNodeId') AS origin_node_id
      FROM tasks
      WHERE json_extract(audit_context_json, '$.traceId') = ?
      ORDER BY created_at ASC, rowid ASC, run_id ASC LIMIT ?
    `).all(traceId, safeLimit) as unknown as Array<{
      run_id: string; role: string; status: string; created_at: string; started_at: string | null; finished_at: string | null;
      parent_run_id: string | null; workflow_id: string | null; workflow_node_id: string | null; agent_id: string | null; origin_node_id: string | null;
    }>;
    return rows.map((row) => ({
      runId: row.run_id, role: row.role, status: row.status, createdAt: row.created_at,
      startedAt: row.started_at, finishedAt: row.finished_at, parentRunId: row.parent_run_id,
      workflowId: row.workflow_id, workflowNodeId: row.workflow_node_id, agentId: row.agent_id, originNodeId: row.origin_node_id,
    }));
  }

  /** Read one trace across all local runs in stable global event-ID order. Legacy events without a trace ID are intentionally excluded. */
  public getTraceEvents(
    traceId: string,
    limit = 100,
    afterId = 0,
  ): Array<{ id: number; runId: string; ts: string; eventType: string; payload: Record<string, unknown> }> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,95}$/.test(traceId)) {
      throw new Error('Invalid trace ID');
    }
    const safeLimit = Math.max(1, Math.min(501, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const safeAfterId = Math.max(0, Math.floor(Number.isFinite(afterId) ? afterId : 0));
    const rows = this.db.prepare(
      `SELECT id, run_id, ts, event_type, payload_json FROM task_events
       WHERE json_extract(payload_json, '$.audit_context.traceId') = ? AND id > ?
       ORDER BY id ASC LIMIT ?`,
    ).all(traceId, safeAfterId, safeLimit) as unknown as Array<{
      id: number; run_id: string; ts: string; event_type: string; payload_json: string;
    }>;
    return rows.map((row) => ({
      id: Number(row.id), runId: row.run_id, ts: row.ts, eventType: row.event_type,
      payload: redactSensitiveValue(JSON.parse(row.payload_json)) as Record<string, unknown>,
    }));
  }

  /**
   * Crash self-healing on Dispatcher startup:
   * Reconciles tasks left in `queued`, `preparing`, `running`, `validating`, or `retry_wait`
   * after a previous process exits. Active orphan process groups are stopped by recorded PGID,
   * leftover worktrees are cleaned, and interrupted tasks are failed closed with a durable
   * recovery-decision event. Queued/retry-wait tasks are never replayed automatically because
   * their execution context and side-effect boundary cannot be proven after restart.
   */
  public async recoverOrphanedTasks(
    workspaceProvider: WorkspaceProvider,
  ): Promise<string[]> {
    const staleRows = this.db
      .prepare(
        `SELECT * FROM tasks WHERE status IN ('queued', 'preparing', 'running', 'validating', 'retry_wait')`,
      )
      .all() as unknown as RawTaskRow[];

    const recovered: string[] = [];
    for (const row of staleRows) {
      const task = mapRow(row);
      const recoveryCode = task.status === 'queued'
        ? 'dispatcher_restarted_before_execution'
        : task.status === 'retry_wait'
          ? 'dispatcher_restarted_during_retry_wait'
          : 'dispatcher_restarted';
      if (!this.hasEvent(task.runId, 'task_recovery_decision')) {
        this.appendEvent(task.runId, 'task_recovery_decision', {
          decision: 'fail_closed_no_replay',
          previousStatus: task.status,
          reasonCode: recoveryCode,
          attempt: task.attempts,
          maxRetries: task.maxRetries,
          idempotentRetryConfigured: task.maxRetries > 0,
          replayed: false,
        });
      }
      if (task.pgid && task.pgid > 1) {
        try {
          process.kill(-task.pgid, 'SIGTERM');
        } catch {
          // Process group already gone
        }
        try {
          process.kill(-task.pgid, 'SIGKILL');
        } catch {
          // Already exited
        }
      }
      if (task.worktreePath) {
        await workspaceProvider.cleanupStaleWorktree(
          task.worktreePath,
          task.sourceWorkspace,
        );
      }
      const recoveryMessage = task.status === 'queued'
        ? 'Task was still queued when the dispatcher restarted. It was marked failed rather than replayed automatically.'
        : task.status === 'retry_wait'
          ? 'Task was waiting for an in-memory retry timer when the dispatcher restarted. It was marked failed rather than replayed without a live execution context.'
          : 'Task was interrupted by an unexpected dispatcher restart. Any orphan process group was stopped and the task was marked failed without automatic replay.';
      this.transitionStatus(task.runId, 'failed', {
        pid: null,
        pgid: null,
        worktreePath: null,
        errorCode: recoveryCode,
        errorMessage: recoveryMessage,
      });
      recovered.push(task.runId);
    }
    return recovered;
  }
}
