import { createHash } from 'node:crypto';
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
  TaskMetrics,
  NodeResourceProfile,
  ResourceMetricConfidence,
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
  'node.process.rss_bytes': { subjectKind: 'node', kind: 'gauge', unit: 'bytes', aggregation: 'last', description: 'Hub/Worker Node.js process resident set size (RSS).' },
  'node.process.heap_used_bytes': { subjectKind: 'node', kind: 'gauge', unit: 'bytes', aggregation: 'last', description: 'Hub/Worker Node.js V8 heap used bytes.' },
  'queue.depth': { subjectKind: 'queue', kind: 'gauge', unit: 'count', aggregation: 'last', description: 'Current queue depth.' },
  'queue.limit': { subjectKind: 'queue', kind: 'gauge', unit: 'count', aggregation: 'last', description: 'Configured queue capacity.' },
  'queue.model_depth': { subjectKind: 'queue', kind: 'gauge', unit: 'count', aggregation: 'last', description: 'Current queued model jobs.' },
  'queue.tool_depth': { subjectKind: 'queue', kind: 'gauge', unit: 'count', aggregation: 'last', description: 'Current queued tool jobs.' },
  'queue.active_model_slots': { subjectKind: 'queue', kind: 'gauge', unit: 'count', aggregation: 'last', description: 'Active model worker slots.' },
  'queue.active_tool_slots': { subjectKind: 'queue', kind: 'gauge', unit: 'count', aggregation: 'last', description: 'Active tool worker slots.' },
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

/** Stable opaque identifier for user/config-provided tool, backend and artifact labels. */
export function stableMetricSubjectId(prefix: string, identity: string): string {
  const safePrefix = /^[A-Za-z][A-Za-z0-9_-]{0,20}$/.test(prefix) ? prefix : 'metric';
  const digest = createHash('sha256').update(`${prefix}\0${identity}`).digest('hex').slice(0, 32);
  return `${safePrefix}:${digest}`;
}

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


export interface TaskMetricSampleContext {
  runId: string;
  nodeId?: string | null;
  roleId?: string | null;
  traceId?: string | null;
  parentRunId?: string | null;
  workflowId?: string | null;
  workflowNodeId?: string | null;
  agentId?: string | null;
}

/** Project legacy per-task metrics into v1 samples without inventing absent/zero usage. */
export function taskMetricsToSamples(
  metrics: TaskMetrics,
  owner: TaskMetricSampleContext,
  sampledAt: string,
): MetricSampleV1[] {
  const context: MetricSampleContext = {
    runId: owner.runId,
    ...(owner.nodeId ? { nodeId: owner.nodeId } : {}),
    ...(owner.roleId ? { roleId: owner.roleId } : {}),
    ...(owner.traceId ? { traceId: owner.traceId } : {}),
    ...(owner.parentRunId ? { parentRunId: owner.parentRunId } : {}),
    ...(owner.workflowId ? { workflowId: owner.workflowId } : {}),
    ...(owner.workflowNodeId ? { workflowNodeId: owner.workflowNodeId } : {}),
    ...(owner.agentId ? { agentId: owner.agentId } : {}),
  };
  const samples: MetricSampleV1[] = [];
  const add = (
    name: keyof typeof METRIC_DEFINITIONS,
    value: number | undefined,
    source: MetricSource,
    confidence: MetricSampleConfidence = 'measured',
    attribution: MetricAttribution = 'direct',
    subjectId = owner.runId,
  ) => {
    if (value === undefined || !Number.isFinite(value)) return;
    const definition = METRIC_DEFINITIONS[name];
    const sample = validateMetricSample({
      schemaVersion: 1,
      name,
      kind: definition.kind,
      value,
      unit: definition.unit,
      subject: { kind: definition.subjectKind, id: subjectId },
      sampledAt,
      source,
      confidence,
      attribution,
      context,
    });
    if (sample) samples.push(sample);
  };
  const addCounter = (
    name: keyof typeof METRIC_DEFINITIONS,
    value: number | undefined,
    source: MetricSource,
    confidence: MetricSampleConfidence = 'measured',
    attribution: MetricAttribution = 'direct',
    subjectId = owner.runId,
  ) => {
    // Worker adapters initialize some optional counters to zero when no usage metadata was reported.
    // Omit zero rather than claiming that absence of telemetry means a measured zero.
    if (value !== undefined && Number.isFinite(value) && value > 0) {
      add(name, value, source, confidence, attribution, subjectId);
    }
  };

  add('task.queue_wait_ms', metrics.queueMs, 'dispatcher');
  add('task.prepare_ms', metrics.prepareMs, 'dispatcher');
  add('task.runtime_ms', metrics.runtimeMs, 'worker_adapter');
  add('task.validate_ms', metrics.validateMs, 'dispatcher');
  add('task.total_ms', metrics.totalMs, 'dispatcher');
  addCounter('task.turns', metrics.turns, 'worker_adapter');
  addCounter('task.tool_calls', metrics.toolCalls, 'worker_adapter');
  addCounter('task.model_calls', metrics.modelCalls, 'dispatcher', 'measured', 'aggregate');
  addCounter('task.prompt_tokens', metrics.promptTokens, 'worker_adapter');
  addCounter('task.completion_tokens', metrics.completionTokens, 'worker_adapter');
  addCounter('task.cached_tokens', metrics.cachedTokens, 'worker_adapter');
  addCounter('task.reasoning_tokens', metrics.reasoningTokens, 'worker_adapter');
  if ((metrics.promptTokens ?? 0) > 0) {
    add('task.cache_hit_ratio', metrics.cacheHitRatio, 'worker_adapter', 'derived', 'derived');
  }
  add('task.ttft_ms', metrics.ttftMs, 'worker_adapter');
  add('task.tokens_per_second', metrics.tokPerSec, 'worker_adapter');

  if (owner.agentId) {
    add('agent.execution_count', 1, 'dispatcher', 'measured', 'direct', owner.agentId);
    add('agent.execution_ms', metrics.runtimeMs, 'worker_adapter', 'measured', 'direct', owner.agentId);
  }
  if (owner.workflowId && owner.workflowNodeId) {
    const subjectId = `${owner.workflowId}:${owner.workflowNodeId}`;
    add('workflow_node.execution_count', 1, 'dispatcher', 'measured', 'direct', subjectId);
    add('workflow_node.execution_ms', metrics.runtimeMs, 'worker_adapter', 'measured', 'direct', subjectId);
  } else if (owner.workflowId && !owner.parentRunId) {
    add('workflow.execution_count', 1, 'dispatcher', 'measured', 'direct', owner.workflowId);
    add('workflow.execution_ms', metrics.runtimeMs, 'worker_adapter', 'measured', 'direct', owner.workflowId);
  }
  return samples;
}


function sampleConfidence(value: ResourceMetricConfidence): MetricSampleConfidence | null {
  return value === 'unavailable' ? null : value;
}

function derivedSampleConfidence(value: ResourceMetricConfidence): MetricSampleConfidence | null {
  if (value === 'unavailable') return null;
  return value === 'partial' ? 'partial' : 'derived';
}

/** Project only measured/derived node profile values and scheduler snapshots; null/unknown stays absent. */
export function nodeResourceProfileToSamples(profile: NodeResourceProfile, nodeId: string): MetricSampleV1[] {
  const samples: MetricSampleV1[] = [];
  const add = (
    name: keyof typeof METRIC_DEFINITIONS,
    value: number | null,
    subject: MetricSampleV1['subject'],
    source: MetricSource,
    confidence: MetricSampleConfidence | null,
    attribution: MetricAttribution = 'direct',
  ) => {
    if (value === null || !Number.isFinite(value) || confidence === null) return;
    const definition = METRIC_DEFINITIONS[name];
    const sample = validateMetricSample({
      schemaVersion: 1,
      name,
      kind: definition.kind,
      value,
      unit: definition.unit,
      subject,
      sampledAt: profile.sampled_at,
      source,
      confidence,
      attribution,
      freshnessTtlMs: profile.freshness_ttl_ms,
      context: { nodeId },
    });
    if (sample) samples.push(sample);
  };

  const nodeSubject: MetricSampleV1['subject'] = { kind: 'node', id: nodeId };
  const cpuConfidence = sampleConfidence(profile.confidence.cpu);
  add('node.cpu.logical_cores', profile.cpu.logical_cores, nodeSubject, 'node_probe', cpuConfidence);
  add('node.cpu.load_average_1m', profile.cpu.load_average_1m, nodeSubject, 'node_probe', cpuConfidence);
  add('node.cpu.load_average_1m_per_core', profile.cpu.load_average_1m_per_core, nodeSubject, 'node_probe',
    derivedSampleConfidence(profile.confidence.cpu), 'derived');

  const memoryConfidence = sampleConfidence(profile.confidence.memory);
  add('node.memory.total_bytes', profile.memory.total_bytes, nodeSubject, 'node_probe', memoryConfidence);
  add('node.memory.free_bytes', profile.memory.free_bytes, nodeSubject, 'node_probe', memoryConfidence);
  add('node.memory.used_percent', profile.memory.used_percent, nodeSubject, 'node_probe',
    derivedSampleConfidence(profile.confidence.memory), 'derived');

  if (profile.disk && profile.confidence.disk !== 'unavailable') {
    const diskConfidence = sampleConfidence(profile.confidence.disk);
    add('node.disk.total_bytes', profile.disk.total_bytes, nodeSubject, 'node_probe', diskConfidence);
    add('node.disk.available_bytes', profile.disk.available_bytes, nodeSubject, 'node_probe', diskConfidence);
    add('node.disk.used_percent', profile.disk.used_percent, nodeSubject, 'node_probe',
      derivedSampleConfidence(profile.confidence.disk), 'derived');
  }

  const procMem = process.memoryUsage();
  add('node.process.rss_bytes', procMem.rss, nodeSubject, 'node_probe', 'measured');
  add('node.process.heap_used_bytes', procMem.heapUsed, nodeSubject, 'node_probe', 'measured');

  const queueSubject: MetricSampleV1['subject'] = { kind: 'queue', id: `${nodeId}:scheduler` };
  const workerConfidence = sampleConfidence(profile.confidence.workers);
  add('queue.depth', profile.workers.queued_total, queueSubject, 'scheduler', workerConfidence);
  add('queue.limit', profile.workers.queue_limit, queueSubject, 'scheduler', workerConfidence);
  add('queue.model_depth', profile.workers.queued_model, queueSubject, 'scheduler', workerConfidence);
  add('queue.tool_depth', profile.workers.queued_tool, queueSubject, 'scheduler', workerConfidence);
  add('queue.active_model_slots', profile.workers.active_model, queueSubject, 'scheduler', workerConfidence);
  add('queue.active_tool_slots', profile.workers.active_tool, queueSubject, 'scheduler', workerConfidence);
  return samples;
}

export interface MetricSampleQueryInput {
  name?: string;
  subjectKind?: MetricSubjectKind;
  subjectId?: string;
  since?: string;
  until?: string;
  afterId: number;
  limit: number;
}

const SUBJECT_KIND_VALUES = new Set<MetricSubjectKind>([
  'task', 'agent', 'workflow', 'workflow_node', 'worker', 'tool', 'node', 'queue', 'backend', 'artifact',
]);

/** Strict shared query parsing for Web and MCP. No free-form labels or SQL fragments are accepted. */
export function validateMetricSampleQuery(input: unknown): MetricSampleQueryInput {
  if (!isRecord(input)) throw new Error('Metric query must be an object');
  const query: MetricSampleQueryInput = { afterId: 0, limit: 100 };
  const name = input['name'];
  if (name !== undefined) {
    if (typeof name !== 'string' || !Object.hasOwn(METRIC_DEFINITIONS, name)) throw new Error('Unknown metric name');
    query.name = name;
  }
  const subjectKind = input['subject_kind'] ?? input['subjectKind'];
  if (subjectKind !== undefined) {
    if (typeof subjectKind !== 'string' || !SUBJECT_KIND_VALUES.has(subjectKind as MetricSubjectKind)) throw new Error('Invalid metric subject_kind');
    query.subjectKind = subjectKind as MetricSubjectKind;
  }
  const subjectId = input['subject_id'] ?? input['subjectId'];
  if (subjectId !== undefined) {
    if (typeof subjectId !== 'string' || !SAFE_ID.test(subjectId)) throw new Error('Invalid metric subject_id');
    query.subjectId = subjectId;
  }
  const since = input['since'];
  if (since !== undefined) {
    if (typeof since !== 'string' || !ISO_TIMESTAMP.test(since) || !Number.isFinite(Date.parse(since))) throw new Error('Invalid metric since timestamp');
    query.since = since;
  }
  const until = input['until'];
  if (until !== undefined) {
    if (typeof until !== 'string' || !ISO_TIMESTAMP.test(until) || !Number.isFinite(Date.parse(until))) throw new Error('Invalid metric until timestamp');
    query.until = until;
  }
  if (query.since && query.until && Date.parse(query.since) > Date.parse(query.until)) throw new Error('Metric since must not be later than until');
  const afterId = input['after_id'] ?? input['afterId'];
  if (afterId !== undefined) {
    if (typeof afterId !== 'number' || !Number.isSafeInteger(afterId) || afterId < 0) throw new Error('Invalid metric after_id');
    query.afterId = afterId;
  }
  const limit = input['limit'];
  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error('Metric limit must be an integer from 1 to 500');
    query.limit = limit;
  }
  return query;
}

export function getMetricDefinitionList(): Array<{ name: string } & MetricDefinition> {
  return Object.entries(METRIC_DEFINITIONS)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, definition]) => ({ name, ...definition }));
}
