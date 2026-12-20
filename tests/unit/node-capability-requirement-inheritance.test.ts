import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateNodeCapabilityHardRequirements, mergeNodeCapabilityRequirementSetsV1, type NodeCapabilityRequirementSetV1 } from '../../dispatcher/core/node-capability-requirements.js';
import { AgentWorkflowSpecSchema } from '../../dispatcher/core/agent-workflow.js';

function requirement(key: string, operator: 'greater_than_or_equal' | 'equals', value: number | boolean, unit: 'cores' | 'none', minimumEvidenceState: 'probed' | 'verified') {
  return { key, operator, value, unit, minimumEvidenceState };
}

function set(hardRequirements: NodeCapabilityRequirementSetV1['hardRequirements']): NodeCapabilityRequirementSetV1 {
  return { schemaVersion: 1, hardRequirements, softPreferences: [] };
}

const parentCpu = requirement('cpu.logical_cores', 'greater_than_or_equal', 8, 'cores', 'probed');
const childCpuLooser = requirement('cpu.logical_cores', 'greater_than_or_equal', 2, 'cores', 'probed');
const childGpu = requirement('gpu.present', 'equals', true, 'none', 'verified');

describe('node capability requirement inheritance', () => {
  it('preserves parent hard requirements and appends child requirements', () => {
    const merged = mergeNodeCapabilityRequirementSetsV1(set([parentCpu]), set([childGpu]));
    assert.deepEqual(merged?.hardRequirements, [parentCpu, childGpu]);
  });

  it('retains the parent set when the child omits requirements', () => {
    assert.deepEqual(mergeNodeCapabilityRequirementSetsV1(set([parentCpu]), undefined), set([parentCpu]));
  });

  it('does not let a looser child condition replace the parent condition', () => {
    const merged = mergeNodeCapabilityRequirementSetsV1(set([parentCpu]), set([childCpuLooser]));
    assert.deepEqual(merged?.hardRequirements, [parentCpu, childCpuLooser]);
  });

  it('keeps the parent threshold authoritative when a child declares a looser threshold', () => {
    const merged = mergeNodeCapabilityRequirementSetsV1(set([parentCpu]), set([childCpuLooser]));
    const nowMs = Date.now();
    const observedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + 60_000).toISOString();
    const evaluation = evaluateNodeCapabilityHardRequirements({
      schemaVersion: 1,
      node: { id: 'test-node', trustZone: 'private_lan' },
      producer: { name: 'kestreldock', version: '0.4.11', probeVersion: '1.0.0' },
      collectedAt: observedAt,
      expiresAt,
      freshnessTtlMs: 60_000,
      capabilities: [{
        key: 'cpu.logical_cores', temporalClass: 'static', unit: 'cores', value: 4,
        evidence: { state: 'verified', source: 'verification_probe', observedAt, expiresAt },
      }],
    }, merged, nowMs);
    assert.equal(evaluation.eligible, false, 'four cores satisfy the child floor but cannot widen the parent floor of eight');
    assert.equal(evaluation.satisfiedCount, 1);
    assert.equal(evaluation.unsatisfiedCount, 1);
  });

  it('retains contradictory conditions so the combined set remains unsatisfiable rather than widened', () => {
    const stricterConflict = requirement('cpu.logical_cores', 'greater_than_or_equal', 64, 'cores', 'probed');
    const merged = mergeNodeCapabilityRequirementSetsV1(set([parentCpu]), set([stricterConflict]));
    assert.deepEqual(merged?.hardRequirements, [parentCpu, stricterConflict]);
  });

  it('rejects malformed parent or child requirements', () => {
    assert.throws(() => mergeNodeCapabilityRequirementSetsV1({ schemaVersion: 2 }, set([childGpu])), TypeError);
    assert.throws(() => mergeNodeCapabilityRequirementSetsV1(set([parentCpu]), { schemaVersion: 1, hardRequirements: [{}], softPreferences: [] }), TypeError);
  });

  it('rejects a merged set that exceeds the hard requirement limit', () => {
    const thirtyTwo = set(Array.from({ length: 32 }, () => parentCpu));
    assert.throws(() => mergeNodeCapabilityRequirementSetsV1(thirtyTwo, set([childGpu])), RangeError);
  });

  it('accepts valid workflow-level and node-level requirements and rejects malformed ones', () => {
    const base = {
      version: 1,
      nodes: [{ id: 'child', task: 'run', agent_id: 'role:general/tool_runner', depends_on: [] }],
    };
    assert.equal(AgentWorkflowSpecSchema.safeParse({
      ...base,
      capability_requirements: set([parentCpu]),
      nodes: [{ ...base.nodes[0], capability_requirements: set([childGpu]) }],
    }).success, true);
    assert.equal(AgentWorkflowSpecSchema.safeParse({
      ...base,
      capability_requirements: { schemaVersion: 2, hardRequirements: [], softPreferences: [] },
    }).success, false);
  });
});
