/** Canonical, versioned node capability contract. Capability evidence never grants permission. */
export const NODE_CAPABILITY_SNAPSHOT_SCHEMA_VERSION = 1 as const;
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

export const NODE_CAPABILITY_UNITS = [
  'none', 'count', 'bytes', 'cores', 'percent', 'milliseconds', 'seconds',
  'bytes_per_second', 'tokens_per_second', 'load_average',
] as const;
export type NodeCapabilityUnit = (typeof NODE_CAPABILITY_UNITS)[number];

export type NodeCapabilityTemporalClass = 'static' | 'dynamic';
export type NodeCapabilityValue = string | number | boolean | string[];

export interface NodeCapabilityEvidenceV1 {
  state: NodeCapabilityEvidenceState;
  source: NodeCapabilityEvidenceSource;
  observedAt: string;
  expiresAt: string;
  reasonCode?: string;
}

export interface NodeCapabilityFactV1 {
  /** Namespaced key, for example `cpu.logical_cores` or `worker.adapter.pi_worker`. */
  key: string;
  temporalClass: NodeCapabilityTemporalClass;
  value?: NodeCapabilityValue;
  unit?: NodeCapabilityUnit;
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
    if (factValue['temporalClass'] !== 'static' && factValue['temporalClass'] !== 'dynamic') return false;
    if (factValue['unit'] !== undefined && (typeof factValue['unit'] !== 'string' || !UNIT_SET.has(factValue['unit']))) return false;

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
    if ((state === 'unknown' || state === 'unsupported') && factValue['value'] !== undefined) return false;
    if (state !== 'unknown' && state !== 'unsupported'
      && (factValue['value'] === undefined || !isCapabilityValue(factValue['value']))) return false;
    if (factValue['value'] !== undefined && !isCapabilityValue(factValue['value'])) return false;
    if (typeof factValue['value'] === 'number' && factValue['unit'] === undefined) return false;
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
