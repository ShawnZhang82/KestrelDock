import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WorkflowVersionRegistry,
  createWorkflowRunSnapshot,
  evaluateWorkflowConditionExpression,
  executePureWorkflowNode,
  planWorkflowStageFailover,
  resolveNodeInputMappings,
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

function makeSnapshotForFailover() {
  const wf: WorkflowDefinitionV1 = {
    schemaVersion: 1,
    workflowId: 'wf_failover_test',
    name: 'Failover Test Workflow',
    owner: 'platform',
    description: 'Tests bounded stage failover.',
    tags: ['test'],
    inputSchema: { fields: { env: { type: 'string', required: true } } },
    outputSchema: { fields: {} },
    permissionRequirements: { maxTier: 'write' },
    compatibility: {},
    placement: {
      scope: 'fleet_portable',
      strategy: 'per_stage',
      defaultCapabilityRequirements: {
        schemaVersion: 1,
        hardRequirements: [
          { key: 'gpu.present', operator: 'equals', value: true, unit: 'none', minimumEvidenceState: 'verified' },
        ],
        softPreferences: [],
      },
    },
    maxParallel: 2,
    failurePolicy: 'stop',
    nodes: [
      {
        id: 'analyze',
        kind: 'agent',
        dependsOn: [],
        agentId: 'coding/scout',
        taskPrompt: 'Analyze repo',
      },
    ],
    edges: [],
  };

  const reg = new WorkflowVersionRegistry();
  reg.createDraft(wf, '1.0.0', '2026-12-19T14:00:00.000Z');
  reg.validateVersion('wf_failover_test', '1.0.0', '2026-12-19T14:00:01.000Z');
  const { record } = reg.publishVersion('wf_failover_test', '1.0.0', {
    nowIso: '2026-12-19T14:00:02.000Z',
  });

  const placement = resolveWorkflowPlacementV1(
    record.definition,
    [
      { nodeId: 'mac-m5', snapshot: makeNodeSnapshot('mac-m5') },
      { nodeId: 'mac-backup', snapshot: makeNodeSnapshot('mac-backup') },
    ],
    NOW,
  );
  assert.equal(placement.ok, true);

  const snapshot = createWorkflowRunSnapshot({
    runId: 'wfrun_failover_1',
    versionRecord: record,
    stageBindings: [{ nodeId: 'analyze', agentId: 'coding/scout', agentVersion: '1.0.0' }],
    placementResolution: placement,
    stageAssignments: [
      { nodeId: 'analyze', assignedNodeId: 'mac-m5', reason: 'initial', assignedAt: '2026-12-19T14:00:03.000Z' },
    ],
    nowIso: '2026-12-19T14:00:03.000Z',
  });
  return { wf, snapshot };
}

test('evaluateWorkflowConditionExpression safely evaluates comparisons and rejects disallowed syntax', () => {
  const inputs = { env: 'prod', threshold: 90 };
  const upstream = { gate: { score: 95, passed: true } };

  const pass = evaluateWorkflowConditionExpression(
    "$input.env == 'prod' && $node.gate.score >= 90 && $node.gate.passed",
    inputs,
    upstream,
  );
  assert.equal(pass.ok, true);
  assert.equal(pass.matched, true);

  const fail = evaluateWorkflowConditionExpression(
    "$input.env == 'staging' || $node.gate.score < 50",
    inputs,
    upstream,
  );
  assert.equal(fail.ok, true);
  assert.equal(fail.matched, false);

  const rejected = evaluateWorkflowConditionExpression('process.exit(1);', inputs, upstream);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.errorCode, 'disallowed_condition_characters');
});

test('executePureWorkflowNode handles condition, approval pause/grant/reject, and artifact SHA-256 verification', () => {
  const mapped = resolveNodeInputMappings(
    {
      id: 'pkg',
      kind: 'artifact',
      dependsOn: ['build'],
      artifactName: 'bundle.tar.gz',
      inputMappings: { sha256: '$node.build.sha256', env: '$input.env' },
    },
    { env: 'prod' },
    { build: { sha256: 'c'.repeat(64) } },
  );
  assert.equal(mapped.ok, true);
  assert.equal(mapped.resolved['env'], 'prod');

  const approvalNode = {
    id: 'approve_release',
    kind: 'approval' as const,
    dependsOn: [],
    approverPolicy: 'release_manager',
  };
  const paused = executePureWorkflowNode(approvalNode, {}, {});
  assert.equal(paused.status, 'awaiting_approval');

  const granted = executePureWorkflowNode(approvalNode, {}, {}, {
    status: 'approved',
    approverId: 'alice',
  });
  assert.equal(granted.status, 'succeeded');
  assert.equal(granted.reasonCode, 'approval_granted');

  const badArtifact = executePureWorkflowNode(
    {
      id: 'bad_art',
      kind: 'artifact',
      dependsOn: ['build'],
      artifactName: 'report.pdf',
      inputMappings: { sha256: '$node.build.sha256' },
    },
    {},
    { build: { sha256: 'not-hex' } },
  );
  assert.equal(badArtifact.status, 'failed');
  assert.equal(badArtifact.reasonCode, 'invalid_artifact_sha256');
});

test('planWorkflowStageFailover allows in-scope failover for safe retries and blocks uncertain dispatch outcomes or strict-local drift', () => {
  const { wf, snapshot } = makeSnapshotForFailover();
  const node = wf.nodes[0]!;

  // 1. Safe idempotent failure -> fails over to eligible in-scope node 'mac-backup'
  const failover = planWorkflowStageFailover({
    snapshot,
    node,
    failedNodeId: 'mac-m5',
    outcomeStatus: 'timed_out',
    attemptCount: 1,
    maxAttempts: 3,
    idempotencyClass: 'idempotent',
    dispatchedToWorker: true,
    nowIso: '2026-12-19T14:05:00.000Z',
  });
  assert.equal(failover.action, 'failover_eligible_node');
  assert.equal(failover.targetNodeId, 'mac-backup');
  assert.equal(failover.nextAttemptNumber, 2);
  assert.equal(failover.traceEvent.eventType, 'stage_failover_selected');

  // 2. Unknown dispatch outcome -> blocked to prevent duplicate dispatch
  const unknownOutcome = planWorkflowStageFailover({
    snapshot,
    node,
    failedNodeId: 'mac-m5',
    outcomeStatus: 'unknown_dispatch_outcome',
    attemptCount: 1,
    maxAttempts: 3,
    idempotencyClass: 'idempotent',
    dispatchedToWorker: true,
  });
  assert.equal(unknownOutcome.action, 'block_and_escalate');
  assert.equal(unknownOutcome.safeToRetry, false);
  assert.equal(unknownOutcome.reasonCode, 'unknown_dispatch_outcome_blocked');

  // 3. Dispatched agent with default unknown idempotency -> blocked
  const unknownIdem = planWorkflowStageFailover({
    snapshot,
    node,
    failedNodeId: 'mac-m5',
    outcomeStatus: 'failed',
    attemptCount: 1,
    maxAttempts: 3,
    dispatchedToWorker: true,
  });
  assert.equal(unknownIdem.action, 'block_and_escalate');
  assert.equal(unknownIdem.reasonCode, 'dispatched_unknown_replay_blocked');

  // 4. strict_local with unavailable pinned node -> must NOT drift to mac-backup
  const strictDriftBlocked = planWorkflowStageFailover({
    snapshot,
    node,
    failedNodeId: 'mac-m5',
    outcomeStatus: 'failed',
    attemptCount: 1,
    maxAttempts: 3,
    idempotencyClass: 'idempotent',
    dispatchedToWorker: false,
    dataLocality: 'strict_local',
    unavailableNodeIds: ['mac-m5'],
  });
  assert.equal(strictDriftBlocked.action, 'block_and_escalate');
  assert.equal(strictDriftBlocked.targetNodeId, null);
  assert.equal(strictDriftBlocked.reasonCode, 'strict_pin_node_unavailable');
});
