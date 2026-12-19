import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { buildOperationProposals, buildRoleConcurrencyChangeProposal } from '../../dispatcher/core/operation-proposals.js';
import { fingerprintOperationProposal } from '../../dispatcher/core/operation-proposal-policy.js';
import type { ScalingRecommendation, ScalingRecommendationsResponse } from '../../dispatcher/core/scaling-recommendations.js';
import { StateStore } from '../../dispatcher/core/state-store.js';

const roots: string[] = [];
const stores: StateStore[] = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-operation-proposals-'));
  roots.push(root);
  const store = new StateStore(path.join(root, 'state.sqlite'), path.join(root, 'runs'), { nodeId: 'proposal-store-test' });
  stores.push(store);
  return store;
}
function createProposal(generatedAt = new Date(Date.now() - 30_000).toISOString()) {
  const recommendation: ScalingRecommendation = {
    id: 'worker_capacity:node-proposal-01', category: 'worker_capacity', severity: 'medium',
    title: 'private title', summary: 'private summary', node_id: 'node-proposal-01',
    evidence: { samples: 4, congested_samples: 2 }, expected_impact: 'private impact',
    recommended_action: 'private action', manual_only: true,
  };
  const response: ScalingRecommendationsResponse = {
    schema_version: 1, generated_at: generatedAt,
    policy: { advisory_only: true, manual_provisioning_required: true, minimum_samples: 3, minimum_window_ms: 120_000, sample_interval_ms: 30_000, history_ttl_ms: 1_800_000, max_samples_per_node: 24 },
    coverage: { nodes: [{ node_id: 'node-proposal-01', sample_count: 4, window_ms: 120_000, fresh_samples: 4, quality: 'sufficient' }] },
    recommendations: [recommendation],
  };
  return buildOperationProposals(response)[0]!;
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('StateStore operation proposal approval persistence', () => {
  it('stores and lists only validated proposals with a matching fingerprint', () => {
    const store = fixture();
    const proposal = createProposal();
    assert.equal(store.registerOperationProposals([proposal]), 1);
    const stored = store.getOperationProposal(proposal.id);
    assert.ok(stored);
    assert.equal(stored.fingerprint, fingerprintOperationProposal(proposal));
    assert.equal(stored.status, 'proposed');
    assert.equal(store.listOperationProposals().length, 1);
    assert.throws(() => store.registerOperationProposals([{ ...proposal, unexpected: true }]), /invalid proposal/);
    assert.throws(() => store.registerOperationProposals(Array.from({ length: 101 }, () => proposal)), /at most 100/);
  });

  it('records explicit approval bound to the exact fingerprint and is idempotent', () => {
    const store = fixture();
    const proposal = createProposal();
    store.registerOperationProposals([proposal]);
    const fingerprint = fingerprintOperationProposal(proposal)!;
    const approved = store.approveOperationProposal(proposal.id, fingerprint, 'kdk_client_operator_01', '1.0.0');
    assert.equal(approved?.status, 'approved');
    assert.equal(approved?.approvedBy, 'kdk_client_operator_01');
    assert.ok(approved?.approvedAt);
    assert.equal(approved?.policyVersion, '1.0.0');
    const repeated = store.approveOperationProposal(proposal.id, fingerprint, 'kdk_client_operator_02', '1.0.0');
    assert.equal(repeated?.approvedBy, 'kdk_client_operator_01');
    assert.equal(store.listOperationProposals()[0]?.status, 'approved');
  });

  it('invalidates approvals when a new proposal snapshot changes its fingerprint', () => {
    const store = fixture();
    const original = createProposal();
    store.registerOperationProposals([original]);
    const originalFingerprint = fingerprintOperationProposal(original)!;
    assert.equal(store.approveOperationProposal(original.id, originalFingerprint, 'kdk_client_operator_01', '1.0.0')?.status, 'approved');
    const refreshed = createProposal(new Date(Date.now() - 10_000).toISOString());
    store.registerOperationProposals([refreshed]);
    const current = store.getOperationProposal(original.id);
    assert.ok(current);
    assert.notEqual(current.fingerprint, originalFingerprint);
    assert.equal(current.status, 'proposed');
    assert.equal(current.approvedBy, undefined);
    assert.equal(store.approveOperationProposal(original.id, originalFingerprint, 'kdk_client_operator_01', '1.0.0'), null);
  });

  it('keeps scaling and operator-request proposal refreshes in separate source groups', () => {
    const store = fixture();
    const scaling = createProposal();
    const operator = buildRoleConcurrencyChangeProposal({
      requestId: 'operator:role_concurrency:node-proposal-01:general/tool_runner:request-001',
      nodeId: 'node-proposal-01', roleKey: 'general/tool_runner', generatedAt: new Date().toISOString(),
      currentLimit: 2, currentOverride: null, active: 2, queued: 1,
    });
    store.registerOperationProposals([scaling]);
    store.registerOperationProposals([operator], 'operator_request');
    assert.equal(store.listOperationProposals().length, 2);
    const refreshedScaling = createProposal(new Date(Date.now() - 10_000).toISOString());
    store.registerOperationProposals([refreshedScaling]);
    const active = store.listOperationProposals();
    assert.equal(active.length, 2);
    assert.ok(active.some((item) => item.proposal.source.kind === 'operator_request'));
    assert.ok(active.some((item) => item.proposal.source.kind === 'scaling_recommendation'));
  });

  it('rejects expired proposals and marks them expired during listing', () => {
    const store = fixture();
    const expired = createProposal(new Date(Date.now() - 10 * 60_000).toISOString());
    store.registerOperationProposals([expired]);
    const fingerprint = fingerprintOperationProposal(expired)!;
    assert.equal(store.approveOperationProposal(expired.id, fingerprint, 'kdk_client_operator_01', '1.0.0'), null);
    assert.deepEqual(store.listOperationProposals(), []);
    assert.equal(store.getOperationProposal(expired.id)?.status, 'expired');
  });
});
