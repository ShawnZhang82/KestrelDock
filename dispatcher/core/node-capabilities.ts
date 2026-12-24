/** Canonical, versioned node capability contract. Capability evidence never grants permission. */
export const NODE_CAPABILITY_SNAPSHOT_SCHEMA_VERSION = 1 as const;
export const NODE_CAPABILITY_PROBE_VERSION = '1.0.0' as const;
export const MAX_NODE_CAPABILITY_FACTS = 512;
export const MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
export const MIN_NODE_CAPABILITY_SNAPSHOT_TTL_MS = 1_000;
export const MAX_DYNAMIC_CAPABILITY_TTL_MS = 5 * 60 * 1000;

export const NODE_CAPABILITY_EVIDENCE_STATES = ['declared', 'probed', 'verified', 'unsupported', 'unknown'] as const;
export type NodeCapabilityEvidenceState = (typeof NODE_CAPABILITY_EVIDENCE_STATES)[number];

export const NODE_CAPABILITY_EVIDENCE_SOURCES = [
  'configuration', 'federation_claim', 'node_probe', 'worker_health', 'backend_health',
  'tool_discovery', 'scheduler', 'storage_probe', 'verification_probe', 'federation_peer',
] as const;
export type NodeCapabilityEvidenceSource = (typeof NODE_CAPABILITY_EVIDENCE_SOURCES)[number];

/** Provenance rules prevent declarations from being promoted to runtime verification. */
export const NODE_CAPABILITY_EVIDENCE_SOURCE_RULES = {
  declared: ['configuration', 'federation_claim'],
  probed: ['node_probe', 'worker_health', 'backend_health', 'tool_discovery', 'scheduler', 'storage_probe'],
  verified: ['verification_probe'],
  unsupported: ['node_probe', 'tool_discovery', 'verification_probe'],
  unknown: NODE_CAPABILITY_EVIDENCE_SOURCES,
} as const satisfies Record<NodeCapabilityEvidenceState, readonly NodeCapabilityEvidenceSource[]>;

export const NODE_CAPABILITY_UNITS = [
  'none', 'count', 'bytes', 'cores', 'percent', 'milliseconds', 'seconds',
  'bytes_per_second', 'tokens_per_second', 'load_average', 'celsius',
] as const;
export type NodeCapabilityUnit = (typeof NODE_CAPABILITY_UNITS)[number];

export type NodeCapabilityTemporalClass = 'static' | 'dynamic';
export type NodeCapabilityValueType = 'string' | 'number' | 'boolean' | 'string_list';
export interface NodeCapabilityKeyDefinition { readonly valueType: NodeCapabilityValueType; readonly unit: NodeCapabilityUnit; readonly temporalClass: NodeCapabilityTemporalClass }
export type NodeCapabilityValue = string | number | boolean | string[];

export interface NodeCapabilityEvidenceV1 {
  state: NodeCapabilityEvidenceState;
  source: NodeCapabilityEvidenceSource;
  observedAt: string;
  expiresAt: string;
  reasonCode?: string;
}

export interface NodeCapabilityFactV1 {
  /** Registered namespaced key, for example `cpu.logical_cores` or `worker.adapter.pi_worker.available`. */
  key: string;
  temporalClass: NodeCapabilityTemporalClass;
  value?: NodeCapabilityValue;
  unit: NodeCapabilityUnit;
  evidence: NodeCapabilityEvidenceV1;
}

export interface NodeCapabilitySnapshotV1 {
  schemaVersion: typeof NODE_CAPABILITY_SNAPSHOT_SCHEMA_VERSION;
  node: { id: string; trustZone: 'private_lan' | 'public_cloud' };
  producer: { name: 'kestreldock'; version: string; probeVersion: string };
  collectedAt: string;
  expiresAt: string;
  freshnessTtlMs: number;
  capabilities: NodeCapabilityFactV1[];
}

const SAFE_NODE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_VERSION = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const SAFE_CAPABILITY_KEY = /^[a-z][a-z0-9-]{0,31}(?:\.[a-z][a-z0-9_.-]{0,63})+$/;
const SAFE_REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const UNSAFE_VALUE_PATTERN = /(?:https?:\/\/|\bbearer(?:\s+|[:=])|\b(?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]|(?:^|\s)(?:\/(?:home|root|etc|Users|var|opt)\/|[A-Za-z]:\\))/i;
const EVIDENCE_STATE_SET = new Set<string>(NODE_CAPABILITY_EVIDENCE_STATES);
const EVIDENCE_SOURCE_SET = new Set<string>(NODE_CAPABILITY_EVIDENCE_SOURCES);
const UNIT_SET = new Set<string>(NODE_CAPABILITY_UNITS);

type RegistryEntry = { pattern: RegExp; definition: NodeCapabilityKeyDefinition };
const ID_SEGMENT = '[a-z0-9][a-z0-9_-]{0,63}';
const CAPABILITY_KEY_REGISTRY: readonly RegistryEntry[] = [
  // Platform, locality and trust-zone declarations.
  { pattern: /^platform\.os$/, definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  { pattern: /^platform\.release$/, definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  { pattern: /^platform\.architecture$/, definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  { pattern: /^node\.locality$/, definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  { pattern: /^node\.trust_zone$/, definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  // CPU and memory capacity versus live utilization.
  { pattern: /^cpu\.model$/, definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  { pattern: /^cpu\.logical_cores$/, definition: { valueType: 'number', unit: 'cores', temporalClass: 'static' } },
  { pattern: /^cpu\.load_average_(?:1m|5m|15m)(?:_per_core)?$/, definition: { valueType: 'number', unit: 'load_average', temporalClass: 'dynamic' } },
  { pattern: /^memory\.total_bytes$/, definition: { valueType: 'number', unit: 'bytes', temporalClass: 'static' } },
  { pattern: /^memory\.(?:available|free|used)_bytes$/, definition: { valueType: 'number', unit: 'bytes', temporalClass: 'dynamic' } },
  { pattern: /^memory\.used_percent$/, definition: { valueType: 'number', unit: 'percent', temporalClass: 'dynamic' } },
  // GPU devices and accelerator APIs.
  { pattern: /^gpu\.present$/, definition: { valueType: 'boolean', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^gpu\\.vendor\\.${ID_SEGMENT}\\.supported$`), definition: { valueType: 'boolean', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^gpu\\.device\\.${ID_SEGMENT}\\.(?:vendor|name)$`), definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^gpu\\.device\\.${ID_SEGMENT}\\.memory_total_bytes$`), definition: { valueType: 'number', unit: 'bytes', temporalClass: 'static' } },
  { pattern: new RegExp(`^gpu\\.device\\.${ID_SEGMENT}\\.memory_available_bytes$`), definition: { valueType: 'number', unit: 'bytes', temporalClass: 'dynamic' } },
  { pattern: new RegExp(`^gpu\\.device\\.${ID_SEGMENT}\\.utilization_percent$`), definition: { valueType: 'number', unit: 'percent', temporalClass: 'dynamic' } },
  { pattern: /^accelerator\.apis\.available$/, definition: { valueType: 'string_list', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^accelerator\\.api\\.${ID_SEGMENT}\\.available$`), definition: { valueType: 'boolean', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^accelerator\\.api\\.${ID_SEGMENT}\\.version$`), definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  // Operating-system runtimes, models and backend declarations/health.
  { pattern: new RegExp(`^runtime\\.${ID_SEGMENT}\\.version$`), definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^runtime\\.${ID_SEGMENT}\\.available$`), definition: { valueType: 'boolean', unit: 'none', temporalClass: 'static' } },
  { pattern: /^backend\.summary\.active_health$/, definition: { valueType: 'string', unit: 'none', temporalClass: 'dynamic' } },
  { pattern: /^backend\.summary\.ready_count$/, definition: { valueType: 'number', unit: 'count', temporalClass: 'dynamic' } },
  { pattern: new RegExp(`^backend\\.${ID_SEGMENT}\\.declared$`), definition: { valueType: 'boolean', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^backend\\.${ID_SEGMENT}\\.health$`), definition: { valueType: 'string', unit: 'none', temporalClass: 'dynamic' } },
  { pattern: new RegExp(`^backend\\.${ID_SEGMENT}\\.latency_ms$`), definition: { valueType: 'number', unit: 'milliseconds', temporalClass: 'dynamic' } },
  { pattern: new RegExp(`^model\\.${ID_SEGMENT}\\.declared$`), definition: { valueType: 'boolean', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^model\\.${ID_SEGMENT}\\.available$`), definition: { valueType: 'boolean', unit: 'none', temporalClass: 'dynamic' } },
  // Worker adapters/roles, slots and executable/tool inventory.
  { pattern: new RegExp(`^worker\\.adapter\\.${ID_SEGMENT}\\.available$`), definition: { valueType: 'boolean', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^worker\\.adapter\\.${ID_SEGMENT}\\.state$`), definition: { valueType: 'string', unit: 'none', temporalClass: 'dynamic' } },
  { pattern: new RegExp(`^worker\\.external\\.${ID_SEGMENT}\\.available$`), definition: { valueType: 'boolean', unit: 'none', temporalClass: 'dynamic' } },
  { pattern: new RegExp(`^worker\\.external\\.${ID_SEGMENT}\\.state$`), definition: { valueType: 'string', unit: 'none', temporalClass: 'dynamic' } },
  { pattern: new RegExp(`^worker\\.external\\.${ID_SEGMENT}\\.network_policy$`), definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^worker\\.external\\.${ID_SEGMENT}\\.inference_mode$`), definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^worker\\.external\\.${ID_SEGMENT}\\.execution_verification$`), definition: { valueType: 'string', unit: 'none', temporalClass: 'dynamic' } },
  { pattern: new RegExp(`^worker\\.role\\.${ID_SEGMENT}\\.enabled$`), definition: { valueType: 'boolean', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^worker\\.role\\.${ID_SEGMENT}\\.readiness$`), definition: { valueType: 'string', unit: 'none', temporalClass: 'dynamic' } },
  { pattern: new RegExp(`^worker\\.role\\.${ID_SEGMENT}\\.allowed_workers$`), definition: { valueType: 'string_list', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^worker\\.role\\.${ID_SEGMENT}\\.default_worker$`), definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^worker\\.role\\.${ID_SEGMENT}\\.ready_workers$`), definition: { valueType: 'string_list', unit: 'none', temporalClass: 'dynamic' } },
  { pattern: /^worker\.slots\.(?:model|tool)\.(?:active|limit)$/, definition: { valueType: 'number', unit: 'count', temporalClass: 'dynamic' } },
  { pattern: /^worker\.queue\.(?:depth|limit)$/, definition: { valueType: 'number', unit: 'count', temporalClass: 'dynamic' } },
  { pattern: new RegExp(`^tool\\.${ID_SEGMENT}\\.available$`), definition: { valueType: 'boolean', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^tool\\.${ID_SEGMENT}\\.version$`), definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^tool\\.${ID_SEGMENT}\\.capabilities$`), definition: { valueType: 'string_list', unit: 'none', temporalClass: 'static' } },
  // P21 portable workflow runtime dependency capabilities.
  { pattern: new RegExp(`^binary\\.${ID_SEGMENT}\\.available$`), definition: { valueType: 'boolean', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^binary\\.${ID_SEGMENT}\\.version$`), definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  { pattern: new RegExp(`^tool\\.custom\\.${ID_SEGMENT}\\.available$`), definition: { valueType: 'boolean', unit: 'none', temporalClass: 'dynamic' } },
  { pattern: new RegExp(`^tool\\.custom\\.${ID_SEGMENT}\\.sha256$`), definition: { valueType: 'string', unit: 'none', temporalClass: 'dynamic' } },
  { pattern: new RegExp(`^runtime\\.python_env\\.${ID_SEGMENT}\\.ready$`), definition: { valueType: 'boolean', unit: 'none', temporalClass: 'dynamic' } },
  { pattern: /^font\.cjk\.available$/, definition: { valueType: 'boolean', unit: 'none', temporalClass: 'static' } },
  { pattern: /^network\.egress\.internet$/, definition: { valueType: 'boolean', unit: 'none', temporalClass: 'dynamic' } },
  // Storage, network policy and transient system pressure.
  { pattern: /^storage\.total_bytes$/, definition: { valueType: 'number', unit: 'bytes', temporalClass: 'static' } },
  { pattern: /^storage\.available_bytes$/, definition: { valueType: 'number', unit: 'bytes', temporalClass: 'dynamic' } },
  { pattern: /^storage\.used_percent$/, definition: { valueType: 'number', unit: 'percent', temporalClass: 'dynamic' } },
  { pattern: /^storage\.pressure_level$/, definition: { valueType: 'string', unit: 'none', temporalClass: 'dynamic' } },
  { pattern: /^network\.policy$/, definition: { valueType: 'string', unit: 'none', temporalClass: 'static' } },
  { pattern: /^network\.private_access$/, definition: { valueType: 'boolean', unit: 'none', temporalClass: 'static' } },
  { pattern: /^network\.reachable$/, definition: { valueType: 'boolean', unit: 'none', temporalClass: 'dynamic' } },
  { pattern: /^system\.temperature_celsius$/, definition: { valueType: 'number', unit: 'celsius', temporalClass: 'dynamic' } },
  { pattern: /^system\.pressure_level$/, definition: { valueType: 'string', unit: 'none', temporalClass: 'dynamic' } },
];

/** Resolve a namespaced key to its single canonical value type, unit and temporal class. */
export function getNodeCapabilityKeyDefinition(key: string): NodeCapabilityKeyDefinition | null {
  if (typeof key !== 'string' || !SAFE_CAPABILITY_KEY.test(key)) return null;
  const definition = CAPABILITY_KEY_REGISTRY.find((entry) => entry.pattern.test(key))?.definition;
  return definition ? Object.freeze({ ...definition }) : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO_TIMESTAMP.test(value) && Number.isFinite(Date.parse(value));
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isSafeCapabilityString(value: string, maxLength: number): boolean {
  return value.length > 0 && value.length <= maxLength
    && !/[\u0000-\u001f\u007f]/.test(value)
    && !UNSAFE_VALUE_PATTERN.test(value);
}

function isCapabilityValue(value: unknown): value is NodeCapabilityValue {
  if (typeof value === 'string') return isSafeCapabilityString(value, 256);
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= 1e15;
  if (typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.length <= 32
    && value.every((item) => typeof item === 'string' && isSafeCapabilityString(item, 128));
  return false;
}

/** Safe bounded scalar/list value validator shared by requirement contracts and snapshots. */
export function isNodeCapabilityValueSafe(value: unknown): value is NodeCapabilityValue {
  return isCapabilityValue(value);
}

function isValidEvidenceSemantics(
  state: NodeCapabilityEvidenceState,
  source: NodeCapabilityEvidenceSource,
  reasonCode: unknown,
): boolean {
  if (!(NODE_CAPABILITY_EVIDENCE_SOURCE_RULES[state] as readonly string[]).includes(source)) return false;
  if (state === 'unknown' || state === 'unsupported') return typeof reasonCode === 'string' && SAFE_REASON_CODE.test(reasonCode);
  return reasonCode === undefined || (typeof reasonCode === 'string' && SAFE_REASON_CODE.test(reasonCode));
}

/** Shape validation only; callers must separately check freshness and authorization. */
export function validateNodeCapabilitySnapshotV1(value: unknown): value is NodeCapabilitySnapshotV1 {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'schemaVersion', 'node', 'producer', 'collectedAt', 'expiresAt', 'freshnessTtlMs', 'capabilities',
  ]) || value['schemaVersion'] !== NODE_CAPABILITY_SNAPSHOT_SCHEMA_VERSION) return false;

  const node = value['node'];
  if (!isRecord(node) || !hasOnlyKeys(node, ['id', 'trustZone'])
    || typeof node['id'] !== 'string' || !SAFE_NODE_ID.test(node['id'])
    || !['private_lan', 'public_cloud'].includes(String(node['trustZone']))) return false;

  const producer = value['producer'];
  if (!isRecord(producer) || !hasOnlyKeys(producer, ['name', 'version', 'probeVersion'])
    || producer['name'] !== 'kestreldock'
    || typeof producer['version'] !== 'string' || !SAFE_VERSION.test(producer['version'])
    || typeof producer['probeVersion'] !== 'string' || !SAFE_VERSION.test(producer['probeVersion'])) return false;

  const collectedAt = value['collectedAt'];
  const expiresAt = value['expiresAt'];
  const ttl = value['freshnessTtlMs'];
  if (!isIsoTimestamp(collectedAt) || !isIsoTimestamp(expiresAt)
    || typeof ttl !== 'number' || !Number.isSafeInteger(ttl)
    || ttl < MIN_NODE_CAPABILITY_SNAPSHOT_TTL_MS || ttl > MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS) return false;
  const collectedMs = Date.parse(collectedAt);
  const expiresMs = Date.parse(expiresAt);
  if (expiresMs <= collectedMs || expiresMs - collectedMs > ttl) return false;

  const capabilities = value['capabilities'];
  if (!Array.isArray(capabilities) || capabilities.length > MAX_NODE_CAPABILITY_FACTS) return false;
  const seen = new Set<string>();
  for (const factValue of capabilities) {
    if (!isRecord(factValue) || !hasOnlyKeys(factValue, ['key', 'temporalClass', 'value', 'unit', 'evidence'])) return false;
    const key = factValue['key'];
    if (typeof key !== 'string' || !SAFE_CAPABILITY_KEY.test(key) || seen.has(key)) return false;
    seen.add(key);
    const definition = getNodeCapabilityKeyDefinition(key);
    if (!definition || factValue['temporalClass'] !== definition.temporalClass
      || factValue['unit'] !== definition.unit || !UNIT_SET.has(String(factValue['unit']))) return false;

    const evidence = factValue['evidence'];
    if (!isRecord(evidence) || !hasOnlyKeys(evidence, ['state', 'source', 'observedAt', 'expiresAt', 'reasonCode'])
      || typeof evidence['state'] !== 'string' || !EVIDENCE_STATE_SET.has(evidence['state'])
      || typeof evidence['source'] !== 'string' || !EVIDENCE_SOURCE_SET.has(evidence['source'])
      || !isIsoTimestamp(evidence['observedAt']) || !isIsoTimestamp(evidence['expiresAt'])) return false;
    const observedMs = Date.parse(evidence['observedAt']);
    const evidenceExpiryMs = Date.parse(evidence['expiresAt']);
    if (observedMs > collectedMs || evidenceExpiryMs <= observedMs || evidenceExpiryMs > expiresMs) return false;
    const maxFactTtl = factValue['temporalClass'] === 'dynamic'
      ? MAX_DYNAMIC_CAPABILITY_TTL_MS : MAX_NODE_CAPABILITY_SNAPSHOT_TTL_MS;
    if (evidenceExpiryMs - observedMs > maxFactTtl) return false;
    if (evidence['reasonCode'] !== undefined
      && (typeof evidence['reasonCode'] !== 'string' || !SAFE_REASON_CODE.test(evidence['reasonCode']))) return false;

    const state = evidence['state'] as NodeCapabilityEvidenceState;
    const source = evidence['source'] as NodeCapabilityEvidenceSource;
    if (!isValidEvidenceSemantics(state, source, evidence['reasonCode'])) return false;
    if ((state === 'unknown' || state === 'unsupported') && factValue['value'] !== undefined) return false;
    if (state !== 'unknown' && state !== 'unsupported'
      && (factValue['value'] === undefined || !isCapabilityValue(factValue['value']))) return false;
    if (factValue['value'] !== undefined && !isCapabilityValue(factValue['value'])) return false;
    const capabilityValue = factValue['value'];
    if (capabilityValue !== undefined) {
      const typeMatches = definition.valueType === 'string' ? typeof capabilityValue === 'string'
        : definition.valueType === 'number' ? typeof capabilityValue === 'number'
        : definition.valueType === 'boolean' ? typeof capabilityValue === 'boolean'
        : Array.isArray(capabilityValue) && capabilityValue.every((item) => typeof item === 'string');
      if (!typeMatches) return false;
    }
  }
  return true;
}

/** Checks the snapshot envelope only; individual capability facts have independent freshness windows. */
export function isNodeCapabilitySnapshotFresh(value: unknown, now = Date.now()): value is NodeCapabilitySnapshotV1 {
  if (!Number.isFinite(now) || !validateNodeCapabilitySnapshotV1(value)) return false;
  return now >= Date.parse(value.collectedAt) && now < Date.parse(value.expiresAt);
}

/** A fresh snapshot may contain stale dynamic observations; consumers must check each fact they use. */
export function isNodeCapabilityFactFresh(value: unknown, key: string, now = Date.now()): boolean {
  if (!isNodeCapabilitySnapshotFresh(value, now) || typeof key !== 'string') return false;
  const fact = value.capabilities.find((item) => item.key === key);
  return Boolean(fact && now >= Date.parse(fact.evidence.observedAt) && now < Date.parse(fact.evidence.expiresAt));
}

/**
 * Validates a peer snapshot, binds it to the configured remote node ID, and
 * downgrades every positive peer assertion to a local federation claim.
 * A peer cannot confer local `probed` or `verified` evidence by serialization.
 */
export function sanitizeFederatedNodeCapabilitySnapshot(
  value: unknown,
  expectedNodeId: string,
  expectedTrustZone?: 'private_lan' | 'public_cloud',
): NodeCapabilitySnapshotV1 | null {
  if (typeof expectedNodeId !== 'string' || !SAFE_NODE_ID.test(expectedNodeId)
    || !validateNodeCapabilitySnapshotV1(value) || value.node.id !== expectedNodeId) return null;

  const capabilities: NodeCapabilityFactV1[] = value.capabilities
    .filter((fact) => !(expectedTrustZone && fact.key === 'node.trust_zone'))
    .map((fact) => {
    const peerState = fact.evidence.state;
    const unknown = peerState === 'unknown' || peerState === 'unsupported';
    const evidence: NodeCapabilityEvidenceV1 = {
      state: unknown ? 'unknown' : 'declared',
      source: unknown ? 'federation_peer' : 'federation_claim',
      observedAt: fact.evidence.observedAt,
      expiresAt: fact.evidence.expiresAt,
      ...(unknown ? { reasonCode: peerState === 'unsupported'
        ? 'peer_reports_unsupported'
        : (fact.evidence.reasonCode ?? 'peer_evidence_unknown') } : {}),
    };
    return {
      key: fact.key,
      temporalClass: fact.temporalClass,
      unit: fact.unit,
      ...(fact.value !== undefined ? { value: Array.isArray(fact.value) ? [...fact.value] : fact.value } : {}),
      evidence,
    };
  });

  if (expectedTrustZone) capabilities.push({
    key: 'node.trust_zone',
    temporalClass: 'static',
    unit: 'none',
    value: expectedTrustZone,
    evidence: {
      state: 'declared', source: 'configuration',
      observedAt: value.collectedAt, expiresAt: value.expiresAt,
    },
  });
  capabilities.sort((left, right) => left.key.localeCompare(right.key));
  const sanitized: NodeCapabilitySnapshotV1 = {
    schemaVersion: NODE_CAPABILITY_SNAPSHOT_SCHEMA_VERSION,
    node: { id: value.node.id, trustZone: expectedTrustZone ?? value.node.trustZone },
    producer: { name: 'kestreldock', version: value.producer.version, probeVersion: value.producer.probeVersion },
    collectedAt: value.collectedAt,
    expiresAt: value.expiresAt,
    freshnessTtlMs: value.freshnessTtlMs,
    capabilities,
  };
  return validateNodeCapabilitySnapshotV1(sanitized) ? sanitized : null;
}
