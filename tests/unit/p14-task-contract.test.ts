import assert from 'node:assert/strict';
import test from 'node:test';
import {
  freezeTaskContractSnapshot,
  fromLegacyDispatchRequest,
  TASK_CONTRACT_SCHEMA_VERSION,
  validateChildContractInheritance,
  validateTaskContractV1,
  type TaskContractV1,
} from '../../dispatcher/pro/index.js';

function makeValidContract(overrides: Partial<TaskContractV1> = {}): TaskContractV1 {
  return {
    schemaVersion: TASK_CONTRACT_SCHEMA_VERSION,
    contractId: 'ctr_parent_001',
    objective: 'Audit repository module boundaries',
    inputReferences: [{ kind: 'project', ref: 'kestreldock', readOnly: true }],
    acceptanceCriteria: ['All unit tests pass'],
    executionMode: 'agent',
    selector: { agentId: 'coding/reviewer' },
    placement: {
      scope: 'node_restricted',
      strategy: 'single_node',
      allowedNodes: ['mac-m5', 'kdk-hub'],
      allowedTrustZones: ['private_lan'],
      dataLocality: 'strict_local',
      capabilityRequirements: {
        schemaVersion: 1,
        hardRequirements: [
          {
            key: 'platform.os',
            operator: 'equals',
            value: 'darwin',
            unit: 'none',
            minimumEvidenceState: 'declared',
          },
        ],
        softPreferences: [],
      },
    },
    budget: {
      maxTurns: 10,
      maxToolCalls: 25,
      maxWallTimeMs: 120_000,
      maxTokens: 100_000,
      maxOutputBytes: 1_048_576,
      maxConcurrency: 2,
      maxRetries: 1,
    },
    dataPolicy: 'local_only',
    permissionScope: {
      maxTier: 'write',
      writeAccess: 'isolated_worktree',
      allowNetworkEgress: false,
      allowedTools: ['fs_read', 'rg_search', 'fs_edit'],
    },
    deadlineAt: '2026-12-20T00:00:00Z',
    constraintAuthorities: {
      objective: 'caller',
      acceptanceCriteria: 'caller',
      executionMode: 'caller',
      placement: 'caller',
      budget: 'caller',
      dataPolicy: 'role_policy',
      permissionScope: 'role_policy',
    },
    ...overrides,
  };
}

test('validateTaskContractV1 accepts a valid contract and freezes an immutable deterministic snapshot', () => {
  const contract = makeValidContract();
  const res = validateTaskContractV1(contract);
  assert.equal(res.ok, true);
  assert.deepEqual(res.issues, []);

  const snap1 = freezeTaskContractSnapshot(contract, { frozenAt: '2026-12-19T14:00:00Z' });
  const snap2 = freezeTaskContractSnapshot(contract, { frozenAt: '2026-12-19T14:00:00Z' });
  assert.equal(snap1.contractHash, snap2.contractHash);
  assert.match(snap1.contractHash, /^[a-f0-9]{64}$/);
  assert.equal(Object.isFrozen(snap1.contract), true);
  assert.equal(Object.isFrozen(snap1.contract.placement), true);
  assert.throws(() => {
    (snap1.contract as { objective: string }).objective = 'tampered';
  });
});

test('validateTaskContractV1 rejects conflicting selectors, missing placement bounds, and local_only cloud zone', () => {
  const conflict = makeValidContract({
    selector: {
      agentId: 'coding/reviewer',
      agentRequirements: { task_class: 'code_review' },
    },
  });
  const resConflict = validateTaskContractV1(conflict);
  assert.equal(resConflict.ok, false);
  assert.ok(resConflict.issues.some((i) => i.code === 'conflicting_selector'));

  const badPlacement = makeValidContract({
    placement: {
      scope: 'node_restricted',
      strategy: 'single_node',
      allowedTrustZones: ['public_cloud'],
      dataLocality: 'strict_local',
    },
  });
  const resPlacement = validateTaskContractV1(badPlacement);
  assert.equal(resPlacement.ok, false);
  assert.ok(resPlacement.issues.some((i) => i.code === 'missing_allowed_nodes'));
  assert.ok(resPlacement.issues.some((i) => i.code === 'data_policy_trust_zone_conflict'));

  const badWorkflow = makeValidContract({
    executionMode: 'workflow',
    selector: { role: 'coding/reviewer' },
  });
  assert.ok(validateTaskContractV1(badWorkflow).issues.some((i) => i.code === 'missing_workflow_selector'));
});

test('fromLegacyDispatchRequest preserves backward compatibility for tool_runner and agent requests', () => {
  const toolContract = fromLegacyDispatchRequest({
    role: 'general/tool_runner',
    task: 'Check git status',
    target_node: 'mac-m5',
    project: 'kestreldock',
    inputs: { tool: 'shell_exec', tool_args: { command: 'git status' } },
    timeout_seconds: 30,
  });
  assert.equal(validateTaskContractV1(toolContract).ok, true);
  assert.equal(toolContract.executionMode, 'deterministic');
  assert.equal(toolContract.placement.scope, 'node_restricted');
  assert.deepEqual(toolContract.placement.allowedNodes, ['mac-m5']);
  assert.equal(toolContract.budget.maxWallTimeMs, 30_000);

  const agentContract = fromLegacyDispatchRequest({
    role: 'coding/reviewer',
    task: 'Review diff',
    target_node: 'auto',
  });
  assert.equal(validateTaskContractV1(agentContract).ok, true);
  assert.equal(agentContract.executionMode, 'agent');
  assert.equal(agentContract.placement.scope, 'fleet_portable');
});

test('validateChildContractInheritance enforces strict non-escalation across placement, permissions, dataPolicy, and budget', () => {
  const parent = makeValidContract();
  const validChild = makeValidContract({
    contractId: 'ctr_child_ok',
    parentContractId: parent.contractId,
    placement: {
      scope: 'node_restricted',
      strategy: 'single_node',
      allowedNodes: ['mac-m5'],
      allowedTrustZones: ['private_lan'],
      dataLocality: 'strict_local',
    },
    budget: {
      maxTurns: 4,
      maxToolCalls: 10,
      maxWallTimeMs: 60_000,
      maxTokens: 20_000,
      maxOutputBytes: 262_144,
      maxConcurrency: 1,
      maxRetries: 0,
    },
    permissionScope: {
      maxTier: 'read',
      writeAccess: 'artifacts_only',
      allowNetworkEgress: false,
      allowedTools: ['fs_read'],
    },
    deadlineAt: '2026-12-19T23:00:00Z',
  });
  assert.equal(validateChildContractInheritance(parent, validChild).ok, true);

  const escalatedChild = makeValidContract({
    contractId: 'ctr_child_bad',
    dataPolicy: 'cloud_allowed',
    placement: {
      scope: 'fleet_portable',
      strategy: 'single_node',
      allowedNodes: ['mac-m5', 'tokyo-vps'],
      allowedTrustZones: ['private_lan', 'public_cloud'],
      dataLocality: 'any',
    },
    budget: {
      maxTurns: 20,
      maxToolCalls: 25,
      maxWallTimeMs: 120_000,
      maxTokens: 100_000,
      maxOutputBytes: 1_048_576,
      maxConcurrency: 2,
      maxRetries: 1,
    },
    permissionScope: {
      maxTier: 'deploy',
      writeAccess: 'isolated_worktree',
      allowNetworkEgress: true,
      allowedTools: ['fs_read', 'shell_exec'],
    },
    deadlineAt: '2026-12-21T00:00:00Z',
  });
  const check = validateChildContractInheritance(parent, escalatedChild);
  assert.equal(check.ok, false);
  const codes = new Set(check.violations.map((v) => v.code));
  assert.ok(codes.has('data_policy_widened'));
  assert.ok(codes.has('placement_scope_widened'));
  assert.ok(codes.has('allowed_nodes_widened'));
  assert.ok(codes.has('trust_zones_widened'));
  assert.ok(codes.has('permission_tier_escalated'));
  assert.ok(codes.has('network_egress_escalated'));
  assert.ok(codes.has('allowed_tools_widened'));
  assert.ok(codes.has('budget_widened'));
  assert.ok(codes.has('deadline_widened'));

  // Child cannot escalate writeAccess from isolated_worktree to workspace_direct
  const directEscalated = makeValidContract({
    contractId: 'ctr_child_direct',
    permissionScope: {
      maxTier: 'write',
      writeAccess: 'workspace_direct',
      allowNetworkEgress: false,
      allowedTools: ['fs_read', 'fs_write'],
    },
  });
  const directCheck = validateChildContractInheritance(parent, directEscalated);
  assert.equal(directCheck.ok, false);
  assert.ok(directCheck.violations.some((v) => v.code === 'write_access_escalated'));
});
