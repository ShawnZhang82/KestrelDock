import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  OPERATIONS_EVENT_CATEGORIES,
  OPERATIONS_EVENT_SEVERITIES,
  OPERATIONS_EVENT_SOURCES,
  OPERATIONS_RESOURCE_KINDS,
  createSystemOperationsEvent,
  normalizeTaskEvent,
  validateOperationsEventV1,
  type NewSystemOperationsEventInput,
  type OperationsEventQuery,
  type OperationsEventV1,
  type StoredOperationsEvent,
} from '../operations-events.js';
import {
  OPERATIONS_INCIDENT_RESOLUTION_CODES,
  OPERATIONS_INCIDENT_STATUSES,
  classifyOperationsIncidentEvent,
  operationsIncidentSeverityMax,
  validateOperationsIncidentV1,
  type OperationsIncidentEvidence,
  type OperationsIncidentQuery,
  type OperationsIncidentResolutionCode,
  type OperationsIncidentV1,
  type StoredOperationsIncident,
} from '../operations-incidents.js';
import {
  evaluateOperationProposalPolicy,
  fingerprintOperationProposal,
} from '../operation-proposal-policy.js';
import {
  isValidOperationRoleKey,
  validateOperationProposalV1,
  type OperationProposalSourceKind,
  type OperationProposalV1,
} from '../operation-proposals.js';
import { redactSensitiveJson, redactSensitiveText, redactSensitiveValue } from '../secret-hygiene.js';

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

const OPERATIONS_EVENT_SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const OPERATIONS_EVENT_TYPE = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9_]*)+$/;
const OPERATIONS_EVENT_ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

export interface StoredOperationProposal {
  tenantId?: string | null;
  proposal: OperationProposalV1;
  fingerprint: string;
  status: 'proposed' | 'approved' | 'superseded' | 'expired';
  approvedBy?: string;
  approvedAt?: string;
  policyVersion?: string;
}

export type OperationRunbookExecutionStatus = 'pending' | 'applied' | 'rolled_back' | 'failed';

export interface OperationRunbookExecutionRecord {
  tenantId?: string | null;
  executionId: string;
  proposalId: string;
  fingerprint: string;
  runbookId: 'set_role_concurrency_limit';
  nodeId: string;
  roleKey: string;
  previousLimit: number;
  targetLimit: number;
  previousOverride: number | null;
  approvedBy: string;
  executedBy: string;
  status: OperationRunbookExecutionStatus;
  startedAt: string;
  appliedAt?: string;
  rolledBackAt?: string;
  rollbackBy?: string;
  lastErrorCode?: string;
}

export const MAX_OPERATION_RUNBOOK_EXECUTION_RECORDS = 500;
export const MAX_PENDING_OPERATION_RUNBOOK_EXECUTIONS = 50;

export interface BeginOperationRunbookExecutionResult {
  record: OperationRunbookExecutionRecord;
  created: boolean;
}

export interface OperationsRepositoryOptions {
  nodeId: string | null;
  retentionDays: number;
  maxEvents: number;
}

export class OperationsRepository {
  private readonly db: DatabaseSync;
  private readonly nodeId: string | null;
  private readonly operationsEventRetentionDays: number;
  private readonly operationsEventMaxEvents: number;

  constructor(db: DatabaseSync, options: OperationsRepositoryOptions) {
    this.db = db;
    this.nodeId = options.nodeId;
    this.operationsEventRetentionDays = options.retentionDays;
    this.operationsEventMaxEvents = options.maxEvents;
  }

  private getOperationsTenantIdForRunId(runId: string | undefined): string | null {
    if (!runId) return null;
    try {
      const row = this.db.prepare(`
        SELECT json_extract(audit_context_json, '$.tenantId') AS tenant_id
        FROM tasks WHERE run_id = ? AND audit_context_json IS NOT NULL AND json_valid(audit_context_json)
      `).get(runId) as { tenant_id?: unknown } | undefined;
      return typeof row?.tenant_id === 'string' && row.tenant_id.length > 0 ? row.tenant_id : null;
    } catch {
      return null;
    }
  }

  private getOperationsTenantIdForEvent(event: OperationsEventV1): string | null {
    const taskTenant = this.getOperationsTenantIdForRunId(event.runId);
    if (taskTenant) return taskTenant;
    // Operation audit events are keyed by the persisted proposal ID. Resolve their
    // owner from the Proposal row rather than trusting event details or resource data.
    if (event.resource.kind === 'system') {
      const row = this.db.prepare('SELECT tenant_id FROM operation_proposals WHERE proposal_id = ?')
        .get(event.resource.id) as { tenant_id?: string | null } | undefined;
      return typeof row?.tenant_id === 'string' && row.tenant_id.length > 0 ? row.tenant_id : null;
    }
    return null;
  }

  public insertOperationsEvent(event: OperationsEventV1): boolean {
    const validated = validateOperationsEventV1(event);
    if (!validated) throw new Error('Invalid OperationsEventV1; refusing to persist');
    const tenantId = this.getOperationsTenantIdForEvent(validated);
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO operations_events (
        tenant_id, event_key, source_event_id, source_event_type, event_type, category, severity, source,
        occurred_at, occurred_at_ms, resource_kind, resource_id, run_id, node_id, trace_id,
        correlation_id, related_resources_json, details_json, event_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      tenantId, validated.eventKey, validated.sourceEventId, validated.sourceEventType, validated.eventType,
      validated.category, validated.severity, validated.source, validated.occurredAt,
      Date.parse(validated.occurredAt), validated.resource.kind, validated.resource.id,
      validated.runId ?? '', validated.nodeId, validated.traceId ?? null, validated.correlationId ?? null,
      JSON.stringify(validated.relatedResources), JSON.stringify(validated.details), JSON.stringify(validated),
    );
    const inserted = Number(result.changes) > 0;
    if (inserted) {
      this.db.prepare('UPDATE operations_event_state SET next_source_event_id = MAX(next_source_event_id, ?) WHERE id = 1')
        .run(validated.sourceEventId + 1);
      this.applyOperationsIncidentEvent(validated, tenantId);
    }
    return inserted;
  }

  /** Append an already normalized event. eventKey uniqueness makes retries idempotent. */
  public appendOperationsEvent(value: unknown): boolean {
    const event = validateOperationsEventV1(value);
    if (!event) throw new Error('Invalid OperationsEventV1; refusing to persist');
    this.db.exec('SAVEPOINT append_operations_event');
    try {
      const inserted = this.insertOperationsEvent(event);
      if (inserted) this.pruneOperationsEventsInTransaction(Date.now());
      this.db.exec('RELEASE SAVEPOINT append_operations_event');
      return inserted;
    } catch (error) {
      try { this.db.exec('ROLLBACK TO SAVEPOINT append_operations_event'); } catch { /* savepoint may already be rolled back */ }
      try { this.db.exec('RELEASE SAVEPOINT append_operations_event'); } catch { /* savepoint may already be released */ }
      throw error;
    }
  }

  /** Record a registered non-task event using a monotonic local source identity. */
  public recordOperationsEvent(input: NewSystemOperationsEventInput): OperationsEventV1 {
    if (this.nodeId && input.nodeId !== this.nodeId) throw new Error('Operations event nodeId does not match this StateStore');
    this.db.exec('SAVEPOINT record_operations_event');
    try {
      const row = this.db.prepare('SELECT next_source_event_id FROM operations_event_state WHERE id = 1').get() as { next_source_event_id: number } | undefined;
      const sourceEventId = Number(row?.next_source_event_id ?? 0);
      if (!Number.isSafeInteger(sourceEventId) || sourceEventId < 1 || sourceEventId >= Number.MAX_SAFE_INTEGER) {
        throw new RangeError('Operations event source sequence is exhausted');
      }
      this.db.prepare('UPDATE operations_event_state SET next_source_event_id = ? WHERE id = 1').run(sourceEventId + 1);
      const event = createSystemOperationsEvent(input, sourceEventId);
      if (!event) throw new Error('Unregistered or invalid system operations event');
      this.insertOperationsEvent(event);
      this.pruneOperationsEventsInTransaction(Date.now());
      this.db.exec('RELEASE SAVEPOINT record_operations_event');
      return event;
    } catch (error) {
      try { this.db.exec('ROLLBACK TO SAVEPOINT record_operations_event'); } catch { /* savepoint may already be rolled back */ }
      try { this.db.exec('RELEASE SAVEPOINT record_operations_event'); } catch { /* savepoint may already be released */ }
      throw error;
    }
  }

  public pruneOperationsEventsInTransaction(nowMs: number): { expiredDeleted: number; capDeleted: number; totalDeleted: number } {
    const cutoffMs = nowMs - this.operationsEventRetentionDays * 24 * 60 * 60 * 1000;
    const expiredDeleted = Number(this.db.prepare('DELETE FROM operations_events WHERE occurred_at_ms < ?').run(cutoffMs).changes);
    const countRow = this.db.prepare('SELECT event_count FROM operations_event_state WHERE id = 1').get() as { event_count: number } | undefined;
    const overflow = Math.max(0, Number(countRow?.event_count ?? 0) - this.operationsEventMaxEvents);
    const capDeleted = overflow > 0
      ? Number(this.db.prepare(`DELETE FROM operations_events WHERE id IN (
          SELECT id FROM operations_events ORDER BY occurred_at_ms ASC, id ASC LIMIT ?
        )`).run(overflow).changes)
      : 0;
    return { expiredDeleted, capDeleted, totalDeleted: expiredDeleted + capDeleted };
  }

  public pruneOperationsEvents(nowMs = Date.now()): { expiredDeleted: number; capDeleted: number; totalDeleted: number } {
    if (!Number.isFinite(nowMs)) throw new RangeError('nowMs must be finite');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const report = this.pruneOperationsEventsInTransaction(nowMs);
      this.db.exec('COMMIT');
      return report;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw error;
    }
  }

  public backfillOperationsIncidents(): void {
    const state = this.db.prepare('SELECT backfill_complete FROM operations_incident_state WHERE id = 1').get() as { backfill_complete: number } | undefined;
    if (state?.backfill_complete === 1) return;
    const rows = this.db.prepare('SELECT id, event_json FROM operations_events ORDER BY id ASC').all() as unknown as Array<{ id: number; event_json: string }>;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        try {
          const event = validateOperationsEventV1(JSON.parse(row.event_json));
          if (event) this.applyOperationsIncidentEvent(event, this.getOperationsTenantIdForRunId(event.runId));
        } catch { /* malformed legacy rows are skipped; event journal remains canonical */ }
      }
      this.db.prepare('UPDATE operations_incident_state SET backfill_complete = 1 WHERE id = 1').run();
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw error;
    }
  }

  public backfillOperationsEvents(): void {
    const state = this.db.prepare('SELECT backfill_complete FROM operations_event_state WHERE id = 1').get() as { backfill_complete: number } | undefined;
    if (state?.backfill_complete === 1) return;
    const rows = this.db.prepare(`
      SELECT id, ts, event_type, payload_json FROM task_events ORDER BY id DESC LIMIT ?
    `).all(this.operationsEventMaxEvents) as unknown as Array<{ id: number; ts: string; event_type: string; payload_json: string }>;
    rows.reverse();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        try {
          const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
          const normalized = normalizeTaskEvent({ id: Number(row.id), ts: row.ts, eventType: row.event_type, payload });
          if (normalized) this.insertOperationsEvent(normalized);
        } catch { /* malformed legacy rows are skipped; they remain in the canonical task event journal */ }
      }
      this.db.prepare(`UPDATE operations_event_state SET
        next_source_event_id = MAX(next_source_event_id, (SELECT COALESCE(MAX(id), 0) + 1 FROM task_events),
          (SELECT COALESCE(MAX(source_event_id), 0) + 1 FROM operations_events)),
        backfill_complete = 1 WHERE id = 1`).run();
      this.pruneOperationsEventsInTransaction(Date.now());
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw error;
    }
  }

  public getLatestOperationsEventByResource(
    resourceKind: OperationsEventQuery['resourceKind'],
    resourceId: string,
  ): StoredOperationsEvent | null {
    if (typeof resourceKind !== 'string' || !OPERATIONS_RESOURCE_KINDS.includes(resourceKind)
      || !OPERATIONS_EVENT_SAFE_ID.test(resourceId)) throw new RangeError('Invalid operations event resource lookup');
    const row = this.db.prepare(`
      SELECT id, event_json FROM operations_events
      WHERE resource_kind = ? AND resource_id = ? ORDER BY id DESC LIMIT 1
    `).get(resourceKind, resourceId) as { id: number; event_json: string } | undefined;
    if (!row) return null;
    const event = validateOperationsEventV1(JSON.parse(row.event_json));
    if (!event) throw new Error(`Stored operations event ${row.id} failed schema validation`);
    return { id: Number(row.id), event };
  }

  private incidentEvidence(event: OperationsEventV1): OperationsIncidentEvidence {
    return {
      eventKey: event.eventKey,
      eventType: event.eventType,
      summaryCode: event.summaryCode,
      severity: event.severity,
      occurredAt: event.occurredAt,
      details: { ...event.details },
    };
  }

  private appendIncidentEvidence(existingJson: string, event: OperationsEventV1): string {
    let evidence: OperationsIncidentEvidence[] = [];
    try {
      const parsed = JSON.parse(existingJson) as unknown;
      if (Array.isArray(parsed)) evidence = parsed as OperationsIncidentEvidence[];
    } catch { /* corrupted evidence is replaced with the current validated snapshot */ }
    return JSON.stringify([...evidence, this.incidentEvidence(event)].slice(-10));
  }

  private applyOperationsIncidentEvent(event: OperationsEventV1, tenantId: string | null): void {
    const action = classifyOperationsIncidentEvent(event);
    if (!action) return;
    const active = this.db.prepare(`
      SELECT * FROM operations_incidents
      WHERE incident_key = ? AND tenant_id IS ? AND status IN ('open', 'acknowledged')
      ORDER BY id DESC LIMIT 1
    `).get(action.incidentKey, tenantId) as Record<string, unknown> | undefined;
    if (action.action === 'resolve') {
      if (!active) return;
      const evidenceJson = this.appendIncidentEvidence(String(active['evidence_json']), event);
      const previousLastSeen = String(active['last_seen_at']);
      const lastSeenAt = Date.parse(event.occurredAt) >= Date.parse(previousLastSeen) ? event.occurredAt : previousLastSeen;
      this.db.prepare(`
        UPDATE operations_incidents SET status = 'resolved', resolved_at = ?, resolved_by = 'system',
          resolution_code = ?, last_seen_at = ?, occurrence_count = occurrence_count + 1,
          last_event_key = ?, evidence_json = ?, trace_id = COALESCE(?, trace_id),
          correlation_id = COALESCE(?, correlation_id)
        WHERE id = ?
      `).run(lastSeenAt, action.resolutionCode, lastSeenAt, event.eventKey, evidenceJson,
        event.traceId ?? null, event.correlationId ?? null, Number(active['id']));
      return;
    }
    if (active) {
      const evidenceJson = this.appendIncidentEvidence(String(active['evidence_json']), event);
      const previousLastSeen = String(active['last_seen_at']);
      const lastSeenAt = Date.parse(event.occurredAt) >= Date.parse(previousLastSeen) ? event.occurredAt : previousLastSeen;
      const severity = operationsIncidentSeverityMax(String(active['severity']) as OperationsEventV1['severity'], action.severity);
      this.db.prepare(`
        UPDATE operations_incidents SET severity = ?, last_seen_at = ?, occurrence_count = occurrence_count + 1,
          last_event_key = ?, evidence_json = ?, trace_id = COALESCE(?, trace_id),
          correlation_id = COALESCE(?, correlation_id)
        WHERE id = ?
      `).run(severity, lastSeenAt, event.eventKey, evidenceJson, event.traceId ?? null,
        event.correlationId ?? null, Number(active['id']));
      return;
    }
    const evidenceJson = JSON.stringify([this.incidentEvidence(event)]);
    this.db.prepare(`
      INSERT INTO operations_incidents (
        tenant_id, incident_key, title_code, category, severity, status, resource_kind, resource_id,
        run_id, node_id, trace_id, correlation_id, first_seen_at, last_seen_at,
        occurrence_count, first_event_key, last_event_key, evidence_json
      ) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    `).run(
      tenantId, action.incidentKey, action.titleCode, action.category, action.severity,
      action.resource.kind, action.resource.id, action.runId ?? '', action.nodeId,
      action.traceId ?? null, action.correlationId ?? null, event.occurredAt, event.occurredAt,
      event.eventKey, event.eventKey, evidenceJson,
    );
  }

  private parseOperationsIncidentRow(row: Record<string, unknown>): OperationsIncidentV1 {
    const value = {
      schemaVersion: 1,
      id: Number(row['id']),
      incidentKey: row['incident_key'],
      titleCode: row['title_code'],
      category: row['category'],
      severity: row['severity'],
      status: row['status'],
      resource: { kind: row['resource_kind'], id: row['resource_id'] },
      ...(row['run_id'] ? { runId: row['run_id'] } : {}),
      nodeId: row['node_id'],
      ...(row['trace_id'] ? { traceId: row['trace_id'] } : {}),
      ...(row['correlation_id'] ? { correlationId: row['correlation_id'] } : {}),
      firstSeenAt: row['first_seen_at'],
      lastSeenAt: row['last_seen_at'],
      occurrenceCount: Number(row['occurrence_count']),
      ...(row['acknowledged_at'] ? { acknowledgedAt: row['acknowledged_at'] } : {}),
      ...(row['acknowledged_by'] ? { acknowledgedBy: row['acknowledged_by'] } : {}),
      ...(row['resolved_at'] ? { resolvedAt: row['resolved_at'] } : {}),
      ...(row['resolved_by'] ? { resolvedBy: row['resolved_by'] } : {}),
      ...(row['resolution_code'] ? { resolutionCode: row['resolution_code'] } : {}),
      firstEventKey: row['first_event_key'],
      lastEventKey: row['last_event_key'],
      evidence: JSON.parse(String(row['evidence_json'])) as unknown,
    };
    const incident = validateOperationsIncidentV1(value);
    if (!incident) throw new Error(`Stored operations incident ${String(row['id'])} failed schema validation`);
    return incident;
  }

  private parseOperationProposalRow(row: Record<string, unknown>): StoredOperationProposal {
    let parsed: unknown;
    try { parsed = JSON.parse(String(row['proposal_json'])); }
    catch { throw new Error('Stored operation proposal JSON is invalid'); }
    const proposal = validateOperationProposalV1(parsed);
    const fingerprint = String(row['fingerprint']);
    if (!proposal || fingerprintOperationProposal(proposal) !== fingerprint) {
      throw new Error('Stored operation proposal failed schema or fingerprint validation');
    }
    const status = String(row['status']);
    if (!['proposed', 'approved', 'superseded', 'expired'].includes(status)) {
      throw new Error('Stored operation proposal status is invalid');
    }
    return {
      tenantId: typeof row['tenant_id'] === 'string' ? String(row['tenant_id']) : null,
      proposal,
      fingerprint,
      status: status as StoredOperationProposal['status'],
      ...(typeof row['approved_by'] === 'string' ? { approvedBy: row['approved_by'] } : {}),
      ...(typeof row['approved_at'] === 'string' ? { approvedAt: row['approved_at'] } : {}),
      ...(typeof row['policy_version'] === 'string' ? { policyVersion: row['policy_version'] } : {}),
    };
  }

  public registerOperationProposals(values: readonly unknown[], replaceSourceKind: OperationProposalSourceKind = 'scaling_recommendation', tenantId: string | null = null): number {
    if (tenantId !== null && (typeof tenantId !== 'string' || !OPERATIONS_EVENT_SAFE_ID.test(tenantId))) throw new RangeError('Invalid operation proposal Tenant owner');
    if (!Array.isArray(values) || values.length > 100) throw new RangeError('Operation proposal batch must contain at most 100 items');
    const proposals = values.map((value) => validateOperationProposalV1(value));
    if (proposals.some((proposal) => !proposal)) throw new RangeError('Operation proposal batch contains an invalid proposal');
    this.db.exec('SAVEPOINT register_operation_proposals');
    try {
      const pendingRows = this.db.prepare("SELECT proposal_id, proposal_json FROM operation_proposals WHERE status = 'proposed' AND tenant_id IS ?").all(tenantId) as unknown as Array<Record<string, unknown>>;
      const supersede = this.db.prepare("UPDATE operation_proposals SET status = 'superseded' WHERE proposal_id = ? AND status = 'proposed' AND tenant_id IS ?");
      for (const row of pendingRows) {
        try {
          const parsed = JSON.parse(String(row['proposal_json'])) as { source?: { kind?: string } };
          if (parsed.source?.kind === replaceSourceKind) supersede.run(String(row['proposal_id']), tenantId);
        } catch {
          supersede.run(String(row['proposal_id']), tenantId);
        }
      }
      const insert = this.db.prepare(`
        INSERT INTO operation_proposals (
          proposal_id, tenant_id, proposal_json, fingerprint, generated_at, valid_until, status
        ) VALUES (?, ?, ?, ?, ?, ?, 'proposed')
        ON CONFLICT(proposal_id) DO UPDATE SET
          proposal_json = excluded.proposal_json,
          fingerprint = excluded.fingerprint,
          generated_at = excluded.generated_at,
          valid_until = excluded.valid_until,
          status = CASE WHEN operation_proposals.status = 'approved'
            AND operation_proposals.fingerprint = excluded.fingerprint THEN 'approved' ELSE 'proposed' END,
          approved_by = CASE WHEN operation_proposals.status = 'approved'
            AND operation_proposals.fingerprint = excluded.fingerprint THEN operation_proposals.approved_by ELSE NULL END,
          approved_at = CASE WHEN operation_proposals.status = 'approved'
            AND operation_proposals.fingerprint = excluded.fingerprint THEN operation_proposals.approved_at ELSE NULL END,
          policy_version = CASE WHEN operation_proposals.status = 'approved'
            AND operation_proposals.fingerprint = excluded.fingerprint THEN operation_proposals.policy_version ELSE NULL END
      `);
      for (const proposal of proposals as OperationProposalV1[]) {
        const fingerprint = fingerprintOperationProposal(proposal);
        if (!fingerprint) throw new Error('Unable to fingerprint validated operation proposal');
        const existing = this.db.prepare('SELECT tenant_id FROM operation_proposals WHERE proposal_id = ?').get(proposal.id) as { tenant_id?: string | null } | undefined;
        if (existing && (existing.tenant_id ?? null) !== tenantId) throw new Error('Operation proposal owner cannot be changed across Tenant scopes');
        insert.run(proposal.id, tenantId, JSON.stringify(proposal), fingerprint, proposal.generatedAt, proposal.validUntil);
      }
      this.db.prepare("DELETE FROM operation_proposals WHERE status = 'superseded' AND tenant_id IS ?").run(tenantId);
      this.db.prepare(`
        DELETE FROM operation_proposals WHERE tenant_id IS ? AND proposal_id IN (
          SELECT proposal_id FROM operation_proposals WHERE tenant_id IS ? ORDER BY generated_at DESC LIMIT -1 OFFSET 500
        )
      `).run(tenantId, tenantId);
      this.db.exec('RELEASE SAVEPOINT register_operation_proposals');
      return proposals.length;
    } catch (error) {
      this.db.exec('ROLLBACK TO SAVEPOINT register_operation_proposals');
      this.db.exec('RELEASE SAVEPOINT register_operation_proposals');
      throw error;
    }
  }

  public getOperationProposal(proposalId: string, tenantId?: string | null): StoredOperationProposal | null {
    if (typeof proposalId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,191}$/.test(proposalId)
      || proposalId.includes('..') || proposalId.includes('//')) throw new RangeError('Invalid operation proposal id');
    const row = (tenantId === undefined
      ? this.db.prepare('SELECT * FROM operation_proposals WHERE proposal_id = ?').get(proposalId)
      : this.db.prepare('SELECT * FROM operation_proposals WHERE proposal_id = ? AND tenant_id IS ?').get(proposalId, tenantId)) as Record<string, unknown> | undefined;
    return row ? this.parseOperationProposalRow(row) : null;
  }

  public listOperationProposals(limit = 100, now = new Date().toISOString(), tenantId?: string | null): StoredOperationProposal[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || !OPERATIONS_EVENT_ISO_TIMESTAMP.test(now) || !Number.isFinite(Date.parse(now))) {
      throw new RangeError('Invalid operation proposal list query');
    }
    if (tenantId === undefined) {
      this.db.prepare(`UPDATE operation_proposals SET status = 'expired'
        WHERE status IN ('proposed', 'approved') AND valid_until <= ?`).run(now);
    } else {
      this.db.prepare(`UPDATE operation_proposals SET status = 'expired'
        WHERE tenant_id IS ? AND status IN ('proposed', 'approved') AND valid_until <= ?`).run(tenantId, now);
    }
    const rows = (tenantId === undefined
      ? this.db.prepare(`SELECT * FROM operation_proposals WHERE status IN ('proposed', 'approved') ORDER BY generated_at DESC LIMIT ?`).all(limit)
      : this.db.prepare(`SELECT * FROM operation_proposals WHERE tenant_id IS ? AND status IN ('proposed', 'approved') ORDER BY generated_at DESC LIMIT ?`).all(tenantId, limit)) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.parseOperationProposalRow(row));
  }

  public approveOperationProposal(
    proposalId: string,
    expectedFingerprint: string,
    actorId: string,
    policyVersion: string,
    at = new Date().toISOString(),
  ): StoredOperationProposal | null {
    if (typeof expectedFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(expectedFingerprint)
      || !OPERATIONS_EVENT_SAFE_ID.test(actorId) || !/^\d+\.\d+\.\d+$/.test(policyVersion)
      || !OPERATIONS_EVENT_ISO_TIMESTAMP.test(at) || !Number.isFinite(Date.parse(at))) {
      throw new RangeError('Invalid operation proposal approval');
    }
    this.db.exec('SAVEPOINT approve_operation_proposal');
    try {
      const current = this.getOperationProposal(proposalId);
      if (!current || current.fingerprint !== expectedFingerprint
        || Date.parse(current.proposal.validUntil) <= Date.parse(at)) {
        this.db.exec('RELEASE SAVEPOINT approve_operation_proposal');
        return null;
      }
      if (evaluateOperationProposalPolicy(current.proposal, new Date(at)).decision === 'blocked') {
        this.db.exec('RELEASE SAVEPOINT approve_operation_proposal');
        return null;
      }
      if (current.status === 'approved') {
        this.db.exec('RELEASE SAVEPOINT approve_operation_proposal');
        return current;
      }
      if (current.status !== 'proposed') {
        this.db.exec('RELEASE SAVEPOINT approve_operation_proposal');
        return null;
      }
      const update = this.db.prepare(`UPDATE operation_proposals SET status = 'approved', approved_by = ?, approved_at = ?, policy_version = ?
        WHERE proposal_id = ? AND fingerprint = ? AND status = 'proposed' AND valid_until > ?`)
        .run(actorId, at, policyVersion, proposalId, expectedFingerprint, at);
      this.db.exec('RELEASE SAVEPOINT approve_operation_proposal');
      if (Number(update.changes) !== 1) return null;
      return this.getOperationProposal(proposalId);
    } catch (error) {
      this.db.exec('ROLLBACK TO SAVEPOINT approve_operation_proposal');
      this.db.exec('RELEASE SAVEPOINT approve_operation_proposal');
      throw error;
    }
  }

  private parseOperationRunbookExecutionRow(row: Record<string, unknown>): OperationRunbookExecutionRecord {
    const proposalId = String(row['proposal_id']);
    const fingerprint = String(row['fingerprint']);
    const executionId = String(row['execution_id']);
    const nodeId = String(row['node_id']);
    const roleKey = String(row['role_key']);
    const previousLimit = Number(row['previous_limit']);
    const targetLimit = Number(row['target_limit']);
    const previousOverride = row['previous_override'] === null ? null : Number(row['previous_override']);
    const approvedBy = String(row['approved_by']);
    const executedBy = String(row['executed_by']);
    const status = String(row['status']);
    const startedAt = String(row['started_at']);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,191}$/.test(proposalId) || proposalId.includes('..')
      || !/^[a-f0-9]{64}$/.test(fingerprint) || executionId !== `${proposalId}:${fingerprint}`
      || String(row['runbook_id']) !== 'set_role_concurrency_limit'
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(nodeId)
      || !isValidOperationRoleKey(roleKey)
      || !Number.isSafeInteger(previousLimit) || previousLimit < 1 || previousLimit > 63
      || !Number.isSafeInteger(targetLimit) || targetLimit !== previousLimit + 1 || targetLimit > 64
      || (previousOverride !== null && (!Number.isSafeInteger(previousOverride) || previousOverride !== previousLimit))
      || !OPERATIONS_EVENT_SAFE_ID.test(approvedBy) || !OPERATIONS_EVENT_SAFE_ID.test(executedBy)
      || !['pending', 'applied', 'rolled_back', 'failed'].includes(status)
      || !OPERATIONS_EVENT_ISO_TIMESTAMP.test(startedAt) || !Number.isFinite(Date.parse(startedAt))) {
      throw new Error('Stored operation runbook execution failed validation');
    }
    const appliedAt = typeof row['applied_at'] === 'string' ? row['applied_at'] : undefined;
    const rolledBackAt = typeof row['rolled_back_at'] === 'string' ? row['rolled_back_at'] : undefined;
    const rollbackBy = typeof row['rollback_by'] === 'string' ? row['rollback_by'] : undefined;
    const lastErrorCode = typeof row['last_error_code'] === 'string' ? row['last_error_code'] : undefined;
    if ((appliedAt && (!OPERATIONS_EVENT_ISO_TIMESTAMP.test(appliedAt) || !Number.isFinite(Date.parse(appliedAt))))
      || (rolledBackAt && (!OPERATIONS_EVENT_ISO_TIMESTAMP.test(rolledBackAt) || !Number.isFinite(Date.parse(rolledBackAt))))
      || (rollbackBy && !OPERATIONS_EVENT_SAFE_ID.test(rollbackBy))
      || (lastErrorCode && !/^[a-z0-9_]{1,64}$/.test(lastErrorCode))) {
      throw new Error('Stored operation runbook execution metadata failed validation');
    }
    return {
      tenantId: typeof row['tenant_id'] === 'string' ? String(row['tenant_id']) : null,
      executionId, proposalId, fingerprint, runbookId: 'set_role_concurrency_limit', nodeId, roleKey,
      previousLimit, targetLimit, previousOverride, approvedBy, executedBy,
      status: status as OperationRunbookExecutionStatus, startedAt,
      ...(appliedAt ? { appliedAt } : {}),
      ...(rolledBackAt ? { rolledBackAt } : {}),
      ...(rollbackBy ? { rollbackBy } : {}),
      ...(lastErrorCode ? { lastErrorCode } : {}),
    };
  }

  private getOperationRunbookExecutionById(executionId: string, tenantId?: string | null): OperationRunbookExecutionRecord | null {
    const row = (tenantId === undefined
      ? this.db.prepare('SELECT * FROM operation_runbook_executions WHERE execution_id = ?').get(executionId)
      : this.db.prepare('SELECT * FROM operation_runbook_executions WHERE execution_id = ? AND tenant_id IS ?').get(executionId, tenantId)) as Record<string, unknown> | undefined;
    return row ? this.parseOperationRunbookExecutionRow(row) : null;
  }

  public getOperationRunbookExecution(proposalId: string, fingerprint: string, tenantId?: string | null): OperationRunbookExecutionRecord | null {
    if (typeof proposalId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,191}$/.test(proposalId)
      || proposalId.includes('..') || typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) {
      throw new RangeError('Invalid operation runbook execution key');
    }
    return this.getOperationRunbookExecutionById(`${proposalId}:${fingerprint}`, tenantId);
  }

  public beginOperationRunbookExecution(input: {
    proposalId: string;
    fingerprint: string;
    nodeId: string;
    roleKey: string;
    previousLimit: number;
    targetLimit: number;
    previousOverride: number | null;
    approvedBy: string;
    executedBy: string;
    startedAt?: string;
  }): BeginOperationRunbookExecutionResult {
    const startedAt = input.startedAt ?? new Date().toISOString();
    if (typeof input.proposalId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,191}$/.test(input.proposalId)
      || input.proposalId.includes('..') || !/^[a-f0-9]{64}$/.test(input.fingerprint)
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.nodeId) || !isValidOperationRoleKey(input.roleKey)
      || !Number.isSafeInteger(input.previousLimit) || input.previousLimit < 1 || input.previousLimit > 63
      || !Number.isSafeInteger(input.targetLimit) || input.targetLimit !== input.previousLimit + 1 || input.targetLimit > 64
      || (input.previousOverride !== null && (!Number.isSafeInteger(input.previousOverride) || input.previousOverride !== input.previousLimit))
      || !OPERATIONS_EVENT_SAFE_ID.test(input.approvedBy) || !OPERATIONS_EVENT_SAFE_ID.test(input.executedBy)
      || !OPERATIONS_EVENT_ISO_TIMESTAMP.test(startedAt) || !Number.isFinite(Date.parse(startedAt))) {
      throw new RangeError('Invalid operation runbook execution request');
    }
    const stored = this.getOperationProposal(input.proposalId);
    if (!stored || stored.status !== 'approved' || stored.fingerprint !== input.fingerprint
      || Date.parse(stored.proposal.validUntil) <= Date.parse(startedAt)
      || evaluateOperationProposalPolicy(stored.proposal, new Date(startedAt)).decision === 'blocked'
      || stored.approvedBy !== input.approvedBy || stored.proposal.source.kind !== 'operator_request'
      || stored.proposal.action.kind !== 'set_role_concurrency_limit'
      || stored.proposal.action.target.nodeId !== input.nodeId || stored.proposal.action.target.roleKey !== input.roleKey
      || stored.proposal.action.parameters.previousLimit !== input.previousLimit
      || stored.proposal.action.parameters.targetLimit !== input.targetLimit
      || stored.proposal.action.parameters.previousOverride !== input.previousOverride) {
      throw new Error('Runbook execution must match an approved role concurrency proposal');
    }
    const executionId = `${input.proposalId}:${input.fingerprint}`;
    const existing = this.getOperationRunbookExecutionById(executionId);
    if (existing) return { record: existing, created: false };
    const pendingCountRow = this.db.prepare("SELECT COUNT(*) AS count FROM operation_runbook_executions WHERE status = 'pending'").get() as Record<string, unknown> | undefined;
    const pendingCount = Number(pendingCountRow?.['count'] ?? 0);
    if (pendingCount >= MAX_PENDING_OPERATION_RUNBOOK_EXECUTIONS) throw new Error('Too many pending operation runbook executions');
    const insert = this.db.prepare(`INSERT INTO operation_runbook_executions (
      execution_id, tenant_id, proposal_id, fingerprint, runbook_id, node_id, role_key, previous_limit,
      target_limit, previous_override, approved_by, executed_by, status, started_at
    ) VALUES (?, ?, ?, ?, 'set_role_concurrency_limit', ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    ON CONFLICT(proposal_id, fingerprint) DO NOTHING`).run(
      executionId, stored.tenantId ?? null, input.proposalId, input.fingerprint, input.nodeId, input.roleKey,
      input.previousLimit, input.targetLimit, input.previousOverride, input.approvedBy, input.executedBy, startedAt,
    );
    const record = this.getOperationRunbookExecutionById(executionId);
    if (!record) throw new Error('Unable to persist operation runbook execution intent');
    if (Number(insert.changes) === 1) {
      const terminalRetention = Math.max(0, MAX_OPERATION_RUNBOOK_EXECUTION_RECORDS - pendingCount - 1);
      this.db.prepare(`DELETE FROM operation_runbook_executions
        WHERE status IN ('applied', 'rolled_back', 'failed') AND tenant_id IS ? AND execution_id IN (
          SELECT execution_id FROM operation_runbook_executions
          WHERE status IN ('applied', 'rolled_back', 'failed') AND tenant_id IS ?
          ORDER BY started_at DESC LIMIT -1 OFFSET ?
        )`).run(stored.tenantId ?? null, stored.tenantId ?? null, terminalRetention);
    }
    return { record, created: Number(insert.changes) === 1 };
  }

  public completeOperationRunbookExecution(proposalId: string, fingerprint: string, appliedAt = new Date().toISOString()): OperationRunbookExecutionRecord | null {
    if (!OPERATIONS_EVENT_ISO_TIMESTAMP.test(appliedAt) || !Number.isFinite(Date.parse(appliedAt))) throw new RangeError('Invalid runbook applied timestamp');
    const executionId = `${proposalId}:${fingerprint}`;
    this.db.prepare(`UPDATE operation_runbook_executions SET status = 'applied', applied_at = ?
      WHERE execution_id = ? AND status = 'pending'`).run(appliedAt, executionId);
    const record = this.getOperationRunbookExecution(proposalId, fingerprint);
    return record?.status === 'applied' ? record : null;
  }

  public failOperationRunbookExecution(proposalId: string, fingerprint: string, errorCode: string): OperationRunbookExecutionRecord | null {
    if (!/^[a-z0-9_]{1,64}$/.test(errorCode)) throw new RangeError('Invalid runbook execution error code');
    this.db.prepare(`UPDATE operation_runbook_executions SET status = 'failed', last_error_code = ?
      WHERE proposal_id = ? AND fingerprint = ? AND status = 'pending'`).run(errorCode, proposalId, fingerprint);
    const record = this.getOperationRunbookExecution(proposalId, fingerprint);
    return record?.status === 'failed' ? record : null;
  }

  public rollbackOperationRunbookExecution(
    proposalId: string,
    fingerprint: string,
    rollbackBy: string,
    rolledBackAt = new Date().toISOString(),
  ): OperationRunbookExecutionRecord | null {
    if (!OPERATIONS_EVENT_SAFE_ID.test(rollbackBy) || !OPERATIONS_EVENT_ISO_TIMESTAMP.test(rolledBackAt)
      || !Number.isFinite(Date.parse(rolledBackAt))) throw new RangeError('Invalid runbook rollback metadata');
    this.db.prepare(`UPDATE operation_runbook_executions SET status = 'rolled_back', rollback_by = ?, rolled_back_at = ?
      WHERE proposal_id = ? AND fingerprint = ? AND status = 'applied'`).run(rollbackBy, rolledBackAt, proposalId, fingerprint);
    const record = this.getOperationRunbookExecution(proposalId, fingerprint);
    return record?.status === 'rolled_back' ? record : null;
  }

  public listOperationRunbookExecutions(limit = 100, tenantId?: string | null): OperationRunbookExecutionRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError('Runbook execution limit must be from 1 to 100');
    const rows = (tenantId === undefined
      ? this.db.prepare('SELECT * FROM operation_runbook_executions ORDER BY started_at DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT * FROM operation_runbook_executions WHERE tenant_id IS ? ORDER BY started_at DESC LIMIT ?').all(tenantId, limit)) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => this.parseOperationRunbookExecutionRow(row));
  }

  public getOperationsIncident(id: number, tenantId?: string | null): OperationsIncidentV1 | null {
    if (!Number.isSafeInteger(id) || id < 1) throw new RangeError('Operations incident id must be a positive safe integer');
    const row = (tenantId === undefined
      ? this.db.prepare('SELECT * FROM operations_incidents WHERE id = ?').get(id)
      : this.db.prepare('SELECT * FROM operations_incidents WHERE id = ? AND tenant_id IS ?').get(id, tenantId)) as Record<string, unknown> | undefined;
    return row ? this.parseOperationsIncidentRow(row) : null;
  }

  public listOperationsIncidents(query: OperationsIncidentQuery = {}): { items: StoredOperationsIncident[]; nextAfterId: number; hasMore: boolean } {
    const limit = query.limit ?? 100;
    const afterId = query.afterId ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError('Operations incident limit must be from 1 to 500');
    if (!Number.isSafeInteger(afterId) || afterId < 0) throw new RangeError('Operations incident afterId must be a non-negative safe integer');
    const clauses = ['id > ?'];
    const params: Array<string | number> = [afterId];
    if (query.tenantId === null) clauses.push('tenant_id IS NULL');
    else if (typeof query.tenantId === 'string') { clauses.push('tenant_id = ?'); params.push(query.tenantId); }
    const enumFilters: Array<[keyof OperationsIncidentQuery, readonly string[], string]> = [
      ['status', OPERATIONS_INCIDENT_STATUSES, 'status'],
      ['category', OPERATIONS_EVENT_CATEGORIES, 'category'],
      ['severity', OPERATIONS_EVENT_SEVERITIES, 'severity'],
      ['resourceKind', OPERATIONS_RESOURCE_KINDS, 'resource_kind'],
    ];
    for (const [key, allowed, column] of enumFilters) {
      const value = query[key];
      if (value !== undefined) {
        if (typeof value !== 'string' || !allowed.includes(value)) throw new RangeError(`Invalid operations incident ${key}`);
        clauses.push(`${column} = ?`); params.push(value);
      }
    }
    const idFilters: Array<[keyof OperationsIncidentQuery, string]> = [
      ['resourceId', 'resource_id'], ['runId', 'run_id'], ['nodeId', 'node_id'],
    ];
    for (const [key, column] of idFilters) {
      const value = query[key];
      if (value !== undefined) {
        if (typeof value !== 'string' || !OPERATIONS_EVENT_SAFE_ID.test(value)) throw new RangeError(`Invalid operations incident ${key}`);
        clauses.push(`${column} = ?`); params.push(value);
      }
    }
    const rows = this.db.prepare(`
      SELECT * FROM operations_incidents WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT ?
    `).all(...params, limit + 1) as unknown as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => ({ id: Number(row['id']), incident: this.parseOperationsIncidentRow(row) }));
    return { items, nextAfterId: items.at(-1)?.id ?? afterId, hasMore };
  }

  public acknowledgeOperationsIncident(id: number, actorId: string, at = new Date().toISOString(), tenantId?: string | null): OperationsIncidentV1 {
    if (!Number.isSafeInteger(id) || id < 1 || !OPERATIONS_EVENT_SAFE_ID.test(actorId)
      || !OPERATIONS_EVENT_ISO_TIMESTAMP.test(at) || !Number.isFinite(Date.parse(at))) {
      throw new RangeError('Invalid operations incident acknowledgement');
    }
    this.db.exec('SAVEPOINT acknowledge_operations_incident');
    try {
      const row = (tenantId === undefined
        ? this.db.prepare('SELECT * FROM operations_incidents WHERE id = ?').get(id)
        : this.db.prepare('SELECT * FROM operations_incidents WHERE id = ? AND tenant_id IS ?').get(id, tenantId)) as Record<string, unknown> | undefined;
      if (!row) throw new Error('Operations incident not found');
      if (row['status'] === 'resolved') throw new Error('Resolved operations incidents cannot be acknowledged');
      if (row['status'] === 'open') {
        this.db.prepare(`UPDATE operations_incidents SET status = 'acknowledged', acknowledged_at = ?, acknowledged_by = ? WHERE id = ?`)
          .run(at, actorId, id);
      }
      this.db.exec('RELEASE SAVEPOINT acknowledge_operations_incident');
      const incident = this.getOperationsIncident(id, tenantId);
      if (!incident) throw new Error('Operations incident disappeared after acknowledgement');
      return incident;
    } catch (error) {
      try { this.db.exec('ROLLBACK TO SAVEPOINT acknowledge_operations_incident'); } catch { /* savepoint may already be rolled back */ }
      try { this.db.exec('RELEASE SAVEPOINT acknowledge_operations_incident'); } catch { /* savepoint may already be released */ }
      throw error;
    }
  }

  public resolveOperationsIncident(
    id: number,
    actorId: string,
    resolutionCode: OperationsIncidentResolutionCode,
    at = new Date().toISOString(),
    tenantId?: string | null,
  ): OperationsIncidentV1 {
    if (!Number.isSafeInteger(id) || id < 1 || !OPERATIONS_EVENT_SAFE_ID.test(actorId)
      || !OPERATIONS_INCIDENT_RESOLUTION_CODES.includes(resolutionCode)
      || !OPERATIONS_EVENT_ISO_TIMESTAMP.test(at) || !Number.isFinite(Date.parse(at))) {
      throw new RangeError('Invalid operations incident resolution');
    }
    this.db.exec('SAVEPOINT resolve_operations_incident');
    try {
      const row = (tenantId === undefined
        ? this.db.prepare('SELECT * FROM operations_incidents WHERE id = ?').get(id)
        : this.db.prepare('SELECT * FROM operations_incidents WHERE id = ? AND tenant_id IS ?').get(id, tenantId)) as Record<string, unknown> | undefined;
      if (!row) throw new Error('Operations incident not found');
      if (row['status'] === 'resolved') {
        if (row['resolution_code'] !== resolutionCode) throw new Error('Operations incident is already resolved with a different resolution');
      } else {
        this.db.prepare(`UPDATE operations_incidents SET status = 'resolved', resolved_at = ?, resolved_by = ?, resolution_code = ? WHERE id = ?`)
          .run(at, actorId, resolutionCode, id);
      }
      this.db.exec('RELEASE SAVEPOINT resolve_operations_incident');
      const incident = this.getOperationsIncident(id, tenantId);
      if (!incident) throw new Error('Operations incident disappeared after resolution');
      return incident;
    } catch (error) {
      try { this.db.exec('ROLLBACK TO SAVEPOINT resolve_operations_incident'); } catch { /* savepoint may already be rolled back */ }
      try { this.db.exec('RELEASE SAVEPOINT resolve_operations_incident'); } catch { /* savepoint may already be released */ }
      throw error;
    }
  }

  public getOperationsEventCount(): number {
    const row = this.db.prepare('SELECT event_count FROM operations_event_state WHERE id = 1').get() as { event_count: number } | undefined;
    return Number(row?.event_count ?? 0);
  }

  /** Bounded, ID-cursor query over the normalized local operations-event journal. */
  public listLatestOperationsEvents(limit = 100, tenantId?: string | null): StoredOperationsEvent[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError('Latest operations event limit must be from 1 to 500');
    const rows = (tenantId === undefined
      ? this.db.prepare('SELECT id, event_json FROM operations_events ORDER BY id DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT id, event_json FROM operations_events WHERE tenant_id IS ? ORDER BY id DESC LIMIT ?').all(tenantId, limit)) as unknown as Array<{ id: number; event_json: string }>;
    return rows.map((row) => {
      const event = validateOperationsEventV1(JSON.parse(row.event_json));
      if (!event) throw new Error(`Stored operations event ${row.id} failed schema validation`);
      return { id: Number(row.id), event };
    });
  }

  public listOperationsEvents(query: OperationsEventQuery = {}): { items: StoredOperationsEvent[]; nextAfterId: number; hasMore: boolean } {
    const limit = query.limit ?? 100;
    const afterId = query.afterId ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError('Operations event limit must be from 1 to 500');
    if (!Number.isSafeInteger(afterId) || afterId < 0) throw new RangeError('Operations event afterId must be a non-negative safe integer');
    const clauses = ['id > ?'];
    const params: Array<string | number> = [afterId];
    if (query.tenantId === null) clauses.push('tenant_id IS NULL');
    else if (typeof query.tenantId === 'string') { clauses.push('tenant_id = ?'); params.push(query.tenantId); }
    const enumFilters: Array<[keyof OperationsEventQuery, readonly string[], string]> = [
      ['category', OPERATIONS_EVENT_CATEGORIES, 'category'],
      ['severity', OPERATIONS_EVENT_SEVERITIES, 'severity'],
      ['source', OPERATIONS_EVENT_SOURCES, 'source'],
      ['resourceKind', OPERATIONS_RESOURCE_KINDS, 'resource_kind'],
    ];
    for (const [key, allowed, column] of enumFilters) {
      const value = query[key];
      if (value !== undefined) {
        if (typeof value !== 'string' || !allowed.includes(value)) throw new RangeError(`Invalid operations event ${key}`);
        clauses.push(`${column} = ?`); params.push(value);
      }
    }
    const stringFilters: Array<[keyof OperationsEventQuery, string]> = [
      ['eventType', 'event_type'], ['resourceId', 'resource_id'], ['runId', 'run_id'],
      ['nodeId', 'node_id'], ['traceId', 'trace_id'],
    ];
    for (const [key, column] of stringFilters) {
      const value = query[key];
      if (value !== undefined) {
        if (typeof value !== 'string') throw new RangeError(`Invalid operations event ${key}`);
        const valid = key === 'eventType'
          ? OPERATIONS_EVENT_TYPE.test(value)
          : OPERATIONS_EVENT_SAFE_ID.test(value);
        if (!valid) throw new RangeError(`Invalid operations event ${key}`);
        clauses.push(`${column} = ?`); params.push(value);
      }
    }
    if (query.since !== undefined) {
      const sinceMs = typeof query.since === 'string' ? Date.parse(query.since) : Number.NaN;
      if (typeof query.since !== 'string' || !OPERATIONS_EVENT_ISO_TIMESTAMP.test(query.since) || !Number.isFinite(sinceMs)) throw new RangeError('Invalid operations event since');
      clauses.push('occurred_at_ms >= ?'); params.push(sinceMs);
    }
    if (query.until !== undefined) {
      const untilMs = typeof query.until === 'string' ? Date.parse(query.until) : Number.NaN;
      if (typeof query.until !== 'string' || !OPERATIONS_EVENT_ISO_TIMESTAMP.test(query.until) || !Number.isFinite(untilMs)) throw new RangeError('Invalid operations event until');
      clauses.push('occurred_at_ms <= ?'); params.push(untilMs);
    }
    if (query.since && query.until && Date.parse(query.since) > Date.parse(query.until)) throw new RangeError('Operations event since must not be later than until');
    const rows = this.db.prepare(`
      SELECT id, event_json FROM operations_events WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT ?
    `).all(...params, limit + 1) as unknown as Array<{ id: number; event_json: string }>;
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => {
      const event = validateOperationsEventV1(JSON.parse(row.event_json));
      if (!event) throw new Error(`Stored operations event ${row.id} failed schema validation`);
      return { id: Number(row.id), event };
    });
    return { items, nextAfterId: items.at(-1)?.id ?? afterId, hasMore };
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
}
