import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertDataPolicyCompliance,
  assertShellCommandPermission,
  assertToolPermission,
  PolicyViolationError,
  validateDispatchRequest,
} from '../../dispatcher/core/policy.js';
import {
  evaluateNodeCapabilityHardRequirements,
  type NodeCapabilityRequirementSetV1,
} from '../../dispatcher/core/node-capability-requirements.js';
import {
  validateNodeCapabilitySnapshotV1,
  type NodeCapabilityEvidenceV1,
  type NodeCapabilitySnapshotV1,
} from '../../dispatcher/core/node-capabilities.js';
import type { InferenceBackend, RoleDefinition } from '../../dispatcher/core/types.js';

const collectedAt = '2026-12-19T04:00:00.000Z';
const expiresAt = '2026-12-19T04:05:00.000Z';
const dynamicExpiresAt = '2026-12-19T04:01:00.000Z';
const now = Date.parse('2026-12-19T04:00:30.000Z');

function evidence(
  state: NodeCapabilityEvidenceV1['state'],
  source: NodeCapabilityEvidenceV1['source'],
  expiry = expiresAt,
): NodeCapabilityEvidenceV1 {
  return { state, source, observedAt: collectedAt, expiresAt: expiry };
}

function capableSnapshot(): NodeCapabilitySnapshotV1 {
  return {
    schemaVersion: 1,
    node: { id: 'node-gpu-01', trustZone: 'private_lan' },
    producer: { name: 'kestreldock', version: '0.4.7', probeVersion: '1.0.0' },
    collectedAt,
    expiresAt,
    freshnessTtlMs: 5 * 60_000,
    capabilities: [
      { key: 'gpu.present', temporalClass: 'static', unit: 'none', value: true, evidence: evidence('verified', 'verification_probe') },
      { key: 'tool.shell_exec.available', temporalClass: 'static', unit: 'none', value: true, evidence: evidence('probed', 'tool_discovery') },
      { key: 'model.local.available', temporalClass: 'dynamic', unit: 'none', value: true, evidence: evidence('probed', 'backend_health', dynamicExpiresAt) },
      { key: 'network.reachable', temporalClass: 'dynamic', unit: 'none', value: true, evidence: evidence('probed', 'node_probe', dynamicExpiresAt) },
    ],
  };
}

function capableRequirements(): NodeCapabilityRequirementSetV1 {
  return {
    schemaVersion: 1,
    hardRequirements: [
      { key: 'gpu.present', operator: 'equals', value: true, unit: 'none', minimumEvidenceState: 'verified' },
      { key: 'tool.shell_exec.available', operator: 'equals', value: true, unit: 'none', minimumEvidenceState: 'probed' },
      { key: 'model.local.available', operator: 'equals', value: true, unit: 'none', minimumEvidenceState: 'probed' },
      { key: 'network.reachable', operator: 'equals', value: true, unit: 'none', minimumEvidenceState: 'probed' },
    ],
    softPreferences: [],
  };
}

function toolWorkerRole(overrides: Record<string, unknown> = {}): RoleDefinition {
  return {
    id: 'test/tool_worker',
    group: 'test',
    name: 'tool_worker',
    description: 'Authorization boundary test role',
    source: 'builtin',
    groupEnabled: true,
    enabled: true,
    adapter: 'tool_worker',
    capability: null,
    data_policy: 'local_only',
    pre_pipeline: [],
    post_pipeline: [],
    soul: '',
    soulContent: '',
    skill_mode: 'explicit_only',
    skills: [],
    skillContents: [],
    tools: ['fs_read'],
    mcp_tools: [],
    sandbox_profile: 'readonly_local_only',
    write_access: 'none',
    permission_tier: 'read',
    timeout_seconds: 30,
    ...overrides,
  } as unknown as RoleDefinition;
}

describe('node capability and authorization boundary', () => {
  it('can establish hardware, tool, model and network eligibility without producing any grant', () => {
    const snapshot = capableSnapshot();
    assert.equal(validateNodeCapabilitySnapshotV1(snapshot), true);
    const result = evaluateNodeCapabilityHardRequirements(snapshot, capableRequirements(), now);
    assert.equal(result.validationStatus, 'valid');
    assert.equal(result.eligible, true);
    assert.equal(result.satisfiedCount, 4);
  });

  it('rejects permission, data-policy and sandbox fields from the capability snapshot contract', () => {
    const snapshot = capableSnapshot();
    for (const field of ['permission_tier', 'permissions', 'allowed_tools', 'data_policy', 'sandbox_profile', 'write_access']) {
      assert.equal(validateNodeCapabilitySnapshotV1({ ...snapshot, [field]: 'admin' }), false, `${field} must not be accepted as capability data`);
    }
    const withGrantFact = {
      ...snapshot,
      capabilities: [
        ...snapshot.capabilities,
        { key: 'permission.tier', temporalClass: 'static', unit: 'none', value: 'admin', evidence: evidence('declared', 'configuration') },
      ],
    };
    assert.equal(validateNodeCapabilitySnapshotV1(withGrantFact), false, 'permission grants are not registered node capabilities');
  });

  it('does not let a verified GPU or available shell tool elevate role permission at admission or execution', () => {
    const eligible = evaluateNodeCapabilityHardRequirements(capableSnapshot(), capableRequirements(), now).eligible;
    assert.equal(eligible, true);
    assert.throws(() => assertToolPermission('shell_exec', 'read', 'dispatch_admission'), PolicyViolationError);
    assert.throws(() => assertToolPermission('shell_exec', 'read', 'execution'), PolicyViolationError);
    assert.throws(() => assertToolPermission('custom_tool_run', 'write', 'execution'), PolicyViolationError);
    assert.throws(() => assertToolPermission('ops_deploy_release', 'execute', 'execution'), PolicyViolationError);
    assert.equal(assertToolPermission('fs_read', 'read', 'execution'), 'read');
  });

  it('does not let an available tool capability expand the role tools allowlist', () => {
    const role = toolWorkerRole({ permission_tier: 'admin', tools: ['fs_read'] });
    const request = {
      role: role.id,
      task: 'Use the available shell tool',
      inputs: { tool: 'shell_exec', tool_args: { command: 'nvidia-smi' } },
    };
    assert.throws(
      () => validateDispatchRequest(request, role, { defaultWorkspace: process.cwd(), maxWaitSeconds: 30 }),
      (error: unknown) => error instanceof PolicyViolationError && error.code === 'tool_not_allowed',
    );
  });

  it('keeps command escalation checks authoritative even when the node supports shell execution', () => {
    assert.equal(assertToolPermission('shell_exec', 'execute', 'execution'), 'execute');
    assert.throws(() => assertShellCommandPermission('npm run deploy', 'execute', 'execution'), PolicyViolationError);
    assert.equal(assertShellCommandPermission('npm run deploy', 'deploy', 'execution'), 'deploy');
  });

  it('keeps local-only data policy authoritative despite positive model and network capability evidence', () => {
    const role = toolWorkerRole({ data_policy: 'local_only' });
    const cloudBackend = {
      name: 'remote-test-backend',
      baseUrl: 'https://backend.invalid',
      isLocal: false,
    } as InferenceBackend;
    assert.equal(evaluateNodeCapabilityHardRequirements(capableSnapshot(), capableRequirements(), now).eligible, true);
    assert.throws(() => assertDataPolicyCompliance(role, cloudBackend), PolicyViolationError);
  });

  it('keeps sandbox selection in the role policy and rejects attempts to carry it in capability facts', () => {
    const role = toolWorkerRole({ sandbox_profile: 'readonly_local_only' });
    assert.equal(role.sandbox_profile, 'readonly_local_only');
    const snapshot = capableSnapshot();
    const withSandboxFact = {
      ...snapshot,
      capabilities: [
        ...snapshot.capabilities,
        { key: 'sandbox.profile', temporalClass: 'static', unit: 'none', value: 'worktree_rw_no_net', evidence: evidence('declared', 'configuration') },
      ],
    };
    assert.equal(validateNodeCapabilitySnapshotV1(withSandboxFact), false);
  });
});
