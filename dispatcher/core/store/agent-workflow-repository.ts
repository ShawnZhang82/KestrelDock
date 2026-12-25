import type { DatabaseSync } from 'node:sqlite';
import { redactSensitiveJson, redactSensitiveText, redactSensitiveValue } from '../secret-hygiene.js';
import type {
  AgentWorkflowEvent,
  AgentWorkflowRecord,
  AgentWorkflowStatus,
} from '../types.js';

export type AgentRegistryAuditAction =
  | 'release_registered'
  | 'version_activated'
  | 'version_rolled_back'
  | 'rollout_changed'
  | 'version_deprecated';

export interface AgentRegistryAuditEventInput {
  agentId: string;
  action: AgentRegistryAuditAction;
  actor: 'web_api' | 'mcp_client' | 'local_operator';
  fromVersion?: string | null;
  toVersion?: string | null;
  reason?: string | null;
  payload?: Record<string, unknown>;
}

export interface AgentRegistryAuditEvent extends AgentRegistryAuditEventInput {
  id: number;
  createdAt: string;
  payload: Record<string, unknown>;
}

export interface CreateAgentWorkflowInput {
  workflowId: string;
  batchId: string;
  tenantId?: string | null;
  spec: Record<string, unknown>;
  result?: Record<string, unknown> | null;
  maxParallel: number;
}

export interface AgentWorkflowPatch {
  result?: Record<string, unknown> | null;
  errorCode?: string | null;
}


interface RawAgentWorkflowRow {
  workflow_id: string;
  batch_id: string;
  tenant_id: string | null;
  status: string;
  spec_json: string;
  result_json: string | null;
  error_code: string | null;
  max_parallel: number;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

function mapAgentWorkflowRow(row: RawAgentWorkflowRow): AgentWorkflowRecord {
  return {
    workflowId: row.workflow_id,
    batchId: row.batch_id,
    tenantId: row.tenant_id ?? null,
    status: row.status as AgentWorkflowStatus,
    specJson: redactSensitiveJson(row.spec_json),
    resultJson: row.result_json ? redactSensitiveJson(row.result_json) : null,
    errorCode: row.error_code,
    maxParallel: row.max_parallel,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

export class AgentWorkflowRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public appendAgentRegistryEvent(input: AgentRegistryAuditEventInput): AgentRegistryAuditEvent {
    if (!/^[a-z][a-z0-9_-]{0,47}$/.test(input.agentId)) throw new Error('Invalid custom Agent ID for registry audit');
    if (!['web_api', 'mcp_client', 'local_operator'].includes(input.actor)) throw new Error('Invalid Agent registry audit actor');
    if (!['release_registered', 'version_activated', 'version_rolled_back', 'rollout_changed', 'version_deprecated'].includes(input.action)) {
      throw new Error('Invalid Agent registry audit action');
    }
    const safeReason = input.reason == null ? null : redactSensitiveText(input.reason.trim());
    if (safeReason !== null && (safeReason.length < 3 || safeReason.length > 512)) {
      throw new Error('Agent registry audit reason must be 3–512 characters');
    }
    const now = new Date().toISOString();
    const safePayload = redactSensitiveValue(input.payload ?? {}) as Record<string, unknown>;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare(`
        INSERT INTO agent_registry_events (
          created_at, agent_id, action, actor, from_version, to_version, reason, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        now,
        input.agentId,
        input.action,
        input.actor,
        input.fromVersion ?? null,
        input.toVersion ?? null,
        safeReason,
        JSON.stringify(safePayload),
      );
      this.db.exec('COMMIT');
      return {
        id: Number(result.lastInsertRowid),
        createdAt: now,
        agentId: input.agentId,
        action: input.action,
        actor: input.actor,
        fromVersion: input.fromVersion ?? null,
        toVersion: input.toVersion ?? null,
        reason: safeReason,
        payload: safePayload,
      };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw error;
    }
  }

  public getAgentRegistryEvents(agentId: string, limit = 100, afterId = 0) {
    if (!/^[a-z][a-z0-9_-]{0,47}$/.test(agentId)) throw new Error('Invalid custom Agent ID for registry audit');
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const safeAfterId = Math.max(0, Math.floor(Number.isFinite(afterId) ? afterId : 0));
    const rows = this.db.prepare(`
      SELECT id, created_at, agent_id, action, actor, from_version, to_version, reason, payload_json
      FROM agent_registry_events WHERE agent_id = ? AND id > ? ORDER BY id ASC LIMIT ?
    `).all(agentId, safeAfterId, safeLimit + 1) as unknown as Array<{
      id: number; created_at: string; agent_id: string; action: AgentRegistryAuditAction;
      actor: 'web_api' | 'mcp_client' | 'local_operator'; from_version: string | null;
      to_version: string | null; reason: string | null; payload_json: string;
    }>;
    const page = rows.slice(0, safeLimit).map((row) => ({
      id: Number(row.id),
      createdAt: row.created_at,
      agentId: row.agent_id,
      action: row.action,
      actor: row.actor,
      fromVersion: row.from_version,
      toVersion: row.to_version,
      reason: row.reason ? redactSensitiveText(row.reason) : null,
      payload: redactSensitiveValue(JSON.parse(row.payload_json)) as Record<string, unknown>,
    }));
    return {
      events: page,
      next_after_id: page.at(-1)?.id ?? safeAfterId,
      has_more: rows.length > safeLimit,
    };
  }

  public createAgentWorkflow(input: CreateAgentWorkflowInput): AgentWorkflowRecord {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.workflowId)) {
      throw new Error('Unsafe Agent workflow ID');
    }
    if (!Number.isInteger(input.maxParallel) || input.maxParallel < 1 || input.maxParallel > 8) {
      throw new Error('Agent workflow maxParallel must be between 1 and 8');
    }
    const now = new Date().toISOString();
    const specJson = redactSensitiveJson(JSON.stringify(input.spec));
    const resultJson = input.result === undefined || input.result === null
      ? null
      : redactSensitiveJson(JSON.stringify(input.result));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT INTO agent_workflows (
          workflow_id, batch_id, tenant_id, status, spec_json, result_json, error_code,
          max_parallel, created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, 'queued', ?, ?, NULL, ?, ?, ?, NULL)
      `).run(input.workflowId, input.batchId, input.tenantId ?? null, specJson, resultJson, input.maxParallel, now, now);
      this.insertAgentWorkflowEvent(input.workflowId, 'workflow_created', {
        batchId: input.batchId,
        maxParallel: input.maxParallel,
      });
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw error;
    }
    const created = this.getAgentWorkflow(input.workflowId);
    if (!created) throw new Error(`Failed to reload Agent workflow ${input.workflowId}`);
    return created;
  }

  public getAgentWorkflow(workflowId: string): AgentWorkflowRecord | null {
    const row = this.db.prepare('SELECT * FROM agent_workflows WHERE workflow_id = ?')
      .get(workflowId) as unknown as RawAgentWorkflowRow | undefined;
    return row ? mapAgentWorkflowRow(row) : null;
  }

  public listAgentWorkflows(limit = 50, tenantId?: string): AgentWorkflowRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(Number.isFinite(limit) ? limit : 50)));
    const rows = tenantId === undefined
      ? this.db.prepare(
          'SELECT * FROM agent_workflows ORDER BY created_at DESC, workflow_id DESC LIMIT ?',
        ).all(safeLimit) as unknown as RawAgentWorkflowRow[]
      : this.db.prepare(
          'SELECT * FROM agent_workflows WHERE tenant_id = ? ORDER BY created_at DESC, workflow_id DESC LIMIT ?',
        ).all(tenantId, safeLimit) as unknown as RawAgentWorkflowRow[];
    return rows.map(mapAgentWorkflowRow);
  }

  public updateAgentWorkflow(
    workflowId: string,
    status: AgentWorkflowStatus,
    patch: AgentWorkflowPatch = {},
  ): AgentWorkflowRecord | null {
    const existing = this.getAgentWorkflow(workflowId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const terminal = ['succeeded', 'failed', 'cancelled', 'partial'].includes(status);
    const sets = ['status = ?', 'updated_at = ?'];
    const params: Array<string | null | number> = [status, now];
    if (patch.result !== undefined) {
      sets.push('result_json = ?');
      params.push(patch.result === null ? null : redactSensitiveJson(JSON.stringify(patch.result)));
    }
    if (patch.errorCode !== undefined) {
      sets.push('error_code = ?');
      params.push(patch.errorCode);
    }
    sets.push('finished_at = ?');
    params.push(terminal ? now : null);
    params.push(workflowId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`UPDATE agent_workflows SET ${sets.join(', ')} WHERE workflow_id = ?`).run(...params);
      this.insertAgentWorkflowEvent(workflowId, 'workflow_status_changed', {
        from: existing.status,
        to: status,
        ...(patch.errorCode ? { errorCode: patch.errorCode } : {}),
      });
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw error;
    }
    return this.getAgentWorkflow(workflowId);
  }

  private insertAgentWorkflowEvent(
    workflowId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): void {
    const safePayload = redactSensitiveValue(payload) as Record<string, unknown>;
    this.db.prepare(
      'INSERT INTO agent_workflow_events (workflow_id, ts, event_type, payload_json) VALUES (?, ?, ?, ?)',
    ).run(workflowId, new Date().toISOString(), eventType, JSON.stringify(safePayload));
  }

  public appendAgentWorkflowEvent(
    workflowId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): void {
    if (!this.getAgentWorkflow(workflowId)) throw new Error(`Unknown Agent workflow '${workflowId}'`);
    this.insertAgentWorkflowEvent(workflowId, eventType, payload);
  }

  public getAgentWorkflowEvents(
    workflowId: string,
    limit = 100,
    afterId = 0,
  ): AgentWorkflowEvent[] {
    const safeLimit = Math.max(1, Math.min(501, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const safeAfterId = Math.max(0, Math.floor(Number.isFinite(afterId) ? afterId : 0));
    const rows = this.db.prepare(`
      SELECT id, ts, event_type, payload_json FROM agent_workflow_events
      WHERE workflow_id = ? AND id > ? ORDER BY id ASC LIMIT ?
    `).all(workflowId, safeAfterId, safeLimit) as unknown as Array<{
      id: number; ts: string; event_type: string; payload_json: string;
    }>;
    return rows.map((row) => ({
      id: Number(row.id),
      workflowId,
      ts: row.ts,
      eventType: row.event_type,
      payload: redactSensitiveValue(JSON.parse(row.payload_json)) as Record<string, unknown>,
    }));
  }

  public recoverInterruptedAgentWorkflows(): number {
    const rows = this.db.prepare(
      "SELECT workflow_id FROM agent_workflows WHERE status IN ('queued', 'running') ORDER BY created_at ASC",
    ).all() as unknown as Array<{ workflow_id: string }>;
    let recovered = 0;
    for (const row of rows) {
      const existing = this.getAgentWorkflow(row.workflow_id);
      if (!existing) continue;
      const now = new Date().toISOString();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare(`
          UPDATE agent_workflows SET status = 'partial', error_code = ?, updated_at = ?, finished_at = ?
          WHERE workflow_id = ? AND status IN ('queued', 'running')
        `).run('workflow_interrupted_no_replay', now, now, row.workflow_id);
        this.insertAgentWorkflowEvent(row.workflow_id, 'workflow_recovered_interrupted', {
          from: existing.status,
          to: 'partial',
          errorCode: 'workflow_interrupted_no_replay',
          replay: false,
          action: 'explicit_resume_required',
        });
        this.db.exec('COMMIT');
        recovered += 1;
      } catch (error) {
        try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
        throw error;
      }
    }
    return recovered;
  }
}
