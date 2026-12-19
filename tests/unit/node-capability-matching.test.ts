import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { matchNodeCapabilityCandidates } from '../../dispatcher/core/node-capability-matching.js';
import type { NodeCapabilitySnapshotV1 } from '../../dispatcher/core/node-capabilities.js';
import type { NodeCapabilityRequirementSetV1 } from '../../dispatcher/core/node-capability-requirements.js';

const collectedAt = '2026-12-19T04:00:00.000Z';
const expiresAt = '2026-12-19T04:05:00.000Z';
const dynamicExpiresAt = '2026-12-19T04:01:00.000Z';
const now = Date.parse('2026-12-19T04:00:30.000Z');

function snapshot(nodeId: string, memoryBytes: number, gpuPresent = true): NodeCapabilitySnapshotV1 {
  return {
    schemaVersion: 1,
    node: { id: nodeId, trustZone: 'private_lan' },
    producer: { name: 'kestreldock', version: '0.4.7', probeVersion: '1.0.0' },
    collectedAt, expiresAt, freshnessTtlMs: 5 * 60_000,
    capabilities: [
      { key: 'gpu.present', temporalClass: 'static', unit: 'none', value: gpuPresent, evidence: { state: 'verified', source: 'verification_probe', observedAt: collectedAt, expiresAt } },
      { key: 'memory.available_bytes', temporalClass: 'dynamic', unit: 'bytes', value: memoryBytes, evidence: { state: 'probed', source: 'node_probe', observedAt: collectedAt, expiresAt: dynamicExpiresAt } },
    ],
  };
}

function requirements(overrides: Partial<NodeCapabilityRequirementSetV1> = {}): NodeCapabilityRequirementSetV1 {
  return {
    schemaVersion: 1,
    hardRequirements: [
      { key: 'gpu.present', operator: 'equals', value: true, unit: 'none', minimumEvidenceState: 'verified' },
    ],
    softPreferences: [
      { key: 'memory.available_bytes', operator: 'greater_than_or_equal', value: 64_000_000_000, unit: 'bytes', minimumEvidenceState: 'probed', weight: 80 },
      { key: 'memory.available_bytes', operator: 'greater_than_or_equal', value: 32_000_000_000, unit: 'bytes', minimumEvidenceState: 'probed', weight: 20 },
    ],
    ...overrides,
  };
}

describe('deterministic node capability matching', () => {
  it('ranks only hard-eligible nodes by weighted soft preference score and explains the winner', () => {
    const candidates = [
      { nodeId: 'node-b', snapshot: snapshot('node-b', 32_000_000_000) },
      { nodeId: 'node-c', snapshot: snapshot('node-c', 128_000_000_000, false) },
      { nodeId: 'node-a', snapshot: snapshot('node-a', 128_000_000_000) },
    ];
    const result = matchNodeCapabilityCandidates(candidates, requirements(), now);
    assert.equal(result.validationStatus, 'valid');
    assert.deepEqual(result.eligibleNodeIds, ['node-a', 'node-b']);
    assert.deepEqual(result.rejectedNodeIds, ['node-c']);
    assert.equal(result.selection?.nodeId, 'node-a');
    assert.equal(result.selection?.scorePercent, 100);
    assert.deepEqual(result.selection?.reasonCodes, ['highest_soft_preference_score']);
    assert.equal(result.candidates.find((item) => item.nodeId === 'node-b')?.softPreferenceScorePercent, 20);
    assert.equal(result.candidates.find((item) => item.nodeId === 'node-c')?.hardRequirementFailures[0]?.state, 'unsatisfied');
    assert.equal(result.candidates.find((item) => item.nodeId === 'node-c')?.softPreferenceScorePercent, 100, 'a high soft score must not make a hard-rejected node eligible');
  });

  it('never lets a high soft score override a failed hard requirement', () => {
    const result = matchNodeCapabilityCandidates([
      { nodeId: 'gpu-missing', snapshot: snapshot('gpu-missing', 128_000_000_000, false) },
    ], requirements(), now);
    assert.deepEqual(result.eligibleNodeIds, []);
    assert.equal(result.selection, null);
    assert.ok(result.candidates[0]?.reasonCodes.includes('hard_requirement_unsatisfied'));
  });

  it('reports unknown evidence separately and fails closed for eligibility', () => {
    const missingFact = snapshot('unknown-gpu', 128_000_000_000);
    missingFact.capabilities = missingFact.capabilities.filter((fact) => fact.key !== 'gpu.present');
    const result = matchNodeCapabilityCandidates([{ nodeId: 'unknown-gpu', snapshot: missingFact }], requirements(), now);
    assert.deepEqual(result.eligibleNodeIds, []);
    assert.equal(result.candidates[0]?.unknownEvidence[0]?.reasonCode, 'capability_absent');
    assert.ok(result.candidates[0]?.reasonCodes.includes('hard_requirement_unknown'));
  });

  it('rejects a snapshot whose embedded node identity does not match its candidate key', () => {
    const result = matchNodeCapabilityCandidates([
      { nodeId: 'claimed-node', snapshot: snapshot('actual-node', 128_000_000_000) },
    ], requirements(), now);
    assert.deepEqual(result.eligibleNodeIds, []);
    assert.ok(result.candidates[0]?.reasonCodes.includes('snapshot_node_mismatch'));
  });

  it('uses nodeId as a stable tie-break independent of input order', () => {
    const candidates = [
      { nodeId: 'node-z', snapshot: snapshot('node-z', 128_000_000_000) },
      { nodeId: 'node-a', snapshot: snapshot('node-a', 128_000_000_000) },
    ];
    const first = matchNodeCapabilityCandidates(candidates, requirements(), now);
    const second = matchNodeCapabilityCandidates([...candidates].reverse(), requirements(), now);
    assert.equal(first.selection?.nodeId, 'node-a');
    assert.deepEqual(first, second);
    assert.deepEqual(first.selection?.reasonCodes, ['node_id_tiebreak_equal_soft_score']);
  });

  it('rejects duplicate, malformed and over-limit candidate lists', () => {
    const duplicate = matchNodeCapabilityCandidates([
      { nodeId: 'same', snapshot: snapshot('same', 64_000_000_000) },
      { nodeId: 'same', snapshot: snapshot('same', 64_000_000_000) },
    ], requirements(), now);
    assert.equal(duplicate.validationStatus, 'invalid');
    assert.equal(duplicate.reasonCode, 'duplicate_candidate_node');
    const malformed = matchNodeCapabilityCandidates([{ nodeId: '../bad', snapshot: snapshot('../bad', 64_000_000_000) }], requirements(), now);
    assert.equal(malformed.validationStatus, 'invalid');
    assert.equal(malformed.reasonCode, 'candidate_invalid');
    const tooMany = matchNodeCapabilityCandidates(Array.from({ length: 101 }, (_, index) => ({ nodeId: `node-${index}`, snapshot: snapshot(`node-${index}`, 64_000_000_000) })), requirements(), now);
    assert.equal(tooMany.validationStatus, 'invalid');
    assert.equal(tooMany.reasonCode, 'candidate_list_invalid');
  });

  it('treats stale soft preference evidence as unknown without making the node ineligible', () => {
    const staleSoft = snapshot('stale-soft', 128_000_000_000);
    const memory = staleSoft.capabilities.find((fact) => fact.key === 'memory.available_bytes');
    assert.ok(memory);
    memory.evidence.expiresAt = '2026-12-19T04:00:20.000Z';
    const result = matchNodeCapabilityCandidates([{ nodeId: 'stale-soft', snapshot: staleSoft }], requirements(), now);
    assert.deepEqual(result.eligibleNodeIds, ['stale-soft']);
    assert.equal(result.candidates[0]?.softPreferenceScorePercent, 0);
    assert.ok(result.candidates[0]?.softPreferenceEvaluation.preferences.every((item) => item.state === 'unknown'));
  });

  it('uses nodeId as a deterministic tie-break when there are no soft preferences', () => {
    const noSoft = requirements({ softPreferences: [] });
    const candidates = [
      { nodeId: 'node-z', snapshot: snapshot('node-z', 1) },
      { nodeId: 'node-a', snapshot: snapshot('node-a', 1) },
    ];
    const result = matchNodeCapabilityCandidates(candidates, noSoft, now);
    assert.equal(result.selection?.nodeId, 'node-a');
    assert.deepEqual(result.selection?.reasonCodes, ['node_id_tiebreak_no_soft_preferences']);
    assert.deepEqual(result.eligibleNodeIds, ['node-a', 'node-z']);
  });

  it('returns an explicit no-eligible-candidate reason and preserves per-fact rejection detail', () => {
    const result = matchNodeCapabilityCandidates([
      { nodeId: 'unknown-node', unavailableReasonCode: 'node_unreachable' },
    ], requirements(), now);
    assert.equal(result.selection, null);
    assert.equal(result.reasonCode, 'no_eligible_candidate');
    assert.ok(result.candidates[0]?.reasonCodes.includes('node_unreachable'));
    assert.equal(result.candidates[0]?.unknownEvidence[0]?.reasonCode, 'snapshot_invalid');
  });
});
