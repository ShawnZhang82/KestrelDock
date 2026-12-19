import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WorkflowVersionRegistry,
  checkWorkflowVersionCompatibility,
  createWorkflowRunSnapshot,
  recordStageReassignment,
  resolveWorkflowPlacementV1,
  type WorkflowDefinitionV1,
} from '../../dispatcher/pro/index.js';
import type { NodeCapabilitySnapshotV1 } from '../../dispatcher/core/node-capabilities.js';

const COLLECTED_AT = '2026-12-19T04:00:00.000Z';
const EXPIRES_AT = '2026-12-19T04:05:00.000Z';
const NOW = Date.parse('2026-12-19T04:00:30.000Z');

function makeNodeSnapshot(nodeId: string): NodeCapabilitySnapshotV1 {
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
        value: true,
        evidence: {
          state: 'verified',
          source: 'verification_probe',
          observedAt: COLLECTED_AT,
          expiresAt: EXPIRES_AT,
        },
      },
    ],
  };
}

function makeWorkflowDef(overrides: Partial<WorkflowDefinitionV1> = {}): WorkflowDefinitionV1 {
  return {
    schemaVersion: 1,
    workflowId: 'wf_release_audit',
    name: 'Release Audit',
    owner: 'platform-team',
    description: 'Audits release candidates before rollout.',
    tags: ['release'],
    inputSchema: {
      fields: {
        commitSha: { type: 'string', required: true },
      },
    },
    outputSchema: {
      fields: {
        passed: { type: 'boolean', required: true },
      },
    },
    permissionRequirements: {
      maxTier: 'read',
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
        softPreferences: [],
      },
    },
    maxParallel: 2,
    failurePolicy: 'stop',
    nodes: [
      {
        id: 'scan',
        kind: 'agent',
        dependsOn: [],
        agentId: 'coding/scout',
        taskPrompt: 'Scan commit diff.',
      },
      {
        id: 'verify',
        kind: 'quality_gate',
        dependsOn: ['scan'],
        qualityGateValidatorIds: ['non_empty_output'],
      },
    ],
    edges: [{ from: 'scan', to: 'verify' }],
    ...overrides,
  };
}

test('WorkflowVersionRegistry enforces lifecycle, prevents in-place mutation of published versions, checks compatibility, and supports rollback', () => {
  const registry = new WorkflowVersionRegistry();
  const defV1 = makeWorkflowDef();

  // Draft -> updateDraft -> validate -> publish
  const d1 = registry.createDraft(defV1, '1.0.0', '2026-12-19T14:00:00.000Z');
  assert.equal(d1.state, 'draft');

  const d1Updated = registry.updateDraft(
    'wf_release_audit',
    '1.0.0',
    makeWorkflowDef({ description: 'Audits release candidates with strict checks.' }),
    '2026-12-19T14:01:00.000Z',
  );
  assert.notEqual(d1Updated.definitionHash, d1.definitionHash);

  const v1Validated = registry.validateVersion('wf_release_audit', '1.0.0', '2026-12-19T14:02:00.000Z');
  assert.equal(v1Validated.state, 'validated');

  const { record: v1Published } = registry.publishVersion('wf_release_audit', '1.0.0', {
    nowIso: '2026-12-19T14:03:00.000Z',
  });
  assert.equal(v1Published.state, 'published');
  assert.equal(registry.getActivePublishedVersion('wf_release_audit')?.version, '1.0.0');

  // Published version cannot be mutated in place
  assert.throws(
    () => registry.updateDraft('wf_release_audit', '1.0.0', defV1),
    /Cannot mutate workflow/,
  );

  // Breaking v2 (adds required input + widens permission tier) blocked unless allowBreakingUpgrade=true
  const defV2Breaking = makeWorkflowDef({
    inputSchema: {
      fields: {
        commitSha: { type: 'string', required: true },
        releaseTicket: { type: 'string', required: true },
      },
    },
    permissionRequirements: { maxTier: 'write' },
  });
  const compat = checkWorkflowVersionCompatibility(v1Published.definition, defV2Breaking);
  assert.equal(compat.compatible, false);
  assert.equal(compat.requiresExplicitUpgrade, true);

  registry.createDraft(defV2Breaking, '2.0.0', '2026-12-19T14:04:00.000Z');
  registry.validateVersion('wf_release_audit', '2.0.0', '2026-12-19T14:05:00.000Z');
  assert.throws(
    () => registry.publishVersion('wf_release_audit', '2.0.0'),
    /breaking changes/,
  );

  const { record: v2Published } = registry.publishVersion('wf_release_audit', '2.0.0', {
    allowBreakingUpgrade: true,
    nowIso: '2026-12-19T14:06:00.000Z',
  });
  assert.equal(v2Published.state, 'published');
  assert.equal(registry.getActivePublishedVersion('wf_release_audit')?.version, '2.0.0');

  // Deprecate v1, then rollback to v1
  const v1Deprecated = registry.deprecateVersion(
    'wf_release_audit',
    '1.0.0',
    'Superseded by v2.0.0',
    '2026-12-19T14:07:00.000Z',
  );
  assert.equal(v1Deprecated.state, 'deprecated');

  const rolledBack = registry.rollbackToVersion(
    'wf_release_audit',
    '1.0.0',
    'v2.0.0 regression detected',
    '2026-12-19T14:08:00.000Z',
  );
  assert.equal(rolledBack.state, 'published');
  assert.equal(registry.getActivePublishedVersion('wf_release_audit')?.version, '1.0.0');

  // Deprecate and archive v2
  registry.deprecateVersion('wf_release_audit', '2.0.0', 'Rolled back', '2026-12-19T14:09:00.000Z');
  const v2Archived = registry.archiveVersion('wf_release_audit', '2.0.0', '2026-12-19T14:10:00.000Z');
  assert.equal(v2Archived.state, 'archived');
  assert.ok(registry.getAuditEvents('wf_release_audit').some((e) => e.action === 'rolled_back'));
});

test('createWorkflowRunSnapshot isolates in-flight runs from new published versions and preserves stage reassignment history', () => {
  const registry = new WorkflowVersionRegistry();
  const defV1 = makeWorkflowDef();
  registry.createDraft(defV1, '1.0.0', '2026-12-19T14:00:00.000Z');
  registry.validateVersion('wf_release_audit', '1.0.0', '2026-12-19T14:01:00.000Z');
  const { record: v1 } = registry.publishVersion('wf_release_audit', '1.0.0', {
    nowIso: '2026-12-19T14:02:00.000Z',
  });

  const placement = resolveWorkflowPlacementV1(
    v1.definition,
    [
      { nodeId: 'mac-m5', snapshot: makeNodeSnapshot('mac-m5') },
      { nodeId: 'mac-backup', snapshot: makeNodeSnapshot('mac-backup') },
    ],
    NOW,
  );
  assert.equal(placement.ok, true);

  const runSnapshot = createWorkflowRunSnapshot({
    runId: 'wfrun_001',
    versionRecord: v1,
    stageBindings: [
      {
        nodeId: 'scan',
        agentId: 'coding/scout',
        agentVersion: '1.1.0',
        roleBinding: 'coding/scout',
        modelId: 'qwen3-coder-next',
        backendName: 'omlx',
      },
      {
        nodeId: 'verify',
        workerToolName: 'result_verifier',
        workerToolVersion: '1.0.0',
      },
    ],
    placementResolution: placement,
    stageAssignments: [
      { nodeId: 'scan', assignedNodeId: 'mac-m5', reason: 'initial_placement', assignedAt: '2026-12-19T14:02:05.000Z' },
      { nodeId: 'verify', assignedNodeId: 'mac-m5', reason: 'initial_placement', assignedAt: '2026-12-19T14:02:05.000Z' },
    ],
    nowIso: '2026-12-19T14:02:05.000Z',
  });

  // Publish v1.1.0 while wfrun_001 is in flight -> snapshot must remain pinned to v1.0.0
  const defV11 = makeWorkflowDef({ description: 'Updated v1.1.0 description' });
  registry.createDraft(defV11, '1.1.0', '2026-12-19T14:03:00.000Z');
  registry.validateVersion('wf_release_audit', '1.1.0', '2026-12-19T14:03:01.000Z');
  registry.publishVersion('wf_release_audit', '1.1.0', { nowIso: '2026-12-19T14:03:02.000Z' });

  assert.equal(registry.getActivePublishedVersion('wf_release_audit')?.version, '1.1.0');
  assert.equal(runSnapshot.pinnedVersion, '1.0.0');
  assert.equal(runSnapshot.definition.description, 'Audits release candidates before rollout.');

  // Record stage reassignment -> preserves reassignment history and recomputes snapshotHash
  const reassigned = recordStageReassignment(runSnapshot, {
    nodeId: 'verify',
    fromNodeId: 'mac-m5',
    toNodeId: 'mac-backup',
    reason: 'mac-m5 under pressure',
    reassignedAt: '2026-12-19T14:04:00.000Z',
  });

  assert.notEqual(reassigned.snapshotHash, runSnapshot.snapshotHash);
  assert.equal(
    reassigned.placementSnapshot.stageAssignments.find((a) => a.nodeId === 'verify')?.assignedNodeId,
    'mac-backup',
  );
  assert.equal(reassigned.placementSnapshot.reassignmentHistory.length, 1);
  assert.equal(reassigned.placementSnapshot.reassignmentHistory[0]?.fromNodeId, 'mac-m5');
  assert.equal(reassigned.placementSnapshot.reassignmentHistory[0]?.toNodeId, 'mac-backup');
  // Original snapshot remains untouched
  assert.equal(runSnapshot.placementSnapshot.reassignmentHistory.length, 0);
});
