import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateOperationProposalPolicy, fingerprintOperationProposal } from '../../dispatcher/core/operation-proposal-policy.js';
import { buildOperationProposals } from '../../dispatcher/core/operation-proposals.js';
import type { ScalingRecommendation, ScalingRecommendationsResponse } from '../../dispatcher/core/scaling-recommendations.js';

const now = new Date('2026-12-19T00:01:00.000Z');
const generatedAt = '2026-12-19T00:00:00.000Z';
function createProposal(severity: ScalingRecommendation['severity'] = 'medium') {
  const recommendation: ScalingRecommendation = {
    id: 'worker_capacity:node-1', category: 'worker_capacity', severity,
    title: 'private title', summary: 'private summary', node_id: 'node-1',
    evidence: { samples: 4, congested_samples: 2 }, expected_impact: 'private impact',
    recommended_action: 'private action', manual_only: true,
  };
  const response: ScalingRecommendationsResponse = {
    schema_version: 1, generated_at: generatedAt,
    policy: { advisory_only: true, manual_provisioning_required: true, minimum_samples: 3, minimum_window_ms: 120_000, sample_interval_ms: 30_000, history_ttl_ms: 1_800_000, max_samples_per_node: 24 },
    coverage: { nodes: [{ node_id: 'node-1', sample_count: 4, window_ms: 120_000, fresh_samples: 4, quality: 'sufficient' }] },
    recommendations: [recommendation],
  };
  return buildOperationProposals(response)[0]!;
}

describe('P13.6.3 operation proposal policy', () => {
  it('requires explicit approval even for low-risk proposals and never authorizes execution', () => {
    const evaluation = evaluateOperationProposalPolicy(createProposal('low'), now);
    assert.equal(evaluation.decision, 'approval_required');
    assert.ok(evaluation.reasons.includes('explicit_approval_required'));
    assert.ok(evaluation.reasons.includes('reversibility_unknown'));
    assert.equal(evaluation.executionAllowed, false);
  });

  it('requires approval for high risk and uncertain evidence', () => {
    const proposal = createProposal('high');
    const highRisk = evaluateOperationProposalPolicy(proposal, now);
    assert.ok(highRisk.reasons.includes('high_risk'));
    const uncertain = { ...proposal, evidence: [{ ...proposal.evidence[0]!, quality: 'partial' as const }] };
    assert.ok(evaluateOperationProposalPolicy(uncertain, now).reasons.includes('evidence_uncertain'));
  });

  it('blocks expired and invalid proposals', () => {
    const proposal = createProposal();
    assert.equal(evaluateOperationProposalPolicy(proposal, new Date('2026-12-19T00:06:00.000Z')).decision, 'blocked');
    assert.deepEqual(evaluateOperationProposalPolicy({ bad: true }, now).reasons, ['invalid_proposal']);
  });

  it('fingerprints only valid canonical proposal payloads', () => {
    const proposal = createProposal();
    assert.equal(fingerprintOperationProposal(proposal), fingerprintOperationProposal({ ...proposal }));
    assert.equal(fingerprintOperationProposal({ ...proposal, unexpected: 'field' }), null);
    assert.match(fingerprintOperationProposal(proposal) ?? '', /^[a-f0-9]{64}$/);
  });
});
