import { buildPreQueueEffectiveRole } from '../agent-effective-config.js';
import { applyAgentModelOverride } from '../agent-model-override.js';
import { computeTaskTimeoutSeconds, resolveLocalModelTimeoutMultiplier } from '../timeout-policy.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentRegistry } from '../agent-registry.js';
import type { LoadedConfig } from '../config.js';
import type { DeploymentTransportProvider } from '../deployment-transport.js';
import type { ExecutionFabricHook, PersistedTaskContractRecord } from '../execution-fabric-hook.js';
import type { McpClientPool } from '../mcp-client-pool.js';
import { evaluateNodeCapabilityHardRequirements } from '../node-capability-requirements.js';
import { encodeFederatedRunId, parseFederatedRunId, type NodeFederationManager, type NodeVirtualLoadDelta } from '../node-federation.js';
import { assertDataPolicyCompliance, assertWorkspaceAllowed, PolicyViolationError, validateDispatchRequest } from '../policy.js';
import type { ProjectManager } from '../project-manager.js';
import type { RoleRegistry } from '../registry.js';
import { QueueBackpressureError, type TaskScheduler } from '../scheduler.js';
import type { ResultSchemaValidator } from '../schema-validator.js';
import { redactSensitiveJson } from '../secret-hygiene.js';
import type { ArtifactChunk, StateStore } from '../state-store.js';
import type { ToolReadinessProber } from '../tool-readiness-prober.js';
import { TERMINAL_TASK_STATUSES, type ArtifactEntry, type BackendRouterHook, type CapabilityBinding, type InferenceBackend, type LoopbackModelProxyHook, type PlatformProvider, type RoleDefinition, type RunAuditRecord, type TaskAuditContext, type TaskMetrics, type TaskRecord, type WorkMode, type WorkerAdapter, type WorkerAdapterName } from '../types.js';
import type { WorkerRegistry } from '../worker-registry.js';
import { TaskDispatchPlanner } from './execution/dispatch-planner.js';
import { TaskLifecycleRunner } from './execution/task-lifecycle-runner.js';
import {
  createSubagentProposalViaHook,
  MAX_REMOTE_BATCH_NODE_FANOUT,
  MAX_REMOTE_PER_NODE_TASK_FANOUT,
  normalizeTaskAuditContext,
  readResourceRequirements,
  readStorageRequirementBytes,
  recordBatchVirtualLoad,
  runWithBoundedConcurrency,
  toNodeStorageCapacity,
  type BatchRoutingState,
  type DispatchRuntimeOptions,
  type PlannedDispatchItem,
  type PlannedLocalDispatchItem,
  type PlannedRemoteDispatchItem,
  type TaskExecutionEngineDeps,
  type TaskSummaryView,
} from './execution/types-and-helpers.js';

export {
  createSubagentProposalViaHook,
  type DispatchRuntimeOptions,
  type TaskExecutionEngineDeps,
  type TaskSummaryView,
};

export class TaskExecutionEngine {
  private readonly config: LoadedConfig;
  private readonly stateStore: StateStore;
  private readonly getRegistry: () => RoleRegistry;
  private readonly agentRegistry: AgentRegistry;
  private readonly getBackends: () => Map<string, InferenceBackend>;
  private readonly backendRouter?: BackendRouterHook;
  private readonly loopbackProxy?: LoopbackModelProxyHook;
  private readonly adapters: Map<WorkerAdapterName, WorkerAdapter>;
  private readonly mcpPool: McpClientPool;
  private readonly workerRegistry: WorkerRegistry;
  private readonly toolReadinessProber: ToolReadinessProber;
  private readonly nodeFederation: NodeFederationManager;
  private readonly projectManager: ProjectManager;
  private readonly platform: PlatformProvider;
  private readonly scheduler: TaskScheduler;
  private readonly validator: ResultSchemaValidator;
  private readonly deploymentProviders: readonly DeploymentTransportProvider[];
  private readonly executionFabric?: ExecutionFabricHook;
  private readonly retryTimers: Map<string, NodeJS.Timeout>;
  private readonly isClosed: () => boolean;
  private readonly assembleTaskContextFn: TaskExecutionEngineDeps['assembleTaskContext'];
  private readonly delegateChildTaskFn?: TaskExecutionEngineDeps['delegateChildTask'];
  private readonly dispatchChildTaskFn?: TaskExecutionEngineDeps['dispatchChildTaskFn'];
  private readonly ensureChatThreadSession?: TaskExecutionEngineDeps['ensureChatThreadSession'];
  private readonly invokeWorkflowForAgentFn?: TaskExecutionEngineDeps['invokeWorkflowForAgent'];
  private readonly getWorkflowRunSummaryForAgentFn?: TaskExecutionEngineDeps['getWorkflowRunSummaryForAgent'];
  private readonly planAgentRouteFn: TaskExecutionEngineDeps['planAgentRoute'];
  private readonly queryNodeCapabilitySnapshotFn: TaskExecutionEngineDeps['queryNodeCapabilitySnapshot'];
  private readonly opsRuntimeFactory?: TaskExecutionEngineDeps['opsRuntimeFactory'];
  private readonly opsQueryFactory?: TaskExecutionEngineDeps['opsQueryFactory'];
  private readonly planner: TaskDispatchPlanner;
  private readonly lifecycleRunner: TaskLifecycleRunner;

  constructor(deps: TaskExecutionEngineDeps) {
    this.config = deps.config;
    this.stateStore = deps.stateStore;
    this.getRegistry = deps.getRegistry;
    this.agentRegistry = deps.agentRegistry;
    this.getBackends = deps.getBackends;
    this.backendRouter = deps.backendRouter;
    this.loopbackProxy = deps.loopbackProxy;
    this.adapters = deps.adapters;
    this.mcpPool = deps.mcpPool;
    this.workerRegistry = deps.workerRegistry;
    this.toolReadinessProber = deps.toolReadinessProber;
    this.nodeFederation = deps.nodeFederation;
    this.projectManager = deps.projectManager;
    this.platform = deps.platform;
    this.scheduler = deps.scheduler;
    this.validator = deps.validator;
    this.deploymentProviders = deps.deploymentProviders;
    this.executionFabric = deps.executionFabric;
    this.retryTimers = deps.retryTimers;
    this.isClosed = deps.isClosed;
    this.assembleTaskContextFn = deps.assembleTaskContext;
    this.delegateChildTaskFn = deps.delegateChildTask;
    this.dispatchChildTaskFn = deps.dispatchChildTaskFn;
    this.ensureChatThreadSession = deps.ensureChatThreadSession;
    this.invokeWorkflowForAgentFn = deps.invokeWorkflowForAgent;
    this.getWorkflowRunSummaryForAgentFn = deps.getWorkflowRunSummaryForAgent;
    this.planAgentRouteFn = deps.planAgentRoute;
    this.queryNodeCapabilitySnapshotFn = deps.queryNodeCapabilitySnapshot;
    this.opsRuntimeFactory = deps.opsRuntimeFactory;
    this.opsQueryFactory = deps.opsQueryFactory;
    this.planner = new TaskDispatchPlanner(deps, {
      executeLocalPlannedDispatch: (planned) => this.executeLocalPlannedDispatch(planned),
    });
    this.lifecycleRunner = new TaskLifecycleRunner(deps, {
      formatTaskView: (task) => this.formatTaskView(task),
      dispatchTask: (rawRequest, dispatchOpts) => this.dispatchTask(rawRequest, dispatchOpts),
      cancelTask: (runId) => this.cancelTask(runId),
    });
  }

  public formatTaskView(task: TaskRecord): TaskSummaryView {
    const isTerminal = TERMINAL_TASK_STATUSES.has(task.status);
    let projectId: string | null = null;
    let agentId: string | null = null;
    let agentVersion: string | null = null;
    let agentRouteStatus: 'exact' | 'partial' | 'pinned' | null = null;
    try {
      const reqObj = JSON.parse(task.requestJson) as { project?: unknown; agent_id?: unknown };
      if (typeof reqObj?.project === 'string' && reqObj.project.trim()) projectId = reqObj.project.trim();
      if (typeof reqObj?.agent_id === 'string') agentId = reqObj.agent_id;
    } catch {
      // ignore
    }
    // Derived routing metadata lives in the append-only audit journal, not in the
    // caller request snapshot used for idempotency comparison.
    const routeEvent = this.stateStore.getEvents(task.runId, 200)
      .find((event) => event.eventType === 'agent_route_selected');
    if (typeof routeEvent?.payload['agentId'] === 'string') agentId = routeEvent.payload['agentId'];
    if (typeof routeEvent?.payload['agentVersion'] === 'string') agentVersion = routeEvent.payload['agentVersion'];
    const routeStatus = routeEvent?.payload['routeStatus'];
    if (routeStatus === 'exact' || routeStatus === 'partial' || routeStatus === 'pinned') {
      agentRouteStatus = routeStatus;
    }
    const project = projectId ? this.projectManager.getProject(projectId) : null;
    const workMode: WorkMode = projectId ? 'project' : 'session';
    const safeParseTaskJson = <T>(raw: string | null | undefined, fallback: T, field: string): T => {
      if (!raw) return fallback;
      try {
        return JSON.parse(raw) as T;
      } catch {
        // BUG-146: Corrupted persisted JSON must never crash task list / detail views.
        return fallback;
      }
    };
    const artifacts: ArtifactEntry[] = safeParseTaskJson<ArtifactEntry[]>(task.artifactsJson, [], 'artifactsJson');

    let exportedFiles: string[] = [];
    let convLog: string | null = null;
    if (isTerminal) {
      if (project && this.projectManager.isLocalProject(project)) {
        const projOutputsDir = path.join(project.root_path, 'outputs');
        for (const art of artifacts) {
          const cand = path.join(projOutputsDir, `${task.runId}_${path.basename(art.name)}`);
          if (fs.existsSync(cand)) exportedFiles.push(cand);
        }
        const day = task.createdAt.slice(0, 10);
        const projConv = path.join(
          project.root_path,
          '.kdk',
          'conversations',
          day,
          `${task.runId}.md`,
        );
        if (fs.existsSync(projConv)) convLog = projConv;
      }
      if (exportedFiles.length === 0) {
        exportedFiles = this.stateStore.getExportedOutputFiles(task);
      }
      if (!convLog) {
        const fallbackConv = this.stateStore.getConversationLogPath(task.runId, task.createdAt);
        if (fs.existsSync(fallbackConv)) convLog = fallbackConv;
      }
    }

    const runAudit = safeParseTaskJson<RunAuditRecord | null>(task.auditJson, null, 'auditJson');

    return {
      run_id: task.runId,
      node_id: 'local',
      timeout_seconds: task.timeoutSeconds,
      work_mode: workMode,
      project_id: projectId,
      project_dir: project?.root_path ?? null,
      batch_id: task.batchId,
      role: task.role,
      status: task.status,
      fulfillment: runAudit?.fulfillment ?? (task.status === 'succeeded' ? 'complete' : null),
      execution_mode: runAudit?.executionMode ?? 'primary',
      degradation_reason: runAudit?.degradationReason ?? null,
      fallback_plan_id: runAudit?.fallbackPlanId ?? null,
      queue_position:
        task.status === 'queued' ? this.scheduler.getQueuePosition(task.runId) : null,
      poll_after_ms: isTerminal ? null : this.config.dispatcher.pollHintMs,
      created_at: task.createdAt,
      started_at: task.startedAt,
      finished_at: task.finishedAt,
      summary: task.summary,
      result: safeParseTaskJson<Record<string, unknown> | null>(task.resultJson, null, 'resultJson'),
      error: task.errorCode
        ? { code: task.errorCode, message: task.errorMessage ?? '' }
        : null,
      artifacts,
      ...(isTerminal
        ? {
            ...(exportedFiles.length > 0 ? { output_files: exportedFiles } : {}),
            ...(convLog ? { conversation_log: convLog } : {}),
          }
        : {}),
      metrics: safeParseTaskJson<TaskMetrics | null>(task.metricsJson, null, 'metricsJson'),
      audit: runAudit,
      approval_status: task.approvalStatus,
      approval_note: task.approvalNote,
      approved_at: task.approvedAt,
      review_run_id: task.reviewRunId,
      worktree_path: task.worktreePath,
      audit_context: task.auditContext ?? null,
      agent_id: agentId,
      agent_version: agentVersion,
      agent_route_status: agentRouteStatus,
      ...(task.taskContract
        ? {
            task_contract: {
              contract_id: task.taskContract.contractId,
              contract_hash: task.taskContract.contractHash,
              execution_mode: task.taskContract.executionMode,
              placement_scope: task.taskContract.placementScope,
              placement_strategy: task.taskContract.placementStrategy,
              frozen_at: task.taskContract.frozenAt,
            },
          }
        : {}),
      ...(task.agentCheckpoint ? { agent_checkpoint: task.agentCheckpoint } : {}),
      ...(task.agentPlan ? { agent_plan: task.agentPlan } : {}),
      ...(task.verificationResult ? { verification_result: task.verificationResult } : {}),
      ...(task.recoveryPlan ? { recovery_plan: task.recoveryPlan } : {}),
    };
  }

  private resolveCapability(
    role: RoleDefinition,
    networkScope?: 'local_only' | 'any',
  ): {
    capability?: CapabilityBinding;
    backend?: InferenceBackend;
  } {
    if (!role.capability) return {};
    const binding = this.config.capabilityBindings[role.capability];
    if (!binding) {
      throw new Error(
        `Role '${role.name}' requires capability '${role.capability}', which is not bound in profile '${this.config.profileName}'`,
      );
    }
    const primaryBackend = this.getBackends().get(binding.backend);
    if (!primaryBackend) {
      throw new Error(
        `Capability '${role.capability}' points to unknown backend '${binding.backend}'`,
      );
    }
    assertDataPolicyCompliance(role, primaryBackend);
    if (this.backendRouter) {
      const routed = this.backendRouter.createRoutedBackend({
        capabilityName: role.capability,
        dataPolicy: role.data_policy,
        networkScope,
      });
      return { capability: binding, backend: routed };
    }
    return { capability: binding, backend: primaryBackend };
  }

  public async dispatchTask(
    rawRequest: unknown,
    dispatchOpts: DispatchRuntimeOptions = {},
  ): Promise<TaskSummaryView> {
    try {
      return await this.dispatchTaskInternal(rawRequest, dispatchOpts);
    } catch (error) {
      this.planner.recordPolicyViolationAudit(error, dispatchOpts.auditContext);
      throw error;
    }
  }

  private async dispatchTaskInternal(
    rawRequest: unknown,
    dispatchOpts: DispatchRuntimeOptions = {},
  ): Promise<TaskSummaryView> {
    const plan = await this.planner.planDispatchItem(rawRequest, dispatchOpts);
    if (plan.kind === 'remote') {
      return this.planner.dispatchRemotePlannedItem(plan);
    }
    return this.executeLocalPlannedDispatch(plan);
  }

  private async executeLocalPlannedDispatch(
    plan: PlannedLocalDispatchItem,
  ): Promise<TaskSummaryView> {
    const {
      role,
      rawRecord,
      callerProvidedRole,
      requestedAgentId,
      requestedAgentVersion,
      agentRequirements,
      selectedAgentId,
      selectedAgentVersion,
      agentRoutePlan,
      agentRouteStatus,
      activeProject,
      requestedNode,
      plannedWorker,
      routeRequirements,
      routeCandidates,
      auditContext,
      dispatchOpts,
    } = plan;

    const inheritedHardRequirements = dispatchOpts.inheritedCapabilityRequirements;
    if (inheritedHardRequirements?.hardRequirements.length) {
      const localCapability = await this.queryNodeCapabilitySnapshotFn();
      const evaluation = evaluateNodeCapabilityHardRequirements(localCapability.snapshot, inheritedHardRequirements);
      if (!evaluation.eligible) {
        throw new PolicyViolationError(
          'node_capability_requirements_not_met',
          `Local node does not satisfy inherited hard capability requirements (${evaluation.reasonCode ?? 'hard_requirements_not_satisfied'}; unknown=${evaluation.unknownCount}; unsatisfied=${evaluation.unsatisfiedCount})`,
        );
      }
    }

    const baseAllowed = dispatchOpts.allowedWorkspaces ?? this.config.security.allowedWorkspaces;
    const effectiveAllowedWorkspaces =
      baseAllowed.length > 0
        ? Array.from(new Set([...baseAllowed, this.config.paths.projectsDir, this.config.paths.outputsDir, this.config.paths.workspacesDir]))
        : baseAllowed;
    const localRequest: Record<string, unknown> = { ...rawRecord };
    const localInputs = rawRecord['inputs'];
    if (localInputs && typeof localInputs === 'object' && !Array.isArray(localInputs)
      && ('storage_requirements' in localInputs || 'resource_requirements' in localInputs)) {
      const sanitizedInputs = { ...(localInputs as Record<string, unknown>) };
      delete sanitizedInputs['storage_requirements'];
      delete sanitizedInputs['resource_requirements'];
      localRequest['inputs'] = sanitizedInputs;
    }
    const hasExplicitWorkspace = Boolean(
      localInputs &&
      typeof localInputs === 'object' &&
      !Array.isArray(localInputs) &&
      typeof (localInputs as Record<string, unknown>)['workspace'] === 'string' &&
      ((localInputs as Record<string, unknown>)['workspace'] as string).trim().length > 0,
    );
    const resolveDefaultWorkspace = (): string => {
      if (activeProject?.root_path) return activeProject.root_path;
      const managedRoot = this.config.paths.workspacesDir;
      const rawThreadKey = auditContext.chatThreadId
        ? auditContext.chatThreadId.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^\.+/, '_').slice(0, 80)
        : '';
      const managedDefault = rawThreadKey
        ? path.join(managedRoot, 'chats', rawThreadKey)
        : path.join(managedRoot, 'default');
      try {
        assertWorkspaceAllowed(managedDefault, effectiveAllowedWorkspaces);
        if (!hasExplicitWorkspace) fs.mkdirSync(managedDefault, { recursive: true });
        if (fs.existsSync(managedDefault)) return managedDefault;
      } catch {
        // Fall through to permitted allowlist candidates when managed workspace is not permitted.
      }
      for (const candidate of effectiveAllowedWorkspaces) {
        try {
          assertWorkspaceAllowed(candidate, effectiveAllowedWorkspaces);
          if (!fs.existsSync(candidate) && (candidate === this.config.paths.projectsDir || candidate === this.config.paths.outputsDir)) {
            fs.mkdirSync(candidate, { recursive: true });
          }
          if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
            return candidate;
          }
        } catch {
          // Skip disallowed or missing candidates.
        }
      }
      if (!hasExplicitWorkspace && path.resolve(this.config.projectRoot) !== path.resolve(managedRoot)) {
        throw new PolicyViolationError(
          'workspace_not_allowed',
          'No permitted default workspace is available; bind a project or pass inputs.workspace explicitly',
        );
      }
      return managedDefault;
    };
    const selectedAgent = selectedAgentId
      ? (selectedAgentVersion
          ? this.agentRegistry.getAgentVersion(selectedAgentId, selectedAgentVersion)
          : this.agentRegistry.getAgent(selectedAgentId))
      : undefined;
    const effectiveRole = selectedAgent
      ? buildPreQueueEffectiveRole(role, selectedAgent, this.getRegistry())
      : role;
    const validated = validateDispatchRequest(localRequest, effectiveRole, {
      defaultWorkspace: resolveDefaultWorkspace(),
      maxWaitSeconds: this.config.dispatcher.maxWaitSeconds,
      allowedWorkspaces: effectiveAllowedWorkspaces,
      readOnlyMode: dispatchOpts.readOnlyMode,
      shellPolicy: {
        trustMode: this.config.security.trustMode,
        extraAllowPatterns: this.config.security.shellExtraAllowPatterns,
        extraDenyPatterns: this.config.security.shellExtraDenyPatterns,
      },
    });
    validated.request.agent_route_status = agentRouteStatus ?? undefined;

    let { capability, backend } = this.resolveCapability(
      effectiveRole,
      validated.request.constraints?.network_scope,
    );
    // Hard guards: verify MCP bindings and resolve allowed worker + tighten-only network policy before queueing
    this.mcpPool.assertRoleBindingsAllowed(effectiveRole);
    ({ capability, backend } = applyAgentModelOverride({
      baseCapability: capability,
      baseBackend: backend,
      agent: selectedAgent ?? {},
      role: effectiveRole,
      resolveBackend: (name) => this.getBackends().get(name),
    }));
    const resolvedWorker = this.workerRegistry.resolveWorkerForRole({
      role: effectiveRole,
      plannedWorker,
      taskWorker: validated.request.constraints?.worker,
      taskNetworkScope: validated.request.constraints?.network_scope,
      agentPreferredWorker: selectedAgent?.preferred_worker,
      agentNetworkScope: selectedAgent?.network_scope,
      backendIsLocal: backend?.isLocal,
    });

    const adapter = this.adapters.get(resolvedWorker.adapterName);
    if (!adapter) {
      throw new Error(
        `Role '${role.name}' resolved adapter '${resolvedWorker.adapterName}', which is not implemented in this phase`,
      );
    }
    const explicitTimeoutRaw = localRequest && typeof localRequest === 'object' && !Array.isArray(localRequest)
      ? (localRequest as Record<string, unknown>)['timeout_seconds']
      : undefined;
    const callerExplicitTimeout =
      typeof explicitTimeoutRaw === 'number' && Number.isFinite(explicitTimeoutRaw) && explicitTimeoutRaw > 0;
    const scaledLocalTimeout = computeTaskTimeoutSeconds({
      roleTimeoutSeconds: role.timeout_seconds,
      ...(callerExplicitTimeout ? { requestedTimeoutSeconds: explicitTimeoutRaw as number } : {}),
      backendIsLocal: Boolean(backend?.isLocal),
      adapterKind: adapter.kind,
      multiplier: resolveLocalModelTimeoutMultiplier(),
    });
    if (!callerExplicitTimeout && scaledLocalTimeout !== validated.effectiveTimeoutSeconds) {
      validated.effectiveTimeoutSeconds = scaledLocalTimeout;
      validated.request = { ...validated.request, timeout_seconds: scaledLocalTimeout };
    }
    const {
      role: canonicalRole,
      agent_route_status: _agentRouteStatus,
      agent_id: canonicalAgentId,
      agent_version: canonicalAgentVersion,
      ...persistedRequestFields
    } = validated.request;
    const persistedRequest: Record<string, unknown> = { ...persistedRequestFields };
    // Auto-selected Agent/Role values are derived decisions, not caller intent.
    // Keep only explicit Agent pins and roles in the idempotency request snapshot.
    if (agentRequirements === undefined && canonicalAgentId !== undefined) {
      persistedRequest['agent_id'] = canonicalAgentId;
    }
    if (rawRecord['agent_version'] !== undefined && canonicalAgentVersion !== undefined) {
      persistedRequest['agent_version'] = canonicalAgentVersion;
    }
    if (callerProvidedRole) persistedRequest['role'] = canonicalRole;
    const canonicalRequestJson = JSON.stringify(persistedRequest, null, 2);
    if (auditContext.initiator === 'remote_mcp' || auditContext.initiator === 'web_api') {
      const existing = this.stateStore.getTaskByAuditContext(auditContext);
      if (existing) {
        if (
          (agentRequirements === undefined && !(requestedAgentId !== undefined && requestedAgentVersion === undefined) && existing.role !== role.name) ||
          existing.requestJson !== redactSensitiveJson(canonicalRequestJson)
        ) {
          throw new PolicyViolationError(
            'remote_correlation_conflict',
            'This correlation ID is already bound to a different task request for the authenticated initiator',
          );
        }
        // A retry after an HTTP timeout returns the existing execution instead of enqueueing twice.
        return this.formatTaskView(existing);
      }
    }
    const runId = `run_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const adapterId = capability?.adapter?.id ?? 'base';
    const revKey = validated.request.inputs?.base_revision ?? 'live';
    const affinityKey = `${adapterId}:${role.name}:${revKey}`;

    if (validated.request.task_contract !== undefined && !this.executionFabric) {
      throw new PolicyViolationError(
        'pro_feature_required',
        'Explicit task_contract requires the Pro Agent Execution Fabric',
      );
    }
    let persistedTaskContract: PersistedTaskContractRecord | null = null;
    let effectiveTimeoutSeconds = validated.effectiveTimeoutSeconds;
    let effectiveMaxRetries = role.idempotent ? role.max_retries : 0;
    const skipLightweightToolFabric =
      role.adapter === 'tool_worker'
      && validated.request.task_contract === undefined
      && !auditContext.workflowId
      && (this.config.security.lightweightToolRunner ?? this.config.security.trustMode !== 'team');
    if (this.executionFabric && !skipLightweightToolFabric) {
      const parentContractJson =
        auditContext.parentRunId && dispatchOpts.skipParentContractInheritance !== true
          ? this.stateStore.getTask(auditContext.parentRunId)?.taskContract?.contractJson ?? null
          : null;
      const contractRes = this.executionFabric.resolveAndFreezeContract({
        rawContract: validated.request.task_contract,
        legacyRequest: validated.request,
        role,
        defaultContractId: `ctr_${runId}`,
        parentContractJson,
      });
      if (!contractRes.ok) {
        throw new PolicyViolationError(
          contractRes.code,
          contractRes.message,
          [...contractRes.violations],
        );
      }
      persistedTaskContract = contractRes.record;
      effectiveTimeoutSeconds = Math.min(
        effectiveTimeoutSeconds,
        Math.max(1, Math.ceil(contractRes.budget.maxWallTimeMs / 1000)),
      );
      effectiveMaxRetries = role.idempotent
        ? Math.min(role.max_retries, contractRes.budget.maxRetries)
        : 0;
    }

    try {
      this.stateStore.createTask({
        runId,
        batchId: validated.request.batch_id ?? null,
        role: role.name,
        task: validated.request.task,
        requestJson: canonicalRequestJson,
        affinityKey,
        priority: role.queue_priority ?? 0,
        auditContext,
        taskContract: persistedTaskContract,
        maxRetries: effectiveMaxRetries,
        timeoutSeconds: effectiveTimeoutSeconds,
        sourceWorkspace: validated.workspacePath,
      });
    } catch (error) {
      // A concurrent request may win the unique correlation insert between lookup and create.
      if (auditContext.initiator === 'remote_mcp' || auditContext.initiator === 'web_api') {
        const concurrent = this.stateStore.getTaskByAuditContext(auditContext);
        if (
          concurrent &&
          (agentRequirements !== undefined || (requestedAgentId !== undefined && requestedAgentVersion === undefined) || concurrent.role === role.name) &&
          concurrent.requestJson === redactSensitiveJson(canonicalRequestJson)
        ) {
          return this.formatTaskView(concurrent);
        }
      }
      throw error;
    }
    if (plannedWorker) {
      this.stateStore.appendEvent(runId, 'route_worker_selected', {
        selectedNode: this.nodeFederation.localNodeId,
        workerRef: plannedWorker.workerRef,
        selectionReason: plannedWorker.selectionReason,
        fallback: plannedWorker.selectionReason === 'role_available_fallback',
        requirements: routeRequirements ?? { schemaVersion: 1, hardRequirements: [], softPreferences: [] },
        candidates: routeCandidates ?? [],
      });
    }
    if (dispatchOpts.sessionId) {
      this.stateStore.attachTaskToSession(runId, dispatchOpts.sessionId);
    } else {
      const chatTid = typeof auditContext?.chatThreadId === 'string' && auditContext.chatThreadId ? auditContext.chatThreadId : null;
      const boundSessionId = chatTid && this.ensureChatThreadSession ? this.ensureChatThreadSession(chatTid, auditContext.tenantId ?? null) : null;
      if (boundSessionId) this.stateStore.attachTaskToSession(runId, boundSessionId);
      else this.stateStore.ensureAutoSessionForTask(runId, this.nodeFederation.localNodeId);
    }
    this.stateStore.appendEvent(runId, 'agent_route_selected', {
      agentId: selectedAgentId,
      agentVersion: selectedAgentVersion,
      activeVersion: selectedAgentId ? this.agentRegistry.getAgent(selectedAgentId)?.version ?? null : null,
      rolloutCandidate: selectedAgentId && selectedAgentVersion
        ? this.agentRegistry.getAgentVersion(selectedAgentId, selectedAgentVersion)?.rollout_candidate === true
        : false,
      rolloutStrategy: selectedAgentId && selectedAgentVersion
        ? this.agentRegistry.getAgentVersion(selectedAgentId, selectedAgentVersion)?.rollout_strategy ?? null
        : null,
      roleId: role.id,
      roleGroup: role.group,
      taskClass: role.id,
      difficultyBand: validated.request.task_difficulty ?? 'unclassified',
      difficultySource: validated.request.task_difficulty ? 'caller_declared' : 'not_provided',
      routeStatus: agentRouteStatus,
      ...(agentRoutePlan ? {
        matchStatus: agentRoutePlan.status,
        fallbackUsed: agentRoutePlan.fallback_used,
        candidates: agentRoutePlan.candidates.slice(0, 8).map((candidate) => ({
          agentId: candidate.agent_id,
          roleId: candidate.role_id,
          status: candidate.status,
          score: candidate.score,
          matched: candidate.matched,
          missing: candidate.missing,
          reasons: candidate.reasons,
        })),
      } : { reasonCode: selectedAgentId ? 'explicit_agent_pin' : 'legacy_role_dispatch' }),
    });
    this.stateStore.appendEvent(runId, 'dispatch_admitted', {
      agentId: selectedAgentId,
      agentRouteStatus,
      decision: 'allowed',
      role: role.name,
      adapter: resolvedWorker.adapterName,
      resolvedWorkerRef: resolvedWorker.workerRef,
      resolvedWorkerId: resolvedWorker.workerId ?? null,
      effectiveNetworkPolicy: resolvedWorker.effectiveNetworkPolicy,
      workerSelectionReason: resolvedWorker.selectionReason,
      permissionTier: effectiveRole.permission_tier ?? 'read',
      dataPolicy: effectiveRole.data_policy,
      writeAccess: effectiveRole.write_access,
      sandboxProfile: effectiveRole.sandbox_profile,
      requestedNode: requestedNode ?? 'local',
      selectedNode: this.nodeFederation.localNodeId,
      readOnlyEndpoint: dispatchOpts.readOnlyMode === true,
    });

    try {
      await this.scheduler.enqueue({
        runId,
        kind: adapter.kind,
        affinityKey,
        priority: effectiveRole.queue_priority ?? 0,
        roleKey: effectiveRole.id,
        roleConcurrencyLimit: effectiveRole.max_concurrent_tasks ?? null,
        enqueuedAt: Date.now(),
        timeoutMs: effectiveTimeoutSeconds * 1000,
        execute: async (signal) => {
          await this.lifecycleRunner.executeTaskLifecycle({
            runId,
            role: effectiveRole,
            adapter,
            resolvedWorker,
            request: validated.request,
            workspacePath: validated.workspacePath,
            capability,
            backend,
            timeoutMs: effectiveTimeoutSeconds * 1000,
            tenantId: auditContext.tenantId ?? null,
            ...(dispatchOpts.blackboardContext ? { blackboardContext: dispatchOpts.blackboardContext } : {}),
            ...(dispatchOpts.allowRuntimeDelegation ? { allowRuntimeDelegation: true } : {}),
            ...(dispatchOpts.delegationAllowedSubagents !== undefined
              ? { delegationAllowedSubagents: [...dispatchOpts.delegationAllowedSubagents] }
              : {}),
            ...(dispatchOpts.delegationTargetMode ? { delegationTargetMode: dispatchOpts.delegationTargetMode } : {}),
            ...(dispatchOpts.subagentPolicy ? { subagentPolicy: dispatchOpts.subagentPolicy } : {}),
            signal,
          });
        },
      });
    } catch (err) {
      const code =
        err instanceof QueueBackpressureError ? err.code : 'enqueue_failed';
      this.stateStore.transitionStatus(runId, 'failed', {
        errorCode: code,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      this.scheduler.notifyTerminal(runId, 'failed');
      throw err;
    }

    if (validated.effectiveWaitSeconds > 0) {
      await this.scheduler.waitForTerminal(
        runId,
        () => {
          const cur = this.stateStore.getTask(runId);
          return cur !== null && TERMINAL_TASK_STATUSES.has(cur.status);
        },
        validated.effectiveWaitSeconds * 1000,
      );
    }

    const latest = this.stateStore.getTask(runId);
    if (!latest) throw new Error(`Task ${runId} disappeared`);
    return this.formatTaskView(latest);
  }

  public async dispatchBatch(
    tasks: unknown[],
    batchId?: string,
    dispatchOpts: DispatchRuntimeOptions = {},
  ): Promise<{ batch_id: string; tasks: TaskSummaryView[] }> {
    if (!Array.isArray(tasks) || tasks.length === 0) {
      throw new PolicyViolationError('invalid_request', 'tasks must be a non-empty array');
    }
    const effectiveBatchId =
      batchId ?? `batch_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;

    // Phase 1: Validate, resolve agents/projects, and decide local vs remote routing
    // upfront using per-batch virtual load accounting so `auto` tasks spread cleanly
    // across peers and policy errors fail closed before sending any remote requests.
    const batchRoutingState: BatchRoutingState = {
      virtualLoadByNode: new Map<string, NodeVirtualLoadDelta>(),
    };
    const localEntries: Array<{ index: number; plan: PlannedLocalDispatchItem }> = [];
    const remoteGroups = new Map<string, Array<{ index: number; plan: PlannedRemoteDispatchItem }>>();

    for (let index = 0; index < tasks.length; index++) {
      const raw = tasks[index];
      const item =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? { ...(raw as Record<string, unknown>), batch_id: effectiveBatchId, wait_seconds: 0 }
          : raw;
      const childAuditContext = dispatchOpts.auditContext
        ? {
            ...dispatchOpts.auditContext,
            correlationId: randomUUID(),
            parentRunId: dispatchOpts.auditContext.parentRunId ?? null,
          }
        : undefined;
      const itemOpts: DispatchRuntimeOptions = {
        ...dispatchOpts,
        ...(childAuditContext ? { auditContext: childAuditContext } : {}),
      };
      try {
        const plan = await this.planner.planDispatchItem(item, itemOpts, batchRoutingState);
        if (plan.kind === 'local') {
          localEntries.push({ index, plan });
        } else {
          const group = remoteGroups.get(plan.targetNodeId) ?? [];
          group.push({ index, plan });
          remoteGroups.set(plan.targetNodeId, group);
        }
      } catch (error) {
        this.planner.recordPolicyViolationAudit(error, itemOpts.auditContext);
        throw error;
      }
    }

    // Phase 2: Enqueue local tasks in original order, then fan out remote node groups
    // concurrently (bounded across nodes) and coalesce multi-task groups per node into
    // a single remote `dispatch_batch` call unless capability envelopes require per-task calls.
    const results = new Array<TaskSummaryView>(tasks.length);

    for (const entry of localEntries) {
      try {
        results[entry.index] = await this.executeLocalPlannedDispatch(entry.plan);
      } catch (error) {
        this.planner.recordPolicyViolationAudit(error, entry.plan.auditContext);
        throw error;
      }
    }

    const remoteGroupEntries = Array.from(remoteGroups.entries());
    await runWithBoundedConcurrency(
      remoteGroupEntries,
      MAX_REMOTE_BATCH_NODE_FANOUT,
      async ([nodeId, entries]) => {
        const hasInheritedCapability = entries.some(
          (entry) => entry.plan.inheritedCapabilityRequirements !== undefined,
        );
        if (entries.length > 1 && !hasInheritedCapability) {
          const groupAuditContext: TaskAuditContext = {
            ...entries[0]!.plan.auditContext,
            correlationId: randomUUID(),
          };
          try {
            const remoteBatch = await this.nodeFederation.callRemoteMcpTool<{
              batch_id?: string;
              tasks?: TaskSummaryView[];
            }>(
              nodeId,
              'dispatch_batch',
              {
                batch_id: effectiveBatchId,
                tasks: entries.map((entry) => entry.plan.remotePayload),
              },
              { auditContext: groupAuditContext },
            );
            if (!Array.isArray(remoteBatch?.tasks) || remoteBatch.tasks.length !== entries.length) {
              throw new Error(
                `Remote node '${nodeId}' returned malformed dispatch_batch response (expected ${entries.length} tasks, got ${Array.isArray(remoteBatch?.tasks) ? remoteBatch.tasks.length : 'invalid'})`,
              );
            }
            for (let i = 0; i < entries.length; i++) {
              const entry = entries[i]!;
              results[entry.index] = this.planner.decorateRemoteTaskView(
                nodeId,
                remoteBatch.tasks[i]!,
                entry.plan.agentRouting,
                entry.plan.activeProject,
              );
            }
          } catch (error) {
            this.planner.recordPolicyViolationAudit(error, groupAuditContext);
            throw error;
          }
          return;
        }

        await runWithBoundedConcurrency(
          entries,
          MAX_REMOTE_PER_NODE_TASK_FANOUT,
          async (entry) => {
            try {
              results[entry.index] = await this.planner.dispatchRemotePlannedItem(entry.plan);
            } catch (error) {
              this.planner.recordPolicyViolationAudit(error, entry.plan.auditContext);
              throw error;
            }
          },
        );
      },
    );

    return { batch_id: effectiveBatchId, tasks: results };
  }

  public async waitForTasks(
    runIds: string[],
    mode: 'any' | 'all' = 'all',
    timeoutSeconds = 25,
    auditContext?: Partial<TaskAuditContext>,
  ): Promise<{ completed: boolean; tasks: TaskSummaryView[] }> {
    const localIds: string[] = [];
    const remoteGroups = new Map<string, string[]>();

    for (const id of runIds) {
      const fed = parseFederatedRunId(id);
      if (fed) {
        const list = remoteGroups.get(fed.nodeId) ?? [];
        list.push(fed.remoteRunId);
        remoteGroups.set(fed.nodeId, list);
      } else {
        localIds.push(id);
      }
    }

    const clampedSec = Math.min(Math.max(timeoutSeconds, 0), this.config.dispatcher.maxWaitSeconds);
    const clampedMs = clampedSec * 1000;

    // Fast path: purely local run_ids
    if (remoteGroups.size === 0) {
      const completed = await this.scheduler.waitForMultiple(
        localIds,
        mode,
        (id) => this.stateStore.getTask(id)?.status ?? null,
        clampedMs,
      );
      const tasks = localIds
        .map((id) => this.stateStore.getTask(id))
        .filter((t): t is TaskRecord => t !== null)
        .map((t) => this.formatTaskView(t));
      return { completed, tasks };
    }

    // Federated wait across local + remote compute nodes
    const waits: Array<Promise<{ completed: boolean; tasks: TaskSummaryView[] }>> = [];
    if (localIds.length > 0) {
      waits.push(
        this.scheduler
          .waitForMultiple(
            localIds,
            mode,
            (id) => this.stateStore.getTask(id)?.status ?? null,
            clampedMs,
          )
          .then((completed) => ({
            completed,
            tasks: localIds
              .map((id) => this.stateStore.getTask(id))
              .filter((t): t is TaskRecord => t !== null)
              .map((t) => this.formatTaskView(t)),
          })),
      );
    }

    for (const [nodeId, remoteRunIds] of remoteGroups.entries()) {
      waits.push(
        this.nodeFederation
          .callRemoteMcpTool<{ completed: boolean; tasks: TaskSummaryView[] }>(
            nodeId,
            'wait_for_tasks',
            {
              run_ids: remoteRunIds,
              mode,
              timeout_seconds: clampedSec,
            },
            { timeoutMs: Math.max(clampedMs + 10000, 15000), auditContext },
          )
          .then((res) => ({
            completed: Boolean(res.completed),
            tasks: (res.tasks ?? []).map((t) => ({
              ...t,
              run_id: encodeFederatedRunId(nodeId, t.run_id),
              node_id: nodeId,
            })),
          })),
      );
    }

    const settled = await Promise.all(waits);
    const allTasks = settled.flatMap((s) => s.tasks);
    const completed =
      mode === 'any'
        ? settled.some((s) => s.completed)
        : settled.every((s) => s.completed);
    return { completed, tasks: allTasks };
  }

  public async cancelTask(
    runId: string,
    auditContext?: Partial<TaskAuditContext>,
  ): Promise<TaskSummaryView | null> {
    const fed = parseFederatedRunId(runId);
    if (fed) {
      const remoteView = await this.nodeFederation.callRemoteMcpTool<TaskSummaryView>(
        fed.nodeId,
        'cancel_task',
        { run_id: fed.remoteRunId },
        { auditContext },
      );
      return {
        ...remoteView,
        run_id: encodeFederatedRunId(fed.nodeId, remoteView.run_id),
        node_id: fed.nodeId,
      };
    }

    const existing = this.stateStore.getTask(runId);
    if (!existing) return null;
    if (TERMINAL_TASK_STATUSES.has(existing.status)) {
      return this.formatTaskView(existing);
    }

    const pendingRetry = this.retryTimers.get(runId);
    if (pendingRetry) {
      clearTimeout(pendingRetry);
      this.retryTimers.delete(runId);
    }

    const action = this.scheduler.cancel(runId);
    if (existing.pgid && existing.pgid > 1) {
      try {
        process.kill(-existing.pgid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
    if (action === 'dequeued' || action === 'not_active') {
      if (existing.worktreePath) {
        await this.platform.workspace.cleanupStaleWorktree(
          existing.worktreePath,
          existing.sourceWorkspace,
        );
      }
      this.stateStore.transitionStatus(runId, 'cancelled', {
        pid: null,
        pgid: null,
        worktreePath: null,
        errorCode: 'cancelled_by_user',
        errorMessage: 'Task cancelled before completion',
      });
      this.scheduler.notifyTerminal(runId, 'cancelled');
    } else {
      // Wait briefly for aborted execution handler to transition state cleanly
      await this.scheduler.waitForTerminal(
        runId,
        () => {
          const cur = this.stateStore.getTask(runId);
          return cur !== null && TERMINAL_TASK_STATUSES.has(cur.status);
        },
        2000,
      );
      const after = this.stateStore.getTask(runId);
      if (after && !TERMINAL_TASK_STATUSES.has(after.status)) {
        this.stateStore.transitionStatus(runId, 'cancelled', {
          pid: null,
          pgid: null,
          errorCode: 'cancelled_by_user',
          errorMessage: 'Task cancelled while running',
        });
        this.scheduler.notifyTerminal(runId, 'cancelled');
      }
    }

    const updated = this.stateStore.getTask(runId);
    return updated ? this.formatTaskView(updated) : null;
  }

  public async getArtifact(
    runId: string,
    artifactName: string,
    offset = 0,
    maxBytes?: number,
    auditContext?: Partial<TaskAuditContext>,
  ): Promise<ArtifactChunk> {
    const fed = parseFederatedRunId(runId);
    if (fed) {
      return this.nodeFederation.callRemoteMcpTool<ArtifactChunk>(
        fed.nodeId,
        'get_artifact',
        {
          run_id: fed.remoteRunId,
          name: artifactName,
          offset,
          ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
        },
        { auditContext },
      );
    }

    const task = this.stateStore.getTask(runId);
    if (!task) {
      throw new Error(`Unknown run_id: ${runId}`);
    }
    const effectiveMax = Math.min(
      Math.max(maxBytes ?? this.config.dispatcher.artifactDefaultChunkBytes, 512),
      this.config.dispatcher.artifactMaxChunkBytes,
    );
    return this.stateStore.readArtifactChunk(runId, artifactName, offset, effectiveMax);
  }
}
