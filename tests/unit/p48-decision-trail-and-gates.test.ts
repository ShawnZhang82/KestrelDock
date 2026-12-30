import assert from 'node:assert/strict';
import test from 'node:test';
import {
  auditDecisionTrailAgainstEvents,
  buildDecisionTrailFromWorkflowRun,
  formatDecisionTrailTsv,
  parseDecisionTrailTsv,
  sanitizeTsvCell,
} from '../../dispatcher/core/decision-trail.js';
import {
  evaluateQualityGate,
  fromLegacyDispatchRequest,
  verifyTaskResultAgainstContract,
  type QualityGatePolicyV1,
} from '../../dispatcher/pro/index.js';

const BASE_POLICY: QualityGatePolicyV1 = {
  gateId: 'gate_p48',
  requireTechnicalValidity: true,
  requireContentQuality: true,
  minContentQualityScore: 80,
  impactFlags: [],
  requireHumanApproval: false,
  maxReworkIterations: 2,
  escalateOnReworkExhausted: true,
};

const BASE_CONTRACT = fromLegacyDispatchRequest(
  { role: 'coding/writer', task: 'Implement P48.2 gate check', target_node: 'local' },
  { contractId: 'ctr_1' },
);

const PASSING_TECH = verifyTaskResultAgainstContract(
  { ...BASE_CONTRACT, acceptanceCriteria: ['summary_present'] },
  {
    runId: 'run_1',
    producerAgentId: 'agent_writer',
    agentDeclaredSuccess: true,
    summary: 'Done',
  },
  {
    validators: [{ id: 'non_empty_output', kind: 'non_empty_output', criterion: 'summary_present' }],
    nowIso: '2026-12-30T00:00:00Z',
  },
);

test('P48.2 Decision Trail TSV sanitizes formula injection and round-trips safely', () => {
  assert.equal(sanitizeTsvCell('=HYPERLINK("http://evil")'), `'=HYPERLINK("http://evil")`);
  assert.equal(sanitizeTsvCell('+cmd|\' /C calc\'!A0'), `'+cmd|' /C calc'!A0`);
  assert.equal(sanitizeTsvCell('line1\nline2\tcol'), 'line1 line2 col');

  const tsv = formatDecisionTrailTsv([
    {
      ts: '2026-12-30T09:00:00Z',
      runId: 'run_1',
      phase: 'verify',
      decision: 'Ran unit suite',
      why: 'Prove fix works',
      evidenceRef: 'commit:abc123',
      result: 'tests green',
    },
  ]);
  const parsed = parseDecisionTrailTsv(tsv, 'run_1');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.phase, 'verify');
  assert.equal(parsed[0]?.evidenceRef, 'commit:abc123');
});

test('P48.2 auditDecisionTrailAgainstEvents flags missing evidence, unverified claims, un-countersigned relaxations, and repeated premise failures', () => {
  const flags = auditDecisionTrailAgainstEvents(
    [
      {
        ts: '2026-12-30T09:00:00Z',
        runId: 'run_1',
        phase: 'build',
        decision: 'Skipped check',
        why: 'Tight deadline',
        evidenceRef: '',
        result: 'tests green',
        actorId: 'writer_1',
        relaxedGate: true,
        countersignedBy: 'writer_1', // self-countersign must fail
      },
      {
        ts: '2026-12-30T09:05:00Z',
        runId: 'run_1',
        phase: 'retry_phase',
        decision: 'Attempt 1',
        why: 'Try same approach',
        evidenceRef: 'task:t1',
        result: 'failed',
      },
      {
        ts: '2026-12-30T09:06:00Z',
        runId: 'run_1',
        phase: 'retry_phase',
        decision: 'Attempt 2',
        why: 'Try same approach again',
        evidenceRef: 'task:t2',
        result: 'failed',
      },
    ],
    [],
  );

  const codes = new Set(flags.map((f) => f.code));
  assert.ok(codes.has('missing_evidence'));
  assert.ok(codes.has('unverified_claim'));
  assert.ok(codes.has('gate_relaxation_without_countersign'));
  assert.ok(codes.has('repeated_premise_failure'));
});

test('P48.2 buildDecisionTrailFromWorkflowRun produces clean trail when runtime events match', () => {
  const { trail, attentionFlags } = buildDecisionTrailFromWorkflowRun({
    runId: 'wfr_1',
    stages: {
      build: {
        nodeId: 'build',
        kind: 'agent',
        status: 'succeeded',
        taskRunId: 'task_101',
        attempts: 1,
        summary: 'Built bundle and tests passed',
        finishedAt: '2026-12-30T09:10:00Z',
      },
    },
    events: [
      {
        ts: '2026-12-30T09:10:00Z',
        eventType: 'workflow_stage_succeeded',
        payload: { stageId: 'build', taskRunId: 'task_101' },
      },
    ],
  });
  assert.equal(trail.length, 1);
  assert.equal(attentionFlags.length, 0);
});

test('P48.2 QualityGate enforces writer != verifier, gate-relaxation countersign, and baseline failure isolation', () => {
  // 1. Producer cannot self-review
  const selfReview = evaluateQualityGate({
    workflowId: 'wf_1',
    runId: 'run_1',
    stageId: 's1',
    policy: BASE_POLICY,
    technicalDecision: PASSING_TECH,
    producerAgentId: 'agent_writer',
    semanticEvaluation: {
      evaluatorAgentId: 'agent_writer',
      evaluatorRunId: 'eval_1',
      score: 98,
      status: 'passed',
      rationale: 'Looks great to me',
      evaluatedAt: '2026-12-30T09:00:00Z',
    },
    reworkIterationsUsed: 0,
  });
  assert.equal(selfReview.canDeliverFinalOutput, false);
  assert.equal(selfReview.dimensions.contentQuality, 'unknown');
  assert.ok(selfReview.blockingReasons.includes('self_review_not_allowed'));

  // 2. Gate relaxation without independent countersignature blocks delivery
  const unCountersigned = evaluateQualityGate({
    workflowId: 'wf_1',
    runId: 'run_1',
    stageId: 's1',
    policy: BASE_POLICY,
    technicalDecision: PASSING_TECH,
    producerAgentId: 'agent_writer',
    semanticEvaluation: {
      evaluatorAgentId: 'agent_reviewer',
      evaluatorRunId: 'eval_2',
      score: 90,
      status: 'passed',
      rationale: 'Verified',
      evaluatedAt: '2026-12-30T09:00:00Z',
    },
    gateRelaxed: true,
    countersignedByAgentId: 'agent_writer',
    reworkIterationsUsed: 0,
  });
  assert.equal(unCountersigned.canDeliverFinalOutput, false);
  assert.equal(unCountersigned.nextAction, 'escalate_human');
  assert.ok(unCountersigned.blockingReasons.includes('gate_relaxation_countersign_required'));

  // 3. Independent countersignature clears relaxation block
  const countersigned = evaluateQualityGate({
    workflowId: 'wf_1',
    runId: 'run_1',
    stageId: 's1',
    policy: BASE_POLICY,
    technicalDecision: PASSING_TECH,
    producerAgentId: 'agent_writer',
    semanticEvaluation: {
      evaluatorAgentId: 'agent_reviewer',
      evaluatorRunId: 'eval_2',
      score: 90,
      status: 'passed',
      rationale: 'Verified',
      evaluatedAt: '2026-12-30T09:00:00Z',
    },
    gateRelaxed: true,
    countersignedByAgentId: 'agent_lead_auditor',
    reworkIterationsUsed: 0,
  });
  assert.equal(countersigned.canDeliverFinalOutput, true);
  assert.equal(countersigned.nextAction, 'deliver');

  // 4. Pre-existing baseline failures do not block when explicitly declared, while new failures still block
  const baselineOnlyFail = evaluateQualityGate({
    workflowId: 'wf_1',
    runId: 'run_1',
    stageId: 's1',
    policy: { ...BASE_POLICY, requireContentQuality: false },
    technicalDecision: {
      ...PASSING_TECH,
      accepted: false,
      failedChecks: ['legacy_web_ts_error'],
    },
    baselineKnownFailures: ['legacy_web_ts_error'],
    reworkIterationsUsed: 0,
  });
  assert.equal(baselineOnlyFail.canDeliverFinalOutput, true);

  const mixedFail = evaluateQualityGate({
    workflowId: 'wf_1',
    runId: 'run_1',
    stageId: 's1',
    policy: { ...BASE_POLICY, requireContentQuality: false },
    technicalDecision: {
      ...PASSING_TECH,
      accepted: false,
      failedChecks: ['legacy_web_ts_error', 'new_regression_test'],
    },
    baselineKnownFailures: ['legacy_web_ts_error'],
    reworkIterationsUsed: 0,
  });
  assert.equal(mixedFail.canDeliverFinalOutput, false);
  assert.ok(mixedFail.blockingReasons.some((r) => r.includes('new_regression_test')));
});
