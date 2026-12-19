import type { ScalingRecommendation, ScalingRecommendationsResponse } from './scaling-recommendations.js';

export const OPERATION_PROPOSAL_SCHEMA_VERSION = 1 as const;
export const MAX_OPERATION_PROPOSALS = 100;
export const MAX_OPERATION_PROPOSAL_EVIDENCE_FACTS = 12;
export const OPERATION_PROPOSAL_TTL_MS = 5 * 60_000;

export type OperationProposalActionKind =
  | 'inspect_resource_pressure'
  | 'review_worker_capacity'
  | 'review_role_concurrency'
  | 'inspect_backend_health'
  | 'review_capability_gap';
export type OperationProposalRiskLevel = 'low' | 'medium' | 'high';
export type OperationProposalEvidenceQuality = 'sufficient' | 'partial' | 'insufficient' | 'unknown';
export type OperationProposalEvidenceFactKey =
  | 'sample_count'
  | 'congested_sample_count'
  | 'resource_pressure_sample_count'
  | 'average_queued'
  | 'model_slot_limit'
  | 'tool_slot_limit'
  | 'role_key'
  | 'concurrency_limit'
  | 'queued_now'
  | 'unavailable_sample_count'
  | 'known_node_count'
  | 'ready_node_count';

export interface OperationProposalEvidenceFact {
  key: OperationProposalEvidenceFactKey;
  value: string | number;
}

export interface OperationProposalV1 {
  schemaVersion: 1;
  id: string;
  generatedAt: string;
  validUntil: string;
  status: 'proposed';
  executionAuthorization: 'none';
  source: {
    kind: 'scaling_recommendation';
    recommendationId: string;
    category: ScalingRecommendation['category'];
    severity: ScalingRecommendation['severity'];
  };
  evidence: Array<{
    kind: 'scaling_observation';
    referenceId: string;
    nodeId: string | null;
    observedAt: string;
    quality: OperationProposalEvidenceQuality;
    facts: OperationProposalEvidenceFact[];
  }>;
  action: {
    kind: OperationProposalActionKind;
    target: { nodeId: string | null; roleKey: string | null };
    parameters: { sampleCount: number; windowMs: number };
  };
  risk: {
    level: OperationProposalRiskLevel;
    rationaleCode: string;
    requiresApprovalBeforeExecution: true;
  };
  reversibility: {
    classification: 'unknown';
    rollbackAvailable: false;
    rollbackInstructionsCode: null;
  };
  expectedImpact: {
    area: 'throughput' | 'stability' | 'availability' | 'capability_coverage';
    direction: 'improve' | 'reduce_contention' | 'restore_availability' | 'unknown';
    magnitude: OperationProposalRiskLevel;
    summaryCode: string;
  };
}

const ACTION_BY_CATEGORY: Record<ScalingRecommendation['category'], OperationProposalActionKind> = {
  resource_pressure: 'inspect_resource_pressure',
  worker_capacity: 'review_worker_capacity',
  role_concurrency: 'review_role_concurrency',
  backend_health: 'inspect_backend_health',
  capability_gap: 'review_capability_gap',
};
const IMPACT_AREA_BY_CATEGORY: Record<ScalingRecommendation['category'], OperationProposalV1['expectedImpact']['area']> = {
  resource_pressure: 'stability',
  worker_capacity: 'throughput',
  role_concurrency: 'throughput',
  backend_health: 'availability',
  capability_gap: 'capability_coverage',
};
const IMPACT_DIRECTION_BY_CATEGORY: Record<ScalingRecommendation['category'], OperationProposalV1['expectedImpact']['direction']> = {
  resource_pressure: 'reduce_contention',
  worker_capacity: 'improve',
  role_concurrency: 'improve',
  backend_health: 'restore_availability',
  capability_gap: 'improve',
};
const FACT_KEY_MAP: Readonly<Record<string, OperationProposalEvidenceFactKey>> = {
  samples: 'sample_count',
  congested_samples: 'congested_sample_count',
  resource_pressure_samples: 'resource_pressure_sample_count',
  average_queued: 'average_queued',
  model_slot_limit: 'model_slot_limit',
  tool_slot_limit: 'tool_slot_limit',
  role: 'role_key',
  concurrency_limit: 'concurrency_limit',
  queued_now: 'queued_now',
  unavailable_samples: 'unavailable_sample_count',
  known_nodes: 'known_node_count',
  ready_nodes: 'ready_node_count',
};
const FACT_KEYS = new Set<OperationProposalEvidenceFactKey>(Object.values(FACT_KEY_MAP));
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,191}$/;
const NODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ROLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}
function validId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value) && !value.includes('..') && !value.includes('//') && !value.includes('/./');
}
function validNodeId(value: unknown): value is string {
  return typeof value === 'string' && NODE_ID_PATTERN.test(value);
}
function validRoleKey(value: unknown): value is string {
  return typeof value === 'string' && ROLE_PATTERN.test(value) && !value.includes('..') && !value.includes('//') && !value.includes('/./');
}
function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO_PATTERN.test(value) && Number.isFinite(Date.parse(value));
}
function finiteBounded(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}
function riskLevel(severity: ScalingRecommendation['severity']): OperationProposalRiskLevel {
  return severity;
}
function mapFacts(evidence: ScalingRecommendation['evidence']): OperationProposalEvidenceFact[] {
  const facts: OperationProposalEvidenceFact[] = [];
  for (const [sourceKey, value] of Object.entries(evidence).slice(0, 32)) {
    const key = FACT_KEY_MAP[sourceKey];
    if (!key || facts.length >= MAX_OPERATION_PROPOSAL_EVIDENCE_FACTS) continue;
    if (key === 'role_key') {
      if (validRoleKey(value)) facts.push({ key, value });
      continue;
    }
    if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1_000_000_000) {
      facts.push({ key, value });
    }
  }
  return facts;
}

export function validateOperationProposalV1(value: unknown): OperationProposalV1 | null {
  if (!isRecord(value) || !hasExactKeys(value, [
    'schemaVersion', 'id', 'generatedAt', 'validUntil', 'status', 'executionAuthorization',
    'source', 'evidence', 'action', 'risk', 'reversibility', 'expectedImpact',
  ])) return null;
  if (value.schemaVersion !== 1 || !validId(value.id) || !validTimestamp(value.generatedAt)
    || !validTimestamp(value.validUntil) || Date.parse(value.validUntil) <= Date.parse(value.generatedAt)
    || Date.parse(value.validUntil) - Date.parse(value.generatedAt) > 15 * 60_000
    || value.status !== 'proposed' || value.executionAuthorization !== 'none') return null;

  const source = value.source;
  if (!isRecord(source) || !hasExactKeys(source, ['kind', 'recommendationId', 'category', 'severity'])
    || source.kind !== 'scaling_recommendation' || !validId(source.recommendationId)
    || !['resource_pressure', 'worker_capacity', 'role_concurrency', 'backend_health', 'capability_gap'].includes(String(source.category))
    || !['low', 'medium', 'high'].includes(String(source.severity))) return null;

  const category = source.category as ScalingRecommendation['category'];
  const severity = source.severity as ScalingRecommendation['severity'];

  if (!Array.isArray(value.evidence) || value.evidence.length < 1 || value.evidence.length > 20) return null;
  for (const item of value.evidence) {
    if (!isRecord(item) || !hasExactKeys(item, ['kind', 'referenceId', 'nodeId', 'observedAt', 'quality', 'facts'])
      || item.kind !== 'scaling_observation' || !validId(item.referenceId)
      || (item.nodeId !== null && !validNodeId(item.nodeId)) || !validTimestamp(item.observedAt)
      || !['sufficient', 'partial', 'insufficient', 'unknown'].includes(String(item.quality))
      || !Array.isArray(item.facts) || item.facts.length > MAX_OPERATION_PROPOSAL_EVIDENCE_FACTS) return null;
    const seenFacts = new Set<string>();
    for (const fact of item.facts) {
      if (!isRecord(fact) || !hasExactKeys(fact, ['key', 'value'])
        || typeof fact.key !== 'string' || !FACT_KEYS.has(fact.key as OperationProposalEvidenceFactKey)
        || seenFacts.has(fact.key)) return null;
      seenFacts.add(fact.key);
      if (fact.key === 'role_key') {
        if (!validRoleKey(fact.value)) return null;
      } else if (!finiteBounded(fact.value, 0, 1_000_000_000)) return null;
    }
  }

  const action = value.action;
  if (!isRecord(action) || !hasExactKeys(action, ['kind', 'target', 'parameters'])
    || !['inspect_resource_pressure', 'review_worker_capacity', 'review_role_concurrency', 'inspect_backend_health', 'review_capability_gap'].includes(String(action.kind))) return null;
  if (!isRecord(action.target) || !hasExactKeys(action.target, ['nodeId', 'roleKey'])
    || (action.target.nodeId !== null && !validNodeId(action.target.nodeId))
    || (action.target.roleKey !== null && !validRoleKey(action.target.roleKey))) return null;
  const roleTargetRequired = category === 'role_concurrency' || category === 'capability_gap';
  if (roleTargetRequired ? action.target.roleKey === null : action.target.roleKey !== null) return null;
  if (!isRecord(action.parameters) || !hasExactKeys(action.parameters, ['sampleCount', 'windowMs'])
    || !finiteBounded(action.parameters.sampleCount, 0, 10_000) || !Number.isSafeInteger(action.parameters.sampleCount)
    || !finiteBounded(action.parameters.windowMs, 0, 86_400_000) || !Number.isSafeInteger(action.parameters.windowMs)) return null;

  const risk = value.risk;
  if (!isRecord(risk) || !hasExactKeys(risk, ['level', 'rationaleCode', 'requiresApprovalBeforeExecution'])
    || !['low', 'medium', 'high'].includes(String(risk.level)) || !validId(risk.rationaleCode)
    || risk.requiresApprovalBeforeExecution !== true) return null;
  const reversibility = value.reversibility;
  if (!isRecord(reversibility) || !hasExactKeys(reversibility, ['classification', 'rollbackAvailable', 'rollbackInstructionsCode'])
    || reversibility.classification !== 'unknown' || reversibility.rollbackAvailable !== false
    || reversibility.rollbackInstructionsCode !== null) return null;
  const impact = value.expectedImpact;
  if (!isRecord(impact) || !hasExactKeys(impact, ['area', 'direction', 'magnitude', 'summaryCode'])
    || !['throughput', 'stability', 'availability', 'capability_coverage'].includes(String(impact.area))
    || !['improve', 'reduce_contention', 'restore_availability', 'unknown'].includes(String(impact.direction))
    || !['low', 'medium', 'high'].includes(String(impact.magnitude)) || !validId(impact.summaryCode)) return null;

  const evidence = value.evidence[0] as Record<string, unknown>;
  const actionTarget = action.target as Record<string, unknown>;
  const actionParameters = action.parameters as Record<string, unknown>;
  const riskValue = risk as Record<string, unknown>;
  const impactValue = impact as Record<string, unknown>;
  if (value.id !== `proposal:${source.recommendationId}`
    || value.evidence.length !== 1
    || evidence.referenceId !== source.recommendationId
    || evidence.nodeId !== actionTarget.nodeId
    || evidence.observedAt !== value.generatedAt
    || action.kind !== ACTION_BY_CATEGORY[category]
    || (roleTargetRequired ? actionTarget.roleKey === null : actionTarget.roleKey !== null)
    || riskValue.level !== severity
    || riskValue.rationaleCode !== `risk_${category}_${severity}`
    || impactValue.area !== IMPACT_AREA_BY_CATEGORY[category]
    || impactValue.direction !== IMPACT_DIRECTION_BY_CATEGORY[category]
    || impactValue.magnitude !== severity
    || impactValue.summaryCode !== `impact_${category}`) return null;
  const roleFact = (evidence.facts as Array<Record<string, unknown>>).find((fact) => fact.key === 'role_key');
  if (roleTargetRequired && (!roleFact || roleFact.value !== actionTarget.roleKey)) return null;
  if (!roleTargetRequired && roleFact) return null;
  const sampleFact = (evidence.facts as Array<Record<string, unknown>>).find((fact) => fact.key === 'sample_count');
  if (sampleFact && actionParameters.sampleCount !== sampleFact.value) return null;

  return value as unknown as OperationProposalV1;
}

export function buildOperationProposals(response: ScalingRecommendationsResponse): OperationProposalV1[] {
  const generatedAt = response.generated_at;
  if (!validTimestamp(generatedAt)) return [];
  const coverageByNode = new Map(response.coverage.nodes.map((entry) => [entry.node_id, entry]));
  const proposals: OperationProposalV1[] = [];
  for (const recommendation of response.recommendations.slice(0, MAX_OPERATION_PROPOSALS)) {
    const coverage = recommendation.node_id ? coverageByNode.get(recommendation.node_id) : undefined;
    const roleValue = recommendation.evidence['role'];
    const roleKey = (recommendation.category === 'role_concurrency' || recommendation.category === 'capability_gap')
      && validRoleKey(roleValue) ? roleValue : null;
    const sampleCount = recommendation.evidence['samples'];
    const candidate: OperationProposalV1 = {
      schemaVersion: OPERATION_PROPOSAL_SCHEMA_VERSION,
      id: `proposal:${recommendation.id}`,
      generatedAt,
      validUntil: new Date(Date.parse(generatedAt) + OPERATION_PROPOSAL_TTL_MS).toISOString(),
      status: 'proposed',
      executionAuthorization: 'none',
      source: {
        kind: 'scaling_recommendation',
        recommendationId: recommendation.id,
        category: recommendation.category,
        severity: recommendation.severity,
      },
      evidence: [{
        kind: 'scaling_observation',
        referenceId: recommendation.id,
        nodeId: recommendation.node_id,
        observedAt: generatedAt,
        quality: coverage?.quality ?? 'unknown',
        facts: mapFacts(recommendation.evidence),
      }],
      action: {
        kind: ACTION_BY_CATEGORY[recommendation.category],
        target: { nodeId: recommendation.node_id, roleKey },
        parameters: {
          sampleCount: finiteBounded(sampleCount, 0, 10_000) ? Math.floor(sampleCount) : 0,
          windowMs: coverage && finiteBounded(coverage.window_ms, 0, 86_400_000) ? Math.floor(coverage.window_ms) : 0,
        },
      },
      risk: {
        level: riskLevel(recommendation.severity),
        rationaleCode: `risk_${recommendation.category}_${recommendation.severity}`,
        requiresApprovalBeforeExecution: true,
      },
      reversibility: {
        classification: 'unknown',
        rollbackAvailable: false,
        rollbackInstructionsCode: null,
      },
      expectedImpact: {
        area: IMPACT_AREA_BY_CATEGORY[recommendation.category],
        direction: IMPACT_DIRECTION_BY_CATEGORY[recommendation.category],
        magnitude: recommendation.severity,
        summaryCode: `impact_${recommendation.category}`,
      },
    };
    const validated = validateOperationProposalV1(candidate);
    if (validated) proposals.push(validated);
  }
  return proposals;
}
