/** Safe response contracts for read-only local and federated capability queries. */
import {
  isNodeCapabilitySnapshotFresh,
  isNodeCapabilityFactFresh,
  validateNodeCapabilitySnapshotV1,
  type NodeCapabilitySnapshotV1,
} from './node-capabilities.js';

export type NodeCapabilitySnapshotCompatibility =
  | 'native_v1'
  | 'legacy_federation_info'
  | 'invalid_snapshot_legacy_fallback'
  | 'unavailable';
export type NodeCapabilitySnapshotFreshnessState = 'fresh' | 'partial' | 'stale' | 'unknown';

export interface NodeCapabilitySnapshotFreshnessV1 {
  state: NodeCapabilitySnapshotFreshnessState;
  evaluatedAt: string;
  totalFacts: number;
  freshFacts: number;
  staleFacts: number;
  unknownFacts: number;
}

export interface NodeCapabilitySnapshotQueryV1 {
  schemaVersion: 1;
  sourceNodeId: string;
  sourceMode: 'local' | 'federated';
  status: 'available' | 'unavailable';
  compatibility: NodeCapabilitySnapshotCompatibility;
  checkedAt: string;
  freshness: NodeCapabilitySnapshotFreshnessV1;
  snapshot?: NodeCapabilitySnapshotV1;
  reasonCode?: string;
}

export interface FederatedNodeCapabilitySnapshotListV1 {
  schemaVersion: 1;
  checkedAt: string;
  totalEnabledNodes: number;
  returnedNodes: number;
  truncated: boolean;
  items: NodeCapabilitySnapshotQueryV1[];
}

export const DEFAULT_FEDERATED_CAPABILITY_NODE_LIMIT = 25;
export const MAX_FEDERATED_CAPABILITY_NODE_LIMIT = 25;
export const FEDERATED_CAPABILITY_PROBE_CONCURRENCY = 5;

export function summarizeNodeCapabilitySnapshotFreshness(
  snapshot: unknown,
  now = Date.now(),
): NodeCapabilitySnapshotFreshnessV1 {
  const evaluatedAt = new Date(Number.isFinite(now) ? now : Date.now()).toISOString();
  if (!Number.isFinite(now) || !validateNodeCapabilitySnapshotV1(snapshot)) {
    return { state: 'unknown', evaluatedAt, totalFacts: 0, freshFacts: 0, staleFacts: 0, unknownFacts: 0 };
  }

  let freshFacts = 0;
  let staleFacts = 0;
  let unknownFacts = 0;
  for (const fact of snapshot.capabilities) {
    if (fact.evidence.state === 'unknown' || fact.evidence.state === 'unsupported') {
      unknownFacts += 1;
    } else if (isNodeCapabilityFactFresh(snapshot, fact.key, now)) {
      freshFacts += 1;
    } else {
      staleFacts += 1;
    }
  }

  const envelopeFresh = isNodeCapabilitySnapshotFresh(snapshot, now);
  let state: NodeCapabilitySnapshotFreshnessState;
  if (!envelopeFresh || (snapshot.capabilities.length > 0 && staleFacts === snapshot.capabilities.length)) {
    state = 'stale';
  } else if (snapshot.capabilities.length === 0 || (freshFacts === 0 && staleFacts === 0)) {
    state = 'unknown';
  } else if (staleFacts > 0 || unknownFacts > 0) {
    state = 'partial';
  } else {
    state = 'fresh';
  }

  return { state, evaluatedAt, totalFacts: snapshot.capabilities.length, freshFacts, staleFacts, unknownFacts };
}

export function buildNodeCapabilitySnapshotQueryResult(input: {
  sourceNodeId: string;
  sourceMode: 'local' | 'federated';
  compatibility: NodeCapabilitySnapshotCompatibility;
  checkedAt?: string;
  snapshot?: NodeCapabilitySnapshotV1;
  reasonCode?: string;
  now?: number;
}): NodeCapabilitySnapshotQueryV1 {
  const checkedAt = input.checkedAt ?? new Date().toISOString();
  const snapshotValid = input.snapshot !== undefined && validateNodeCapabilitySnapshotV1(input.snapshot)
    && input.snapshot.node.id === input.sourceNodeId;
  const snapshot = snapshotValid ? input.snapshot : undefined;
  return {
    schemaVersion: 1,
    sourceNodeId: input.sourceNodeId,
    sourceMode: input.sourceMode,
    status: snapshot ? 'available' : 'unavailable',
    compatibility: snapshot ? input.compatibility : 'unavailable',
    checkedAt,
    freshness: summarizeNodeCapabilitySnapshotFreshness(snapshot, input.now),
    ...(snapshot ? { snapshot } : {}),
    ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
  };
}
