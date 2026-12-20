import crypto from 'node:crypto';
import type { TaskContractV1 } from './task-contract.js';

export const RESULT_VERIFICATION_SCHEMA_VERSION = 1 as const;

export const EXECUTION_ERROR_CATEGORIES = [
  'tool_error',
  'model_error',
  'policy_denial',
  'timeout',
  'incomplete_output',
  'uncertain_side_effect',
  'verification_failed',
  'budget_exhausted',
] as const;
export type ExecutionErrorCategory = (typeof EXECUTION_ERROR_CATEGORIES)[number];

export const RECOVERY_ACTIONS = [
  'none',
  'retry_same_agent',
  'route_alternate_agent',
  'escalate_human',
  'fail_closed',
] as const;
export type RecoveryAction = (typeof RECOVERY_ACTIONS)[number];

export interface ResultArtifactSummaryV1 {
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
}

export interface TaskResultCandidateV1 {
  runId: string;
  producerAgentId?: string;
  agentDeclaredSuccess: boolean;
  summary?: string;
  structuredOutput?: Record<string, unknown>;
  artifacts?: ResultArtifactSummaryV1[];
  outputBytes?: number;
  hasUncertainSideEffect?: boolean;
  sideEffectDetails?: string;
  errorSignal?: ExecutionFailureSignalV1;
}

export interface ExecutionFailureSignalV1 {
  code?: string;
  message?: string;
  source?: 'tool' | 'model' | 'policy' | 'runtime' | 'verifier';
  timedOut?: boolean;
  policyDenied?: boolean;
  incompleteOutput?: boolean;
  budgetExhausted?: boolean;
  uncertainSideEffect?: boolean;
  retryableHint?: boolean;
}

export interface ClassifiedExecutionErrorV1 {
  category: ExecutionErrorCategory;
  reasonCode: string;
  summary: string;
  retryable: boolean;
  alternateAgentEligible: boolean;
  requiresHumanEscalation: boolean;
}

export type DeterministicValidatorSpecV1 =
  | {
      id: string;
      kind: 'non_empty_output';
      criterion?: string;
      required?: boolean;
    }
  | {
      id: string;
      kind: 'required_fields';
      fields: string[];
      criterion?: string;
      required?: boolean;
    }
  | {
      id: string;
      kind: 'required_artifacts';
      artifactNames: string[];
      requireSha256?: boolean;
      criterion?: string;
      required?: boolean;
    }
  | {
      id: string;
      kind: 'pattern_match';
      pattern: string;
      flags?: string;
      criterion?: string;
      required?: boolean;
    }
  | {
      id: string;
      kind: 'max_output_bytes';
      maxBytes: number;
      criterion?: string;
      required?: boolean;
    }
  | {
      id: string;
      kind: 'custom';
      criterion?: string;
      required?: boolean;
      evaluate: (
        candidate: TaskResultCandidateV1,
        contract: TaskContractV1,
      ) => { passed: boolean; summary: string; details?: Record<string, unknown> };
    };

export interface EvaluatorAgentVerdictV1 {
  evaluatorAgentId: string;
  evaluatorRunId: string;
  criterion: string;
  verdict: 'pass' | 'fail' | 'uncertain';
  rationale: string;
  evaluatedAt: string;
}

export interface VerificationEvidenceRecordV1 {
  evidenceId: string;
  kind: 'deterministic' | 'evaluator_agent' | 'policy_guard';
  checkId: string;
  criterion?: string;
  required: boolean;
  passed: boolean;
  summary: string;
  recordedAt: string;
  details?: Record<string, unknown>;
}

export interface VerifyTaskResultOptionsV1 {
  validators: DeterministicValidatorSpecV1[];
  evaluatorVerdicts?: EvaluatorAgentVerdictV1[];
  requireAllCriteriaCovered?: boolean;
  allowSelfEvaluation?: boolean;
  nowIso?: string;
}

export interface RunAcceptanceDecisionV1 {
  readonly schemaVersion: typeof RESULT_VERIFICATION_SCHEMA_VERSION;
  readonly decisionScope: 'per_run_acceptance';
  readonly contractId: string;
  readonly runId: string;
  readonly accepted: boolean;
  readonly outcome: 'accepted' | 'rejected' | 'escalated';
  readonly agentDeclaredSuccess: boolean;
  readonly selfDeclarationOverridden: boolean;
  readonly evidence: readonly VerificationEvidenceRecordV1[];
  readonly failedChecks: readonly string[];
  readonly uncoveredCriteria: readonly string[];
  readonly classifiedError?: Readonly<ClassifiedExecutionErrorV1>;
  readonly qualityMetricsIsolation: Readonly<{
    separatedFromHistoricalQualityMetrics: true;
    mutatesHistoricalMetrics: false;
    historicalMetricsUsedForAcceptance: false;
  }>;
  readonly decidedAt: string;
  readonly decisionHash: string;
}

export interface RecoveryPolicyV1 {
  maxRetries: number;
  allowRetryOnCategories: readonly ExecutionErrorCategory[];
  allowAlternateAgentRouting: boolean;
  alternateAgentIds?: readonly string[];
  maxAlternateAttempts?: number;
  allowHumanEscalation: boolean;
}

export interface RecoveryAttemptStateV1 {
  currentAgentId?: string;
  retriesUsed: number;
  alternateAttemptsUsed: number;
  attemptedAgentIds?: readonly string[];
}

export interface RecoveryActionDecisionV1 {
  readonly action: RecoveryAction;
  readonly policyPermitted: boolean;
  readonly targetAgentId?: string;
  readonly attemptNumber: number;
  readonly remainingRetries: number;
  readonly effectiveRetryCap: number;
  readonly reasonCode: string;
  readonly rationale: string;
  readonly category?: ExecutionErrorCategory;
  readonly recordedAt: string;
}

const SHA256_RE = /^[a-f0-9]{64}$/i;

const NON_RETRYABLE_CATEGORIES: ReadonlySet<ExecutionErrorCategory> = new Set([
  'policy_denial',
  'uncertain_side_effect',
  'budget_exhausted',
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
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

function makeEvidenceId(checkId: string, index: number): string {
  return `ev_${index + 1}_${checkId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

export function classifyExecutionFailure(
  signal: ExecutionFailureSignalV1,
): ClassifiedExecutionErrorV1 {
  const code = (signal.code ?? '').trim().toLowerCase();
  const message = (signal.message ?? '').trim();
  const messageLower = message.toLowerCase();

  if (
    signal.uncertainSideEffect ||
    code.includes('uncertain_side_effect') ||
    code.includes('side_effect_uncertain')
  ) {
    return {
      category: 'uncertain_side_effect',
      reasonCode: signal.code ?? 'uncertain_side_effect',
      summary: message || 'Side-effect outcome is uncertain; automatic replay is blocked.',
      retryable: false,
      alternateAgentEligible: false,
      requiresHumanEscalation: true,
    };
  }

  if (
    signal.policyDenied ||
    signal.source === 'policy' ||
    code.includes('policy') ||
    code.includes('denied') ||
    code.includes('forbidden') ||
    code.includes('unauthorized')
  ) {
    return {
      category: 'policy_denial',
      reasonCode: signal.code ?? 'policy_denied',
      summary: message || 'Execution blocked by policy or permission boundary.',
      retryable: false,
      alternateAgentEligible: false,
      requiresHumanEscalation: true,
    };
  }

  if (
    signal.budgetExhausted ||
    code.includes('budget') ||
    code.includes('limit_reached') ||
    code.includes('quota')
  ) {
    return {
      category: 'budget_exhausted',
      reasonCode: signal.code ?? 'budget_exhausted',
      summary: message || 'Task execution exceeded its contract budget.',
      retryable: false,
      alternateAgentEligible: false,
      requiresHumanEscalation: false,
    };
  }

  if (
    signal.timedOut ||
    code.includes('timeout') ||
    code.includes('timed_out') ||
    messageLower.includes('timed out')
  ) {
    return {
      category: 'timeout',
      reasonCode: signal.code ?? 'execution_timeout',
      summary: message || 'Execution timed out before completion.',
      retryable: signal.retryableHint !== false,
      alternateAgentEligible: true,
      requiresHumanEscalation: false,
    };
  }

  if (
    signal.incompleteOutput ||
    code.includes('incomplete') ||
    code.includes('truncated') ||
    code.includes('empty_output')
  ) {
    return {
      category: 'incomplete_output',
      reasonCode: signal.code ?? 'incomplete_output',
      summary: message || 'Agent produced an incomplete or truncated output.',
      retryable: signal.retryableHint !== false,
      alternateAgentEligible: true,
      requiresHumanEscalation: false,
    };
  }

  if (signal.source === 'model' || code.includes('model') || code.includes('llm') || code.includes('backend')) {
    return {
      category: 'model_error',
      reasonCode: signal.code ?? 'model_error',
      summary: message || 'Model backend failed to produce a valid completion.',
      retryable: signal.retryableHint !== false,
      alternateAgentEligible: true,
      requiresHumanEscalation: false,
    };
  }

  if (signal.source === 'verifier' || code.includes('verification') || code.includes('acceptance')) {
    return {
      category: 'verification_failed',
      reasonCode: signal.code ?? 'verification_failed',
      summary: message || 'Output failed contract acceptance verification.',
      retryable: signal.retryableHint !== false,
      alternateAgentEligible: true,
      requiresHumanEscalation: false,
    };
  }

  return {
    category: 'tool_error',
    reasonCode: signal.code ?? 'tool_error',
    summary: message || 'Tool invocation failed during task execution.',
    retryable: signal.retryableHint !== false,
    alternateAgentEligible: false,
    requiresHumanEscalation: false,
  };
}

function runDeterministicValidator(
  validator: DeterministicValidatorSpecV1,
  candidate: TaskResultCandidateV1,
  contract: TaskContractV1,
): { passed: boolean; summary: string; details?: Record<string, unknown> } {
  switch (validator.kind) {
    case 'non_empty_output': {
      const hasSummary = isNonEmptyString(candidate.summary);
      const hasStructured =
        candidate.structuredOutput !== undefined &&
        Object.keys(candidate.structuredOutput).length > 0;
      const hasArtifacts = Array.isArray(candidate.artifacts) && candidate.artifacts.length > 0;
      const passed = hasSummary || hasStructured || hasArtifacts;
      return {
        passed,
        summary: passed
          ? 'Candidate contains non-empty output.'
          : 'Candidate output is empty (no summary, structured payload, or artifacts).',
        details: { hasSummary, hasStructured, hasArtifacts },
      };
    }

    case 'required_fields': {
      const payload = candidate.structuredOutput ?? {};
      const missing = validator.fields.filter(
        (field) =>
          !(field in payload) ||
          payload[field] === undefined ||
          payload[field] === null ||
          (typeof payload[field] === 'string' && payload[field].trim().length === 0),
      );
      const passed = missing.length === 0;
      return {
        passed,
        summary: passed
          ? `All ${validator.fields.length} required structured output field(s) present.`
          : `Missing required structured output field(s): ${missing.join(', ')}.`,
        details: { requiredFields: validator.fields, missing },
      };
    }

    case 'required_artifacts': {
      const artifacts = candidate.artifacts ?? [];
      const byName = new Map(artifacts.map((a) => [a.name, a]));
      const missing: string[] = [];
      const invalidHash: string[] = [];
      for (const name of validator.artifactNames) {
        const artifact = byName.get(name);
        if (!artifact) {
          missing.push(name);
          continue;
        }
        if (validator.requireSha256 && (!artifact.sha256 || !SHA256_RE.test(artifact.sha256))) {
          invalidHash.push(name);
        }
      }
      const passed = missing.length === 0 && invalidHash.length === 0;
      return {
        passed,
        summary: passed
          ? `All ${validator.artifactNames.length} required artifact(s) verified.`
          : [
              missing.length > 0 ? `Missing artifact(s): ${missing.join(', ')}` : '',
              invalidHash.length > 0 ? `Invalid SHA-256 on artifact(s): ${invalidHash.join(', ')}` : '',
            ]
              .filter(Boolean)
              .join('; '),
        details: { missing, invalidHash },
      };
    }

    case 'pattern_match': {
      const targetText = [
        candidate.summary ?? '',
        candidate.structuredOutput ? JSON.stringify(candidate.structuredOutput) : '',
      ].join('\n');
      const regex = new RegExp(validator.pattern, validator.flags ?? '');
      const passed = regex.test(targetText);
      return {
        passed,
        summary: passed
          ? `Output matched required pattern /${validator.pattern}/${validator.flags ?? ''}.`
          : `Output did not match required pattern /${validator.pattern}/${validator.flags ?? ''}.`,
        details: { pattern: validator.pattern, flags: validator.flags ?? '' },
      };
    }

    case 'max_output_bytes': {
      const computedBytes =
        typeof candidate.outputBytes === 'number'
          ? candidate.outputBytes
          : Buffer.byteLength(
              (candidate.summary ?? '') +
                (candidate.structuredOutput ? JSON.stringify(candidate.structuredOutput) : ''),
              'utf8',
            );
      const passed = computedBytes <= validator.maxBytes;
      return {
        passed,
        summary: passed
          ? `Output size (${computedBytes} bytes) is within limit (${validator.maxBytes} bytes).`
          : `Output size (${computedBytes} bytes) exceeds limit (${validator.maxBytes} bytes).`,
        details: { computedBytes, maxBytes: validator.maxBytes },
      };
    }

    case 'custom': {
      return validator.evaluate(candidate, contract);
    }
  }
}

export function verifyTaskResultAgainstContract(
  contract: TaskContractV1,
  candidate: TaskResultCandidateV1,
  options: VerifyTaskResultOptionsV1,
): RunAcceptanceDecisionV1 {
  const decidedAt = options.nowIso ?? new Date().toISOString();
  const evidence: VerificationEvidenceRecordV1[] = [];
  const failedChecks: string[] = [];
  const coveredCriteria = new Set<string>();

  const pushEvidence = (entry: Omit<VerificationEvidenceRecordV1, 'evidenceId' | 'recordedAt'>) => {
    const record: VerificationEvidenceRecordV1 = {
      evidenceId: makeEvidenceId(entry.checkId, evidence.length),
      recordedAt: decidedAt,
      ...entry,
    };
    evidence.push(record);
    if (!record.passed && record.required) {
      failedChecks.push(record.checkId);
    }
    if (record.passed && record.criterion) {
      coveredCriteria.add(record.criterion);
    }
  };

  // Guard 1: An Agent cannot self-declare success without at least one deterministic check.
  if (!Array.isArray(options.validators) || options.validators.length === 0) {
    pushEvidence({
      kind: 'policy_guard',
      checkId: 'deterministic_check_required',
      required: true,
      passed: false,
      summary:
        'At least one deterministic validator is required; an Agent cannot self-declare success.',
    });
  }

  // Guard 2: Uncertain side effects always block acceptance and require escalation.
  if (candidate.hasUncertainSideEffect) {
    pushEvidence({
      kind: 'policy_guard',
      checkId: 'uncertain_side_effect_guard',
      required: true,
      passed: false,
      summary:
        candidate.sideEffectDetails ||
        'Run reported an uncertain side effect and cannot be auto-accepted.',
    });
  }

  // Run all deterministic validators.
  for (const validator of options.validators ?? []) {
    const required = validator.required !== false;
    const outcome = runDeterministicValidator(validator, candidate, contract);
    pushEvidence({
      kind: 'deterministic',
      checkId: validator.id,
      criterion: validator.criterion,
      required,
      passed: outcome.passed,
      summary: outcome.summary,
      details: outcome.details,
    });
  }

  // Process optional evaluator Agent verdicts (never overrides deterministic failures; blocks self-eval).
  for (const verdict of options.evaluatorVerdicts ?? []) {
    const isSelfEval =
      !options.allowSelfEvaluation &&
      isNonEmptyString(candidate.producerAgentId) &&
      verdict.evaluatorAgentId === candidate.producerAgentId;

    if (isSelfEval) {
      pushEvidence({
        kind: 'policy_guard',
        checkId: `evaluator_self_eval_blocked:${verdict.evaluatorAgentId}`,
        criterion: verdict.criterion,
        required: true,
        passed: false,
        summary: `Evaluator Agent '${verdict.evaluatorAgentId}' matches producer Agent; self-evaluation is blocked.`,
        details: { evaluatorRunId: verdict.evaluatorRunId },
      });
      continue;
    }

    const passed = verdict.verdict === 'pass';
    pushEvidence({
      kind: 'evaluator_agent',
      checkId: `evaluator:${verdict.evaluatorAgentId}:${verdict.criterion}`,
      criterion: verdict.criterion,
      required: true,
      passed,
      summary: verdict.rationale || `Evaluator Agent returned verdict '${verdict.verdict}'.`,
      details: {
        evaluatorAgentId: verdict.evaluatorAgentId,
        evaluatorRunId: verdict.evaluatorRunId,
        verdict: verdict.verdict,
        evaluatedAt: verdict.evaluatedAt,
      },
    });
  }

  // Verify contract acceptance criteria coverage when requested (default: true when criteria exist).
  const requireAllCriteria = options.requireAllCriteriaCovered !== false;
  const uncoveredCriteria = requireAllCriteria
    ? contract.acceptanceCriteria.filter((criterion) => !coveredCriteria.has(criterion))
    : [];

  if (uncoveredCriteria.length > 0) {
    pushEvidence({
      kind: 'policy_guard',
      checkId: 'acceptance_criteria_coverage',
      required: true,
      passed: false,
      summary: `Uncovered acceptance criteria: ${uncoveredCriteria.join('; ')}.`,
      details: { uncoveredCriteria },
    });
  }

  let classifiedError: ClassifiedExecutionErrorV1 | undefined;
  if (candidate.hasUncertainSideEffect) {
    classifiedError = classifyExecutionFailure({
      ...candidate.errorSignal,
      uncertainSideEffect: true,
      message: candidate.sideEffectDetails ?? candidate.errorSignal?.message,
    });
  } else if (candidate.errorSignal) {
    classifiedError = classifyExecutionFailure(candidate.errorSignal);
  } else if (failedChecks.length > 0) {
    const emptyFailure = failedChecks.includes('non_empty_output');
    classifiedError = classifyExecutionFailure({
      source: 'verifier',
      incompleteOutput: emptyFailure,
      code: emptyFailure ? 'incomplete_output' : 'verification_failed',
      message: `Failed required checks: ${failedChecks.join(', ')}.`,
    });
  }

  const accepted = failedChecks.length === 0 && !classifiedError;
  const outcome: RunAcceptanceDecisionV1['outcome'] = accepted
    ? 'accepted'
    : classifiedError?.requiresHumanEscalation
      ? 'escalated'
      : 'rejected';

  const baseDecision = {
    schemaVersion: RESULT_VERIFICATION_SCHEMA_VERSION,
    decisionScope: 'per_run_acceptance' as const,
    contractId: contract.contractId,
    runId: candidate.runId,
    accepted,
    outcome,
    agentDeclaredSuccess: candidate.agentDeclaredSuccess,
    selfDeclarationOverridden: candidate.agentDeclaredSuccess && !accepted,
    evidence: Object.freeze(evidence.map((e) => Object.freeze({ ...e }))),
    failedChecks: Object.freeze([...failedChecks]),
    uncoveredCriteria: Object.freeze([...uncoveredCriteria]),
    classifiedError: classifiedError ? Object.freeze({ ...classifiedError }) : undefined,
    qualityMetricsIsolation: Object.freeze({
      separatedFromHistoricalQualityMetrics: true as const,
      mutatesHistoricalMetrics: false as const,
      historicalMetricsUsedForAcceptance: false as const,
    }),
    decidedAt,
  };

  const decisionHash = crypto
    .createHash('sha256')
    .update(stableStringify(baseDecision))
    .digest('hex');

  return Object.freeze({
    ...baseDecision,
    decisionHash,
  });
}

export function planRecoveryAction(
  decision: RunAcceptanceDecisionV1,
  state: RecoveryAttemptStateV1,
  policy: RecoveryPolicyV1,
  contract: TaskContractV1,
  nowIso = new Date().toISOString(),
): RecoveryActionDecisionV1 {
  const contractMaxRetries =
    typeof contract.budget.maxRetries === 'number' ? contract.budget.maxRetries : policy.maxRetries;
  const effectiveRetryCap = Math.max(0, Math.min(policy.maxRetries, contractMaxRetries));
  const remainingRetries = Math.max(0, effectiveRetryCap - state.retriesUsed);

  if (decision.accepted) {
    return Object.freeze({
      action: 'none',
      policyPermitted: true,
      attemptNumber: state.retriesUsed,
      remainingRetries,
      effectiveRetryCap,
      reasonCode: 'already_accepted',
      rationale: 'Run passed verification; no recovery action required.',
      recordedAt: nowIso,
    });
  }

  const error =
    decision.classifiedError ??
    classifyExecutionFailure({
      source: 'verifier',
      code: 'verification_failed',
      message: 'Verification rejected the candidate result.',
    });

  // Uncertain side effects and policy denials never auto-retry or reroute.
  if (NON_RETRYABLE_CATEGORIES.has(error.category)) {
    if (error.requiresHumanEscalation && policy.allowHumanEscalation) {
      return Object.freeze({
        action: 'escalate_human',
        policyPermitted: true,
        attemptNumber: state.retriesUsed,
        remainingRetries,
        effectiveRetryCap,
        reasonCode: `${error.category}_escalated`,
        rationale: `Category '${error.category}' forbids automatic recovery; escalating to human operator per policy.`,
        category: error.category,
        recordedAt: nowIso,
      });
    }
    return Object.freeze({
      action: 'fail_closed',
      policyPermitted: false,
      attemptNumber: state.retriesUsed,
      remainingRetries,
      effectiveRetryCap,
      reasonCode: `${error.category}_non_recoverable`,
      rationale: `Category '${error.category}' forbids automatic recovery and human escalation is not permitted.`,
      category: error.category,
      recordedAt: nowIso,
    });
  }

  // Option 1: Bounded same-Agent retry when permitted by policy and contract budget.
  const retryAllowedByCategory = policy.allowRetryOnCategories.includes(error.category);
  if (error.retryable && retryAllowedByCategory && remainingRetries > 0) {
    return Object.freeze({
      action: 'retry_same_agent',
      policyPermitted: true,
      targetAgentId: state.currentAgentId,
      attemptNumber: state.retriesUsed + 1,
      remainingRetries: remainingRetries - 1,
      effectiveRetryCap,
      reasonCode: `retry_${error.category}`,
      rationale: `Bounded retry ${state.retriesUsed + 1}/${effectiveRetryCap} permitted for '${error.category}'.`,
      category: error.category,
      recordedAt: nowIso,
    });
  }

  // Option 2: Bounded alternate-Agent routing when permitted by policy.
  const maxAlternates = Math.max(0, policy.maxAlternateAttempts ?? 1);
  if (
    policy.allowAlternateAgentRouting &&
    error.alternateAgentEligible &&
    state.alternateAttemptsUsed < maxAlternates
  ) {
    const tried = new Set([
      ...(state.attemptedAgentIds ?? []),
      ...(state.currentAgentId ? [state.currentAgentId] : []),
    ]);
    const nextAgent = (policy.alternateAgentIds ?? []).find((id) => !tried.has(id));
    if (nextAgent) {
      return Object.freeze({
        action: 'route_alternate_agent',
        policyPermitted: true,
        targetAgentId: nextAgent,
        attemptNumber: state.retriesUsed,
        remainingRetries,
        effectiveRetryCap,
        reasonCode: `alternate_agent_${error.category}`,
        rationale: `Routing to alternate Agent '${nextAgent}' after '${error.category}' (alternate attempt ${state.alternateAttemptsUsed + 1}/${maxAlternates}).`,
        category: error.category,
        recordedAt: nowIso,
      });
    }
  }

  // Option 3: Human escalation if policy permits.
  if (policy.allowHumanEscalation) {
    return Object.freeze({
      action: 'escalate_human',
      policyPermitted: true,
      attemptNumber: state.retriesUsed,
      remainingRetries,
      effectiveRetryCap,
      reasonCode: `recovery_exhausted_escalated`,
      rationale: `Bounded retries/alternates exhausted for '${error.category}'; escalating to human operator.`,
      category: error.category,
      recordedAt: nowIso,
    });
  }

  return Object.freeze({
    action: 'fail_closed',
    policyPermitted: false,
    attemptNumber: state.retriesUsed,
    remainingRetries,
    effectiveRetryCap,
    reasonCode: 'recovery_exhausted_fail_closed',
    rationale: `Bounded recovery exhausted for '${error.category}' and human escalation is disabled.`,
    category: error.category,
    recordedAt: nowIso,
  });
}
