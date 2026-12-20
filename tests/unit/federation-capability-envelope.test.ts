import assert from 'node:assert/strict';
import test from 'node:test';
import type { NodeCapabilityRequirementSetV1 } from '../../dispatcher/core/node-capability-requirements.js';
import {
  createFederationCapabilityEnvelope,
  verifyFederationCapabilityEnvelope,
} from '../../dispatcher/core/federation-capability-envelope.js';

const secret = 'federation-capability-secret-with-at-least-32-bytes';
const args = {
  role: 'coding/tester',
  task: 'verify inherited capability constraints',
  inputs: { workspace: '/srv/work', nested: { z: 2, a: 1 } },
};
const requirements: NodeCapabilityRequirementSetV1 = {
  schemaVersion: 1 as const,
  hardRequirements: [{ key: 'cpu.logical_cores', operator: 'greater_than_or_equal' as const, value: 8, unit: 'cores', minimumEvidenceState: 'probed' as const }],
  softPreferences: [],
};

function create(nowMs = 100_000): string {
  return createFederationCapabilityEnvelope({
    origin_node_id: 'hub-node',
    principal_id: 'workflow-parent',
    tenant_id: 'tenant:team-a',
    tool_name: 'dispatch_task',
    arguments: args,
    requirements,
  }, secret, { nowMs, ttlSeconds: 60 });
}

test('capability envelope authenticates identity, tenant, requirements and exact dispatch arguments', () => {
  const token = create();
  const verified = verifyFederationCapabilityEnvelope(token, secret, {
    toolName: 'dispatch_task',
    arguments: { ...args, inputs: { workspace: '/srv/work', nested: { a: 1, z: 2 } } },
    nowMs: 120_000,
  });
  assert.equal(verified.origin_node_id, 'hub-node');
  assert.equal(verified.principal_id, 'workflow-parent');
  assert.equal(verified.tenant_id, 'tenant:team-a');
  assert.deepEqual(verified.requirements, requirements);
});

test('capability envelope rejects wrong keys, tampering, expiry and mismatched task arguments', () => {
  const token = create();
  assert.throws(() => verifyFederationCapabilityEnvelope(token, 'wrong-secret-with-at-least-32-bytes', {
    toolName: 'dispatch_task', arguments: args, nowMs: 120_000,
  }), /signature/);
  assert.throws(() => verifyFederationCapabilityEnvelope(token + 'x', secret, {
    toolName: 'dispatch_task', arguments: args, nowMs: 120_000,
  }), /signature|envelope/);
  assert.throws(() => verifyFederationCapabilityEnvelope(token, secret, {
    toolName: 'dispatch_task', arguments: { ...args, task: 'altered task' }, nowMs: 120_000,
  }), /binding mismatch/);
  assert.throws(() => verifyFederationCapabilityEnvelope(token, secret, {
    toolName: 'list_nodes', arguments: args, nowMs: 120_000,
  }), /only permits dispatch_task/);
  assert.throws(() => verifyFederationCapabilityEnvelope(token, secret, {
    toolName: 'dispatch_task', arguments: args, nowMs: 161_000,
  }), /expired/);
});

test('capability envelope rejects invalid requirements and malformed identity claims', () => {
  assert.throws(() => createFederationCapabilityEnvelope({
    origin_node_id: 'hub-node', principal_id: 'workflow-parent', tenant_id: '../other',
    tool_name: 'dispatch_task', arguments: args, requirements,
  }, secret), /tenant_id/);
  assert.throws(() => createFederationCapabilityEnvelope({
    origin_node_id: 'hub-node', principal_id: 'workflow-parent', tenant_id: null,
    tool_name: 'dispatch_task', arguments: args,
    requirements: { schemaVersion: 1, hardRequirements: [{ key: 'unknown.key', operator: 'greater_than_or_equal', value: 1, unit: 'none', minimumEvidenceState: 'probed' }], softPreferences: [] } as never,
  }, secret), /requirements/);
  assert.throws(() => createFederationCapabilityEnvelope({
    origin_node_id: 'hub-node', principal_id: 'workflow-parent', tenant_id: null,
    tool_name: 'list_nodes' as never, arguments: args, requirements,
  }, secret), /tool name/);
});
