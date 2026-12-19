/** Canonical, allowlisted operations-event projection. Raw task-event payloads never cross this boundary. */
export const OPERATIONS_EVENT_SCHEMA_VERSION = 1 as const;

export const OPERATIONS_EVENT_CATEGORIES = [
  'task', 'agent', 'workflow', 'worker', 'node', 'backend', 'artifact', 'policy', 'security', 'system', 'approval', 'review',
] as const;
export type OperationsEventCategory = (typeof OPERATIONS_EVENT_CATEGORIES)[number];

export const OPERATIONS_EVENT_SEVERITIES = ['debug', 'info', 'warning', 'error', 'critical'] as const;
export type OperationsEventSeverity = (typeof OPERATIONS_EVENT_SEVERITIES)[number];

export const OPERATIONS_EVENT_SOURCES = ['hub', 'worker', 'agent', 'node', 'backend', 'policy', 'system'] as const;
export type OperationsEventSource = (typeof OPERATIONS_EVENT_SOURCES)[number];

export const OPERATIONS_RESOURCE_KINDS = [
  'task', 'agent', 'workflow', 'workflow_node', 'worker', 'node', 'backend', 'tool', 'artifact', 'system',
] as const;
export type OperationsResourceKind = (typeof OPERATIONS_RESOURCE_KINDS)[number];

export interface OperationsResourceRef {
  kind: OperationsResourceKind;
  id: string;
}

export type OperationsEventDetail = string | number | boolean | null;

/** Versioned normalized event; eventKey is stable per source record, not an incident dedupe key. */
export interface OperationsEventV1 {
  schemaVersion: 1;
  eventKey: string;
  sourceEventId: number;
  sourceEventType: string;
  eventType: string;
  summaryCode: string;
  category: OperationsEventCategory;
  severity: OperationsEventSeverity;
  source: OperationsEventSource;
  occurredAt: string;
  resource: OperationsResourceRef;
  relatedResources: OperationsResourceRef[];
  runId?: string;
  nodeId: string;
  traceId?: string;
  correlationId?: string;
  details: Record<string, OperationsEventDetail>;
}

export interface TaskEventRecordV1 {
  id: number;
  ts: string;
  eventType: string;
  payload: Record<string, unknown>;
}

export const DEFAULT_OPERATIONS_EVENT_RETENTION_DAYS = 90;
export const DEFAULT_OPERATIONS_EVENT_MAX_EVENTS = 100_000;

export interface OperationsEventQuery {
  afterId?: number;
  limit?: number;
  category?: OperationsEventCategory;
  severity?: OperationsEventSeverity;
  source?: OperationsEventSource;
  eventType?: string;
  resourceKind?: OperationsResourceKind;
  resourceId?: string;
  runId?: string;
  nodeId?: string;
  traceId?: string;
  /** Exact persisted Tenant owner; null selects platform/unowned events. */
  tenantId?: string | null;
  since?: string;
  until?: string;
}

export interface StoredOperationsEvent {
  id: number;
  event: OperationsEventV1;
}

interface TaskEventDefinition {
  eventType: string;
  summaryCode: string;
  category: OperationsEventCategory;
  severity: OperationsEventSeverity;
  source: OperationsEventSource;
}

/** Only known event types are projected. New producers must add an explicit mapping here. */
export const TASK_EVENT_DEFINITIONS: Readonly<Record<string, TaskEventDefinition>> = {
  audit_context_established: { eventType: 'task.context_established', summaryCode: 'context_established', category: 'task', severity: 'debug', source: 'hub' },
  status_changed: { eventType: 'task.status_changed', summaryCode: 'status_changed', category: 'task', severity: 'info', source: 'hub' },
  task_outcome: { eventType: 'task.outcome', summaryCode: 'task_outcome', category: 'task', severity: 'info', source: 'hub' },
  agent_route_selected: { eventType: 'agent.route_selected', summaryCode: 'agent_route_selected', category: 'agent', severity: 'info', source: 'hub' },
  dispatch_admitted: { eventType: 'task.dispatch_admitted', summaryCode: 'dispatch_admitted', category: 'task', severity: 'info', source: 'hub' },
  cross_review_requested: { eventType: 'review.requested', summaryCode: 'review_requested', category: 'review', severity: 'info', source: 'hub' },
  patch_approved_merged: { eventType: 'approval.patch_approved', summaryCode: 'patch_approved', category: 'approval', severity: 'info', source: 'hub' },
  patch_rejected: { eventType: 'approval.patch_rejected', summaryCode: 'patch_rejected', category: 'approval', severity: 'warning', source: 'hub' },
  retry_attempt_started: { eventType: 'task.retry_started', summaryCode: 'retry_started', category: 'task', severity: 'info', source: 'hub' },
  pre_pipeline_start: { eventType: 'task.pipeline_started', summaryCode: 'pipeline_started', category: 'task', severity: 'info', source: 'hub' },
  pre_pipeline_end: { eventType: 'task.pipeline_finished', summaryCode: 'pipeline_finished', category: 'task', severity: 'info', source: 'hub' },
  post_pipeline_start: { eventType: 'task.post_pipeline_started', summaryCode: 'post_pipeline_started', category: 'task', severity: 'info', source: 'hub' },
  post_pipeline_end: { eventType: 'task.post_pipeline_finished', summaryCode: 'post_pipeline_finished', category: 'task', severity: 'info', source: 'hub' },
  worker_spawned: { eventType: 'worker.spawned', summaryCode: 'worker_spawned', category: 'worker', severity: 'info', source: 'hub' },
  worker_fallback_skipped: { eventType: 'worker.fallback_skipped', summaryCode: 'worker_fallback_skipped', category: 'worker', severity: 'warning', source: 'hub' },
  worker_fallback: { eventType: 'worker.fallback', summaryCode: 'worker_fallback', category: 'worker', severity: 'warning', source: 'hub' },
  grounding_validation_failed: { eventType: 'task.validation_failed', summaryCode: 'validation_failed', category: 'task', severity: 'error', source: 'hub' },
  failure_classified: { eventType: 'task.failure_classified', summaryCode: 'failure_classified', category: 'task', severity: 'error', source: 'hub' },
  retry_declined: { eventType: 'task.retry_declined', summaryCode: 'retry_declined', category: 'task', severity: 'warning', source: 'hub' },
  retry_exhausted: { eventType: 'task.retry_exhausted', summaryCode: 'retry_exhausted', category: 'task', severity: 'error', source: 'hub' },
  retry_scheduled: { eventType: 'task.retry_scheduled', summaryCode: 'retry_scheduled', category: 'task', severity: 'warning', source: 'hub' },
  retry_enqueue_superseded: { eventType: 'task.retry_superseded', summaryCode: 'retry_superseded', category: 'task', severity: 'warning', source: 'hub' },
  retry_enqueue_failed: { eventType: 'task.retry_enqueue_failed', summaryCode: 'retry_enqueue_failed', category: 'task', severity: 'error', source: 'hub' },
  metric_samples_write_failed: { eventType: 'system.metrics_write_failed', summaryCode: 'metrics_write_failed', category: 'system', severity: 'warning', source: 'hub' },
  artifact_written: { eventType: 'artifact.written', summaryCode: 'artifact_written', category: 'artifact', severity: 'info', source: 'hub' },
  task_recovery_decision: { eventType: 'task.recovery_decision', summaryCode: 'recovery_decision', category: 'task', severity: 'warning', source: 'hub' },
};

export const SYSTEM_OPERATIONS_EVENT_DEFINITIONS: Readonly<Record<string, TaskEventDefinition>> = {
  policy_denied: { eventType: 'policy.denied', summaryCode: 'policy_denied', category: 'policy', severity: 'warning', source: 'policy' },
  ssrf_blocked: { eventType: 'security.ssrf_blocked', summaryCode: 'ssrf_blocked', category: 'security', severity: 'critical', source: 'policy' },
  node_unreachable: { eventType: 'node.unreachable', summaryCode: 'node_unreachable', category: 'node', severity: 'error', source: 'node' },
  node_disabled: { eventType: 'node.disabled', summaryCode: 'node_disabled', category: 'node', severity: 'warning', source: 'node' },
  node_enabled: { eventType: 'node.enabled', summaryCode: 'node_enabled', category: 'node', severity: 'info', source: 'node' },
  node_degraded: { eventType: 'node.degraded', summaryCode: 'node_degraded', category: 'node', severity: 'warning', source: 'node' },
  node_telemetry_stale: { eventType: 'node.telemetry_stale', summaryCode: 'node_telemetry_stale', category: 'node', severity: 'warning', source: 'node' },
  node_recovered: { eventType: 'node.recovered', summaryCode: 'node_recovered', category: 'node', severity: 'info', source: 'node' },
  backend_unavailable: { eventType: 'backend.unavailable', summaryCode: 'backend_unavailable', category: 'backend', severity: 'error', source: 'backend' },
  backend_recovered: { eventType: 'backend.recovered', summaryCode: 'backend_recovered', category: 'backend', severity: 'info', source: 'backend' },
  operation_proposal_prepared: { eventType: 'operation.proposal_prepared', summaryCode: 'proposal_prepared', category: 'policy', severity: 'info', source: 'system' },
  operation_proposal_evaluated: { eventType: 'operation.proposal_evaluated', summaryCode: 'proposal_evaluated', category: 'policy', severity: 'info', source: 'policy' },
  operation_proposal_approved: { eventType: 'operation.proposal_approved', summaryCode: 'proposal_approved', category: 'approval', severity: 'info', source: 'system' },
  operation_runbook_execution_started: { eventType: 'operation.runbook_execution_started', summaryCode: 'runbook_execution_started', category: 'system', severity: 'info', source: 'system' },
  operation_runbook_execution_applied: { eventType: 'operation.runbook_execution_applied', summaryCode: 'runbook_execution_applied', category: 'system', severity: 'info', source: 'system' },
  operation_runbook_execution_failed: { eventType: 'operation.runbook_execution_failed', summaryCode: 'runbook_execution_failed', category: 'system', severity: 'error', source: 'system' },
  operation_runbook_rolled_back: { eventType: 'operation.runbook_rolled_back', summaryCode: 'runbook_rolled_back', category: 'approval', severity: 'warning', source: 'system' },
};

export interface NewSystemOperationsEventInput {
  sourceEventType: keyof typeof SYSTEM_OPERATIONS_EVENT_DEFINITIONS | string;
  nodeId: string;
  occurredAt?: string;
  resource: OperationsResourceRef;
  relatedResources?: OperationsResourceRef[];
  runId?: string;
  correlationId?: string;
  details?: Record<string, unknown>;
}

const CATEGORY_SET = new Set<string>(OPERATIONS_EVENT_CATEGORIES);
const SEVERITY_SET = new Set<string>(OPERATIONS_EVENT_SEVERITIES);
const SOURCE_SET = new Set<string>(OPERATIONS_EVENT_SOURCES);
const RESOURCE_KIND_SET = new Set<string>(OPERATIONS_RESOURCE_KINDS);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EVENT_TYPE = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9_]*)+$/;
const SOURCE_EVENT_TYPE = /^[a-z][a-z0-9_]{0,63}$/;
const DETAIL_KEY = /^[a-z][a-zA-Z0-9_]{0,47}$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID.test(value);
}

function safeString(value: unknown, maxLength = 128): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && !/[\r\n\0]/.test(value)
    ? value : undefined;
}

function addDetail(details: Record<string, OperationsEventDetail>, key: string, value: unknown): void {
  if (typeof value === 'string') {
    const clean = safeString(value, 128);
    if (clean) details[key] = clean;
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    details[key] = value;
  } else if (typeof value === 'boolean') {
    details[key] = value;
  }
}

function projectDetails(eventType: string, payload: Record<string, unknown>): Record<string, OperationsEventDetail> {
  const details: Record<string, OperationsEventDetail> = {};
  const fields: Record<string, readonly string[]> = {
    status_changed: ['from', 'to', 'errorCode'],
    task_outcome: ['outcome', 'errorCode', 'durationMs', 'attempts'],
    dispatch_admitted: ['decision', 'role', 'adapter', 'permissionTier', 'agentRouteStatus'],
    agent_route_selected: ['agentVersion', 'rolloutCandidate', 'reasonCode'],
    retry_attempt_started: ['attempt', 'maxRetries', 'idempotent'],
    retry_declined: ['reasonCode', 'attempt'],
    retry_exhausted: ['attempt', 'maxRetries', 'reasonCode'],
    retry_scheduled: ['attempt', 'delayMs', 'reasonCode'],
    retry_enqueue_superseded: ['attempt', 'reasonCode'],
    retry_enqueue_failed: ['attempt', 'reasonCode'],
    failure_classified: ['failureClass', 'errorCode', 'retryable'],
    task_recovery_decision: ['decision', 'reasonCode'],
    metric_samples_write_failed: ['sampleCount'],
    artifact_written: ['sizeBytes'],
    pre_pipeline_start: ['tool'],
    pre_pipeline_end: ['tool', 'ok'],
    post_pipeline_start: ['step'],
    post_pipeline_end: ['step', 'ok'],
    worker_fallback: ['fallbackKind', 'reasonCode'],
    worker_fallback_skipped: ['reasonCode'],
    worker_spawned: ['pid'],
    grounding_validation_failed: ['reasonCode'],
  };
  for (const key of fields[eventType] ?? []) addDetail(details, key, payload[key]);
  return details;
}

function severityFor(eventType: string, payload: Record<string, unknown>, fallback: OperationsEventSeverity): OperationsEventSeverity {
  if (eventType === 'status_changed') {
    const status = payload['to'];
    if (status === 'failed' || status === 'timed_out') return 'error';
    if (status === 'cancelled') return 'warning';
  }
  if (eventType === 'task_outcome') {
    const outcome = payload['outcome'];
    if (outcome === 'failed' || outcome === 'timed_out') return 'error';
    if (outcome === 'cancelled') return 'warning';
  }
  return fallback;
}

/** Reject malformed or unsafe normalized event data; callers may persist only the returned value. */
export function validateOperationsEventV1(value: unknown): OperationsEventV1 | null {
  if (!isRecord(value) || value['schemaVersion'] !== OPERATIONS_EVENT_SCHEMA_VERSION) return null;
  const allowedKeys = new Set([
    'schemaVersion', 'eventKey', 'sourceEventId', 'sourceEventType', 'eventType', 'summaryCode', 'category',
    'severity', 'source', 'occurredAt', 'resource', 'relatedResources', 'runId', 'nodeId', 'traceId',
    'correlationId', 'details',
  ]);
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) return null;
  if (!safeId(value['eventKey']) || !Number.isSafeInteger(value['sourceEventId']) || (value['sourceEventId'] as number) < 1
    || typeof value['sourceEventType'] !== 'string' || !SOURCE_EVENT_TYPE.test(value['sourceEventType'])
    || typeof value['eventType'] !== 'string' || !EVENT_TYPE.test(value['eventType'])
    || typeof value['summaryCode'] !== 'string' || !EVENT_TYPE.test(value['summaryCode'])
    || typeof value['category'] !== 'string' || !CATEGORY_SET.has(value['category'])
    || typeof value['severity'] !== 'string' || !SEVERITY_SET.has(value['severity'])
    || typeof value['source'] !== 'string' || !SOURCE_SET.has(value['source'])
    || typeof value['occurredAt'] !== 'string' || !ISO_TIMESTAMP.test(value['occurredAt']) || !Number.isFinite(Date.parse(value['occurredAt']))
    || (value['runId'] !== undefined && !safeId(value['runId'])) || !safeId(value['nodeId'])) return null;
  if (value['eventKey'] !== `${value['nodeId']}:${value['sourceEventId']}`) return null;
  const resource = value['resource'];
  if (!isRecord(resource) || typeof resource['kind'] !== 'string' || !RESOURCE_KIND_SET.has(resource['kind']) || !safeId(resource['id'])) return null;
  const relatedResources = value['relatedResources'];
  if (!Array.isArray(relatedResources) || relatedResources.length > 16 || relatedResources.some((item) =>
    !isRecord(item) || typeof item['kind'] !== 'string' || !RESOURCE_KIND_SET.has(item['kind']) || !safeId(item['id']),
  )) return null;
  for (const key of ['traceId', 'correlationId'] as const) {
    if (value[key] !== undefined && !safeId(value[key])) return null;
  }
  const details = value['details'];
  if (!isRecord(details) || Object.keys(details).length > 32) return null;
  for (const [key, detail] of Object.entries(details)) {
    if (!DETAIL_KEY.test(key) || !(detail === null || typeof detail === 'boolean'
      || (typeof detail === 'number' && Number.isFinite(detail))
      || (typeof detail === 'string' && detail.length <= 256 && !/[\r\n\0]/.test(detail)))) return null;
  }
  return {
    schemaVersion: 1,
    eventKey: value['eventKey'],
    sourceEventId: value['sourceEventId'] as number,
    sourceEventType: value['sourceEventType'],
    eventType: value['eventType'],
    summaryCode: value['summaryCode'],
    category: value['category'] as OperationsEventCategory,
    severity: value['severity'] as OperationsEventSeverity,
    source: value['source'] as OperationsEventSource,
    occurredAt: value['occurredAt'],
    resource: { kind: resource['kind'] as OperationsResourceKind, id: resource['id'] },
    relatedResources: relatedResources.map((item) => ({ kind: (item as Record<string, unknown>)['kind'] as OperationsResourceKind, id: (item as Record<string, unknown>)['id'] as string })),
    ...(value['runId'] ? { runId: value['runId'] as string } : {}),
    nodeId: value['nodeId'],
    ...(value['traceId'] ? { traceId: value['traceId'] as string } : {}),
    ...(value['correlationId'] ? { correlationId: value['correlationId'] as string } : {}),
    details: { ...details } as Record<string, OperationsEventDetail>,
  };
}

/** Project a persisted task event into the operator-facing event contract using allowlisted fields only. */
export function normalizeTaskEvent(record: TaskEventRecordV1): OperationsEventV1 | null {
  if (!record || !Number.isSafeInteger(record.id) || record.id < 1 || !isRecord(record.payload)
    || typeof record.eventType !== 'string' || !SOURCE_EVENT_TYPE.test(record.eventType)
    || typeof record.ts !== 'string' || !ISO_TIMESTAMP.test(record.ts) || !Number.isFinite(Date.parse(record.ts))) return null;
  const definition = TASK_EVENT_DEFINITIONS[record.eventType];
  if (!definition) return null;
  const payload = record.payload;
  const runId = payload['run_id'];
  const nodeId = payload['node_id'];
  if (!safeId(runId) || !safeId(nodeId)) return null;
  const auditContext = isRecord(payload['audit_context']) ? payload['audit_context'] : {};
  const traceId = safeId(auditContext['traceId']) ? auditContext['traceId'] : undefined;
  const correlationId = safeId(payload['correlation_id']) ? payload['correlation_id'] : undefined;
  const agentId = safeId(payload['agent_id']) ? payload['agent_id'] : undefined;
  const workflowId = safeId(auditContext['workflowId']) ? auditContext['workflowId'] : undefined;
  const workflowNodeId = safeId(auditContext['workflowNodeId']) ? auditContext['workflowNodeId'] : undefined;
  const source = definition.source;
  const relatedResources: OperationsResourceRef[] = [];
  if (agentId) relatedResources.push({ kind: 'agent', id: agentId });
  if (workflowId) relatedResources.push({ kind: 'workflow', id: workflowId });
  if (workflowNodeId) relatedResources.push({ kind: 'workflow_node', id: workflowNodeId });
  const normalized: OperationsEventV1 = {
    schemaVersion: 1,
    eventKey: `${nodeId}:${record.id}`,
    sourceEventId: record.id,
    sourceEventType: record.eventType,
    eventType: definition.eventType,
    summaryCode: `operations.events.${definition.summaryCode}`,
    category: definition.category,
    severity: severityFor(record.eventType, payload, definition.severity),
    source,
    occurredAt: record.ts,
    resource: { kind: 'task', id: runId },
    relatedResources,
    runId,
    nodeId,
    ...(traceId ? { traceId } : {}),
    ...(correlationId ? { correlationId } : {}),
    details: projectDetails(record.eventType, payload),
  };
  return validateOperationsEventV1(normalized);
}


/** Build a non-task operations event from a registered system/security producer type. */
export function createSystemOperationsEvent(input: NewSystemOperationsEventInput, sourceEventId: number): OperationsEventV1 | null {
  const definition = SYSTEM_OPERATIONS_EVENT_DEFINITIONS[input.sourceEventType];
  if (!definition || !Number.isSafeInteger(sourceEventId) || sourceEventId < 1) return null;
  const occurredAt = input.occurredAt ?? new Date().toISOString();
  const rawDetails = isRecord(input.details) ? input.details : {};
  const details: Record<string, OperationsEventDetail> = {};
  if (input.sourceEventType === 'policy_denied' || input.sourceEventType === 'ssrf_blocked') {
    addDetail(details, 'policyCode', rawDetails['policyCode']);
  } else if (input.sourceEventType.startsWith('node_')) {
    addDetail(details, 'reasonCode', rawDetails['reasonCode']);
  } else if (input.sourceEventType === 'backend_unavailable' || input.sourceEventType === 'backend_recovered') {
    addDetail(details, 'backendCode', rawDetails['backendCode']);
  } else if (input.sourceEventType.startsWith('operation_')) {
    const operationFields = [
      'proposalId', 'proposalFingerprint', 'policyDecision', 'policyVersion', 'policyReasonCode',
      'approverId', 'actorId', 'runbookId', 'executionId', 'status', 'errorCode', 'roleKey',
      'previousLimit', 'targetLimit', 'restoredOverride', 'rollbackVerified',
    ] as const;
    for (const field of operationFields) addDetail(details, field, rawDetails[field]);
  }
  const event: OperationsEventV1 = {
    schemaVersion: 1,
    eventKey: `${input.nodeId}:${sourceEventId}`,
    sourceEventId,
    sourceEventType: input.sourceEventType,
    eventType: definition.eventType,
    summaryCode: `operations.events.${definition.summaryCode}`,
    category: definition.category,
    severity: definition.severity,
    source: definition.source,
    occurredAt,
    resource: input.resource,
    relatedResources: input.relatedResources ?? [],
    ...(input.runId ? { runId: input.runId } : {}),
    nodeId: input.nodeId,
    ...(input.correlationId ? { correlationId: input.correlationId } : {}),
    details,
  };
  return validateOperationsEventV1(event);
}
