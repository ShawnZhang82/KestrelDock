import type { DatabaseSync } from 'node:sqlite';
import { redactSensitiveJson, redactSensitiveText } from '../secret-hygiene.js';
import type {
  PersistedWorkflowArtifactRecord,
  PersistedWorkflowRunRecord,
  PersistedWorkflowRunSnapshotRecord,
  PersistedWorkflowVersionRecord,
  WorkflowBlackboardPatchResult,
  WorkflowBlackboardStateRecord,
  WorkflowCatalogAuditEventRecord,
  WorkflowDefinitionRecord,
  WorkflowLifecycleStateRecord,
  WorkflowRunEventRecord,
  WorkflowRunStatusRecord,
  WorkflowStageExecutionStateRecord,
} from '../workflow-platform-hook.js';
import { MAX_WORKFLOW_BLACKBOARD_BYTES } from '../workflow-platform-hook.js';
import { normalizeLimit, withImmediateTransaction } from './sqlite-helpers.js';

export class WorkflowRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private mapWorkflowCatalogRow(row: Record<string, unknown>): PersistedWorkflowVersionRecord {
    return {
      schemaVersion: 1,
      workflowId: String(row['workflow_id']),
      version: String(row['version']),
      state: String(row['state']) as WorkflowLifecycleStateRecord,
      active: Number(row['active']) === 1,
      tenantId: typeof row['tenant_id'] === 'string' ? row['tenant_id'] : null,
      definition: JSON.parse(redactSensitiveJson(String(row['definition_json']))) as WorkflowDefinitionRecord,
      definitionHash: String(row['definition_hash']),
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
      validatedAt: typeof row['validated_at'] === 'string' ? row['validated_at'] : null,
      publishedAt: typeof row['published_at'] === 'string' ? row['published_at'] : null,
      deprecatedAt: typeof row['deprecated_at'] === 'string' ? row['deprecated_at'] : null,
      deprecationReason: typeof row['deprecation_reason'] === 'string' ? row['deprecation_reason'] : null,
      archivedAt: typeof row['archived_at'] === 'string' ? row['archived_at'] : null,
    };
  }

  public upsertWorkflowCatalogVersion(record: PersistedWorkflowVersionRecord): void {
    const safeDef = redactSensitiveJson(JSON.stringify(record.definition));
    this.db
      .prepare(
        `INSERT INTO workflow_catalog_versions (
          workflow_id, version, state, active, tenant_id, definition_json, definition_hash,
          created_at, updated_at, validated_at, published_at, deprecated_at, deprecation_reason, archived_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workflow_id, version) DO UPDATE SET
          state = excluded.state,
          active = excluded.active,
          definition_json = excluded.definition_json,
          definition_hash = excluded.definition_hash,
          updated_at = excluded.updated_at,
          validated_at = excluded.validated_at,
          published_at = excluded.published_at,
          deprecated_at = excluded.deprecated_at,
          deprecation_reason = excluded.deprecation_reason,
          archived_at = excluded.archived_at`,
      )
      .run(
        record.workflowId,
        record.version,
        record.state,
        record.active ? 1 : 0,
        record.tenantId ?? null,
        safeDef,
        record.definitionHash,
        record.createdAt,
        record.updatedAt,
        record.validatedAt ?? null,
        record.publishedAt ?? null,
        record.deprecatedAt ?? null,
        record.deprecationReason ?? null,
        record.archivedAt ?? null,
      );
  }

  public setActiveWorkflowCatalogVersion(workflowId: string, activeVersion: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE workflow_catalog_versions SET active = 0, updated_at = ? WHERE workflow_id = ?')
      .run(now, workflowId);
    this.db
      .prepare('UPDATE workflow_catalog_versions SET active = 1, updated_at = ? WHERE workflow_id = ? AND version = ?')
      .run(now, workflowId, activeVersion);
  }

  public getWorkflowCatalogVersion(
    workflowId: string,
    version: string,
  ): PersistedWorkflowVersionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM workflow_catalog_versions WHERE workflow_id = ? AND version = ?')
      .get(workflowId, version) as Record<string, unknown> | undefined;
    return row ? this.mapWorkflowCatalogRow(row) : null;
  }

  public getActiveWorkflowCatalogVersion(workflowId: string): PersistedWorkflowVersionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM workflow_catalog_versions WHERE workflow_id = ? AND active = 1 LIMIT 1')
      .get(workflowId) as Record<string, unknown> | undefined;
    return row ? this.mapWorkflowCatalogRow(row) : null;
  }

  public listWorkflowCatalogVersions(
    workflowId: string,
    tenantId?: string,
  ): PersistedWorkflowVersionRecord[] {
    const rows = (
      tenantId !== undefined
        ? this.db
            .prepare(
              'SELECT * FROM workflow_catalog_versions WHERE workflow_id = ? AND tenant_id = ? ORDER BY created_at ASC, version ASC',
            )
            .all(workflowId, tenantId)
        : this.db
            .prepare(
              'SELECT * FROM workflow_catalog_versions WHERE workflow_id = ? ORDER BY created_at ASC, version ASC',
            )
            .all(workflowId)
    ) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkflowCatalogRow(r));
  }

  public listAllWorkflowCatalogVersions(tenantId?: string): PersistedWorkflowVersionRecord[] {
    const rows = (
      tenantId !== undefined
        ? this.db
            .prepare(
              'SELECT * FROM workflow_catalog_versions WHERE tenant_id = ? ORDER BY workflow_id ASC, created_at ASC',
            )
            .all(tenantId)
        : this.db
            .prepare(
              'SELECT * FROM workflow_catalog_versions ORDER BY workflow_id ASC, created_at ASC',
            )
            .all()
    ) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkflowCatalogRow(r));
  }

  public deleteWorkflowCatalogVersion(
    workflowId: string,
    version: string,
    tenantId?: string,
  ): { deleted: boolean; record: PersistedWorkflowVersionRecord | null; reason?: 'not_found' | 'active' } {
    const rec = this.getWorkflowCatalogVersion(workflowId, version);
    if (!rec || (tenantId !== undefined && rec.tenantId !== tenantId)) {
      return { deleted: false, record: null, reason: 'not_found' };
    }
    if (rec.active) {
      return { deleted: false, record: rec, reason: 'active' };
    }
    const res = this.db
      .prepare('DELETE FROM workflow_catalog_versions WHERE workflow_id = ? AND version = ? AND active = 0')
      .run(workflowId, version);
    if (Number(res.changes) === 0) {
      return { deleted: false, record: rec, reason: 'active' };
    }
    return { deleted: true, record: rec };
  }

  public deleteAllWorkflowCatalogVersions(
    workflowId: string,
    tenantId?: string,
  ): { deleted: boolean; removedVersions: number; removed: PersistedWorkflowVersionRecord[] } {
    const rows = this.listWorkflowCatalogVersions(workflowId, tenantId);
    if (rows.length === 0) {
      return { deleted: false, removedVersions: 0, removed: [] };
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = this.db.prepare('DELETE FROM workflow_catalog_versions WHERE workflow_id = ? AND version = ?');
      for (const r of rows) stmt.run(workflowId, r.version);
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore rollback error */ }
      throw err;
    }
    return { deleted: true, removedVersions: rows.length, removed: rows };
  }

  public appendWorkflowCatalogEvent(event: Omit<WorkflowCatalogAuditEventRecord, 'id'>): number {
    const res = this.db
      .prepare(
        `INSERT INTO workflow_catalog_events (
          workflow_id, version, action, from_state, to_state, actor, reason, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.workflowId,
        event.version,
        event.action,
        event.fromState ?? null,
        event.toState,
        event.actor,
        event.reason ? redactSensitiveText(event.reason) : null,
        event.recordedAt,
      );
    return Number(res.lastInsertRowid);
  }

  public getWorkflowCatalogEvents(
    workflowId: string,
    limit = 100,
    afterId = 0,
  ): WorkflowCatalogAuditEventRecord[] {
    const safeLimit = normalizeLimit(limit, 50, 500);
    const rows = this.db
      .prepare(
        `SELECT * FROM workflow_catalog_events
         WHERE workflow_id = ? AND id > ?
         ORDER BY id ASC LIMIT ?`,
      )
      .all(workflowId, Math.max(0, Math.floor(afterId)), safeLimit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r['id']),
      workflowId: String(r['workflow_id']),
      version: String(r['version']),
      action: String(r['action']) as WorkflowCatalogAuditEventRecord['action'],
      fromState: typeof r['from_state'] === 'string' ? (r['from_state'] as WorkflowLifecycleStateRecord) : null,
      toState: String(r['to_state']) as WorkflowLifecycleStateRecord,
      actor: String(r['actor']),
      reason: typeof r['reason'] === 'string' ? r['reason'] : null,
      recordedAt: String(r['recorded_at']),
    }));
  }

  private mapWorkflowRunRow(row: Record<string, unknown>): PersistedWorkflowRunRecord {
    return {
      runId: String(row['run_id']),
      workflowId: String(row['workflow_id']),
      pinnedVersion: String(row['pinned_version']),
      tenantId: typeof row['tenant_id'] === 'string' ? row['tenant_id'] : null,
      traceId: String(row['trace_id']),
      parentRunId: typeof row['parent_run_id'] === 'string' ? row['parent_run_id'] : null,
      sessionId: typeof row['session_id'] === 'string' && row['session_id'] ? row['session_id'] : null,
      chatThreadId: typeof row['chat_thread_id'] === 'string' && row['chat_thread_id'] ? row['chat_thread_id'] : null,
      status: String(row['status']) as WorkflowRunStatusRecord,
      inputs: JSON.parse(redactSensitiveJson(String(row['inputs_json']))) as Record<string, unknown>,
      snapshot: JSON.parse(redactSensitiveJson(String(row['snapshot_json']))) as PersistedWorkflowRunSnapshotRecord,
      stages: JSON.parse(redactSensitiveJson(String(row['stages_json']))) as Record<string, WorkflowStageExecutionStateRecord>,
      blackboard:
        typeof row['blackboard_json'] === 'string' && row['blackboard_json'].trim()
          ? (JSON.parse(redactSensitiveJson(String(row['blackboard_json']))) as WorkflowBlackboardStateRecord)
          : {
              version: 0,
              data: {},
              updatedAt: String(row['updated_at'] ?? row['created_at'] ?? new Date().toISOString()),
              lastWriterStageId: null,
            },
      outputs:
        typeof row['outputs_json'] === 'string'
          ? (JSON.parse(redactSensitiveJson(row['outputs_json'])) as Record<string, unknown>)
          : null,
      errorCode: typeof row['error_code'] === 'string' ? row['error_code'] : null,
      errorMessage: typeof row['error_message'] === 'string' ? redactSensitiveText(row['error_message']) : null,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
      finishedAt: typeof row['finished_at'] === 'string' ? row['finished_at'] : null,
    };
  }

  public createWorkflowRun(record: PersistedWorkflowRunRecord): void {
    const initialBlackboard: WorkflowBlackboardStateRecord = record.blackboard ?? {
      version: 0,
      data: {},
      updatedAt: record.createdAt,
      lastWriterStageId: null,
    };
    this.db
      .prepare(
        `INSERT INTO workflow_runs (
          run_id, workflow_id, pinned_version, tenant_id, trace_id, parent_run_id,
          session_id, chat_thread_id, status, inputs_json, snapshot_json, stages_json, blackboard_json, outputs_json,
          error_code, error_message, created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.runId,
        record.workflowId,
        record.pinnedVersion,
        record.tenantId ?? null,
        record.traceId,
        record.parentRunId ?? null,
        record.sessionId ?? null,
        record.chatThreadId ?? null,
        record.status,
        redactSensitiveJson(JSON.stringify(record.inputs)),
        redactSensitiveJson(JSON.stringify(record.snapshot)),
        redactSensitiveJson(JSON.stringify(record.stages)),
        redactSensitiveJson(JSON.stringify(initialBlackboard)),
        record.outputs ? redactSensitiveJson(JSON.stringify(record.outputs)) : null,
        record.errorCode ?? null,
        record.errorMessage ? redactSensitiveText(record.errorMessage) : null,
        record.createdAt,
        record.updatedAt,
        record.finishedAt ?? null,
      );
  }

  /**
   * P37.1 — Atomic CAS patch for workflow Shared Blackboard (bounded <= 64 KiB, secret-redacted).
   */
  public patchWorkflowBlackboard(
    runId: string,
    input: {
      expectedVersion: number;
      entries: Record<string, unknown>;
      writerStageId?: string | null;
      allowedNamespaces?: readonly string[];
      tenantId?: string;
    },
  ): WorkflowBlackboardPatchResult {
    const existing = this.getWorkflowRun(runId);
    if (!existing || (input.tenantId !== undefined && existing.tenantId !== input.tenantId)) {
      return { ok: false, code: 'not_found', message: `Workflow run '${runId}' not found.` };
    }
    if (!input.entries || typeof input.entries !== 'object' || Array.isArray(input.entries)) {
      return { ok: false, code: 'invalid_patch', message: 'Blackboard patch entries must be a plain object.' };
    }
    const current: WorkflowBlackboardStateRecord = existing.blackboard ?? {
      version: 0,
      data: {},
      updatedAt: existing.updatedAt,
      lastWriterStageId: null,
    };
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion !== current.version) {
      return {
        ok: false,
        code: 'cas_conflict',
        message: `Blackboard version mismatch: expected ${input.expectedVersion}, current is ${current.version}. Re-read blackboard and retry.`,
        blackboard: current,
      };
    }

    const allowed = Array.isArray(input.allowedNamespaces) && input.allowedNamespaces.length > 0
      ? input.allowedNamespaces.map((n) => n.trim()).filter(Boolean)
      : null;

    const nextData: Record<string, unknown> = { ...current.data };
    for (const [key, val] of Object.entries(input.entries)) {
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') {
        return { ok: false, code: 'invalid_patch', message: `Invalid blackboard key '${key}'.` };
      }
      if (allowed && !allowed.some((ns) => key === ns || key.startsWith(`${ns}.`))) {
        return {
          ok: false,
          code: 'namespace_forbidden',
          message: `Stage '${input.writerStageId ?? 'unknown'}' is not allowed to write blackboard key '${key}' (allowed: ${allowed.join(', ')}).`,
          blackboard: current,
        };
      }
      if (val === undefined || val === null) {
        delete nextData[key];
      } else {
        nextData[key] = val;
      }
    }

    const now = new Date().toISOString();
    const nextBoard: WorkflowBlackboardStateRecord = {
      version: current.version + 1,
      data: nextData,
      updatedAt: now,
      lastWriterStageId: input.writerStageId ?? null,
    };
    const serialized = redactSensitiveJson(JSON.stringify(nextBoard));
    if (Buffer.byteLength(serialized, 'utf8') > MAX_WORKFLOW_BLACKBOARD_BYTES) {
      return {
        ok: false,
        code: 'size_limit_exceeded',
        message: `Shared blackboard exceeds max size (${MAX_WORKFLOW_BLACKBOARD_BYTES} bytes).`,
        blackboard: current,
      };
    }

    const res = this.db
      .prepare(
        `UPDATE workflow_runs
         SET blackboard_json = ?, updated_at = ?
         WHERE run_id = ?
           AND ((blackboard_json IS NULL AND ? = 0) OR COALESCE(json_extract(blackboard_json, '$.version'), 0) = ?)`,
      )
      .run(serialized, now, runId, input.expectedVersion, input.expectedVersion);

    if (Number(res.changes ?? 0) === 0) {
      const latest = this.getWorkflowRun(runId)?.blackboard ?? current;
      return {
        ok: false,
        code: 'cas_conflict',
        message: `Concurrent blackboard update detected; current version is ${latest.version}.`,
        blackboard: latest,
      };
    }

    return { ok: true, blackboard: JSON.parse(serialized) as WorkflowBlackboardStateRecord };
  }

  public updateWorkflowRun(
    runId: string,
    patch: {
      status?: WorkflowRunStatusRecord;
      inputs?: Record<string, unknown>;
      snapshot?: PersistedWorkflowRunSnapshotRecord;
      stages?: Record<string, WorkflowStageExecutionStateRecord>;
      outputs?: Record<string, unknown> | null;
      errorCode?: string | null;
      errorMessage?: string | null;
      finishedAt?: string | null;
    },
  ): PersistedWorkflowRunRecord | null {
    const existing = this.getWorkflowRun(runId);
    if (!existing) return null;
    if (['succeeded', 'failed', 'cancelled'].includes(existing.status)) {
      // BUG-148: Terminal workflow runs are immutable; never overwrite succeeded/failed/cancelled.
      return existing;
    }
    const now = new Date().toISOString();
    const nextStatus = patch.status ?? existing.status;
    const nextInputs = patch.inputs ?? existing.inputs;
    const nextSnapshot = patch.snapshot ?? existing.snapshot;
    const nextStages = patch.stages ?? existing.stages;
    const nextOutputs = patch.outputs !== undefined ? patch.outputs : existing.outputs;
    const nextErrorCode = patch.errorCode !== undefined ? patch.errorCode : existing.errorCode;
    const nextErrorMessage = patch.errorMessage !== undefined ? patch.errorMessage : existing.errorMessage;
    const isTerminal = ['succeeded', 'failed', 'cancelled'].includes(nextStatus);
    const nextFinishedAt =
      patch.finishedAt !== undefined
        ? patch.finishedAt
        : isTerminal
          ? (existing.finishedAt ?? now)
          : null;

    this.db
      .prepare(
        `UPDATE workflow_runs SET
          status = ?,
          inputs_json = ?,
          snapshot_json = ?,
          stages_json = ?,
          outputs_json = ?,
          error_code = ?,
          error_message = ?,
          updated_at = ?,
          finished_at = ?
        WHERE run_id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled')`,
      )
      .run(
        nextStatus,
        redactSensitiveJson(JSON.stringify(nextInputs)),
        redactSensitiveJson(JSON.stringify(nextSnapshot)),
        redactSensitiveJson(JSON.stringify(nextStages)),
        nextOutputs ? redactSensitiveJson(JSON.stringify(nextOutputs)) : null,
        nextErrorCode ?? null,
        nextErrorMessage ? redactSensitiveText(nextErrorMessage) : null,
        now,
        nextFinishedAt,
        runId,
      );
    return this.getWorkflowRun(runId);
  }

  public getWorkflowRun(runId: string): PersistedWorkflowRunRecord | null {
    const row = this.db
      .prepare('SELECT * FROM workflow_runs WHERE run_id = ?')
      .get(runId) as Record<string, unknown> | undefined;
    return row ? this.mapWorkflowRunRow(row) : null;
  }

  public listWorkflowRuns(
    filter: {
      workflowId?: string;
      status?: WorkflowRunStatusRecord;
      tenantId?: string;
      sessionId?: string;
      chatThreadId?: string;
      limit?: number;
    } = {},
  ): PersistedWorkflowRunRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.workflowId) {
      clauses.push('workflow_id = ?');
      params.push(filter.workflowId);
    }
    if (filter.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.tenantId !== undefined) {
      clauses.push('tenant_id = ?');
      params.push(filter.tenantId);
    }
    if (filter.sessionId !== undefined) {
      clauses.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.chatThreadId !== undefined) {
      clauses.push('chat_thread_id = ?');
      params.push(filter.chatThreadId);
    }
    const safeLimit = normalizeLimit(filter.limit, 50, 500);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM workflow_runs ${where} ORDER BY created_at DESC, run_id DESC LIMIT ?`)
      .all(...params, safeLimit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkflowRunRow(r));
  }

  public listWorkflowRunIdsByStatus(
    filter: {
      workflowId?: string;
      sessionId?: string;
      chatThreadId?: string;
      pinnedVersion?: string;
      tenantId?: string;
    },
    statuses: readonly string[],
  ): string[] {
    if (statuses.length === 0) return [];
    const clauses: string[] = [`status IN (${statuses.map(() => '?').join(', ')})`];
    const params: string[] = [...statuses];
    if (filter.workflowId !== undefined) { clauses.push('workflow_id = ?'); params.push(filter.workflowId); }
    if (filter.sessionId !== undefined) { clauses.push('session_id = ?'); params.push(filter.sessionId); }
    if (filter.chatThreadId !== undefined) { clauses.push('chat_thread_id = ?'); params.push(filter.chatThreadId); }
    if (filter.pinnedVersion !== undefined) { clauses.push('pinned_version = ?'); params.push(filter.pinnedVersion); }
    if (filter.tenantId !== undefined) { clauses.push('tenant_id = ?'); params.push(filter.tenantId); }
    const rows = this.db
      .prepare(`SELECT run_id FROM workflow_runs WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, run_id DESC`)
      .all(...params) as unknown as Array<{ run_id: string }>;
    return rows.map((r) => String(r.run_id));
  }

  public countWorkflowRuns(
    filter: { workflowId?: string; sessionId?: string; chatThreadId?: string } = {},
  ): number {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.workflowId !== undefined) { clauses.push('workflow_id = ?'); params.push(filter.workflowId); }
    if (filter.sessionId !== undefined) { clauses.push('session_id = ?'); params.push(filter.sessionId); }
    if (filter.chatThreadId !== undefined) { clauses.push('chat_thread_id = ?'); params.push(filter.chatThreadId); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM workflow_runs ${where}`)
      .get(...params) as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  }

  public deleteWorkflowRun(
    runId: string,
    options: { tenantId?: string } = {},
  ): {
    deleted: boolean;
    reason?: 'not_found' | 'active';
    runId: string;
    removedEvents: number;
    removedArtifacts: number;
  } {
    return withImmediateTransaction(this.db, () => {
      const row = this.db
        .prepare('SELECT run_id, tenant_id, status FROM workflow_runs WHERE run_id = ?')
        .get(runId) as Record<string, unknown> | undefined;
      if (!row || (options.tenantId !== undefined && row['tenant_id'] !== options.tenantId)) {
        return { deleted: false, reason: 'not_found', runId, removedEvents: 0, removedArtifacts: 0 };
      }
      const status = String(row['status']);
      if (status !== 'succeeded' && status !== 'failed' && status !== 'cancelled') {
        return { deleted: false, reason: 'active', runId, removedEvents: 0, removedArtifacts: 0 };
      }
      const arts = this.db.prepare('DELETE FROM workflow_artifacts WHERE run_id = ?').run(runId);
      const evs = this.db.prepare('DELETE FROM workflow_run_events WHERE run_id = ?').run(runId);
      const del = this.db.prepare('DELETE FROM workflow_runs WHERE run_id = ?').run(runId);
      if (Number(del.changes ?? 0) !== 1) throw new Error('workflow_run_delete_conflict');
      return {
        deleted: true,
        runId,
        removedEvents: Number(evs.changes ?? 0),
        removedArtifacts: Number(arts.changes ?? 0),
      };
    });
  }

  public appendWorkflowRunEvent(
    runId: string,
    workflowId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): number {
    const ts = new Date().toISOString();
    const safePayload = redactSensitiveJson(JSON.stringify(payload));
    const res = this.db
      .prepare(
        'INSERT INTO workflow_run_events (run_id, workflow_id, ts, event_type, payload_json) VALUES (?, ?, ?, ?, ?)',
      )
      .run(runId, workflowId, ts, eventType, safePayload);
    return Number(res.lastInsertRowid);
  }

  public getWorkflowRunEvents(
    runId: string,
    limit = 100,
    afterId = 0,
  ): WorkflowRunEventRecord[] {
    const safeLimit = normalizeLimit(limit, 50, 500);
    const rows = this.db
      .prepare(
        'SELECT * FROM workflow_run_events WHERE run_id = ? AND id > ? ORDER BY id ASC LIMIT ?',
      )
      .all(runId, Math.max(0, Math.floor(afterId)), safeLimit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r['id']),
      runId: String(r['run_id']),
      workflowId: String(r['workflow_id']),
      ts: String(r['ts']),
      eventType: String(r['event_type']),
      payload: JSON.parse(redactSensitiveJson(String(r['payload_json']))) as Record<string, unknown>,
    }));
  }

  public recoverInterruptedWorkflowRuns(): number {
    const rows = this.db
      .prepare("SELECT * FROM workflow_runs WHERE status IN ('queued', 'running')")
      .all() as unknown as Array<Record<string, unknown>>;
    let count = 0;
    const now = new Date().toISOString();
    for (const row of rows) {
      const run = this.mapWorkflowRunRow(row);
      const nextStages = { ...run.stages };
      for (const [nodeId, stage] of Object.entries(nextStages)) {
        if (stage.status === 'running') {
          nextStages[nodeId] = {
            ...stage,
            status: stage.dispatchedToWorker ? 'unknown_dispatch_outcome' : 'pending',
            errorCode: stage.dispatchedToWorker ? 'workflow_interrupted_unknown_outcome' : null,
            finishedAt: stage.dispatchedToWorker ? now : null,
          };
        }
      }
      this.updateWorkflowRun(run.runId, {
        status: 'partial',
        stages: nextStages,
        errorCode: 'dispatcher_restarted_workflow_partial',
        errorMessage: 'Workflow run was interrupted by dispatcher restart and marked partial without automatic replay.',
      });
      this.appendWorkflowRunEvent(run.runId, run.workflowId, 'workflow_run_interrupted', {
        previousStatus: run.status,
        replayed: false,
      });
      count += 1;
    }
    return count;
  }

  private mapWorkflowArtifactRow(row: Record<string, unknown>): PersistedWorkflowArtifactRecord {
    return {
      schemaVersion: 1,
      artifactId: String(row['artifact_id']),
      role: String(row['role']) as PersistedWorkflowArtifactRecord['role'],
      uri: String(row['uri']),
      sha256: String(row['sha256']),
      sizeBytes: Number(row['size_bytes']),
      mimeType: String(row['mime_type']),
      producer: JSON.parse(String(row['producer_json'])) as PersistedWorkflowArtifactRecord['producer'],
      workflowId: String(row['workflow_id']),
      runId: String(row['run_id']),
      stageId: String(row['stage_id']),
      version: Number(row['version']),
      retentionClass: String(row['retention_class']) as PersistedWorkflowArtifactRecord['retentionClass'],
      tenantId: String(row['tenant_id']),
      ...(typeof row['workspace_id'] === 'string' ? { workspaceId: row['workspace_id'] } : {}),
      dataPolicy: String(row['data_policy']) as PersistedWorkflowArtifactRecord['dataPolicy'],
      trustZone: String(row['trust_zone']) as PersistedWorkflowArtifactRecord['trustZone'],
      strictLocalOnly: Number(row['strict_local_only']) === 1,
      parentArtifactIds: JSON.parse(String(row['parent_artifact_ids_json'])) as string[],
      validationEvidenceIds: JSON.parse(String(row['validation_evidence_ids_json'])) as string[],
      createdAt: String(row['created_at']),
    };
  }

  public putWorkflowArtifact(artifact: PersistedWorkflowArtifactRecord): void {
    this.db
      .prepare(
        `INSERT INTO workflow_artifacts (
          artifact_id, role, uri, sha256, size_bytes, mime_type, producer_json,
          workflow_id, run_id, stage_id, version, retention_class, tenant_id,
          workspace_id, data_policy, trust_zone, strict_local_only,
          parent_artifact_ids_json, validation_evidence_ids_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        artifact.artifactId,
        artifact.role,
        artifact.uri,
        artifact.sha256,
        artifact.sizeBytes,
        artifact.mimeType,
        redactSensitiveJson(JSON.stringify(artifact.producer)),
        artifact.workflowId,
        artifact.runId,
        artifact.stageId,
        artifact.version,
        artifact.retentionClass,
        artifact.tenantId,
        artifact.workspaceId ?? null,
        artifact.dataPolicy,
        artifact.trustZone,
        artifact.strictLocalOnly ? 1 : 0,
        JSON.stringify(artifact.parentArtifactIds),
        JSON.stringify(artifact.validationEvidenceIds),
        artifact.createdAt,
      );
  }

  public getWorkflowArtifact(artifactId: string): PersistedWorkflowArtifactRecord | null {
    const row = this.db
      .prepare('SELECT * FROM workflow_artifacts WHERE artifact_id = ?')
      .get(artifactId) as Record<string, unknown> | undefined;
    return row ? this.mapWorkflowArtifactRow(row) : null;
  }

  public listWorkflowArtifacts(
    filter: {
      runId?: string;
      workflowId?: string;
      tenantId?: string;
      limit?: number;
    } = {},
  ): PersistedWorkflowArtifactRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.runId) {
      clauses.push('run_id = ?');
      params.push(filter.runId);
    }
    if (filter.workflowId) {
      clauses.push('workflow_id = ?');
      params.push(filter.workflowId);
    }
    if (filter.tenantId !== undefined) {
      clauses.push('tenant_id = ?');
      params.push(filter.tenantId);
    }
    const safeLimit = normalizeLimit(filter.limit, 200, 500);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM workflow_artifacts ${where} ORDER BY created_at ASC, artifact_id ASC LIMIT ?`)
      .all(...params, safeLimit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkflowArtifactRow(r));
  }

  public listWorkflowArtifactReferences(): Array<{ artifactId: string; runId: string; uri: string; tenantId: string }> {
    const rows = this.db
      .prepare(`SELECT artifact_id, run_id, uri, tenant_id FROM workflow_artifacts ORDER BY created_at ASC, artifact_id ASC`)
      .all() as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      artifactId: String(row['artifact_id']),
      runId: String(row['run_id']),
      uri: String(row['uri']),
      tenantId: String(row['tenant_id']),
    }));
  }
}
