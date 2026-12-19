import { createHash } from 'node:crypto';
import { validateOperationProposalV1, type OperationProposalV1 } from './operation-proposals.js';

export const OPERATION_PROPOSAL_POLICY_VERSION = '1.0.0';
export type OperationProposalPolicyDecision = 'blocked' | 'approval_required' | 'eligible';
export type OperationProposalPolicyReason =
  | 'invalid_proposal'
  | 'proposal_expired'
  | 'high_risk'
  | 'evidence_uncertain'
  | 'reversibility_unknown'
  | 'explicit_approval_required';

export interface OperationProposalPolicyEvaluationV1 {
  schemaVersion: 1;
  policyVersion: typeof OPERATION_PROPOSAL_POLICY_VERSION;
  proposalId: string | null;
  fingerprint: string | null;
  evaluatedAt: string;
  decision: OperationProposalPolicyDecision;
  reasons: OperationProposalPolicyReason[];
  executionAllowed: false;
}

export function fingerprintOperationProposal(value: unknown): string | null {
  const proposal = validateOperationProposalV1(value);
  if (!proposal) return null;
  return createHash('sha256').update(JSON.stringify(proposal), 'utf8').digest('hex');
}

export function evaluateOperationProposalPolicy(
  value: unknown,
  now: Date = new Date(),
): OperationProposalPolicyEvaluationV1 {
  const validNow = Number.isFinite(now.getTime());
  const evaluatedAt = validNow ? now.toISOString() : new Date(0).toISOString();
  const proposal = validateOperationProposalV1(value);
  if (!proposal) {
    return {
      schemaVersion: 1,
      policyVersion: OPERATION_PROPOSAL_POLICY_VERSION,
      proposalId: null,
      fingerprint: null,
      evaluatedAt,
      decision: 'blocked',
      reasons: ['invalid_proposal'],
      executionAllowed: false,
    };
  }
  const fingerprint = fingerprintOperationProposal(proposal);
  const base = {
    schemaVersion: 1 as const,
    policyVersion: OPERATION_PROPOSAL_POLICY_VERSION as typeof OPERATION_PROPOSAL_POLICY_VERSION,
    proposalId: proposal.id,
    fingerprint,
    evaluatedAt,
    executionAllowed: false as const,
  };
  if (!validNow || Date.parse(proposal.validUntil) <= now.getTime()) {
    return { ...base, decision: 'blocked', reasons: ['proposal_expired'] };
  }

  const reasons: OperationProposalPolicyReason[] = [];
  if (proposal.risk.level === 'high') reasons.push('high_risk');
  if (proposal.evidence.length === 0 || proposal.evidence.some((evidence) => evidence.quality !== 'sufficient')) {
    reasons.push('evidence_uncertain');
  }
  if (proposal.reversibility.classification === 'unknown' || !proposal.reversibility.rollbackAvailable) {
    reasons.push('reversibility_unknown');
  }
  if (proposal.risk.requiresApprovalBeforeExecution) reasons.push('explicit_approval_required');
  return {
    ...base,
    decision: reasons.length > 0 ? 'approval_required' : 'eligible',
    reasons,
  };
}

export function isCurrentOperationProposal(value: unknown, now: Date = new Date()): value is OperationProposalV1 {
  const proposal = validateOperationProposalV1(value);
  return !!proposal && Number.isFinite(now.getTime()) && Date.parse(proposal.validUntil) > now.getTime();
}
