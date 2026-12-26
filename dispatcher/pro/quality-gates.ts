import crypto from 'node:crypto';
import type { RunAcceptanceDecisionV1 } from './result-verifier.js';

export const QUALITY_GATES_SCHEMA_VERSION = 1 as const;

export const HIGH_IMPACT_FLAGS = [
  'customer_visible',
  'paid',
  'irreversible',
  'high_impact',
] as const;
export type HighImpactFlag = (typeof HIGH_IMPACT_FLAGS)[number];

export type GateDimensionStatus =
  | 'passed'
  | 'failed'
  | 'unknown'
  | 'pending'
  | 'not_required';

export type QualityGateOutcome = 'passed' | 'failed' | 'needs_review';

export type QualityGateNextAction =
  | 'deliver'
  | 'rework'
  | 'await_approval'
  | 'escalate_human'
  | 'block_delivery';

export interface SemanticQualityEvaluationV1 {
  evaluatorAgentId: string;
  evaluatorRunId: string;
  score: number; // 0..100
  status: 'passed' | 'failed' | 'unknown';
  rationale: string;
  evaluatedAt: string;
}

export interface HumanApprovalRecordV1 {
  status: 'approved' | 'rejected' | 'pending';
  approverId?: string;
  policyId: string;
  note?: string;
  decidedAt?: string;
}

export interface QualityGatePolicyV1 {
  gateId: string;
  requireTechnicalValidity: boolean;
  requireContentQuality: boolean;
  minContentQualityScore?: number; // 0..100
  impactFlags: readonly HighImpactFlag[];
  requireHumanApproval?: boolean;
  maxReworkIterations: number;
  escalateOnReworkExhausted: boolean;
}

export interface QualityGateEvaluationInputV1 {
  workflowId: string;
  runId: string;
  stageId: string;
  policy: QualityGatePolicyV1;
  technicalDecision?: RunAcceptanceDecisionV1 | null;
  semanticEvaluation?: SemanticQualityEvaluationV1 | null;
  humanApproval?: HumanApprovalRecordV1 | null;
  reworkIterationsUsed: number;
  nowIso?: string;
}

export interface QualityGateEvaluationResultV1 {
  readonly schemaVersion: typeof QUALITY_GATES_SCHEMA_VERSION;
  readonly gateId: string;
  readonly workflowId: string;
  readonly runId: string;
  readonly stageId: string;
  readonly outcome: QualityGateOutcome;
  readonly canDeliverFinalOutput: boolean;
  readonly nextAction: QualityGateNextAction;
  readonly dimensions: Readonly<{
    technicalValidity: GateDimensionStatus;
    contentQuality: GateDimensionStatus;
    humanApproval: GateDimensionStatus;
  }>;
  readonly blockingReasons: readonly string[];
  readonly reworkIterationsUsed: number;
  readonly maxReworkIterations: number;
  readonly evaluatedAt: string;
  readonly gateDecisionHash: string;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

export function evaluateQualityGate(
  input: QualityGateEvaluationInputV1,
): QualityGateEvaluationResultV1 {
  const evaluatedAt = input.nowIso ?? new Date().toISOString();
  const blockingReasons: string[] = [];

  // 1. Technical Validity (deterministic contract verification via P14.5)
  let technicalValidity: GateDimensionStatus;
  if (!input.policy.requireTechnicalValidity) {
    technicalValidity = 'not_required';
  } else if (!input.technicalDecision) {
    technicalValidity = 'unknown';
    blockingReasons.push('technical_validity_unknown');
  } else if (input.technicalDecision.accepted) {
    technicalValidity = 'passed';
  } else {
    technicalValidity = 'failed';
    blockingReasons.push(
      `technical_validity_failed:${(Array.isArray(input.technicalDecision.failedChecks) ? input.technicalDecision.failedChecks : []).join(',') || 'rejected'}`,
    );
  }

  // 2. Content Quality (semantic evaluator Agent + score threshold)
  let contentQuality: GateDimensionStatus;
  if (!input.policy.requireContentQuality) {
    contentQuality = 'not_required';
  } else if (!input.semanticEvaluation) {
    contentQuality = 'unknown';
    blockingReasons.push('content_quality_unknown');
  } else if (input.semanticEvaluation.status === 'unknown') {
    contentQuality = 'unknown';
    blockingReasons.push('content_quality_uncertain');
  } else {
    const threshold = input.policy.minContentQualityScore ?? 80;
    const scoreValid =
      Number.isFinite(input.semanticEvaluation.score) &&
      input.semanticEvaluation.score >= 0 &&
      input.semanticEvaluation.score <= 100;
    if (
      input.semanticEvaluation.status === 'passed' &&
      scoreValid &&
      input.semanticEvaluation.score >= threshold
    ) {
      contentQuality = 'passed';
    } else {
      contentQuality = 'failed';
      blockingReasons.push(
        `content_quality_below_threshold:${input.semanticEvaluation.score}<${threshold}`,
      );
    }
  }

  // 3. Human Approval (mandatory whenever requireHumanApproval or any high-impact flag is set)
  const approvalMandatory =
    input.policy.requireHumanApproval === true || input.policy.impactFlags.length > 0;
  let humanApproval: GateDimensionStatus;
  if (!approvalMandatory) {
    humanApproval = 'not_required';
  } else if (!input.humanApproval || input.humanApproval.status === 'pending') {
    humanApproval = 'pending';
    blockingReasons.push(
      `human_approval_pending:${input.policy.impactFlags.join(',') || 'policy'}`,
    );
  } else if (input.humanApproval.status === 'approved') {
    humanApproval = 'passed';
  } else {
    humanApproval = 'failed';
    blockingReasons.push('human_approval_rejected');
  }

  // Aggregate outcome & fail-closed final delivery check
  const anyFailed =
    technicalValidity === 'failed' ||
    contentQuality === 'failed' ||
    humanApproval === 'failed';
  const anyUnknownOrPending =
    technicalValidity === 'unknown' ||
    contentQuality === 'unknown' ||
    humanApproval === 'pending';

  const canDeliverFinalOutput = !anyFailed && !anyUnknownOrPending;

  let outcome: QualityGateOutcome;
  let nextAction: QualityGateNextAction;

  if (canDeliverFinalOutput) {
    outcome = 'passed';
    nextAction = 'deliver';
  } else if (humanApproval === 'failed') {
    outcome = 'failed';
    nextAction = 'block_delivery';
  } else if (technicalValidity === 'failed' || contentQuality === 'failed') {
    if (input.reworkIterationsUsed < input.policy.maxReworkIterations) {
      outcome = 'failed';
      nextAction = 'rework';
    } else if (input.policy.escalateOnReworkExhausted) {
      outcome = 'needs_review';
      nextAction = 'escalate_human';
    } else {
      outcome = 'failed';
      nextAction = 'block_delivery';
    }
  } else if (technicalValidity === 'unknown' || contentQuality === 'unknown') {
    outcome = 'needs_review';
    nextAction = input.policy.escalateOnReworkExhausted ? 'escalate_human' : 'block_delivery';
  } else {
    // Only human approval pending while technical + content quality passed
    outcome = 'needs_review';
    nextAction = 'await_approval';
  }

  const base = {
    schemaVersion: QUALITY_GATES_SCHEMA_VERSION,
    gateId: input.policy.gateId,
    workflowId: input.workflowId,
    runId: input.runId,
    stageId: input.stageId,
    outcome,
    canDeliverFinalOutput,
    nextAction,
    dimensions: Object.freeze({
      technicalValidity,
      contentQuality,
      humanApproval,
    }),
    blockingReasons: Object.freeze([...blockingReasons]),
    reworkIterationsUsed: input.reworkIterationsUsed,
    maxReworkIterations: input.policy.maxReworkIterations,
    evaluatedAt,
  };

  const gateDecisionHash = crypto
    .createHash('sha256')
    .update(stableStringify(base))
    .digest('hex');

  return Object.freeze({
    ...base,
    gateDecisionHash,
  });
}
