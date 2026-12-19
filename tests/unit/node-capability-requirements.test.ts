import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  validateNodeCapabilityRequirementSetV1,
  MAX_NODE_CAPABILITY_HARD_REQUIREMENTS,
  MAX_NODE_CAPABILITY_SOFT_PREFERENCES,
  type NodeCapabilityRequirementSetV1,
} from '../../dispatcher/core/node-capability-requirements.js';

function validSet(): NodeCapabilityRequirementSetV1 {
  return {
    schemaVersion: 1,
    hardRequirements: [
      { key: 'cpu.logical_cores', operator: 'greater_than_or_equal', value: 8, unit: 'cores', minimumEvidenceState: 'probed' },
      { key: 'gpu.present', operator: 'equals', value: true, unit: 'none', minimumEvidenceState: 'verified' },
      { key: 'runtime.node.version', operator: 'exists', unit: 'none', minimumEvidenceState: 'declared' },
    ],
    softPreferences: [
      { key: 'memory.available_bytes', operator: 'greater_than_or_equal', value: 16_000_000_000, unit: 'bytes', minimumEvidenceState: 'probed', maxAgeMs: 60_000, weight: 80 },
      { key: 'accelerator.apis.available', operator: 'includes', value: 'cuda', unit: 'none', minimumEvidenceState: 'declared', weight: 20 },
    ],
  };
}

describe('NodeCapabilityRequirementSetV1', () => {
  it('accepts hard eligibility requirements and separately weighted soft preferences', () => {
    assert.equal(validateNodeCapabilityRequirementSetV1(validSet()), true);
  });
  it('accepts empty conditions as a list-all query', () => {
    assert.equal(validateNodeCapabilityRequirementSetV1({ schemaVersion: 1, hardRequirements: [], softPreferences: [] }), true);
  });
  it('rejects unknown fields, schema versions and non-array collections', () => {
    assert.equal(validateNodeCapabilityRequirementSetV1({ ...validSet(), secret: 'x' }), false);
    assert.equal(validateNodeCapabilityRequirementSetV1({ ...validSet(), schemaVersion: 2 }), false);
    assert.equal(validateNodeCapabilityRequirementSetV1({ schemaVersion: 1, hardRequirements: {}, softPreferences: [] }), false);
  });
  it('rejects unregistered keys and unit mismatches', () => {
    const unknown = validSet(); unknown.hardRequirements[0]!.key = 'cpu.unregistered_metric';
    assert.equal(validateNodeCapabilityRequirementSetV1(unknown), false);
    const wrongUnit = validSet(); wrongUnit.hardRequirements[0]!.unit = 'bytes';
    assert.equal(validateNodeCapabilityRequirementSetV1(wrongUnit), false);
  });
  it('restricts operators to the registered value type', () => {
    const badNumberOp = validSet(); badNumberOp.hardRequirements[0]!.operator = 'contains';
    assert.equal(validateNodeCapabilityRequirementSetV1(badNumberOp), false);
    const badListOp = validSet(); badListOp.softPreferences[1]!.operator = 'greater_than_or_equal';
    assert.equal(validateNodeCapabilityRequirementSetV1(badListOp), false);
  });
  it('requires exact value types and omits values only for exists', () => {
    const badValue = validSet(); badValue.hardRequirements[0]!.value = 'eight';
    assert.equal(validateNodeCapabilityRequirementSetV1(badValue), false);
    const existsWithValue = validSet(); existsWithValue.hardRequirements[2]!.value = '22';
    assert.equal(validateNodeCapabilityRequirementSetV1(existsWithValue), false);
    const equalityWithoutValue = validSet(); delete equalityWithoutValue.hardRequirements[0]!.value;
    assert.equal(validateNodeCapabilityRequirementSetV1(equalityWithoutValue), false);
  });
  it('requires an explicit supported minimum evidence state', () => {
    const unknown = validSet(); (unknown.hardRequirements[0] as unknown as Record<string, unknown>).minimumEvidenceState = 'unknown';
    assert.equal(validateNodeCapabilityRequirementSetV1(unknown), false);
    const missing = validSet(); delete (missing.hardRequirements[0] as Partial<typeof missing.hardRequirements[number]>).minimumEvidenceState;
    assert.equal(validateNodeCapabilityRequirementSetV1(missing), false);
  });
  it('bounds dynamic max-age more tightly than static max-age', () => {
    const dynamicTooLong = validSet(); dynamicTooLong.softPreferences[0]!.maxAgeMs = 5 * 60_000 + 1;
    assert.equal(validateNodeCapabilityRequirementSetV1(dynamicTooLong), false);
    const staticAllowed = validSet(); staticAllowed.hardRequirements[2]!.maxAgeMs = 24 * 60 * 60_000;
    assert.equal(validateNodeCapabilityRequirementSetV1(staticAllowed), true);
  });
  it('bounds soft weights and total condition counts', () => {
    const badWeight = validSet(); badWeight.softPreferences[0]!.weight = 101;
    assert.equal(validateNodeCapabilityRequirementSetV1(badWeight), false);
    const tooManyHard = validSet();
    tooManyHard.hardRequirements = Array.from({ length: MAX_NODE_CAPABILITY_HARD_REQUIREMENTS + 1 }, () => validSet().hardRequirements[0]!);
    assert.equal(validateNodeCapabilityRequirementSetV1(tooManyHard), false);
    const tooManySoft = validSet();
    tooManySoft.softPreferences = Array.from({ length: MAX_NODE_CAPABILITY_SOFT_PREFERENCES + 1 }, () => validSet().softPreferences[0]!);
    assert.equal(validateNodeCapabilityRequirementSetV1(tooManySoft), false);
  });
  it('rejects unsafe text values', () => {
    const unsafe = validSet();
    unsafe.hardRequirements[2] = { key: 'runtime.node.version', operator: 'equals', value: 'https://internal-node', unit: 'none', minimumEvidenceState: 'declared' };
    assert.equal(validateNodeCapabilityRequirementSetV1(unsafe), false);
  });
});
