/** Pure deterministic candidate matching for capability-aware placement. */
import {
  evaluateNodeCapabilityHardRequirements,
  evaluateNodeCapabilitySoftPreferences,
  validateNodeCapabilityRequirementSetV1,
  type NodeCapabilityHardRequirementEvaluationV1,
  type NodeCapabilityHardRequirementResultV1,
  type NodeCapabilityRequirementSetV1,
  type NodeCapabilitySoftPreferenceEvaluationV1,
} from './node-capability-requirements.js';
import { validateNodeCapabilitySnapshotV1 } from './node-capabilities.js';

export const MAX_NODE_CAPABILITY_MATCH_CANDIDATES = 100;
const SAFE_NODE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/;

export interface NodeCapabilityMatchCandidateV1 {
  nodeId: string;
  snapshot?: unknown;
  unavailableReasonCode?: string;
}

export interface NodeCapabilityMatchCandidateResultV1 {
  nodeId: string;
  status: 'eligible' | 'rejected';
  selectionRank?: number;
  reasonCodes: string[];
  hardRequirementEvaluation: NodeCapabilityHardRequirementEvaluationV1;
  hardRequirementFailures: NodeCapabilityHardRequirementResultV1[];
  unknownEvidence: NodeCapabilityHardRequirementResultV1[];
  softPreferenceEvaluation: NodeCapabilitySoftPreferenceEvaluationV1;
  softPreferenceScorePercent: number;
}

export interface NodeCapabilityMatchSelectionV1 {
  nodeId: string;
  scorePercent: number;
  reasonCodes: string[];
}

export interface NodeCapabilityMatchResultV1 {
  schemaVersion: 1;
  validationStatus: 'valid' | 'invalid';
  evaluatedAt: string;
  candidates: NodeCapabilityMatchCandidateResultV1[];
  eligibleNodeIds: string[];
  rejectedNodeIds: string[];
  selection: NodeCapabilityMatchSelectionV1 | null;
  reasonCode?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compareNodeId(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function invalidResult(now: number, reasonCode: string): NodeCapabilityMatchResultV1 {
  const safeNow = Number.isFinite(now) && Math.abs(now) <= 8.64e15 ? now : Date.now();
  return {
    schemaVersion: 1,
    validationStatus: 'invalid',
    evaluatedAt: new Date(safeNow).toISOString(),
    candidates: [],
    eligibleNodeIds: [],
    rejectedNodeIds: [],
    selection: null,
    reasonCode,
  };
}

function validCandidate(value: unknown): value is NodeCapabilityMatchCandidateV1 {
  if (!isRecord(value) || Object.keys(value).some((key) => !['nodeId', 'snapshot', 'unavailableReasonCode'].includes(key))) return false;
  if (typeof value['nodeId'] !== 'string' || !SAFE_NODE_ID.test(value['nodeId'])) return false;
  if (value['unavailableReasonCode'] !== undefined
    && (typeof value['unavailableReasonCode'] !== 'string' || !SAFE_REASON_CODE.test(value['unavailableReasonCode']))) return false;
  if (value['snapshot'] !== undefined && value['unavailableReasonCode'] !== undefined) return false;
  return true;
}

/**
 * Matches a bounded list of nodes. Hard requirements alone decide eligibility;
 * soft preferences only rank eligible nodes. Input order never affects the result.
 */
export function matchNodeCapabilityCandidates(
  candidateValues: unknown,
  requirementValue: unknown,
  now = Date.now(),
): NodeCapabilityMatchResultV1 {
  if (!Number.isFinite(now) || Math.abs(now) > 8.64e15) return invalidResult(now, 'evaluation_time_invalid');
  if (!validateNodeCapabilityRequirementSetV1(requirementValue)) return invalidResult(now, 'requirements_invalid');
  if (!Array.isArray(candidateValues) || candidateValues.length > MAX_NODE_CAPABILITY_MATCH_CANDIDATES) {
    return invalidResult(now, 'candidate_list_invalid');
  }
  if (!candidateValues.every(validCandidate)) return invalidResult(now, 'candidate_invalid');
  const candidates = candidateValues as NodeCapabilityMatchCandidateV1[];
  const ids = candidates.map((candidate) => candidate.nodeId);
  if (new Set(ids).size !== ids.length) return invalidResult(now, 'duplicate_candidate_node');

  const evaluated: NodeCapabilityMatchCandidateResultV1[] = [...candidates].sort((a, b) => compareNodeId(a.nodeId, b.nodeId)).map((candidate) => {
    const snapshotValid = candidate.snapshot !== undefined
      && validateNodeCapabilitySnapshotV1(candidate.snapshot)
      && candidate.snapshot.node.id === candidate.nodeId;
    const snapshotIdentityMismatch = candidate.snapshot !== undefined
      && validateNodeCapabilitySnapshotV1(candidate.snapshot)
      && candidate.snapshot.node.id !== candidate.nodeId;
    const safeSnapshot = snapshotValid ? candidate.snapshot : undefined;
    const hardEvaluation = evaluateNodeCapabilityHardRequirements(safeSnapshot, requirementValue, now);
    const softEvaluation = evaluateNodeCapabilitySoftPreferences(safeSnapshot, requirementValue, now);
    const failures = hardEvaluation.requirements.filter((item) => item.state !== 'satisfied');
    const unknownEvidence = failures.filter((item) => item.state === 'unknown');
    const reasonCodes: string[] = [];
    if (!snapshotValid) {
      reasonCodes.push(snapshotIdentityMismatch ? 'snapshot_node_mismatch' : (candidate.unavailableReasonCode ?? (candidate.snapshot === undefined ? 'snapshot_unavailable' : 'snapshot_invalid')));
    }
    if (hardEvaluation.unsatisfiedCount > 0) reasonCodes.push('hard_requirement_unsatisfied');
    if (hardEvaluation.unknownCount > 0) reasonCodes.push('hard_requirement_unknown');
    if (snapshotValid && hardEvaluation.eligible) {
      reasonCodes.push(hardEvaluation.totalRequirements === 0 ? 'no_hard_requirements' : 'hard_requirements_satisfied');
    }
    const eligible = snapshotValid && hardEvaluation.validationStatus === 'valid' && hardEvaluation.eligible;
    return {
      nodeId: candidate.nodeId,
      status: eligible ? 'eligible' as const : 'rejected' as const,
      reasonCodes: [...new Set(reasonCodes)],
      hardRequirementEvaluation: hardEvaluation,
      hardRequirementFailures: failures,
      unknownEvidence,
      softPreferenceEvaluation: softEvaluation,
      softPreferenceScorePercent: softEvaluation.scorePercent,
    };
  });

  const ranked = evaluated.filter((item) => item.status === 'eligible').sort((a, b) =>
    b.softPreferenceEvaluation.matchedWeight - a.softPreferenceEvaluation.matchedWeight || compareNodeId(a.nodeId, b.nodeId));
  ranked.forEach((item, index) => { item.selectionRank = index + 1; });
  const rejectedNodeIds = evaluated.filter((item) => item.status === 'rejected').map((item) => item.nodeId);
  const winner = ranked[0];
  let selection: NodeCapabilityMatchSelectionV1 | null = null;
  if (winner) {
    const tied = ranked.filter((item) => item.softPreferenceEvaluation.matchedWeight === winner.softPreferenceEvaluation.matchedWeight);
    const reasonCodes = ranked.length === 1
      ? ['only_eligible_candidate']
      : winner.softPreferenceEvaluation.totalWeight === 0
        ? ['node_id_tiebreak_no_soft_preferences']
        : tied.length > 1
          ? ['node_id_tiebreak_equal_soft_score']
          : ['highest_soft_preference_score'];
    selection = { nodeId: winner.nodeId, scorePercent: winner.softPreferenceScorePercent, reasonCodes };
  }
  return {
    schemaVersion: 1,
    validationStatus: 'valid',
    evaluatedAt: new Date(now).toISOString(),
    candidates: evaluated,
    eligibleNodeIds: ranked.map((item) => item.nodeId),
    rejectedNodeIds,
    selection,
    ...(!winner ? { reasonCode: candidates.length === 0 ? 'no_candidates' : 'no_eligible_candidate' } : {}),
  };
}

export type { NodeCapabilityRequirementSetV1 };
