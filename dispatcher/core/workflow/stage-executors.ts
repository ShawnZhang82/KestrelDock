import crypto, { createHash } from 'node:crypto';
import {
  buildRemoteBlackboardContextText,
  consolidateAgentMemoryEntry,
  extractBlackboardPatchesFromOutput,
} from '../agent-memory-consolidator.js';
import { runDeliverableVerification } from '../deliverable-verifiers.js';
import type { PersistedVerificationResultRecord } from '../execution-fabric-hook.js';
import { assertWorkspaceAllowed, PolicyViolationError } from '../policy.js';
import { redactSensitiveText } from '../secret-hygiene.js';
import { TERMINAL_TASK_STATUSES, type TaskAuditContext, type TaskStatus } from '../types.js';
import type {
  PersistedWorkflowArtifactRecord,
  PersistedWorkflowRunRecord,
  PersistedWorkflowRunSnapshotRecord,
  WorkflowApprovalContextRecord,
  WorkflowHumanApprovalInput,
  WorkflowNodeDefinitionRecord,
  WorkflowPlatformHook,
  WorkflowQualityGatePolicyInput,
  WorkflowSemanticQualityInput,
  WorkflowStageExecutionStateRecord,
  WorkflowStageReworkFeedbackRecord,
} from '../workflow-platform-hook.js';
import { renderWorkflowPromptTemplate } from '../workflow-template.js';
import {
  applyStageFulfillmentPolicy,
  type WorkflowCoordinatorDeps,
  type WorkflowRunStartOptions,
  type WorkflowStageRuntimeOverrideResult,
} from './types.js';

export interface WorkflowStageExecutorHost {
  requirePlatform: () => WorkflowPlatformHook;
  buildWorkflowApprovalContext: (
    run: PersistedWorkflowRunRecord,
    node: WorkflowNodeDefinitionRecord,
    stageState: WorkflowStageExecutionStateRecord,
    upstreamOutputs: Record<string, Record<string, unknown>>,
    extraInputs?: Record<string, unknown>,
  ) => WorkflowApprovalContextRecord;
  startWorkflowRun: (
    workflowId: string,
    options?: WorkflowRunStartOptions,
  ) => Promise<PersistedWorkflowRunRecord>;
  waitForWorkflowRun: (
    runId: string,
    timeoutSeconds?: number,
    tenantId?: string,
  ) => Promise<PersistedWorkflowRunRecord | null>;
  isRunCancelled?: (runId: string) => boolean;
  recordStageRunning?: (
    runId: string,
    nodeId: string,
    patch: { taskRunId?: string; childWorkflowRunId?: string; attempts?: number; assignedNodeId?: string },
  ) => void;
}

/**
 * P57 Wave 2 (BUG-020): Cohesive P15.3–P15.5 Workflow Stage Execution Engine
 * (single, compete, team, subworkflow, quality_gate, approval, fulfillment &
 * blackboard CAS merge).
 */
export class WorkflowStageExecutorService {
  constructor(
    private readonly deps: WorkflowCoordinatorDeps,
    private readonly host: WorkflowStageExecutorHost,
  ) {}

  public async executeSingleStage(
    run: PersistedWorkflowRunRecord,
    node: WorkflowNodeDefinitionRecord,
    options: WorkflowRunStartOptions,
  ): Promise<{
    nodeId: string;
    stageState: WorkflowStageExecutionStateRecord;
    updatedSnapshot?: PersistedWorkflowRunSnapshotRecord;
    reworkResetNodeIds?: string[];
    reworkFeedback?: WorkflowStageReworkFeedbackRecord;
  }> {
    const platform = this.host.requirePlatform();
    let stageState: WorkflowStageExecutionStateRecord = {
      ...run.stages[node.id]!,
      status: 'running',
      startedAt: run.stages[node.id]?.startedAt ?? new Date().toISOString(),
    };
    let currentSnapshot = run.snapshot;

    const upstreamOutputs: Record<string, Record<string, unknown>> = {};
    for (const [nid, st] of Object.entries(run.stages)) {
      if (st.output) upstreamOutputs[nid] = st.output;
    }

    // Pure deterministic nodes: condition, approval, artifact
    if (node.kind === 'condition' || node.kind === 'approval' || node.kind === 'artifact') {
      const approvalDecision =
        node.kind === 'approval' && stageState.approvalDecision && stageState.approvalDecision.status !== 'pending'
          ? {
              status: stageState.approvalDecision.status,
              approverId: stageState.approvalDecision.approverId ?? 'operator',
              note: stageState.approvalDecision.note,
            }
          : undefined;
      const pureRes = platform.executePureNode(node, run.inputs, upstreamOutputs, approvalDecision);
      const now = new Date().toISOString();

      if (node.kind === 'approval' && pureRes.status === 'awaiting_approval') {
        const approvalContext = this.host.buildWorkflowApprovalContext(run, node, stageState, upstreamOutputs);
        stageState = {
          ...stageState,
          status: 'awaiting_approval',
          summary: pureRes.summary,
          approvalDecision: { status: 'pending' },
          approvalContext,
        };
        this.deps.stateStore.appendWorkflowRunEvent(run.runId, run.workflowId, 'workflow_stage_awaiting_approval', {
          stageId: node.id,
          approverPolicy: node.approverPolicy ?? 'default',
          summary: approvalContext.summary.slice(0, 500),
          reviewInputKeys: Object.keys(approvalContext.reviewInputs),
          artifactCount: approvalContext.artifacts.length,
        });
        return { nodeId: node.id, stageState };
      }

      if (node.kind === 'artifact' && pureRes.status === 'succeeded') {
        const mapped = platform.resolveNodeInputs(node, run.inputs, upstreamOutputs).resolved;
        const sha256 =
          typeof mapped['sha256'] === 'string' && /^[a-f0-9]{64}$/i.test(mapped['sha256'])
            ? mapped['sha256']
            : crypto.createHash('sha256').update(JSON.stringify(mapped)).digest('hex');
        const artifactId = `art_${run.runId}_${node.id}_${stageState.attempts + 1}`;
        const parentArtifactIds = node.dependsOn.flatMap((depId) => run.stages[depId]?.artifactIds ?? []);
        const tenantId = run.tenantId ?? 'default';
        const artRecord: PersistedWorkflowArtifactRecord = {
          schemaVersion: 1,
          artifactId,
          role: 'deliverable',
          uri: typeof mapped['uri'] === 'string' ? mapped['uri'] : `kdk://workflow/${run.runId}/${node.artifactName ?? node.id}`,
          sha256,
          sizeBytes: typeof mapped['sizeBytes'] === 'number' && Number.isInteger(mapped['sizeBytes']) ? mapped['sizeBytes'] : Buffer.byteLength(JSON.stringify(mapped), 'utf8'),
          mimeType: typeof mapped['mimeType'] === 'string' ? mapped['mimeType'] : 'application/json',
          producer: {
            nodeId: stageState.assignedNodeId ?? this.deps.nodeFederation.localNodeId,
            workerToolName: 'workflow_artifact',
            workerToolVersion: '1',
          },
          workflowId: run.workflowId,
          runId: run.runId,
          stageId: node.id,
          version: 1,
          retentionClass: 'deliverable',
          tenantId,
          dataPolicy: 'local_only',
          trustZone: 'private_lan',
          parentArtifactIds,
          validationEvidenceIds: node.dependsOn
            .map((depId) => run.stages[depId]?.qualityGateResult?.gateDecisionHash)
            .filter((h): h is string => typeof h === 'string'),
          createdAt: now,
        };
        this.deps.stateStore.putWorkflowArtifact(artRecord);
        stageState = {
          ...stageState,
          attempts: stageState.attempts + 1,
          status: 'succeeded',
          output: { ...(pureRes.output ?? {}), artifactId, sha256 },
          artifactIds: [...stageState.artifactIds, artifactId],
          summary: pureRes.summary,
          finishedAt: now,
        };
        this.deps.stateStore.appendWorkflowRunEvent(run.runId, run.workflowId, 'workflow_artifact_registered', {
          stageId: node.id,
          artifactId,
          sha256,
          parentArtifactIds,
        });
        return { nodeId: node.id, stageState };
      }

      const mergedPureOutput =
        node.kind === 'approval' && stageState.approvalDecision?.decisions
          ? { ...(pureRes.output ?? {}), ...stageState.approvalDecision.decisions }
          : (pureRes.output ?? null);
      stageState = {
        ...stageState,
        attempts: stageState.attempts + 1,
        status: pureRes.status,
        output: mergedPureOutput,
        summary: pureRes.summary,
        errorCode: pureRes.status === 'failed' ? pureRes.reasonCode : null,
        errorMessage: pureRes.status === 'failed' ? pureRes.summary : null,
        finishedAt: now,
      };
      this.deps.stateStore.appendWorkflowRunEvent(run.runId, run.workflowId, 'workflow_stage_completed', {
        stageId: node.id,
        kind: node.kind,
        status: stageState.status,
        reasonCode: pureRes.reasonCode,
      });
      return { nodeId: node.id, stageState };
    }

    // P15.5 Quality Gate node
    if (node.kind === 'quality_gate') {
      const now = new Date().toISOString();
      const mapped = platform.resolveNodeInputs(node, run.inputs, upstreamOutputs);
      const customPolicy = options.qualityGatePolicies?.[node.id];
      const persistedPolicy = node.qualityGatePolicy;
      const policy: WorkflowQualityGatePolicyInput = customPolicy ?? {
        gateId: persistedPolicy?.gateId ?? `gate_${node.id}`,
        requireTechnicalValidity: persistedPolicy?.requireTechnicalValidity ?? true,
        requireContentQuality: persistedPolicy?.requireContentQuality ?? false,
        ...(persistedPolicy?.minContentQualityScore !== undefined
          ? { minContentQualityScore: persistedPolicy.minContentQualityScore }
          : {}),
        impactFlags: persistedPolicy?.impactFlags ?? [],
        requireHumanApproval: persistedPolicy?.requireHumanApproval ?? Boolean(node.approverPolicy),
        maxReworkIterations: persistedPolicy?.maxReworkIterations ?? 1,
        escalateOnReworkExhausted: persistedPolicy?.escalateOnReworkExhausted ?? true,
      };

      // Find technical verification decision from upstream dependency or stage override
      let technicalDecision: PersistedVerificationResultRecord | null = null;
      let semanticEvaluation: WorkflowSemanticQualityInput | null = null;
      if (options.stageExecutorOverride) {
        const over = await options.stageExecutorOverride({
          run,
          node,
          assignedNodeId: stageState.assignedNodeId ?? this.deps.nodeFederation.localNodeId,
          mappedInputs: mapped.resolved,
          upstreamOutputs,
          attempt: stageState.attempts + 1,
        });
        if (over) {
          technicalDecision = over.verificationResult ?? null;
          semanticEvaluation = over.semanticEvaluation ?? null;
        }
      }
      if (!technicalDecision || !semanticEvaluation) {
        for (const depId of node.dependsOn) {
          const depOut = run.stages[depId]?.output;
          if (!technicalDecision) {
            const candidate = depOut?.['verificationResult'] as PersistedVerificationResultRecord | undefined;
            if (candidate && typeof candidate === 'object' && typeof candidate.accepted === 'boolean') {
              technicalDecision = candidate;
            }
          }
          if (!semanticEvaluation) {
            const sem = depOut?.['semanticEvaluation'] as WorkflowSemanticQualityInput | undefined;
            if (sem && typeof sem === 'object' && typeof sem.score === 'number' && typeof sem.status === 'string') {
              semanticEvaluation = sem;
            }
          }
        }
      }

      // P52/P55 bridge: when a quality_gate declares built-in 'deliverable_deterministic_check'
      // and no upstream stage emitted a formal verificationResult, run deterministic deliverable
      // verification directly on upstream summaries/workspace so distilled workflows execute end-to-end.
      if (
        !technicalDecision
        && Array.isArray(node.qualityGateValidatorIds)
        && node.qualityGateValidatorIds.includes('deliverable_deterministic_check')
      ) {
        const upstreamTexts: string[] = [];
        for (const depId of node.dependsOn) {
          const st = run.stages[depId];
          if (!st) continue;
          const outSum = typeof st.output?.['summary'] === 'string' ? st.output['summary'] : '';
          const stageSum = typeof st.summary === 'string' ? st.summary : '';
          const text = (outSum || stageSum).trim();
          if (text) upstreamTexts.push(text);
        }
        const combinedText = upstreamTexts.join('\n\n').trim();
        const rawWsInput = typeof run.inputs?.['workspace'] === 'string' && run.inputs['workspace'].trim()
          ? run.inputs['workspace'].trim()
          : null;
        let wsInput: string | null = rawWsInput;
        let workspaceViolation: string | null = null;
        if (rawWsInput && this.deps.allowedWorkspaces && this.deps.allowedWorkspaces.length > 0) {
          try {
            assertWorkspaceAllowed(rawWsInput, this.deps.allowedWorkspaces);
          } catch (err) {
            wsInput = null;
            workspaceViolation = err instanceof Error ? err.message : String(err);
          }
        }
        const detReport = runDeliverableVerification({
          workspaceDir: wsInput,
          reportText: combinedText,
          checkProjectContract: false,
        });
        const blockingFindings = detReport.findings.filter((f) => f.severity === 'critical' || f.severity === 'high');
        const failedChecks = [
          ...(workspaceViolation ? [`workspace_not_allowed:${workspaceViolation}`] : []),
          ...(combinedText ? [] : ['empty_upstream_output']),
          ...blockingFindings.map((f) => `${f.id}:${f.location}`),
        ];
        const accepted = !workspaceViolation && detReport.ok && combinedText.length > 0;
        const decisionHash = crypto
          .createHash('sha256')
          .update(JSON.stringify({ runId: run.runId, stageId: node.id, accepted, failedChecks }))
          .digest('hex');
        technicalDecision = {
          schemaVersion: 1,
          decisionScope: 'per_run_acceptance',
          contractId: 'deliverable_deterministic_check',
          runId: run.runId,
          accepted,
          outcome: accepted ? 'accepted' : 'rejected',
          agentDeclaredSuccess: true,
          selfDeclarationOverridden: !accepted,
          evidence: [
            ...detReport.passedChecks.map((chk, idx) => ({
              evidenceId: `det_pass_${idx + 1}`,
              kind: 'deterministic' as const,
              checkId: chk,
              required: true,
              passed: true,
              summary: chk,
              recordedAt: now,
            })),
            ...blockingFindings.map((f, idx) => ({
              evidenceId: `det_fail_${idx + 1}`,
              kind: 'deterministic' as const,
              checkId: f.id,
              required: true,
              passed: false,
              summary: `[${f.location}] ${f.observed}`,
              recordedAt: now,
            })),
          ],
          failedChecks,
          uncoveredCriteria: [],
          qualityMetricsIsolation: {
            separatedFromHistoricalQualityMetrics: true,
            mutatesHistoricalMetrics: false,
            historicalMetricsUsedForAcceptance: false,
          },
          decidedAt: now,
          decisionHash,
        };
      }

      const humanApproval: WorkflowHumanApprovalInput | null = stageState.approvalDecision
        ? {
            status: stageState.approvalDecision.status,
            approverId: stageState.approvalDecision.approverId,
            policyId: node.approverPolicy ?? 'default',
            note: stageState.approvalDecision.note,
            decidedAt: stageState.approvalDecision.decidedAt,
          }
        : null;

      const gateResult = platform.evaluateQualityGate({
        workflowId: run.workflowId,
        runId: run.runId,
        stageId: node.id,
        policy,
        technicalDecision,
        semanticEvaluation,
        humanApproval,
        reworkIterationsUsed: stageState.reworkCount,
        nowIso: now,
      });

      this.deps.stateStore.appendWorkflowRunEvent(run.runId, run.workflowId, 'workflow_quality_gate_evaluated', {
        stageId: node.id,
        gateId: gateResult.gateId,
        outcome: gateResult.outcome,
        canDeliverFinalOutput: gateResult.canDeliverFinalOutput,
        nextAction: gateResult.nextAction,
        dimensions: gateResult.dimensions,
        blockingReasons: [...gateResult.blockingReasons],
        gateDecisionHash: gateResult.gateDecisionHash,
      });

      if (gateResult.canDeliverFinalOutput) {
        stageState = {
          ...stageState,
          attempts: stageState.attempts + 1,
          status: 'succeeded',
          qualityGateResult: gateResult,
          output: { gatePassed: true, gateDecisionHash: gateResult.gateDecisionHash, dimensions: gateResult.dimensions },
          summary: `Quality gate '${gateResult.gateId}' passed.`,
          finishedAt: now,
        };
        return { nodeId: node.id, stageState };
      }

      if (gateResult.nextAction === 'await_approval') {
        const approvalContext = this.host.buildWorkflowApprovalContext(run, node, stageState, upstreamOutputs, {
          qualityGateResult: gateResult,
        });
        stageState = {
          ...stageState,
          status: 'awaiting_approval',
          qualityGateResult: gateResult,
          approvalDecision: { status: 'pending' },
          approvalContext,
          summary: `Quality gate '${gateResult.gateId}' awaiting human approval.`,
        };
        this.deps.stateStore.appendWorkflowRunEvent(run.runId, run.workflowId, 'workflow_stage_awaiting_approval', {
          stageId: node.id,
          gateId: gateResult.gateId,
          blockingReasons: [...gateResult.blockingReasons],
          summary: approvalContext.summary.slice(0, 500),
          artifactCount: approvalContext.artifacts.length,
        });
        return { nodeId: node.id, stageState };
      }

      const reworkTargets =
        Array.isArray(persistedPolicy?.reworkTargetStageIds) && persistedPolicy.reworkTargetStageIds.length > 0
          ? persistedPolicy.reworkTargetStageIds.filter((id) => Boolean(run.stages[id]) && id !== node.id)
          : [...node.dependsOn];
      if (gateResult.nextAction === 'rework' && reworkTargets.length > 0) {
        stageState = {
          ...stageState,
          attempts: stageState.attempts + 1,
          reworkCount: stageState.reworkCount + 1,
          qualityGateResult: gateResult,
          summary: `Quality gate '${gateResult.gateId}' triggered bounded rework (${stageState.reworkCount + 1}/${policy.maxReworkIterations}).`,
        };
        this.deps.stateStore.appendWorkflowRunEvent(run.runId, run.workflowId, 'workflow_stage_rework_scheduled', {
          stageId: node.id,
          reworkCount: stageState.reworkCount,
          maxReworkIterations: policy.maxReworkIterations,
          resetStageIds: reworkTargets,
        });
        return {
          nodeId: node.id,
          stageState,
          reworkResetNodeIds: reworkTargets,
          reworkFeedback: {
            round: stageState.reworkCount,
            fromGateId: gateResult.gateId,
            blockingReasons: [...gateResult.blockingReasons],
            summary: stageState.summary,
          },
        };
      }

      stageState = {
        ...stageState,
        attempts: stageState.attempts + 1,
        status: 'failed',
        qualityGateResult: gateResult,
        errorCode: gateResult.nextAction === 'escalate_human' ? 'quality_gate_escalated' : 'quality_gate_blocked',
        errorMessage: `Quality gate '${gateResult.gateId}' blocked delivery: ${gateResult.blockingReasons.join('; ')}`,
        finishedAt: now,
      };
      return { nodeId: node.id, stageState };
    }

    // Subworkflow node
    if (node.kind === 'subworkflow') {
      const now = new Date().toISOString();
      if (node.approvedSubworkflow !== true || !node.subworkflowId) {
        stageState = {
          ...stageState,
          attempts: stageState.attempts + 1,
          status: 'failed',
          errorCode: 'unapproved_subworkflow',
          errorMessage: `Subworkflow stage '${node.id}' is not explicitly approved.`,
          finishedAt: now,
        };
        return { nodeId: node.id, stageState };
      }
      const mapped = platform.resolveNodeInputs(node, run.inputs, upstreamOutputs);
      const childRun = await this.host.startWorkflowRun(node.subworkflowId, {
        version: node.subworkflowVersion,
        inputs: mapped.resolved,
        tenantId: run.tenantId,
        traceId: run.traceId,
        parentRunId: run.runId,
        sessionId: run.sessionId ?? undefined,
        chatThreadId: run.chatThreadId ?? undefined,
        depth: (options.depth ?? 0) + 1,
        placementCandidates: options.placementCandidates,
        nodePoolsByNodeId: options.nodePoolsByNodeId,
        stageExecutorOverride: options.stageExecutorOverride,
      });
      this.host.recordStageRunning?.(run.runId, node.id, {
        childWorkflowRunId: childRun.runId,
        attempts: stageState.attempts + 1,
      });
      const completedChild = await this.host.waitForWorkflowRun(childRun.runId, node.timeoutSeconds ?? 60, run.tenantId ?? undefined);
      stageState = {
        ...stageState,
        attempts: stageState.attempts + 1,
        childWorkflowRunId: childRun.runId,
        status: completedChild?.status === 'succeeded' ? 'succeeded' : 'failed',
        output: completedChild?.outputs ?? null,
        summary: `Subworkflow '${node.subworkflowId}' (${childRun.runId}) finished with status '${completedChild?.status ?? 'unknown'}'.`,
        errorCode: completedChild?.status === 'succeeded' ? null : (completedChild?.errorCode ?? 'subworkflow_failed'),
        errorMessage: completedChild?.status === 'succeeded' ? null : (completedChild?.errorMessage ?? 'Subworkflow failed'),
        finishedAt: new Date().toISOString(),
      };
      return { nodeId: node.id, stageState };
    }

    // P36.2: Multi-agent competition / tournament node ('compete')
    if (node.kind === 'compete') {
      return this.executeCompeteStage(run, node, stageState, upstreamOutputs, options);
    }

    // P40.3: Multi-agent Workgroup (Team) stage ('team')
    if (node.kind === 'team') {
      return this.executeTeamStage(run, node, stageState, upstreamOutputs, options);
    }

    // Agent or worker_tool node — with bounded retry & in-scope failover (P15.3)
    const maxAttempts = Math.max(1, options.maxStageAttempts ?? 2);
    const mapped = platform.resolveNodeInputs(node, run.inputs, upstreamOutputs);
    const inputFields = currentSnapshot.definition.inputSchema?.fields ?? {};
    const hardMissing = mapped.missingReferences.filter((ref) => {
      const idx = ref.indexOf(':$input.');
      if (idx < 0) return true;
      const fieldName = ref.slice(idx + ':$input.'.length);
      const spec = inputFields[fieldName];
      return !(spec && spec.required === false);
    });
    if (hardMissing.length > 0) {
      stageState = {
        ...stageState,
        attempts: stageState.attempts + 1,
        status: 'failed',
        errorCode: 'missing_mapped_inputs',
        errorMessage: `Missing mapped inputs: ${hardMissing.join(', ')}`,
        finishedAt: new Date().toISOString(),
      };
      return { nodeId: node.id, stageState };
    }

    const unavailableNodes = new Set<string>(options.unavailableNodeIds ?? []);
    let assignedNodeId = stageState.assignedNodeId ?? this.deps.nodeFederation.localNodeId;

    while (true) {
      const attempt = stageState.attempts + 1;
      stageState = {
        ...stageState,
        attempts: attempt,
        assignedNodeId,
        status: 'running',
      };

      const currentAssignment = currentSnapshot.placementSnapshot.stageAssignments.find((assignment) => assignment.nodeId === node.id);
      const outcome = await this.invokeStageExecutor(
        run,
        node,
        assignedNodeId,
        mapped.resolved,
        upstreamOutputs,
        attempt,
        options,
        currentAssignment?.assignedWorkerRef,
      );

      if (outcome.status === 'cancelled' || this.host.isRunCancelled?.(run.runId)) {
        stageState = {
          ...stageState,
          status: 'cancelled',
          taskRunId: outcome.taskRunId ?? stageState.taskRunId,
          dispatchedToWorker: outcome.dispatchedToWorker ?? stageState.dispatchedToWorker,
          errorCode: 'workflow_cancelled',
          errorMessage: outcome.errorMessage ?? 'Workflow run cancelled.',
          finishedAt: new Date().toISOString(),
        };
        return { nodeId: node.id, stageState, updatedSnapshot: currentSnapshot };
      }

      if (outcome.status === 'succeeded') {
        if ((node.kind === 'agent' || node.kind === 'worker_tool') && Array.isArray(node.outputFields) && node.outputFields.length > 0) {
          const outObj = outcome.output && typeof outcome.output === 'object' ? outcome.output : {};
          const missingFields = node.outputFields.filter(
            (field) => !Object.prototype.hasOwnProperty.call(outObj, field) || outObj[field] === undefined,
          );
          if (missingFields.length > 0) {
            this.deps.stateStore.appendWorkflowRunEvent(run.runId, run.workflowId, 'workflow_stage_output_contract_mismatch', {
              stageId: node.id,
              taskRunId: outcome.taskRunId ?? null,
              missingOutputFields: missingFields,
              declaredOutputFields: node.outputFields,
            });
          }
        }
        const now = new Date().toISOString();
        const registeredArtifactIds: string[] = [...stageState.artifactIds];
        const parentArtifactIds = node.dependsOn.flatMap((depId) => run.stages[depId]?.artifactIds ?? []);
        const tenantId = run.tenantId ?? 'default';

        for (let idx = 0; idx < (outcome.artifacts ?? []).length; idx += 1) {
          const art = outcome.artifacts![idx]!;
          if (!/^[a-f0-9]{64}$/i.test(art.sha256)) continue;
          const artifactId = `art_${run.runId}_${node.id}_${attempt}_${idx}`;
          const binding = currentSnapshot.stageBindings.find((b) => b.nodeId === node.id);
          this.deps.stateStore.putWorkflowArtifact({
            schemaVersion: 1,
            artifactId,
            role: 'intermediate',
            uri: art.uri ?? `kdk://tasks/${outcome.taskRunId ?? run.runId}/artifacts/${art.name}`,
            sha256: art.sha256,
            sizeBytes: art.sizeBytes,
            mimeType: art.mimeType,
            producer: {
              nodeId: assignedNodeId,
              ...(binding?.agentId ? { agentId: binding.agentId, agentVersion: binding.agentVersion } : {}),
              ...(binding?.workerToolName ? { workerToolName: binding.workerToolName, workerToolVersion: binding.workerToolVersion } : {}),
            },
            workflowId: run.workflowId,
            runId: run.runId,
            stageId: node.id,
            version: attempt,
            retentionClass: 'standard',
            tenantId,
            dataPolicy: 'local_only',
            trustZone: 'private_lan',
            parentArtifactIds,
            validationEvidenceIds: outcome.verificationResult ? [outcome.verificationResult.decisionHash] : [],
            createdAt: now,
          });
          registeredArtifactIds.push(artifactId);
        }

        stageState = {
          ...stageState,
          status: 'succeeded',
          taskRunId: outcome.taskRunId ?? stageState.taskRunId,
          dispatchedToWorker: outcome.dispatchedToWorker ?? true,
          output: {
            ...(outcome.output ?? {}),
            ...(outcome.verificationResult ? { verificationResult: outcome.verificationResult } : {}),
            ...(registeredArtifactIds.length > 0 ? { artifactIds: registeredArtifactIds } : {}),
          },
          summary: outcome.summary ?? `Stage '${node.id}' succeeded on '${assignedNodeId}'.`,
          artifactIds: registeredArtifactIds,
          errorCode: null,
          errorMessage: null,
          finishedAt: now,
        };
        this.deps.stateStore.appendWorkflowRunEvent(run.runId, run.workflowId, 'workflow_stage_completed', {
          stageId: node.id,
          kind: node.kind,
          assignedNodeId,
          attempt,
          status: 'succeeded',
          taskRunId: stageState.taskRunId,
          artifactCount: registeredArtifactIds.length,
        });
        return { nodeId: node.id, stageState, updatedSnapshot: currentSnapshot };
      }

      // Stage did not succeed -> evaluate bounded retry / in-scope failover via P15.3 policy
      let idempotencyClass = options.stageIdempotencyOverrides?.[node.id];
      if (!idempotencyClass && node.kind === 'agent') {
        // Pure zero-side-effect roles (no external MCP tools, and either write_access='none'
        // OR isolated per-run artifacts_only explicitly declared idempotent=true in role.yaml)
        // can safely fail over to an idle backup node if a low-spec VPS times out or stalls.
        const boundAgent = node.agentId ? this.deps.agentRegistry.getAgent(node.agentId) : undefined;
        const resolvedRoleId = boundAgent?.role ?? node.roleId;
        const roleDef = resolvedRoleId ? this.deps.roleRegistry.get(resolvedRoleId) : undefined;
        const noExternalMcp = !roleDef?.mcp_tools || roleDef.mcp_tools.length === 0;
        const safeIsolatedRole =
          roleDef &&
          noExternalMcp &&
          (roleDef.write_access === 'none' ||
            (roleDef.write_access === 'artifacts_only' && roleDef.idempotent === true));
        if (safeIsolatedRole) {
          idempotencyClass = 'idempotent';
        }
      }
      const strictPinned =
        Boolean(options.strictPinnedNodes?.includes(node.id))
        || options.dataLocality === 'strict_local'
        || node.localOnly === true;
      const failover = platform.planStageFailover({
        snapshot: currentSnapshot,
        node,
        failedNodeId: assignedNodeId,
        outcomeStatus: outcome.status,
        attemptCount: attempt,
        maxAttempts,
        reworkCount: stageState.reworkCount,
        idempotencyClass,
        dispatchedToWorker: outcome.dispatchedToWorker ?? false,
        dataLocality: options.dataLocality,
        strictPinnedNode: strictPinned,
        unavailableNodeIds: [...unavailableNodes],
      });

      this.deps.stateStore.appendWorkflowRunEvent(
        run.runId,
        run.workflowId,
        failover.traceEvent.eventType,
        failover.traceEvent as unknown as Record<string, unknown>,
      );

      if (
        (failover.action === 'failover_eligible_node' || failover.action === 'retry_same_node')
        && failover.targetNodeId
      ) {
        if (failover.targetNodeId !== assignedNodeId) {
          unavailableNodes.add(assignedNodeId);
          const reassignedAt = new Date().toISOString();
          currentSnapshot = platform.recordStageReassignment(currentSnapshot, {
            nodeId: node.id,
            fromNodeId: assignedNodeId,
            toNodeId: failover.targetNodeId,
            reason: failover.rationale,
            reassignedAt,
          });
          this.deps.stateStore.appendWorkflowRunEvent(run.runId, run.workflowId, 'stage_reassigned', {
            stageId: node.id,
            fromNodeId: assignedNodeId,
            toNodeId: failover.targetNodeId,
            reasonCode: failover.reasonCode,
            rationale: failover.rationale,
            snapshotHash: currentSnapshot.snapshotHash,
          });
          assignedNodeId = failover.targetNodeId;
        }
        continue;
      }

      stageState = {
        ...stageState,
        status: outcome.status,
        taskRunId: outcome.taskRunId ?? stageState.taskRunId,
        dispatchedToWorker: outcome.dispatchedToWorker ?? false,
        errorCode: outcome.errorCode ?? failover.reasonCode,
        errorMessage: outcome.errorMessage ?? failover.rationale,
        finishedAt: new Date().toISOString(),
      };
      this.deps.stateStore.appendWorkflowRunEvent(run.runId, run.workflowId, 'workflow_stage_failed', {
        stageId: node.id,
        assignedNodeId,
        attempt,
        status: stageState.status,
        errorCode: stageState.errorCode,
        failoverAction: failover.action,
        failoverReasonCode: failover.reasonCode,
      });
      return { nodeId: node.id, stageState, updatedSnapshot: currentSnapshot };
    }
  }

  private async executeCompeteStage(
    run: PersistedWorkflowRunRecord,
    node: WorkflowNodeDefinitionRecord,
    initialStageState: WorkflowStageExecutionStateRecord,
    upstreamOutputs: Record<string, Record<string, unknown>>,
    options: WorkflowRunStartOptions,
  ): Promise<{
    nodeId: string;
    stageState: WorkflowStageExecutionStateRecord;
  }> {
    const platform = this.host.requirePlatform();
    const cfg = node.competeConfig;
    const now = new Date().toISOString();
    if (!cfg || !Array.isArray(cfg.candidates) || cfg.candidates.length < 2) {
      return {
        nodeId: node.id,
        stageState: {
          ...initialStageState,
          attempts: initialStageState.attempts + 1,
          status: 'failed',
          errorCode: 'invalid_compete_config',
          errorMessage: `Compete stage '${node.id}' requires at least 2 candidates.`,
          finishedAt: now,
        },
      };
    }

    const mapped = platform.resolveNodeInputs(node, run.inputs, upstreamOutputs);
    const inputFields = run.snapshot.definition.inputSchema?.fields ?? {};
    const templateInputs: Record<string, unknown> = { ...run.inputs };
    for (const [fieldName, spec] of Object.entries(inputFields)) {
      if (spec.required === false && !Object.prototype.hasOwnProperty.call(templateInputs, fieldName)) {
        templateInputs[fieldName] = '';
      }
    }
    const basePrompt = node.taskPrompt ?? node.description ?? node.id;
    const renderedBase = renderWorkflowPromptTemplate(basePrompt, {
      inputs: templateInputs,
      nodes: upstreamOutputs,
    }).rendered;
    const reworkFb = run.stages[node.id]?.reworkFeedback;
    const reworkSuffix =
      reworkFb && reworkFb.blockingReasons.length > 0
        ? `\n\n## Revision Feedback from Quality Gate (${reworkFb.fromGateId}, Round ${reworkFb.round})\nAddress every blocking issue below:\n${reworkFb.blockingReasons.map((r) => `- ${r}`).join('\n')}`
        : '';

    const assignedNodeId = initialStageState.assignedNodeId ?? this.deps.nodeFederation.localNodeId;
    const maxConcurrent = Math.max(1, Math.min(6, cfg.maxConcurrent ?? 3));
    const attempt = initialStageState.attempts + 1;

    interface CandidateResult {
      candidateId: string;
      agentId?: string;
      roleId?: string;
      status: string;
      verified: boolean;
      score: number | null;
      output: Record<string, unknown> | null;
      summary: string | null;
      taskRunId: string | null;
      errorMessage: string | null;
      durationMs: number;
    }

    const runCandidate = async (
      cand: (typeof cfg.candidates)[number],
    ): Promise<CandidateResult> => {
      const startMs = Date.now();
      const resolvedAgent = cand.agentId ? this.deps.agentRegistry.getAgent(cand.agentId) : undefined;
      const roleId = cand.roleId ?? resolvedAgent?.role ?? 'general/researcher';
      const candPromptRaw = cand.taskPromptOverride
        ? renderWorkflowPromptTemplate(cand.taskPromptOverride, {
            inputs: templateInputs,
            nodes: upstreamOutputs,
          }).rendered
        : renderedBase;
      const personaSuffix = cand.personaHint ? `\n\n## Candidate Focus\n${cand.personaHint}` : '';
      const syntheticNode: WorkflowNodeDefinitionRecord = {
        ...node,
        id: `${node.id}::${cand.id}`,
        kind: 'agent',
        agentId: cand.agentId,
        roleId,
        taskPrompt: `${candPromptRaw}${personaSuffix}${reworkSuffix}`,
      };
      const outcome = await this.invokeStageExecutor(
        run,
        syntheticNode,
        assignedNodeId,
        mapped.resolved,
        upstreamOutputs,
        attempt,
        options,
        cand.workerRef,
      );
      const outObj = outcome.output && typeof outcome.output === 'object' ? outcome.output : null;
      const rawScore = outObj
        ? (typeof outObj['quality_score'] === 'number'
            ? outObj['quality_score']
            : typeof outObj['score'] === 'number'
              ? outObj['score']
              : null)
        : null;
      const verified =
        outcome.status === 'succeeded' &&
        (outcome.verificationResult ? outcome.verificationResult.accepted === true : true);
      return {
        candidateId: cand.id,
        agentId: cand.agentId,
        roleId,
        status: outcome.status,
        verified,
        score: rawScore,
        output: outObj,
        summary: outcome.summary ?? null,
        taskRunId: outcome.taskRunId ?? null,
        errorMessage: outcome.errorMessage ?? null,
        durationMs: Date.now() - startMs,
      };
    };

    const results: CandidateResult[] = [];
    let earlyWinner: CandidateResult | null = null;
    for (let i = 0; i < cfg.candidates.length; i += maxConcurrent) {
      const wave = cfg.candidates.slice(i, i + maxConcurrent);
      const waveResults = await Promise.all(wave.map((cand) => runCandidate(cand)));
      results.push(...waveResults);
      if (cfg.selectionStrategy === 'first_verified') {
        const hit = waveResults.find((r) => r.status === 'succeeded' && r.verified);
        if (hit) {
          earlyWinner = hit;
          break;
        }
      }
    }

    const succeeded = results.filter((r) => r.status === 'succeeded');
    if (succeeded.length === 0) {
      this.deps.stateStore.appendWorkflowRunEvent(run.runId, run.workflowId, 'workflow_compete_completed', {
        stageId: node.id,
        selectionStrategy: cfg.selectionStrategy,
        winnerCandidateId: null,
        candidates: results.map((r) => ({
          candidateId: r.candidateId,
          agentId: r.agentId ?? null,
          roleId: r.roleId ?? null,
          status: r.status,
          verified: r.verified,
          durationMs: r.durationMs,
        })),
      });
      return {
        nodeId: node.id,
        stageState: {
          ...initialStageState,
          attempts: attempt,
          status: 'failed',
          errorCode: 'compete_no_viable_candidate',
          errorMessage: `All ${results.length} candidates in compete stage '${node.id}' failed.`,
          finishedAt: new Date().toISOString(),
        },
      };
    }

    const verifiedPool = succeeded.filter((r) => r.verified);
    const pool = verifiedPool.length > 0 ? verifiedPool : succeeded;
    const deterministicBest = [...pool].sort((a, b) => {
      if (a.verified !== b.verified) return a.verified ? -1 : 1;
      const sa = a.score ?? -Infinity;
      const sb = b.score ?? -Infinity;
      if (sa !== sb) return sb - sa;
      return a.durationMs - b.durationMs;
    })[0]!;

    let winner = earlyWinner ?? deterministicBest;
    let finalOutput: Record<string, unknown> = { ...(winner.output ?? { summary: winner.summary }) };
    let judgeRationale: string | null = null;

    const judgeRoleId =
      cfg.judgeRoleId ??
      (cfg.judgeAgentId ? this.deps.agentRegistry.getAgent(cfg.judgeAgentId)?.role : undefined);

    if (
      cfg.selectionStrategy === 'judge_best' &&
      pool.length >= 2 &&
      (cfg.judgeAgentId || judgeRoleId)
    ) {
      const rubricBlock =
        cfg.rubric && cfg.rubric.length > 0
          ? `\n\nRubric:\n${cfg.rubric.map((r, idx) => `${idx + 1}. ${r}`).join('\n')}`
          : '';
      const candidatesSummary = pool
        .map(
          (c, idx) =>
            `### Candidate ${idx + 1} (id: ${c.candidateId}, verified: ${c.verified})\n${JSON.stringify(c.output ?? { summary: c.summary }).slice(0, 4000)}`,
        )
        .join('\n\n');
      const judgeNode: WorkflowNodeDefinitionRecord = {
        ...node,
        id: `${node.id}::judge`,
        kind: 'agent',
        agentId: cfg.judgeAgentId,
        roleId: judgeRoleId ?? 'coding/reviewer',
        taskPrompt: `You are an independent Judge evaluating ${pool.length} candidate solutions for stage '${node.id}'.${rubricBlock}\n\nReturn JSON with { "winner_id": "<candidate_id>", "rationale": "<concise justification>" }.\n\n${candidatesSummary}`,
      };
      const judgeOutcome = await this.invokeStageExecutor(
        run,
        judgeNode,
        assignedNodeId,
        mapped.resolved,
        upstreamOutputs,
        attempt,
        options,
      );
      if (judgeOutcome.status === 'succeeded' && judgeOutcome.output) {
        const chosenId = String(
          judgeOutcome.output['winner_id'] ??
            judgeOutcome.output['selected_candidate_id'] ??
            judgeOutcome.output['winner'] ??
            '',
        ).trim();
        const matched = pool.find((c) => c.candidateId === chosenId);
        if (matched) {
          winner = matched;
          finalOutput = { ...(winner.output ?? { summary: winner.summary }) };
        }
        judgeRationale =
          typeof judgeOutcome.output['rationale'] === 'string'
            ? judgeOutcome.output['rationale']
            : (judgeOutcome.summary ?? null);
      }
    } else if (
      cfg.selectionStrategy === 'synthesize' &&
      pool.length >= 2 &&
      (cfg.judgeAgentId || judgeRoleId)
    ) {
      const rubricBlock =
        cfg.rubric && cfg.rubric.length > 0
          ? `\n\nSynthesis Rubric:\n${cfg.rubric.map((r, idx) => `${idx + 1}. ${r}`).join('\n')}`
          : '';
      const candidatesSummary = pool
        .map(
          (c, idx) =>
            `### Candidate ${idx + 1} (id: ${c.candidateId})\n${JSON.stringify(c.output ?? { summary: c.summary }).slice(0, 4000)}`,
        )
        .join('\n\n');
      const synthNode: WorkflowNodeDefinitionRecord = {
        ...node,
        id: `${node.id}::synthesizer`,
        kind: 'agent',
        agentId: cfg.judgeAgentId,
        roleId: judgeRoleId ?? winner.roleId ?? 'general/researcher',
        taskPrompt: `Synthesize the strongest elements from the ${pool.length} candidate solutions below into one cohesive, higher-quality final output for stage '${node.id}'.${rubricBlock}\n\n${candidatesSummary}`,
      };
      const synthOutcome = await this.invokeStageExecutor(
        run,
        synthNode,
        assignedNodeId,
        mapped.resolved,
        upstreamOutputs,
        attempt,
        options,
      );
      if (synthOutcome.status === 'succeeded' && synthOutcome.output) {
        finalOutput = { ...synthOutcome.output };
        judgeRationale = synthOutcome.summary ?? 'Synthesized best elements across candidates.';
      }
    }

    const competeMeta = {
      strategy: cfg.selectionStrategy,
      winnerCandidateId: winner.candidateId,
      winnerAgentId: winner.agentId ?? null,
      winnerRoleId: winner.roleId ?? null,
      candidateCount: results.length,
      succeededCount: succeeded.length,
      judgeRationale,
      candidates: results.map((r) => ({
        candidateId: r.candidateId,
        agentId: r.agentId ?? null,
        roleId: r.roleId ?? null,
        status: r.status,
        verified: r.verified,
        score: r.score,
        won: r.candidateId === winner.candidateId,
        durationMs: r.durationMs,
      })),
    };

    this.deps.stateStore.appendWorkflowRunEvent(
      run.runId,
      run.workflowId,
      'workflow_compete_completed',
      {
        stageId: node.id,
        ...competeMeta,
      },
    );

    const finishedAt = new Date().toISOString();
    return {
      nodeId: node.id,
      stageState: {
        ...initialStageState,
        attempts: attempt,
        status: 'succeeded',
        taskRunId: winner.taskRunId,
        dispatchedToWorker: true,
        output: {
          ...finalOutput,
          _compete: competeMeta,
        },
        summary: `Compete (${cfg.selectionStrategy}) selected '${winner.candidateId}' (${succeeded.length}/${results.length} succeeded).`,
        errorCode: null,
        errorMessage: null,
        finishedAt,
      },
    };
  }

  /**
   * P40.3 — Executes a Workflow `kind: 'team'` stage by delegating to AgentTeamService
   * after enforcing fail-closed team existence, Tenant ownership, and Role permission ceiling.
   */
  private async executeTeamStage(
    run: PersistedWorkflowRunRecord,
    node: WorkflowNodeDefinitionRecord,
    initialStageState: WorkflowStageExecutionStateRecord,
    upstreamOutputs: Record<string, Record<string, unknown>>,
    options: WorkflowRunStartOptions,
  ): Promise<{ nodeId: string; stageState: WorkflowStageExecutionStateRecord }> {
    const tc = node.teamConfig;
    const assignedNodeId = initialStageState.assignedNodeId ?? this.deps.nodeFederation.localNodeId;
    if (!tc?.teamId) {
      return {
        nodeId: node.id,
        stageState: {
          ...initialStageState,
          attempts: initialStageState.attempts + 1,
          status: 'failed',
          errorCode: 'missing_team_config',
          errorMessage: `Team stage '${node.id}' has no teamConfig.teamId.`,
          finishedAt: new Date().toISOString(),
        },
      };
    }

    const platform = this.host.requirePlatform();
    const mapped = platform.resolveNodeInputs(node, run.inputs, upstreamOutputs);
    const renderedPrompt = renderWorkflowPromptTemplate(
      node.taskPrompt ?? `Execute team stage '${node.id}'`,
      {
        inputs: { ...run.inputs, ...mapped.resolved },
        nodes: upstreamOutputs,
      },
    );

    if (options.stageExecutorOverride) {
      const overridden = await options.stageExecutorOverride({
        run,
        node,
        assignedNodeId,
        mappedInputs: mapped.resolved,
        upstreamOutputs,
        attempt: initialStageState.attempts + 1,
      });
      if (overridden) {
        const finalized = this.finalizeStageFulfillment(run, node, overridden);
        return {
          nodeId: node.id,
          stageState: {
            ...initialStageState,
            attempts: initialStageState.attempts + 1,
            assignedNodeId,
            status: finalized.status,
            output: finalized.output ?? null,
            summary: finalized.summary ?? null,
            errorCode: finalized.errorCode ?? null,
            errorMessage: finalized.errorMessage ?? null,
            finishedAt: new Date().toISOString(),
          },
        };
      }
    }

    const tenantFilter = run.tenantId ?? undefined;
    const team = this.deps.stateStore.getTeam(tc.teamId, tenantFilter);
    if (!team) {
      return {
        nodeId: node.id,
        stageState: {
          ...initialStageState,
          attempts: initialStageState.attempts + 1,
          status: 'failed',
          errorCode: 'team_not_found',
          errorMessage: `Team '${tc.teamId}' not found in caller tenant scope.`,
          finishedAt: new Date().toISOString(),
        },
      };
    }

    // Fail-closed permission ceiling: every team member's Role permission_tier must be <= workflow maxTier
    const PERM_RANK: Record<string, number> = {
      read: 0,
      write: 1,
      execute: 2,
      deploy: 3,
      admin: 4,
    };
    const maxTier = run.snapshot.definition.permissionRequirements?.maxTier ?? 'read';
    const maxRank = PERM_RANK[maxTier] ?? 0;
    for (const member of team.members) {
      const boundAgent = member.agentId ? this.deps.agentRegistry.getAgent(member.agentId) : undefined;
      const roleId = boundAgent?.role ?? member.roleId;
      const role = this.deps.roleRegistry.get(roleId);
      if (!role) {
        return {
          nodeId: node.id,
          stageState: {
            ...initialStageState,
            attempts: initialStageState.attempts + 1,
            status: 'failed',
            errorCode: 'team_member_role_unknown',
            errorMessage: `Team '${team.name}' member '${member.label}' references unknown role '${roleId}'.`,
            finishedAt: new Date().toISOString(),
          },
        };
      }
      const memberRank = PERM_RANK[role.permission_tier ?? 'read'] ?? 99;
      if (memberRank > maxRank) {
        return {
          nodeId: node.id,
          stageState: {
            ...initialStageState,
            attempts: initialStageState.attempts + 1,
            status: 'failed',
            errorCode: 'team_permission_tier_exceeded',
            errorMessage: `Team '${team.name}' member '${member.label}' role '${roleId}' has permission_tier='${role.permission_tier}' exceeding workflow maxTier='${maxTier}'.`,
            finishedAt: new Date().toISOString(),
          },
        };
      }
    }

    if (!this.deps.runTeamTask) {
      return {
        nodeId: node.id,
        stageState: {
          ...initialStageState,
          attempts: initialStageState.attempts + 1,
          status: 'failed',
          errorCode: 'team_runner_unavailable',
          errorMessage: 'AgentTeamService is not wired into WorkflowCoordinator.',
          finishedAt: new Date().toISOString(),
        },
      };
    }

    const latestRun = this.deps.stateStore.getWorkflowRun(run.runId);
    const bbSnapshot = buildRemoteBlackboardContextText(
      latestRun?.blackboard ?? null,
      node.blackboardWriteNamespaces,
    );
    const teamPrompt = bbSnapshot
      ? `${bbSnapshot}\n\n---\n\n${renderedPrompt.rendered}`
      : renderedPrompt.rendered;

    const teamCallStack = Array.from(
      new Set([...(options.workflowCallStack ?? []), run.workflowId]),
    );
    try {
      const teamRun = await this.deps.runTeamTask(team.teamId, {
        prompt: teamPrompt,
        workspace: options.workspace,
        targetNode: tc.targetNode ?? null,
        tenantId: tenantFilter,
        modeOverride: tc.modeOverride,
        workflowNestingDepth: options.depth ?? 0,
        workflowCallStack: teamCallStack,
      });
      const outcome = teamRun.results[team.teamId];
      const succeeded = teamRun.status === 'succeeded' && outcome?.status === 'succeeded';

      if (succeeded && outcome) {
        const mergedPatches: Record<string, unknown> = {};
        for (const m of outcome.memberResults) {
          const p = extractBlackboardPatchesFromOutput(m.output ?? null);
          if (p) Object.assign(mergedPatches, p);
        }
        const stageOutput: Record<string, unknown> = {
          summary: outcome.finalSummary,
          teamRunId: teamRun.teamRunId,
          teamId: team.teamId,
          teamName: team.name,
          coordinationMode: outcome.coordinationMode,
          members: outcome.memberResults.map((m) => ({
            label: m.label,
            agentId: m.agentId,
            roleId: m.roleId,
            status: m.status,
            summary: m.summary,
          })),
          ...(Object.keys(mergedPatches).length > 0 ? { blackboard_patches: mergedPatches } : {}),
        };
        const finalized = this.finalizeStageFulfillment(run, node, {
          status: 'succeeded',
          output: stageOutput,
          summary: outcome.finalSummary,
        });
        return {
          nodeId: node.id,
          stageState: {
            ...initialStageState,
            attempts: initialStageState.attempts + 1,
            assignedNodeId,
            status: finalized.status,
            output: finalized.output ?? stageOutput,
            summary: finalized.summary ?? outcome.finalSummary,
            errorCode: null,
            errorMessage: null,
            finishedAt: new Date().toISOString(),
          },
        };
      }

      return {
        nodeId: node.id,
        stageState: {
          ...initialStageState,
          attempts: initialStageState.attempts + 1,
          assignedNodeId,
          status: 'failed',
          output: outcome ? { summary: outcome.finalSummary, teamRunId: teamRun.teamRunId } : null,
          summary: outcome?.finalSummary ?? `Team '${team.name}' failed (${teamRun.status}).`,
          errorCode: 'team_stage_failed',
          errorMessage: `Team '${team.name}' run '${teamRun.teamRunId}' finished with status '${teamRun.status}'.`,
          finishedAt: new Date().toISOString(),
        },
      };
    } catch (err) {
      return {
        nodeId: node.id,
        stageState: {
          ...initialStageState,
          attempts: initialStageState.attempts + 1,
          assignedNodeId,
          status: 'failed',
          errorCode: 'team_stage_error',
          errorMessage: err instanceof Error ? err.message : String(err),
          finishedAt: new Date().toISOString(),
        },
      };
    }
  }

  private finalizeStageFulfillment(
    run: PersistedWorkflowRunRecord,
    node: WorkflowNodeDefinitionRecord,
    outcome: WorkflowStageRuntimeOverrideResult,
  ): WorkflowStageRuntimeOverrideResult {
    const finalized = applyStageFulfillmentPolicy(node, outcome);
    if (outcome.fulfillment && outcome.fulfillment !== 'complete') {
      this.deps.stateStore.appendWorkflowRunEvent(run.runId, run.workflowId, 'workflow_stage_degraded', {
        stageId: node.id,
        fulfillment: outcome.fulfillment,
        fallbackPlanId: outcome.fallbackPlanId ?? null,
        degradationReason: outcome.degradationReason
          ? redactSensitiveText(outcome.degradationReason).slice(0, 300)
          : null,
        accepted: node.acceptDegradedFulfillment === true,
      });
    }

    // P40.1: Hub-authoritative CAS merge of optional `blackboard_patches` returned by
    // remote (or local) workflow Agent stages, enforcing node.blackboardWriteNamespaces + 64 KiB cap.
    if (finalized.status === 'succeeded' && finalized.output) {
      const patches = extractBlackboardPatchesFromOutput(finalized.output);
      if (patches) {
        const tenantFilter = run.tenantId ?? undefined;
        let merged = false;
        let lastError: string | undefined;
        for (let attemptIdx = 0; attemptIdx < 3; attemptIdx++) {
          const latestRun = this.deps.stateStore.getWorkflowRun(run.runId);
          const expectedVersion = latestRun?.blackboard?.version ?? 0;
          const patchRes = this.deps.stateStore.patchWorkflowBlackboard(run.runId, {
            expectedVersion,
            entries: patches,
            writerStageId: node.id,
            allowedNamespaces: node.blackboardWriteNamespaces,
            tenantId: tenantFilter,
          });
          if (patchRes.ok && patchRes.blackboard) {
            this.deps.stateStore.appendWorkflowRunEvent(run.runId, run.workflowId, 'workflow_blackboard_patched', {
              stageId: node.id,
              version: patchRes.blackboard.version,
              keys: Object.keys(patches),
              source: 'stage_output_merge',
            });
            merged = true;
            break;
          }
          lastError = patchRes.message ?? patchRes.code;
          if (patchRes.code !== 'cas_conflict') break;
        }
        if (!merged && lastError) {
          this.deps.stateStore.appendWorkflowRunEvent(run.runId, run.workflowId, 'workflow_blackboard_patch_rejected', {
            stageId: node.id,
            keys: Object.keys(patches),
            reason: lastError,
          });
        }
      }
    }

    // P40.1: Auto-consolidate completed workflow Agent stage outcomes back into bound Agent memory_namespace
    if (finalized.status === 'succeeded' && node.agentId) {
      const boundAgent = this.deps.agentRegistry.getAgent(node.agentId);
      if (boundAgent?.memory_namespace) {
        consolidateAgentMemoryEntry({
          stateStore: this.deps.stateStore,
          memoryNamespace: boundAgent.memory_namespace,
          source: 'workflow',
          runId: finalized.taskRunId ?? run.runId,
          workflowId: run.workflowId,
          stageId: node.id,
          prompt: node.taskPrompt ?? `${run.workflowId}/${node.id}`,
          replySummary: finalized.summary ?? JSON.stringify(finalized.output ?? {}).slice(0, 260),
          result: finalized.output ?? null,
          tenantId: run.tenantId ?? null,
        });
      }
    }

    return finalized;
  }

  private async invokeStageExecutor(
    run: PersistedWorkflowRunRecord,
    node: WorkflowNodeDefinitionRecord,
    assignedNodeId: string,
    mappedInputs: Record<string, unknown>,
    upstreamOutputs: Record<string, Record<string, unknown>>,
    attempt: number,
    options: WorkflowRunStartOptions,
    assignedWorkerRef?: string,
  ): Promise<WorkflowStageRuntimeOverrideResult> {
    if (options.stageExecutorOverride) {
      const overridden = await options.stageExecutorOverride({
        run,
        node,
        assignedNodeId,
        mappedInputs,
        upstreamOutputs,
        attempt,
      });
      if (overridden) return this.finalizeStageFulfillment(run, node, overridden);
    }

    const isLocal =
      node.localOnly === true
      || assignedNodeId === this.deps.nodeFederation.localNodeId
      || assignedNodeId === 'local';
    const workspace = options.workspace ?? this.deps.defaultWorkspace();
    const stageCallStack = Array.from(
      new Set([...(options.workflowCallStack ?? []), run.workflowId]),
    );
    const auditContext: Partial<TaskAuditContext> = {
      traceId: run.traceId,
      parentRunId: run.runId,
      workflowId: run.workflowId,
      workflowNodeId: node.id,
      workflowNestingDepth: options.depth ?? 0,
      workflowCallStack: stageCallStack,
      tenantId: run.tenantId,
      initiator: 'system',
      initiatorId: `workflow:${run.workflowId}`,
      originNodeId: assignedNodeId,
      ...(run.chatThreadId ? { chatThreadId: run.chatThreadId } : {}),
      ...((run.tenantId ?? null) === null ? { platformOperator: true } : {}),
    };

    const pollUntilTerminal = async (
      initialRes: Awaited<ReturnType<WorkflowCoordinatorDeps['dispatchTask']>>,
      timeoutSeconds: number,
    ): Promise<Awaited<ReturnType<WorkflowCoordinatorDeps['dispatchTask']>>> => {
      let current = initialRes;
      if (
        TERMINAL_TASK_STATUSES.has(current.status as TaskStatus) ||
        !this.deps.getTaskAsync
      ) {
        return current;
      }
      // Queue-aware deadline + validating tail grace + auto-cancel on real timeout:
      // 1) While a task is still 'queued' on a busy/low-spec VPS, do not burn its execution timeout
      //    (bounded by queueAllowanceMs so a wedged queue still terminates cleanly).
      // 2) Once the task enters 'running', start the execution timer for timeoutSeconds.
      // 3) If the task has already reached 'validating' (inference finished) when timeoutSeconds
      //    expires, grant up to 60s tail grace (when timeoutSeconds >= 10) instead of discarding valid work.
      const execBudgetMs = Math.max(1, timeoutSeconds) * 1000;
      const queueAllowanceMs = timeoutSeconds >= 10 ? Math.min(600_000, execBudgetMs * 2) : execBudgetMs;
      const validatingGraceMs = timeoutSeconds >= 10 ? Math.min(120_000, execBudgetMs) : 0;
      const pollStartMs = Date.now();
      let execStartedAtMs: number | null = current.status === 'queued' ? null : pollStartMs;
      const pollIntervalMs = Math.max(25, this.deps.taskPollIntervalMs ?? 500);

      const computeRemainingMs = (nowMs: number, status: string): number => {
        if (execStartedAtMs === null) {
          return pollStartMs + queueAllowanceMs - nowMs;
        }
        const effectiveBudget = status === 'validating' ? execBudgetMs + validatingGraceMs : execBudgetMs;
        return execStartedAtMs + effectiveBudget - nowMs;
      };

      while (!TERMINAL_TASK_STATUSES.has(current.status as TaskStatus)) {
        if (this.host.isRunCancelled?.(run.runId)) {
          try {
            await this.deps.cancelTask(current.run_id);
          } catch {
            // Best-effort cancellation
          }
          return {
            ...current,
            status: 'cancelled',
            error: { code: 'workflow_cancelled', message: `Workflow run '${run.runId}' cancelled.` },
          };
        }
        const nowMs = Date.now();
        if (current.status !== 'queued' && execStartedAtMs === null) {
          execStartedAtMs = nowMs;
        }
        const remainingMs = computeRemainingMs(nowMs, current.status);
        if (remainingMs <= 0) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(1, remainingMs))));
        const next = await this.deps.getTaskAsync(current.run_id, auditContext);
        if (!next) break;
        current = next;
        if (current.status !== 'queued' && execStartedAtMs === null) {
          execStartedAtMs = Date.now();
        }
      }

      if (!TERMINAL_TASK_STATUSES.has(current.status as TaskStatus)) {
        // Best-effort cancel remote/local zombie task to free low-spec VPS worker slots immediately
        try {
          await this.deps.cancelTask(current.run_id);
        } catch {
          // Best-effort cleanup
        }
        const waitedSec = Math.round((Date.now() - pollStartMs) / 1000);
        return {
          ...current,
          status: 'timed_out',
          error: {
            code: 'workflow_stage_timeout',
            message: `Workflow stage '${node.id}' exceeded timeoutSeconds=${timeoutSeconds} (waited ${waitedSec}s) while task '${current.run_id}' was '${current.status}'.`,
          },
        };
      }
      return current;
    };

    try {
      const stageTimeoutSec = Math.max(1, node.timeoutSeconds ?? 30);
      if (node.kind === 'worker_tool') {
        const dispatchToolArgs: Record<string, unknown> =
          node.toolName === 'custom_tool_run'
            ? (() => {
                const base = { ...(node.toolArgs ?? {}) };
                const baseNested =
                  base['args'] && typeof base['args'] === 'object' && !Array.isArray(base['args'])
                    ? (base['args'] as Record<string, unknown>)
                    : {};
                return { ...base, args: { ...baseNested, ...mappedInputs } };
              })()
            : { ...(node.toolArgs ?? {}), ...mappedInputs };
        const initialRes = await this.deps.dispatchTask(
          {
            role: 'general/tool_runner',
            ...(assignedWorkerRef ? { constraints: { worker: assignedWorkerRef } } : {}),
            ...(isLocal ? {} : { target_node: assignedNodeId }),
            task: node.description ?? `Execute workflow tool stage '${node.id}' (${node.toolName})`,
            wait_seconds: Math.min(25, stageTimeoutSec),
            inputs: {
              ...(isLocal ? { workspace } : {}),
              tool: node.toolName,
              tool_args: dispatchToolArgs,
            },
          },
          { auditContext, ...(run.sessionId ? { sessionId: run.sessionId } : {}) },
        );
        if (initialRes.run_id) {
          this.host.recordStageRunning?.(run.runId, node.id, {
            taskRunId: initialRes.run_id,
            attempts: attempt,
            assignedNodeId,
          });
        }
        const res = await pollUntilTerminal(initialRes, stageTimeoutSec);
        if (res.status === 'cancelled') {
          return {
            status: 'cancelled',
            taskRunId: res.run_id,
            errorCode: 'workflow_cancelled',
            errorMessage: res.error?.message ?? 'Workflow run cancelled.',
            dispatchedToWorker: true,
          };
        }
        let stageOutput: Record<string, unknown> = res.result ? { ...res.result } : { summary: res.summary };
        let verificationResult = res.verification_result ?? null;
        let customToolTimedOut = false;
        let hasTypedCustomToolVr = false;
        if (node.toolName === 'custom_tool_run') {
          const stats = stageOutput['stats'];
          if (stats && typeof stats === 'object' && !Array.isArray(stats)) {
            customToolTimedOut = (stats as Record<string, unknown>)['timed_out'] === true;
          }
          const stdoutPreview =
            stats && typeof stats === 'object' && !Array.isArray(stats)
              ? (stats as Record<string, unknown>)['stdout_preview']
              : undefined;
          if (typeof stdoutPreview === 'string' && stdoutPreview.trim().startsWith('{')) {
            try {
              const parsed = JSON.parse(stdoutPreview) as unknown;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const parsedObj = parsed as Record<string, unknown>;
                const parsedVr = parsedObj['verificationResult'];
                const hasTypedParsedVr =
                  Boolean(parsedVr) &&
                  typeof parsedVr === 'object' &&
                  typeof (parsedVr as Record<string, unknown>)['accepted'] === 'boolean';
                if (hasTypedParsedVr) hasTypedCustomToolVr = true;
                for (const [k, v] of Object.entries(parsedObj)) {
                  if (k === 'tool' || k === 'stats' || k === 'artifacts') continue;
                  if (k === 'verificationResult' && hasTypedParsedVr) {
                    stageOutput[k] = v;
                    verificationResult = v as PersistedVerificationResultRecord;
                    continue;
                  }
                  if (k === 'summary' || !Object.prototype.hasOwnProperty.call(stageOutput, k)) {
                    stageOutput[k] = v;
                  }
                }
              }
            } catch {
              // Ignore non-JSON stdout previews from generic custom tools.
            }
          }
        }
        // Fail non-validator custom_tool_run stages when the tool exited non-zero / ok === false.
        // Validator tools that emit a typed verificationResult remain 'succeeded' so downstream
        // quality_gate / approval nodes can inspect verificationResult.accepted and trigger rework.
        const customToolActionFailed =
          node.toolName === 'custom_tool_run' &&
          !customToolTimedOut &&
          !hasTypedCustomToolVr &&
          stageOutput['ok'] === false;
        const effectiveStatus = customToolTimedOut
          ? 'timed_out'
          : customToolActionFailed
            ? 'failed'
            : res.status === 'succeeded'
              ? 'succeeded'
              : res.status === 'timed_out'
                ? 'timed_out'
                : 'failed';
        const customToolErrMsg =
          typeof stageOutput['error'] === 'string' && stageOutput['error'].trim()
            ? stageOutput['error'].trim()
            : typeof stageOutput['summary'] === 'string' && stageOutput['summary'].trim()
              ? stageOutput['summary'].trim()
              : 'Custom tool execution failed';
        return this.finalizeStageFulfillment(run, node, {
          status: effectiveStatus,
          output: stageOutput,
          summary: (typeof stageOutput['summary'] === 'string' ? stageOutput['summary'] : res.summary) ?? undefined,
          taskRunId: res.run_id,
          fulfillment: res.fulfillment ?? undefined,
          degradationReason: res.degradation_reason ?? undefined,
          fallbackPlanId: res.fallback_plan_id ?? undefined,
          errorCode: customToolTimedOut
            ? 'custom_tool_timeout'
            : customToolActionFailed
              ? 'custom_tool_failed'
              : res.error?.code,
          errorMessage: customToolTimedOut
            ? (typeof stageOutput['summary'] === 'string' ? stageOutput['summary'] : 'Custom tool timed out')
            : customToolActionFailed
              ? customToolErrMsg
              : res.error?.message,
          verificationResult,
          artifacts: res.artifacts.map((a) => ({
            name: a.name,
            sha256: a.sha256,
            sizeBytes: a.sizeBytes,
            mimeType: a.mimeType,
          })),
          dispatchedToWorker: true,
        });
      }

      // Agent node — render {{...}} prompt template safely before dispatch
      const binding = run.snapshot.stageBindings.find((b) => b.nodeId === node.id);
      const roleId = binding?.roleBinding ?? node.roleId ?? 'general/tool_runner';
      const rawPrompt = node.taskPrompt ?? node.description ?? node.id;
      const inputFields = run.snapshot.definition.inputSchema?.fields ?? {};
      const templateInputs: Record<string, unknown> = { ...run.inputs };
      for (const [fieldName, spec] of Object.entries(inputFields)) {
        if (spec.required === false && !Object.prototype.hasOwnProperty.call(templateInputs, fieldName)) {
          templateInputs[fieldName] = '';
        }
      }
      const renderedPrompt = renderWorkflowPromptTemplate(rawPrompt, {
        inputs: templateInputs,
        nodes: upstreamOutputs,
      });
      const uninterpolatedEntries = Object.entries(mappedInputs).filter(([key]) => {
        return !renderedPrompt.interpolatedVariables.some(
          (v) => v === key || v === `inputs.${key}` || v === `$input.${key}`,
        );
      });
      const promptSuffix =
        uninterpolatedEntries.length > 0
          ? `\n\nMapped inputs: ${JSON.stringify(Object.fromEntries(uninterpolatedEntries))}`
          : '';
      const reworkFb = run.stages[node.id]?.reworkFeedback;
      const reworkSuffix =
        reworkFb && reworkFb.blockingReasons.length > 0
          ? `\n\n## Revision Feedback from Quality Gate (${reworkFb.fromGateId}, Round ${reworkFb.round})\nAddress every blocking issue below in your revised output:\n${reworkFb.blockingReasons.map((r) => `- ${r}`).join('\n')}`
          : '';
      const initialRes = await this.deps.dispatchTask(
        {
          role: roleId,
          ...(assignedWorkerRef ? { constraints: { worker: assignedWorkerRef } } : {}),
          ...(node.agentId ? { agent_id: node.agentId } : {}),
          ...(binding?.agentVersion ? { agent_version: binding.agentVersion } : {}),
          ...(node.agentRequirements ? { agent_requirements: node.agentRequirements } : {}),
          ...(isLocal ? {} : { target_node: assignedNodeId }),
          task: `${renderedPrompt.rendered}${promptSuffix}${reworkSuffix}`,
          wait_seconds: Math.min(25, stageTimeoutSec),
          inputs: isLocal ? { workspace } : {},
        },
        {
          auditContext,
          ...(run.sessionId ? { sessionId: run.sessionId } : {}),
          blackboardContext: {
            workflowRunId: run.runId,
            stageId: node.id,
            ...(node.blackboardWriteNamespaces && node.blackboardWriteNamespaces.length > 0
              ? { writeNamespaces: node.blackboardWriteNamespaces }
              : {}),
          },
        },
      );
      if (initialRes.run_id) {
        this.host.recordStageRunning?.(run.runId, node.id, {
          taskRunId: initialRes.run_id,
          attempts: attempt,
          assignedNodeId,
        });
      }
      const res = await pollUntilTerminal(initialRes, stageTimeoutSec);
      if (res.status === 'cancelled') {
        return {
          status: 'cancelled',
          taskRunId: res.run_id,
          errorCode: 'workflow_cancelled',
          errorMessage: res.error?.message ?? 'Workflow run cancelled.',
          dispatchedToWorker: true,
        };
      }
      return this.finalizeStageFulfillment(run, node, {
        status: res.status === 'succeeded' ? 'succeeded' : res.status === 'timed_out' ? 'timed_out' : 'failed',
        output: res.result ?? { summary: res.summary },
        summary: res.summary ?? undefined,
        taskRunId: res.run_id,
        fulfillment: res.fulfillment ?? undefined,
        degradationReason: res.degradation_reason ?? undefined,
        fallbackPlanId: res.fallback_plan_id ?? undefined,
        errorCode: res.error?.code,
        errorMessage: res.error?.message,
        verificationResult: res.verification_result ?? null,
        artifacts: res.artifacts.map((a) => ({
          name: a.name,
          sha256: a.sha256,
          sizeBytes: a.sizeBytes,
          mimeType: a.mimeType,
        })),
        dispatchedToWorker: true,
      });
    } catch (err) {
      return {
        status: 'failed',
        errorCode: err instanceof PolicyViolationError ? err.code : 'stage_dispatch_failed',
        errorMessage: err instanceof Error ? err.message : String(err),
        dispatchedToWorker: false,
      };
    }
  }
}
