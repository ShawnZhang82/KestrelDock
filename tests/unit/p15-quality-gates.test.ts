import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateQualityGate,
  fromLegacyDispatchRequest,
  verifyTaskResultAgainstContract,
  type QualityGatePolicyV1,
} from '../../dispatcher/pro/index.js';

function makeTechnicalDecision(accepted: boolean) {
  const contract = fromLegacyDispatchRequest(
    { role: 'office/doc_assistant', task: 'Generate customer deliverable', target_node: 'mac-m5' },
    { contractId: 'contract_gate_test' },
  );
  return verifyTaskResultAgainstContract(
    { ...contract, acceptanceCriteria: ['summary_present'] },
    {
      runId: 'run_gate_1',
      producerAgentId: 'office/doc_assistant',
      agentDeclaredSuccess: true,
      summary: accepted ? 'Customer proposal ready.' : '',
    },
    {
      validators: [{ id: 'non_empty_output', kind: 'non_empty_output', criterion: 'summary_present' }],
      nowIso: '2026-12-19T14:50:00.000Z',
    },
  );
}

const CUSTOMER_GATE_POLICY: QualityGatePolicyV1 = {
  gateId: 'gate_customer_deliverable',
  requireTechnicalValidity: true,
  requireContentQuality: true,
  minContentQualityScore: 85,
  impactFlags: ['customer_visible'],
  maxReworkIterations: 2,
  escalateOnReworkExhausted: true,
};

test('evaluateQualityGate distinguishes technical validity, content quality, and human approval and blocks delivery until all pass', () => {
  const techOk = makeTechnicalDecision(true);

  // 1. Technical + content quality pass, but customer_visible human approval pending -> await_approval, cannot deliver
  const awaitingApproval = evaluateQualityGate({
    workflowId: 'wf_proposal',
    runId: 'wfrun_20',
    stageId: 'final_gate',
    policy: CUSTOMER_GATE_POLICY,
    technicalDecision: techOk,
    semanticEvaluation: {
      evaluatorAgentId: 'copywriting/copy_editor',
      evaluatorRunId: 'eval_1',
      score: 92,
      status: 'passed',
      rationale: 'Clear structure and accurate tone.',
      evaluatedAt: '2026-12-19T14:51:00.000Z',
    },
    humanApproval: { status: 'pending', policyId: 'account_lead' },
    reworkIterationsUsed: 0,
    nowIso: '2026-12-19T14:51:05.000Z',
  });

  assert.equal(awaitingApproval.canDeliverFinalOutput, false);
  assert.equal(awaitingApproval.outcome, 'needs_review');
  assert.equal(awaitingApproval.nextAction, 'await_approval');
  assert.equal(awaitingApproval.dimensions.technicalValidity, 'passed');
  assert.equal(awaitingApproval.dimensions.contentQuality, 'passed');
  assert.equal(awaitingApproval.dimensions.humanApproval, 'pending');

  // 2. Human approval granted -> passed & canDeliverFinalOutput = true
  const approved = evaluateQualityGate({
    workflowId: 'wf_proposal',
    runId: 'wfrun_20',
    stageId: 'final_gate',
    policy: CUSTOMER_GATE_POLICY,
    technicalDecision: techOk,
    semanticEvaluation: {
      evaluatorAgentId: 'copywriting/copy_editor',
      evaluatorRunId: 'eval_1',
      score: 92,
      status: 'passed',
      rationale: 'Clear structure and accurate tone.',
      evaluatedAt: '2026-12-19T14:51:00.000Z',
    },
    humanApproval: {
      status: 'approved',
      approverId: 'lead_reviewer',
      policyId: 'account_lead',
      decidedAt: '2026-12-19T14:52:00.000Z',
    },
    reworkIterationsUsed: 0,
    nowIso: '2026-12-19T14:52:05.000Z',
  });

  assert.equal(approved.canDeliverFinalOutput, true);
  assert.equal(approved.outcome, 'passed');
  assert.equal(approved.nextAction, 'deliver');
  assert.match(approved.gateDecisionHash, /^[a-f0-9]{64}$/);
});

test('evaluateQualityGate blocks delivery when mandatory checks are unknown and bounds rework before escalating', () => {
  const techFail = makeTechnicalDecision(false);

  // 1. Unknown mandatory semantic check -> cannot deliver, escalates
  const unknownCheck = evaluateQualityGate({
    workflowId: 'wf_proposal',
    runId: 'wfrun_21',
    stageId: 'final_gate',
    policy: CUSTOMER_GATE_POLICY,
    technicalDecision: makeTechnicalDecision(true),
    semanticEvaluation: null,
    humanApproval: { status: 'approved', approverId: 'lead', policyId: 'account_lead' },
    reworkIterationsUsed: 0,
  });
  assert.equal(unknownCheck.canDeliverFinalOutput, false);
  assert.equal(unknownCheck.dimensions.contentQuality, 'unknown');
  assert.equal(unknownCheck.nextAction, 'escalate_human');

  // 2. Technical check failed with rework remaining -> rework
  const rework = evaluateQualityGate({
    workflowId: 'wf_proposal',
    runId: 'wfrun_22',
    stageId: 'final_gate',
    policy: CUSTOMER_GATE_POLICY,
    technicalDecision: techFail,
    semanticEvaluation: {
      evaluatorAgentId: 'copywriting/copy_editor',
      evaluatorRunId: 'eval_2',
      score: 90,
      status: 'passed',
      rationale: 'OK',
      evaluatedAt: '2026-12-19T14:53:00.000Z',
    },
    humanApproval: null,
    reworkIterationsUsed: 1,
  });
  assert.equal(rework.canDeliverFinalOutput, false);
  assert.equal(rework.nextAction, 'rework');

  // 3. Technical check failed with rework exhausted (2/2) -> escalate_human
  const exhausted = evaluateQualityGate({
    workflowId: 'wf_proposal',
    runId: 'wfrun_22',
    stageId: 'final_gate',
    policy: CUSTOMER_GATE_POLICY,
    technicalDecision: techFail,
    semanticEvaluation: null,
    humanApproval: null,
    reworkIterationsUsed: 2,
  });
  assert.equal(exhausted.canDeliverFinalOutput, false);
  assert.equal(exhausted.nextAction, 'escalate_human');
});
