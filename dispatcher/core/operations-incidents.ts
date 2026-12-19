import {
  OPERATIONS_EVENT_CATEGORIES,
  OPERATIONS_EVENT_SEVERITIES,
  OPERATIONS_RESOURCE_KINDS,
  type OperationsEventCategory,
  type OperationsEventDetail,
  type OperationsEventSeverity,
  type OperationsEventV1,
  type OperationsResourceKind,
  type OperationsResourceRef,
} from './operations-events.js';

export const OPERATIONS_INCIDENT_STATUSES = ['open', 'acknowledged', 'resolved'] as const;
export type OperationsIncidentStatus = (typeof OPERATIONS_INCIDENT_STATUSES)[number];

export const OPERATIONS_INCIDENT_RESOLUTION_CODES = [
  'fixed', 'recovered', 'false_positive', 'duplicate', 'accepted_risk', 'not_reproducible',
] as const;
export type OperationsIncidentResolutionCode = (typeof OPERATIONS_INCIDENT_RESOLUTION_CODES)[number];

export interface OperationsIncidentEvidence {
  eventKey: string;
  eventType: string;
  summaryCode: string;
  severity: OperationsEventSeverity;
  occurredAt: string;
  details: Record<string, OperationsEventDetail>;
}

export interface OperationsIncidentV1 {
  schemaVersion: 1;
  id: number;
  incidentKey: string;
  titleCode: string;
  category: OperationsEventCategory;
  severity: OperationsEventSeverity;
  status: OperationsIncidentStatus;
  resource: OperationsResourceRef;
  runId?: string;
  nodeId: string;
  traceId?: string;
  correlationId?: string;
  firstSeenAt: string;
  lastSeenAt: string;
  occurrenceCount: number;
  acknowledgedAt?: string;
  acknowledgedBy?: string;
  resolvedAt?: string;
  resolvedBy?: string;
  resolutionCode?: OperationsIncidentResolutionCode;
  firstEventKey: string;
  lastEventKey: string;
  evidence: OperationsIncidentEvidence[];
}

export interface OperationsIncidentQuery {
  afterId?: number;
  limit?: number;
  status?: OperationsIncidentStatus;
  category?: OperationsEventCategory;
  severity?: OperationsEventSeverity;
  resourceKind?: OperationsResourceKind;
  resourceId?: string;
  runId?: string;
  nodeId?: string;
  /** Exact persisted Tenant owner; null selects platform/unowned incidents. */
  tenantId?: string | null;
}

export interface StoredOperationsIncident {
  id: number;
  incident: OperationsIncidentV1;
}

export type OperationsIncidentEventAction =
  | {
      action: 'open';
      incidentKey: string;
      titleCode: string;
      category: OperationsEventCategory;
      severity: OperationsEventSeverity;
      resource: OperationsResourceRef;
      runId?: string;
      nodeId: string;
      traceId?: string;
      correlationId?: string;
    }
  | { action: 'resolve'; incidentKey: string; resolutionCode: 'recovered' };

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const INCIDENT_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,255}$/;
const CODE = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9_]*)+$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const STATUS_SET = new Set<string>(OPERATIONS_INCIDENT_STATUSES);
const CATEGORY_SET = new Set<string>(OPERATIONS_EVENT_CATEGORIES);
const SEVERITY_SET = new Set<string>(OPERATIONS_EVENT_SEVERITIES);
const RESOURCE_SET = new Set<string>(OPERATIONS_RESOURCE_KINDS);
const RESOLUTION_SET = new Set<string>(OPERATIONS_INCIDENT_RESOLUTION_CODES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO_TIMESTAMP.test(value) && Number.isFinite(Date.parse(value));
}

function validResource(value: unknown): value is OperationsResourceRef {
  return isRecord(value) && typeof value['kind'] === 'string' && RESOURCE_SET.has(value['kind'])
    && typeof value['id'] === 'string' && SAFE_ID.test(value['id']);
}

function severityRank(severity: OperationsEventSeverity): number {
  return OPERATIONS_EVENT_SEVERITIES.indexOf(severity);
}

/** Explicit incident policy: informational events never become incidents by default. */
export function classifyOperationsIncidentEvent(event: OperationsEventV1): OperationsIncidentEventAction | null {
  const open = (
    incidentKey: string,
    titleCode: string,
    category: OperationsEventCategory,
  ): OperationsIncidentEventAction => ({
    action: 'open', incidentKey, titleCode, category, severity: event.severity,
    resource: event.resource,
    ...(event.runId ? { runId: event.runId } : {}),
    nodeId: event.nodeId,
    ...(event.traceId ? { traceId: event.traceId } : {}),
    ...(event.correlationId ? { correlationId: event.correlationId } : {}),
  });
  const resolve = (incidentKey: string): OperationsIncidentEventAction => ({
    action: 'resolve', incidentKey, resolutionCode: 'recovered',
  });

  if (event.eventType === 'task.outcome') {
    if (event.details['outcome'] === 'failed' || event.details['outcome'] === 'timed_out') {
      return open(`task:${event.runId ?? event.resource.id}:execution`, 'operations.incidents.task_execution_failure', 'task');
    }
    if (event.details['outcome'] === 'succeeded') {
      return resolve(`task:${event.runId ?? event.resource.id}:execution`);
    }
  }
  if (event.eventType === 'task.retry_exhausted' || event.eventType === 'task.retry_enqueue_failed') {
    return open(`task:${event.runId ?? event.resource.id}:execution`, 'operations.incidents.task_execution_failure', 'task');
  }
  if (event.eventType === 'task.validation_failed') {
    return open(`task:${event.runId ?? event.resource.id}:validation`, 'operations.incidents.task_validation_failure', 'task');
  }
  if (event.eventType === 'security.ssrf_blocked') {
    return open(`security:ssrf:${event.runId ?? event.correlationId ?? event.nodeId}`, 'operations.incidents.security_ssrf_blocked', 'security');
  }
  if (event.eventType === 'node.unreachable' || event.eventType === 'node.degraded' || event.eventType === 'node.telemetry_stale') {
    return open(`node:${event.resource.id}:health`, 'operations.incidents.node_health', 'node');
  }
  if (event.eventType === 'node.recovered') return resolve(`node:${event.resource.id}:health`);
  if (event.eventType === 'backend.unavailable') {
    return open(`backend:${event.resource.id}:availability`, 'operations.incidents.backend_unavailable', 'backend');
  }
  if (event.eventType === 'backend.recovered') return resolve(`backend:${event.resource.id}:availability`);
  return null;
}

export function validateOperationsIncidentV1(value: unknown): OperationsIncidentV1 | null {
  if (!isRecord(value) || value['schemaVersion'] !== 1 || !Number.isSafeInteger(value['id']) || (value['id'] as number) < 1
    || typeof value['incidentKey'] !== 'string' || !INCIDENT_KEY.test(value['incidentKey'])
    || typeof value['titleCode'] !== 'string' || !CODE.test(value['titleCode'])
    || typeof value['category'] !== 'string' || !CATEGORY_SET.has(value['category'])
    || typeof value['severity'] !== 'string' || !SEVERITY_SET.has(value['severity'])
    || typeof value['status'] !== 'string' || !STATUS_SET.has(value['status'])
    || !validResource(value['resource']) || !SAFE_ID.test(String(value['nodeId'] ?? ''))
    || !validTimestamp(value['firstSeenAt']) || !validTimestamp(value['lastSeenAt'])
    || !Number.isSafeInteger(value['occurrenceCount']) || (value['occurrenceCount'] as number) < 1
    || typeof value['firstEventKey'] !== 'string' || !SAFE_ID.test(value['firstEventKey'])
    || typeof value['lastEventKey'] !== 'string' || !SAFE_ID.test(value['lastEventKey'])
    || !Array.isArray(value['evidence']) || value['evidence'].length < 1 || value['evidence'].length > 10) return null;
  if (value['runId'] !== undefined && (typeof value['runId'] !== 'string' || !SAFE_ID.test(value['runId']))) return null;
  for (const key of ['traceId', 'correlationId', 'acknowledgedBy', 'resolvedBy'] as const) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || !SAFE_ID.test(value[key] as string))) return null;
  }
  for (const key of ['acknowledgedAt', 'resolvedAt'] as const) {
    if (value[key] !== undefined && !validTimestamp(value[key])) return null;
  }
  if (value['resolutionCode'] !== undefined && (typeof value['resolutionCode'] !== 'string' || !RESOLUTION_SET.has(value['resolutionCode']))) return null;
  const hasAcknowledgement = value['acknowledgedAt'] !== undefined || value['acknowledgedBy'] !== undefined;
  if ((value['acknowledgedAt'] === undefined) !== (value['acknowledgedBy'] === undefined)) return null;
  if (value['status'] === 'open' && (hasAcknowledgement || value['resolvedAt'] !== undefined
    || value['resolvedBy'] !== undefined || value['resolutionCode'] !== undefined)) return null;
  if (value['status'] === 'acknowledged' && (!validTimestamp(value['acknowledgedAt']) || typeof value['acknowledgedBy'] !== 'string'
    || value['resolvedAt'] !== undefined || value['resolvedBy'] !== undefined || value['resolutionCode'] !== undefined)) return null;
  if (value['status'] === 'resolved' && (!validTimestamp(value['resolvedAt']) || typeof value['resolvedBy'] !== 'string'
    || typeof value['resolutionCode'] !== 'string' || !RESOLUTION_SET.has(value['resolutionCode']))) return null;
  const evidence = value['evidence'];
  for (const item of evidence) {
    if (!isRecord(item) || typeof item['eventKey'] !== 'string' || !SAFE_ID.test(item['eventKey'])
      || typeof item['eventType'] !== 'string' || !CODE.test(item['eventType'])
      || typeof item['summaryCode'] !== 'string' || !CODE.test(item['summaryCode'])
      || typeof item['severity'] !== 'string' || !SEVERITY_SET.has(item['severity'])
      || !validTimestamp(item['occurredAt']) || !isRecord(item['details'])
      || Object.keys(item['details']).length > 32) return null;
    for (const [key, detail] of Object.entries(item['details'])) {
      if (!/^[a-z][a-zA-Z0-9_]{0,47}$/.test(key) || !(detail === null || typeof detail === 'boolean'
        || (typeof detail === 'number' && Number.isFinite(detail))
        || (typeof detail === 'string' && detail.length <= 256 && !/[\r\n\0]/.test(detail)))) return null;
    }
  }
  const incident: OperationsIncidentV1 = {
    schemaVersion: 1,
    id: value['id'] as number,
    incidentKey: value['incidentKey'],
    titleCode: value['titleCode'],
    category: value['category'] as OperationsEventCategory,
    severity: value['severity'] as OperationsEventSeverity,
    status: value['status'] as OperationsIncidentStatus,
    resource: { kind: value['resource'].kind as OperationsResourceKind, id: value['resource'].id as string },
    ...(value['runId'] ? { runId: value['runId'] as string } : {}),
    nodeId: value['nodeId'] as string,
    ...(value['traceId'] ? { traceId: value['traceId'] as string } : {}),
    ...(value['correlationId'] ? { correlationId: value['correlationId'] as string } : {}),
    firstSeenAt: value['firstSeenAt'],
    lastSeenAt: value['lastSeenAt'],
    occurrenceCount: value['occurrenceCount'] as number,
    ...(value['acknowledgedAt'] ? { acknowledgedAt: value['acknowledgedAt'] as string } : {}),
    ...(value['acknowledgedBy'] ? { acknowledgedBy: value['acknowledgedBy'] as string } : {}),
    ...(value['resolvedAt'] ? { resolvedAt: value['resolvedAt'] as string } : {}),
    ...(value['resolvedBy'] ? { resolvedBy: value['resolvedBy'] as string } : {}),
    ...(value['resolutionCode'] ? { resolutionCode: value['resolutionCode'] as OperationsIncidentResolutionCode } : {}),
    firstEventKey: value['firstEventKey'],
    lastEventKey: value['lastEventKey'],
    evidence: evidence.map((item) => ({
      eventKey: (item as Record<string, unknown>)['eventKey'] as string,
      eventType: (item as Record<string, unknown>)['eventType'] as string,
      summaryCode: (item as Record<string, unknown>)['summaryCode'] as string,
      severity: (item as Record<string, unknown>)['severity'] as OperationsEventSeverity,
      occurredAt: (item as Record<string, unknown>)['occurredAt'] as string,
      details: { ...((item as Record<string, unknown>)['details'] as Record<string, OperationsEventDetail>) },
    })),
  };
  return incident;
}

export function operationsIncidentSeverityMax(a: OperationsEventSeverity, b: OperationsEventSeverity): OperationsEventSeverity {
  return severityRank(a) >= severityRank(b) ? a : b;
}
