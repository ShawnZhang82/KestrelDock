/** Adapters that normalize existing KestrelDock observations into the canonical capability contract. */
import type { NodeResourceProfile, NodeWorkerHealthProfile } from './types.js';
import {
  isNodeCapabilityValueSafe,
  getNodeCapabilityKeyDefinition,
  isNodeCapabilitySnapshotFresh,
  MAX_DYNAMIC_CAPABILITY_TTL_MS,
  MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS,
  validateNodeCapabilitySnapshotV1,
  type NodeCapabilityEvidenceSource,
  type NodeCapabilityEvidenceState,
  type NodeCapabilityFactV1,
  type NodeCapabilitySnapshotV1,
  type NodeCapabilityValue,
} from './node-capabilities.js';

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SAFE_REASON = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export interface NodeCapabilitySourceBundleV1 {
  sourceMode: 'local' | 'federated';
  nodeId: string;
  trustZone: 'private_lan' | 'public_cloud';
  producerVersion: string;
  probeVersion: string;
  collectedAt?: string;
  locality?: string;
  /** Existing NodeResourceProfile object; runtime field projection remains allowlisted. */
  resourceProfile?: NodeResourceProfile | null;
  /** Existing NodeWorkerHealthProfile object; runtime field projection remains allowlisted. */
  workerHealth?: NodeWorkerHealthProfile | null;
  /** Existing storage snapshot record (only filesystem capacity fields are consumed). */
  storageSnapshot?: unknown;
  /** Existing backend health/model check results (only backend ID, ok, latency and model IDs are consumed). */
  backendHealth?: readonly unknown[];
  /** Existing MCP server list; only enabled, last-tested timestamp and cached tool names are consumed. */
  mcpServers?: readonly unknown[];
  /** Existing remote NodeFederationInfo/NodeInfo object; treated as an unverified peer claim. */
  federationInfo?: unknown;
  /** Optional P21 local runtime dependency probe facts (binaries, custom tools, python envs, fonts, egress). */
  extraFacts?: readonly NodeCapabilityFactV1[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function read(record: Record<string, unknown> | null, ...keys: string[]): unknown {
  if (!record) return undefined;
  for (const key of keys) if (record[key] !== undefined) return record[key];
  return undefined;
}

function readRecord(record: Record<string, unknown> | null, ...keys: string[]): Record<string, unknown> | null {
  return asRecord(read(record, ...keys));
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO_UTC.test(value) && Number.isFinite(Date.parse(value));
}

function safeReason(value: unknown, fallback: string): string {
  return typeof value === 'string' && SAFE_REASON.test(value) ? value : fallback;
}

function safeIdentifier(value: unknown, allowRolePath = false): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128
    || /https?:\/\/|[\\]|(?:token|password|secret|api[_-]?key)/i.test(value)) return null;
  if (SAFE_ID.test(value)) return value.toLowerCase();
  if (allowRolePath && /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+){1,2}$/.test(value)) {
    return value.toLowerCase().replaceAll('/', '_').slice(0, 64);
  }
  return null;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e15 ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && isNodeCapabilityValueSafe(value) ? value : undefined;
}

function clampTtl(value: unknown, temporalClass: 'static' | 'dynamic'): number {
  const maximum = temporalClass === 'dynamic' ? MAX_DYNAMIC_CAPABILITY_TTL_MS : MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS;
  if (typeof value !== 'number' || !Number.isFinite(value)) return maximum;
  return Math.min(maximum, Math.max(1_000, Math.floor(value)));
}

class CapabilityFactCollector {
  private readonly facts = new Map<string, { fact: NodeCapabilityFactV1; priority: number }>();
  public constructor(private readonly collectedAt: string, private readonly envelopeExpiry: string) {}

  public add(input: {
    key: string;
    value?: NodeCapabilityValue;
    state: NodeCapabilityEvidenceState;
    source: NodeCapabilityEvidenceSource;
    observedAt: string;
    reasonCode?: string;
    ttlMs?: number;
    priority?: number;
  }): void {
    const definition = getNodeCapabilityKeyDefinition(input.key);
    if (!definition) return;
    const priority = input.priority ?? 0;
    const existing = this.facts.get(input.key);
    if (existing && existing.priority > priority) return;

    const timestampValid = isTimestamp(input.observedAt) && Date.parse(input.observedAt) <= Date.parse(this.collectedAt);
    const observedAt = timestampValid ? input.observedAt : this.collectedAt;
    let state = input.state;
    let value = input.value;
    let reasonCode = input.reasonCode;
    if (!timestampValid) {
      state = 'unknown'; value = undefined; reasonCode = 'source_timestamp_invalid';
    }
    if (value !== undefined && !isNodeCapabilityValueSafe(value)) {
      state = 'unknown'; value = undefined; reasonCode = 'source_value_invalid';
    }
    if (state === 'unknown' || state === 'unsupported') {
      value = undefined;
      reasonCode = safeReason(reasonCode, state === 'unknown' ? 'source_evidence_unknown' : 'capability_unsupported');
    } else if (value === undefined) {
      state = 'unknown';
      reasonCode = safeReason(reasonCode, 'source_value_unavailable');
    }

    if (value !== undefined) {
      const matches = definition.valueType === 'string' ? typeof value === 'string'
        : definition.valueType === 'number' ? typeof value === 'number'
        : definition.valueType === 'boolean' ? typeof value === 'boolean'
        : Array.isArray(value) && value.every((item) => typeof item === 'string');
      if (!matches) { state = 'unknown'; value = undefined; reasonCode = 'source_value_type_mismatch'; }
    }

    const ttl = clampTtl(input.ttlMs, definition.temporalClass);
    const evidenceExpiry = new Date(Date.parse(observedAt) + ttl).toISOString();
    const expiresAt = Date.parse(evidenceExpiry) <= Date.parse(this.envelopeExpiry) ? evidenceExpiry : this.envelopeExpiry;
    const fact: NodeCapabilityFactV1 = {
      key: input.key,
      temporalClass: definition.temporalClass,
      unit: definition.unit,
      ...(value !== undefined ? { value } : {}),
      evidence: {
        state,
        source: input.source,
        observedAt,
        expiresAt,
        ...(reasonCode ? { reasonCode: safeReason(reasonCode, 'source_evidence_unknown') } : {}),
      },
    };
    this.facts.set(input.key, { fact, priority });
  }

  public values(): NodeCapabilityFactV1[] {
    return [...this.facts.values()].map((item) => item.fact).sort((a, b) => a.key.localeCompare(b.key));
  }
}

function addResourceProfile(
  collector: CapabilityFactCollector,
  profileValue: unknown,
  mode: 'local' | 'federated',
  collectedAt: string,
): void {
  const profile = asRecord(profileValue);
  if (!profile) return;
  const sampledAt = read(profile, 'sampled_at', 'sampledAt');
  const observedAt = typeof sampledAt === 'string' ? sampledAt : '';
  const freshnessTtl = read(profile, 'freshness_ttl_ms', 'freshnessTtlMs');
  const confidence = readRecord(profile, 'confidence');
  const source: NodeCapabilityEvidenceSource = mode === 'local' ? 'node_probe' : 'federation_claim';
  const state: NodeCapabilityEvidenceState = mode === 'local' ? 'probed' : 'declared';
  const priority = mode === 'local' ? 100 : 10;

  const add = (key: string, value: unknown, temporalClass: 'static' | 'dynamic', section: string, sourceName: NodeCapabilityEvidenceSource = source, stateName: NodeCapabilityEvidenceState = state): void => {
    const available = read(confidence, section) !== 'unavailable' && value !== null && value !== undefined;
    collector.add({
      key,
      ...(available ? { value: value as NodeCapabilityValue } : {}),
      state: available ? stateName : 'unknown', source: sourceName, observedAt,
      reasonCode: available ? undefined : `${section}_unavailable`,
      ttlMs: temporalClass === 'static' ? MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS : clampTtl(freshnessTtl, 'dynamic'),
      priority,
    });
  };

  const platform = readRecord(profile, 'platform');
  add('platform.os', stringValue(read(platform, 'os')), 'static', 'platform');
  add('platform.release', stringValue(read(platform, 'release', 'os_release')), 'static', 'platform');
  add('platform.architecture', stringValue(read(platform, 'architecture', 'arch')), 'static', 'platform');

  const cpu = readRecord(profile, 'cpu');
  add('cpu.model', stringValue(read(cpu, 'model')), 'static', 'cpu');
  add('cpu.logical_cores', numberValue(read(cpu, 'logical_cores', 'logicalCores')), 'static', 'cpu');
  for (const period of ['1m', '5m', '15m']) {
    add(`cpu.load_average_${period}`, numberValue(read(cpu, `load_average_${period}`, `loadAverage${period}`)), 'dynamic', 'cpu', mode === 'local' ? 'node_probe' : 'federation_claim');
  }

  const memory = readRecord(profile, 'memory');
  add('memory.total_bytes', numberValue(read(memory, 'total_bytes', 'totalBytes')), 'static', 'memory');
  add('memory.free_bytes', numberValue(read(memory, 'free_bytes', 'freeBytes')), 'dynamic', 'memory');
  add('memory.available_bytes', numberValue(read(memory, 'available_bytes', 'availableBytes')), 'dynamic', 'memory');
  add('memory.used_bytes', numberValue(read(memory, 'used_bytes', 'usedBytes')), 'dynamic', 'memory');
  add('memory.used_percent', numberValue(read(memory, 'used_percent', 'usedPercent')), 'dynamic', 'memory');

  const gpu = readRecord(profile, 'gpu');
  const gpuState = read(gpu, 'state');
  if (gpuState === 'detected' || gpuState === 'not_detected') {
    collector.add({ key: 'gpu.present', value: gpuState === 'detected', state, source, observedAt, ttlMs: MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS, priority });
  } else {
    collector.add({ key: 'gpu.present', state: 'unknown', source, observedAt, reasonCode: 'gpu_detection_unknown', ttlMs: MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS, priority });
  }

  const workers = readRecord(profile, 'workers');
  const workerFields: Array<[string, string[]]> = [
    ['worker.slots.model.active', ['active_model_workers', 'active_model', 'activeModelWorkers', 'activeModel']],
    ['worker.slots.model.limit', ['max_model_workers', 'model_limit', 'modelLimit', 'maxModelWorkers']],
    ['worker.slots.tool.active', ['active_tool_workers', 'active_tool', 'activeToolWorkers', 'activeTool']],
    ['worker.slots.tool.limit', ['max_tool_workers', 'tool_limit', 'toolLimit', 'maxToolWorkers']],
    ['worker.queue.depth', ['queued_total', 'queue_depth', 'queuedTotal', 'queueDepth']],
    ['worker.queue.limit', ['max_queue_size', 'queue_limit', 'maxQueueSize', 'queueLimit']],
  ];
  for (const [key, aliases] of workerFields) add(key, numberValue(read(workers, ...aliases)), 'dynamic', 'workers', mode === 'local' ? 'scheduler' : 'federation_claim');

  const disk = readRecord(profile, 'disk', 'storage');
  if (disk) addStorageCapacity(collector, disk, mode, observedAt, freshnessTtl, priority);
}

function addStorageCapacity(
  collector: CapabilityFactCollector,
  filesystem: Record<string, unknown>,
  mode: 'local' | 'federated' | 'storage_snapshot',
  fallbackObservedAt: string,
  ttlMs: unknown,
  priority: number,
): void {
  const stateValue = read(filesystem, 'state');
  const unavailable = stateValue === 'unavailable' || stateValue === 'unknown';
  const sampledAt = read(filesystem, 'sampled_at', 'sampledAt', 'captured_at', 'capturedAt');
  const observedAt = typeof sampledAt === 'string' ? sampledAt : fallbackObservedAt;
  const source: NodeCapabilityEvidenceSource = mode === 'local' ? 'storage_probe'
    : mode === 'federated' ? 'federation_claim' : 'storage_probe';
  const evidenceState: NodeCapabilityEvidenceState = mode === 'federated' ? 'declared' : 'probed';
  const specs: Array<[string, unknown, 'static' | 'dynamic']> = [
    ['storage.total_bytes', numberValue(read(filesystem, 'total_bytes', 'totalBytes')), 'static'],
    ['storage.available_bytes', numberValue(read(filesystem, 'available_bytes', 'availableBytes', 'free_bytes', 'freeBytes')), 'dynamic'],
    ['storage.used_percent', numberValue(read(filesystem, 'used_percent', 'usedPercent')), 'dynamic'],
    ['storage.pressure_level', stringValue(read(filesystem, 'pressure_level', 'pressureLevel')), 'dynamic'],
  ];
  for (const [key, value, temporalClass] of specs) {
    const sourceTtl = temporalClass === 'static' ? MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS : ttlMs;
    collector.add({
      key,
      ...(!unavailable && value !== undefined ? { value: value as NodeCapabilityValue } : {}),
      state: !unavailable && value !== undefined ? evidenceState : 'unknown', source, observedAt,
      reasonCode: unavailable || value === undefined ? (unavailable ? 'storage_source_unavailable' : 'storage_value_unavailable') : undefined,
      ttlMs: sourceTtl as number, priority,
    });
  }
}

function addWorkerHealth(
  collector: CapabilityFactCollector,
  workerHealthValue: unknown,
  mode: 'local' | 'federated',
  collectedAt: string,
): void {
  const health = asRecord(workerHealthValue);
  if (!health) return;
  const sampledAt = read(health, 'sampled_at', 'sampledAt');
  const observedAt = typeof sampledAt === 'string' ? sampledAt : '';
  const source: NodeCapabilityEvidenceSource = mode === 'local' ? 'worker_health' : 'federation_claim';
  const state: NodeCapabilityEvidenceState = mode === 'local' ? 'probed' : 'declared';
  const priority = mode === 'local' ? 110 : 10;

  const backendSummary = readRecord(health, 'backend_summary', 'backendSummary');
  const backendState = stringValue(read(backendSummary, 'state'));
  if (backendState) collector.add({ key: 'backend.summary.health', value: backendState, state, source, observedAt, ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority });
  const activeBackendState = stringValue(read(backendSummary, 'active_state', 'activeState')) ?? backendState;
  if (activeBackendState) collector.add({ key: 'backend.summary.active_health', value: activeBackendState, state, source, observedAt, ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority });
  const readyBackendCount = numberValue(read(backendSummary, 'ready'));
  if (readyBackendCount !== undefined) collector.add({ key: 'backend.summary.ready_count', value: readyBackendCount, state, source, observedAt, ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority });

  const backends = read(health, 'backends');
  if (Array.isArray(backends)) for (const item of backends) {
    const backend = asRecord(item);
    const backendId = safeIdentifier(read(backend, 'name', 'backend', 'id'));
    if (!backendId) continue;
    const backendStatus = stringValue(read(backend, 'state', 'status'));
    if (backendStatus) collector.add({ key: `backend.${backendId}.health`, value: backendStatus, state, source, observedAt, ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority });
    const latency = numberValue(read(backend, 'latency_ms', 'latencyMs'));
    if (latency !== undefined) collector.add({ key: `backend.${backendId}.latency_ms`, value: latency, state, source, observedAt, ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority });
  }

  const slots = readRecord(health, 'worker_slots', 'workerSlots');
  const model = readRecord(slots, 'model');
  const tool = readRecord(slots, 'tool');
  const queue = readRecord(slots, 'queue');
  for (const [key, value] of [
    ['worker.slots.model.active', numberValue(read(model, 'active'))],
    ['worker.slots.model.limit', numberValue(read(model, 'limit'))],
    ['worker.slots.tool.active', numberValue(read(tool, 'active'))],
    ['worker.slots.tool.limit', numberValue(read(tool, 'limit'))],
    ['worker.queue.depth', numberValue(read(queue, 'depth', 'queued'))],
    ['worker.queue.limit', numberValue(read(queue, 'limit'))],
  ] as Array<[string, number | undefined]>) {
    if (value !== undefined) collector.add({ key, value, state, source: mode === 'local' ? 'scheduler' : 'federation_claim', observedAt, ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority });
  }

  const roles = read(health, 'role_readiness', 'roleReadiness');
  if (Array.isArray(roles)) for (const item of roles) {
    const role = asRecord(item);
    const roleId = safeIdentifier(read(role, 'role_id', 'roleId'), true);
    const readiness = stringValue(read(role, 'state', 'readiness'));
    if (!roleId) continue;
    if (!readiness || readiness === 'unknown') {
      collector.add({ key: `worker.role.${roleId}.readiness`, state: 'unknown', source, observedAt, reasonCode: safeReason(read(role, 'reason_code', 'reasonCode'), 'role_readiness_unknown'), ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority });
    } else {
      collector.add({ key: `worker.role.${roleId}.readiness`, value: readiness, state, source, observedAt, ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority });
    }
    const allowedWorkers = read(role, 'allowed_workers', 'allowedWorkers');
    if (Array.isArray(allowedWorkers)) {
      const normalized = allowedWorkers.filter((w): w is string => typeof w === 'string' && w.trim().length > 0 && w.length <= 128).slice(0, 32);
      if (normalized.length > 0) {
        collector.add({ key: `worker.role.${roleId}.allowed_workers`, value: normalized, state: 'declared', source: mode === 'local' ? 'configuration' : 'federation_claim', observedAt, ttlMs: MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS, priority });
      }
    }
    const defaultWorker = stringValue(read(role, 'default_worker', 'defaultWorker'));
    if (defaultWorker) {
      collector.add({ key: `worker.role.${roleId}.default_worker`, value: defaultWorker, state: 'declared', source: mode === 'local' ? 'configuration' : 'federation_claim', observedAt, ttlMs: MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS, priority });
    }
    const workerEntries = read(role, 'workers');
    if (Array.isArray(workerEntries)) {
      const allowedOrder = Array.isArray(allowedWorkers)
        ? allowedWorkers.filter((worker): worker is string => typeof worker === 'string')
        : [];
      const readyWorkers = workerEntries
        .filter((entry): entry is Record<string, unknown> => {
          const record = asRecord(entry);
          return Boolean(record && read(record, 'state') === 'ready' && typeof read(record, 'worker_ref', 'workerRef') === 'string');
        })
        .map((entry) => String(read(entry, 'worker_ref', 'workerRef')))
        .sort((left, right) => {
          const leftIndex = allowedOrder.indexOf(left);
          const rightIndex = allowedOrder.indexOf(right);
          return (leftIndex < 0 ? allowedOrder.length : leftIndex) - (rightIndex < 0 ? allowedOrder.length : rightIndex)
            || left.localeCompare(right);
        })
        .slice(0, 32);
      collector.add({ key: `worker.role.${roleId}.ready_workers`, value: readyWorkers, state, source, observedAt, ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority });
    }
  }

  const builtinAdapters = asRecord(read(health, 'builtin_adapters', 'builtinAdapters'));
  const piAdapter = asRecord(read(builtinAdapters, 'pi_worker', 'piWorker'));
  if (piAdapter) {
    const piAvail = read(piAdapter, 'available');
    if (typeof piAvail === 'boolean') {
      collector.add({
        key: 'worker.adapter.pi_worker.available',
        value: piAvail,
        state,
        source,
        observedAt,
        ttlMs: MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS,
        priority,
      });
    }
    const piState = stringValue(read(piAdapter, 'state'));
    if (piState === 'ready' || piState === 'degraded_fallback' || piState === 'unavailable') {
      collector.add({
        key: 'worker.adapter.pi_worker.state',
        value: piState,
        state,
        source,
        observedAt,
        ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS,
        priority,
      });
    }
  }

  const externalWorkers = read(health, 'external_workers', 'externalWorkers');
  if (Array.isArray(externalWorkers)) for (const item of externalWorkers) {
    const worker = asRecord(item);
    const workerId = safeIdentifier(read(worker, 'id', 'worker_id', 'workerId'));
    if (!workerId) continue;
    const enabled = read(worker, 'enabled');
    const available = read(worker, 'available');
    const workerState = stringValue(read(worker, 'state'));
    if (typeof enabled === 'boolean' && typeof available === 'boolean') {
      const stateReady = !workerState || workerState === 'ready';
      collector.add({
        key: `worker.external.${workerId}.available`,
        value: enabled && available && stateReady,
        state,
        source,
        observedAt,
        ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS,
        priority,
      });
    }
    if (
      workerState === 'ready' ||
      workerState === 'disabled' ||
      workerState === 'binary_missing' ||
      workerState === 'env_missing' ||
      workerState === 'auth_missing' ||
      workerState === 'auth_failed' ||
      workerState === 'quota_exceeded'
    ) {
      collector.add({
        key: `worker.external.${workerId}.state`,
        value: workerState,
        state,
        source,
        observedAt,
        ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS,
        priority,
      });
    }
    const networkPolicy = stringValue(read(worker, 'network_policy', 'networkPolicy'));
    if (networkPolicy === 'local_only' || networkPolicy === 'allow_egress') {
      collector.add({
        key: `worker.external.${workerId}.network_policy`,
        value: networkPolicy,
        state: 'declared',
        source: mode === 'local' ? 'configuration' : 'federation_claim',
        observedAt,
        ttlMs: MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS,
        priority,
      });
    }
    const inferenceMode = stringValue(read(worker, 'inference_mode', 'inferenceMode'));
    if (inferenceMode === 'kdk_backend' || inferenceMode === 'local_backend' || inferenceMode === 'self_managed_cloud' || inferenceMode === 'unclassified_legacy') {
      collector.add({
        key: `worker.external.${workerId}.inference_mode`,
        value: inferenceMode,
        state: 'declared',
        source: mode === 'local' ? 'configuration' : 'federation_claim',
        observedAt,
        ttlMs: MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS,
        priority,
      });
    }
    const executionVerification = stringValue(read(worker, 'execution_verification_state', 'executionVerificationState'));
    if (executionVerification === 'verified' || executionVerification === 'reachable_unverified' || executionVerification === 'unavailable') {
      collector.add({
        key: `worker.external.${workerId}.execution_verification`,
        value: executionVerification,
        state: executionVerification === 'verified' && mode === 'local' ? 'verified' : state,
        source: executionVerification === 'verified' && mode === 'local' ? 'verification_probe' : source,
        observedAt,
        ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS,
        priority,
      });
    }
  }
}

function addBackendHealth(
  collector: CapabilityFactCollector,
  backendHealth: readonly unknown[] | undefined,
  observedAt: string,
  mode: 'local' | 'federated',
): void {
  if (!backendHealth) return;
  const source: NodeCapabilityEvidenceSource = mode === 'local' ? 'backend_health' : 'federation_claim';
  const state: NodeCapabilityEvidenceState = mode === 'local' ? 'probed' : 'declared';
  const priority = mode === 'local' ? 120 : 10;
  for (const item of backendHealth) {
    const backend = asRecord(item);
    const backendId = safeIdentifier(read(backend, 'backend', 'name', 'id'));
    if (!backendId) continue;
    const healthy = read(backend, 'ok', 'healthy');
    if (typeof healthy === 'boolean') collector.add({
      key: `backend.${backendId}.health`, value: healthy ? 'ready' : 'unavailable', state, source, observedAt,
      ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority,
    });
    const latency = numberValue(read(backend, 'latency_ms', 'latencyMs'));
    if (latency !== undefined) collector.add({ key: `backend.${backendId}.latency_ms`, value: latency, state, source, observedAt, ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority });
    const models = read(backend, 'models');
    if (Array.isArray(models)) for (const modelName of models) {
      const modelId = safeIdentifier(modelName);
      if (!modelId) continue;
      if (healthy === true) collector.add({ key: `model.${modelId}.available`, value: true, state, source, observedAt, ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority });
      else collector.add({ key: `model.${modelId}.available`, state: 'unknown', source, observedAt, reasonCode: 'backend_unavailable', ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority });
    }
  }
}

function addMcpToolDiscovery(collector: CapabilityFactCollector, servers: readonly unknown[] | undefined, collectedAt: string): void {
  if (!servers) return;
  for (const item of servers) {
    const server = asRecord(item);
    if (read(server, 'enabled') !== true) continue;
    const observedAt = read(server, 'last_tested_at', 'lastTestedAt');
    if (!isTimestamp(observedAt) || Date.parse(observedAt) > Date.parse(collectedAt)) continue;
    const serverId = safeIdentifier(read(server, 'id'));
    if (!serverId) continue;
    const cachedTools = read(server, 'cached_tools', 'cachedTools');
    if (!Array.isArray(cachedTools)) continue;
    for (const itemTool of cachedTools) {
      const tool = asRecord(itemTool);
      const toolName = safeIdentifier(read(tool, 'name'));
      if (!toolName) continue;
      const id = `${serverId}_${toolName}`.slice(0, 64);
      collector.add({ key: `tool.${id}.available`, value: true, state: 'probed', source: 'tool_discovery', observedAt, ttlMs: MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS, priority: 100 });
    }
  }
}

function addFederationClaims(collector: CapabilityFactCollector, infoValue: unknown, nodeId: string, collectedAt: string): void {
  const info = asRecord(infoValue);
  if (!info) throw new TypeError('Federated capability source requires node metadata');
  const reportedNodeId = read(info, 'node_id', 'nodeId');
  if (reportedNodeId !== nodeId) throw new RangeError('Federation metadata node ID mismatch');
  const observedAtValue = read(info, 'timestamp', 'observed_at', 'observedAt', 'last_seen_at', 'lastSeenAt', 'updated_at', 'updatedAt');
  const observedAt = typeof observedAtValue === 'string' ? observedAtValue : '';
  const device = readRecord(info, 'device');
  const claim = (key: string, value: unknown, ttl = MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS): void => {
    collector.add({ key, ...(value !== undefined ? { value: value as NodeCapabilityValue } : {}), state: value === undefined ? 'unknown' : 'declared', source: 'federation_claim', observedAt, reasonCode: value === undefined ? 'federation_claim_missing' : undefined, ttlMs: ttl, priority: 10 });
  };
  claim('platform.os', stringValue(read(device, 'platform', 'os')));
  claim('platform.release', stringValue(read(device, 'os_release', 'release')));
  claim('platform.architecture', stringValue(read(device, 'arch', 'architecture')));
  claim('cpu.model', stringValue(read(device, 'cpu_model', 'cpuModel')));
  claim('cpu.logical_cores', numberValue(read(device, 'cpu_cores', 'cpuCores')));
  const memoryGb = numberValue(read(device, 'memory_total_gb', 'memoryTotalGb'));
  claim('memory.total_bytes', memoryGb !== undefined && memoryGb >= 0 ? Math.round(memoryGb * 1024 ** 3) : undefined);

  const version = stringValue(read(info, 'version'));
  if (version) claim('runtime.kestreldock.version', version);
  const capabilities = read(info, 'capabilities');
  if (Array.isArray(capabilities)) for (const item of capabilities) {
    if (typeof item !== 'string') continue;
    const definition = getNodeCapabilityKeyDefinition(item);
    if (definition?.valueType === 'boolean' && definition.unit === 'none' && definition.temporalClass === 'static') claim(item, true);
  }
  const enabledRoles = read(info, 'enabled_roles', 'enabledRoles');
  if (Array.isArray(enabledRoles)) for (const role of enabledRoles) {
    const roleId = safeIdentifier(role, true);
    if (roleId) claim(`worker.role.${roleId}.enabled`, true);
  }
  const pressure = stringValue(read(info, 'pressure_level', 'pressureLevel'));
  if (pressure) collector.add({ key: 'system.pressure_level', value: pressure, state: 'declared', source: 'federation_claim', observedAt, ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority: 10 });
  const backendsOk = read(info, 'backends_ok', 'backendsOk');
  if (typeof backendsOk === 'boolean') {
    collector.add({ key: 'backend.summary.health', value: backendsOk ? 'ready' : 'unavailable', state: 'declared', source: 'federation_claim', observedAt, ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority: 10 });
    collector.add({ key: 'backend.summary.active_health', value: backendsOk ? 'ready' : 'unavailable', state: 'declared', source: 'federation_claim', observedAt, ttlMs: MAX_DYNAMIC_CAPABILITY_TTL_MS, priority: 10 });
  }

  const resourceProfile = read(info, 'resource_profile', 'resourceProfile');
  if (resourceProfile) addResourceProfile(collector, resourceProfile, 'federated', collectedAt);
  const workerHealth = read(info, 'worker_health', 'workerHealth');
  if (workerHealth) addWorkerHealth(collector, workerHealth, 'federated', collectedAt);
  const storageCapacity = readRecord(info, 'storage_capacity', 'storageCapacity');
  if (storageCapacity) addStorageCapacity(collector, storageCapacity, 'federated', observedAt, MAX_DYNAMIC_CAPABILITY_TTL_MS, 10);
}

/**
 * Normalizes existing local or federated source snapshots; it never starts a probe or reads raw host config.
 * For remote peers all evidence is downgraded to `declared`/`federation_claim`.
 */
export function buildNodeCapabilitySnapshotFromSources(input: NodeCapabilitySourceBundleV1): NodeCapabilitySnapshotV1 {
  const collectedAt = input.collectedAt ?? new Date().toISOString();
  if (!isTimestamp(collectedAt)) throw new RangeError('Invalid capability snapshot collection time');
  const envelopeExpiry = new Date(Date.parse(collectedAt) + MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS).toISOString();
  const collector = new CapabilityFactCollector(collectedAt, envelopeExpiry);
  collector.add({ key: 'node.trust_zone', value: input.trustZone, state: 'declared', source: 'configuration', observedAt: collectedAt, ttlMs: MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS, priority: 200 });
  if (input.sourceMode === 'local') collector.add({ key: 'runtime.kestreldock.version', value: input.producerVersion, state: 'declared', source: 'configuration', observedAt: collectedAt, ttlMs: MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS, priority: 200 });
  if (input.locality) collector.add({ key: 'node.locality', value: input.locality, state: 'declared', source: 'configuration', observedAt: collectedAt, ttlMs: MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS, priority: 200 });

  if (input.sourceMode === 'local') {
    addResourceProfile(collector, input.resourceProfile, 'local', collectedAt);
    addWorkerHealth(collector, input.workerHealth, 'local', collectedAt);
    const directBackendObservedAt = typeof read(asRecord(input.workerHealth), 'sampled_at', 'sampledAt') === 'string'
      ? String(read(asRecord(input.workerHealth), 'sampled_at', 'sampledAt')) : collectedAt;
    addBackendHealth(collector, input.backendHealth, directBackendObservedAt, 'local');
    addMcpToolDiscovery(collector, input.mcpServers, collectedAt);
    const storage = asRecord(input.storageSnapshot);
    const filesystem = readRecord(storage, 'filesystem', 'filesystem_capacity', 'filesystemCapacity');
    if (filesystem) addStorageCapacity(collector, filesystem, 'storage_snapshot', typeof read(storage, 'captured_at', 'capturedAt') === 'string' ? String(read(storage, 'captured_at', 'capturedAt')) : '', MAX_DYNAMIC_CAPABILITY_TTL_MS, 50);
    if (Array.isArray(input.extraFacts)) {
      for (const fact of input.extraFacts) {
        const ttlMs = Math.max(1_000, Date.parse(fact.evidence.expiresAt) - Date.parse(fact.evidence.observedAt));
        collector.add({
          key: fact.key,
          ...(fact.value !== undefined ? { value: fact.value } : {}),
          state: fact.evidence.state,
          source: fact.evidence.source,
          observedAt: fact.evidence.observedAt,
          ...(fact.evidence.reasonCode ? { reasonCode: fact.evidence.reasonCode } : {}),
          ttlMs,
          priority: 40,
        });
      }
    }
  } else {
    addFederationClaims(collector, input.federationInfo, input.nodeId, collectedAt);
  }

  const snapshot: NodeCapabilitySnapshotV1 = {
    schemaVersion: 1,
    node: { id: input.nodeId, trustZone: input.trustZone },
    producer: { name: 'kestreldock', version: input.producerVersion, probeVersion: input.probeVersion },
    collectedAt,
    expiresAt: envelopeExpiry,
    freshnessTtlMs: MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS,
    capabilities: collector.values(),
  };
  if (!validateNodeCapabilitySnapshotV1(snapshot)) throw new Error('Normalized node capability snapshot failed schema validation');
  if (!isNodeCapabilitySnapshotFresh(snapshot, Date.parse(collectedAt))) throw new Error('Normalized node capability snapshot is not fresh at collection time');
  return snapshot;
}
