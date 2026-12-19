import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  evaluateNodeCapabilityHardRequirements,
  type NodeCapabilityRequirementSetV1,
} from '../../dispatcher/core/node-capability-requirements.js';
import type { NodeCapabilitySnapshotV1 } from '../../dispatcher/core/node-capabilities.js';

const collectedAt = '2026-12-19T04:00:00.000Z';
const expiresAt = '2026-12-19T04:05:00.000Z';
const now = Date.parse('2026-12-19T04:00:30.000Z');

function snapshot(): NodeCapabilitySnapshotV1 {
  return {
    schemaVersion: 1,
    node: { id: 'kdk-hub', trustZone: 'private_lan' },
    producer: { name: 'kestreldock', version: '0.4.7', probeVersion: '1.0.0' },
    collectedAt, expiresAt, freshnessTtlMs: 5 * 60_000,
    capabilities: [
      { key: 'cpu.logical_cores', temporalClass: 'static', unit: 'cores', value: 16, evidence: { state: 'probed', source: 'node_probe', observedAt: collectedAt, expiresAt } },
      { key: 'gpu.present', temporalClass: 'static', unit: 'none', value: true, evidence: { state: 'verified', source: 'verification_probe', observedAt: collectedAt, expiresAt } },
      { key: 'memory.available_bytes', temporalClass: 'dynamic', unit: 'bytes', value: 32_000_000_000, evidence: { state: 'probed', source: 'node_probe', observedAt: collectedAt, expiresAt: '2026-12-19T04:01:00.000Z' } },
      { key: 'worker.queue.depth', temporalClass: 'dynamic', unit: 'count', value: 0, evidence: { state: 'probed', source: 'scheduler', observedAt: collectedAt, expiresAt: '2026-12-19T04:01:00.000Z' } },
    ],
  };
}

function requirements(overrides: Partial<NodeCapabilityRequirementSetV1> = {}): NodeCapabilityRequirementSetV1 {
  return {
    schemaVersion: 1,
    hardRequirements: [
      { key: 'cpu.logical_cores', operator: 'greater_than_or_equal', value: 8, unit: 'cores', minimumEvidenceState: 'probed' },
      { key: 'gpu.present', operator: 'equals', value: true, unit: 'none', minimumEvidenceState: 'verified' },
    ],
    softPreferences: [
      { key: 'memory.available_bytes', operator: 'greater_than_or_equal', value: 64_000_000_000, unit: 'bytes', minimumEvidenceState: 'probed', weight: 80 },
    ],
    ...overrides,
  };
}

describe('fail-closed hard node capability requirements', () => {
  it('marks a node eligible only when every hard requirement is fresh and satisfied', () => {
    const result = evaluateNodeCapabilityHardRequirements(snapshot(), requirements(), now);
    assert.equal(result.validationStatus, 'valid');
    assert.equal(result.eligible, true);
    assert.equal(result.satisfiedCount, 2);
    assert.equal(result.unsatisfiedCount, 0);
    assert.equal(result.unknownCount, 0);
  });

  it('does not allow soft preferences to alter hard requirement eligibility', () => {
    const result = evaluateNodeCapabilityHardRequirements(snapshot(), requirements(), now);
    assert.equal(result.eligible, true);
    assert.equal(result.totalRequirements, 2);
    const onlySoft = requirements({ hardRequirements: [] });
    const softOnlyResult = evaluateNodeCapabilityHardRequirements(undefined, onlySoft, now);
    assert.equal(softOnlyResult.eligible, true);
    assert.equal(softOnlyResult.totalRequirements, 0);
  });

  it('treats absent or unreachable snapshot evidence as unknown and ineligible', () => {
    for (const input of [undefined, null, { status: 'unavailable', reasonCode: 'node_unreachable' }]) {
      const result = evaluateNodeCapabilityHardRequirements(input, requirements(), now);
      assert.equal(result.eligible, false);
      assert.equal(result.unknownCount, 2);
      assert.ok(result.requirements.every((item) => item.state === 'unknown'));
      assert.ok(result.requirements.every((item) => item.reasonCode === 'snapshot_invalid'));
    }
  });

  it('treats missing individual hard facts as unknown, not as zero or false', () => {
    const current = snapshot();
    current.capabilities = current.capabilities.filter((fact) => fact.key !== 'gpu.present');
    const result = evaluateNodeCapabilityHardRequirements(current, requirements(), now);
    assert.equal(result.eligible, false);
    assert.equal(result.requirements[0]?.state, 'satisfied');
    assert.equal(result.requirements[1]?.state, 'unknown');
    assert.equal(result.requirements[1]?.reasonCode, 'capability_absent');
  });

  it('treats declared evidence below a probed minimum as unknown and fails closed', () => {
    const current = snapshot();
    current.capabilities[0]!.evidence.state = 'declared';
    current.capabilities[0]!.evidence.source = 'configuration';
    const result = evaluateNodeCapabilityHardRequirements(current, requirements(), now);
    assert.equal(result.eligible, false);
    assert.equal(result.requirements[0]?.state, 'unknown');
    assert.equal(result.requirements[0]?.reasonCode, 'evidence_below_minimum');
  });

  it('treats unsupported and unknown facts as unknown regardless of their value comparison', () => {
    const current = snapshot();
    current.capabilities[1] = {
      key: 'gpu.present', temporalClass: 'static', unit: 'none',
      evidence: { state: 'unsupported', source: 'node_probe', observedAt: collectedAt, expiresAt, reasonCode: 'device_not_detected' },
    };
    const result = evaluateNodeCapabilityHardRequirements(current, requirements(), now);
    assert.equal(result.eligible, false);
    assert.equal(result.requirements[1]?.state, 'unknown');
    assert.equal(result.requirements[1]?.reasonCode, 'device_not_detected');
  });

  it('treats stale snapshots, stale facts and max-age overruns as unknown', () => {
    const staleSnapshot = snapshot();
    const oldObservedAt = '2026-12-19T03:00:00.000Z';
    const oldExpiresAt = '2026-12-19T03:01:00.000Z';
    staleSnapshot.collectedAt = oldObservedAt;
    staleSnapshot.expiresAt = oldExpiresAt;
    staleSnapshot.freshnessTtlMs = 60_000;
    for (const fact of staleSnapshot.capabilities) {
      fact.evidence.observedAt = oldObservedAt;
      fact.evidence.expiresAt = oldExpiresAt;
    }
    const snapshotResult = evaluateNodeCapabilityHardRequirements(staleSnapshot, requirements(), now);
    assert.equal(snapshotResult.unknownCount, 2);
    assert.ok(snapshotResult.requirements.every((item) => item.reasonCode === 'snapshot_stale'));

    const staleFact = snapshot();
    staleFact.capabilities[0]!.evidence.expiresAt = '2026-12-19T04:00:20.000Z';
    const staleFactResult = evaluateNodeCapabilityHardRequirements(staleFact, requirements(), now);
    assert.equal(staleFactResult.requirements[0]?.reasonCode, 'evidence_stale');

    const maxAge = requirements();
    maxAge.hardRequirements[0]!.maxAgeMs = 1_000;
    const oldResult = evaluateNodeCapabilityHardRequirements(snapshot(), maxAge, now);
    assert.equal(oldResult.requirements[0]?.reasonCode, 'evidence_too_old');
  });

  it('distinguishes a fresh comparison failure from unknown evidence', () => {
    const current = snapshot();
    current.capabilities[0]!.value = 4;
    const result = evaluateNodeCapabilityHardRequirements(current, requirements(), now);
    assert.equal(result.eligible, false);
    assert.equal(result.requirements[0]?.state, 'unsatisfied');
    assert.equal(result.requirements[0]?.reasonCode, 'condition_not_met');
    assert.equal(result.requirements[1]?.state, 'satisfied');
  });

  it('preserves legitimate zero measurements and never substitutes zero for missing evidence', () => {
    const current = snapshot();
    const zeroRequirement = requirements({
      hardRequirements: [{ key: 'worker.queue.depth', operator: 'equals', value: 0, unit: 'count', minimumEvidenceState: 'probed' }],
    });
    const zeroResult = evaluateNodeCapabilityHardRequirements(current, zeroRequirement, now);
    assert.equal(zeroResult.eligible, true);
    const missing = { ...current, capabilities: current.capabilities.filter((fact) => fact.key !== 'worker.queue.depth') };
    const missingResult = evaluateNodeCapabilityHardRequirements(missing, zeroRequirement, now);
    assert.equal(missingResult.eligible, false);
    assert.equal(missingResult.requirements[0]?.state, 'unknown');
  });

  it('rejects invalid requirement sets and invalid evaluation timestamps', () => {
    const invalid = { ...requirements(), unexpected: true };
    const invalidSet = evaluateNodeCapabilityHardRequirements(snapshot(), invalid, now);
    assert.equal(invalidSet.validationStatus, 'invalid');
    assert.equal(invalidSet.eligible, false);
    assert.equal(invalidSet.reasonCode, 'requirements_invalid');
    const invalidTime = evaluateNodeCapabilityHardRequirements(snapshot(), requirements(), Number.NaN);
    assert.equal(invalidTime.validationStatus, 'invalid');
    assert.equal(invalidTime.eligible, false);
    assert.equal(invalidTime.reasonCode, 'evaluation_time_invalid');
    const outOfRangeTime = evaluateNodeCapabilityHardRequirements(snapshot(), requirements(), Number.MAX_VALUE);
    assert.equal(outOfRangeTime.eligible, false);
    assert.equal(outOfRangeTime.reasonCode, 'evaluation_time_invalid');
  });
});
