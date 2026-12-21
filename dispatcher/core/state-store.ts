import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { redactSensitiveJson, redactSensitiveText, redactSensitiveValue } from './secret-hygiene.js';
import { METRIC_DEFINITIONS, stableMetricSubjectId, taskMetricsToSamples, validateMetricSample } from './metrics.js';
import {
  DEFAULT_OPERATIONS_EVENT_MAX_EVENTS, DEFAULT_OPERATIONS_EVENT_RETENTION_DAYS,
  OPERATIONS_EVENT_CATEGORIES, OPERATIONS_EVENT_SEVERITIES, OPERATIONS_EVENT_SOURCES, OPERATIONS_RESOURCE_KINDS,
  createSystemOperationsEvent, normalizeTaskEvent, validateOperationsEventV1,
  type NewSystemOperationsEventInput, type OperationsEventQuery, type OperationsEventV1, type StoredOperationsEvent,
} from './operations-events.js';
import { evaluateOperationProposalPolicy, fingerprintOperationProposal } from './operation-proposal-policy.js';
import { isValidOperationRoleKey, validateOperationProposalV1, type OperationProposalV1, type OperationProposalSourceKind } from './operation-proposals.js';
import {
  OPERATIONS_INCIDENT_RESOLUTION_CODES, OPERATIONS_INCIDENT_STATUSES,
  classifyOperationsIncidentEvent, operationsIncidentSeverityMax, validateOperationsIncidentV1,
  type OperationsIncidentEvidence, type OperationsIncidentQuery, type OperationsIncidentResolutionCode,
  type OperationsIncidentV1, type StoredOperationsIncident,
} from './operations-incidents.js';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentExecutionCheckpointRecord,
  PersistedAgentLocalPlanRecord,
  PersistedRecoveryPlanRecord,
  PersistedTaskContractRecord,
  PersistedVerificationResultRecord,
  ScopedContextEntryRecord,
} from './execution-fabric-hook.js';
import type {
  PersistedWorkflowArtifactRecord,
  PersistedWorkflowRunRecord,
  PersistedWorkflowRunSnapshotRecord,
  PersistedWorkflowVersionRecord,
  WorkflowCatalogAuditEventRecord,
  WorkflowDefinitionRecord,
  WorkflowLifecycleStateRecord,
  WorkflowRunEventRecord,
  WorkflowRunStatusRecord,
  WorkflowStageExecutionStateRecord,
} from './workflow-platform-hook.js';
import type {
  ApprovalStatus,
  AgentWorkflowEvent,
  AgentWorkflowRecord,
  AgentWorkflowStatus,
  ArtifactEntry,
  RunAuditRecord,
  TaskAuditContext,
  TaskMetrics,
  MetricSampleV1,
  MetricSubjectKind,
  TaskRecord,
  TaskStatus,
  WorkspaceProvider,
} from './types.js';

const COPY_ON_WRITE_MIN_SIZE_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_ARTIFACT_REDACTION_READ_BYTES = 64 * 1024 * 1024;
const MAX_EVENT_MIRROR_REBUILD_BYTES = 64 * 1024 * 1024;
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

export interface EventMirrorRepairReport {
  checked: number;
  repaired: number;
  failed: number;
}

export interface MetricSampleQuery {
  name?: string;
  subjectKind?: MetricSubjectKind;
  subjectId?: string;
  since?: string;
  until?: string;
  afterId?: number;
  limit?: number;
}

export interface StoredMetricSample {
  id: number;
  sample: MetricSampleV1;
}

export interface MetricSamplePruneReport {
  expiredDeleted: number;
  capDeleted: number;
  totalDeleted: number;
}
const TEXT_ARTIFACT_EXTENSIONS = new Set([
  '.txt', '.md', '.log', '.json', '.jsonl', '.yaml', '.yml', '.xml', '.csv', '.tsv',
  '.env', '.pem', '.key', '.conf', '.ini', '.properties', '.toml', '.cfg', '.sh',
  '.bash', '.py', '.js', '.ts',
]);

function isRedactableArtifactMime(mimeType: string): boolean {
  const normalized = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return normalized.startsWith('text/') || normalized === 'application/json' ||
    normalized.endsWith('+json') || normalized.endsWith('+xml') ||
    ['application/xml', 'application/javascript', 'application/x-yaml', 'application/yaml',
      'application/x-www-form-urlencoded'].includes(normalized);
}

function copyFileWithCopyOnWriteFallback(sourcePath: string, destinationPath: string): void {
  // macOS's cp -c uses clonefile(2); Node's FICLONE flag currently returns
  // ENOSYS on supported APFS volumes, so use the native utility there.
  if (process.platform === 'darwin') {
    const sourceSize = fs.statSync(sourcePath).size;
    if (sourceSize < COPY_ON_WRITE_MIN_SIZE_BYTES) {
      // For small files, cp process startup costs more than the byte copy.
      fs.copyFileSync(sourcePath, destinationPath);
      return;
    }

    let destinationExists = false;
    try {
      fs.lstatSync(destinationPath);
      destinationExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    // The first export is the common case. For an existing target, retain the
    // established overwrite path rather than unlinking/replacing it via cp.
    if (!destinationExists) {
      try {
        execFileSync('/bin/cp', ['-c', sourcePath, destinationPath], {
          stdio: 'ignore',
        });
        return;
      } catch {
        // Unsupported filesystem, permissions, sandbox policy, or cp error:
        // fall through to Node's normal-compatible copy operation.
      }
    }
  }

  // Reflink where the runtime/filesystem supports it; Node falls back to a
  // byte copy otherwise, keeping destination path and edit isolation intact.
  fs.copyFileSync(sourcePath, destinationPath, fs.constants.COPYFILE_FICLONE ?? 0);
}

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
  limit?: number;
}

export interface ArtifactChunk {
  name: string;
  mimeType: string;
  totalBytes: number;
  offset: number;
  returnedBytes: number;
  eof: boolean;
  content: string;
}

interface RawTaskRow {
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

function getAuditDedupeKey(context: TaskAuditContext): string {
  return JSON.stringify([
    context.initiator,
    context.initiatorId ?? '',
    context.correlationId,
  ]);
}

function mapRow(row: RawTaskRow): TaskRecord {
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

export interface SessionRecord {
  sessionId: string;
  title: string;
  workMode: 'session' | 'project';
  projectId: string | null;
  clientId: string | null;
  tenantId: string | null;
  defaultNodeId: string | null;
  tags: string[];
  summary: string | null;
  pinned: boolean;
  archived: boolean;
  taskCount: number;
  lastTaskAt: string | null;
  lastTaskStatus: string | null;
  createdAt: string;
  updatedAt: string;
}

export class StateStore {
  private readonly db: DatabaseSync;
  private readonly nodeId: string | null;
  public readonly runsDir: string;
  public readonly outputsDir: string;
  public readonly conversationsDir: string;
  public readonly dbPath: string;
  private readonly eventMirrorMaxFileBytes: number;
  private readonly eventMirrorRotateCount: number;
  private readonly eventMirrorCompress: boolean;
  private readonly metricSampleRetentionDays: number;
  private readonly metricSampleMaxSamples: number;
  private readonly metricGaugeSampleIntervalMs: number;
  private readonly operationsEventRetentionDays: number;
  private readonly operationsEventMaxEvents: number;

  constructor(
    dbPath: string,
    runsDir: string,
    options: {
      outputsDir?: string;
      conversationsDir?: string;
      nodeId?: string | null;
      eventMirrorMaxFileBytes?: number;
      eventMirrorRotateCount?: number;
      eventMirrorCompress?: boolean;
      metricSampleRetentionDays?: number;
      metricSampleMaxSamples?: number;
      metricGaugeSampleIntervalMs?: number;
      operationsEventRetentionDays?: number;
      operationsEventMaxEvents?: number;
    } = {},
  ) {
    this.dbPath = dbPath;
    this.runsDir = runsDir;
    this.nodeId = options.nodeId ?? null;
    this.eventMirrorMaxFileBytes = options.eventMirrorMaxFileBytes ?? 5 * 1024 * 1024;
    this.eventMirrorRotateCount = options.eventMirrorRotateCount ?? 3;
    this.eventMirrorCompress = options.eventMirrorCompress ?? true;
    this.metricSampleRetentionDays = options.metricSampleRetentionDays ?? 30;
    this.metricSampleMaxSamples = options.metricSampleMaxSamples ?? 100_000;
    this.metricGaugeSampleIntervalMs = options.metricGaugeSampleIntervalMs ?? 60_000;
    this.operationsEventRetentionDays = options.operationsEventRetentionDays ?? DEFAULT_OPERATIONS_EVENT_RETENTION_DAYS;
    this.operationsEventMaxEvents = options.operationsEventMaxEvents ?? DEFAULT_OPERATIONS_EVENT_MAX_EVENTS;
    if (!Number.isSafeInteger(this.metricSampleRetentionDays) || this.metricSampleRetentionDays < 1 || this.metricSampleRetentionDays > 3650) {
      throw new RangeError('metricSampleRetentionDays must be an integer between 1 and 3650');
    }
    if (!Number.isSafeInteger(this.metricSampleMaxSamples) || this.metricSampleMaxSamples < 1 || this.metricSampleMaxSamples > 1_000_000) {
      throw new RangeError('metricSampleMaxSamples must be an integer between 1 and 1000000');
    }
    if (!Number.isSafeInteger(this.metricGaugeSampleIntervalMs) || this.metricGaugeSampleIntervalMs < 1000 || this.metricGaugeSampleIntervalMs > 3_600_000) {
      throw new RangeError('metricGaugeSampleIntervalMs must be an integer between 1000 and 3600000');
    }
    if (!Number.isSafeInteger(this.operationsEventRetentionDays) || this.operationsEventRetentionDays < 1 || this.operationsEventRetentionDays > 3650) {
      throw new RangeError('operationsEventRetentionDays must be an integer between 1 and 3650');
    }
    if (!Number.isSafeInteger(this.operationsEventMaxEvents) || this.operationsEventMaxEvents < 1 || this.operationsEventMaxEvents > 1_000_000) {
      throw new RangeError('operationsEventMaxEvents must be an integer between 1 and 1000000');
    }
    if (!Number.isSafeInteger(this.eventMirrorMaxFileBytes) || this.eventMirrorMaxFileBytes < 1) {
      throw new RangeError('eventMirrorMaxFileBytes must be a positive safe integer');
    }
    if (!Number.isSafeInteger(this.eventMirrorRotateCount)
      || this.eventMirrorRotateCount < 0 || this.eventMirrorRotateCount > 32) {
      throw new RangeError('eventMirrorRotateCount must be an integer between 0 and 32');
    }
    this.outputsDir = options.outputsDir ?? path.join(path.dirname(runsDir), 'outputs');
    this.conversationsDir =
      options.conversationsDir ?? path.join(path.dirname(runsDir), 'conversations');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(this.outputsDir, { recursive: true });
    fs.mkdirSync(this.conversationsDir, { recursive: true });

    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS tasks (
        run_id TEXT PRIMARY KEY,
        batch_id TEXT,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        task TEXT NOT NULL,
        request_json TEXT NOT NULL,
        affinity_key TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 0,
        timeout_seconds INTEGER NOT NULL,
        pid INTEGER,
        pgid INTEGER,
        worktree_path TEXT,
        source_workspace TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL,
        summary TEXT,
        result_json TEXT,
        error_code TEXT,
        error_message TEXT,
        audit_json TEXT,
        audit_context_json TEXT,
        audit_dedupe_key TEXT,
        metrics_json TEXT,
        artifacts_json TEXT,
        approval_status TEXT,
        approval_note TEXT,
        approved_at TEXT,
        review_run_id TEXT,
        task_contract_json TEXT,
        agent_checkpoint_json TEXT,
        agent_plan_json TEXT,
        verification_result_json TEXT,
        recovery_plan_json TEXT
      );

      CREATE TABLE IF NOT EXISTS agent_context_entries (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        tenant_id TEXT,
        run_id TEXT,
        agent_id TEXT,
        workflow_id TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT,
        provenance_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_agent_context_run
        ON agent_context_entries(scope, run_id, priority DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_context_workflow
        ON agent_context_entries(scope, workflow_id, priority DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_context_tenant
        ON agent_context_entries(tenant_id, scope);

      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS idx_tasks_batch ON tasks(batch_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC);

      CREATE TABLE IF NOT EXISTS task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES tasks(run_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_events_run_id ON task_events(run_id, id);
      CREATE INDEX IF NOT EXISTS idx_events_trace_id
        ON task_events(json_extract(payload_json, '$.audit_context.traceId'), id);

      CREATE TABLE IF NOT EXISTS operations_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT,
        event_key TEXT NOT NULL UNIQUE,
        source_event_id INTEGER NOT NULL,
        source_event_type TEXT NOT NULL,
        event_type TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        source TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        occurred_at_ms INTEGER NOT NULL,
        resource_kind TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        trace_id TEXT,
        correlation_id TEXT,
        related_resources_json TEXT NOT NULL,
        details_json TEXT NOT NULL,
        event_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_operations_events_time ON operations_events(occurred_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_events_category_time ON operations_events(category, occurred_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_events_severity_time ON operations_events(severity, occurred_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_events_type_time ON operations_events(event_type, occurred_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_events_source_time ON operations_events(source, occurred_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_events_resource_time ON operations_events(resource_kind, resource_id, occurred_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_events_run ON operations_events(run_id, id);
      CREATE INDEX IF NOT EXISTS idx_operations_events_trace ON operations_events(trace_id, id);
      CREATE INDEX IF NOT EXISTS idx_operations_events_node ON operations_events(node_id, id);

      CREATE TABLE IF NOT EXISTS operations_event_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        event_count INTEGER NOT NULL CHECK (event_count >= 0),
        backfill_complete INTEGER NOT NULL DEFAULT 0,
        next_source_event_id INTEGER NOT NULL DEFAULT 1
      );
      INSERT OR IGNORE INTO operations_event_state (id, event_count, backfill_complete) VALUES (1, 0, 0);
      UPDATE operations_event_state SET event_count = (SELECT COUNT(*) FROM operations_events) WHERE id = 1;
      CREATE TRIGGER IF NOT EXISTS trg_operations_events_count_insert
        AFTER INSERT ON operations_events BEGIN
          UPDATE operations_event_state SET event_count = event_count + 1 WHERE id = 1;
        END;
      CREATE TRIGGER IF NOT EXISTS trg_operations_events_count_delete
        AFTER DELETE ON operations_events BEGIN
          UPDATE operations_event_state SET event_count = event_count - 1 WHERE id = 1;
        END;

      CREATE TABLE IF NOT EXISTS operations_incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT,
        incident_key TEXT NOT NULL,
        title_code TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        status TEXT NOT NULL,
        resource_kind TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        run_id TEXT NOT NULL DEFAULT '',
        node_id TEXT NOT NULL,
        trace_id TEXT,
        correlation_id TEXT,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        occurrence_count INTEGER NOT NULL CHECK (occurrence_count >= 1),
        acknowledged_at TEXT,
        acknowledged_by TEXT,
        resolved_at TEXT,
        resolved_by TEXT,
        resolution_code TEXT,
        first_event_key TEXT NOT NULL,
        last_event_key TEXT NOT NULL,
        evidence_json TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_operations_incidents_active_key
        ON operations_incidents(incident_key) WHERE status IN ('open', 'acknowledged');
      CREATE INDEX IF NOT EXISTS idx_operations_incidents_status_id ON operations_incidents(status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_incidents_category_status ON operations_incidents(category, status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_incidents_severity_status ON operations_incidents(severity, status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_incidents_resource ON operations_incidents(resource_kind, resource_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_incidents_run ON operations_incidents(run_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_incidents_node ON operations_incidents(node_id, id DESC);
      CREATE TABLE IF NOT EXISTS operations_incident_state (id INTEGER PRIMARY KEY CHECK (id = 1), backfill_complete INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO operations_incident_state (id, backfill_complete) VALUES (1, 0);

      CREATE TABLE IF NOT EXISTS operation_proposals (
        proposal_id TEXT PRIMARY KEY,
        tenant_id TEXT,
        proposal_json TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        generated_at TEXT NOT NULL,
        valid_until TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('proposed', 'approved', 'superseded', 'expired')),
        approved_by TEXT,
        approved_at TEXT,
        policy_version TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_operation_proposals_status_time
        ON operation_proposals(status, generated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_operation_proposals_expiry
        ON operation_proposals(valid_until);

      CREATE TABLE IF NOT EXISTS operation_runbook_executions (
        execution_id TEXT PRIMARY KEY,
        tenant_id TEXT,
        proposal_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        runbook_id TEXT NOT NULL CHECK (runbook_id = 'set_role_concurrency_limit'),
        node_id TEXT NOT NULL,
        role_key TEXT NOT NULL,
        previous_limit INTEGER NOT NULL,
        target_limit INTEGER NOT NULL,
        previous_override INTEGER,
        approved_by TEXT NOT NULL,
        executed_by TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'rolled_back', 'failed')),
        started_at TEXT NOT NULL,
        applied_at TEXT,
        rolled_back_at TEXT,
        rollback_by TEXT,
        last_error_code TEXT,
        UNIQUE(proposal_id, fingerprint)
      );
      CREATE INDEX IF NOT EXISTS idx_operation_runbook_executions_status_time
        ON operation_runbook_executions(status, started_at DESC);

      CREATE TABLE IF NOT EXISTS metric_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        schema_version INTEGER NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        value REAL NOT NULL,
        unit TEXT NOT NULL,
        subject_kind TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        sampled_at TEXT NOT NULL,
        sampled_at_ms INTEGER NOT NULL,
        sample_bucket_ms INTEGER,
        source TEXT NOT NULL,
        confidence TEXT NOT NULL,
        attribution TEXT NOT NULL,
        freshness_ttl_ms INTEGER,
        context_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_metric_samples_name_time
        ON metric_samples(name, sampled_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_metric_samples_subject_time
        ON metric_samples(subject_kind, subject_id, sampled_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_metric_samples_time
        ON metric_samples(sampled_at_ms DESC, id DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_metric_samples_gauge_bucket
        ON metric_samples(name, subject_kind, subject_id, sample_bucket_ms)
        WHERE kind = 'gauge';

      CREATE TABLE IF NOT EXISTS metric_sample_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        sample_count INTEGER NOT NULL CHECK (sample_count >= 0)
      );
      INSERT OR IGNORE INTO metric_sample_state (id, sample_count)
        SELECT 1, COUNT(*) FROM metric_samples;
      CREATE TRIGGER IF NOT EXISTS trg_metric_samples_count_insert
        AFTER INSERT ON metric_samples BEGIN
          UPDATE metric_sample_state SET sample_count = sample_count + 1 WHERE id = 1;
        END;
      CREATE TRIGGER IF NOT EXISTS trg_metric_samples_count_delete
        AFTER DELETE ON metric_samples BEGIN
          UPDATE metric_sample_state SET sample_count = sample_count - 1 WHERE id = 1;
        END;

      CREATE TABLE IF NOT EXISTS agent_workflows (
        workflow_id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        tenant_id TEXT,
        status TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        result_json TEXT,
        error_code TEXT,
        max_parallel INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS agent_workflow_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workflow_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        FOREIGN KEY (workflow_id) REFERENCES agent_workflows(workflow_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_agent_workflow_events ON agent_workflow_events(workflow_id, id);

      CREATE TABLE IF NOT EXISTS agent_registry_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        from_version TEXT,
        to_version TEXT,
        reason TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_registry_events ON agent_registry_events(agent_id, id);

      CREATE TABLE IF NOT EXISTS workflow_catalog_versions (
        workflow_id TEXT NOT NULL,
        version TEXT NOT NULL,
        state TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        tenant_id TEXT,
        definition_json TEXT NOT NULL,
        definition_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        validated_at TEXT,
        published_at TEXT,
        deprecated_at TEXT,
        deprecation_reason TEXT,
        archived_at TEXT,
        PRIMARY KEY (workflow_id, version)
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_catalog_active
        ON workflow_catalog_versions(workflow_id, active);
      CREATE INDEX IF NOT EXISTS idx_workflow_catalog_tenant
        ON workflow_catalog_versions(tenant_id, workflow_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS workflow_catalog_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workflow_id TEXT NOT NULL,
        version TEXT NOT NULL,
        action TEXT NOT NULL,
        from_state TEXT,
        to_state TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason TEXT,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_catalog_events
        ON workflow_catalog_events(workflow_id, id);

      CREATE TABLE IF NOT EXISTS workflow_runs (
        run_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        pinned_version TEXT NOT NULL,
        tenant_id TEXT,
        trace_id TEXT NOT NULL,
        parent_run_id TEXT,
        status TEXT NOT NULL,
        inputs_json TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        stages_json TEXT NOT NULL,
        outputs_json TEXT,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_wf
        ON workflow_runs(workflow_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_tenant
        ON workflow_runs(tenant_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_status
        ON workflow_runs(status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS workflow_run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES workflow_runs(run_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_run_events
        ON workflow_run_events(run_id, id);

      CREATE TABLE IF NOT EXISTS workflow_artifacts (
        artifact_id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        uri TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        producer_json TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        retention_class TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        workspace_id TEXT,
        data_policy TEXT NOT NULL,
        trust_zone TEXT NOT NULL,
        strict_local_only INTEGER NOT NULL DEFAULT 0,
        parent_artifact_ids_json TEXT NOT NULL,
        validation_evidence_ids_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_artifacts_run
        ON workflow_artifacts(run_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_workflow_artifacts_tenant
        ON workflow_artifacts(tenant_id, workflow_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        work_mode TEXT NOT NULL DEFAULT 'session',
        project_id TEXT NULL,
        client_id TEXT NULL,
        tenant_id TEXT NULL,
        default_node_id TEXT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_updated
        ON sessions(archived, pinned DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_tenant
        ON sessions(tenant_id, updated_at DESC);
    `);

    // Safe forward-compatible migration for existing normalized event state rows.
    const operationsStateCols = this.db.prepare('PRAGMA table_info(operations_event_state)').all() as unknown as Array<{ name: string }>;
    if (!operationsStateCols.some((column) => column.name === 'next_source_event_id')) {
      this.db.exec('ALTER TABLE operations_event_state ADD COLUMN next_source_event_id INTEGER NOT NULL DEFAULT 1');
    }
    this.db.exec(`UPDATE operations_event_state SET next_source_event_id = MAX(
      next_source_event_id,
      (SELECT COALESCE(MAX(id), 0) + 1 FROM task_events),
      (SELECT COALESCE(MAX(source_event_id), 0) + 1 FROM operations_events)
    ) WHERE id = 1`);

    // Safe forward-compatible column migration for existing SQLite databases
    const cols = this.db.prepare('PRAGMA table_info(tasks)').all() as unknown as Array<{
      name: string;
    }>;
    const colSet = new Set(cols.map((c) => c.name));
    for (const [col, type] of [
      ['approval_status', 'TEXT'],
      ['approval_note', 'TEXT'],
      ['approved_at', 'TEXT'],
      ['review_run_id', 'TEXT'],
      ['audit_context_json', 'TEXT'],
      ['audit_dedupe_key', 'TEXT'],
      ['task_contract_json', 'TEXT'],
      ['agent_checkpoint_json', 'TEXT'],
      ['agent_plan_json', 'TEXT'],
      ['verification_result_json', 'TEXT'],
      ['recovery_plan_json', 'TEXT'],
      ['session_id', 'TEXT'],
    ] as const) {
      if (!colSet.has(col)) {
        this.db.exec(`ALTER TABLE tasks ADD COLUMN ${col} ${type}`);
      }
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id, created_at ASC)');
    // Operations resources share the authenticated Gateway Tenant boundary. Older rows
    // remain platform/unowned unless a normalized event can be linked to a Task whose
    // persisted audit context contains an explicit Tenant ID. Never infer ownership
    // from event JSON or caller-controlled resource fields.
    for (const table of ['operations_events', 'operations_incidents', 'operation_proposals', 'operation_runbook_executions']) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
      if (!columns.some((column) => column.name === 'tenant_id')) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN tenant_id TEXT`);
      }
    }
    this.db.exec(`
      UPDATE operations_events
      SET tenant_id = (
        SELECT json_extract(tasks.audit_context_json, '$.tenantId')
        FROM tasks WHERE tasks.run_id = operations_events.run_id
          AND tasks.audit_context_json IS NOT NULL AND json_valid(tasks.audit_context_json)
      )
      WHERE tenant_id IS NULL AND run_id <> ''
    `);
    this.db.exec(`
      UPDATE operations_incidents
      SET tenant_id = (SELECT tenant_id FROM operations_events WHERE event_key = operations_incidents.first_event_key)
      WHERE tenant_id IS NULL
    `);
    // Replace the old global active-incident uniqueness rule with separate platform
    // and per-Tenant scopes. NULL remains a single platform namespace.
    this.db.exec(`
      DROP INDEX IF EXISTS idx_operations_incidents_active_key;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_operations_incidents_active_platform_key
        ON operations_incidents(incident_key) WHERE tenant_id IS NULL AND status IN ('open', 'acknowledged');
      CREATE UNIQUE INDEX IF NOT EXISTS idx_operations_incidents_active_tenant_key
        ON operations_incidents(tenant_id, incident_key) WHERE tenant_id IS NOT NULL AND status IN ('open', 'acknowledged');
      CREATE INDEX IF NOT EXISTS idx_operations_events_tenant_id ON operations_events(tenant_id, id);
      CREATE INDEX IF NOT EXISTS idx_operations_incidents_tenant_id ON operations_incidents(tenant_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operation_proposals_tenant_time ON operation_proposals(tenant_id, generated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_operation_runbook_executions_tenant_time ON operation_runbook_executions(tenant_id, started_at DESC);
    `);

    const workflowCols = this.db.prepare('PRAGMA table_info(agent_workflows)').all() as unknown as Array<{ name: string }>;
    if (!workflowCols.some((column) => column.name === 'tenant_id')) {
      this.db.exec('ALTER TABLE agent_workflows ADD COLUMN tenant_id TEXT');
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_workflows_tenant_created
      ON agent_workflows(tenant_id, created_at DESC, workflow_id DESC)`);

    // Backfill contexts from the previous schema only when their scope is unique.
    // Older batch dispatches could share one correlation across siblings; keep those
    // legacy rows unkeyed rather than retroactively merging distinct tasks.
    this.db.exec(`
      UPDATE tasks AS target
      SET audit_dedupe_key = json_array(
        json_extract(target.audit_context_json, '$.initiator'),
        COALESCE(json_extract(target.audit_context_json, '$.initiatorId'), ''),
        json_extract(target.audit_context_json, '$.correlationId')
      )
      WHERE target.audit_context_json IS NOT NULL
        AND target.audit_dedupe_key IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM tasks AS other
          WHERE other.run_id <> target.run_id
            AND other.audit_context_json IS NOT NULL
            AND json_extract(other.audit_context_json, '$.initiator') = json_extract(target.audit_context_json, '$.initiator')
            AND COALESCE(json_extract(other.audit_context_json, '$.initiatorId'), '') = COALESCE(json_extract(target.audit_context_json, '$.initiatorId'), '')
            AND json_extract(other.audit_context_json, '$.correlationId') = json_extract(target.audit_context_json, '$.correlationId')
        )
    `);
    this.db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_audit_dedupe_key ON tasks(audit_dedupe_key) WHERE audit_dedupe_key IS NOT NULL',
    );
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_tasks_trace_id ON tasks(json_extract(audit_context_json, '$.traceId'), created_at, run_id)",
    );
    // Retention is enforced on startup and every metric write; legacy task metrics remain untouched.
    this.pruneMetricSamples(Date.now());
    this.backfillOperationsIncidents();
    this.backfillOperationsEvents();
    this.pruneOperationsEvents(Date.now());
  }

  public close(): void {
    this.db.close();
  }

  /**
   * P19 Track A — Atomic online SQLite snapshot via VACUUM INTO (WAL-safe).
   */
  public backupDatabaseTo(destPath: string): void {
    const resolved = path.resolve(destPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    if (fs.existsSync(resolved)) {
      fs.rmSync(resolved, { force: true });
    }
    const escaped = resolved.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  public getRunDir(runId: string): string {
    return path.join(this.runsDir, runId);
  }

  public getArtifactsDir(runId: string): string {
    return path.join(this.runsDir, runId, 'artifacts');
  }

  private getDateBucket(isoTimestamp?: string | null): string {
    const raw = (isoTimestamp ?? new Date().toISOString()).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : new Date().toISOString().slice(0, 10);
  }

  public getConversationLogPath(runId: string, createdAt?: string | null): string {
    return path.join(this.conversationsDir, this.getDateBucket(createdAt), `${runId}.md`);
  }

  public getOutputMirrorPath(runId: string, artifactName: string, createdAt?: string | null): string {
    const safeName = path.basename(artifactName);
    return path.join(this.outputsDir, this.getDateBucket(createdAt), `${runId}_${safeName}`);
  }

  public getExportedOutputFiles(task: TaskRecord): string[] {
    const artifacts: ArtifactEntry[] = task.artifactsJson
      ? (JSON.parse(task.artifactsJson) as ArtifactEntry[])
      : [];
    const out: string[] = [];
    for (const art of artifacts) {
      const mirrored = this.getOutputMirrorPath(task.runId, art.name, task.createdAt);
      if (fs.existsSync(mirrored)) {
        out.push(mirrored);
      }
    }
    return out;
  }

  private exportTaskOutputsAndConversation(task: TaskRecord): void {
    try {
      const dateBucket = this.getDateBucket(task.createdAt);
      const dayOutputsDir = path.join(this.outputsDir, dateBucket);
      const dayConvDir = path.join(this.conversationsDir, dateBucket);
      fs.mkdirSync(dayOutputsDir, { recursive: true });
      fs.mkdirSync(dayConvDir, { recursive: true });

      const artifacts: ArtifactEntry[] = task.artifactsJson
        ? (JSON.parse(task.artifactsJson) as ArtifactEntry[])
        : [];
      const exportedPaths: Array<{ name: string; path: string; sizeBytes: number }> = [];

      for (const art of artifacts) {
        const src = path.join(this.getRunDir(task.runId), art.relativePath);
        if (!fs.existsSync(src)) continue;
        const dst = this.getOutputMirrorPath(task.runId, art.name, task.createdAt);
        copyFileWithCopyOnWriteFallback(src, dst);
        exportedPaths.push({ name: art.name, path: dst, sizeBytes: art.sizeBytes });
      }

      const convPath = this.getConversationLogPath(task.runId, task.createdAt);
      const resultObj = task.resultJson
        ? (JSON.parse(task.resultJson) as Record<string, unknown>)
        : null;
      const mdLines = [
        `# KestrelDock Task & Conversation Record`,
        '',
        `- **Run ID**: \`${task.runId}\``,
        `- **Role**: \`${task.role}\``,
        `- **Status**: \`${task.status}\``,
        `- **Created**: ${task.createdAt}`,
        ...(task.finishedAt ? [`- **Finished**: ${task.finishedAt}`] : []),
        `- **Workspace**: \`${task.sourceWorkspace}\``,
        `- **Run Folder**: \`${this.getRunDir(task.runId)}\``,
        '',
        `## User Prompt / Task`,
        '',
        task.task,
        '',
        `## Summary`,
        '',
        task.summary ?? (task.errorMessage ? `Error (${task.errorCode ?? 'error'}): ${task.errorMessage}` : '(no summary)'),
        '',
        `## Output Files (Quick Access in ~/.kestreldock/outputs)`,
        '',
        ...(exportedPaths.length > 0
          ? exportedPaths.map(
              (f) => `- **${f.name}** (${f.sizeBytes} bytes): \`${f.path}\``,
            )
          : ['- (no output artifacts produced)']),
      ];

      if (resultObj) {
        const preview = JSON.stringify(resultObj, null, 2);
        mdLines.push(
          '',
          `## Result Payload`,
          '',
          '```json',
          preview.length > 16000 ? `${preview.slice(0, 16000)}\n... [truncated]` : preview,
          '```',
        );
      }

      fs.writeFileSync(convPath, `${mdLines.join('\n')}\n`, 'utf8');
    } catch {
      // Best-effort mirror so task completion is never broken by filesystem edge cases
    }
  }

  public ensureRunDirs(runId: string): { runDir: string; artifactsDir: string } {
    const runDir = this.getRunDir(runId);
    const artifactsDir = this.getArtifactsDir(runId);
    fs.mkdirSync(artifactsDir, { recursive: true });
    return { runDir, artifactsDir };
  }

  public createTask(input: CreateTaskInput): TaskRecord {
    const now = new Date().toISOString();
    const { runDir } = this.ensureRunDirs(input.runId);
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

    try { this.reconcileEventMirrorForRun(input.runId); } catch { /* SQLite is canonical; startup reconciliation retries the mirror. */ }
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
    if (filter.tenantId) {
      clauses.push("json_extract(audit_context_json, '$.tenantId') = ?");
      params.push(filter.tenantId);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM tasks ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as unknown as RawTaskRow[];
    return rows.map(mapRow);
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
    const existing = this.getTask(runId);
    if (!existing) return null;

    const now = new Date().toISOString();
    const sets: string[] = ['status = ?', 'updated_at = ?'];
    const params: Array<string | number | null> = [nextStatus, now];

    if (nextStatus === 'preparing' && !existing.startedAt) {
      sets.push('started_at = ?');
      params.push(now);
    }
    if (
      nextStatus === 'succeeded' ||
      nextStatus === 'failed' ||
      nextStatus === 'cancelled' ||
      nextStatus === 'timed_out'
    ) {
      sets.push('finished_at = ?');
      params.push(now);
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
        const { runDir } = this.ensureRunDirs(runId);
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
    // The task row and its canonical SQLite events form one recovery unit.
    // A failed event insert must never leave a terminal task without its outcome record.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE run_id = ?`).run(...params);

      this.appendEvent(runId, 'status_changed', {
        from: existing.status,
        to: nextStatus,
        ...(patch.errorCode ? { errorCode: patch.errorCode } : {}),
      }, { mirror: false });

      const isTerminal =
        nextStatus === 'succeeded' || nextStatus === 'failed' ||
        nextStatus === 'cancelled' || nextStatus === 'timed_out';
      if (isTerminal) {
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

    try { this.reconcileEventMirrorForRun(runId); } catch { /* SQLite is canonical; startup reconciliation retries the mirror. */ }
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
          this.appendMetricSamples(samples);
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
      this.exportTaskOutputsAndConversation(updated);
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
    const limit = Math.max(1, Math.min(512, Math.trunc(filter.limit ?? 256)));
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

  private rotateEventMirror(runDir: string, mirrorPath: string): void {
    const activeStat = fs.lstatSync(mirrorPath);
    if (activeStat.isSymbolicLink() || !activeStat.isFile()) {
      throw new Error('Event mirror path must be a regular file');
    }
    if (activeStat.size === 0) return;

    const archivePattern = /^events\.jsonl\.\d{8}T\d{9}Z-[a-f0-9-]{36}(?:\.gz)?$/;
    const archiveNames = fs.readdirSync(runDir)
      .filter((name) => archivePattern.test(name))
      .sort();
    for (const name of archiveNames) {
      const stat = fs.lstatSync(path.join(runDir, name));
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error('Event archive path must be a regular file: ' + name);
      }
      // Opening each archive catches permission/lock failures before any archive
      // is removed. On platforms with mandatory file locks, open also fails.
      const fd = fs.openSync(path.join(runDir, name), 'r');
      fs.closeSync(fd);
    }

    if (this.eventMirrorRotateCount === 0) {
      fs.truncateSync(mirrorPath, 0);
      return;
    }

    const raw = fs.readFileSync(mirrorPath);
    const compressed = this.eventMirrorCompress ? gzipSync(raw) : null;
    // Compression is preferred, but the configured file-size cap is absolute:
    // small or incompressible segments fall back to plain JSONL when gzip adds
    // framing overhead or otherwise produces a larger archive.
    const useCompression = compressed !== null
      && compressed.length <= this.eventMirrorMaxFileBytes;
    const archiveData = useCompression ? compressed : raw;
    const stamp = new Date().toISOString().replace(/[^0-9TZ]/g, '');
    const archiveName = 'events.jsonl.' + stamp + '-' + randomUUID()
      + (useCompression ? '.gz' : '');
    const archivePath = path.join(runDir, archiveName);
    const temporaryPath = path.join(runDir, '.events-jsonl-' + randomUUID() + '.tmp');
    let archiveCreated = false;
    let temporaryCreated = false;
    try {
      const fd = fs.openSync(temporaryPath, 'wx', 0o600);
      temporaryCreated = true;
      try {
        fs.writeFileSync(fd, archiveData);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }

      fs.renameSync(temporaryPath, archivePath);
      temporaryCreated = false;
      archiveCreated = true;
      const dirFd = fs.openSync(runDir, fs.constants.O_RDONLY);
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
      const retained = [...archiveNames, archiveName].sort();
      while (retained.length > this.eventMirrorRotateCount) {
        const oldest = retained.shift()!;
        const oldestPath = path.join(runDir, oldest);
        const oldestStat = fs.lstatSync(oldestPath);
        if (oldestStat.isSymbolicLink() || !oldestStat.isFile()) {
          throw new Error('Event archive path must be a regular file: ' + oldest);
        }
        fs.unlinkSync(oldestPath);
      }
      fs.truncateSync(mirrorPath, 0);
    } catch (error) {
      if (temporaryCreated) {
        try { fs.unlinkSync(temporaryPath); } catch { /* best-effort temp cleanup */ }
      }
      // Do not rotate/truncate the active mirror if archive retention cannot
      // be maintained. The canonical SQLite event remains committed.
      if (archiveCreated) {
        try { fs.unlinkSync(archivePath); } catch { /* retain evidence if rollback is blocked */ }
      }
      throw error;
    }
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
      if (normalizedEvent && this.insertOperationsEvent(normalizedEvent)) {
        this.pruneOperationsEventsInTransaction(Date.now());
      }
      this.db.exec('RELEASE SAVEPOINT append_task_event');
    } catch (error) {
      try { this.db.exec('ROLLBACK TO SAVEPOINT append_task_event'); } catch { /* savepoint may already be rolled back */ }
      try { this.db.exec('RELEASE SAVEPOINT append_task_event'); } catch { /* savepoint may already be released */ }
      throw error;
    }

    if (options.mirror === false) return;
    try {
      const { runDir } = this.ensureRunDirs(runId);
      const mirrorPath = path.join(runDir, 'events.jsonl');
      const line = JSON.stringify({ ts, event: eventType, ...safePayload }) + '\n';
      const lineBytes = Buffer.byteLength(line, 'utf8');
      // Oversized individual events remain in the canonical SQLite journal but
      // are not mirrored, so one record cannot exceed the configured file cap.
      if (lineBytes > this.eventMirrorMaxFileBytes) return;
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
      if (currentSize > 0 && currentSize + lineBytes > this.eventMirrorMaxFileBytes) {
        this.rotateEventMirror(runDir, mirrorPath);
      }
      fs.appendFileSync(mirrorPath, line, 'utf8');
    } catch {
      // Non-fatal if run dir was externally cleaned
    }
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

  private insertOperationsEvent(event: OperationsEventV1): boolean {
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

  private pruneOperationsEventsInTransaction(nowMs: number): { expiredDeleted: number; capDeleted: number; totalDeleted: number } {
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

  private backfillOperationsIncidents(): void {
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

  private backfillOperationsEvents(): void {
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

  /** Batch append validated samples in one transaction. Gauges coalesce by series/time bucket; counters remain independent observations. */
  public appendMetricSamples(values: readonly unknown[]): Array<{ status: 'inserted' | 'coalesced' | 'rejected'; id?: number }> {
    const results: Array<{ status: 'inserted' | 'coalesced' | 'rejected'; id?: number }> = values.map(() => ({ status: 'rejected' }));
    const nowMs = Date.now();
    const retentionCutoffMs = nowMs - this.metricSampleRetentionDays * 24 * 60 * 60 * 1000;
    const accepted: Array<{ index: number; sample: MetricSampleV1; sampledAtMs: number; bucketMs: number | null; contextJson: string | null }> = [];
    values.forEach((value, index) => {
      const sample = validateMetricSample(value);
      if (!sample) return;
      const sampledAtMs = Date.parse(sample.sampledAt);
      if (sampledAtMs < retentionCutoffMs) return;
      const bucketMs = sample.kind === 'gauge'
        ? Math.floor(sampledAtMs / this.metricGaugeSampleIntervalMs) * this.metricGaugeSampleIntervalMs
        : null;
      accepted.push({ index, sample, sampledAtMs, bucketMs, contextJson: sample.context ? JSON.stringify(sample.context) : null });
    });
    if (accepted.length === 0) return results;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of accepted) {
        const { index, sample, sampledAtMs, bucketMs, contextJson } = item;
        let id: number;
        let status: 'inserted' | 'coalesced' = 'inserted';
        if (sample.kind === 'gauge') {
          const existing = this.db.prepare(
            `SELECT id, sampled_at_ms FROM metric_samples
             WHERE name = ? AND subject_kind = ? AND subject_id = ? AND sample_bucket_ms = ? AND kind = 'gauge'`,
          ).get(sample.name, sample.subject.kind, sample.subject.id, bucketMs) as { id: number; sampled_at_ms: number } | undefined;
          if (existing) {
            id = Number(existing.id);
            status = 'coalesced';
            // Out-of-order observations never overwrite a newer sample in the same bucket.
            if (sampledAtMs >= Number(existing.sampled_at_ms)) {
              this.db.prepare(`UPDATE metric_samples SET schema_version = ?, value = ?, unit = ?, sampled_at = ?, sampled_at_ms = ?,
                source = ?, confidence = ?, attribution = ?, freshness_ttl_ms = ?, context_json = ? WHERE id = ?`).run(
                sample.schemaVersion, sample.value, sample.unit, sample.sampledAt, sampledAtMs,
                sample.source, sample.confidence, sample.attribution, sample.freshnessTtlMs ?? null, contextJson, id,
              );
            }
          } else {
            const result = this.db.prepare(`INSERT INTO metric_samples (
              schema_version, name, kind, value, unit, subject_kind, subject_id, sampled_at, sampled_at_ms,
              sample_bucket_ms, source, confidence, attribution, freshness_ttl_ms, context_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
              sample.schemaVersion, sample.name, sample.kind, sample.value, sample.unit,
              sample.subject.kind, sample.subject.id, sample.sampledAt, sampledAtMs, bucketMs,
              sample.source, sample.confidence, sample.attribution, sample.freshnessTtlMs ?? null, contextJson,
            );
            id = Number(result.lastInsertRowid);
          }
        } else {
          const result = this.db.prepare(`INSERT INTO metric_samples (
            schema_version, name, kind, value, unit, subject_kind, subject_id, sampled_at, sampled_at_ms,
            sample_bucket_ms, source, confidence, attribution, freshness_ttl_ms, context_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`).run(
            sample.schemaVersion, sample.name, sample.kind, sample.value, sample.unit,
            sample.subject.kind, sample.subject.id, sample.sampledAt, sampledAtMs,
            sample.source, sample.confidence, sample.attribution, sample.freshnessTtlMs ?? null, contextJson,
          );
          id = Number(result.lastInsertRowid);
        }
        results[index] = { status, id };
      }
      this.pruneMetricSamplesInTransaction(nowMs);
      this.db.exec('COMMIT');
      return results;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw error;
    }
  }

  public appendMetricSample(value: unknown): { status: 'inserted' | 'coalesced' | 'rejected'; id?: number } {
    return this.appendMetricSamples([value])[0] ?? { status: 'rejected' };
  }

  /** Delete expired samples and enforce the global hard cap, retaining newest observations. */
  private pruneMetricSamplesInTransaction(nowMs: number): MetricSamplePruneReport {
    const cutoffMs = nowMs - this.metricSampleRetentionDays * 24 * 60 * 60 * 1000;
    const expiredDeleted = Number(this.db.prepare('DELETE FROM metric_samples WHERE sampled_at_ms < ?').run(cutoffMs).changes);
    const countRow = this.db.prepare('SELECT sample_count FROM metric_sample_state WHERE id = 1').get() as { sample_count: number } | undefined;
    const overflow = Math.max(0, Number(countRow?.sample_count ?? 0) - this.metricSampleMaxSamples);
    const capDeleted = overflow > 0
      ? Number(this.db.prepare(`DELETE FROM metric_samples WHERE id IN (
          SELECT id FROM metric_samples ORDER BY sampled_at_ms ASC, id ASC LIMIT ?
        )`).run(overflow).changes)
      : 0;
    return { expiredDeleted, capDeleted, totalDeleted: expiredDeleted + capDeleted };
  }

  public pruneMetricSamples(nowMs = Date.now()): MetricSamplePruneReport {
    if (!Number.isFinite(nowMs)) throw new RangeError('nowMs must be finite');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const report = this.pruneMetricSamplesInTransaction(nowMs);
      this.db.exec('COMMIT');
      return report;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be rolled back */ }
      throw error;
    }
  }

  /** Bounded, ID-cursor query. Filters use validated, parameterized columns only. */
  public listMetricSamples(query: MetricSampleQuery = {}): StoredMetricSample[] {
    const limit = Math.max(1, Math.min(501, Math.floor(Number.isFinite(query.limit) ? query.limit ?? 100 : 100)));
    const afterId = Math.max(0, Math.floor(Number.isSafeInteger(query.afterId) && (query.afterId ?? 0) >= 0 ? query.afterId ?? 0 : 0));
    const clauses = ['id > ?'];
    const params: Array<string | number> = [afterId];
    if (query.name !== undefined) {
      clauses.push('name = ?'); params.push(query.name);
    }
    if (query.subjectKind !== undefined) {
      clauses.push('subject_kind = ?'); params.push(query.subjectKind);
    }
    if (query.subjectId !== undefined) {
      clauses.push('subject_id = ?'); params.push(query.subjectId);
    }
    if (query.since !== undefined) {
      const sinceMs = Date.parse(query.since);
      if (!Number.isFinite(sinceMs)) throw new RangeError('Invalid metric sample since timestamp');
      clauses.push('sampled_at_ms >= ?'); params.push(sinceMs);
    }
    if (query.until !== undefined) {
      const untilMs = Date.parse(query.until);
      if (!Number.isFinite(untilMs)) throw new RangeError('Invalid metric sample until timestamp');
      clauses.push('sampled_at_ms <= ?'); params.push(untilMs);
    }
    params.push(limit);
    const rows = this.db.prepare(`SELECT id, schema_version, name, kind, value, unit, subject_kind, subject_id,
      sampled_at, source, confidence, attribution, freshness_ttl_ms, context_json
      FROM metric_samples WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT ?`).all(...params) as unknown as Array<{
        id: number; schema_version: number; name: string; kind: string; value: number; unit: string;
        subject_kind: string; subject_id: string; sampled_at: string; source: string; confidence: string;
        attribution: string; freshness_ttl_ms: number | null; context_json: string | null;
      }>;
    return rows.map((row) => ({
      id: Number(row.id),
      sample: {
        schemaVersion: 1,
        name: row.name,
        kind: row.kind as MetricSampleV1['kind'],
        value: Number(row.value),
        unit: row.unit as MetricSampleV1['unit'],
        subject: { kind: row.subject_kind as MetricSampleV1['subject']['kind'], id: row.subject_id },
        sampledAt: row.sampled_at,
        source: row.source as MetricSampleV1['source'],
        confidence: row.confidence as MetricSampleV1['confidence'],
        attribution: row.attribution as MetricSampleV1['attribution'],
        ...(row.freshness_ttl_ms !== null ? { freshnessTtlMs: Number(row.freshness_ttl_ms) } : {}),
        ...(row.context_json ? { context: JSON.parse(redactSensitiveJson(row.context_json)) as MetricSampleV1['context'] } : {}),
      },
    }));
  }

  /** Return the newest bounded metric observations for dashboard snapshot views. */
  public listLatestMetricSamples(query: MetricSampleQuery = {}): StoredMetricSample[] {
    const limit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(query.limit) ? query.limit ?? 500 : 500)));
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (query.name !== undefined) { clauses.push('name = ?'); params.push(query.name); }
    if (query.subjectKind !== undefined) { clauses.push('subject_kind = ?'); params.push(query.subjectKind); }
    if (query.subjectId !== undefined) { clauses.push('subject_id = ?'); params.push(query.subjectId); }
    if (query.since !== undefined) {
      const sinceMs = Date.parse(query.since);
      if (!Number.isFinite(sinceMs)) throw new RangeError('Invalid metric sample since timestamp');
      clauses.push('sampled_at_ms >= ?'); params.push(sinceMs);
    }
    if (query.until !== undefined) {
      const untilMs = Date.parse(query.until);
      if (!Number.isFinite(untilMs)) throw new RangeError('Invalid metric sample until timestamp');
      clauses.push('sampled_at_ms <= ?'); params.push(untilMs);
    }
    params.push(limit);
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT id, schema_version, name, kind, value, unit, subject_kind, subject_id,
      sampled_at, source, confidence, attribution, freshness_ttl_ms, context_json
      FROM metric_samples ${where} ORDER BY sampled_at_ms DESC, id DESC LIMIT ?`).all(...params) as unknown as Array<{
        id: number; schema_version: number; name: string; kind: string; value: number; unit: string;
        subject_kind: string; subject_id: string; sampled_at: string; source: string; confidence: string;
        attribution: string; freshness_ttl_ms: number | null; context_json: string | null;
      }>;
    return rows.map((row) => ({
      id: Number(row.id),
      sample: {
        schemaVersion: 1,
        name: row.name,
        kind: row.kind as MetricSampleV1['kind'],
        value: Number(row.value),
        unit: row.unit as MetricSampleV1['unit'],
        subject: { kind: row.subject_kind as MetricSampleV1['subject']['kind'], id: row.subject_id },
        sampledAt: row.sampled_at,
        source: row.source as MetricSampleV1['source'],
        confidence: row.confidence as MetricSampleV1['confidence'],
        attribution: row.attribution as MetricSampleV1['attribution'],
        ...(row.freshness_ttl_ms !== null ? { freshnessTtlMs: Number(row.freshness_ttl_ms) } : {}),
        ...(row.context_json ? { context: JSON.parse(redactSensitiveJson(row.context_json)) as MetricSampleV1['context'] } : {}),
      },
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

  private reconcileEventMirrorForRun(runId: string): boolean {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(runId)) {
      throw new Error('Unsafe run ID in event journal');
    }
    const runsRoot = path.resolve(this.runsDir);
    const runDir = this.getRunDir(runId);
    const relative = path.relative(runsRoot, path.resolve(runDir));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Event mirror path escapes the runs directory');
    }
    if (fs.existsSync(runDir)) {
      const stat = fs.lstatSync(runDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error('Event mirror directory is not a real directory');
      }
    } else {
      fs.mkdirSync(runDir, { recursive: true });
    }
    const realRoot = fs.realpathSync(this.runsDir);
    const realRunDir = fs.realpathSync(runDir);
    const realRelative = path.relative(realRoot, realRunDir);
    if (!realRelative || realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
      throw new Error('Event mirror real path escapes the runs directory');
    }
    const rows = this.db.prepare(
      'SELECT ts, event_type, payload_json FROM task_events WHERE run_id = ? ORDER BY id ASC',
    ).all(runId) as unknown as Array<{ ts: string; event_type: string; payload_json: string }>;
    const lines = rows.map((event) => {
      const payload = JSON.parse(event.payload_json) as Record<string, unknown>;
      return JSON.stringify({ ts: event.ts, event: event.event_type, ...payload });
    });
    const fullContentBytes = lines.reduce(
      (sum, line) => sum + Buffer.byteLength(line, 'utf8') + 1,
      0,
    );
    if (fullContentBytes > MAX_EVENT_MIRROR_REBUILD_BYTES) {
      throw new Error('Event mirror exceeds the safe rebuild size limit');
    }

    // The SQLite journal remains complete and authoritative. Rebuild only the
    // newest whole JSONL records that fit the bounded active mirror segment.
    const retainedLines: string[] = [];
    let retainedBytes = 0;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]!;
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      if (lineBytes > this.eventMirrorMaxFileBytes) continue;
      if (retainedBytes + lineBytes > this.eventMirrorMaxFileBytes) break;
      retainedLines.push(line);
      retainedBytes += lineBytes;
    }
    const content = retainedLines.reverse().join('\n')
      + (retainedLines.length > 0 ? '\n' : '');
    const mirrorPath = path.join(runDir, 'events.jsonl');
    let current: string | null = null;
    try {
      const mirrorStat = fs.lstatSync(mirrorPath);
      if (!mirrorStat.isSymbolicLink() && mirrorStat.isFile()) current = fs.readFileSync(mirrorPath, 'utf8');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    if (current === content) return false;
    const temporaryPath = path.join(runDir, `.events.jsonl.${randomUUID()}.tmp`);
    const fd = fs.openSync(temporaryPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(temporaryPath, mirrorPath);
    } catch (error) {
      try { fs.unlinkSync(temporaryPath); } catch { /* best-effort cleanup */ }
      throw error;
    }
    return true;
  }

  /** Rebuild best-effort JSONL mirrors from the canonical SQLite event journal. */
  public reconcileEventMirrors(): EventMirrorRepairReport {
    const report: EventMirrorRepairReport = { checked: 0, repaired: 0, failed: 0 };
    const runs = this.db.prepare(
      'SELECT DISTINCT run_id FROM task_events ORDER BY run_id ASC',
    ).all() as unknown as Array<{ run_id: string }>;
    for (const row of runs) {
      report.checked += 1;
      try {
        if (this.reconcileEventMirrorForRun(row.run_id)) report.repaired += 1;
      } catch {
        report.failed += 1;
      }
    }
    return report;
  }

  public async writeArtifact(
    runId: string,
    name: string,
    content: string | Buffer,
    mimeType = 'text/plain; charset=utf-8',
  ): Promise<ArtifactEntry> {
    const safeName = path.basename(name);
    if (!safeName || safeName === '.' || safeName === '..') {
      throw new Error(`Invalid artifact name: ${name}`);
    }
    const { artifactsDir } = this.ensureRunDirs(runId);
    const fullPath = path.join(artifactsDir, safeName);
    const normalizedMime = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    const isTextMime = normalizedMime.startsWith('text/') || normalizedMime === 'application/json' || normalizedMime.endsWith('+json') || normalizedMime.endsWith('+xml') || ['application/xml', 'application/javascript', 'application/x-yaml', 'application/yaml', 'application/x-www-form-urlencoded'].includes(normalizedMime);
    const shouldRedact = typeof content === 'string' || isTextMime;
    const textContent = typeof content === 'string' ? content : content.toString('utf8');
    const isJsonMime = normalizedMime === 'application/json' || normalizedMime.endsWith('+json');
    const safeContent = !shouldRedact
      ? content
      : isJsonMime ? redactSensitiveJson(textContent) : redactSensitiveText(textContent);
    const buf = typeof safeContent === 'string' ? Buffer.from(safeContent, 'utf8') : safeContent;
    await fsp.writeFile(fullPath, buf);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const artifact: ArtifactEntry = {
      name: safeName,
      relativePath: path.join('artifacts', safeName),
      mimeType,
      sizeBytes: buf.byteLength,
      sha256,
    };
    // Artifact writes performed by adapters are first-class trace events. Only
    // bounded metadata is recorded; artifact bytes/content never enter the journal.
    const task = this.getTask(runId);
    if (task) {
      this.appendEvent(runId, 'artifact_written', {
        name: artifact.name,
        relativePath: artifact.relativePath,
        mimeType: artifact.mimeType,
        sizeBytes: artifact.sizeBytes,
        sha256: artifact.sha256,
      }, { source: 'worker' });
      const audit = task.auditContext;
      const subjectId = stableMetricSubjectId('artifact', `${runId}:${artifact.name}`);
      const context = {
        runId,
        ...(audit?.traceId ? { traceId: audit.traceId } : {}),
        ...(audit?.parentRunId ? { parentRunId: audit.parentRunId } : {}),
        ...(audit?.workflowId ? { workflowId: audit.workflowId } : {}),
        ...(audit?.workflowNodeId ? { workflowNodeId: audit.workflowNodeId } : {}),
        ...(audit?.agentId ? { agentId: audit.agentId } : {}),
        ...(task.role ? { roleId: task.role } : {}),
      };
      const sampledAt = new Date().toISOString();
      const samples = (['artifact.write_count', 'artifact.size_bytes'] as const).flatMap((name) => {
        const definition = METRIC_DEFINITIONS[name];
        const sample = validateMetricSample({
          schemaVersion: 1,
          name,
          kind: definition.kind,
          value: name === 'artifact.write_count' ? 1 : artifact.sizeBytes,
          unit: definition.unit,
          subject: { kind: 'artifact', id: subjectId },
          sampledAt,
          source: 'artifact_store',
          confidence: 'measured',
          attribution: 'direct',
          context,
        });
        return sample ? [sample] : [];
      });
      try { this.appendMetricSamples(samples); } catch { /* telemetry must not change artifact write outcome */ }
    }
    return artifact;
  }

  public async readArtifactChunk(
    runId: string,
    artifactName: string,
    offset = 0,
    maxBytes = 32768,
  ): Promise<ArtifactChunk> {
    const runDir = path.resolve(this.getRunDir(runId));
    let targetPath: string;
    let mimeType = 'text/plain; charset=utf-8';

    // Support top-level well-known run files (`worker.log`, `events.jsonl`, `result.json`, `request.json`)
    // as well as named files inside `artifacts/`.
    const safeBase = path.basename(artifactName);
    const topLevelFiles = new Set(['worker.log', 'events.jsonl', 'result.json', 'request.json']);
    if (topLevelFiles.has(safeBase) && artifactName === safeBase) {
      targetPath = path.resolve(runDir, safeBase);
      if (safeBase.endsWith('.json')) mimeType = 'application/json';
    } else {
      targetPath = path.resolve(runDir, 'artifacts', safeBase);
    }

    if (!targetPath.startsWith(runDir + path.sep)) {
      throw new Error(`Artifact path escapes run directory: ${artifactName}`);
    }

    // Recover the original artifact MIME type when available. Older runs may have
    // been written before writeArtifact() started redacting their text payloads.
    if (!topLevelFiles.has(safeBase)) {
      try {
        const artifactsJson = this.getTask(runId)?.artifactsJson;
        const entries = artifactsJson ? JSON.parse(artifactsJson) as unknown : [];
        if (Array.isArray(entries)) {
          const metadata = entries.find((entry) =>
            entry && typeof entry === 'object' &&
            ((entry as Record<string, unknown>)['name'] === safeBase ||
              (entry as Record<string, unknown>)['relativePath'] === path.join('artifacts', safeBase)),
          ) as Record<string, unknown> | undefined;
          if (typeof metadata?.['mimeType'] === 'string') mimeType = metadata['mimeType'];
        }
      } catch {
        // Fall back to conservative extension/top-level detection for legacy metadata.
      }
    }

    const stat = await fsp.stat(targetPath);
    const extension = path.extname(safeBase).toLowerCase();
    const normalizedMime = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    const isJson = normalizedMime === 'application/json' || normalizedMime.endsWith('+json') || extension === '.json';
    const shouldRedact = topLevelFiles.has(safeBase) || TEXT_ARTIFACT_EXTENSIONS.has(extension) ||
      isRedactableArtifactMime(mimeType);

    if (shouldRedact) {
      if (stat.size > MAX_TEXT_ARTIFACT_REDACTION_READ_BYTES) {
        throw new Error(
          `Text artifact '${safeBase}' exceeds the safe redaction read limit; refusing to return unsanitized content`,
        );
      }
      const raw = await fsp.readFile(targetPath);
      const source = raw.toString('utf8');
      const safeText = isJson ? redactSensitiveJson(source) : redactSensitiveText(source);
      const safeBuffer = Buffer.from(safeText, 'utf8');
      const safeOffset = Math.max(0, Math.min(offset, safeBuffer.byteLength));
      const safeLength = Math.max(0, Math.min(maxBytes, safeBuffer.byteLength - safeOffset));
      const chunk = safeBuffer.subarray(safeOffset, safeOffset + safeLength);
      return {
        name: safeBase,
        mimeType,
        totalBytes: safeBuffer.byteLength,
        offset: safeOffset,
        returnedBytes: chunk.byteLength,
        eof: safeOffset + chunk.byteLength >= safeBuffer.byteLength,
        content: chunk.toString('utf8'),
      };
    }

    // Binary artifacts retain bounded range reads without UTF-8 conversion.
    const safeOffset = Math.max(0, Math.min(offset, stat.size));
    const safeLength = Math.max(1, Math.min(maxBytes, stat.size - safeOffset));
    if (stat.size === 0 || safeOffset >= stat.size) {
      return {
        name: safeBase,
        mimeType,
        totalBytes: stat.size,
        offset: safeOffset,
        returnedBytes: 0,
        eof: true,
        content: '',
      };
    }

    const fh = await fsp.open(targetPath, 'r');
    try {
      const buf = Buffer.alloc(safeLength);
      const { bytesRead } = await fh.read(buf, 0, safeLength, safeOffset);
      return {
        name: safeBase,
        mimeType,
        totalBytes: stat.size,
        offset: safeOffset,
        returnedBytes: bytesRead,
        eof: safeOffset + bytesRead >= stat.size,
        content: buf.subarray(0, bytesRead).toString('utf8'),
      };
    } finally {
      await fh.close();
    }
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

  // ============================================================================
  // P15 Workflow Catalog, Runs & Artifact Lineage Persistence
  // ============================================================================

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
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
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
      status: String(row['status']) as WorkflowRunStatusRecord,
      inputs: JSON.parse(redactSensitiveJson(String(row['inputs_json']))) as Record<string, unknown>,
      snapshot: JSON.parse(redactSensitiveJson(String(row['snapshot_json']))) as PersistedWorkflowRunSnapshotRecord,
      stages: JSON.parse(redactSensitiveJson(String(row['stages_json']))) as Record<string, WorkflowStageExecutionStateRecord>,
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
    this.db
      .prepare(
        `INSERT INTO workflow_runs (
          run_id, workflow_id, pinned_version, tenant_id, trace_id, parent_run_id,
          status, inputs_json, snapshot_json, stages_json, outputs_json,
          error_code, error_message, created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.runId,
        record.workflowId,
        record.pinnedVersion,
        record.tenantId ?? null,
        record.traceId,
        record.parentRunId ?? null,
        record.status,
        redactSensitiveJson(JSON.stringify(record.inputs)),
        redactSensitiveJson(JSON.stringify(record.snapshot)),
        redactSensitiveJson(JSON.stringify(record.stages)),
        record.outputs ? redactSensitiveJson(JSON.stringify(record.outputs)) : null,
        record.errorCode ?? null,
        record.errorMessage ? redactSensitiveText(record.errorMessage) : null,
        record.createdAt,
        record.updatedAt,
        record.finishedAt ?? null,
      );
  }

  public updateWorkflowRun(
    runId: string,
    patch: {
      status?: WorkflowRunStatusRecord;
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
    const now = new Date().toISOString();
    const nextStatus = patch.status ?? existing.status;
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
          snapshot_json = ?,
          stages_json = ?,
          outputs_json = ?,
          error_code = ?,
          error_message = ?,
          updated_at = ?,
          finished_at = ?
        WHERE run_id = ?`,
      )
      .run(
        nextStatus,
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
    const safeLimit = Math.max(1, Math.min(200, Math.floor(filter.limit ?? 50)));
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM workflow_runs ${where} ORDER BY created_at DESC, run_id DESC LIMIT ?`)
      .all(...params, safeLimit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkflowRunRow(r));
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
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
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
    const safeLimit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 200)));
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM workflow_artifacts ${where} ORDER BY created_at ASC, artifact_id ASC LIMIT ?`)
      .all(...params, safeLimit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkflowArtifactRow(r));
  }

  // ---- Phase 3 (P18): First-Class Sessions & Conversation Management ----

  private mapSessionRow(row: Record<string, unknown>): SessionRecord {
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(String(row['tags_json'] ?? '[]'));
      if (Array.isArray(parsed)) tags = parsed.map((t) => String(t).trim()).filter(Boolean);
    } catch {
      tags = [];
    }
    return {
      sessionId: String(row['session_id']),
      title: String(row['title']),
      workMode: row['work_mode'] === 'project' ? 'project' : 'session',
      projectId: typeof row['project_id'] === 'string' && row['project_id'] ? row['project_id'] : null,
      clientId: typeof row['client_id'] === 'string' && row['client_id'] ? row['client_id'] : null,
      tenantId: typeof row['tenant_id'] === 'string' && row['tenant_id'] ? row['tenant_id'] : null,
      defaultNodeId: typeof row['default_node_id'] === 'string' && row['default_node_id'] ? row['default_node_id'] : null,
      tags,
      summary: typeof row['summary'] === 'string' && row['summary'] ? row['summary'] : null,
      pinned: Number(row['pinned'] ?? 0) === 1,
      archived: Number(row['archived'] ?? 0) === 1,
      taskCount: Number(row['task_count'] ?? 0),
      lastTaskAt: typeof row['last_task_at'] === 'string' && row['last_task_at'] ? row['last_task_at'] : null,
      lastTaskStatus: typeof row['last_task_status'] === 'string' && row['last_task_status'] ? row['last_task_status'] : null,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    };
  }

  public createSession(input: {
    sessionId?: string;
    title: string;
    workMode?: 'session' | 'project';
    projectId?: string | null;
    clientId?: string | null;
    tenantId?: string | null;
    defaultNodeId?: string | null;
    tags?: string[];
    summary?: string | null;
    pinned?: boolean;
  }): SessionRecord {
    const title = redactSensitiveText(input.title.trim()).slice(0, 160);
    if (!title) throw new Error('Session title is required');
    const sessionId =
      input.sessionId && /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/.test(input.sessionId.trim())
        ? input.sessionId.trim()
        : `sess_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const workMode: 'session' | 'project' = input.workMode === 'project' || input.projectId ? 'project' : 'session';
    const tags = Array.isArray(input.tags)
      ? Array.from(new Set(input.tags.map((t) => String(t).trim()).filter(Boolean))).slice(0, 20)
      : [];
    const summary = input.summary ? redactSensitiveText(input.summary.trim()).slice(0, 1000) : null;
    this.db
      .prepare(
        `INSERT INTO sessions (
          session_id, title, work_mode, project_id, client_id, tenant_id,
          default_node_id, tags_json, summary, pinned, archived, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        sessionId,
        title,
        workMode,
        input.projectId?.trim() || null,
        input.clientId?.trim() || null,
        input.tenantId?.trim() || null,
        input.defaultNodeId?.trim() || null,
        JSON.stringify(tags),
        summary,
        input.pinned ? 1 : 0,
        now,
        now,
      );
    return this.getSession(sessionId, input.tenantId ?? undefined)!;
  }

  public getSession(sessionId: string, tenantId?: string): SessionRecord | null {
    const query = tenantId !== undefined
      ? `SELECT s.*,
           (SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.session_id) AS task_count,
           (SELECT MAX(t.created_at) FROM tasks t WHERE t.session_id = s.session_id) AS last_task_at,
           (SELECT t.status FROM tasks t WHERE t.session_id = s.session_id ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1) AS last_task_status
         FROM sessions s WHERE s.session_id = ? AND s.tenant_id = ?`
      : `SELECT s.*,
           (SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.session_id) AS task_count,
           (SELECT MAX(t.created_at) FROM tasks t WHERE t.session_id = s.session_id) AS last_task_at,
           (SELECT t.status FROM tasks t WHERE t.session_id = s.session_id ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1) AS last_task_status
         FROM sessions s WHERE s.session_id = ?`;
    const row = (
      tenantId !== undefined
        ? this.db.prepare(query).get(sessionId, tenantId)
        : this.db.prepare(query).get(sessionId)
    ) as Record<string, unknown> | undefined;
    return row ? this.mapSessionRow(row) : null;
  }

  public listSessions(
    filter: {
      workMode?: 'session' | 'project';
      projectId?: string;
      clientId?: string;
      nodeId?: string;
      localNodeId?: string;
      archived?: boolean;
      pinned?: boolean;
      query?: string;
      tenantId?: string;
      limit?: number;
    } = {},
  ): SessionRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.tenantId !== undefined) {
      clauses.push('s.tenant_id = ?');
      params.push(filter.tenantId);
    }
    if (filter.workMode) {
      clauses.push('s.work_mode = ?');
      params.push(filter.workMode);
    }
    if (filter.projectId) {
      clauses.push('s.project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.clientId) {
      clauses.push('s.client_id = ?');
      params.push(filter.clientId);
    }
    if (filter.nodeId && filter.nodeId !== 'all') {
      const target = filter.nodeId.trim();
      const localId = (filter.localNodeId ?? this.nodeId ?? '').trim();
      if (target === 'local' || (localId && target === localId)) {
        if (localId && localId !== 'local') {
          clauses.push("(s.default_node_id IS NULL OR s.default_node_id = '' OR s.default_node_id = 'local' OR s.default_node_id = ?)");
          params.push(localId);
        } else {
          clauses.push("(s.default_node_id IS NULL OR s.default_node_id = '' OR s.default_node_id = 'local')");
        }
      } else {
        clauses.push('s.default_node_id = ?');
        params.push(target);
      }
    }
    if (typeof filter.archived === 'boolean') {
      clauses.push('s.archived = ?');
      params.push(filter.archived ? 1 : 0);
    }
    if (typeof filter.pinned === 'boolean') {
      clauses.push('s.pinned = ?');
      params.push(filter.pinned ? 1 : 0);
    }
    if (filter.query && filter.query.trim()) {
      const like = `%${filter.query.trim()}%`;
      clauses.push('(s.title LIKE ? OR COALESCE(s.summary, \'\') LIKE ? OR s.tags_json LIKE ? OR s.session_id LIKE ? OR COALESCE(s.client_id, \'\') LIKE ?)');
      params.push(like, like, like, like, like);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = Math.max(1, Math.min(200, Math.floor(filter.limit ?? 50)));
    const rows = this.db
      .prepare(
        `SELECT s.*,
           (SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.session_id) AS task_count,
           (SELECT MAX(t.created_at) FROM tasks t WHERE t.session_id = s.session_id) AS last_task_at,
           (SELECT t.status FROM tasks t WHERE t.session_id = s.session_id ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1) AS last_task_status
         FROM sessions s ${where}
         ORDER BY s.archived ASC, s.pinned DESC, s.updated_at DESC, s.session_id DESC
         LIMIT ?`,
      )
      .all(...params, safeLimit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSessionRow(r));
  }

  public updateSession(
    sessionId: string,
    patch: {
      title?: string;
      workMode?: 'session' | 'project';
      projectId?: string | null;
      defaultNodeId?: string | null;
      tags?: string[];
      summary?: string | null;
      pinned?: boolean;
      archived?: boolean;
    },
    tenantId?: string,
  ): SessionRecord | null {
    const existing = this.getSession(sessionId, tenantId);
    if (!existing) return null;
    const sets: string[] = ['updated_at = ?'];
    const params: Array<string | number | null> = [new Date().toISOString()];
    if (typeof patch.title === 'string') {
      const cleanTitle = redactSensitiveText(patch.title.trim()).slice(0, 160);
      if (!cleanTitle) throw new Error('Session title cannot be empty');
      sets.push('title = ?');
      params.push(cleanTitle);
    }
    if (patch.workMode === 'session' || patch.workMode === 'project') {
      sets.push('work_mode = ?');
      params.push(patch.workMode);
    }
    if (patch.projectId !== undefined) {
      sets.push('project_id = ?');
      params.push(patch.projectId ? patch.projectId.trim() : null);
    }
    if (patch.defaultNodeId !== undefined) {
      sets.push('default_node_id = ?');
      params.push(patch.defaultNodeId ? patch.defaultNodeId.trim() : null);
    }
    if (Array.isArray(patch.tags)) {
      const cleanTags = Array.from(new Set(patch.tags.map((t) => String(t).trim()).filter(Boolean))).slice(0, 20);
      sets.push('tags_json = ?');
      params.push(JSON.stringify(cleanTags));
    }
    if (patch.summary !== undefined) {
      sets.push('summary = ?');
      params.push(patch.summary ? redactSensitiveText(patch.summary.trim()).slice(0, 1000) : null);
    }
    if (typeof patch.pinned === 'boolean') {
      sets.push('pinned = ?');
      params.push(patch.pinned ? 1 : 0);
    }
    if (typeof patch.archived === 'boolean') {
      sets.push('archived = ?');
      params.push(patch.archived ? 1 : 0);
    }
    params.push(sessionId);
    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE session_id = ?`).run(...params);
    return this.getSession(sessionId, tenantId);
  }

  public deleteSession(sessionId: string, tenantId?: string): { deleted: boolean; sessionId: string } {
    const existing = this.getSession(sessionId, tenantId);
    if (!existing) return { deleted: false, sessionId };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Use empty string sentinel so explicitly deleted sessions are not auto-recreated during sync.
      this.db.prepare("UPDATE tasks SET session_id = '' WHERE session_id = ?").run(sessionId);
      this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return { deleted: true, sessionId };
  }

  public attachTaskToSession(runId: string, sessionId: string): void {
    const now = new Date().toISOString();
    this.db.prepare('UPDATE tasks SET session_id = ? WHERE run_id = ?').run(sessionId, runId);
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?').run(now, sessionId);
  }

  private normalizeSessionSlug(raw: string, fallback: string, maxLen = 24): string {
    const cleaned = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, maxLen);
    return cleaned || fallback;
  }

  private deriveAutoSessionForTaskRow(
    row: {
      run_id: string;
      request_json: string;
      audit_context_json: string | null;
      created_at: string;
      updated_at: string;
    },
    localNodeId?: string,
  ): {
    sessionId: string;
    title: string;
    workMode: 'session' | 'project';
    projectId: string | null;
    clientId: string;
    tenantId: string | null;
    defaultNodeId: string;
    tags: string[];
    createdAt: string;
    updatedAt: string;
  } {
    let reqObj: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.request_json);
      if (parsed && typeof parsed === 'object') reqObj = parsed as Record<string, unknown>;
    } catch { /* ignore */ }
    let auditObj: Record<string, unknown> = {};
    try {
      if (row.audit_context_json) {
        const parsed = JSON.parse(row.audit_context_json);
        if (parsed && typeof parsed === 'object') auditObj = parsed as Record<string, unknown>;
      }
    } catch { /* ignore */ }

    const projectId = typeof reqObj['project'] === 'string' && reqObj['project'].trim() ? reqObj['project'].trim() : null;
    const rawTargetNode = typeof reqObj['target_node'] === 'string' ? reqObj['target_node'].trim() : '';
    const originNodeId = typeof auditObj['originNodeId'] === 'string' && auditObj['originNodeId'].trim()
      ? auditObj['originNodeId'].trim()
      : '';
    const fallbackNode = (localNodeId ?? this.nodeId ?? 'local').trim() || 'local';
    const nodeId =
      rawTargetNode && rawTargetNode !== 'local' && rawTargetNode !== 'auto'
        ? rawTargetNode
        : (originNodeId || fallbackNode);

    const initiator = typeof auditObj['initiator'] === 'string' && auditObj['initiator'].trim()
      ? auditObj['initiator'].trim()
      : '';
    const initiatorId = typeof auditObj['initiatorId'] === 'string' && auditObj['initiatorId'].trim()
      ? auditObj['initiatorId'].trim()
      : '';
    const clientId = initiatorId || initiator || 'local';
    const tenantId = typeof auditObj['tenantId'] === 'string' && auditObj['tenantId'].trim()
      ? auditObj['tenantId'].trim()
      : null;
    const tenantSuffix = tenantId
      ? '_' + createHash('sha256').update(tenantId).digest('hex').slice(0, 8)
      : '';
    const dateKey = (row.created_at || new Date().toISOString()).slice(0, 10);
    const nodeSlug = this.normalizeSessionSlug(nodeId, 'local', 18);

    if (projectId) {
      const projSlug = this.normalizeSessionSlug(projectId, 'project', 24);
      return {
        sessionId: `auto_proj_${projSlug}_${nodeSlug}${tenantSuffix}`.slice(0, 80),
        title: `Project: ${projectId}`,
        workMode: 'project',
        projectId,
        clientId,
        tenantId,
        defaultNodeId: nodeId,
        tags: ['auto', 'project', nodeId],
        createdAt: row.created_at,
        updatedAt: row.updated_at || row.created_at,
      };
    }

    const clientSlug = this.normalizeSessionSlug(clientId, 'local', 18);
    const labelMap: Record<string, string> = {
      mcp: 'MCP',
      mcp_client: 'MCP',
      remote_mcp: 'MCP',
      local_api: 'CLI',
      cli: 'CLI',
      web_api: 'Web',
      workflow: 'Workflow',
      system: 'System',
      local: 'Local',
    };
    const clientLabel = labelMap[clientId] ?? clientId;
    return {
      sessionId: `auto_day_${dateKey}_${nodeSlug}_${clientSlug}${tenantSuffix}`.slice(0, 80),
      title: `${clientLabel} · ${dateKey}`,
      workMode: 'session',
      projectId: null,
      clientId,
      tenantId,
      defaultNodeId: nodeId,
      tags: ['auto', clientId, nodeId],
      createdAt: row.created_at,
      updatedAt: row.updated_at || row.created_at,
    };
  }

  public ensureAutoSessionForTask(runId: string, localNodeId?: string): string | null {
    const row = this.db
      .prepare(
        `SELECT run_id, session_id, request_json, audit_context_json, created_at, updated_at
         FROM tasks WHERE run_id = ?`,
      )
      .get(runId) as
      | {
          run_id: string;
          session_id: string | null;
          request_json: string;
          audit_context_json: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    if (row.session_id !== null) return row.session_id || null;

    const derived = this.deriveAutoSessionForTaskRow(row, localNodeId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO sessions (
            session_id, title, work_mode, project_id, client_id, tenant_id,
            default_node_id, tags_json, summary, pinned, archived, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, ?)`,
        )
        .run(
          derived.sessionId,
          derived.title,
          derived.workMode,
          derived.projectId,
          derived.clientId,
          derived.tenantId,
          derived.defaultNodeId,
          JSON.stringify(derived.tags),
          derived.createdAt,
          derived.updatedAt,
        );
      this.db
        .prepare('UPDATE tasks SET session_id = ? WHERE run_id = ? AND session_id IS NULL')
        .run(derived.sessionId, runId);
      this.db
        .prepare(
          `UPDATE sessions
           SET updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
           WHERE session_id = ?`,
        )
        .run(derived.updatedAt, derived.updatedAt, derived.sessionId);
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return derived.sessionId;
  }

  public syncUnlinkedTasksToSessions(localNodeId?: string, maxTasks = 500): number {
    const hasUnlinked = this.db
      .prepare('SELECT 1 FROM tasks WHERE session_id IS NULL LIMIT 1')
      .get();
    if (!hasUnlinked) return 0;

    const safeMax = Math.max(1, Math.min(2000, Math.floor(maxTasks)));
    const rows = this.db
      .prepare(
        `SELECT run_id, request_json, audit_context_json, created_at, updated_at
         FROM tasks
         WHERE session_id IS NULL
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(safeMax) as unknown as Array<{
        run_id: string;
        request_json: string;
        audit_context_json: string | null;
        created_at: string;
        updated_at: string;
      }>;
    if (rows.length === 0) return 0;

    const insertSession = this.db.prepare(
      `INSERT OR IGNORE INTO sessions (
        session_id, title, work_mode, project_id, client_id, tenant_id,
        default_node_id, tags_json, summary, pinned, archived, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, ?)`,
    );
    const linkTask = this.db.prepare(
      'UPDATE tasks SET session_id = ? WHERE run_id = ? AND session_id IS NULL',
    );
    const touchSession = this.db.prepare(
      `UPDATE sessions
       SET updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
       WHERE session_id = ?`,
    );

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        const derived = this.deriveAutoSessionForTaskRow(row, localNodeId);
        insertSession.run(
          derived.sessionId,
          derived.title,
          derived.workMode,
          derived.projectId,
          derived.clientId,
          derived.tenantId,
          derived.defaultNodeId,
          JSON.stringify(derived.tags),
          derived.createdAt,
          derived.updatedAt,
        );
        linkTask.run(derived.sessionId, row.run_id);
        touchSession.run(derived.updatedAt, derived.updatedAt, derived.sessionId);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return rows.length;
  }

  public listTasksForSession(sessionId: string, tenantId?: string, limit = 100): TaskRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = (
      tenantId !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM tasks
               WHERE session_id = ?
                 AND audit_context_json IS NOT NULL
                 AND json_valid(audit_context_json)
                 AND json_extract(audit_context_json, '$.tenantId') = ?
               ORDER BY created_at ASC, rowid ASC LIMIT ?`,
            )
            .all(sessionId, tenantId, safeLimit)
        : this.db
            .prepare('SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?')
            .all(sessionId, safeLimit)
    ) as unknown as RawTaskRow[];
    return rows.map((r) => mapRow(r));
  }

  public readSessionTranscript(runId: string, createdAt?: string | null): string | null {
    try {
      const p = this.getConversationLogPath(runId, createdAt);
      if (!fs.existsSync(p)) return null;
      const st = fs.lstatSync(p);
      if (!st.isFile() || st.isSymbolicLink()) return null;
      const raw = fs.readFileSync(p, 'utf8').slice(0, 65536);
      return redactSensitiveText(raw);
    } catch {
      return null;
    }
  }
}
