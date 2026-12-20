import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyExecutionFailure,
  planRecoveryAction,
  verifyTaskResultAgainstContract,
  fromLegacyDispatchRequest,
  type RecoveryPolicyV1,
  type TaskContractV1,
} from '../../dispatcher/pro/index.js';

function makeTestContract(overrides: Partial<TaskContractV1> = {}): TaskContractV1 {
  const base = fromLegacyDispatchRequest(
    {
      role: 'coding/reviewer',
      task: 'Audit module boundaries and emit structured summary.',
      target_node: 'mac-m5',
      timeout_seconds: 120,
    },
    {
      contractId: 'contract_p14_5_test',
    },
  );
  return {
    ...base,
    acceptanceCriteria: ['summary_present', 'report_artifact_valid'],
    budget: {
      ...base.budget,
      maxRetries: 2,
    },
    ...overrides,
  };
}

const DEFAULT_RECOVERY_POLICY: RecoveryPolicyV1 = {
  maxRetries: 3, // Intentionally higher than contract.budget.maxRetries (2) to verify capping
  allowRetryOnCategories: ['tool_error', 'model_error', 'timeout', 'incomplete_output', 'verification_failed'],
  allowAlternateAgentRouting: true,
  alternateAgentIds: ['coding/reviewer-v2', 'coding/reviewer-fallback'],
  maxAlternateAttempts: 1,
  allowHumanEscalation: true,
};

test('verifyTaskResultAgainstContract blocks agent self-declared success without deterministic checks and accepts when all criteria pass', () => {
  const contract = makeTestContract();

  // 1. Agent declares success, but zero validators provided -> must fail closed
  const noChecks = verifyTaskResultAgainstContract(
    contract,
    {
      runId: 'run_self_claim',
      producerAgentId: 'coding/reviewer',
      agentDeclaredSuccess: true,
      summary: 'Everything looks great!',
    },
    {
      validators: [],
      nowIso: '2026-12-19T14:00:00.000Z',
    },
  );
  assert.equal(noChecks.accepted, false);
  assert.equal(noChecks.selfDeclarationOverridden, true);
  assert.ok(noChecks.failedChecks.includes('deterministic_check_required'));
  assert.equal(noChecks.decisionScope, 'per_run_acceptance');
  assert.equal(noChecks.qualityMetricsIsolation.separatedFromHistoricalQualityMetrics, true);
  assert.equal(noChecks.qualityMetricsIsolation.mutatesHistoricalMetrics, false);
  assert.equal(noChecks.qualityMetricsIsolation.historicalMetricsUsedForAcceptance, false);

  // 2. Deterministic checks + independent evaluator pass -> accepted with frozen evidence and hash
  const validSha = 'a'.repeat(64);
  const accepted = verifyTaskResultAgainstContract(
    contract,
    {
      runId: 'run_valid',
      producerAgentId: 'coding/reviewer',
      agentDeclaredSuccess: true,
      summary: 'Audit completed with 0 violations.',
      structuredOutput: { status: 'clean', violations: 0 },
      artifacts: [{ name: 'audit-report.json', sha256: validSha, sizeBytes: 512 }],
    },
    {
      validators: [
        { id: 'non_empty_output', kind: 'non_empty_output', criterion: 'summary_present' },
        { id: 'required_fields', kind: 'required_fields', fields: ['status', 'violations'] },
        {
          id: 'required_artifacts',
          kind: 'required_artifacts',
          artifactNames: ['audit-report.json'],
          requireSha256: true,
          criterion: 'report_artifact_valid',
        },
        { id: 'max_bytes', kind: 'max_output_bytes', maxBytes: 4096 },
      ],
      evaluatorVerdicts: [
        {
          evaluatorAgentId: 'coding/auditor-eval',
          evaluatorRunId: 'run_eval_1',
          criterion: 'summary_present',
          verdict: 'pass',
          rationale: 'Summary accurately reflects zero boundary violations.',
          evaluatedAt: '2026-12-19T14:00:05.000Z',
        },
      ],
      nowIso: '2026-12-19T14:00:06.000Z',
    },
  );

  assert.equal(accepted.accepted, true);
  assert.equal(accepted.outcome, 'accepted');
  assert.equal(accepted.selfDeclarationOverridden, false);
  assert.equal(accepted.failedChecks.length, 0);
  assert.equal(accepted.uncoveredCriteria.length, 0);
  assert.equal(accepted.evidence.length, 5);
  assert.match(accepted.decisionHash, /^[a-f0-9]{64}$/);
});

test('verifyTaskResultAgainstContract blocks evaluator self-evaluation and never lets evaluator override deterministic failure', () => {
  const contract = makeTestContract();

  const decision = verifyTaskResultAgainstContract(
    contract,
    {
      runId: 'run_bad_artifact',
      producerAgentId: 'coding/reviewer',
      agentDeclaredSuccess: true,
      summary: 'Done',
      artifacts: [{ name: 'audit-report.json', sha256: 'not-a-sha256' }],
    },
    {
      validators: [
        { id: 'non_empty_output', kind: 'non_empty_output', criterion: 'summary_present' },
        {
          id: 'required_artifacts',
          kind: 'required_artifacts',
          artifactNames: ['audit-report.json'],
          requireSha256: true,
          criterion: 'report_artifact_valid',
        },
      ],
      evaluatorVerdicts: [
        {
          evaluatorAgentId: 'coding/reviewer', // same as producer -> must be blocked
          evaluatorRunId: 'run_self_eval',
          criterion: 'report_artifact_valid',
          verdict: 'pass',
          rationale: 'Self-approved',
          evaluatedAt: '2026-12-19T14:01:00.000Z',
        },
      ],
      nowIso: '2026-12-19T14:01:01.000Z',
    },
  );

  assert.equal(decision.accepted, false);
  assert.equal(decision.outcome, 'rejected');
  assert.ok(decision.failedChecks.includes('required_artifacts'));
  assert.ok(decision.failedChecks.includes('evaluator_self_eval_blocked:coding/reviewer'));
  assert.deepEqual(decision.uncoveredCriteria, ['report_artifact_valid']);
});

test('classifyExecutionFailure classifies all six P14.5 failure categories accurately', () => {
  assert.equal(classifyExecutionFailure({ source: 'tool', code: 'shell_exit_1' }).category, 'tool_error');
  assert.equal(classifyExecutionFailure({ source: 'model', code: 'llm_503' }).category, 'model_error');
  assert.equal(classifyExecutionFailure({ policyDenied: true, code: 'sandbox_denied' }).category, 'policy_denial');
  assert.equal(classifyExecutionFailure({ timedOut: true }).category, 'timeout');
  assert.equal(classifyExecutionFailure({ incompleteOutput: true }).category, 'incomplete_output');

  const uncertain = classifyExecutionFailure({ uncertainSideEffect: true, message: 'HTTP POST timed out after send' });
  assert.equal(uncertain.category, 'uncertain_side_effect');
  assert.equal(uncertain.retryable, false);
  assert.equal(uncertain.alternateAgentEligible, false);
  assert.equal(uncertain.requiresHumanEscalation, true);
});

test('planRecoveryAction enforces contract retry cap, alternate-Agent routing, and blocks auto-recovery on uncertain side effects or policy denials', () => {
  const contract = makeTestContract(); // budget.maxRetries = 2

  // 1. Model error with retries remaining -> retry_same_agent capped at contract budget (2, not policy 3)
  const modelFail = verifyTaskResultAgainstContract(
    contract,
    {
      runId: 'run_model_err',
      producerAgentId: 'coding/reviewer',
      agentDeclaredSuccess: false,
      errorSignal: { source: 'model', code: 'backend_overloaded', message: '503 overloaded' },
    },
    {
      validators: [{ id: 'non_empty_output', kind: 'non_empty_output', criterion: 'summary_present' }],
      requireAllCriteriaCovered: false,
      nowIso: '2026-12-19T14:02:00.000Z',
    },
  );

  const retry1 = planRecoveryAction(
    modelFail,
    { currentAgentId: 'coding/reviewer', retriesUsed: 0, alternateAttemptsUsed: 0 },
    DEFAULT_RECOVERY_POLICY,
    contract,
  );
  assert.equal(retry1.action, 'retry_same_agent');
  assert.equal(retry1.effectiveRetryCap, 2);
  assert.equal(retry1.attemptNumber, 1);
  assert.equal(retry1.remainingRetries, 1);

  // 2. Retries exhausted (2/2) -> route_alternate_agent
  const alternate = planRecoveryAction(
    modelFail,
    { currentAgentId: 'coding/reviewer', retriesUsed: 2, alternateAttemptsUsed: 0 },
    DEFAULT_RECOVERY_POLICY,
    contract,
  );
  assert.equal(alternate.action, 'route_alternate_agent');
  assert.equal(alternate.targetAgentId, 'coding/reviewer-v2');

  // 3. Both retries and alternate exhausted -> escalate_human (when policy permits)
  const escalated = planRecoveryAction(
    modelFail,
    {
      currentAgentId: 'coding/reviewer-v2',
      retriesUsed: 2,
      alternateAttemptsUsed: 1,
      attemptedAgentIds: ['coding/reviewer', 'coding/reviewer-v2'],
    },
    DEFAULT_RECOVERY_POLICY,
    contract,
  );
  assert.equal(escalated.action, 'escalate_human');

  // 4. Uncertain side effect -> never auto-retries; escalates when allowed, fails closed when disallowed
  const uncertainDecision = verifyTaskResultAgainstContract(
    contract,
    {
      runId: 'run_uncertain',
      producerAgentId: 'coding/reviewer',
      agentDeclaredSuccess: true,
      summary: 'Attempted webhook call',
      hasUncertainSideEffect: true,
      sideEffectDetails: 'Webhook POST timed out before response.',
    },
    {
      validators: [{ id: 'non_empty_output', kind: 'non_empty_output', criterion: 'summary_present' }],
      requireAllCriteriaCovered: false,
      nowIso: '2026-12-19T14:03:00.000Z',
    },
  );
  assert.equal(uncertainDecision.accepted, false);
  assert.equal(uncertainDecision.outcome, 'escalated');

  const uncertainEscalated = planRecoveryAction(
    uncertainDecision,
    { currentAgentId: 'coding/reviewer', retriesUsed: 0, alternateAttemptsUsed: 0 },
    DEFAULT_RECOVERY_POLICY,
    contract,
  );
  assert.equal(uncertainEscalated.action, 'escalate_human');

  const uncertainClosed = planRecoveryAction(
    uncertainDecision,
    { currentAgentId: 'coding/reviewer', retriesUsed: 0, alternateAttemptsUsed: 0 },
    { ...DEFAULT_RECOVERY_POLICY, allowHumanEscalation: false },
    contract,
  );
  assert.equal(uncertainClosed.action, 'fail_closed');
});
