import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateWorkflowDefinitionV1,
  resolveWorkflowPlacementV1,
  fromLegacyAgentWorkflowSpec,
  type WorkflowDefinitionV1,
} from '../../dispatcher/pro/index.js';
import type { NodeCapabilitySnapshotV1 } from '../../dispatcher/core/node-capabilities.js';
import { AgentWorkflowSpecSchema } from '../../dispatcher/core/agent-workflow.js';

const COLLECTED_AT = '2026-12-19T04:00:00.000Z';
const EXPIRES_AT = '2026-12-19T04:05:00.000Z';
const DYNAMIC_EXPIRES_AT = '2026-12-19T04:01:00.000Z';
const NOW = Date.parse('2026-12-19T04:00:30.000Z');

function makeNodeSnapshot(
  nodeId: string,
  memoryBytes: number,
  gpuPresent: boolean,
): NodeCapabilitySnapshotV1 {
  return {
    schemaVersion: 1,
    node: { id: nodeId, trustZone: 'private_lan' },
    producer: { name: 'kestreldock', version: '0.4.11', probeVersion: '1.0.0' },
    collectedAt: COLLECTED_AT,
    expiresAt: EXPIRES_AT,
    freshnessTtlMs: 5 * 60_000,
    capabilities: [
      {
        key: 'gpu.present',
        temporalClass: 'static',
        unit: 'none',
        value: gpuPresent,
        evidence: {
          state: 'verified',
          source: 'verification_probe',
          observedAt: COLLECTED_AT,
          expiresAt: EXPIRES_AT,
        },
      },
      {
        key: 'memory.available_bytes',
        temporalClass: 'dynamic',
        unit: 'bytes',
        value: memoryBytes,
        evidence: {
          state: 'probed',
          source: 'node_probe',
          observedAt: COLLECTED_AT,
          expiresAt: DYNAMIC_EXPIRES_AT,
        },
      },
    ],
  };
}

function makeValidWorkflow(overrides: Partial<WorkflowDefinitionV1> = {}): WorkflowDefinitionV1 {
  return {
    schemaVersion: 1,
    workflowId: 'wf_code_review_v1',
    name: 'Code Review Pipeline',
    owner: 'platform-team',
    description: 'Typed multi-stage workflow with quality gate and approval.',
    tags: ['code-review', 'pro'],
    inputSchema: {
      fields: {
        repoPath: { type: 'string', required: true },
      },
    },
    outputSchema: {
      fields: {
        reportRef: { type: 'artifact_ref', required: true },
      },
    },
    permissionRequirements: {
      maxTier: 'write',
      requireHumanApprovalForWrites: true,
    },
    compatibility: {
      minKdkVersion: '0.4.11',
    },
    placement: {
      scope: 'fleet_portable',
      strategy: 'per_stage',
      defaultCapabilityRequirements: {
        schemaVersion: 1,
        hardRequirements: [
          {
            key: 'gpu.present',
            operator: 'equals',
            value: true,
            unit: 'none',
            minimumEvidenceState: 'verified',
          },
        ],
        softPreferences: [
          {
            key: 'memory.available_bytes',
            operator: 'greater_than_or_equal',
            value: 64_000_000_000,
            unit: 'bytes',
            minimumEvidenceState: 'probed',
            weight: 80,
          },
        ],
      },
    },
    maxParallel: 2,
    failurePolicy: 'stop',
    nodes: [
      {
        id: 'scout',
        kind: 'agent',
        dependsOn: [],
        agentId: 'coding/scout',
        taskPrompt: 'Scan repository structure.',
        requiredPermissionTier: 'read',
        inputMappings: {
          workspace: '$input.repoPath',
        },
      },
      {
        id: 'gate',
        kind: 'quality_gate',
        dependsOn: ['scout'],
        qualityGateValidatorIds: ['non_empty_output', 'required_artifacts'],
        inputMappings: {
          scoutSummary: '$node.scout.summary',
        },
      },
      {
        id: 'approve',
        kind: 'approval',
        dependsOn: ['gate'],
        approverPolicy: 'repo_maintainer',
      },
      {
        id: 'emit_report',
        kind: 'artifact',
        dependsOn: ['approve'],
        artifactName: 'review-report.md',
      },
    ],
    edges: [
      { from: 'scout', to: 'gate' },
      { from: 'gate', to: 'approve' },
      { from: 'approve', to: 'emit_report' },
    ],
    ...overrides,
  };
}

test('validateWorkflowDefinitionV1 accepts valid typed DAG and computes topological order, depth, and hash', () => {
  const wf = makeValidWorkflow();
  const res = validateWorkflowDefinitionV1(wf);
  assert.equal(res.ok, true);
  assert.deepEqual(res.topologicalOrder, ['scout', 'gate', 'approve', 'emit_report']);
  assert.equal(res.graphDepth, 4);
  assert.match(res.definitionHash ?? '', /^[a-f0-9]{64}$/);
});

test('validateWorkflowDefinitionV1 fails closed on cycles, unapproved subworkflows, permission escalation, and placement widening', () => {
  const broken = makeValidWorkflow({
    placement: {
      scope: 'node_restricted',
      strategy: 'single_node',
      allowedNodes: ['mac-m5'],
    },
    nodes: [
      {
        id: 'step_a',
        kind: 'agent',
        dependsOn: ['step_b'],
        agentId: 'coding/scout',
        taskPrompt: 'Step A',
        requiredPermissionTier: 'admin', // exceeds workflow maxTier ('write')
        allowedNodes: ['tokyo-vps'], // widens outside workflow allowedNodes ('mac-m5')
      },
      {
        id: 'step_b',
        kind: 'subworkflow',
        dependsOn: ['step_a'],
        subworkflowId: 'wf_nested',
        approvedSubworkflow: false, // unapproved subworkflow
      },
    ],
    edges: [],
  });

  const res = validateWorkflowDefinitionV1(broken);
  assert.equal(res.ok, false);
  const codes = new Set(res.issues.map((i) => i.code));
  assert.ok(codes.has('workflow_cycle_detected'));
  assert.ok(codes.has('node_permission_escalation'));
  assert.ok(codes.has('node_placement_widening'));
  assert.ok(codes.has('unapproved_subworkflow'));
  assert.ok(codes.has('single_node_placement_conflict'));
});

test('resolveWorkflowPlacementV1 resolves P13.7 hard/soft node capabilities and fails closed when no single node fits', () => {
  const candidates = [
    { nodeId: 'mac-m5', snapshot: makeNodeSnapshot('mac-m5', 128_000_000_000, true) },
    { nodeId: 'nanjing-vps', snapshot: makeNodeSnapshot('nanjing-vps', 16_000_000_000, false) },
  ];

  const wf = makeValidWorkflow({
    placement: {
      ...makeValidWorkflow().placement,
      strategy: 'single_node',
    },
  });

  const resolved = resolveWorkflowPlacementV1(wf, candidates, NOW);
  assert.equal(resolved.ok, true);
  assert.deepEqual(resolved.sharedEligibleNodeIds, ['mac-m5']);
  assert.equal(resolved.selectedSingleNodeId, 'mac-m5');
  assert.equal(resolved.stages.length, 4);
  assert.ok(resolved.stages[0]?.missingHardRequirements.some((r) => r.startsWith('gpu.present:')));

  // When only CPU-only node is available, hard requirement gpu.present fails closed
  const failed = resolveWorkflowPlacementV1(wf, [candidates[1]!], NOW);
  assert.equal(failed.ok, false);
  assert.ok(failed.issues.some((i) => i.code === 'unresolvable_stage_placement'));
  assert.ok(failed.issues.some((i) => i.code === 'no_common_single_node'));
});

test('fromLegacyAgentWorkflowSpec migrates P11.4 DAG specs into valid WorkflowDefinitionV1', () => {
  const legacy = AgentWorkflowSpecSchema.parse({
    version: 1,
    name: 'Legacy Review DAG',
    max_parallel: 2,
    failure_policy: 'stop',
    nodes: [
      { id: 'plan', task: 'Analyze codebase', agent_id: 'role:coding/scout', depends_on: [] },
      { id: 'review', task: 'Review changes', agent_id: 'role:coding/reviewer', depends_on: ['plan'] },
    ],
  });

  const migrated = fromLegacyAgentWorkflowSpec(legacy, {
    workflowId: 'wf_legacy_migrated',
    owner: 'ops-team',
  });

  const validation = validateWorkflowDefinitionV1(migrated);
  assert.equal(validation.ok, true);
  assert.equal(migrated.compatibility.migratedFromLegacySchemaVersion, 1);
  assert.deepEqual(validation.topologicalOrder, ['plan', 'review']);
  assert.equal(migrated.edges?.length, 1);
});
