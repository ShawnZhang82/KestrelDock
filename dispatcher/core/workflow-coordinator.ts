import crypto, { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
/**
 * Core-owned P15 Workflow Platform Coordinator (P15.1–P15.5).
 *
 * Orchestration facade & DAG run scheduler delegating:
 * - Catalog / validation / version governance -> WorkflowCatalogService
 * - Bundle / fleet readiness / tool sync      -> WorkflowFleetBundleService
 * - Approval gates / artifacts / lineage      -> WorkflowApprovalArtifactService
 * - Stage execution (single / compete / team) -> WorkflowStageExecutorService
 */
import {
  AgentWorkflowSpecSchema,
  validateAgentWorkflowGraph,
} from './agent-workflow.js';
import type { NodeCapabilityMatchCandidateV1 } from './node-capability-matching.js';
import { PolicyViolationError } from './policy.js';
import { normalizeLimit } from './store/sqlite-helpers.js';
import type { PermissionTier } from './types.js';
import type {
  PersistedWorkflowRunRecord,
  PersistedWorkflowVersionRecord,
  WorkflowNodeDefinitionRecord,
  WorkflowPlacementScopeRecord,
  WorkflowPlacementStrategyRecord,
  WorkflowPlatformHook,
  WorkflowRunEventRecord,
  WorkflowRunStatusRecord,
  WorkflowStageAssignmentRecord,
  WorkflowStageExecutionStateRecord,
  WorkflowStageRuntimeBindingRecord,
} from './workflow-platform-hook.js';
import type {
  ActiveRunContext,
  WorkflowCatalogSummaryView,
  WorkflowCoordinatorDeps,
  WorkflowFleetReadinessReport,
  WorkflowNodeFleetReadinessEntry,
  WorkflowReferencedCustomToolInfo,
  WorkflowRunStartOptions,
  WorkflowStageExecutorOverride,
  WorkflowStageRuntimeOverrideResult,
  WorkflowToolPullResult,
  WorkflowToolSyncNodeAction,
  WorkflowToolSyncResult,
} from './workflow/types.js';
import { WorkflowApprovalArtifactService } from './workflow/approval-artifact-service.js';
import { WorkflowCatalogService } from './workflow/catalog-service.js';
import { WorkflowFleetBundleService } from './workflow/fleet-bundle-service.js';
import { WorkflowStageExecutorService } from './workflow/stage-executors.js';

export type {
  WorkflowCatalogSummaryView,
  WorkflowCoordinatorDeps,
  WorkflowFleetReadinessReport,
  WorkflowNodeFleetReadinessEntry,
  WorkflowReferencedCustomToolInfo,
  WorkflowRunStartOptions,
  WorkflowStageExecutorOverride,
  WorkflowStageRuntimeOverrideResult,
  WorkflowToolPullResult,
  WorkflowToolSyncNodeAction,
  WorkflowToolSyncResult,
};

const MAX_SUBWORKFLOW_DEPTH = 3;

export class WorkflowPlatformCoordinator {
  private readonly deps: WorkflowCoordinatorDeps;
  private readonly catalogService: WorkflowCatalogService;
  private readonly fleetBundleService: WorkflowFleetBundleService;
  private readonly approvalArtifactService: WorkflowApprovalArtifactService;
  private readonly stageExecutorService: WorkflowStageExecutorService;
  private readonly activeRuns = new Map<string, ActiveRunContext>();
  private readonly activeStageChildren = new Map<
    string,
    { taskRunIds: Set<string>; childWorkflowRunIds: Set<string> }
  >();
  private readonly runOptionsByRunId = new Map<string, WorkflowRunStartOptions>();
  private readonly cancelledRuns = new Set<string>();

  constructor(deps: WorkflowCoordinatorDeps) {
    this.deps = deps;
    const reqPlatform = () => this.requirePlatform();
    this.catalogService = new WorkflowCatalogService(deps, reqPlatform);
    this.fleetBundleService = new WorkflowFleetBundleService(deps, reqPlatform, this.catalogService);
    this.approvalArtifactService = new WorkflowApprovalArtifactService(deps, {
      requirePlatform: reqPlatform,
      getWorkflowRun: (runId, tenantId) => this.getWorkflowRun(runId, tenantId),
      listWorkflowRuns: (filter) => this.listWorkflowRuns(filter),
      getRunOptions: (runId) => this.runOptionsByRunId.get(runId) ?? {},
      launchWorkflowRun: (runId, options) => this.launchWorkflowRun(runId, options),
    });
    this.stageExecutorService = new WorkflowStageExecutorService(deps, {
      requirePlatform: reqPlatform,
      buildWorkflowApprovalContext: (...args) =>
        this.approvalArtifactService.buildWorkflowApprovalContext(...args),
      startWorkflowRun: (workflowId, options) =>
        this.startWorkflowRun(workflowId, options),
      waitForWorkflowRun: (runId, timeoutSeconds, tenantId) =>
        this.waitForWorkflowRun(runId, timeoutSeconds, tenantId),
      isRunCancelled: (runId) => this.isRunCancelled(runId),
      recordStageRunning: (runId, nodeId, patch) => this.recordStageRunning(runId, nodeId, patch),
    });
  }

  private isRunCancelled(runId: string): boolean {
    if (this.cancelledRuns.has(runId)) return true;
    const latest = this.deps.stateStore.getWorkflowRun(runId);
    return latest?.status === 'cancelled';
  }

  private recordStageRunning(
    runId: string,
    nodeId: string,
    patch: { taskRunId?: string; childWorkflowRunId?: string; attempts?: number; assignedNodeId?: string },
  ): void {
    let bucket = this.activeStageChildren.get(runId);
    if (!bucket) {
      bucket = { taskRunIds: new Set(), childWorkflowRunIds: new Set() };
      this.activeStageChildren.set(runId, bucket);
    }
    if (patch.taskRunId) bucket.taskRunIds.add(patch.taskRunId);
    if (patch.childWorkflowRunId) bucket.childWorkflowRunIds.add(patch.childWorkflowRunId);

    if (this.isRunCancelled(runId)) {
      if (patch.taskRunId) void this.deps.cancelTask(patch.taskRunId).catch(() => null);
      if (patch.childWorkflowRunId) void this.cancelWorkflowRun(patch.childWorkflowRunId).catch(() => null);
      return;
    }

    const current = this.deps.stateStore.getWorkflowRun(runId);
    if (!current || ['succeeded', 'failed', 'cancelled'].includes(current.status)) return;
    const prevStage = current.stages[nodeId];
    if (!prevStage) return;
    const nextStages = {
      ...current.stages,
      [nodeId]: {
        ...prevStage,
        status: 'running' as const,
        startedAt: prevStage.startedAt ?? new Date().toISOString(),
        ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
        ...(patch.assignedNodeId ? { assignedNodeId: patch.assignedNodeId } : {}),
        ...(patch.taskRunId ? { taskRunId: patch.taskRunId } : {}),
        ...(patch.childWorkflowRunId ? { childWorkflowRunId: patch.childWorkflowRunId } : {}),
      },
    };
    this.deps.stateStore.updateWorkflowRun(runId, { stages: nextStages });
  }

  private requirePlatform(): WorkflowPlatformHook {
    if (!this.deps.workflowPlatform) {
      throw new PolicyViolationError(
        'pro_feature_required',
        'P15 Workflow Platform requires the Pro edition WorkflowPlatformEngine',
      );
    }
    return this.deps.workflowPlatform;
  }

  public hasPlatform(): boolean {
    return Boolean(this.deps.workflowPlatform);
  }

  // ============================================================================
  // P15.1–P15.2 — Catalog, Validation & Version Governance (delegated)
  // ============================================================================

  public validateWorkflowDefinition(
    ...args: Parameters<WorkflowCatalogService['validateWorkflowDefinition']>
  ): ReturnType<WorkflowCatalogService['validateWorkflowDefinition']> {
    return this.catalogService.validateWorkflowDefinition(...args);
  }

  public migrateLegacyWorkflowSpec(
    ...args: Parameters<WorkflowCatalogService['migrateLegacyWorkflowSpec']>
  ): ReturnType<WorkflowCatalogService['migrateLegacyWorkflowSpec']> {
    return this.catalogService.migrateLegacyWorkflowSpec(...args);
  }

  public createWorkflowDraft(
    ...args: Parameters<WorkflowCatalogService['createWorkflowDraft']>
  ): ReturnType<WorkflowCatalogService['createWorkflowDraft']> {
    return this.catalogService.createWorkflowDraft(...args);
  }

  public updateWorkflowDraft(
    ...args: Parameters<WorkflowCatalogService['updateWorkflowDraft']>
  ): ReturnType<WorkflowCatalogService['updateWorkflowDraft']> {
    return this.catalogService.updateWorkflowDraft(...args);
  }

  public validateWorkflowVersion(
    ...args: Parameters<WorkflowCatalogService['validateWorkflowVersion']>
  ): ReturnType<WorkflowCatalogService['validateWorkflowVersion']> {
    return this.catalogService.validateWorkflowVersion(...args);
  }

  public publishWorkflowVersion(
    ...args: Parameters<WorkflowCatalogService['publishWorkflowVersion']>
  ): ReturnType<WorkflowCatalogService['publishWorkflowVersion']> {
    return this.catalogService.publishWorkflowVersion(...args);
  }

  public deprecateWorkflowVersion(
    ...args: Parameters<WorkflowCatalogService['deprecateWorkflowVersion']>
  ): ReturnType<WorkflowCatalogService['deprecateWorkflowVersion']> {
    return this.catalogService.deprecateWorkflowVersion(...args);
  }

  public archiveWorkflowVersion(
    ...args: Parameters<WorkflowCatalogService['archiveWorkflowVersion']>
  ): ReturnType<WorkflowCatalogService['archiveWorkflowVersion']> {
    return this.catalogService.archiveWorkflowVersion(...args);
  }

  public rollbackWorkflowVersion(
    ...args: Parameters<WorkflowCatalogService['rollbackWorkflowVersion']>
  ): ReturnType<WorkflowCatalogService['rollbackWorkflowVersion']> {
    return this.catalogService.rollbackWorkflowVersion(...args);
  }

  public listWorkflowCatalog(
    ...args: Parameters<WorkflowCatalogService['listWorkflowCatalog']>
  ): ReturnType<WorkflowCatalogService['listWorkflowCatalog']> {
    return this.catalogService.listWorkflowCatalog(...args);
  }

  public listWorkflowVersions(
    ...args: Parameters<WorkflowCatalogService['listWorkflowVersions']>
  ): ReturnType<WorkflowCatalogService['listWorkflowVersions']> {
    return this.catalogService.listWorkflowVersions(...args);
  }

  public getWorkflowVersion(
    ...args: Parameters<WorkflowCatalogService['getWorkflowVersion']>
  ): ReturnType<WorkflowCatalogService['getWorkflowVersion']> {
    return this.catalogService.getWorkflowVersion(...args);
  }

  public deleteWorkflowVersion(
    ...args: Parameters<WorkflowCatalogService['deleteWorkflowVersion']>
  ): ReturnType<WorkflowCatalogService['deleteWorkflowVersion']> {
    return this.catalogService.deleteWorkflowVersion(...args);
  }

  public deleteWorkflow(
    ...args: Parameters<WorkflowCatalogService['deleteWorkflow']>
  ): ReturnType<WorkflowCatalogService['deleteWorkflow']> {
    return this.catalogService.deleteWorkflow(...args);
  }

  public getWorkflowCatalogEvents(
    ...args: Parameters<WorkflowCatalogService['getWorkflowCatalogEvents']>
  ): ReturnType<WorkflowCatalogService['getWorkflowCatalogEvents']> {
    return this.catalogService.getWorkflowCatalogEvents(...args);
  }

  public deleteWorkflowRun(
    runId: string,
    options: { tenantId?: string; actor?: string } = {},
  ): { deleted: true; runId: string; removedEvents: number; removedArtifacts: number } {
    const res = this.deps.stateStore.deleteWorkflowRun(runId, {
      ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
    });
    if (!res.deleted) {
      if (res.reason === 'active') {
        throw new PolicyViolationError(
          'workflow_run_active',
          `Workflow run '${runId}' is still non-terminal (${this.deps.stateStore.getWorkflowRun(runId)?.status ?? 'active'}); cancel it before deleting.`,
        );
      }
      throw new PolicyViolationError('workflow_run_not_found', `Workflow run not found: ${runId}`);
    }
    this.runOptionsByRunId.delete(runId);
    this.cancelledRuns.delete(runId);
    // Best-effort removal of run-local directory strictly inside runsDir (never task dirs or catalog files).
    try {
      const runsRoot = path.resolve(this.deps.stateStore.runsDir);
      const runDir = path.resolve(this.deps.stateStore.getRunDir(runId));
      if (path.dirname(runDir) === runsRoot && fs.existsSync(runDir)) {
        fs.rmSync(runDir, { recursive: true, force: true });
      }
    } catch {
      // DB record is already removed; leftover run-local file cleanup is non-fatal.
    }
    return {
      deleted: true,
      runId,
      removedEvents: res.removedEvents,
      removedArtifacts: res.removedArtifacts,
    };
  }

  // ============================================================================
  // P15.3 — Typed Workflow Runtime, Placement & Bounded Failover
  // ============================================================================

  private resolveSessionForNewRun(params: {
    runId: string;
    workflowId: string;
    workflowName: string;
    tenantId: string | null;
    sessionId?: string | null;
    chatThreadId?: string | null;
    parentRunId?: string | null;
  }): { sessionId: string; chatThreadId: string | null } {
    const store = this.deps.stateStore;
    const parent = params.parentRunId ? store.getWorkflowRun(params.parentRunId) : null;
    const chatThreadId = params.chatThreadId?.trim() || (parent?.chatThreadId ?? null);
    if (chatThreadId) {
      const thread = store.getChatThread(chatThreadId, params.tenantId ?? undefined);
      if (!thread || store.isChatThreadDeleted(chatThreadId)) {
        throw new PolicyViolationError('unknown_chat_thread', `Chat thread '${chatThreadId}' not found or deleted`);
      }
    }
    let sessionId: string | null = null;
    if (params.sessionId && params.sessionId.trim()) {
      const existing = store.getSession(params.sessionId.trim(), params.tenantId ?? undefined);
      if (!existing) {
        throw new PolicyViolationError('session_not_found', `Session '${params.sessionId}' not found`);
      }
      sessionId = existing.sessionId;
    } else if (chatThreadId) {
      sessionId = this.deps.ensureChatThreadSession?.(chatThreadId, params.tenantId) ?? null;
    } else if (parent?.sessionId) {
      sessionId = parent.sessionId;
    }
    if (!sessionId) {
      sessionId = 'wfs_' + createHash('sha256').update(params.runId).digest('hex').slice(0, 24);
      if (!store.getSession(sessionId)) {
        store.createSession({
          sessionId,
          title: `${params.workflowName || params.workflowId} · ${params.runId.slice(0, 16)}`.slice(0, 160),
          workMode: 'session',
          clientId: 'workflow_run',
          tenantId: params.tenantId,
          defaultNodeId: this.deps.nodeFederation.localNodeId,
          tags: ['workflow_run', `workflow:${params.workflowId}`],
        });
      }
    }
    return { sessionId, chatThreadId };
  }

  public async startWorkflowRun(
    workflowId: string,
    options: WorkflowRunStartOptions = {},
  ): Promise<PersistedWorkflowRunRecord> {
    const platform = this.requirePlatform();
    const depth = options.depth ?? 0;
    if (depth > MAX_SUBWORKFLOW_DEPTH) {
      throw new PolicyViolationError(
        'subworkflow_depth_exceeded',
        `Subworkflow nesting depth (${depth}) exceeds maximum (${MAX_SUBWORKFLOW_DEPTH})`,
      );
    }

    const versionRecord = options.version
      ? this.getWorkflowVersion(workflowId, options.version, options.tenantId ?? undefined)
      : (() => {
          const active = this.deps.stateStore.getActiveWorkflowCatalogVersion(workflowId);
          if (!active) return null;
          if (options.tenantId !== undefined && options.tenantId !== null && active.tenantId !== options.tenantId) {
            return null;
          }
          return active;
        })();

    if (!versionRecord) {
      throw new PolicyViolationError(
        'workflow_not_found',
        `Published workflow '${workflowId}${options.version ? `@${options.version}` : ''}' not found`,
      );
    }
    if (versionRecord.state !== 'published') {
      throw new PolicyViolationError(
        'workflow_not_published',
        `Cannot execute '${workflowId}@${versionRecord.version}' in state '${versionRecord.state}'; only published versions may run`,
      );
    }

    // Validate required inputSchema fields and apply declared defaults so
    // optional `$input.<field>` mappings resolve for omitted inputs.
    const providedInputs = options.inputs ?? {};
    const inputs: Record<string, unknown> = { ...providedInputs };
    for (const [fieldName, schema] of Object.entries(versionRecord.definition.inputSchema.fields)) {
      if (schema.required && (inputs[fieldName] === undefined || inputs[fieldName] === null)) {
        throw new PolicyViolationError(
          'invalid_workflow_inputs',
          `Missing required workflow input '${fieldName}'`,
        );
      }
      if (inputs[fieldName] === undefined && schema.default !== undefined) {
        inputs[fieldName] = JSON.parse(JSON.stringify(schema.default)) as unknown;
      }
    }

    // Resolve P13.7 placement candidates (live or test-injected)
    let candidates: readonly NodeCapabilityMatchCandidateV1[];
    let nodePoolsByNodeId: Readonly<Record<string, readonly string[]>> | undefined;
    if (options.placementCandidates) {
      candidates = options.placementCandidates;
      nodePoolsByNodeId = options.nodePoolsByNodeId;
    } else {
      const live = await this.deps.collectPlacementCandidates();
      candidates = live.candidates;
      nodePoolsByNodeId = live.nodePoolsByNodeId;
    }

    const placementResolution = platform.resolvePlacement({
      definition: versionRecord.definition,
      candidates,
      nodePoolsByNodeId,
      stageRoleBindings: this.catalogService.resolveStageRoleBindings(versionRecord.definition),
      nowMs: options.nowMs,
    });
    if (!placementResolution.ok) {
      throw new PolicyViolationError(
        'workflow_placement_unresolvable',
        `Workflow placement failed closed: ${placementResolution.issues.map((i) => i.code).join(', ')}`,
      );
    }

    const now = new Date().toISOString();
    const runId = `wfr_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const traceId = options.traceId ?? `tr_wf_${randomUUID().slice(0, 12)}`;

    // Build stage runtime bindings snapshot (Agent IDs/versions, Role, Worker/tool, model/backend)
    const stageBindings: WorkflowStageRuntimeBindingRecord[] = versionRecord.definition.nodes.map((node) => {
      if (node.kind === 'agent') {
        const agent = node.agentId ? this.deps.agentRegistry.getAgent(node.agentId) : null;
        const effectiveRoleId = node.roleId?.trim() || agent?.role;
        const role = effectiveRoleId ? this.deps.roleRegistry.get(effectiveRoleId) : null;
        const cap = role?.capability ? this.deps.capabilityBindings[role.capability] : undefined;
        const skillRefs = role && role.skillContents.length > 0
          ? role.skillContents.map((s) => s.ref ?? s.id ?? s.path).sort((a, b) => a.localeCompare(b))
          : undefined;
        return {
          nodeId: node.id,
          ...(agent ? { agentId: agent.id, agentVersion: agent.version } : node.agentId ? { agentId: node.agentId } : {}),
          ...(effectiveRoleId ? { roleBinding: effectiveRoleId } : {}),
          ...(skillRefs ? { skillRefs } : {}),
          ...(cap ? { modelId: cap.model_id, backendName: cap.backend } : {}),
          ...(node.timeoutSeconds || node.maxTurns || node.mcpTools
            ? {
                parameters: {
                  ...(node.timeoutSeconds ? { timeoutSeconds: node.timeoutSeconds } : {}),
                  ...(node.maxTurns ? { maxTurns: node.maxTurns } : {}),
                  ...(node.mcpTools ? { mcpTools: node.mcpTools } : {}),
                },
              }
            : {}),
        };
      }
      if (node.kind === 'worker_tool') {
        return {
          nodeId: node.id,
          workerToolName: node.toolName,
          workerToolVersion: '1',
          ...(node.toolArgs ? { parameters: { ...node.toolArgs } } : {}),
        };
      }
      return { nodeId: node.id };
    });

    // Build initial stage assignments from placement resolution
    const stageAssignments: WorkflowStageAssignmentRecord[] = versionRecord.definition.nodes.map((node) => {
      const stageEv = placementResolution.stages.find((s) => s.nodeId === node.id);
      // P44: localOnly stages are pinned to the coordinator node and can never
      // be assigned to a remote candidate by placement resolution.
      const assigned = node.localOnly === true
        ? this.deps.nodeFederation.localNodeId
        : placementResolution.strategy === 'single_node'
          ? (placementResolution.selectedSingleNodeId ?? stageEv?.selectedNodeId ?? this.deps.nodeFederation.localNodeId)
          : (stageEv?.selectedNodeId ?? this.deps.nodeFederation.localNodeId);
      return {
        nodeId: node.id,
        assignedNodeId: assigned,
        ...(stageEv?.selectedWorker ? {
          assignedWorkerRef: stageEv.selectedWorker.workerRef,
          workerSelectionReason: stageEv.selectedWorker.selectionReason,
        } : {}),
        ...(stageEv?.requirementSnapshot ? { requirementSnapshot: stageEv.requirementSnapshot } : {}),
        reason: `Initial ${placementResolution.strategy} placement (${placementResolution.scope})`,
        assignedAt: now,
      };
    });

    const snapshot = platform.createRunSnapshot({
      runId,
      versionRecord,
      stageBindings,
      placementResolution,
      stageAssignments,
      nowIso: now,
    });

    const initialStages: Record<string, WorkflowStageExecutionStateRecord> = {};
    for (const node of versionRecord.definition.nodes) {
      const assigned = stageAssignments.find((a) => a.nodeId === node.id)?.assignedNodeId ?? null;
      initialStages[node.id] = {
        nodeId: node.id,
        kind: node.kind,
        status: 'pending',
        assignedNodeId: assigned,
        taskRunId: null,
        childWorkflowRunId: null,
        attempts: 0,
        reworkCount: 0,
        dispatchedToWorker: false,
        output: null,
        summary: null,
        errorCode: null,
        errorMessage: null,
        artifactIds: [],
        qualityGateResult: null,
        approvalDecision: null,
        startedAt: null,
        finishedAt: null,
      };
    }

    const sessionBinding = this.resolveSessionForNewRun({
      runId,
      workflowId,
      workflowName: versionRecord.definition.name ?? workflowId,
      tenantId: options.tenantId ?? versionRecord.tenantId ?? null,
      sessionId: options.sessionId,
      chatThreadId: options.chatThreadId,
      parentRunId: options.parentRunId,
    });
    const runRecord: PersistedWorkflowRunRecord = {
      runId,
      workflowId,
      pinnedVersion: versionRecord.version,
      tenantId: options.tenantId ?? versionRecord.tenantId ?? null,
      traceId,
      parentRunId: options.parentRunId ?? null,
      sessionId: sessionBinding.sessionId,
      chatThreadId: sessionBinding.chatThreadId,
      status: 'queued',
      inputs: JSON.parse(JSON.stringify(inputs)) as Record<string, unknown>,
      snapshot,
      stages: initialStages,
      outputs: null,
      errorCode: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    };

    this.deps.stateStore.createWorkflowRun(runRecord);
    this.deps.stateStore.appendWorkflowRunEvent(runId, workflowId, 'workflow_run_created', {
      pinnedVersion: versionRecord.version,
      definitionHash: versionRecord.definitionHash,
      snapshotHash: snapshot.snapshotHash,
      placementScope: snapshot.placementSnapshot.scope,
      placementStrategy: snapshot.placementSnapshot.strategy,
      traceId,
    });
    for (const stageEv of placementResolution.stages) {
      const assignment = stageAssignments.find((a) => a.nodeId === stageEv.nodeId);
      const assigned = assignment?.assignedNodeId ?? null;
      this.deps.stateStore.appendWorkflowRunEvent(runId, workflowId, 'stage_placement_resolved', {
        stageId: stageEv.nodeId,
        selectedNodeId: assigned,
        ...(assignment?.assignedWorkerRef ? {
          assignedWorkerRef: assignment.assignedWorkerRef,
          workerSelectionReason: assignment.workerSelectionReason,
          requirementSnapshot: assignment.requirementSnapshot,
        } : {}),
        eligibleNodeIds: stageEv.eligibleNodeIds,
        rejectedNodeIds: stageEv.rejectedNodeIds,
        missingHardRequirements: stageEv.missingHardRequirements,
        unknownHardRequirements: stageEv.unknownHardRequirements,
        unavailableSoftPreferences: stageEv.unavailableSoftPreferences,
      });
    }

    this.rememberRunOptions(runId, options);
    this.launchWorkflowRun(runId, options);
    return this.deps.stateStore.getWorkflowRun(runId)!;
  }

  /**
   * P28.2 — Ephemeral DAG convergence onto P15 via Core->Pro WorkflowPlatformHook.
   * Translates a P11.4 AgentWorkflowSpec into an in-memory WorkflowDefinitionV1
   * without writing to the formal workflow catalog, inheriting P27 (node, worker)
   * stage pinning, acceptDegradedFulfillment gates, and unified run/event telemetry.
   */
  public async startEphemeralWorkflowRun(
    rawLegacySpec: unknown,
    options: WorkflowRunStartOptions & {
      owner?: string;
      placementScope?: WorkflowPlacementScopeRecord;
      placementStrategy?: WorkflowPlacementStrategyRecord;
      maxTier?: PermissionTier;
      acceptDegradedFulfillment?: boolean;
    } = {},
  ): Promise<PersistedWorkflowRunRecord> {
    const platform = this.requirePlatform();
    const parsed = AgentWorkflowSpecSchema.safeParse(rawLegacySpec);
    if (!parsed.success) {
      throw new PolicyViolationError('invalid_agent_workflow', 'Agent workflow specification failed schema validation');
    }
    try {
      validateAgentWorkflowGraph(parsed.data);
    } catch (error) {
      throw new PolicyViolationError(
        'invalid_agent_workflow_graph',
        error instanceof Error ? error.message : 'Invalid workflow dependency graph',
      );
    }

    const workflowId = `eph_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const migrated = platform.migrateLegacySpec(parsed.data, {
      workflowId,
      owner: options.owner ?? 'ephemeral',
      tags: ['ephemeral', 'migrated-v1'],
      placementScope: options.placementScope ?? 'fleet_portable',
      placementStrategy: options.placementStrategy ?? 'per_stage',
      maxTier: options.maxTier ?? 'execute',
    });
    if (options.acceptDegradedFulfillment !== undefined) {
      for (const node of migrated.nodes) {
        if (node.kind === 'agent') {
          node.acceptDegradedFulfillment = options.acceptDegradedFulfillment;
        }
      }
    }

    const validation = platform.validateDefinition(migrated);
    if (!validation.ok) {
      throw new PolicyViolationError(
        'invalid_ephemeral_workflow',
        `Ephemeral workflow validation failed: ${validation.issues.map((i) => i.code).join(', ')}`,
      );
    }

    let candidates: readonly NodeCapabilityMatchCandidateV1[];
    let nodePoolsByNodeId: Readonly<Record<string, readonly string[]>> | undefined;
    if (options.placementCandidates) {
      candidates = options.placementCandidates;
      nodePoolsByNodeId = options.nodePoolsByNodeId;
    } else {
      const live = await this.deps.collectPlacementCandidates();
      candidates = live.candidates;
      nodePoolsByNodeId = live.nodePoolsByNodeId;
    }

    const placementResolution = platform.resolvePlacement({
      definition: migrated,
      candidates,
      nodePoolsByNodeId,
      stageRoleBindings: this.catalogService.resolveStageRoleBindings(migrated),
      nowMs: options.nowMs,
    });
    if (!placementResolution.ok) {
      throw new PolicyViolationError(
        'workflow_placement_unresolvable',
        `Ephemeral workflow placement failed closed: ${placementResolution.issues.map((i) => i.code).join(', ')}`,
      );
    }

    const now = new Date().toISOString();
    const runId = `wfr_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const traceId = options.traceId ?? `tr_wf_${randomUUID().slice(0, 12)}`;
    const definitionHash = crypto.createHash('sha256').update(JSON.stringify(migrated)).digest('hex');

    const syntheticVersionRecord: PersistedWorkflowVersionRecord = {
      schemaVersion: 1,
      workflowId,
      version: '0.0.0-ephemeral',
      state: 'published',
      active: true,
      tenantId: options.tenantId ?? null,
      definition: migrated,
      definitionHash,
      createdAt: now,
      updatedAt: now,
      publishedAt: now,
    };

    const stageBindings: WorkflowStageRuntimeBindingRecord[] = migrated.nodes.map((node) => {
      if (node.kind === 'agent') {
        const agent = node.agentId ? this.deps.agentRegistry.getAgent(node.agentId) : null;
        const effectiveRoleId = node.roleId?.trim() || agent?.role;
        const role = effectiveRoleId ? this.deps.roleRegistry.get(effectiveRoleId) : null;
        const cap = role?.capability ? this.deps.capabilityBindings[role.capability] : undefined;
        const skillRefs = role && role.skillContents.length > 0
          ? role.skillContents.map((s) => s.ref ?? s.id ?? s.path).sort((a, b) => a.localeCompare(b))
          : undefined;
        return {
          nodeId: node.id,
          ...(agent ? { agentId: agent.id, agentVersion: agent.version } : node.agentId ? { agentId: node.agentId } : {}),
          ...(effectiveRoleId ? { roleBinding: effectiveRoleId } : {}),
          ...(skillRefs ? { skillRefs } : {}),
          ...(cap ? { modelId: cap.model_id, backendName: cap.backend } : {}),
          ...(node.timeoutSeconds || node.maxTurns || node.mcpTools
            ? {
                parameters: {
                  ...(node.timeoutSeconds ? { timeoutSeconds: node.timeoutSeconds } : {}),
                  ...(node.maxTurns ? { maxTurns: node.maxTurns } : {}),
                  ...(node.mcpTools ? { mcpTools: node.mcpTools } : {}),
                },
              }
            : {}),
        };
      }
      if (node.kind === 'worker_tool') {
        return {
          nodeId: node.id,
          workerToolName: node.toolName,
          workerToolVersion: '1',
          ...(node.toolArgs ? { parameters: { ...node.toolArgs } } : {}),
        };
      }
      return { nodeId: node.id };
    });

    const stageAssignments: WorkflowStageAssignmentRecord[] = migrated.nodes.map((node) => {
      const stageEv = placementResolution.stages.find((s) => s.nodeId === node.id);
      // P44: localOnly stages are pinned to the coordinator node and can never
      // be assigned to a remote candidate by placement resolution.
      const assigned = node.localOnly === true
        ? this.deps.nodeFederation.localNodeId
        : placementResolution.strategy === 'single_node'
          ? (placementResolution.selectedSingleNodeId ?? stageEv?.selectedNodeId ?? this.deps.nodeFederation.localNodeId)
          : (stageEv?.selectedNodeId ?? this.deps.nodeFederation.localNodeId);
      return {
        nodeId: node.id,
        assignedNodeId: assigned,
        ...(stageEv?.selectedWorker ? {
          assignedWorkerRef: stageEv.selectedWorker.workerRef,
          workerSelectionReason: stageEv.selectedWorker.selectionReason,
        } : {}),
        ...(stageEv?.requirementSnapshot ? { requirementSnapshot: stageEv.requirementSnapshot } : {}),
        reason: `Ephemeral ${placementResolution.strategy} placement (${placementResolution.scope})`,
        assignedAt: now,
      };
    });

    const snapshot = platform.createRunSnapshot({
      runId,
      versionRecord: syntheticVersionRecord,
      stageBindings,
      placementResolution,
      stageAssignments,
      nowIso: now,
    });

    const initialStages: Record<string, WorkflowStageExecutionStateRecord> = {};
    for (const node of migrated.nodes) {
      const assigned = stageAssignments.find((a) => a.nodeId === node.id)?.assignedNodeId ?? null;
      initialStages[node.id] = {
        nodeId: node.id,
        kind: node.kind,
        status: 'pending',
        assignedNodeId: assigned,
        taskRunId: null,
        childWorkflowRunId: null,
        attempts: 0,
        reworkCount: 0,
        dispatchedToWorker: false,
        output: null,
        summary: null,
        errorCode: null,
        errorMessage: null,
        artifactIds: [],
        qualityGateResult: null,
        approvalDecision: null,
        startedAt: null,
        finishedAt: null,
      };
    }

    const inputs = options.inputs ?? {};
    const runRecord: PersistedWorkflowRunRecord = {
      runId,
      workflowId,
      pinnedVersion: syntheticVersionRecord.version,
      tenantId: options.tenantId ?? null,
      traceId,
      parentRunId: options.parentRunId ?? null,
      status: 'queued',
      inputs: JSON.parse(JSON.stringify(inputs)) as Record<string, unknown>,
      snapshot,
      stages: initialStages,
      outputs: null,
      errorCode: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    };

    this.deps.stateStore.createWorkflowRun(runRecord);
    this.deps.stateStore.appendWorkflowRunEvent(runId, workflowId, 'workflow_run_created', {
      ephemeral: true,
      pinnedVersion: syntheticVersionRecord.version,
      definitionHash,
      snapshotHash: snapshot.snapshotHash,
      placementScope: snapshot.placementSnapshot.scope,
      placementStrategy: snapshot.placementSnapshot.strategy,
      traceId,
    });

    this.rememberRunOptions(runId, options);
    this.launchWorkflowRun(runId, options);
    return this.deps.stateStore.getWorkflowRun(runId)!;
  }

  public getWorkflowRun(runId: string, tenantId?: string): PersistedWorkflowRunRecord | null {
    const run = this.deps.stateStore.getWorkflowRun(runId);
    if (!run) return null;
    if (tenantId !== undefined && run.tenantId !== tenantId) return null;
    return run;
  }

  public listWorkflowRuns(
    filter: {
      workflowId?: string;
      status?: WorkflowRunStatusRecord;
      tenantId?: string;
      limit?: number;
    } = {},
  ): PersistedWorkflowRunRecord[] {
    return this.deps.stateStore.listWorkflowRuns(filter);
  }

  public getWorkflowRunEvents(
    runId: string,
    limit = 100,
    afterId = 0,
    tenantId?: string,
  ): { run_id: string; events: WorkflowRunEventRecord[]; next_after_id: number; has_more: boolean } | null {
    if (!this.getWorkflowRun(runId, tenantId)) return null;
    const safeLimit = normalizeLimit(limit, 50, 500);
    const fetched = this.deps.stateStore.getWorkflowRunEvents(runId, safeLimit + 1, afterId);
    const events = fetched.slice(0, safeLimit);
    return {
      run_id: runId,
      events,
      next_after_id: events.at(-1)?.id ?? afterId,
      has_more: fetched.length > safeLimit,
    };
  }

  public getWorkflowRunBlackboard(runId: string, tenantId?: string) {
    const run = this.getWorkflowRun(runId, tenantId);
    if (!run) return null;
    return run.blackboard ?? { version: 0, data: {}, updatedAt: run.updatedAt, lastWriterStageId: null };
  }

  public patchWorkflowRunBlackboard(
    runId: string,
    input: {
      expectedVersion: number;
      entries: Record<string, unknown>;
      writerStageId?: string | null;
      allowedNamespaces?: readonly string[];
      tenantId?: string;
    },
  ) {
    const res = this.deps.stateStore.patchWorkflowBlackboard(runId, input);
    if (res.ok && res.blackboard) {
      const run = this.getWorkflowRun(runId, input.tenantId);
      if (run) {
        this.deps.stateStore.appendWorkflowRunEvent(runId, run.workflowId, 'workflow_blackboard_patched', {
          stageId: input.writerStageId ?? null,
          version: res.blackboard.version,
          keys: Object.keys(input.entries),
        });
      }
    }
    return res;
  }

  public getWorkflowRunCollaboration(runId: string, tenantId?: string) {
    const run = this.getWorkflowRun(runId, tenantId);
    if (!run) return null;
    const events = this.deps.stateStore.getWorkflowRunEvents(runId, 200, 0);
    const competitions = events
      .filter((e) => e.eventType === 'workflow_compete_completed')
      .map((e) => ({ id: e.id, ts: e.ts, ...e.payload }));
    const traceRuns = this.deps.stateStore.getTraceRuns(run.traceId);
    const delegations = traceRuns
      .filter((t) => Boolean(t.parentRunId))
      .map((t) => ({
        runId: t.runId,
        parentRunId: t.parentRunId ?? null,
        role: t.role,
        status: t.status,
        createdAt: t.createdAt,
        finishedAt: t.finishedAt ?? null,
      }));
    return {
      runId: run.runId,
      workflowId: run.workflowId,
      traceId: run.traceId,
      blackboard: run.blackboard ?? { version: 0, data: {}, updatedAt: run.updatedAt, lastWriterStageId: null },
      competitions,
      delegations,
    };
  }

  public listPendingWorkflowApprovals(
    ...args: Parameters<WorkflowApprovalArtifactService['listPendingWorkflowApprovals']>
  ): ReturnType<WorkflowApprovalArtifactService['listPendingWorkflowApprovals']> {
    return this.approvalArtifactService.listPendingWorkflowApprovals(...args);
  }

  public getWorkflowApprovalContext(
    ...args: Parameters<WorkflowApprovalArtifactService['getWorkflowApprovalContext']>
  ): ReturnType<WorkflowApprovalArtifactService['getWorkflowApprovalContext']> {
    return this.approvalArtifactService.getWorkflowApprovalContext(...args);
  }

  public async waitForWorkflowRun(
    runId: string,
    timeoutSeconds = 25,
    tenantId?: string,
  ): Promise<PersistedWorkflowRunRecord | null> {
    if (!this.getWorkflowRun(runId, tenantId)) return null;
    const active = this.activeRuns.get(runId);
    const bounded = Math.max(0, Math.min(300, Number.isFinite(timeoutSeconds) ? timeoutSeconds : 25));
    if (active && bounded > 0) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          active.promise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, bounded * 1000);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return this.getWorkflowRun(runId, tenantId);
  }

  public async cancelWorkflowRun(
    runId: string,
    tenantId?: string,
  ): Promise<PersistedWorkflowRunRecord | null> {
    const run = this.getWorkflowRun(runId, tenantId);
    if (!run) return null;
    if (['succeeded', 'failed', 'cancelled'].includes(run.status)) return run;
    this.cancelledRuns.add(runId);
    const stages = { ...run.stages };
    const now = new Date().toISOString();
    const taskIdsToCancel = new Set<string>();
    const childWfIdsToCancel = new Set<string>();
    const tracked = this.activeStageChildren.get(runId);
    if (tracked) {
      for (const id of tracked.taskRunIds) taskIdsToCancel.add(id);
      for (const id of tracked.childWorkflowRunIds) childWfIdsToCancel.add(id);
    }
    for (const [nodeId, st] of Object.entries(stages)) {
      if (st.taskRunId && (st.status === 'running' || st.status === 'pending')) {
        taskIdsToCancel.add(st.taskRunId);
      }
      if (st.childWorkflowRunId && (st.status === 'running' || st.status === 'pending')) {
        childWfIdsToCancel.add(st.childWorkflowRunId);
      }
      if (['pending', 'running', 'awaiting_approval'].includes(st.status)) {
        stages[nodeId] = {
          ...st,
          status: 'cancelled',
          errorCode: 'workflow_cancelled',
          finishedAt: now,
        };
      }
    }
    const updated = this.deps.stateStore.updateWorkflowRun(runId, {
      status: 'cancelled',
      stages,
      errorCode: 'workflow_cancelled',
      errorMessage: 'Workflow run cancelled by caller.',
    });
    const cancelPromises: Promise<unknown>[] = [];
    for (const taskId of taskIdsToCancel) {
      cancelPromises.push(this.deps.cancelTask(taskId).catch(() => null));
    }
    for (const childId of childWfIdsToCancel) {
      cancelPromises.push(this.cancelWorkflowRun(childId, tenantId).catch(() => null));
    }
    await Promise.all(cancelPromises);
    this.deps.stateStore.appendWorkflowRunEvent(runId, run.workflowId, 'workflow_run_cancelled', {});
    return updated;
  }

  public resumeWorkflowRun(
    runId: string,
    options: { tenantId?: string; stageExecutorOverride?: WorkflowStageExecutorOverride } = {},
  ): PersistedWorkflowRunRecord | null {
    const run = this.getWorkflowRun(runId, options.tenantId);
    if (!run) return null;
    if (run.status !== 'partial' && run.status !== 'awaiting_approval') {
      throw new PolicyViolationError(
        'workflow_not_resumable',
        `Only 'partial' or 'awaiting_approval' workflow runs can be resumed (current: '${run.status}')`,
      );
    }
    this.cancelledRuns.delete(runId);
    const prevOpts = this.runOptionsByRunId.get(runId) ?? {};
    const mergedOpts: WorkflowRunStartOptions = {
      ...prevOpts,
      ...(options.stageExecutorOverride ? { stageExecutorOverride: options.stageExecutorOverride } : {}),
    };
    this.rememberRunOptions(runId, mergedOpts);
    this.deps.stateStore.appendWorkflowRunEvent(runId, run.workflowId, 'workflow_run_resumed', {
      previousStatus: run.status,
      replayUnknownDispatches: false,
    });
    this.launchWorkflowRun(runId, mergedOpts);
    return this.deps.stateStore.getWorkflowRun(runId);
  }

  public approveWorkflowStage(
    ...args: Parameters<WorkflowApprovalArtifactService['approveWorkflowStage']>
  ): ReturnType<WorkflowApprovalArtifactService['approveWorkflowStage']> {
    return this.approvalArtifactService.approveWorkflowStage(...args);
  }

  private rememberRunOptions(runId: string, options: WorkflowRunStartOptions): void {
    this.runOptionsByRunId.delete(runId);
    if (this.runOptionsByRunId.size >= 500) {
      for (const key of this.runOptionsByRunId.keys()) {
        if (!this.activeRuns.has(key)) {
          this.runOptionsByRunId.delete(key);
          break;
        }
      }
    }
    this.runOptionsByRunId.set(runId, options);
  }

  private launchWorkflowRun(runId: string, options: WorkflowRunStartOptions): void {
    if (this.activeRuns.has(runId)) return;
    const promise = this.executeWorkflowRun(runId, options).catch((err) => {
      try {
        const latest = this.deps.stateStore.getWorkflowRun(runId);
        if (latest && !['succeeded', 'failed', 'cancelled', 'awaiting_approval'].includes(latest.status)) {
          const msg = err instanceof Error ? err.message : String(err);
          this.deps.stateStore.updateWorkflowRun(runId, {
            status: 'failed',
            errorCode: 'workflow_execution_error',
            errorMessage: msg,
          });
          this.deps.stateStore.appendWorkflowRunEvent(runId, latest.workflowId, 'workflow_run_failed', {
            errorCode: 'workflow_execution_error',
            errorMessage: msg,
          });
        }
      } catch {
        // Never rethrow from failure handler; avoids unhandled rejections during shutdown.
      }
    });
    this.activeRuns.set(runId, { promise, options });
    const cleanup = () => {
      try {
        if (this.activeRuns.get(runId)?.promise === promise) {
          this.activeRuns.delete(runId);
        }
        const latest = this.deps.stateStore.getWorkflowRun(runId);
        if (!latest || ['succeeded', 'failed', 'cancelled'].includes(latest.status)) {
          this.runOptionsByRunId.delete(runId);
          this.cancelledRuns.delete(runId);
          this.activeStageChildren.delete(runId);
        } else if (latest.status === 'awaiting_approval') {
          this.cancelledRuns.delete(runId);
          this.activeStageChildren.delete(runId);
        }
      } catch { /* cleanup is best-effort */ }
    };
    void promise.then(cleanup, cleanup);
  }

  private async executeWorkflowRun(
    runId: string,
    options: WorkflowRunStartOptions,
  ): Promise<void> {
    const platform = this.requirePlatform();
    let run = this.deps.stateStore.getWorkflowRun(runId);
    if (!run) return;
    if (this.cancelledRuns.has(runId) || run.status === 'cancelled') return;

    run = this.deps.stateStore.updateWorkflowRun(runId, { status: 'running' })!;
    this.deps.stateStore.appendWorkflowRunEvent(runId, run.workflowId, 'workflow_run_started', {
      pinnedVersion: run.pinnedVersion,
    });

    const def = run.snapshot.definition;
    const nodeById = new Map(def.nodes.map((n) => [n.id, n]));
    const incomingEdgesByNode = new Map<string, Array<{ from: string; condition?: string }>>();
    const effectiveEdges: Array<{ from: string; to: string; condition?: string }> = Array.isArray(def.edges)
      ? def.edges
      : def.nodes.flatMap((n) => (n.dependsOn ?? []).map((dep) => ({ from: dep, to: n.id })));
    for (const edge of effectiveEdges) {
      const list = incomingEdgesByNode.get(edge.to) ?? [];
      list.push({ from: edge.from, ...(edge.condition ? { condition: edge.condition } : {}) });
      incomingEdgesByNode.set(edge.to, list);
    }

    const collectUpstreamOutputs = (
      stages: Record<string, WorkflowStageExecutionStateRecord>,
    ): Record<string, Record<string, unknown>> => {
      const out: Record<string, Record<string, unknown>> = {};
      for (const [nid, st] of Object.entries(stages)) {
        if (st.output) out[nid] = st.output;
      }
      return out;
    };

    const getDependencies = (node: WorkflowNodeDefinitionRecord): string[] => {
      const set = new Set<string>(node.dependsOn);
      for (const edge of incomingEdgesByNode.get(node.id) ?? []) {
        set.add(edge.from);
      }
      return [...set];
    };

    const evaluateIncomingEdgeSkip = (
      node: WorkflowNodeDefinitionRecord,
      stages: Record<string, WorkflowStageExecutionStateRecord>,
      workflowInputs: Record<string, unknown>,
    ): boolean => {
      const deps = getDependencies(node);
      for (const depId of deps) {
        const depState = stages[depId];
        if (!depState) continue;
        if (depState.status === 'skipped') return true;
        if (['failed', 'timed_out', 'cancelled', 'unknown_dispatch_outcome'].includes(depState.status)) {
          const depNode = nodeById.get(depId);
          const depPolicy = depNode?.failurePolicy ?? def.failurePolicy;
          if (depPolicy === 'stop') return true;
        }
      }
      const edges = incomingEdgesByNode.get(node.id) ?? [];
      const upstreamOutputs = collectUpstreamOutputs(stages);
      for (const edge of edges) {
        if (!edge.condition) continue;
        const cond = edge.condition.trim();
        const fromState = stages[edge.from];
        if (cond === 'true' || cond === 'false') {
          const matched = Boolean(fromState?.output?.['matched']);
          if ((cond === 'true' && !matched) || (cond === 'false' && matched)) {
            return true;
          }
        } else {
          const evalRes = platform.evaluateConditionExpression(cond, workflowInputs, upstreamOutputs);
          if (!evalRes.ok || !evalRes.matched) return true;
        }
      }
      return false;
    };

    // Bounded scheduling loop with parallel fan-out/fan-in up to def.maxParallel
    const maxLoopIterations = Math.max(64, def.nodes.length * 16);
    for (let iter = 0; iter < maxLoopIterations; iter += 1) {
      run = this.deps.stateStore.getWorkflowRun(runId);
      if (!run || this.cancelledRuns.has(runId) || run.status === 'cancelled') return;

      const stages = { ...run.stages };
      let skippedAny = false;
      const readyNodes: WorkflowNodeDefinitionRecord[] = [];
      let anyAwaitingApproval = false;
      let anyFailedStopping = false;

      for (const node of def.nodes) {
        const st = stages[node.id]!;
        if (st.status === 'awaiting_approval') {
          anyAwaitingApproval = true;
          continue;
        }
        if (st.status !== 'pending') continue;

        const deps = getDependencies(node);
        const allDepsDone = deps.every((depId) => {
          const ds = stages[depId]?.status;
          return (
            ds === 'succeeded'
            || ds === 'skipped'
            || ds === 'failed'
            || ds === 'timed_out'
            || ds === 'cancelled'
            || ds === 'unknown_dispatch_outcome'
          );
        });
        if (!allDepsDone) continue;

        if (evaluateIncomingEdgeSkip(node, stages, run.inputs)) {
          stages[node.id] = {
            ...st,
            status: 'skipped',
            summary: 'Skipped because upstream dependency failed or branch condition was false.',
            finishedAt: new Date().toISOString(),
          };
          skippedAny = true;
          continue;
        }
        readyNodes.push(node);
      }

      if (skippedAny) {
        run = this.deps.stateStore.updateWorkflowRun(runId, { stages })!;
        continue;
      }

      if (readyNodes.length === 0) {
        if (anyAwaitingApproval) {
          this.deps.stateStore.updateWorkflowRun(runId, { status: 'awaiting_approval' });
          return;
        }
        break;
      }

      // Execute up to def.maxParallel ready nodes concurrently, with per-node slot pacing
      // on real hardware so a single low-spec VPS is never flooded beyond its model concurrency ceiling.
      const batch: WorkflowNodeDefinitionRecord[] = [];
      if (options.stageExecutorOverride) {
        batch.push(...readyNodes.slice(0, def.maxParallel));
      } else {
        const heavyPerNode = new Map<string, number>();
        const localNodeId = this.deps.nodeFederation.localNodeId;
        const perNodeCap = (targetNodeId: string): number => {
          if (targetNodeId === localNodeId || targetNodeId === 'local') return 2;
          const configured = this.deps.nodeFederation.getNode(targetNodeId);
          return configured?.tags?.includes('high_concurrency') ? 4 : 2;
        };
        for (const candidateNode of readyNodes) {
          if (batch.length >= def.maxParallel) break;
          const isHeavy =
            candidateNode.kind === 'agent' ||
            candidateNode.kind === 'compete' ||
            candidateNode.kind === 'team';
          if (!isHeavy) {
            batch.push(candidateNode);
            continue;
          }
          const targetNodeId = stages[candidateNode.id]?.assignedNodeId ?? localNodeId;
          const currentOnNode = heavyPerNode.get(targetNodeId) ?? 0;
          if (currentOnNode < perNodeCap(targetNodeId)) {
            heavyPerNode.set(targetNodeId, currentOnNode + 1);
            batch.push(candidateNode);
          }
        }
        // Always guarantee forward progress (at least 1 node in batch)
        if (batch.length === 0 && readyNodes.length > 0) {
          batch.push(readyNodes[0]!);
        }
      }
      const batchResults = await Promise.all(
        batch.map((node) => this.stageExecutorService.executeSingleStage(run!, node, options)),
      );

      // Re-read and merge batch stage results cleanly
      const latestRun = this.deps.stateStore.getWorkflowRun(runId);
      if (!latestRun || this.cancelledRuns.has(runId) || latestRun.status === 'cancelled') {
        const lateCancels: Promise<unknown>[] = [];
        for (const res of batchResults) {
          if (res.stageState.taskRunId) {
            lateCancels.push(this.deps.cancelTask(res.stageState.taskRunId).catch(() => null));
          }
          if (res.stageState.childWorkflowRunId) {
            lateCancels.push(this.cancelWorkflowRun(res.stageState.childWorkflowRunId, run?.tenantId ?? undefined).catch(() => null));
          }
        }
        if (lateCancels.length > 0) await Promise.all(lateCancels);
        return;
      }
      let nextSnapshot = latestRun.snapshot;
      const mergedStages = { ...latestRun.stages };
      let pauseForApproval = false;

      for (const res of batchResults) {
        mergedStages[res.nodeId] = res.stageState;
        if (res.updatedSnapshot) {
          nextSnapshot = res.updatedSnapshot;
        }
        if (res.reworkResetNodeIds && res.reworkResetNodeIds.length > 0) {
          for (const targetId of res.reworkResetNodeIds) {
            const targetSt = mergedStages[targetId];
            if (targetSt) {
              mergedStages[targetId] = {
                ...targetSt,
                status: 'pending',
                output: null,
                qualityGateResult: null,
                errorCode: null,
                errorMessage: null,
                finishedAt: null,
                ...(res.reworkFeedback ? { reworkFeedback: res.reworkFeedback } : {}),
              };
            }
          }
          // Reset this quality_gate stage back to pending so it re-evaluates after rework completes
          mergedStages[res.nodeId] = {
            ...res.stageState,
            status: 'pending',
            finishedAt: null,
          };
          continue;
        }
        if (res.stageState.status === 'awaiting_approval') {
          pauseForApproval = true;
        }
        if (
          ['failed', 'timed_out', 'cancelled', 'unknown_dispatch_outcome'].includes(res.stageState.status)
        ) {
          const nodePolicy = nodeById.get(res.nodeId)?.failurePolicy ?? def.failurePolicy;
          if (nodePolicy === 'stop') {
            anyFailedStopping = true;
          }
        }
      }

      run = this.deps.stateStore.updateWorkflowRun(runId, {
        snapshot: nextSnapshot,
        stages: mergedStages,
        ...(pauseForApproval ? { status: 'awaiting_approval' } : {}),
      })!;

      if (pauseForApproval) {
        return;
      }
      if (anyFailedStopping) {
        break;
      }
    }

    // Finalization: enforce P15.5 fail-closed gate check (no terminal succeeded if any mandatory gate/approval failed or unknown)
    const finalRun = this.deps.stateStore.getWorkflowRun(runId);
    if (!finalRun || finalRun.status === 'cancelled' || finalRun.status === 'awaiting_approval') return;

    const allStageStates = Object.values(finalRun.stages);
    const blockedMandatoryGate = allStageStates.find(
      (st) =>
        (st.kind === 'quality_gate' && st.status !== 'skipped' && (!st.qualityGateResult || !st.qualityGateResult.canDeliverFinalOutput))
        || (st.kind === 'approval' && st.status !== 'skipped' && st.approvalDecision?.status !== 'approved'),
    );
    const anyFailed = allStageStates.some((st) =>
      ['failed', 'timed_out', 'cancelled', 'unknown_dispatch_outcome'].includes(st.status),
    );
    const anyPending = allStageStates.some((st) => st.status === 'pending' || st.status === 'running');

    if (blockedMandatoryGate) {
      this.deps.stateStore.updateWorkflowRun(runId, {
        status: 'failed',
        errorCode: 'mandatory_gate_not_passed',
        errorMessage: `Final delivery blocked because mandatory stage '${blockedMandatoryGate.nodeId}' did not pass.`,
      });
      this.deps.stateStore.appendWorkflowRunEvent(runId, finalRun.workflowId, 'workflow_run_failed', {
        errorCode: 'mandatory_gate_not_passed',
        blockingStageId: blockedMandatoryGate.nodeId,
      });
      try {
        this.deps.onWorkflowRunFinished?.({
          runId,
          workflowId: finalRun.workflowId,
          status: 'failed',
          errorCode: 'mandatory_gate_not_passed',
          tenantId: finalRun.tenantId ?? null,
        });
      } catch { /* non-fatal */ }
      return;
    }

    if (anyFailed) {
      const failedStage = allStageStates.find((st) =>
        ['failed', 'timed_out', 'cancelled', 'unknown_dispatch_outcome'].includes(st.status),
      );
      this.deps.stateStore.updateWorkflowRun(runId, {
        status: 'failed',
        errorCode: failedStage?.errorCode ?? 'workflow_stage_failed',
        errorMessage: failedStage?.errorMessage ?? `Workflow failed at stage '${failedStage?.nodeId ?? 'unknown'}'.`,
      });
      this.deps.stateStore.appendWorkflowRunEvent(runId, finalRun.workflowId, 'workflow_run_failed', {
        errorCode: failedStage?.errorCode ?? 'workflow_stage_failed',
        failedStageId: failedStage?.nodeId ?? null,
      });
      try {
        this.deps.onWorkflowRunFinished?.({
          runId,
          workflowId: finalRun.workflowId,
          status: 'failed',
          errorCode: failedStage?.errorCode ?? 'workflow_stage_failed',
          tenantId: finalRun.tenantId ?? null,
        });
      } catch { /* non-fatal */ }
      return;
    }

    if (anyPending) {
      this.deps.stateStore.updateWorkflowRun(runId, {
        status: 'partial',
        errorCode: 'workflow_incomplete',
        errorMessage: 'Workflow stopped with pending stages remaining.',
      });
      try {
        this.deps.onWorkflowRunFinished?.({
          runId,
          workflowId: finalRun.workflowId,
          status: 'partial',
          errorCode: 'workflow_incomplete',
          tenantId: finalRun.tenantId ?? null,
        });
      } catch { /* non-fatal */ }
      return;
    }

    // Assemble workflow outputs from stage outputs
    const outputs: Record<string, unknown> = {};
    for (const [nodeId, st] of Object.entries(finalRun.stages)) {
      if (st.output) {
        outputs[nodeId] = st.output;
      }
    }
    this.deps.stateStore.updateWorkflowRun(runId, {
      status: 'succeeded',
      outputs,
      errorCode: null,
      errorMessage: null,
    });
    this.deps.stateStore.appendWorkflowRunEvent(runId, finalRun.workflowId, 'workflow_run_succeeded', {
      completedStages: allStageStates.filter((s) => s.status === 'succeeded').length,
      skippedStages: allStageStates.filter((s) => s.status === 'skipped').length,
    });
    try {
      this.deps.onWorkflowRunFinished?.({
        runId,
        workflowId: finalRun.workflowId,
        status: 'succeeded',
        errorCode: null,
        tenantId: finalRun.tenantId ?? null,
      });
    } catch { /* non-fatal */ }
  }

  // ============================================================================
  // P15.4 — First-Class Artifact Management, Transfer & Lineage (delegated)
  // ============================================================================

  public registerWorkflowArtifact(
    ...args: Parameters<WorkflowApprovalArtifactService['registerWorkflowArtifact']>
  ): ReturnType<WorkflowApprovalArtifactService['registerWorkflowArtifact']> {
    return this.approvalArtifactService.registerWorkflowArtifact(...args);
  }

  public getWorkflowArtifact(
    ...args: Parameters<WorkflowApprovalArtifactService['getWorkflowArtifact']>
  ): ReturnType<WorkflowApprovalArtifactService['getWorkflowArtifact']> {
    return this.approvalArtifactService.getWorkflowArtifact(...args);
  }

  public listWorkflowRunArtifacts(
    ...args: Parameters<WorkflowApprovalArtifactService['listWorkflowRunArtifacts']>
  ): ReturnType<WorkflowApprovalArtifactService['listWorkflowRunArtifacts']> {
    return this.approvalArtifactService.listWorkflowRunArtifacts(...args);
  }

  public authorizeWorkflowArtifactTransfer(
    ...args: Parameters<WorkflowApprovalArtifactService['authorizeWorkflowArtifactTransfer']>
  ): ReturnType<WorkflowApprovalArtifactService['authorizeWorkflowArtifactTransfer']> {
    return this.approvalArtifactService.authorizeWorkflowArtifactTransfer(...args);
  }

  public traceWorkflowArtifactLineage(
    ...args: Parameters<WorkflowApprovalArtifactService['traceWorkflowArtifactLineage']>
  ): ReturnType<WorkflowApprovalArtifactService['traceWorkflowArtifactLineage']> {
    return this.approvalArtifactService.traceWorkflowArtifactLineage(...args);
  }

  public evaluateWorkflowArtifactRetention(
    ...args: Parameters<WorkflowApprovalArtifactService['evaluateWorkflowArtifactRetention']>
  ): ReturnType<WorkflowApprovalArtifactService['evaluateWorkflowArtifactRetention']> {
    return this.approvalArtifactService.evaluateWorkflowArtifactRetention(...args);
  }

  public evaluateWorkflowQualityGateDirect(
    ...args: Parameters<WorkflowApprovalArtifactService['evaluateWorkflowQualityGateDirect']>
  ): ReturnType<WorkflowApprovalArtifactService['evaluateWorkflowQualityGateDirect']> {
    return this.approvalArtifactService.evaluateWorkflowQualityGateDirect(...args);
  }

  // ============================================================================
  // P21 & P24 — Bundles, Fleet Readiness & Federated Tool Sync/Pull (delegated)
  // ============================================================================

  public exportWorkflowBundle(
    ...args: Parameters<WorkflowFleetBundleService['exportWorkflowBundle']>
  ): ReturnType<WorkflowFleetBundleService['exportWorkflowBundle']> {
    return this.fleetBundleService.exportWorkflowBundle(...args);
  }

  public inspectWorkflowBundle(
    ...args: Parameters<WorkflowFleetBundleService['inspectWorkflowBundle']>
  ): ReturnType<WorkflowFleetBundleService['inspectWorkflowBundle']> {
    return this.fleetBundleService.inspectWorkflowBundle(...args);
  }

  public installWorkflowBundle(
    ...args: Parameters<WorkflowFleetBundleService['installWorkflowBundle']>
  ): ReturnType<WorkflowFleetBundleService['installWorkflowBundle']> {
    return this.fleetBundleService.installWorkflowBundle(...args);
  }

  public getWorkflowFleetReadiness(
    ...args: Parameters<WorkflowFleetBundleService['getWorkflowFleetReadiness']>
  ): ReturnType<WorkflowFleetBundleService['getWorkflowFleetReadiness']> {
    return this.fleetBundleService.getWorkflowFleetReadiness(...args);
  }

  public executeFleetReadinessProposal(
    ...args: Parameters<WorkflowFleetBundleService['executeFleetReadinessProposal']>
  ): ReturnType<WorkflowFleetBundleService['executeFleetReadinessProposal']> {
    return this.fleetBundleService.executeFleetReadinessProposal(...args);
  }

  public syncWorkflowToolsToNodes(
    ...args: Parameters<WorkflowFleetBundleService['syncWorkflowToolsToNodes']>
  ): ReturnType<WorkflowFleetBundleService['syncWorkflowToolsToNodes']> {
    return this.fleetBundleService.syncWorkflowToolsToNodes(...args);
  }

  public pullCustomToolFromNode(
    ...args: Parameters<WorkflowFleetBundleService['pullCustomToolFromNode']>
  ): ReturnType<WorkflowFleetBundleService['pullCustomToolFromNode']> {
    return this.fleetBundleService.pullCustomToolFromNode(...args);
  }

  public uninstallWorkflowBundle(
    ...args: Parameters<WorkflowFleetBundleService['uninstallWorkflowBundle']>
  ): ReturnType<WorkflowFleetBundleService['uninstallWorkflowBundle']> {
    return this.fleetBundleService.uninstallWorkflowBundle(...args);
  }
}
