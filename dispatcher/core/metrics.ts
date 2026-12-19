import type {
  MetricAggregation,
  MetricAttribution,
  MetricDefinition,
  MetricKind,
  MetricSampleConfidence,
  MetricSampleContext,
  MetricSampleV1,
  MetricSource,
  MetricSubjectKind,
  MetricUnit,
} from './types.js';

/** Stable v1 metric catalogue. Adding/changing unit or aggregation semantics requires a schema review. */
export const METRIC_DEFINITIONS = {
  'task.queue_wait_ms': { subjectKind: 'task', kind: 'gauge', unit: 'milliseconds', aggregation: 'last', description: 'Time between task admission and worker start.' },
  'task.prepare_ms': { subjectKind: 'task', kind: 'gauge', unit: 'milliseconds', aggregation: 'last', description: 'Task preparation duration.' },
  'task.runtime_ms': { subjectKind: 'task', kind: 'gauge', unit: 'milliseconds', aggregation: 'last', description: 'Worker execution duration.' },
  'task.validate_ms': { subjectKind: 'task', kind: 'gauge', unit: 'milliseconds', aggregation: 'last', description: 'Post-execution validation duration.' },
  'task.total_ms': { subjectKind: 'task', kind: 'gauge', unit: 'milliseconds', aggregation: 'last', description: 'End-to-end task duration.' },
  'task.turns': { subjectKind: 'task', kind: 'counter', unit: 'count', aggregation: 'sum', description: 'Observed model conversation turns.' },
  'task.tool_calls': { subjectKind: 'task', kind: 'counter', unit: 'count', aggregation: 'sum', description: 'Tool invocations directly attributed to the task.' },
  'task.model_calls': { subjectKind: 'task', kind: 'counter', unit: 'count', aggregation: 'sum', description: 'Model calls directly attributed to the task.' },
  'task.prompt_tokens': { subjectKind: 'task', kind: 'counter', unit: 'tokens', aggregation: 'sum', description: 'Reported input/prompt tokens.' },
  'task.completion_tokens': { subjectKind: 'task', kind: 'counter', unit: 'tokens', aggregation: 'sum', description: 'Reported output/completion tokens.' },
  'task.cached_tokens': { subjectKind: 'task', kind: 'counter', unit: 'tokens', aggregation: 'sum', description: 'Reported cached tokens.' },
  'task.reasoning_tokens': { subjectKind: 'task', kind: 'counter', unit: 'tokens', aggregation: 'sum', description: 'Reported reasoning tokens.' },
  'task.cache_hit_ratio': { subjectKind: 'task', kind: 'gauge', unit: 'ratio', aggregation: 'last', description: 'Cache hit ratio from 0 through 1.' },
  'task.ttft_ms': { subjectKind: 'task', kind: 'gauge', unit: 'milliseconds', aggregation: 'last', description: 'Time to first generated token.' },
  'task.tokens_per_second': { subjectKind: 'task', kind: 'gauge', unit: 'tokens_per_second', aggregation: 'last', description: 'Observed generation throughput.' },
  'agent.execution_count': { subjectKind: 'agent', kind: 'counter', unit: 'count', aggregation: 'sum', description: 'Agent executions attributed to an Agent ID.' },
  'agent.execution_ms': { subjectKind: 'agent', kind: 'gauge', unit: 'milliseconds', aggregation: 'last', description: 'Agent execution duration.' },
  'workflow.execution_count': { subjectKind: 'workflow', kind: 'counter', unit: 'count', aggregation: 'sum', description: 'Workflow executions.' },
  'workflow.execution_ms': { subjectKind: 'workflow', kind: 'gauge', unit: 'milliseconds', aggregation: 'last', description: 'Workflow duration.' },
  'workflow_node.execution_count': { subjectKind: 'workflow_node', kind: 'counter', unit: 'count', aggregation: 'sum', description: 'Workflow node executions.' },
  'workflow_node.execution_ms': { subjectKind: 'workflow_node', kind: 'gauge', unit: 'milliseconds', aggregation: 'last', description: 'Workflow node duration.' },
  'worker.active_slots': { subjectKind: 'worker', kind: 'gauge', unit: 'count', aggregation: 'last', description: 'Active worker slots.' },
  'worker.execution_count': { subjectKind: 'worker', kind: 'counter', unit: 'count', aggregation: 'sum', description: 'Executions handled by a worker.' },
  'tool.invocation_count': { subjectKind: 'tool', kind: 'counter', unit: 'count', aggregation: 'sum', description: 'Tool invocations.' },
  'tool.execution_ms': { subjectKind: 'tool', kind: 'gauge', unit: 'milliseconds', aggregation: 'last', description: 'Tool execution duration.' },
  'node.cpu.logical_cores': { subjectKind: 'node', kind: 'gauge', unit: 'cores', aggregation: 'last', description: 'Detected logical CPU cores.' },
  'node.cpu.load_average_1m': { subjectKind: 'node', kind: 'gauge', unit: 'load_average', aggregation: 'last', description: 'One-minute system load average.' },
  'node.cpu.load_average_1m_per_core': { subjectKind: 'node', kind: 'gauge', unit: 'load_per_core', aggregation: 'last', description: 'One-minute load average normalized by logical cores.' },
  'node.memory.total_bytes': { subjectKind: 'node', kind: 'gauge', unit: 'bytes', aggregation: 'last', description: 'Detected physical memory capacity.' },
  'node.memory.free_bytes': { subjectKind: 'node', kind: 'gauge', unit: 'bytes', aggregation: 'last', description: 'Detected free memory.' },
  'node.memory.used_percent': { subjectKind: 'node', kind: 'gauge', unit: 'percent', aggregation: 'last', description: 'Memory use percentage.' },
  'node.disk.total_bytes': { subjectKind: 'node', kind: 'gauge', unit: 'bytes', aggregation: 'last', description: 'Filesystem capacity.' },
  'node.disk.available_bytes': { subjectKind: 'node', kind: 'gauge', unit: 'bytes', aggregation: 'last', description: 'Filesystem available bytes.' },
  'node.disk.used_percent': { subjectKind: 'node', kind: 'gauge', unit: 'percent', aggregation: 'last', description: 'Filesystem use percentage.' },
  'queue.depth': { subjectKind: 'queue', kind: 'gauge', unit: 'count', aggregation: 'last', description: 'Current queue depth.' },
  'queue.limit': { subjectKind: 'queue', kind: 'gauge', unit: 'count', aggregation: 'last', description: 'Configured queue capacity.' },
  'queue.wait_ms': { subjectKind: 'queue', kind: 'gauge', unit: 'milliseconds', aggregation: 'avg', description: 'Observed queue wait duration.' },
  'backend.latency_ms': { subjectKind: 'backend', kind: 'gauge', unit: 'milliseconds', aggregation: 'avg', description: 'Observed backend request latency.' },
  'backend.request_count': { subjectKind: 'backend', kind: 'counter', unit: 'count', aggregation: 'sum', description: 'Requests directly observed by the backend adapter.' },
  'artifact.size_bytes': { subjectKind: 'artifact', kind: 'gauge', unit: 'bytes', aggregation: 'last', description: 'Persisted artifact size.' },
  'artifact.write_count': { subjectKind: 'artifact', kind: 'counter', unit: 'count', aggregation: 'sum', description: 'Successful artifact writes.' },
} as const satisfies Record<string, MetricDefinition>;

const SOURCES = new Set<MetricSource>([
  'dispatcher', 'scheduler', 'worker_adapter', 'tool_executor',
  'model_backend', 'node_probe', 'federation', 'artifact_store',
]);
const CONFIDENCE = new Set<MetricSampleConfidence>(['measured', 'derived', 'partial']);
const ATTRIBUTION = new Set<MetricAttribution>(['direct', 'derived', 'aggregate']);
const SUBJECT_KINDS = new Set<MetricSubjectKind>([
  'task', 'agent', 'workflow', 'workflow_node', 'worker', 'tool', 'node', 'queue', 'backend', 'artifact',
]);
const CONTEXT_KEYS = new Set<keyof MetricSampleContext>([
  'nodeId', 'runId', 'traceId', 'parentRunId', 'workflowId', 'workflowNodeId', 'agentId', 'roleId', 'backendId', 'toolId',
]);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_FRESHNESS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validate untrusted samples and return only the allowlisted v1 fields. */
export function validateMetricSample(value: unknown): MetricSampleV1 | null {
  if (!isRecord(value) || value['schemaVersion'] !== 1) return null;
  const name = value['name'];
  if (typeof name !== 'string' || !Object.hasOwn(METRIC_DEFINITIONS, name)) return null;
  const definition = METRIC_DEFINITIONS[name as keyof typeof METRIC_DEFINITIONS];
  const kind = value['kind'];
  const unit = value['unit'];
  const metricValue = value['value'];
  const subject = value['subject'];
  const sampledAt = value['sampledAt'];
  const source = value['source'];
  const confidence = value['confidence'];
  const attribution = value['attribution'];
  if (kind !== definition.kind || unit !== definition.unit || !Number.isFinite(metricValue)) return null;
  if (typeof metricValue !== 'number' || (kind === 'counter' && metricValue < 0)) return null;
  if (!isRecord(subject) || subject['kind'] !== definition.subjectKind || !SUBJECT_KINDS.has(subject['kind'] as MetricSubjectKind)
    || typeof subject['id'] !== 'string' || !SAFE_ID.test(subject['id'])) return null;
  if (typeof sampledAt !== 'string' || !ISO_TIMESTAMP.test(sampledAt) || !Number.isFinite(Date.parse(sampledAt))) return null;
  if (typeof source !== 'string' || !SOURCES.has(source as MetricSource)) return null;
  if (typeof confidence !== 'string' || !CONFIDENCE.has(confidence as MetricSampleConfidence)) return null;
  if (typeof attribution !== 'string' || !ATTRIBUTION.has(attribution as MetricAttribution)) return null;
  if ((unit === 'percent' && (metricValue < 0 || metricValue > 100))
    || (unit === 'ratio' && (metricValue < 0 || metricValue > 1))) return null;

  const freshnessTtlMs = value['freshnessTtlMs'];
  if (freshnessTtlMs !== undefined && (!Number.isSafeInteger(freshnessTtlMs)
    || (freshnessTtlMs as number) < 1 || (freshnessTtlMs as number) > MAX_FRESHNESS_TTL_MS)) return null;

  let context: MetricSampleContext | undefined;
  if (value['context'] !== undefined) {
    if (!isRecord(value['context'])) return null;
    const clean: Record<string, string> = {};
    for (const [key, item] of Object.entries(value['context'])) {
      if (!CONTEXT_KEYS.has(key as keyof MetricSampleContext)) continue;
      if (typeof item !== 'string' || !SAFE_ID.test(item)) return null;
      clean[key] = item;
    }
    context = clean as MetricSampleContext;
  }

  return {
    schemaVersion: 1,
    name,
    kind: kind as MetricKind,
    value: metricValue,
    unit: unit as MetricUnit,
    subject: { kind: subject['kind'] as MetricSubjectKind, id: subject['id'] },
    sampledAt,
    source: source as MetricSource,
    confidence: confidence as MetricSampleConfidence,
    attribution: attribution as MetricAttribution,
    ...(freshnessTtlMs !== undefined ? { freshnessTtlMs: freshnessTtlMs as number } : {}),
    ...(context ? { context } : {}),
  };
}
