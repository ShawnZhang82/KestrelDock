import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildOperationProposals,
  buildRoleConcurrencyChangeProposal,
  validateOperationProposalV1,
} from '../../dispatcher/core/operation-proposals.js';
import type { ScalingRecommendation, ScalingRecommendationsResponse } from '../../dispatcher/core/scaling-recommendations.js';

const generatedAt = '2026-12-19T00:00:00.000Z';
function recommendation(category: ScalingRecommendation['category'], severity: ScalingRecommendation['severity'], id: string): ScalingRecommendation {
  return {
    id,
    category,
    severity,
    title: 'internal title must not be copied',
    summary: 'private free-form recommendation text must not be copied',
    node_id: category === 'capability_gap' ? null : 'node-1',
    evidence: {
      samples: 4,
      congested_samples: 3,
      ...(['role_concurrency', 'capability_gap'].includes(category) ? { role: 'general/tool_runner' } : {}),
      private_note: 'not-exported',
      configured_url: 'https://private.invalid',
    },
    expected_impact: 'free-form expected impact must not be copied',
    recommended_action: 'free-form action must not be copied',
    manual_only: true,
  };
}
function response(recommendations: ScalingRecommendation[]): ScalingRecommendationsResponse {
  return {
    schema_version: 1,
    generated_at: generatedAt,
    policy: {
      advisory_only: true,
      manual_provisioning_required: true,
      minimum_samples: 3,
      minimum_window_ms: 120_000,
      sample_interval_ms: 30_000,
      history_ttl_ms: 1_800_000,
      max_samples_per_node: 24,
    },
    coverage: { nodes: [{ node_id: 'node-1', sample_count: 4, window_ms: 120_000, fresh_samples: 4, quality: 'sufficient' }] },
    recommendations,
  };
}

describe('P13.6.2 typed operation proposals', () => {
  it('maps every scaling category into a typed, advisory-only proposal', () => {
    const categories: ScalingRecommendation['category'][] = [
      'resource_pressure', 'worker_capacity', 'role_concurrency', 'backend_health', 'capability_gap',
    ];
    const proposals = buildOperationProposals(response(categories.map((category, index) => recommendation(category, 'medium', category === 'role_concurrency' ? 'role_concurrency:node-1:general/tool_runner' : `rec-${index}`))));
    assert.equal(proposals.length, categories.length);
    for (const proposal of proposals) {
      assert.equal(proposal.schemaVersion, 1);
      assert.equal(proposal.status, 'proposed');
      assert.equal(proposal.executionAuthorization, 'none');
      assert.equal(proposal.risk.requiresApprovalBeforeExecution, true);
      assert.equal(proposal.reversibility.classification, 'unknown');
      assert.equal(proposal.reversibility.rollbackAvailable, false);
      assert.equal(validateOperationProposalV1(proposal), proposal);
    }
    assert.equal(proposals.find((item) => item.source.category === 'role_concurrency')?.action.target.roleKey, 'general/tool_runner');
    const capabilityGap = proposals.find((item) => item.source.category === 'capability_gap');
    assert.equal(capabilityGap?.action.target.roleKey, 'general/tool_runner');
    assert.equal(capabilityGap?.action.target.nodeId, null);
    assert.equal(capabilityGap?.evidence[0]?.quality, 'unknown');
  });

  it('uses bounded evidence references and drops free-form recommendation content', () => {
    const proposal = buildOperationProposals(response([recommendation('worker_capacity', 'medium', 'rec-safe')]))[0]!;
    const serialized = JSON.stringify(proposal);
    assert.ok(!serialized.includes('internal title'));
    assert.ok(!serialized.includes('private free-form'));
    assert.ok(!serialized.includes('not-exported'));
    assert.ok(!serialized.includes('private.invalid'));
    assert.deepEqual(proposal.evidence[0]?.facts.map((fact) => fact.key), ['sample_count', 'congested_sample_count']);
    assert.equal(proposal.evidence[0]?.quality, 'sufficient');
    assert.equal(proposal.action.parameters.sampleCount, 4);
    assert.equal(proposal.action.parameters.windowMs, 120_000);
  });

  it('rejects unknown fields, executable authorization and unsafe approval metadata', () => {
    const proposal = buildOperationProposals(response([recommendation('worker_capacity', 'medium', 'rec-safe')]))[0]!;
    assert.ok(validateOperationProposalV1({ ...proposal, rawCommand: 'do something' }) === null);
    assert.ok(validateOperationProposalV1({ ...proposal, executionAuthorization: 'approved' }) === null);
    assert.ok(validateOperationProposalV1({ ...proposal, risk: { ...proposal.risk, requiresApprovalBeforeExecution: false } }) === null);
    assert.ok(validateOperationProposalV1({ ...proposal, action: { ...proposal.action, parameters: { ...proposal.action.parameters, sampleCount: 1_000_000 } } }) === null);
    assert.ok(validateOperationProposalV1({ ...proposal, action: { ...proposal.action, kind: 'inspect_backend_health' } }) === null);
    assert.ok(validateOperationProposalV1({ ...proposal, risk: { ...proposal.risk, level: 'high' } }) === null);
    assert.ok(validateOperationProposalV1({ ...proposal, expectedImpact: { ...proposal.expectedImpact, area: 'availability' } }) === null);
    assert.ok(validateOperationProposalV1({ ...proposal, evidence: [{ ...proposal.evidence[0], referenceId: 'other-reference' }] }) === null);
  });

  it('rejects stale/invalid identity and malformed evidence structures', () => {
    const proposal = buildOperationProposals(response([recommendation('worker_capacity', 'medium', 'rec-safe')]))[0]!;
    assert.ok(validateOperationProposalV1({ ...proposal, id: '../unsafe' }) === null);
    assert.ok(validateOperationProposalV1({ ...proposal, action: { ...proposal.action, target: { ...proposal.action.target, roleKey: 'bad/../role' } } }) === null);
    assert.ok(validateOperationProposalV1({ ...proposal, source: { ...proposal.source, recommendationId: 'rec:../unsafe' } }) === null);
    assert.ok(validateOperationProposalV1({ ...proposal, validUntil: generatedAt }) === null);
    assert.ok(validateOperationProposalV1({ ...proposal, evidence: [] }) === null);
    assert.ok(validateOperationProposalV1({ ...proposal, evidence: [{ ...proposal.evidence[0], facts: [{ key: 'private_note', value: 'secret' }] }] }) === null);
  });

  it('builds a low-risk reversible one-step role concurrency change proposal', () => {
    const proposal = buildRoleConcurrencyChangeProposal({
      requestId: 'operator:role_concurrency:node-1:general/tool_runner:request-001',
      nodeId: 'node-1', roleKey: 'general/tool_runner', generatedAt: new Date().toISOString(),
      currentLimit: 2, currentOverride: null, active: 2, queued: 1,
    });
    assert.equal(proposal.source.kind, 'operator_request');
    assert.equal(proposal.action.kind, 'set_role_concurrency_limit');
    assert.equal(proposal.action.parameters.previousLimit, 2);
    assert.equal(proposal.action.parameters.targetLimit, 3);
    assert.equal(proposal.risk.level, 'low');
    assert.equal(proposal.risk.requiresApprovalBeforeExecution, true);
    assert.equal(proposal.reversibility.classification, 'reversible');
    assert.equal(proposal.reversibility.rollbackAvailable, true);
    assert.equal(validateOperationProposalV1(proposal), proposal);
  });

  it('rejects role concurrency proposals without headroom-safe preconditions', () => {
    const base = {
      requestId: 'operator:role_concurrency:node-1:general/tool_runner:request-002',
      nodeId: 'node-1', roleKey: 'general/tool_runner', generatedAt: new Date().toISOString(),
      currentLimit: 2, currentOverride: null, active: 2, queued: 1,
    };
    assert.throws(() => buildRoleConcurrencyChangeProposal({ ...base, currentLimit: 64 }), RangeError);
    assert.throws(() => buildRoleConcurrencyChangeProposal({ ...base, active: 1 }), RangeError);
    assert.throws(() => buildRoleConcurrencyChangeProposal({ ...base, queued: 0 }), RangeError);
    assert.throws(() => buildRoleConcurrencyChangeProposal({ ...base, currentOverride: 3 }), RangeError);
  });

  it('caps generated proposal count and rejects invalid source timestamps', () => {
    const many = Array.from({ length: 105 }, (_, index) => recommendation('worker_capacity', 'low', `rec-${index}`));
    assert.equal(buildOperationProposals(response(many)).length, 100);
    assert.deepEqual(buildOperationProposals({ ...response(many), generated_at: 'invalid' }), []);
  });
});
