/**
 * P15 Pro Workflow Platform Engine runtime bridge.
 *
 * Implements the Core-owned WorkflowPlatformHook interface by delegating to
 * the pure P15 Pro modules: workflow-definition, workflow-versioning,
 * workflow-runtime-policy, artifact-lineage, and quality-gates.
 */
import type { AgentWorkflowSpec } from '../core/agent-workflow.js';
import type { NodeCapabilityMatchCandidateV1 } from '../core/node-capability-matching.js';
import type { PersistedVerificationResultRecord } from '../core/execution-fabric-hook.js';
import type { NodeTrustZone, PermissionTier } from '../core/types.js';
import type {
  PersistedWorkflowArtifactRecord,
  PersistedWorkflowRunSnapshotRecord,
  PersistedWorkflowVersionRecord,
  WorkflowArtifactLineageTraceRecord,
  WorkflowArtifactRetentionDecision,
  WorkflowArtifactRetentionPolicyInput,
  WorkflowArtifactTransferDecision,
  WorkflowCompatibilityOutcome,
  WorkflowDefinitionRecord,
  WorkflowHumanApprovalInput,
  WorkflowNodeDefinitionRecord,
  WorkflowPlacementResolutionRecord,
  WorkflowPlacementScopeRecord,
  WorkflowPlacementStrategyRecord,
  WorkflowPlatformHook,
  WorkflowQualityGatePolicyInput,
  WorkflowQualityGateResultRecord,
  WorkflowSemanticQualityInput,
  WorkflowStageAssignmentRecord,
  WorkflowStageFailoverDecisionRecord,
  WorkflowStageReassignmentRecord,
  WorkflowStageRuntimeBindingRecord,
  WorkflowBundleArchiveRecord,
  WorkflowBundleBuildOutcome,
  WorkflowBundleFileEntryRecord,
  WorkflowBundleInspectionOutcome,
  WorkflowBundleSanitizeOptionsRecord,
  WorkflowValidationOutcome,
} from '../core/workflow-platform-hook.js';
import {
  buildWorkflowBundleV1,
  inspectWorkflowBundleV1,
  type WorkflowBundleArchiveV1,
  type WorkflowPlatformRecipesV1,
} from './workflow-bundle.js';
import {
  ArtifactLineageCatalog,
  type ArtifactRecordV1,
} from './artifact-lineage.js';
import { evaluateQualityGate } from './quality-gates.js';
import type { RunAcceptanceDecisionV1 } from './result-verifier.js';
import {
  fromLegacyAgentWorkflowSpec,
  resolveWorkflowPlacementV1,
  validateWorkflowDefinitionV1,
  type WorkflowDefinitionV1,
  type WorkflowNodeDefinitionV1,
} from './workflow-definition.js';
import {
  evaluateWorkflowConditionExpression,
  executePureWorkflowNode,
  planWorkflowStageFailover,
  resolveNodeInputMappings,
} from './workflow-runtime-policy.js';
import {
  checkWorkflowVersionCompatibility,
  createWorkflowRunSnapshot,
  recordStageReassignment,
  type WorkflowRunSnapshotV1,
  type WorkflowVersionRecordV1,
} from './workflow-versioning.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hydrateArtifactCatalog(
  artifacts: readonly PersistedWorkflowArtifactRecord[],
): ArtifactLineageCatalog {
  const catalog = new ArtifactLineageCatalog();
  // Register parents before children (topological insertion order by createdAt + iterative pass)
  const pending = new Map(artifacts.map((a) => [a.artifactId, a]));
  let progressed = true;
  while (pending.size > 0 && progressed) {
    progressed = false;
    for (const [id, rec] of [...pending.entries()]) {
      const parentsReady = rec.parentArtifactIds.every((pid) => catalog.getArtifact(pid) !== null);
      if (!parentsReady) continue;
      catalog.registerArtifact({
        artifactId: rec.artifactId,
        role: rec.role,
        uri: rec.uri,
        sha256: rec.sha256,
        sizeBytes: rec.sizeBytes,
        mimeType: rec.mimeType,
        producer: { ...rec.producer },
        workflowId: rec.workflowId,
        runId: rec.runId,
        stageId: rec.stageId,
        version: rec.version,
        retentionClass: rec.retentionClass,
        tenantId: rec.tenantId,
        ...(rec.workspaceId ? { workspaceId: rec.workspaceId } : {}),
        dataPolicy: rec.dataPolicy,
        trustZone: rec.trustZone,
        ...(rec.strictLocalOnly !== undefined ? { strictLocalOnly: rec.strictLocalOnly } : {}),
        parentArtifactIds: [...rec.parentArtifactIds],
        validationEvidenceIds: [...rec.validationEvidenceIds],
        createdAt: rec.createdAt,
      });
      pending.delete(id);
      progressed = true;
    }
  }
  return catalog;
}

function toPersistedArtifact(rec: ArtifactRecordV1): PersistedWorkflowArtifactRecord {
  return {
    schemaVersion: 1,
    artifactId: rec.artifactId,
    role: rec.role,
    uri: rec.uri,
    sha256: rec.sha256,
    sizeBytes: rec.sizeBytes,
    mimeType: rec.mimeType,
    producer: { ...rec.producer },
    workflowId: rec.workflowId,
    runId: rec.runId,
    stageId: rec.stageId,
    version: rec.version,
    retentionClass: rec.retentionClass,
    tenantId: rec.tenantId,
    ...(rec.workspaceId ? { workspaceId: rec.workspaceId } : {}),
    dataPolicy: rec.dataPolicy,
    trustZone: rec.trustZone,
    ...(rec.strictLocalOnly !== undefined ? { strictLocalOnly: rec.strictLocalOnly } : {}),
    parentArtifactIds: [...rec.parentArtifactIds],
    validationEvidenceIds: [...rec.validationEvidenceIds],
    createdAt: rec.createdAt,
  };
}

export class ProWorkflowPlatformEngine implements WorkflowPlatformHook {
  public validateDefinition(rawDef: unknown): WorkflowValidationOutcome {
    if (!isPlainObject(rawDef)) {
      return {
        ok: false,
        issues: [
          {
            code: 'invalid_workflow_definition',
            path: '$',
            message: 'Workflow definition must be a JSON object.',
          },
        ],
        topologicalOrder: [],
        graphDepth: 0,
      };
    }
    const missingRequiredSubObjects: Array<{ key: string; message: string }> = [
      { key: 'placement', message: 'Workflow placement object is required.' },
      { key: 'permissionRequirements', message: 'Workflow permissionRequirements object is required.' },
      { key: 'inputSchema', message: 'Workflow inputSchema object is required.' },
      { key: 'outputSchema', message: 'Workflow outputSchema object is required.' },
    ];
    const structuralIssues = missingRequiredSubObjects
      .filter(({ key }) => !isPlainObject(rawDef[key]))
      .map(({ key, message }) => ({
        code: `missing_${key}`,
        path: key,
        message,
      }));
    if (structuralIssues.length > 0) {
      return {
        ok: false,
        issues: structuralIssues,
        topologicalOrder: [],
        graphDepth: 0,
      };
    }

    const result = validateWorkflowDefinitionV1(rawDef as unknown as WorkflowDefinitionV1);
    return {
      ok: result.ok,
      issues: result.issues.map((i) => ({ ...i })),
      topologicalOrder: [...result.topologicalOrder],
      graphDepth: result.graphDepth,
      ...(result.definitionHash ? { definitionHash: result.definitionHash } : {}),
    };
  }

  public resolvePlacement(input: {
    definition: WorkflowDefinitionRecord;
    candidates: readonly NodeCapabilityMatchCandidateV1[];
    nodePoolsByNodeId?: Readonly<Record<string, readonly string[]>>;
    stageRoleBindings?: Readonly<Record<string, string>>;
    nowMs?: number;
  }): WorkflowPlacementResolutionRecord {
    let scopedCandidates = [...input.candidates];
    if (
      input.definition.placement.scope === 'pool_restricted'
      && Array.isArray(input.definition.placement.allowedPools)
      && input.definition.placement.allowedPools.length > 0
      && input.nodePoolsByNodeId
    ) {
      const allowedPoolSet = new Set(input.definition.placement.allowedPools);
      scopedCandidates = scopedCandidates.filter((cand) => {
        const nodePools = input.nodePoolsByNodeId?.[cand.nodeId] ?? [];
        return nodePools.some((pool) => allowedPoolSet.has(pool));
      });
    }

    const res = resolveWorkflowPlacementV1(
      input.definition as unknown as WorkflowDefinitionV1,
      scopedCandidates,
      input.nowMs,
      input.stageRoleBindings ? { stageRoleBindings: input.stageRoleBindings } : undefined,
    );
    return {
      ok: res.ok,
      strategy: res.strategy,
      scope: res.scope,
      evaluatedAt: res.evaluatedAt,
      ...(res.sharedEligibleNodeIds ? { sharedEligibleNodeIds: [...res.sharedEligibleNodeIds] } : {}),
      ...(res.selectedSingleNodeId !== undefined ? { selectedSingleNodeId: res.selectedSingleNodeId } : {}),
      stages: res.stages.map((s) => ({
        nodeId: s.nodeId,
        eligibleNodeIds: [...s.eligibleNodeIds],
        rejectedNodeIds: [...s.rejectedNodeIds],
        selectedNodeId: s.selectedNodeId,
        ...(s.selectedWorker ? { selectedWorker: { ...s.selectedWorker } } : {}),
        ...(s.requirementSnapshot ? { requirementSnapshot: structuredClone(s.requirementSnapshot) } : {}),
        missingHardRequirements: [...s.missingHardRequirements],
        unknownHardRequirements: [...s.unknownHardRequirements],
        unavailableSoftPreferences: [...s.unavailableSoftPreferences],
        ...(s.dependencyDiff ? { dependencyDiff: structuredClone(s.dependencyDiff) } : {}),
      })),
      issues: res.issues.map((i) => ({ ...i })),
    };
  }

  public migrateLegacySpec(
    legacy: AgentWorkflowSpec,
    options: {
      workflowId: string;
      owner: string;
      description?: string;
      tags?: string[];
      placementScope?: WorkflowPlacementScopeRecord;
      placementStrategy?: WorkflowPlacementStrategyRecord;
      allowedNodes?: string[];
      allowedPools?: string[];
      maxTier?: PermissionTier;
    },
  ): WorkflowDefinitionRecord {
    const migrated = fromLegacyAgentWorkflowSpec(legacy, options);
    return JSON.parse(JSON.stringify(migrated)) as WorkflowDefinitionRecord;
  }

  public checkVersionCompatibility(
    previous: WorkflowDefinitionRecord,
    next: WorkflowDefinitionRecord,
  ): WorkflowCompatibilityOutcome {
    const res = checkWorkflowVersionCompatibility(
      previous as unknown as WorkflowDefinitionV1,
      next as unknown as WorkflowDefinitionV1,
    );
    return {
      compatible: res.compatible,
      requiresExplicitUpgrade: res.requiresExplicitUpgrade,
      issues: res.issues.map((i) => ({ ...i })),
    };
  }

  public createRunSnapshot(input: {
    runId: string;
    versionRecord: PersistedWorkflowVersionRecord;
    stageBindings: readonly WorkflowStageRuntimeBindingRecord[];
    placementResolution: WorkflowPlacementResolutionRecord;
    stageAssignments: readonly WorkflowStageAssignmentRecord[];
    nowIso?: string;
  }): PersistedWorkflowRunSnapshotRecord {
    const versionRec: WorkflowVersionRecordV1 = {
      schemaVersion: 1,
      workflowId: input.versionRecord.workflowId,
      version: input.versionRecord.version,
      state: input.versionRecord.state,
      definition: input.versionRecord.definition as unknown as WorkflowDefinitionV1,
      definitionHash: input.versionRecord.definitionHash,
      createdAt: input.versionRecord.createdAt,
      updatedAt: input.versionRecord.updatedAt,
      ...(input.versionRecord.validatedAt ? { validatedAt: input.versionRecord.validatedAt } : {}),
      ...(input.versionRecord.publishedAt ? { publishedAt: input.versionRecord.publishedAt } : {}),
      ...(input.versionRecord.deprecatedAt ? { deprecatedAt: input.versionRecord.deprecatedAt } : {}),
      ...(input.versionRecord.deprecationReason ? { deprecationReason: input.versionRecord.deprecationReason } : {}),
      ...(input.versionRecord.archivedAt ? { archivedAt: input.versionRecord.archivedAt } : {}),
    };

    const snap = createWorkflowRunSnapshot({
      runId: input.runId,
      versionRecord: versionRec,
      stageBindings: input.stageBindings.map((b) => ({
        ...b,
        ...(b.skillRefs ? { skillRefs: [...b.skillRefs] } : {}),
        ...(b.parameters ? { parameters: { ...b.parameters } } : {}),
      })),
      placementResolution: input.placementResolution,
      stageAssignments: input.stageAssignments.map((a) => ({ ...a })),
      nowIso: input.nowIso,
    });
    return JSON.parse(JSON.stringify(snap)) as PersistedWorkflowRunSnapshotRecord;
  }

  public recordStageReassignment(
    snapshot: PersistedWorkflowRunSnapshotRecord,
    reassignment: WorkflowStageReassignmentRecord,
  ): PersistedWorkflowRunSnapshotRecord {
    const updated = recordStageReassignment(
      snapshot as unknown as WorkflowRunSnapshotV1,
      { ...reassignment },
    );
    return JSON.parse(JSON.stringify(updated)) as PersistedWorkflowRunSnapshotRecord;
  }

  public resolveNodeInputs(
    node: WorkflowNodeDefinitionRecord,
    workflowInputs: Record<string, unknown>,
    upstreamOutputs: Record<string, Record<string, unknown>>,
  ): { ok: boolean; resolved: Record<string, unknown>; missingReferences: string[] } {
    return resolveNodeInputMappings(
      node as unknown as WorkflowNodeDefinitionV1,
      workflowInputs,
      upstreamOutputs,
    );
  }

  public evaluateConditionExpression(
    expression: string,
    workflowInputs: Record<string, unknown>,
    upstreamOutputs: Record<string, Record<string, unknown>>,
  ): { ok: boolean; matched: boolean; errorCode?: string; message?: string } {
    return evaluateWorkflowConditionExpression(expression, workflowInputs, upstreamOutputs);
  }

  public executePureNode(
    node: WorkflowNodeDefinitionRecord,
    workflowInputs: Record<string, unknown>,
    upstreamOutputs: Record<string, Record<string, unknown>>,
    approvalDecision?: { status: 'approved' | 'rejected'; approverId: string; note?: string },
  ) {
    return executePureWorkflowNode(
      node as unknown as WorkflowNodeDefinitionV1,
      workflowInputs,
      upstreamOutputs,
      approvalDecision,
    );
  }

  public planStageFailover(input: {
    snapshot: PersistedWorkflowRunSnapshotRecord;
    node: WorkflowNodeDefinitionRecord;
    failedNodeId: string;
    outcomeStatus:
      | 'succeeded'
      | 'failed'
      | 'timed_out'
      | 'cancelled'
      | 'awaiting_approval'
      | 'unknown_dispatch_outcome';
    attemptCount: number;
    maxAttempts: number;
    reworkCount?: number;
    maxReworkIterations?: number;
    idempotencyClass?: 'idempotent' | 'non_idempotent' | 'unknown';
    dispatchedToWorker?: boolean;
    dataLocality?: 'strict_local' | 'prefer_local' | 'any';
    strictPinnedNode?: boolean;
    unavailableNodeIds?: readonly string[];
    nowIso?: string;
  }): WorkflowStageFailoverDecisionRecord {
    const decision = planWorkflowStageFailover({
      snapshot: input.snapshot as unknown as WorkflowRunSnapshotV1,
      node: input.node as unknown as WorkflowNodeDefinitionV1,
      failedNodeId: input.failedNodeId,
      outcomeStatus: input.outcomeStatus,
      attemptCount: input.attemptCount,
      maxAttempts: input.maxAttempts,
      reworkCount: input.reworkCount,
      maxReworkIterations: input.maxReworkIterations,
      idempotencyClass: input.idempotencyClass,
      dispatchedToWorker: input.dispatchedToWorker,
      dataLocality: input.dataLocality,
      strictPinnedNode: input.strictPinnedNode,
      unavailableNodeIds: input.unavailableNodeIds,
      nowIso: input.nowIso,
    });
    return {
      action: decision.action,
      targetNodeId: decision.targetNodeId,
      nextAttemptNumber: decision.nextAttemptNumber,
      safeToRetry: decision.safeToRetry,
      reasonCode: decision.reasonCode,
      rationale: decision.rationale,
      traceEvent: {
        eventType: decision.traceEvent.eventType,
        runId: decision.traceEvent.runId,
        workflowId: decision.traceEvent.workflowId,
        stageId: decision.traceEvent.stageId,
        fromNodeId: decision.traceEvent.fromNodeId,
        selectedNodeId: decision.traceEvent.selectedNodeId,
        rejectedCandidates: decision.traceEvent.rejectedCandidates.map((c) => ({ ...c })),
        reasonCode: decision.traceEvent.reasonCode,
        recordedAt: decision.traceEvent.recordedAt,
      },
    };
  }

  public authorizeArtifactTransfer(input: {
    artifacts: readonly PersistedWorkflowArtifactRecord[];
    artifactId: string;
    consumerNodeId: string;
    consumerTrustZone: NodeTrustZone;
    consumerTenantId: string;
    consumerWorkspaceId?: string;
    consumerAuthorized: boolean;
    expectedSha256?: string;
    nowIso?: string;
  }): WorkflowArtifactTransferDecision {
    const catalog = hydrateArtifactCatalog(input.artifacts);
    const decision = catalog.authorizeArtifactTransfer({
      artifactId: input.artifactId,
      consumerNodeId: input.consumerNodeId,
      consumerTrustZone: input.consumerTrustZone,
      consumerTenantId: input.consumerTenantId,
      consumerWorkspaceId: input.consumerWorkspaceId,
      consumerAuthorized: input.consumerAuthorized,
      expectedSha256: input.expectedSha256,
      nowIso: input.nowIso,
    });
    return {
      allowed: decision.allowed,
      reasonCode: decision.reasonCode,
      message: decision.message,
      crossNode: decision.crossNode,
      ...(decision.handoffRef ? { handoffRef: { ...decision.handoffRef } } : {}),
      evaluatedAt: decision.evaluatedAt,
    };
  }

  public traceArtifactLineage(
    artifacts: readonly PersistedWorkflowArtifactRecord[],
    artifactId: string,
  ): WorkflowArtifactLineageTraceRecord {
    const catalog = hydrateArtifactCatalog(artifacts);
    const trace = catalog.traceArtifactLineage(artifactId);
    return {
      targetArtifactId: trace.targetArtifactId,
      rootInputArtifactIds: [...trace.rootInputArtifactIds],
      orderedChain: trace.orderedChain.map(toPersistedArtifact),
      producingNodes: [...trace.producingNodes],
      producerVersions: [...trace.producerVersions],
      validationEvidenceIds: [...trace.validationEvidenceIds],
    };
  }

  public evaluateArtifactRetention(
    artifacts: readonly PersistedWorkflowArtifactRecord[],
    artifactId: string,
    policy: WorkflowArtifactRetentionPolicyInput,
    nowMs?: number,
  ): WorkflowArtifactRetentionDecision {
    const catalog = hydrateArtifactCatalog(artifacts);
    const decision = catalog.evaluateRetentionEligibility(artifactId, policy, nowMs);
    return {
      artifactId: decision.artifactId,
      eligibleForCleanup: decision.eligibleForCleanup,
      reasonCode: decision.reasonCode,
      ...(decision.expiresAt ? { expiresAt: decision.expiresAt } : {}),
    };
  }

  public evaluateQualityGate(input: {
    workflowId: string;
    runId: string;
    stageId: string;
    policy: WorkflowQualityGatePolicyInput;
    technicalDecision?: PersistedVerificationResultRecord | null;
    semanticEvaluation?: WorkflowSemanticQualityInput | null;
    humanApproval?: WorkflowHumanApprovalInput | null;
    reworkIterationsUsed: number;
    nowIso?: string;
  }): WorkflowQualityGateResultRecord {
    const result = evaluateQualityGate({
      workflowId: input.workflowId,
      runId: input.runId,
      stageId: input.stageId,
      policy: {
        ...input.policy,
        impactFlags: [...input.policy.impactFlags],
      },
      technicalDecision: input.technicalDecision
        ? (input.technicalDecision as unknown as RunAcceptanceDecisionV1)
        : null,
      semanticEvaluation: input.semanticEvaluation ?? null,
      humanApproval: input.humanApproval ?? null,
      reworkIterationsUsed: input.reworkIterationsUsed,
      nowIso: input.nowIso,
    });
    return {
      schemaVersion: 1,
      gateId: result.gateId,
      workflowId: result.workflowId,
      runId: result.runId,
      stageId: result.stageId,
      outcome: result.outcome,
      canDeliverFinalOutput: result.canDeliverFinalOutput,
      nextAction: result.nextAction,
      dimensions: { ...result.dimensions },
      blockingReasons: [...result.blockingReasons],
      reworkIterationsUsed: result.reworkIterationsUsed,
      maxReworkIterations: result.maxReworkIterations,
      evaluatedAt: result.evaluatedAt,
      gateDecisionHash: result.gateDecisionHash,
    };
  }

  public buildWorkflowBundle(input: {
    bundleId?: string;
    version: string;
    definition: WorkflowDefinitionRecord;
    tools?: Array<{
      name: string;
      runtime: 'bash' | 'python' | 'node';
      entry?: string;
      description?: string;
      timeoutSeconds?: number;
      content: string;
    }>;
    extraFiles?: WorkflowBundleFileEntryRecord[];
    platformRecipes?: Record<string, unknown>;
    pythonLockfile?: string;
    sanitize?: WorkflowBundleSanitizeOptionsRecord;
  }): WorkflowBundleBuildOutcome {
    const built = buildWorkflowBundleV1({
      bundleId: input.bundleId,
      version: input.version,
      definition: input.definition as unknown as WorkflowDefinitionV1,
      tools: input.tools,
      extraFiles: input.extraFiles,
      platformRecipes: input.platformRecipes as WorkflowPlatformRecipesV1 | undefined,
      pythonLockfile: input.pythonLockfile,
      sanitize: input.sanitize,
    });
    return {
      ok: built.ok,
      ...(built.bundle ? { bundle: built.bundle as unknown as WorkflowBundleArchiveRecord } : {}),
      sanitizeReport: {
        ok: built.sanitizeReport.ok,
        strippedNodePins: built.sanitizeReport.strippedNodePins,
        strippedLocalPathCount: built.sanitizeReport.strippedLocalPathCount,
        secretFindings: built.sanitizeReport.secretFindings,
      },
      issues: built.issues,
    };
  }

  public inspectWorkflowBundle(bundle: WorkflowBundleArchiveRecord): WorkflowBundleInspectionOutcome {
    const inspected = inspectWorkflowBundleV1(bundle as unknown as WorkflowBundleArchiveV1);
    return inspected as unknown as WorkflowBundleInspectionOutcome;
  }
}
