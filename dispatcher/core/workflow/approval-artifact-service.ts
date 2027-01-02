import { buildDecisionTrailFromWorkflowRun } from '../decision-trail.js';
import type { PersistedVerificationResultRecord } from '../execution-fabric-hook.js';
import { PolicyViolationError } from '../policy.js';
import type { NodeTrustZone } from '../types.js';
import type {
  PersistedWorkflowArtifactRecord,
  PersistedWorkflowRunRecord,
  WorkflowApprovalArtifactSummary,
  WorkflowApprovalContextRecord,
  WorkflowArtifactLineageTraceRecord,
  WorkflowArtifactRetentionDecision,
  WorkflowArtifactRetentionPolicyInput,
  WorkflowArtifactTransferDecision,
  WorkflowHumanApprovalInput,
  WorkflowNodeDefinitionRecord,
  WorkflowPlatformHook,
  WorkflowQualityGatePolicyInput,
  WorkflowQualityGateResultRecord,
  WorkflowRunStatusRecord,
  WorkflowSemanticQualityInput,
  WorkflowStageExecutionStateRecord,
} from '../workflow-platform-hook.js';
import type {
  WorkflowCoordinatorDeps,
  WorkflowRunStartOptions,
} from './types.js';

export interface WorkflowApprovalArtifactHost {
  requirePlatform: () => WorkflowPlatformHook;
  getWorkflowRun: (runId: string, tenantId?: string) => PersistedWorkflowRunRecord | null;
  listWorkflowRuns: (filter?: {
    workflowId?: string;
    status?: WorkflowRunStatusRecord;
    tenantId?: string;
    sessionId?: string;
    limit?: number;
  }) => PersistedWorkflowRunRecord[];
  getRunOptions: (runId: string) => WorkflowRunStartOptions;
  launchWorkflowRun: (runId: string, options: WorkflowRunStartOptions) => void;
}

/**
 * P57 Wave 2 (BUG-020): Cohesive P15.4–P15.5 Workflow Approval Gate,
 * Decision Context, Artifact Lineage/Transfer & Direct Quality Gate Service.
 */
export class WorkflowApprovalArtifactService {
  constructor(
    private readonly deps: WorkflowCoordinatorDeps,
    private readonly host: WorkflowApprovalArtifactHost,
  ) {}

  public listPendingWorkflowApprovals(filter?: {
    workflowId?: string;
    tenantId?: string;
    limit?: number;
  }): WorkflowApprovalContextRecord[] {
    const runs = this.host.listWorkflowRuns({
      workflowId: filter?.workflowId,
      status: 'awaiting_approval',
      tenantId: filter?.tenantId,
      limit: Math.max(1, Math.min(200, filter?.limit ?? 50)),
    });
    const out: WorkflowApprovalContextRecord[] = [];
    for (const run of runs) {
      for (const node of run.snapshot.definition.nodes) {
        const st = run.stages[node.id];
        if (!st || st.status !== 'awaiting_approval') continue;
        out.push(this.getApprovalContextForRunNode(run, node, st));
      }
    }
    return out;
  }

  public getWorkflowApprovalContext(
    runId: string,
    stageId?: string,
    tenantId?: string,
  ): WorkflowApprovalContextRecord | null {
    const run = this.host.getWorkflowRun(runId, tenantId);
    if (!run) return null;
    const targetNode = stageId
      ? run.snapshot.definition.nodes.find((n) => n.id === stageId)
      : run.snapshot.definition.nodes.find((n) => run.stages[n.id]?.status === 'awaiting_approval');
    if (!targetNode) return null;
    const st = run.stages[targetNode.id];
    if (!st) return null;
    return this.getApprovalContextForRunNode(run, targetNode, st);
  }

  private truncateApprovalValue(value: unknown, maxStr = 4000, maxDepth = 4, maxItems = 20): unknown {
    if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'string') {
      return value.length > maxStr ? `${value.slice(0, maxStr)}… [truncated ${value.length - maxStr} chars]` : value;
    }
    if (maxDepth <= 0) {
      return '[truncated]';
    }
    if (Array.isArray(value)) {
      const sliced = value.slice(0, maxItems).map((item) => this.truncateApprovalValue(item, maxStr, maxDepth - 1, maxItems));
      if (value.length > maxItems) {
        sliced.push(`[+${value.length - maxItems} more items]`);
      }
      return sliced;
    }
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      const entries = Object.entries(value as Record<string, unknown>);
      for (const [k, v] of entries.slice(0, 30)) {
        out[k] = this.truncateApprovalValue(v, maxStr, maxDepth - 1, maxItems);
      }
      if (entries.length > 30) {
        out['_truncatedKeys'] = entries.length - 30;
      }
      return out;
    }
    return String(value);
  }

  public buildWorkflowApprovalContext(
    run: PersistedWorkflowRunRecord,
    node: WorkflowNodeDefinitionRecord,
    stageState: WorkflowStageExecutionStateRecord,
    upstreamOutputs: Record<string, Record<string, unknown>>,
    extraInputs?: Record<string, unknown>,
  ): WorkflowApprovalContextRecord {
    const platform = this.host.requirePlatform();
    const mapped = platform.resolveNodeInputs(node, run.inputs, upstreamOutputs).resolved;
    const rawReviewInputs: Record<string, unknown> = { ...mapped, ...(extraInputs ?? {}) };
    const reviewInputs = this.truncateApprovalValue(rawReviewInputs) as Record<string, unknown>;

    const upstreamSummaries: WorkflowApprovalContextRecord['upstreamSummaries'] = {};
    for (const depId of node.dependsOn) {
      const depSt = run.stages[depId];
      if (!depSt) continue;
      upstreamSummaries[depId] = {
        status: depSt.status,
        summary: depSt.summary ? depSt.summary.slice(0, 1200) : null,
      };
    }

    const allRunArtifacts = this.deps.stateStore.listWorkflowArtifacts({ runId: run.runId, limit: 200 });
    const directDeps = new Set(node.dependsOn);
    const relevantArtifacts = allRunArtifacts.filter((a) => directDeps.has(a.stageId));
    const chosenArtifacts = relevantArtifacts.length > 0 ? relevantArtifacts : allRunArtifacts;
    const artifacts: WorkflowApprovalArtifactSummary[] = chosenArtifacts.slice(0, 40).map((a) => ({
      artifactId: a.artifactId,
      stageId: a.stageId,
      uri: a.uri,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
      sha256: a.sha256,
      producerNodeId: a.producer.nodeId,
    }));

    const redoCandidateStages = run.snapshot.definition.nodes
      .filter((n) => n.id !== node.id && run.stages[n.id]?.status === 'succeeded')
      .map((n) => n.id);
    const lockedOverrideKeys =
      node.approverPolicy === 'ops_host_change_review'
        ? new Set(['target_node', 'channel', 'apply_command', 'verify_command'])
        : null;
    const allowedInputOverrideKeys = Object.keys(run.snapshot.definition.inputSchema?.fields ?? {}).filter(
      (k) => !lockedOverrideKeys?.has(k),
    );

    const policy = node.approverPolicy ?? 'default';
    const summaryCandidate = ['summary', 'review_summary', 'message', 'rationale']
      .map((k) => rawReviewInputs[k])
      .find((v) => typeof v === 'string' && v.trim().length > 0);
    const summaryText =
      typeof summaryCandidate === 'string'
        ? summaryCandidate.trim().slice(0, 1000)
        : (stageState.summary ?? `Awaiting human approval under policy '${policy}'.`);

    const runEvents = this.deps.stateStore.getWorkflowRunEvents(run.runId, 200);
    const { trail: decisionTrail, attentionFlags } = buildDecisionTrailFromWorkflowRun({
      runId: run.runId,
      stages: run.stages,
      events: runEvents,
    });

    return {
      schemaVersion: 1,
      runId: run.runId,
      workflowId: run.workflowId,
      workflowVersion: run.pinnedVersion,
      stageId: node.id,
      approverPolicy: policy,
      description: node.description ?? null,
      summary: summaryText,
      reviewInputs,
      upstreamSummaries,
      artifacts,
      availableActions: {
        approve: true,
        reject: true,
        supportsRedoStages: redoCandidateStages.length > 0,
        supportsInputOverrides: allowedInputOverrideKeys.length > 0,
        allowedInputOverrideKeys,
        redoCandidateStages,
      },
      decisionTrail,
      attentionFlags,
      capturedAt: new Date().toISOString(),
    };
  }

  private getApprovalContextForRunNode(
    run: PersistedWorkflowRunRecord,
    node: WorkflowNodeDefinitionRecord,
    stageState: WorkflowStageExecutionStateRecord,
  ): WorkflowApprovalContextRecord {
    if (stageState.approvalContext) {
      return stageState.approvalContext;
    }
    const upstreamOutputs: Record<string, Record<string, unknown>> = {};
    for (const [id, st] of Object.entries(run.stages)) {
      if (st.output) upstreamOutputs[id] = st.output;
    }
    return this.buildWorkflowApprovalContext(
      run,
      node,
      stageState,
      upstreamOutputs,
      stageState.qualityGateResult ? { qualityGateResult: stageState.qualityGateResult } : undefined,
    );
  }

  /**
   * P15.5 — Records an explicit human approval or rejection for a paused approval or quality_gate stage,
   * and resumes workflow execution when appropriate.
   */
  public approveWorkflowStage(
    runId: string,
    stageId: string,
    decision: {
      status: 'approved' | 'rejected';
      approverId: string;
      note?: string;
      decisions?: Record<string, unknown>;
      redoStages?: string[];
      inputOverrides?: Record<string, unknown>;
    },
    options: { tenantId?: string } = {},
  ): PersistedWorkflowRunRecord | null {
    const run = this.host.getWorkflowRun(runId, options.tenantId);
    if (!run) return null;
    const stage = run.stages[stageId];
    if (!stage) {
      throw new PolicyViolationError('stage_not_found', `Workflow stage '${stageId}' not found`);
    }
    if (stage.status !== 'awaiting_approval') {
      throw new PolicyViolationError(
        'stage_not_awaiting_approval',
        `Workflow stage '${stageId}' is in state '${stage.status}', not 'awaiting_approval'`,
      );
    }
    if (!decision.approverId || !decision.approverId.trim()) {
      throw new PolicyViolationError('invalid_request', 'approverId is required');
    }

    const now = new Date().toISOString();
    const nextStages = { ...run.stages };
    const nextInputs = { ...run.inputs };

    // Apply bounded, schema-declared input overrides (e.g. changing TTS voice on redo)
    const stageNodeDef = run.snapshot.definition.nodes.find((n) => n.id === stageId);
    const lockedOverrideKeys =
      stageNodeDef?.approverPolicy === 'ops_host_change_review'
        ? new Set(['target_node', 'channel', 'apply_command', 'verify_command'])
        : null;
    if (decision.inputOverrides && typeof decision.inputOverrides === 'object' && !Array.isArray(decision.inputOverrides)) {
      const declaredFields = run.snapshot.definition.inputSchema?.fields ?? {};
      for (const [k, v] of Object.entries(decision.inputOverrides)) {
        if (lockedOverrideKeys?.has(k)) {
          throw new PolicyViolationError(
            'approval_input_override_forbidden',
            `Input '${k}' is locked by approval policy '${stageNodeDef?.approverPolicy}' and cannot be overridden at approval time.`,
          );
        }
        if (Object.prototype.hasOwnProperty.call(declaredFields, k)) {
          nextInputs[k] = v;
        }
      }
    }

    // Optional bounded interactive redo: reset selected upstream stages (e.g. voice/subtitles) and re-pause here
    const requestedRedo = Array.isArray(decision.redoStages)
      ? Array.from(new Set(decision.redoStages.filter((id) => typeof id === 'string' && id.trim().length > 0)))
      : [];
    if (requestedRedo.length > 0) {
      const maxApprovalRedos = 3;
      if (stage.reworkCount >= maxApprovalRedos) {
        throw new PolicyViolationError(
          'approval_redo_limit_exceeded',
          `Approval stage '${stageId}' has reached the maximum interactive redo limit (${maxApprovalRedos}).`,
        );
      }
      const validIds = new Set(run.snapshot.definition.nodes.map((n) => n.id));
      for (const targetId of requestedRedo) {
        if (!validIds.has(targetId) || !nextStages[targetId]) {
          throw new PolicyViolationError('invalid_redo_stage', `Unknown redo stage '${targetId}'`);
        }
        const target = nextStages[targetId]!;
        nextStages[targetId] = {
          ...target,
          status: 'pending',
          reworkCount: 0,
          output: null,
          errorCode: null,
          errorMessage: null,
          qualityGateResult: null,
          approvalContext: null,
          finishedAt: null,
        };
      }
      nextStages[stageId] = {
        ...stage,
        status: 'pending',
        reworkCount: stage.reworkCount + 1,
        approvalContext: null,
        approvalDecision: {
          status: 'pending',
          approverId: decision.approverId.trim(),
          ...(decision.note ? { note: decision.note } : {}),
          ...(decision.decisions ? { decisions: { ...decision.decisions } } : {}),
          decidedAt: now,
        },
        finishedAt: null,
      };
      this.deps.stateStore.updateWorkflowRun(runId, {
        status: 'running',
        inputs: nextInputs,
        stages: nextStages,
      });
      this.deps.stateStore.appendWorkflowRunEvent(runId, run.workflowId, 'workflow_stage_approval_redo', {
        stageId,
        approverId: decision.approverId.trim(),
        redoStages: requestedRedo,
        reworkCount: stage.reworkCount + 1,
        ...(decision.inputOverrides ? { inputOverrideKeys: Object.keys(decision.inputOverrides) } : {}),
        ...(decision.note ? { note: decision.note } : {}),
      });
      const opts = this.host.getRunOptions(runId);
      this.host.launchWorkflowRun(runId, opts);
      return this.deps.stateStore.getWorkflowRun(runId);
    }

    nextStages[stageId] = {
      ...stage,
      status: 'pending',
      // Preserve the captured approvalContext (including reviewInputs): the
      // persisted context is the audit record of what the approver reviewed,
      // and downstream verification (e.g. ops release-rollout approval-scope
      // coverage) reads the approved reviewInputs after the decision.
      approvalContext: stage.approvalContext,
      approvalDecision: {
        status: decision.status,
        approverId: decision.approverId.trim(),
        ...(decision.note ? { note: decision.note } : {}),
        ...(decision.decisions ? { decisions: { ...decision.decisions } } : {}),
        decidedAt: now,
      },
    };
    this.deps.stateStore.updateWorkflowRun(runId, {
      status: 'running',
      inputs: nextInputs,
      stages: nextStages,
    });
    this.deps.stateStore.appendWorkflowRunEvent(runId, run.workflowId, 'workflow_stage_approval_recorded', {
      stageId,
      status: decision.status,
      approverId: decision.approverId.trim(),
      ...(decision.decisions ? { decisions: decision.decisions } : {}),
      ...(decision.note ? { note: decision.note } : {}),
    });

    const opts = this.host.getRunOptions(runId);
    this.host.launchWorkflowRun(runId, opts);
    return this.deps.stateStore.getWorkflowRun(runId);
  }

  // ============================================================================
  // P15.4 — First-Class Artifact Management, Transfer & Lineage
  // ============================================================================

  public registerWorkflowArtifact(
    artifact: Omit<PersistedWorkflowArtifactRecord, 'schemaVersion' | 'createdAt'> & { createdAt?: string },
  ): PersistedWorkflowArtifactRecord {
    this.host.requirePlatform();
    const record: PersistedWorkflowArtifactRecord = {
      schemaVersion: 1,
      ...artifact,
      createdAt: artifact.createdAt ?? new Date().toISOString(),
    };
    // Validate parent references and tenant consistency before storing
    for (const parentId of record.parentArtifactIds) {
      const parent = this.deps.stateStore.getWorkflowArtifact(parentId);
      if (!parent) {
        throw new PolicyViolationError(
          'unknown_parent_artifact',
          `Artifact '${record.artifactId}' references unknown parent '${parentId}'`,
        );
      }
      if (parent.tenantId !== record.tenantId) {
        throw new PolicyViolationError(
          'cross_tenant_lineage_blocked',
          `Cross-tenant artifact lineage blocked between '${parentId}' and '${record.artifactId}'`,
        );
      }
    }
    this.deps.stateStore.putWorkflowArtifact(record);
    return record;
  }

  public getWorkflowArtifact(artifactId: string, tenantId?: string): PersistedWorkflowArtifactRecord | null {
    const rec = this.deps.stateStore.getWorkflowArtifact(artifactId);
    if (!rec) return null;
    if (tenantId !== undefined && rec.tenantId !== tenantId) return null;
    return rec;
  }

  public listWorkflowRunArtifacts(runId: string, tenantId?: string): PersistedWorkflowArtifactRecord[] {
    if (!this.host.getWorkflowRun(runId, tenantId)) return [];
    return this.deps.stateStore.listWorkflowArtifacts({ runId, tenantId });
  }

  public authorizeWorkflowArtifactTransfer(input: {
    artifactId: string;
    consumerNodeId: string;
    consumerTrustZone: NodeTrustZone;
    consumerTenantId: string;
    consumerWorkspaceId?: string;
    consumerAuthorized: boolean;
    expectedSha256?: string;
    nowIso?: string;
  }): WorkflowArtifactTransferDecision {
    const platform = this.host.requirePlatform();
    const target = this.deps.stateStore.getWorkflowArtifact(input.artifactId);
    const artifacts = target
      ? this.deps.stateStore.listWorkflowArtifacts({ workflowId: target.workflowId })
      : [];
    return platform.authorizeArtifactTransfer({
      artifacts,
      ...input,
    });
  }

  public traceWorkflowArtifactLineage(
    artifactId: string,
    tenantId?: string,
  ): WorkflowArtifactLineageTraceRecord | null {
    const platform = this.host.requirePlatform();
    const target = this.getWorkflowArtifact(artifactId, tenantId);
    if (!target) return null;
    const artifacts = this.deps.stateStore.listWorkflowArtifacts({
      workflowId: target.workflowId,
      tenantId: target.tenantId,
    });
    return platform.traceArtifactLineage(artifacts, artifactId);
  }

  public evaluateWorkflowArtifactRetention(
    artifactId: string,
    policy: WorkflowArtifactRetentionPolicyInput,
    options: { tenantId?: string; nowMs?: number } = {},
  ): WorkflowArtifactRetentionDecision {
    const platform = this.host.requirePlatform();
    const target = this.getWorkflowArtifact(artifactId, options.tenantId);
    const artifacts = target ? [target] : [];
    return platform.evaluateArtifactRetention(artifacts, artifactId, policy, options.nowMs);
  }

  public evaluateWorkflowQualityGateDirect(input: {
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
    return this.host.requirePlatform().evaluateQualityGate(input);
  }
}
