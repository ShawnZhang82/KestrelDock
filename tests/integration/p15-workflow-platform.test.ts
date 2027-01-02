import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { GatewayAuthStore } from '../../dispatcher/core/remote-server.js';
import { buildMcpToolDefinitions } from '../../dispatcher/core/mcp-server.js';
import { getMcpToolGroup } from '../../dispatcher/core/mcp-tool-groups.js';
import type { WorkflowDefinitionRecord } from '../../dispatcher/core/workflow-platform-hook.js';
import { buildNodeCapabilitySnapshotFromSources } from '../../dispatcher/core/node-capability-sources.js';
import { recordStageReassignment } from '../../dispatcher/pro/workflow-versioning.js';
import type { InferenceBackend, NodeWorkerHealthProfile } from '../../dispatcher/core/types.js';
import {
  createWorkflowTestHarness,
  makeSha256,
  makeSyntheticCapabilityCandidate,
  type WorkflowTestHarness,
} from '../helpers/workflow-harness.js';

function makeBaseDefinition(
  overrides: Partial<WorkflowDefinitionRecord> = {},
): WorkflowDefinitionRecord {
  return {
    schemaVersion: 1,
    workflowId: 'demo.pipeline',
    name: 'Demo Pipeline',
    owner: 'platform',
    description: 'Typed workflow test definition',
    tags: ['test', 'p15'],
    inputSchema: {
      fields: {
        brief: { type: 'string', required: true },
        publish: { type: 'boolean', required: false },
      },
    },
    outputSchema: {
      fields: {
        package: { type: 'artifact_ref', required: true },
      },
    },
    permissionRequirements: {
      maxTier: 'execute',
      allowedTools: ['shell_exec', 'fs_read'],
    },
    compatibility: { minKdkVersion: '0.4.13' },
    placement: {
      scope: 'fleet_portable',
      strategy: 'per_stage',
    },
    maxParallel: 2,
    failurePolicy: 'stop',
    nodes: [
      {
        id: 'step_extract',
        kind: 'worker_tool',
        dependsOn: [],
        toolName: 'shell_exec',
        toolArgs: { command: 'pwd' },
        inputMappings: { brief: '$input.brief' },
      },
    ],
    edges: [],
    ...overrides,
  };
}

describe('P15 Workflow Platform Core end-to-end integration', () => {
  let harness: WorkflowTestHarness | null = null;

  afterEach(async () => {
    await harness?.cleanup();
    harness = null;
  });

  it('P15.1 + P15.2: validates definitions without executing, migrates legacy DAGs, enforces version immutability/compatibility/rollback, and pins snapshots', async () => {
    harness = await createWorkflowTestHarness();
    const d = harness.dispatcher;

    // 1. Invalid graph (cycle + unapproved subworkflow) fails closed without executing
    const invalidDef = makeBaseDefinition({
      workflowId: 'invalid.cycle',
      nodes: [
        { id: 'a', kind: 'worker_tool', dependsOn: ['b'], toolName: 'shell_exec' },
        { id: 'b', kind: 'subworkflow', dependsOn: ['a'], subworkflowId: 'other.wf', approvedSubworkflow: false },
      ],
    });
    const invalidCheck = await d.validateWorkflowDefinition(invalidDef);
    assert.equal(invalidCheck.validation.ok, false);
    assert.ok(invalidCheck.validation.issues.some((i) => i.code === 'workflow_cycle_detected'));
    assert.ok(invalidCheck.validation.issues.some((i) => i.code === 'unapproved_subworkflow'));

    // 2. Migrate legacy P11.4 AgentWorkflowSpec cleanly
    const migrated = d.migrateLegacyWorkflowSpec(
      {
        version: 1,
        name: 'Legacy Pipeline',
        max_parallel: 2,
        failure_policy: 'stop',
        nodes: [
          { id: 'n1', depends_on: [], agent_id: 'builtin:general/tool_runner', task: 'Step 1' },
          { id: 'n2', depends_on: ['n1'], agent_id: 'builtin:general/tool_runner', task: 'Step 2' },
        ],
      },
      { workflowId: 'legacy.migrated', owner: 'platform' },
    );
    const migVal = await d.validateWorkflowDefinition(migrated);
    assert.equal(migVal.validation.ok, true);
    assert.equal(migrated.compatibility.migratedFromLegacySchemaVersion, 1);

    // 3. Version lifecycle: draft -> update -> validate -> publish -> immutability -> breaking check -> rollback -> deprecate -> archive
    const v1 = makeBaseDefinition({ workflowId: 'ver.lifecycle' });
    d.createWorkflowDraft(v1, '1.0.0');
    d.updateWorkflowDraft('ver.lifecycle', '1.0.0', { ...v1, description: 'Updated v1 draft' });
    d.validateWorkflowVersion('ver.lifecycle', '1.0.0');
    const pub1 = d.publishWorkflowVersion('ver.lifecycle', '1.0.0');
    assert.equal(pub1.record.state, 'published');
    assert.equal(pub1.record.active, true);

    // Published version cannot be mutated in place
    assert.throws(() => d.updateWorkflowDraft('ver.lifecycle', '1.0.0', v1), /Cannot mutate/);

    // Breaking v2 (removed input field 'brief') rejected unless allowBreakingUpgrade=true
    const v2Breaking = makeBaseDefinition({
      workflowId: 'ver.lifecycle',
      inputSchema: { fields: { new_required: { type: 'string', required: true } } },
      nodes: [{ id: 'step_extract', kind: 'worker_tool', dependsOn: [], toolName: 'shell_exec' }],
    });
    d.createWorkflowDraft(v2Breaking, '2.0.0');
    d.validateWorkflowVersion('ver.lifecycle', '2.0.0');
    assert.throws(() => d.publishWorkflowVersion('ver.lifecycle', '2.0.0'), /breaking changes/);

    // Start a run pinned to v1.0.0 BEFORE publishing v2.0.0
    const cpuNode = makeSyntheticCapabilityCandidate({ nodeId: 'cpu-node-1' });
    const runV1 = await d.startWorkflowRun('ver.lifecycle', {
      inputs: { brief: 'hello v1' },
      placementCandidates: [cpuNode],
      stageExecutorOverride: async () => ({ status: 'succeeded', output: { ok: true } }),
    });
    const doneV1 = await d.waitForWorkflowRun(runV1.runId, 10);
    assert.equal(doneV1?.pinnedVersion, '1.0.0');

    // Now explicitly publish v2.0.0 -> v1 run snapshot remains unchanged!
    const pub2 = d.publishWorkflowVersion('ver.lifecycle', '2.0.0', { allowBreakingUpgrade: true });
    assert.equal(pub2.record.active, true);
    const refetchedV1 = d.getWorkflowRun(runV1.runId);
    assert.equal(refetchedV1?.pinnedVersion, '1.0.0');
    assert.equal(refetchedV1?.snapshot.definitionHash, pub1.record.definitionHash);

    // Deprecate inactive v1 -> archive v1 -> rollback active back to v2? Rollback to v1 while deprecated works!
    d.deprecateWorkflowVersion('ver.lifecycle', '1.0.0', 'Superseded by 2.0.0');
    const rolled = d.rollbackWorkflowVersion('ver.lifecycle', '1.0.0', 'Regression in 2.0.0');
    assert.equal(rolled.active, true);
    assert.equal(rolled.state, 'published');
    d.deprecateWorkflowVersion('ver.lifecycle', '2.0.0', 'Rolled back');
    const archived2 = d.archiveWorkflowVersion('ver.lifecycle', '2.0.0');
    assert.equal(archived2.state, 'archived');
  });

  it('P15.3: supports fleet_portable, pool_restricted, node_restricted, per_stage distributed placement, stale telemetry rejection, bounded failover, strict pin no-drift, and unknown_dispatch_outcome blocking', async () => {
    harness = await createWorkflowTestHarness();
    const d = harness.dispatcher;
    const nowMs = Date.now();

    const gpuNodeA = makeSyntheticCapabilityCandidate({ nodeId: 'gpu-a', gpu: true, tools: ['shell_exec', 'ffmpeg'], nowMs });
    const gpuNodeB = makeSyntheticCapabilityCandidate({ nodeId: 'gpu-b', gpu: true, tools: ['shell_exec', 'ffmpeg'], nowMs });
    const cpuNode = makeSyntheticCapabilityCandidate({ nodeId: 'cpu-1', gpu: false, tools: ['shell_exec'], nowMs });
    const staleGpu = makeSyntheticCapabilityCandidate({ nodeId: 'gpu-stale', gpu: true, stale: true, nowMs });
    const offlineGpu = makeSyntheticCapabilityCandidate({ nodeId: 'gpu-offline', offline: true, nowMs });

    // 1. Distributed per-stage workflow: stage 1 runs on CPU/general, stage 2 requires GPU, stage 3 runs on media tool
    const distDef = makeBaseDefinition({
      workflowId: 'het.per_stage',
      placement: { scope: 'fleet_portable', strategy: 'per_stage' },
      nodes: [
        {
          id: 'script',
          kind: 'worker_tool',
          dependsOn: [],
          toolName: 'shell_exec',
        },
        {
          id: 'render',
          kind: 'worker_tool',
          dependsOn: ['script'],
          toolName: 'ffmpeg',
          capabilityRequirements: {
            schemaVersion: 1,
            hardRequirements: [{ key: 'gpu.present', operator: 'equals', value: true, unit: 'none', minimumEvidenceState: 'verified' }],
            softPreferences: [],
          },
        },
      ],
    });
    harness.publishWorkflow(distDef, '1.0.0');

    // Stale/offline-only candidates fail closed
    await assert.rejects(
      () =>
        d.startWorkflowRun('het.per_stage', {
          inputs: { brief: 'test' },
          placementCandidates: [cpuNode, staleGpu, offlineGpu],
          nowMs,
        }),
      (err: unknown) =>
        err instanceof Error
        && (err as { code?: string }).code === 'workflow_placement_unresolvable',
    );

    // Bounded in-scope failover: render fails on first GPU node -> fails over to second eligible GPU node!
    const triedRenderNodes: string[] = [];
    const runFailover = await d.startWorkflowRun('het.per_stage', {
      inputs: { brief: 'failover test' },
      placementCandidates: [cpuNode, gpuNodeA, gpuNodeB, offlineGpu],
      maxStageAttempts: 2,
      stageIdempotencyOverrides: { script: 'idempotent', render: 'idempotent' },
      nowMs,
      stageExecutorOverride: async ({ node, assignedNodeId, attempt }) => {
        if (node.id === 'render') {
          triedRenderNodes.push(assignedNodeId);
          if (attempt === 1) {
            return { status: 'failed', errorCode: 'gpu_oom', errorMessage: 'Transient GPU error', dispatchedToWorker: true };
          }
        }
        return { status: 'succeeded', output: { executedOn: assignedNodeId } };
      },
    });
    const doneFailover = await d.waitForWorkflowRun(runFailover.runId, 10);
    assert.ok(doneFailover);
    harness.assertGoldenRun(doneFailover, {
      status: 'succeeded',
      pinnedVersion: '1.0.0',
      stageStatuses: { script: 'succeeded', render: 'succeeded' },
    });
    assert.equal(triedRenderNodes.length, 2);
    assert.notEqual(triedRenderNodes[0], triedRenderNodes[1]);
    assert.equal(doneFailover.snapshot.placementSnapshot.reassignmentHistory.length, 1);
    const events = d.getWorkflowRunEvents(doneFailover.runId, 100, 0)!.events;
    assert.ok(events.some((e) => e.eventType === 'stage_failover_selected'));
    assert.ok(events.some((e) => e.eventType === 'stage_reassigned'));

    // 2. pool_restricted rejects out-of-pool nodes
    const poolDef = makeBaseDefinition({
      workflowId: 'het.pool',
      placement: { scope: 'pool_restricted', strategy: 'single_node', allowedPools: ['gpu-prod'] },
    });
    harness.publishWorkflow(poolDef, '1.0.0');
    const poolRun = await d.startWorkflowRun('het.pool', {
      inputs: { brief: 'pool test' },
      placementCandidates: [cpuNode, gpuNodeA],
      nodePoolsByNodeId: { 'cpu-1': ['cpu-dev'], 'gpu-a': ['gpu-prod'] },
      nowMs,
      stageExecutorOverride: async ({ assignedNodeId }) => ({ status: 'succeeded', output: { node: assignedNodeId } }),
    });
    const donePool = await d.waitForWorkflowRun(poolRun.runId, 10);
    harness.assertGoldenRun(donePool!, {
      status: 'succeeded',
      pinnedVersion: '1.0.0',
      stageStatuses: { step_extract: 'succeeded' },
      allowedNodes: ['gpu-a'],
    });

    // 3. node_restricted / strict_local NEVER silently drifts; unknown_dispatch_outcome NEVER auto-replays
    const pinDef = makeBaseDefinition({
      workflowId: 'het.strict_pin',
      placement: { scope: 'node_restricted', strategy: 'single_node', allowedNodes: ['gpu-a'] },
    });
    harness.publishWorkflow(pinDef, '1.0.0');
    let unknownAttempts = 0;
    const unknownRun = await d.startWorkflowRun('het.strict_pin', {
      inputs: { brief: 'no replay' },
      placementCandidates: [gpuNodeA, gpuNodeB],
      maxStageAttempts: 3,
      dataLocality: 'strict_local',
      nowMs,
      stageExecutorOverride: async () => {
        unknownAttempts += 1;
        return { status: 'unknown_dispatch_outcome', errorCode: 'network_drop', dispatchedToWorker: true };
      },
    });
    const doneUnknown = await d.waitForWorkflowRun(unknownRun.runId, 10);
    assert.equal(doneUnknown?.status, 'failed');
    assert.equal(unknownAttempts, 1, 'unknown_dispatch_outcome must NEVER auto-replay');
  });

  it('P15.3: executes parallel fan-out/fan-in, condition branching, approval pause/resume, approved subworkflow, and restart recovery', async () => {
    harness = await createWorkflowTestHarness();
    const d = harness.dispatcher;
    const node = makeSyntheticCapabilityCandidate({ nodeId: 'node-1' });

    // Publish an approved subworkflow first
    const childDef = makeBaseDefinition({
      workflowId: 'child.pack',
      inputSchema: { fields: { item: { type: 'string', required: true } } },
      nodes: [{ id: 'pack', kind: 'worker_tool', dependsOn: [], toolName: 'shell_exec', inputMappings: { item: '$input.item' } }],
    });
    harness.publishWorkflow(childDef, '1.0.0');

    // Parent workflow with parallel fan-out, condition branch, approval gate, and subworkflow
    const parentDef = makeBaseDefinition({
      workflowId: 'parent.mixed',
      maxParallel: 2,
      nodes: [
        { id: 'fan_a', kind: 'worker_tool', dependsOn: [], toolName: 'shell_exec' },
        { id: 'fan_b', kind: 'worker_tool', dependsOn: [], toolName: 'shell_exec' },
        {
          id: 'check_publish',
          kind: 'condition',
          dependsOn: ['fan_a', 'fan_b'],
          conditionExpression: '$input.publish == true',
        },
        {
          id: 'skip_branch',
          kind: 'worker_tool',
          dependsOn: ['check_publish'],
          toolName: 'shell_exec',
        },
        {
          id: 'human_gate',
          kind: 'approval',
          dependsOn: ['check_publish'],
          approverPolicy: 'release_manager',
        },
        {
          id: 'invoke_child',
          kind: 'subworkflow',
          dependsOn: ['human_gate'],
          subworkflowId: 'child.pack',
          subworkflowVersion: '1.0.0',
          approvedSubworkflow: true,
          inputMappings: { item: '$input.brief' },
        },
      ],
      edges: [
        { from: 'check_publish', to: 'skip_branch', condition: 'false' },
        { from: 'check_publish', to: 'human_gate', condition: 'true' },
      ],
    });
    harness.publishWorkflow(parentDef, '1.0.0');

    const started = await d.startWorkflowRun('parent.mixed', {
      inputs: { brief: 'launch-video', publish: true },
      placementCandidates: [node],
      stageExecutorOverride: async ({ node: n }) => ({ status: 'succeeded', output: { ran: n.id } }),
    });
    const paused = await d.waitForWorkflowRun(started.runId, 10);
    assert.equal(paused?.status, 'awaiting_approval');
    assert.equal(paused?.stages['fan_a']?.status, 'succeeded');
    assert.equal(paused?.stages['fan_b']?.status, 'succeeded');
    assert.equal(paused?.stages['skip_branch']?.status, 'skipped');
    assert.equal(paused?.stages['human_gate']?.status, 'awaiting_approval');

    // Approve human gate -> subworkflow executes -> parent succeeds
    d.approveWorkflowStage(started.runId, 'human_gate', {
      status: 'approved',
      approverId: 'operator-shawn',
      note: 'Cleared for delivery',
    });
    const finished = await d.waitForWorkflowRun(started.runId, 10);
    harness.assertGoldenRun(finished!, {
      status: 'succeeded',
      pinnedVersion: '1.0.0',
      stageStatuses: {
        fan_a: 'succeeded',
        fan_b: 'succeeded',
        check_publish: 'succeeded',
        skip_branch: 'skipped',
        human_gate: 'succeeded',
        invoke_child: 'succeeded',
      },
    });
    assert.ok(finished?.stages['invoke_child']?.childWorkflowRunId);

    // Restart recovery: simulate an interrupted running workflow in SQLite -> init() marks it partial without replay
    // (Create a distinct running record rather than mutating the terminal succeeded run, honoring BUG-148 immutability.)
    const interruptedRunId = `${started.runId}_restart_sim`;
    d.stateStore.createWorkflowRun({
      ...finished!,
      runId: interruptedRunId,
      status: 'running',
      finishedAt: null,
    });
    const reopened = await harness.reopenDispatcher();
    const recovered = reopened.getWorkflowRun(interruptedRunId);
    assert.equal(recovered?.status, 'partial');
    assert.equal(recovered?.errorCode, 'dispatcher_restarted_workflow_partial');
  });

  it('P15.4 + P15.5: enforces artifact lineage, cross-node transfer policy, retention policy, and quality gate bounded rework / delivery blocking', async () => {
    harness = await createWorkflowTestHarness();
    const d = harness.dispatcher;
    const node = makeSyntheticCapabilityCandidate({ nodeId: 'node-render-1' });

    // Workflow: generate -> quality_gate (reworks once on failure!) -> package artifact
    const gatedDef = makeBaseDefinition({
      workflowId: 'promo.gated',
      nodes: [
        { id: 'generate', kind: 'worker_tool', dependsOn: [], toolName: 'shell_exec' },
        {
          id: 'qa_gate',
          kind: 'quality_gate',
          dependsOn: ['generate'],
          qualityGateValidatorIds: ['technical_check'],
        },
        {
          id: 'deliverable',
          kind: 'artifact',
          dependsOn: ['qa_gate'],
          artifactName: 'promo_final.mp4',
        },
      ],
    });
    harness.publishWorkflow(gatedDef, '1.0.0', 'tenant-alpha');

    let genAttempts = 0;
    const run = await d.startWorkflowRun('promo.gated', {
      inputs: { brief: 'Winter promo' },
      tenantId: 'tenant-alpha',
      placementCandidates: [node],
      qualityGatePolicies: {
        qa_gate: {
          gateId: 'gate_promo_qa',
          requireTechnicalValidity: true,
          requireContentQuality: true,
          minContentQualityScore: 80,
          impactFlags: [],
          maxReworkIterations: 1,
          escalateOnReworkExhausted: true,
        },
      },
      stageExecutorOverride: async ({ node: n }) => {
        if (n.id === 'generate') {
          genAttempts += 1;
          return {
            status: 'succeeded',
            output: { draft: genAttempts },
            artifacts: [
              {
                name: `draft_${genAttempts}.mp4`,
                sha256: makeSha256(`draft_${genAttempts}`),
                sizeBytes: 2048,
                mimeType: 'video/mp4',
              },
            ],
          };
        }
        if (n.id === 'qa_gate') {
          const accepted = genAttempts >= 2;
          return {
            status: 'succeeded',
            verificationResult: {
              schemaVersion: 1,
              decisionScope: 'per_run_acceptance',
              contractId: 'ctr_qa',
              runId: 'run_qa',
              accepted,
              outcome: accepted ? 'accepted' : 'rejected',
              agentDeclaredSuccess: true,
              selfDeclarationOverridden: !accepted,
              evidence: [],
              failedChecks: accepted ? [] : ['bitrate_check'],
              uncoveredCriteria: [],
              qualityMetricsIsolation: {
                separatedFromHistoricalQualityMetrics: true,
                mutatesHistoricalMetrics: false,
                historicalMetricsUsedForAcceptance: false,
              },
              decidedAt: new Date().toISOString(),
              decisionHash: makeSha256(`qa_${genAttempts}`),
            },
            semanticEvaluation: {
              evaluatorAgentId: 'qa_reviewer',
              evaluatorRunId: `eval_${genAttempts}`,
              score: accepted ? 92 : 60,
              status: accepted ? 'passed' : 'failed',
              rationale: accepted ? 'Matches brief' : 'Missing product spec',
              evaluatedAt: new Date().toISOString(),
            },
          };
        }
        return null;
      },
    });
    const done = await d.waitForWorkflowRun(run.runId, 10, 'tenant-alpha');
    harness.assertGoldenRun(done!, {
      status: 'succeeded',
      pinnedVersion: '1.0.0',
      stageStatuses: { generate: 'succeeded', qa_gate: 'succeeded', deliverable: 'succeeded' },
    });
    assert.equal(genAttempts, 2, 'Quality gate must have triggered exactly 1 bounded rework iteration');
    assert.equal(done?.stages['qa_gate']?.qualityGateResult?.canDeliverFinalOutput, true);

    // Artifact lineage & cross-node transfer policy
    const artifacts = d.listWorkflowRunArtifacts(run.runId, 'tenant-alpha');
    assert.ok(artifacts.length >= 2);
    const finalArt = artifacts.find((a) => a.stageId === 'deliverable')!;
    const lineage = d.traceWorkflowArtifactLineage(finalArt.artifactId, 'tenant-alpha');
    assert.ok(lineage);
    assert.equal(lineage.targetArtifactId, finalArt.artifactId);
    assert.ok(lineage.validationEvidenceIds.length >= 1);

    // Cross-node authorized private_lan handoff passes; cross-tenant & local_only->public_cloud & tampered SHA-256 fail closed
    const allowedTransfer = d.authorizeWorkflowArtifactTransfer({
      artifactId: finalArt.artifactId,
      consumerNodeId: 'node-delivery-2',
      consumerTrustZone: 'private_lan',
      consumerTenantId: 'tenant-alpha',
      consumerAuthorized: true,
      expectedSha256: finalArt.sha256,
    });
    assert.equal(allowedTransfer.allowed, true);
    assert.equal(allowedTransfer.crossNode, true);

    const cloudBlocked = d.authorizeWorkflowArtifactTransfer({
      artifactId: finalArt.artifactId,
      consumerNodeId: 'cloud-node',
      consumerTrustZone: 'public_cloud',
      consumerTenantId: 'tenant-alpha',
      consumerAuthorized: true,
    });
    assert.equal(cloudBlocked.allowed, false);
    assert.equal(cloudBlocked.reasonCode, 'local_only_cloud_transfer_blocked');

    const crossTenantBlocked = d.authorizeWorkflowArtifactTransfer({
      artifactId: finalArt.artifactId,
      consumerNodeId: 'node-delivery-2',
      consumerTrustZone: 'private_lan',
      consumerTenantId: 'tenant-beta',
      consumerAuthorized: true,
    });
    assert.equal(crossTenantBlocked.allowed, false);
    assert.equal(crossTenantBlocked.reasonCode, 'tenant_isolation_violation');

    // Retention check under approved P13.2 policy
    const retention = d.evaluateWorkflowArtifactRetention(
      finalArt.artifactId,
      {
        approvedPolicyId: 'p13_2_default',
        ttlMsByClass: { ephemeral: 1000, standard: 86_400_000, deliverable: 30 * 86_400_000, compliance: 365 * 86_400_000 },
      },
      { tenantId: 'tenant-alpha', nowMs: Date.now() },
    );
    assert.equal(retention.eligibleForCleanup, false);
    assert.equal(retention.reasonCode, 'within_retention_window');
  });

  it('P15.6: exposes REST APIs with remote Gateway tenant isolation and registers all MCP tools in workflow group', async () => {
    harness = await createWorkflowTestHarness({ startWeb: true, allowRemote: true });
    const { dispatcher: d, baseUrl, gatewayFile } = harness;

    // Verify all new P15 MCP tools are registered and categorized in workflow group
    const allMcpTools = buildMcpToolDefinitions(d).map((t) => t.name);
    for (const expectedTool of [
      'list_workflows',
      'validate_workflow',
      'manage_workflow_version',
      'start_workflow_run',
      'get_workflow_run',
      'list_workflow_runs',
      'approve_workflow_stage',
      'get_workflow_artifact_lineage',
    ]) {
      assert.ok(allMcpTools.includes(expectedTool), `Expected MCP tool '${expectedTool}'`);
      assert.equal(getMcpToolGroup(expectedTool), 'workflow');
    }

    const authStore = new GatewayAuthStore(gatewayFile);
    const masterToken = authStore.rotateMasterToken().master_token;
    const clientA = authStore.createOAuthClient({ name: 'wf-tenant-a', readOnly: false, tenantId: 'wf-tenant-a' });
    const tokenA = authStore.issueAccessToken({ clientId: clientA.client_id, readOnly: false, tenantId: clientA.tenant_id }).access_token;
    const clientB = authStore.createOAuthClient({ name: 'wf-tenant-b', readOnly: false, tenantId: 'wf-tenant-b' });
    const tokenB = authStore.issueAccessToken({ clientId: clientB.client_id, readOnly: false, tenantId: clientB.tenant_id }).access_token;

    // Unauthenticated fails closed
    assert.equal((await fetch(`${baseUrl}/api/workflows`)).status, 401);

    // Tenant A validates, drafts, validates version, publishes, runs, and inspects workflow via REST
    const defA = makeBaseDefinition({ workflowId: 'tenant_a.wf' });
    const valRes = await fetch(`${baseUrl}/api/workflows/validate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ definition: defA }),
    });
    assert.equal(valRes.status, 200);
    assert.equal(((await valRes.json()) as { validation: { ok: boolean } }).validation.ok, true);

    const draftRes = await fetch(`${baseUrl}/api/workflows/tenant_a.wf/drafts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: '1.0.0', definition: defA }),
    });
    assert.equal(draftRes.status, 201);

    const validateVerRes = await fetch(`${baseUrl}/api/workflows/tenant_a.wf/versions/1.0.0/validate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(validateVerRes.status, 200);

    const pubRes = await fetch(`${baseUrl}/api/workflows/tenant_a.wf/versions/1.0.0/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(pubRes.status, 200);

    const runRes = await fetch(`${baseUrl}/api/workflows/tenant_a.wf/runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: { brief: 'rest test' } }),
    });
    assert.equal(runRes.status, 202);
    const { run } = (await runRes.json()) as { run: { runId: string } };

    const waitRes = await fetch(`${baseUrl}/api/workflow-runs/${encodeURIComponent(run.runId)}/wait?timeout_seconds=10`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(waitRes.status, 200);
    const waited = (await waitRes.json()) as { run: { status: string } };
    assert.equal(waited.run.status, 'succeeded');

    // Tenant B cannot see Tenant A's workflow or run (404)
    assert.equal(
      (await fetch(`${baseUrl}/api/workflow-runs/${encodeURIComponent(run.runId)}`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      })).status,
      404,
    );
    const listB = (await (await fetch(`${baseUrl}/api/workflows`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    })).json()) as { workflows: Array<{ workflowId: string }> };
    assert.equal(listB.workflows.some((w) => w.workflowId === 'tenant_a.wf'), false);

    // Master operator sees Tenant A's run
    assert.equal(
      (await fetch(`${baseUrl}/api/workflow-runs/${encodeURIComponent(run.runId)}`, {
        headers: { Authorization: `Bearer ${masterToken}` },
      })).status,
      200,
    );

    // CLI smoke test: validate -> draft -> publish -> list using isolated KESTRELDOCK_USER_DATA_DIR
    const wfFile = path.join(harness.tmpDir, 'cli-wf.json');
    const cliDataDir = path.join(harness.tmpDir, 'cli-home');
    await fsp.writeFile(wfFile, JSON.stringify(makeBaseDefinition({ workflowId: 'cli.demo' }), null, 2), 'utf8');
    const cliEntry = path.resolve(process.cwd(), 'dist', 'dispatcher', 'cli', 'index.js');
    const cliEnv = {
      ...process.env,
      HOME: cliDataDir,
      KESTRELDOCK_DATA_DIR: cliDataDir,
      KESTRELDOCK_EDITION: 'pro',
    };
    const cliValidateOut = execFileSync(process.execPath, [cliEntry, 'workflow', 'validate', wfFile], {
      env: cliEnv,
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(cliValidateOut).validation.ok, true);
    execFileSync(process.execPath, [cliEntry, 'workflow', 'draft', wfFile, '1.0.0'], {
      env: cliEnv,
      encoding: 'utf8',
    });
    execFileSync(process.execPath, [cliEntry, 'workflow', 'publish', 'cli.demo', '1.0.0'], {
      env: cliEnv,
      encoding: 'utf8',
    });
    const cliListOut = execFileSync(process.execPath, [cliEntry, 'workflow', 'list', '--json'], {
      env: cliEnv,
      encoding: 'utf8',
    });
    const cliList = JSON.parse(cliListOut) as { workflows: Array<{ workflowId: string; activeVersion: string }> };
    assert.ok(cliList.workflows.some((w) => w.workflowId === 'cli.demo' && w.activeVersion === '1.0.0'));
  });

  it('P27.3 pins Workflow execution pairs and clears them on reassignment', async () => {
    harness = await createWorkflowTestHarness();
    const d = harness.dispatcher;
    const localNodeId = d.nodeFederation.localNodeId;
    const nowIso = new Date().toISOString();
    const workerHealth: NodeWorkerHealthProfile = {
      schema_version: 1,
      sampled_at: nowIso,
      state: 'ready',
      reason_code: 'no_backend_required',
      process: { state: 'running', pid: 1, uptime_seconds: 1 },
      backend_summary: { state: 'not_required', configured: 0, ready: 0, unavailable: 0 },
      backends: [],
      worker_slots: {
        model: { active: 0, limit: 2, available: 2, state: 'ready' },
        tool: { active: 0, limit: 2, available: 2, state: 'ready' },
        queue: { queued: 0, limit: 10, available: 10, state: 'ready' },
      },
      role_readiness: [{
        role_id: 'general/tool_runner', capability: null, backend: null,
        state: 'ready', reason_code: 'no_model_backend_required',
        allowed_workers: ['builtin:tool_worker'], default_worker: 'builtin:tool_worker',
        workers: [{
          worker_ref: 'builtin:tool_worker', adapter: 'tool_worker', worker_id: null,
          state: 'ready', reason_code: 'no_model_backend_required', backend: null, model_id: null,
          effective_network_policy: 'local_only', requires_backend: false,
        }],
      }],
    };
    const snapshot = buildNodeCapabilitySnapshotFromSources({
      nodeId: localNodeId,
      trustZone: 'private_lan',
      producerVersion: '0.9.2',
      probeVersion: '1.0.0',
      sourceMode: 'local',
      workerHealth,
    });
    const definition = makeBaseDefinition({ workflowId: 'p27.pair_snapshot' });
    harness.publishWorkflow(definition, '1.0.0');
    const run = await d.startWorkflowRun('p27.pair_snapshot', {
      inputs: { brief: 'pair snapshot' },
      placementCandidates: [{ nodeId: localNodeId, snapshot }],
    });
    const done = await d.waitForWorkflowRun(run.runId, 10);
    assert.ok(done);
    assert.equal(done.status, 'succeeded');
    const assignment = done.snapshot.placementSnapshot.stageAssignments[0];
    assert.equal(assignment?.assignedWorkerRef, 'builtin:tool_worker');
    assert.equal(assignment?.workerSelectionReason, 'role_default');
    assert.equal(assignment?.requirementSnapshot?.schemaVersion, 1);
    const readiness = await d.getWorkflowFleetReadiness('p27.pair_snapshot', {
      placementCandidates: [{ nodeId: localNodeId, snapshot }],
    });
    const readinessStage = readiness.placement.stages.find((stage) => stage.nodeId === 'step_extract');
    assert.equal(readinessStage?.selectedNodeId, localNodeId);
    assert.equal(readinessStage?.selectedWorker?.workerRef, 'builtin:tool_worker');
    assert.equal(readinessStage?.requirementSnapshot?.schemaVersion, 1);
    const taskRunId = done.stages['step_extract']?.taskRunId;
    assert.ok(taskRunId);
    const taskEvents = d.stateStore.getEvents(taskRunId!, 200);
    assert.ok(taskEvents.some((event) => event.eventType === 'dispatch_admitted'
      && event.payload['resolvedWorkerRef'] === 'builtin:tool_worker'));

    const reassigned = recordStageReassignment(done.snapshot, {
      nodeId: 'step_extract',
      fromNodeId: localNodeId,
      toNodeId: 'legacy-peer',
      reason: 'P27 reassignment test',
      reassignedAt: new Date().toISOString(),
    });
    assert.equal(reassigned.placementSnapshot.stageAssignments[0]?.assignedWorkerRef, undefined);
    assert.equal(reassigned.placementSnapshot.stageAssignments[0]?.workerSelectionReason, undefined);

    const legacySnapshot = makeSyntheticCapabilityCandidate({ nodeId: localNodeId });
    const legacyRun = await d.startWorkflowRun('p27.pair_snapshot', {
      inputs: { brief: 'legacy snapshot' },
      placementCandidates: [legacySnapshot],
    });
    const legacyDone = await d.waitForWorkflowRun(legacyRun.runId, 10);
    assert.ok(legacyDone);
    assert.equal(legacyDone.status, 'succeeded');
    assert.equal(legacyDone.snapshot.placementSnapshot.stageAssignments[0]?.assignedWorkerRef, undefined);
  });

  it('P27.5 gates degraded Workflow fulfillment unless explicitly accepted', async () => {
    harness = await createWorkflowTestHarness();
    const d = harness.dispatcher;
    const candidate = makeSyntheticCapabilityCandidate({ nodeId: d.nodeFederation.localNodeId });
    const rejectedDef = makeBaseDefinition({ workflowId: 'p27.degraded_rejected' });
    harness.publishWorkflow(rejectedDef, '1.0.0');
    const rejectedRun = await d.startWorkflowRun('p27.degraded_rejected', {
      inputs: { brief: 'degraded' },
      placementCandidates: [candidate],
      stageExecutorOverride: async () => ({
        status: 'succeeded', fulfillment: 'partial', fallbackPlanId: 'analysis.local_context@1.0.0',
        output: { fulfillment: 'partial', value: 'context' },
      }),
    });
    const rejected = await d.waitForWorkflowRun(rejectedRun.runId, 10);
    assert.equal(rejected?.status, 'failed');
    assert.equal(rejected?.stages['step_extract']?.errorCode, 'degraded_fulfillment_unaccepted');

    const acceptedDef = makeBaseDefinition({
      workflowId: 'p27.degraded_accepted',
      nodes: [{
        id: 'step_extract', kind: 'worker_tool', dependsOn: [], toolName: 'shell_exec',
        toolArgs: { command: 'pwd' }, acceptDegradedFulfillment: true,
      }],
    });
    harness.publishWorkflow(acceptedDef, '1.0.0');
    const acceptedRun = await d.startWorkflowRun('p27.degraded_accepted', {
      inputs: { brief: 'degraded' },
      placementCandidates: [candidate],
      stageExecutorOverride: async () => ({
        status: 'succeeded', fulfillment: 'partial', fallbackPlanId: 'analysis.local_context@1.0.0',
        output: { fulfillment: 'partial', value: 'context' },
      }),
    });
    const accepted = await d.waitForWorkflowRun(acceptedRun.runId, 10);
    assert.equal(accepted?.status, 'succeeded');
    assert.equal(accepted?.stages['step_extract']?.output?.['fulfillment'], 'partial');
    const events = d.getWorkflowRunEvents(acceptedRun.runId, 100, 0)?.events ?? [];
    assert.ok(events.some((event) => event.eventType === 'workflow_stage_degraded'
      && event.payload['fulfillment'] === 'partial'));

    let backendHealthy = true;
    const backend: InferenceBackend = {
      name: 'local_primary', driver: 'omlx_openai', baseUrl: 'http://127.0.0.1:19999/v1', apiKey: 'none', isLocal: true,
      capabilities: { continuous_batching: true, prefix_cache: 'none', dynamic_lora: false, native_grammar: false },
      healthCheck: async () => ({
        ok: backendHealthy, backend: 'local_primary', driver: 'omlx_openai', baseUrl: 'http://127.0.0.1:19999/v1', latencyMs: 1, models: [],
      }),
      chatCompletion: async () => { throw new TypeError('fetch failed'); },
    };
    d.backends.set('local_primary', backend);
    d.platform.resources.sample = async () => ({ pressureLevel: 'normal', timestamp: new Date().toISOString() });
    const scheduler = (d as unknown as {
      scheduler: {
        resourceMonitor: { sample: () => Promise<unknown> };
        lastSnapshot: unknown;
        lastSampleAt: number;
      };
    }).scheduler;
    scheduler.resourceMonitor.sample = async () => ({ pressureLevel: 'normal', timestamp: new Date().toISOString() });
    scheduler.lastSnapshot = null;
    scheduler.lastSampleAt = 0;
    const liveStatus = await d.getStatus({ recordObservations: false });
    const realCandidate = {
      nodeId: d.nodeFederation.localNodeId,
      snapshot: buildNodeCapabilitySnapshotFromSources({
        nodeId: d.nodeFederation.localNodeId,
        trustZone: 'private_lan', producerVersion: '0.9.2', probeVersion: '1.0.0',
        sourceMode: 'local', workerHealth: liveStatus.worker_health,
      }),
    };
    backendHealthy = false;
    try {
      const realRejectedDef = makeBaseDefinition({
        workflowId: 'p27.real_degraded_rejected',
        nodes: [{ id: 'deck', kind: 'agent', roleId: 'office/slide_designer', dependsOn: [], taskPrompt: 'Create a template deck' }],
      });
      harness.publishWorkflow(realRejectedDef, '1.0.0');
      const realRejectedRun = await d.startWorkflowRun('p27.real_degraded_rejected', {
        inputs: { brief: 'real dispatch' }, placementCandidates: [realCandidate],
      });
      const realRejected = await d.waitForWorkflowRun(realRejectedRun.runId, 10);
      assert.equal(realRejected?.stages['deck']?.errorCode, 'degraded_fulfillment_unaccepted', JSON.stringify(realRejected?.stages['deck']));

      const realAcceptedDef = makeBaseDefinition({
        workflowId: 'p27.real_degraded_accepted',
        nodes: [{
          id: 'deck', kind: 'agent', roleId: 'office/slide_designer', dependsOn: [],
          taskPrompt: 'Create a template deck', acceptDegradedFulfillment: true,
        }],
      });
      harness.publishWorkflow(realAcceptedDef, '1.0.0');
      const realAcceptedRun = await d.startWorkflowRun('p27.real_degraded_accepted', {
        inputs: { brief: 'real dispatch' }, placementCandidates: [realCandidate],
      });
      const realAccepted = await d.waitForWorkflowRun(realAcceptedRun.runId, 10);
      assert.equal(realAccepted?.status, 'succeeded');
      assert.equal(realAccepted?.stages['deck']?.output?.['fulfillment'], 'partial');
    } finally {
      d.backends.delete('local_primary');
    }

    const invalid = await d.validateWorkflowDefinition(makeBaseDefinition({
      workflowId: 'p27.invalid_degraded_flag',
      nodes: [{
        id: 'step_extract', kind: 'worker_tool', dependsOn: [], toolName: 'shell_exec',
        acceptDegradedFulfillment: 'yes' as unknown as boolean,
      }],
    }));
    assert.equal(invalid.validation.ok, false);
    assert.ok(invalid.validation.issues.some((issue) => issue.code === 'invalid_degraded_fulfillment_policy'));
  });
});
