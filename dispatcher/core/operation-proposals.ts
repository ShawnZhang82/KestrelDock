import type { ScalingRecommendation, ScalingRecommendationsResponse } from './scaling-recommendations.js';

export const OPERATION_PROPOSAL_SCHEMA_VERSION = 1 as const;
export const MAX_OPERATION_PROPOSALS = 100;
export const MAX_OPERATION_PROPOSAL_EVIDENCE_FACTS = 12;
export const OPERATION_PROPOSAL_TTL_MS = 5 * 60_000;
export const MAX_ROLE_CONCURRENCY_LIMIT = 64;
export const ROLE_CONCURRENCY_ROLLBACK_CODE = 'restore_previous_role_concurrency_override';

export type OperationProposalActionKind =
  | 'inspect_resource_pressure'
  | 'review_worker_capacity'
  | 'review_role_concurrency'
  | 'inspect_backend_health'
  | 'review_capability_gap'
  | 'set_role_concurrency_limit';
export type OperationProposalRiskLevel = 'low' | 'medium' | 'high';
export type OperationProposalEvidenceQuality = 'sufficient' | 'partial' | 'insufficient' | 'unknown';
export type OperationProposalSourceKind = 'scaling_recommendation' | 'operator_request';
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
  | 'ready_node_count'
  | 'current_concurrency_limit'
  | 'active_now'
  | 'resource_pressure_level';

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
  source:
    | {
        kind: 'scaling_recommendation';
        recommendationId: string;
        category: ScalingRecommendation['category'];
        severity: ScalingRecommendation['severity'];
      }
    | {
        kind: 'operator_request';
        requestId: string;
        category: 'role_concurrency';
        severity: 'low';
      };
  evidence: Array<{
    kind: 'scaling_observation' | 'runtime_scheduler_snapshot';
    referenceId: string;
    nodeId: string | null;
    observedAt: string;
    quality: OperationProposalEvidenceQuality;
    facts: OperationProposalEvidenceFact[];
  }>;
  action: {
    kind: OperationProposalActionKind;
    target: { nodeId: string | null; roleKey: string | null };
    parameters: {
      sampleCount: number;
      windowMs: number;
      targetLimit: number | null;
      previousLimit: number | null;
      previousOverride: number | null;
    };
  };
  risk: {
    level: OperationProposalRiskLevel;
    rationaleCode: string;
    requiresApprovalBeforeExecution: true;
  };
  reversibility: {
    classification: 'unknown' | 'reversible';
    rollbackAvailable: boolean;
    rollbackInstructionsCode: string | null;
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
const FACT_KEYS = new Set<OperationProposalEvidenceFactKey>([
  ...Object.values(FACT_KEY_MAP), 'current_concurrency_limit', 'active_now', 'resource_pressure_level',
]);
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
export function isValidOperationRoleKey(value: unknown): value is string {
  return typeof value === 'string' && ROLE_PATTERN.test(value) && !value.includes('..') && !value.includes('//') && !value.includes('/./');
}
function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO_PATTERN.test(value) && Number.isFinite(Date.parse(value));
}
function finiteBounded(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}
function mapFacts(evidence: ScalingRecommendation['evidence']): OperationProposalEvidenceFact[] {
  const facts: OperationProposalEvidenceFact[] = [];
  for (const [sourceKey, value] of Object.entries(evidence).slice(0, 32)) {
    const key = FACT_KEY_MAP[sourceKey];
    if (!key || facts.length >= MAX_OPERATION_PROPOSAL_EVIDENCE_FACTS) continue;
    if (key === 'role_key') {
      if (isValidOperationRoleKey(value)) facts.push({ key, value });
      continue;
    }
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1_000_000_000) {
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
  if (!isRecord(source)) return null;
  let sourceId: string;
  let category: ScalingRecommendation['category'];
  let severity: ScalingRecommendation['severity'];
  if (source.kind === 'scaling_recommendation') {
    if (!hasExactKeys(source, ['kind', 'recommendationId', 'category', 'severity'])
      || !validId(source.recommendationId)
      || !['resource_pressure', 'worker_capacity', 'role_concurrency', 'backend_health', 'capability_gap'].includes(String(source.category))
      || !['low', 'medium', 'high'].includes(String(source.severity))) return null;
    sourceId = source.recommendationId;
    category = source.category as ScalingRecommendation['category'];
    severity = source.severity as ScalingRecommendation['severity'];
  } else if (source.kind === 'operator_request') {
    if (!hasExactKeys(source, ['kind', 'requestId', 'category', 'severity'])
      || !validId(source.requestId) || source.category !== 'role_concurrency' || source.severity !== 'low') return null;
    sourceId = source.requestId;
    category = 'role_concurrency';
    severity = 'low';
  } else return null;

  if (!Array.isArray(value.evidence) || value.evidence.length !== 1) return null;
  const evidence = value.evidence[0];
  if (!isRecord(evidence) || !hasExactKeys(evidence, ['kind', 'referenceId', 'nodeId', 'observedAt', 'quality', 'facts'])
    || !['scaling_observation', 'runtime_scheduler_snapshot'].includes(String(evidence.kind))
    || !validId(evidence.referenceId) || (evidence.nodeId !== null && !validNodeId(evidence.nodeId))
    || !validTimestamp(evidence.observedAt)
    || !['sufficient', 'partial', 'insufficient', 'unknown'].includes(String(evidence.quality))
    || !Array.isArray(evidence.facts) || evidence.facts.length > MAX_OPERATION_PROPOSAL_EVIDENCE_FACTS) return null;
  const seenFacts = new Set<string>();
  for (const fact of evidence.facts) {
    if (!isRecord(fact) || !hasExactKeys(fact, ['key', 'value'])
      || typeof fact.key !== 'string' || !FACT_KEYS.has(fact.key as OperationProposalEvidenceFactKey)
      || seenFacts.has(fact.key)) return null;
    seenFacts.add(fact.key);
    if (fact.key === 'role_key') {
      if (!isValidOperationRoleKey(fact.value)) return null;
    } else if (fact.key === 'resource_pressure_level') {
      if (!['normal', 'warn', 'critical'].includes(String(fact.value))) return null;
    } else if (!finiteBounded(fact.value, 0, 1_000_000_000)) return null;
  }

  const action = value.action;
  if (!isRecord(action) || !hasExactKeys(action, ['kind', 'target', 'parameters'])
    || !['inspect_resource_pressure', 'review_worker_capacity', 'review_role_concurrency', 'inspect_backend_health', 'review_capability_gap', 'set_role_concurrency_limit'].includes(String(action.kind))) return null;
  if (!isRecord(action.target) || !hasExactKeys(action.target, ['nodeId', 'roleKey'])
    || (action.target.nodeId !== null && !validNodeId(action.target.nodeId))
    || (action.target.roleKey !== null && !isValidOperationRoleKey(action.target.roleKey))) return null;
  if (!isRecord(action.parameters) || !hasExactKeys(action.parameters, ['sampleCount', 'windowMs', 'targetLimit', 'previousLimit', 'previousOverride'])
    || !finiteBounded(action.parameters.sampleCount, 0, 10_000) || !Number.isSafeInteger(action.parameters.sampleCount)
    || !finiteBounded(action.parameters.windowMs, 0, 86_400_000) || !Number.isSafeInteger(action.parameters.windowMs)) return null;

  const roleTargetRequired = category === 'role_concurrency' || category === 'capability_gap';
  if (roleTargetRequired ? action.target.roleKey === null : action.target.roleKey !== null) return null;
  const isRoleConcurrencyMutation = action.kind === 'set_role_concurrency_limit';
  if ((source.kind === 'operator_request') !== isRoleConcurrencyMutation) return null;
  if (source.kind === 'operator_request' && (evidence.kind !== 'runtime_scheduler_snapshot' || evidence.quality !== 'sufficient'
    || action.target.nodeId === null || action.target.roleKey === null)) return null;
  if (source.kind === 'scaling_recommendation' && evidence.kind !== 'scaling_observation') return null;
  if (action.kind !== (isRoleConcurrencyMutation ? 'set_role_concurrency_limit' : ACTION_BY_CATEGORY[category])) return null;

  if (isRoleConcurrencyMutation) {
    if (action.parameters.sampleCount !== 0 || action.parameters.windowMs !== 0
      || category !== 'role_concurrency'
      || !finiteBounded(action.parameters.previousLimit, 1, MAX_ROLE_CONCURRENCY_LIMIT - 1)
      || !Number.isSafeInteger(action.parameters.previousLimit)
      || !finiteBounded(action.parameters.targetLimit, 2, MAX_ROLE_CONCURRENCY_LIMIT)
      || !Number.isSafeInteger(action.parameters.targetLimit)
      || action.parameters.targetLimit !== action.parameters.previousLimit + 1
      || (action.parameters.previousOverride !== null
        && (!finiteBounded(action.parameters.previousOverride, 1, MAX_ROLE_CONCURRENCY_LIMIT)
          || !Number.isSafeInteger(action.parameters.previousOverride)
          || action.parameters.previousOverride !== action.parameters.previousLimit))) return null;
  } else if (action.parameters.targetLimit !== null || action.parameters.previousLimit !== null
    || action.parameters.previousOverride !== null) return null;

  const risk = value.risk;
  const expectedRiskLevel: OperationProposalRiskLevel = source.kind === 'operator_request' ? 'low' : severity;
  if (!isRecord(risk) || !hasExactKeys(risk, ['level', 'rationaleCode', 'requiresApprovalBeforeExecution'])
    || risk.level !== expectedRiskLevel || risk.rationaleCode !== `risk_${category}_${expectedRiskLevel}`
    || risk.requiresApprovalBeforeExecution !== true) return null;
  const reversibility = value.reversibility;
  const expectedReversibility = isRoleConcurrencyMutation ? 'reversible' : 'unknown';
  const expectedRollback = isRoleConcurrencyMutation;
  const expectedRollbackCode = isRoleConcurrencyMutation ? ROLE_CONCURRENCY_ROLLBACK_CODE : null;
  if (!isRecord(reversibility) || !hasExactKeys(reversibility, ['classification', 'rollbackAvailable', 'rollbackInstructionsCode'])
    || reversibility.classification !== expectedReversibility || reversibility.rollbackAvailable !== expectedRollback
    || reversibility.rollbackInstructionsCode !== expectedRollbackCode) return null;
  const impact = value.expectedImpact;
  if (!isRecord(impact) || !hasExactKeys(impact, ['area', 'direction', 'magnitude', 'summaryCode'])
    || impact.area !== IMPACT_AREA_BY_CATEGORY[category]
    || impact.direction !== IMPACT_DIRECTION_BY_CATEGORY[category]
    || impact.magnitude !== expectedRiskLevel
    || impact.summaryCode !== `impact_${category}`) return null;

  if (value.id !== `proposal:${sourceId}` || evidence.referenceId !== sourceId
    || evidence.nodeId !== action.target.nodeId || evidence.observedAt !== value.generatedAt) return null;
  const roleFact = (evidence.facts as Array<Record<string, unknown>>).find((fact) => fact.key === 'role_key');
  if (roleTargetRequired && (!roleFact || roleFact.value !== action.target.roleKey)) return null;
  if (!roleTargetRequired && roleFact) return null;
  const sampleFact = (evidence.facts as Array<Record<string, unknown>>).find((fact) => fact.key === 'sample_count');
  if (sampleFact && action.parameters.sampleCount !== sampleFact.value) return null;
  if (isRoleConcurrencyMutation) {
    const currentLimitFact = (evidence.facts as Array<Record<string, unknown>>).find((fact) => fact.key === 'current_concurrency_limit');
    const activeFact = (evidence.facts as Array<Record<string, unknown>>).find((fact) => fact.key === 'active_now');
    const queuedFact = (evidence.facts as Array<Record<string, unknown>>).find((fact) => fact.key === 'queued_now');
    const pressureFact = (evidence.facts as Array<Record<string, unknown>>).find((fact) => fact.key === 'resource_pressure_level');
    if (currentLimitFact?.value !== action.parameters.previousLimit
      || typeof activeFact?.value !== 'number' || activeFact.value < action.parameters.previousLimit!
      || typeof queuedFact?.value !== 'number' || queuedFact.value < 1
      || pressureFact?.value !== 'normal') return null;
  }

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
      && isValidOperationRoleKey(roleValue) ? roleValue : null;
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
        parameters: { sampleCount: finiteBounded(sampleCount, 0, 10_000) ? Math.floor(sampleCount) : 0, windowMs: coverage && finiteBounded(coverage.window_ms, 0, 86_400_000) ? Math.floor(coverage.window_ms) : 0, targetLimit: null, previousLimit: null, previousOverride: null },
      },
      risk: { level: recommendation.severity, rationaleCode: `risk_${recommendation.category}_${recommendation.severity}`, requiresApprovalBeforeExecution: true },
      reversibility: { classification: 'unknown', rollbackAvailable: false, rollbackInstructionsCode: null },
      expectedImpact: { area: IMPACT_AREA_BY_CATEGORY[recommendation.category], direction: IMPACT_DIRECTION_BY_CATEGORY[recommendation.category], magnitude: recommendation.severity, summaryCode: `impact_${recommendation.category}` },
    };
    const validated = validateOperationProposalV1(candidate);
    if (validated) proposals.push(validated);
  }
  return proposals;
}

export function buildRoleConcurrencyChangeProposal(input: {
  requestId: string;
  nodeId: string;
  roleKey: string;
  generatedAt: string;
  currentLimit: number;
  currentOverride: number | null;
  active: number;
  queued: number;
}): OperationProposalV1 {
  const targetLimit = input.currentLimit + 1;
  if (!validId(input.requestId) || !validNodeId(input.nodeId) || !isValidOperationRoleKey(input.roleKey)
    || !validTimestamp(input.generatedAt) || !Number.isSafeInteger(input.currentLimit)
    || input.currentLimit < 1 || input.currentLimit >= MAX_ROLE_CONCURRENCY_LIMIT
    || (input.currentOverride !== null && input.currentOverride !== input.currentLimit)
    || !Number.isSafeInteger(input.active) || input.active < input.currentLimit
    || !Number.isSafeInteger(input.queued) || input.queued < 1) {
    throw new RangeError('Role concurrency change preconditions are invalid');
  }
  const candidate: OperationProposalV1 = {
    schemaVersion: 1,
    id: `proposal:${input.requestId}`,
    generatedAt: input.generatedAt,
    validUntil: new Date(Date.parse(input.generatedAt) + OPERATION_PROPOSAL_TTL_MS).toISOString(),
    status: 'proposed',
    executionAuthorization: 'none',
    source: { kind: 'operator_request', requestId: input.requestId, category: 'role_concurrency', severity: 'low' },
    evidence: [{
      kind: 'runtime_scheduler_snapshot', referenceId: input.requestId, nodeId: input.nodeId,
      observedAt: input.generatedAt, quality: 'sufficient', facts: [
        { key: 'role_key', value: input.roleKey },
        { key: 'current_concurrency_limit', value: input.currentLimit },
        { key: 'active_now', value: input.active },
        { key: 'queued_now', value: input.queued },
        { key: 'resource_pressure_level', value: 'normal' },
      ],
    }],
    action: {
      kind: 'set_role_concurrency_limit',
      target: { nodeId: input.nodeId, roleKey: input.roleKey },
      parameters: { sampleCount: 0, windowMs: 0, targetLimit, previousLimit: input.currentLimit, previousOverride: input.currentOverride },
    },
    risk: { level: 'low', rationaleCode: 'risk_role_concurrency_low', requiresApprovalBeforeExecution: true },
    reversibility: { classification: 'reversible', rollbackAvailable: true, rollbackInstructionsCode: ROLE_CONCURRENCY_ROLLBACK_CODE },
    expectedImpact: { area: 'throughput', direction: 'improve', magnitude: 'low', summaryCode: 'impact_role_concurrency' },
  };
  const validated = validateOperationProposalV1(candidate);
  if (!validated) throw new RangeError('Generated role concurrency proposal failed validation');
  return validated;
}

/**
 * P28.4 — Structured Advisory Proposals derived from P24/P25/P27 Fleet Readiness diagnostics.
 *
 * Security invariant: ONLY SHA-256-verified P24 `sync_workflow_tools` is eligible for
 * one-click automated execution (`autoExecutableViaP24: true`). Missing Roles, worker
 * credentials, binaries, Python environments, fonts, or offline nodes remain strictly
 * advisory (`advisoryOnly: true`) — never mutating Worker Role permissions remotely or
 * invoking remote `shell_exec` package installation.
 */
export type FleetReadinessAdvisoryActionKind =
  | 'sync_workflow_tools'
  | 'advisory_enable_role'
  | 'advisory_fix_worker_credentials'
  | 'advisory_install_host_dependency'
  | 'advisory_check_node_health';

export interface FleetReadinessAdvisoryProposalV1 {
  schemaVersion: 1;
  id: string;
  generatedAt: string;
  validUntil: string;
  status: 'proposed';
  source: {
    kind: 'fleet_readiness';
    workflowId: string;
    version: string;
  };
  action: {
    kind: FleetReadinessAdvisoryActionKind;
    targetNodeId: string;
    tools?: string[];
    missingRoles?: string[];
    workerIssues?: Array<{ worker: string; state: string; hint: string }>;
    missingBinaries?: string[];
    missingPythonEnvs?: string[];
    missingFonts?: boolean;
  };
  risk: {
    level: OperationProposalRiskLevel;
    advisoryOnly: boolean;
    autoExecutableViaP24: boolean;
    requiresApprovalBeforeExecution: true;
    rationaleCode: string;
  };
  summary: string;
}

export interface FleetReadinessNodeInput {
  nodeId: string;
  isLocal: boolean;
  online: boolean;
  syncableTools: string[];
  missingRoles: string[];
  workerIssues?: Array<{ worker: string; state: string; hint: string }>;
  missingBinaries: string[];
  missingPythonEnvs: string[];
  missingFonts: boolean;
}

export function buildFleetReadinessAdvisoryProposals(input: {
  workflowId: string;
  version: string;
  evaluatedAt: string;
  nodes: readonly FleetReadinessNodeInput[];
}): FleetReadinessAdvisoryProposalV1[] {
  const generatedAt = validTimestamp(input.evaluatedAt) ? input.evaluatedAt : new Date().toISOString();
  const validUntil = new Date(Date.parse(generatedAt) + OPERATION_PROPOSAL_TTL_MS).toISOString();
  const proposals: FleetReadinessAdvisoryProposalV1[] = [];

  for (const node of input.nodes) {
    if (!node.online) {
      proposals.push({
        schemaVersion: 1,
        id: `frp:${input.workflowId}:${node.nodeId}:offline`,
        generatedAt,
        validUntil,
        status: 'proposed',
        source: { kind: 'fleet_readiness', workflowId: input.workflowId, version: input.version },
        action: { kind: 'advisory_check_node_health', targetNodeId: node.nodeId },
        risk: {
          level: 'medium',
          advisoryOnly: true,
          autoExecutableViaP24: false,
          requiresApprovalBeforeExecution: true,
          rationaleCode: 'advisory_node_offline_probe_only',
        },
        summary: `Node '${node.nodeId}' is offline; verify connectivity and kdk serve health.`,
      });
      continue;
    }

    if (node.syncableTools.length > 0 && !node.isLocal) {
      proposals.push({
        schemaVersion: 1,
        id: `frp:${input.workflowId}:${node.nodeId}:sync_tools`,
        generatedAt,
        validUntil,
        status: 'proposed',
        source: { kind: 'fleet_readiness', workflowId: input.workflowId, version: input.version },
        action: {
          kind: 'sync_workflow_tools',
          targetNodeId: node.nodeId,
          tools: [...node.syncableTools],
        },
        risk: {
          level: 'low',
          advisoryOnly: false,
          autoExecutableViaP24: true,
          requiresApprovalBeforeExecution: true,
          rationaleCode: 'p24_sha256_verified_tool_sync',
        },
        summary: `Sync ${node.syncableTools.length} SHA-256 verified custom tool(s) to '${node.nodeId}': ${node.syncableTools.join(', ')}.`,
      });
    }

    if (node.missingRoles.length > 0) {
      proposals.push({
        schemaVersion: 1,
        id: `frp:${input.workflowId}:${node.nodeId}:missing_roles`,
        generatedAt,
        validUntil,
        status: 'proposed',
        source: { kind: 'fleet_readiness', workflowId: input.workflowId, version: input.version },
        action: {
          kind: 'advisory_enable_role',
          targetNodeId: node.nodeId,
          missingRoles: [...node.missingRoles],
        },
        risk: {
          level: 'high',
          advisoryOnly: true,
          autoExecutableViaP24: false,
          requiresApprovalBeforeExecution: true,
          rationaleCode: 'advisory_only_local_role_policy_locked',
        },
        summary: `Advisory only: enable/bind ready roles locally on '${node.nodeId}': ${node.missingRoles.join(', ')}. Remote role mutation is prohibited.`,
      });
    }

    if (node.workerIssues && node.workerIssues.length > 0) {
      proposals.push({
        schemaVersion: 1,
        id: `frp:${input.workflowId}:${node.nodeId}:worker_issues`,
        generatedAt,
        validUntil,
        status: 'proposed',
        source: { kind: 'fleet_readiness', workflowId: input.workflowId, version: input.version },
        action: {
          kind: 'advisory_fix_worker_credentials',
          targetNodeId: node.nodeId,
          workerIssues: node.workerIssues.map((w) => ({ ...w })),
        },
        risk: {
          level: 'medium',
          advisoryOnly: true,
          autoExecutableViaP24: false,
          requiresApprovalBeforeExecution: true,
          rationaleCode: 'advisory_only_node_owned_credentials',
        },
        summary: `Advisory only: resolve worker readiness/credentials locally on '${node.nodeId}' (${node.workerIssues.map((w) => `${w.worker}:${w.state}`).join(', ')}).`,
      });
    }

    if (node.missingBinaries.length > 0 || node.missingPythonEnvs.length > 0 || node.missingFonts) {
      proposals.push({
        schemaVersion: 1,
        id: `frp:${input.workflowId}:${node.nodeId}:host_deps`,
        generatedAt,
        validUntil,
        status: 'proposed',
        source: { kind: 'fleet_readiness', workflowId: input.workflowId, version: input.version },
        action: {
          kind: 'advisory_install_host_dependency',
          targetNodeId: node.nodeId,
          missingBinaries: [...node.missingBinaries],
          missingPythonEnvs: [...node.missingPythonEnvs],
          missingFonts: node.missingFonts,
        },
        risk: {
          level: 'high',
          advisoryOnly: true,
          autoExecutableViaP24: false,
          requiresApprovalBeforeExecution: true,
          rationaleCode: 'advisory_only_no_remote_shell_install',
        },
        summary: `Advisory only: install missing host dependencies out-of-band on '${node.nodeId}' (remote shell_exec installation is disabled per P26).`,
      });
    }
  }

  return proposals.slice(0, MAX_OPERATION_PROPOSALS);
}
