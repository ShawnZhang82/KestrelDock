import { getEffectiveDelegationConfig } from './agent-effective-config.js';
import { execFile } from 'node:child_process';
import { buildWorkerLogCallback } from './worker-log.js';
import { appendRotatingLog } from './log-manager.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createDefaultAdapters } from '../adapters/index.js';
import { GenericAgentAdapter } from '../adapters/generic-agent.js';
import { PiWorkerAdapter } from '../adapters/pi-worker.js';
import { runDeterministicTool } from '../adapters/tool-worker.js';
import { createPlatformProvider } from '../platforms/index.js';
import { loadConfig, type LoadConfigOptions, type LoadedConfig } from './config.js';
import { UserBackendStore, normalizeBackendForRuntime, type SaveBackendInput } from './backend-store.js';
import { AgentRegistry, type AgentRegistryEntry } from './agent-registry.js';
import { buildEphemeralAgentEntry } from './subagent-instance.js';
import { SubagentProposalService } from './subagent-proposal-service.js';
import { ChatSessionSyncService } from './chat-session-sync.js';
import {
  AgentScheduleService,
  type AgentScheduleView,
  type CreateAgentScheduleInput,
  type TriggerScheduleOptions,
  type UpdateAgentScheduleInput,
} from './agent-scheduler.js';
import { AgentTeamService } from './agent-team-service.js';
import { buildDeclaredAgentCapabilityProfile, type AgentCapabilityProfile } from './agent-capability-profile.js';
import {
  AgentRoutingRequirementsSchema,
  planAgentRoute as buildAgentRoutePlan,
  type AgentRoutePlan,
} from './agent-routing.js';
import {
  AgentQualityReportOptionsSchema,
  buildAgentQualityReport,
  type AgentQualityReport,
} from './agent-quality-metrics.js';
import {
  AgentWorkflowSpecSchema,
  initialAgentWorkflowResult,
  parseAgentWorkflowResult,
  validateAgentWorkflowGraph,
  type AgentWorkflowExecutionResult,
  type AgentWorkflowNodeResult,
  type AgentWorkflowNodeSpec,
  type AgentWorkflowSpec,
} from './agent-workflow.js';
import { configureDefaultLogRotation } from './log-manager.js';
import { redactSensitiveJson, redactSensitiveText } from './secret-hygiene.js';
import { LifecycleManager } from './lifecycle-manager.js';
import { buildOpsReleaseDryRun, createOpsServiceHost } from './ops-host-adapter.js';
import { buildOpsToolRuntime } from './ops-tool-runtime.js';
import { buildOpsQueryRuntimeHook } from './ops-query-runtime.js';
import type { OpsQueryRuntimeHook, OpsToolRuntime, OpsToolRuntimeContext } from './ops-types.js';
import { loadOpsHubConfig } from './ops-hub-config.js';
import type { OpsServiceHost } from './ops-fleet-service.js';
import {
  SessionDeletionService,
  type SessionDeletionMode,
  type SessionDeletionPreview,
  type SessionDeletionResult,
} from './session-deletion-service.js';
import { collectNodeResourceProfile } from './resource-profile.js';
import { classifyTaskFailure, computeRetryBackoffMs } from './task-recovery.js';
import { buildNodeWorkerHealthProfile } from './worker-health.js';
import { ToolReadinessProber } from './tool-readiness-prober.js';
import type { NodeWorkerRouteCandidateEvidence, RoleWorkerRoutePreference, SelectedRoleWorker } from './worker-candidates.js';
import { getRoleAllowedWorkers, getRoleDefaultWorkerRef, parseWorkerRef } from './worker-registry.js';
import { buildNodeCapabilitySnapshotFromSources } from './node-capability-sources.js';
import { applyAgentModelOverride } from './agent-model-override.js';
import { buildLocalFederationAgentDirectory, type LocalFederationAgentDirectoryV1 } from './federation-agent-directory.js';
import { FederationAgentDirectoryCache } from './federation-agent-directory-cache.js';
import { probeLocalRuntimeDependencies } from './node-capability-probes.js';
import { NODE_CAPABILITY_PROBE_VERSION, type NodeCapabilitySnapshotV1 } from './node-capabilities.js';
import { matchNodeCapabilityCandidates as buildNodeCapabilityMatchResult } from './node-capability-matching.js';
import { evaluateNodeCapabilityHardRequirements, mergeNodeCapabilityRequirementSetsV1, validateNodeCapabilityRequirementSetV1, type NodeCapabilityRequirementSetV1 } from './node-capability-requirements.js';
import {
  buildNodeCapabilitySnapshotQueryResult,
  DEFAULT_FEDERATED_CAPABILITY_NODE_LIMIT,
  FEDERATED_CAPABILITY_PROBE_CONCURRENCY,
  MAX_FEDERATED_CAPABILITY_NODE_LIMIT,
  type FederatedNodeCapabilitySnapshotListV1,
  type NodeCapabilitySnapshotQueryV1,
} from './node-capability-query.js';
import { buildDiagnosticBundle, type DiagnosticBundleV1 } from './diagnostics.js';
import { detectDeviceInfo } from './device-identity.js';
import { DeploymentCore } from './deployment-core.js';
import {
  DefaultDeploymentSecretResolver,
  FederationKdkAgentDeploymentChannel,
  SubprocessSshDeploymentDriver,
} from './deployment-drivers.js';
import {
  DeploymentProfileStore,
  resolveDeploymentInstallRoot,
  type DeploymentProfileV1,
} from './deployment-profile.js';
import { DeploymentLockManager, DeploymentRolloutController, type RolloutExecutionReport, type RolloutNodeReport } from './deployment-rollout.js';
import {
  KdkAgentDeploymentTransportProvider,
  resolveTrustedDeploymentTransportBinding,
  selectDeploymentTransportProvider,
  SshDeploymentTransportProvider,
  type DeploymentTransportProvider,
} from './deployment-transport.js';
import { McpClientPool, type McpServerStatusView } from './mcp-client-pool.js';
import {
  encodeFederatedRunId,
  NodeFederationManager,
  parseFederatedRunId,
  type NodeProbeResult,
  type NodeVirtualLoadDelta,
} from './node-federation.js';
import { GatewayAuthStore } from './remote-server.js';
import {
  createReleaseDownloadGrant,
  releaseDownloadPath,
} from './release-download-grant.js';
import { WorkerRegistry, type ExternalWorkerStatusView, type SaveWorkerInput } from './worker-registry.js';
import {
  buildFleetHealthVerification,
  buildFleetSyncPlan,
  buildHubFleetContextView,
  type FleetHealthVerificationReport,
  type FleetSyncPlan,
  type HubFleetContextView,
} from './fleet-ops.js';
import {
  ReleaseUpgradeManager,
  type GitHubReleaseCheckResult,
  type UpgradeJobStatus,
  type UpgradePlanPreview,
  type UpgradeTargetPlatform,
} from './release-updater.js';
import { getRuntimeEditionProfile } from './edition-profile.js';
import {
  captureProcessMemorySnapshot,
  cleanupStaleSandboxTempDirs,
  type ProcessMemorySnapshot,
  type SandboxHygieneReport,
} from './runtime-hygiene.js';
import {
  createStateBackup,
  restoreStateBackup,
  verifyStateBackup,
  type BackupManifestV1,
  type BackupRestoreResult,
  type BackupVerificationResult,
} from './backup-manager.js';
import {
  WorkflowPlatformCoordinator,
  type WorkflowCatalogSummaryView,
  type WorkflowRunStartOptions,
} from './workflow-coordinator.js';
import type {
  WorkflowPlatformHook,
} from './workflow-platform-hook.js';
import type {
  AgentExecutionCheckpointRecord,
  AgentPlanStepRecord,
  AgentRuntimeSessionHook,
  AssembledContextSummary,
  DelegationArtifactRefInput,
  DelegationCandidateInput,
  DelegationPolicyInput,
  DeterministicValidatorInput,
  EvaluatorAgentVerdictInput,
  ExecutionErrorCategoryCode,
  ExecutionFabricHook,
  ExecutionFailureSignalInput,
  PersistedAgentLocalPlanRecord,
  PersistedRecoveryPlanRecord,
  PersistedTaskContractRecord,
  PersistedVerificationResultRecord,
  RecoveryPolicyInput,
  ScopedContextEntryRecord,
} from './execution-fabric-hook.js';
import {
  assertDataPolicyCompliance,
  assertNoForbiddenOverrides,
  assertToolPermission,
  assertWorkspaceAllowed,
  PolicyViolationError,
  validateDispatchRequest,
} from './policy.js';
import { deriveTenantIdFromPrincipal, isValidTenantId, getTenantFilterForPrincipal } from './tenant-scope.js';
import { runPostPipeline, type PostPipelineOutcome } from './post-pipeline.js';
import { buildFrozenPrefixPrompt } from './prefix.js';
import { ProjectManager } from './project-manager.js';
import { RoleRegistry } from './registry.js';
import { RoleManager } from './role-manager.js';
import { QueueBackpressureError, TaskScheduler } from './scheduler.js';
import { getMetricDefinitionList, nodeResourceProfileToSamples, validateMetricSample, validateMetricSampleQuery } from './metrics.js';
import {
  extractMentionedDiffPaths,
  ResultSchemaValidator,
  validateWorkspaceGroundedPaths,
} from './schema-validator.js';
import { StateStore, type ArtifactChunk, type ListTasksFilter, type SessionRecord } from './state-store.js';
import { isBackendUnavailableError, runZeroModelFallback } from './zero-model-fallback.js';
import { KESTRELDOCK_VERSION } from './version.js';
import type {
  ApprovalStatus,
  AgentWorkflowRecord,
  ArtifactEntry,
  BackendHealth,
  CapabilityBinding,
  DispatchRequest,
  ExternalWorkerConfig,
  InferenceBackend,
  NodeDeviceInfo,
  NodeResourceProfile,
  NodeStorageCapacity,
  NodeWorkerHealthProfile,
  PlatformProvider,
  PreparedWorkspace,
  ProjectRecord,
  ResolvedWorkerSelection,
  RoleDefinition,
  RunAuditRecord,
  TaskAuditContext,
  TaskExecutionMode,
  TaskFulfillment,
  TaskInitiator,
  TaskMetrics,
  TaskRecord,
  TaskStatus,
  WorkerAdapter,
  WorkerAdapterName,
  WorkerExecutionContext,
  WorkMode,
} from './types.js';
import { TERMINAL_TASK_STATUSES } from './types.js';

import {
  AgentOperationsService,
  type AgentCatalogEntryView,
  type AgentRunDetailView,
  type AgentRunSummaryView,
} from './dispatcher/agent-operations-service.js';
import { AgentWorkflowRunner } from './dispatcher/agent-workflow-runner.js';
import { FleetDeploymentService } from './dispatcher/fleet-deployment-service.js';
import {
  WorktreeApprovalService,
  type PatchPreview,
} from './dispatcher/worktree-approval-service.js';
import { ExecutionFabricService } from './dispatcher/execution-fabric-service.js';
import { ObservabilityService } from './dispatcher/observability-service.js';
import {
  TaskExecutionEngine,
  type DispatchRuntimeOptions,
  type TaskSummaryView,
} from './dispatcher/task-execution-engine.js';

export type {
  AgentCatalogEntryView,
  AgentRunDetailView,
  AgentRunSummaryView,
  DispatchRuntimeOptions,
  PatchPreview,
  TaskSummaryView,
};
export interface DispatcherOverrides {
  config?: LoadedConfig;
  registry?: RoleRegistry;
  stateStore?: StateStore;
  platform?: PlatformProvider;
  backends?: Map<string, InferenceBackend>;
  backendFactory?: (configs: Record<string, import('./types.js').BackendConfig>) => Map<string, InferenceBackend>;
  backendRouter?: import('./types.js').BackendRouterHook;
  modelProber?: import('./types.js').ModelProberHook;
  toolReadinessProber?: ToolReadinessProber;
  loopbackProxy?: import('./types.js').LoopbackModelProxyHook;
  adapters?: Map<WorkerAdapterName, WorkerAdapter>;
  mcpPool?: McpClientPool;
  workerRegistry?: WorkerRegistry;
  nodeFederation?: NodeFederationManager;
  projectManager?: ProjectManager;
  deploymentProviders?: readonly DeploymentTransportProvider[];
  executionFabric?: ExecutionFabricHook;
  workflowPlatform?: WorkflowPlatformHook;
  releaseFetchImpl?: typeof globalThis.fetch;
  githubRepo?: string;
}

export class KestrelDockDispatcher {
  public readonly config: LoadedConfig;
  public registry: RoleRegistry;
  public readonly agentRegistry: AgentRegistry;
  public readonly federationAgentDirectoryCache: FederationAgentDirectoryCache;
  public readonly roleManager: RoleManager;
  public readonly mcpPool: McpClientPool;
  public readonly workerRegistry: WorkerRegistry;
  public readonly backendStore: UserBackendStore;
  private readonly backendFactory?: (configs: Record<string, import('./types.js').BackendConfig>) => Map<string, InferenceBackend>;
  public readonly backendRouter?: import('./types.js').BackendRouterHook;
  public readonly modelProber?: import('./types.js').ModelProberHook;
  public readonly toolReadinessProber: ToolReadinessProber;
  public readonly loopbackProxy?: import('./types.js').LoopbackModelProxyHook;
  public readonly nodeFederation: NodeFederationManager;
  public readonly releaseUpgrader: ReleaseUpgradeManager;
  public readonly projectManager: ProjectManager;
  public readonly stateStore: StateStore;
  public readonly platform: PlatformProvider;
  public readonly backends: Map<string, InferenceBackend>;
  public readonly adapters: Map<WorkerAdapterName, WorkerAdapter>;
  public readonly scheduler: TaskScheduler;
  private readonly validator: ResultSchemaValidator;
  private readonly deploymentProviders: readonly DeploymentTransportProvider[];
  private _opsServiceHost: import('./ops-fleet-service.js').OpsServiceHost | null = null;
  private readonly executionFabric?: ExecutionFabricHook;
  public readonly workflowCoordinator: WorkflowPlatformCoordinator;
  public readonly agentScheduler: AgentScheduleService;
  public readonly agentTeams: AgentTeamService;
  public readonly subagentProposals: SubagentProposalService;
  public readonly chatSessionSync: ChatSessionSyncService;
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly recordedRemoteTerminalRunIds = new Set<string>();
  private chatCompletionTimer: NodeJS.Timeout | null = null;
  private fleetDeploymentService?: FleetDeploymentService;
  private agentOperationsService?: AgentOperationsService;
  private agentWorkflowRunner?: AgentWorkflowRunner;
  private worktreeApprovalService?: WorktreeApprovalService;
  private executionFabricService?: ExecutionFabricService;
  private observabilityService?: ObservabilityService;
  private taskExecutionEngine?: TaskExecutionEngine;
  private readonly backendHealthStates = new Map<string, boolean>();
  /** P51.1: Process-wide per-agent active cross-node remote call slots (shared across all HTTP/stdio MCP requests). */
  private readonly activeRemoteRunsByAgent = new Map<string, Set<string>>();

  public acquireRemoteAgentSlot(
    agentId: string,
    maxConcurrent: number,
  ): { ok: true; slotToken: string } | { ok: false } {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent <= 0) {
      return { ok: true, slotToken: '' };
    }
    let activeSet = this.activeRemoteRunsByAgent.get(agentId);
    if (!activeSet) {
      activeSet = new Set();
      this.activeRemoteRunsByAgent.set(agentId, activeSet);
    }
    for (const id of Array.from(activeSet)) {
      if (id.startsWith('pending:')) continue;
      const t = this.getTask(id);
      if (!t || ['succeeded', 'failed', 'cancelled', 'timed_out'].includes(t.status)) {
        activeSet.delete(id);
      }
    }
    if (activeSet.size >= maxConcurrent) {
      return { ok: false };
    }
    const slotToken = `pending:${randomUUID()}`;
    activeSet.add(slotToken);
    return { ok: true, slotToken };
  }

  public commitRemoteAgentSlot(
    agentId: string,
    slotToken: string,
    runId?: string | null,
    status?: string | null,
  ): void {
    const activeSet = this.activeRemoteRunsByAgent.get(agentId);
    if (!activeSet) return;
    if (slotToken) activeSet.delete(slotToken);
    if (runId && !['succeeded', 'failed', 'cancelled', 'timed_out'].includes(status ?? '')) {
      activeSet.add(runId);
    }
    if (activeSet.size === 0) {
      this.activeRemoteRunsByAgent.delete(agentId);
    }
  }

  private getFleetDeploymentService(): FleetDeploymentService {
    if (!this.fleetDeploymentService) {
      this.fleetDeploymentService = new FleetDeploymentService({
        config: this.config,
        deploymentProviders: this.deploymentProviders,
        nodeFederation: this.nodeFederation,
        getStatus: (opts) => this.getStatus(opts),
      });
    }
    return this.fleetDeploymentService;
  }

  private getAgentOperationsService(): AgentOperationsService {
    if (!this.agentOperationsService) {
      this.agentOperationsService = new AgentOperationsService({
        config: this.config,
        stateStore: this.stateStore,
        getRegistry: () => this.registry,
        agentRegistry: this.agentRegistry,
        getBackends: () => this.backends,
        mcpPool: this.mcpPool,
        workerRegistry: this.workerRegistry,
        formatTaskView: (task) => this.formatTaskView(task),
      });
    }
    return this.agentOperationsService;
  }

  private getAgentWorkflowRunner(): AgentWorkflowRunner {
    if (!this.agentWorkflowRunner) {
      this.agentWorkflowRunner = new AgentWorkflowRunner({
        stateStore: this.stateStore,
        nodeFederation: this.nodeFederation,
        dispatchTask: (req, opts) => this.dispatchTask(req, opts),
        cancelTask: (runId, audit) => this.cancelTask(runId, audit),
        waitForTasks: (runIds, mode, timeoutSeconds) => this.waitForTasks(runIds, mode, timeoutSeconds),
      });
    }
    return this.agentWorkflowRunner;
  }

  private getWorktreeApprovalService(): WorktreeApprovalService {
    if (!this.worktreeApprovalService) {
      this.worktreeApprovalService = new WorktreeApprovalService({
        stateStore: this.stateStore,
        platform: this.platform,
        dispatchTask: (req, opts) => this.dispatchTask(req, opts),
        formatTaskView: (task) => this.formatTaskView(task),
      });
    }
    return this.worktreeApprovalService;
  }

  private getExecutionFabricService(): ExecutionFabricService {
    if (!this.executionFabricService) {
      this.executionFabricService = new ExecutionFabricService({
        stateStore: this.stateStore,
        getRegistry: () => this.registry,
        agentRegistry: this.agentRegistry,
        nodeFederation: this.nodeFederation,
        executionFabric: this.executionFabric,
        dispatchTask: (req, opts) => this.dispatchTask(req, opts),
        formatTaskView: (task) => this.formatTaskView(task),
      });
    }
    return this.executionFabricService;
  }

  private getObservabilityService(): ObservabilityService {
    if (!this.observabilityService) {
      this.observabilityService = new ObservabilityService({
        config: this.config,
        stateStore: this.stateStore,
        getRegistry: () => this.registry,
        getBackends: () => this.backends,
        backendRouter: this.backendRouter,
        adapters: this.adapters,
        mcpPool: this.mcpPool,
        workerRegistry: this.workerRegistry,
        toolReadinessProber: this.toolReadinessProber,
        nodeFederation: this.nodeFederation,
        projectManager: this.projectManager,
        scheduler: this.scheduler,
        getRecoveredRunIds: () => this.recoveredRunIds,
        backendHealthStates: this.backendHealthStates,
      });
    }
    return this.observabilityService;
  }

  private getTaskExecutionEngine(): TaskExecutionEngine {
    if (!this.taskExecutionEngine) {
      this.taskExecutionEngine = new TaskExecutionEngine({
        config: this.config,
        stateStore: this.stateStore,
        getRegistry: () => this.registry,
        agentRegistry: this.agentRegistry,
        getBackends: () => this.backends,
        backendRouter: this.backendRouter,
        loopbackProxy: this.loopbackProxy,
        adapters: this.adapters,
        mcpPool: this.mcpPool,
        workerRegistry: this.workerRegistry,
        toolReadinessProber: this.toolReadinessProber,
        nodeFederation: this.nodeFederation,
        projectManager: this.projectManager,
        platform: this.platform,
        scheduler: this.scheduler,
        validator: this.validator,
        deploymentProviders: this.deploymentProviders,
        executionFabric: this.executionFabric,
        retryTimers: this.retryTimers,
        isClosed: () => this.closed,
        assembleTaskContext: (...args) => this.assembleTaskContext(...args),
        delegateChildTask: (...args) => this.getExecutionFabricService().delegateChildTask(...args),
        ensureChatThreadSession: (chatThreadId, tenantId) => this.chatSessionSync.ensureBoundSession(chatThreadId, tenantId ?? undefined),
        dispatchChildTaskFn: (request, opts) => this.dispatchTask(request, opts),
        invokeWorkflowForAgent: (params) => this.invokeWorkflowForAgent(params),
        getWorkflowRunSummaryForAgent: (params) => this.getWorkflowRunSummaryForAgent(params),
        planAgentRoute: (...args) => this.planAgentRoute(...args),
        queryNodeCapabilitySnapshot: (...args) => this.queryNodeCapabilitySnapshot(...args),
        opsRuntimeFactory: (context) => this.buildOpsToolRuntimeForContext(context),
        opsQueryFactory: (context) => this.buildOpsQueryHook(context),
      });
    }
    return this.taskExecutionEngine;
  }
  private recoveredRunIds: string[] = [];
  private pidFilePath: string | null = null;
  private pidExitHandler: (() => void) | null = null;
  private closed = false;

  constructor(options: LoadConfigOptions = {}, overrides: DispatcherOverrides = {}) {
    this.config = overrides.config ?? loadConfig(options);
    if (this.config.lifecycle?.worker_logs) {
      configureDefaultLogRotation({
        maxFileBytes: Math.round(this.config.lifecycle.worker_logs.max_file_mb * 1024 * 1024),
        rotateCount: this.config.lifecycle.worker_logs.rotate_count,
      });
    }
    this.roleManager = new RoleManager(this.config);
    this.mcpPool = overrides.mcpPool ?? new McpClientPool(this.config.paths.mcpServersFile);
    this.workerRegistry =
      overrides.workerRegistry ?? new WorkerRegistry(this.config.paths.workersFile);
    const gatewayAuthStore = new GatewayAuthStore(this.config.paths.gatewayFile);
    const releaseDownloadCfg = gatewayAuthStore.peekReleaseDownloadConfig();
    this.nodeFederation =
      overrides.nodeFederation ??
      new NodeFederationManager(this.config.paths.nodesFile, {
        localNodeId: gatewayAuthStore.peekNodeId(),
      });
    this.releaseUpgrader = new ReleaseUpgradeManager({
      projectRoot: this.config.projectRoot,
      nodesFilePath: this.config.paths.nodesFile,
      userDataDir: this.config.paths.userDataDir,
      listRegisteredNodes: () => this.nodeFederation.listNodes(),
      probeAllNodes: (opts) => this.nodeFederation.probeAllNodes(opts),
      createBackup: (outDir) => this.createBackup(outDir),
      releaseDownloadOrigin: releaseDownloadCfg.baseUrl ?? null,
      releaseDownloadConfigSource: releaseDownloadCfg.source,
      requireHubCache: releaseDownloadCfg.requireHubCache,
      ...(releaseDownloadCfg.baseUrl ? {
        createHubDownloadUrl: (params: {
          nodeId: string;
          releaseId: string;
          artifactName: string;
          sha256: string;
        }): string => {
          const node = this.nodeFederation.getNode(params.nodeId);
          if (!node?.enabled || node.deployment_transport?.provider !== 'kdk_agent') {
            throw new Error(`Hub Release download target '${params.nodeId}' is not an enabled KDK Agent node.`);
          }
          const downloadOrigin = releaseDownloadCfg.baseUrl!;
          const credential = gatewayAuthStore.getEffectiveMasterToken();
          const grant = createReleaseDownloadGrant({
            nodeId: params.nodeId,
            releaseId: params.releaseId,
            artifactName: params.artifactName,
            sha256: params.sha256,
            downloadOrigin,
          }, credential);
          return `${downloadOrigin}${releaseDownloadPath(grant)}`;
        },
      } : {}),
      upgradeNodeViaFederation: (params) => this.upgradeRemoteNodeViaDeploymentCore({
        nodeId: params.nodeId,
        targetTag: params.targetTag,
        targetVersion: params.targetVersion,
        platform: params.platform,
        arch: params.arch,
        artifactRef: params.tarballUrl,
        expectedSha256: params.expectedSha256,
        expectedCommit: params.expectedCommit ?? '',
        allowDowngrade: params.allowDowngrade,
      }),
      upgradeNodeViaDeploymentCore: (params) => this.upgradeRemoteNodeViaDeploymentCore(params),
      executeRolloutViaDeploymentCore: (params) => this.executeFleetRolloutViaDeploymentCore(params),
      canUseDeploymentCoreForSsh: (nodeId) => this.canUseDeploymentCoreForSsh(nodeId),
      fetchImpl: overrides.releaseFetchImpl,
      githubRepo: overrides.githubRepo,
      isHubNode: (() => {
        let hubNodeId = process.env['KESTRELDOCK_HUB_NODE_ID']?.trim() || '';
        if (!hubNodeId) {
          try {
            hubNodeId = loadOpsHubConfig(this.config.paths.userDataDir)?.hub_node_id ?? '';
          } catch {
            hubNodeId = '';
          }
        }
        return this.nodeFederation.localNodeId === (hubNodeId || 'kdk-hub');
      })(),
    });
    this.projectManager =
      overrides.projectManager ??
      new ProjectManager(this.config.paths.projectsFile, this.config.paths.projectsDir, {
        localNodeId: this.nodeFederation.localNodeId,
      });
    this.registry =
      overrides.registry ??
      RoleRegistry.load(this.config.projectRoot, this.config.paths.rolesRegistry, {
        userRolesDir: this.config.paths.userRolesDir,
        cloudRolePolicy: this.config.cloudRolePolicy,
      });
    this.agentRegistry = new AgentRegistry(
      this.registry,
      process.env['KESTRELDOCK_AGENTS_FILE'] ?? path.join(this.config.paths.userDataDir, 'agents.yaml'),
      {
        validateMcpBindings: (subjectId, dataPolicy, bindings) =>
          this.mcpPool.assertRoleBindingsAllowed({
            id: subjectId,
            data_policy: dataPolicy,
            mcp_tools: bindings,
          } as import('./types.js').RoleDefinition),
      },
    );
    this.federationAgentDirectoryCache = new FederationAgentDirectoryCache({
      federation: this.nodeFederation,
      cacheFilePath: path.join(this.config.paths.userDataDir, 'federation-agent-directory-cache.json'),
    });
    this.stateStore =
      overrides.stateStore ??
      new StateStore(this.config.paths.sqliteDb, this.config.paths.runsDir, {
        outputsDir: this.config.paths.outputsDir,
        conversationsDir: this.config.paths.conversationsDir,
        nodeId: this.nodeFederation.localNodeId,
        eventMirrorMaxFileBytes: Math.round(this.config.lifecycle.events.max_file_mb * 1024 * 1024),
        eventMirrorRotateCount: this.config.lifecycle.events.rotate_count,
        eventMirrorCompress: this.config.lifecycle.events.compress,
        metricSampleRetentionDays: this.config.lifecycle.metrics.retention_days,
        metricSampleMaxSamples: this.config.lifecycle.metrics.max_samples,
        metricGaugeSampleIntervalMs: this.config.lifecycle.metrics.gauge_sample_interval_seconds * 1000,
      });
    this.agentRegistry.setEphemeralAgentResolver((id) => {
      if (!id.startsWith('sa_')) return undefined;
      const record = this.stateStore.getSubagentInstance(id);
      if (!record) return undefined;
      return buildEphemeralAgentEntry({ instance: record, roleRegistry: this.registry });
    });
    this.nodeFederation.setOperationsEventSink((event) => {
      try { this.stateStore.recordOperationsEvent(event); } catch { /* observability must not alter federation behavior */ }
    });
    // P56.5 + BUG-120: Emit platform-scoped event-driven schedule notifications (tenantId=null).
    this.nodeFederation.qualityLedger.setOnCircuitOpened((info) => {
      void this.emitScheduleEvent(
        'node.circuit_opened',
        {
          nodeId: info.nodeId,
          roleKey: info.roleKey,
          consecutiveFailures: info.consecutiveFailures,
          circuitOpenUntil: new Date(info.circuitOpenUntilMs).toISOString(),
        },
        null,
      ).catch(() => {});
    });
    this.platform = overrides.platform ?? createPlatformProvider(this.config);
    this.toolReadinessProber =
      overrides.toolReadinessProber ??
      new ToolReadinessProber({
        sandbox: this.platform.sandbox,
        getAllowedWorkspaces: () => this.config.security.allowedWorkspaces ?? [],
      });
    this.backendFactory = overrides.backendFactory;
    this.backendStore = new UserBackendStore({
      configPath: this.config.paths.backendsFile ?? path.join(this.config.paths.userDataDir, 'backends.yaml'),
      baseProfileBackends: this.config.baseProfileBackends ?? this.config.backends,
      baseProfileBindings: this.config.baseProfileCapabilityBindings ?? this.config.capabilityBindings,
    });
    this.backends = overrides.backends ?? new Map<string, InferenceBackend>();
    this.backendRouter = overrides.backendRouter;
    this.modelProber = overrides.modelProber;
    this.loopbackProxy = overrides.loopbackProxy;
    this.syncBackendRouterState();
    this.adapters =
      overrides.adapters ??
      createDefaultAdapters(this.stateStore, {
        gracefulKillMs: this.config.dispatcher.gracefulKillTimeoutMs,
        workerRegistry: this.workerRegistry,
        customToolsDir: this.config.paths.customToolsDir,
        shellPolicy: {
          trustMode: this.config.security.trustMode,
          extraAllowPatterns: this.config.security.shellExtraAllowPatterns,
          extraDenyPatterns: this.config.security.shellExtraDenyPatterns,
        },
      });
    this.validator = new ResultSchemaValidator();
    this.deploymentProviders = overrides.deploymentProviders ?? [
      new KdkAgentDeploymentTransportProvider(
        new FederationKdkAgentDeploymentChannel({
          resolveEndpoint: (controlChannelId, nodeId) =>
            this.nodeFederation.resolveKdkAgentDeploymentEndpoint(controlChannelId, nodeId),
        }),
      ),
      ...(process.env['KESTRELDOCK_ENABLE_SSH_DEPLOY'] === '1'
        ? [new SshDeploymentTransportProvider(new SubprocessSshDeploymentDriver(), new DefaultDeploymentSecretResolver())]
        : []),
    ];
    this.executionFabric = overrides.executionFabric;
    this.workflowCoordinator = new WorkflowPlatformCoordinator({
      stateStore: this.stateStore,
      roleRegistry: this.registry,
      agentRegistry: this.agentRegistry,
      nodeFederation: this.nodeFederation,
      ensureChatThreadSession: (chatThreadId, tenantId) => this.chatSessionSync.ensureBoundSession(chatThreadId, tenantId ?? undefined),
      onWorkflowRunFinished: (info) => {
        void this.emitScheduleEvent(
          `workflow.${info.status}`,
          {
            runId: info.runId,
            workflowId: info.workflowId,
            status: info.status,
            errorCode: info.errorCode ?? null,
          },
          info.tenantId ?? null,
        ).catch(() => {});
      },
      capabilityBindings: this.config.capabilityBindings,
      allowedWorkspaces:
        (this.config.security.allowedWorkspaces?.length ?? 0) > 0
          ? Array.from(new Set([
              ...this.config.security.allowedWorkspaces,
              this.config.paths.workspacesDir,
              this.config.paths.projectsDir,
              this.config.paths.outputsDir,
            ]))
          : undefined,
      workflowPlatform: overrides.workflowPlatform,
      customToolsDir: this.config.paths.customToolsDir,
      collectPlacementCandidates: async () => {
        const localNodeId = this.nodeFederation.localNodeId;
        const candidates: Array<{ nodeId: string; snapshot?: unknown; unavailableReasonCode?: string }> = [];
        const nodePoolsByNodeId: Record<string, string[]> = {
          [localNodeId]: ['local', 'default'],
        };
        try {
          const local = await this.queryNodeCapabilitySnapshot();
          candidates.push(
            local.snapshot
              ? { nodeId: localNodeId, snapshot: local.snapshot }
              : { nodeId: localNodeId, unavailableReasonCode: local.reasonCode ?? 'local_snapshot_unavailable' },
          );
        } catch {
          candidates.push({ nodeId: localNodeId, unavailableReasonCode: 'local_snapshot_unavailable' });
        }
        const peers = await this.listFederatedNodeCapabilitySnapshots();
        const configuredById = new Map(this.nodeFederation.listNodes().map((n) => [n.id, n]));
        for (const peer of peers.items) {
          const cfg = configuredById.get(peer.sourceNodeId);
          nodePoolsByNodeId[peer.sourceNodeId] = cfg ? [...cfg.tags] : [];
          const safeReason =
            typeof peer.reasonCode === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(peer.reasonCode)
              ? peer.reasonCode
              : 'snapshot_unavailable';
          candidates.push(
            peer.snapshot
              ? { nodeId: peer.sourceNodeId, snapshot: peer.snapshot }
              : { nodeId: peer.sourceNodeId, unavailableReasonCode: safeReason },
          );
        }
        return { candidates, nodePoolsByNodeId };
      },
      dispatchTask: (rawRequest, opts) => this.dispatchTask(rawRequest, opts),
      getTaskAsync: (runId, auditContext) => this.getTaskAsync(runId, auditContext),
      cancelTask: (runId) => this.cancelTask(runId),
      runTeamTask: (teamId, opts) => this.agentTeams.runTeamTask(teamId, opts),
      defaultWorkspace: () =>
        this.config.security.allowedWorkspaces.find((dir) => fs.existsSync(dir))
        ?? this.config.security.allowedWorkspaces[0]
        ?? process.cwd(),
    });
    this.agentScheduler = new AgentScheduleService({
      stateStore: this.stateStore,
      dispatchTask: (rawRequest, opts) => this.dispatchTask(rawRequest, opts),
      getTaskAsync: (runId, auditContext) => this.getTaskAsync(runId, auditContext),
      cancelTask: (runId) => this.cancelTask(runId),
      startWorkflowRun: (workflowId, opts) => this.startWorkflowRun(workflowId, opts),
      getWorkflowRun: (runId, tenantId) => this.getWorkflowRun(runId, tenantId),
      waitForWorkflowRun: (runId, timeoutSeconds, tenantId) =>
        this.waitForWorkflowRun(runId, timeoutSeconds, tenantId),
      cancelWorkflowRun: (runId, _reason, tenantId) =>
        this.cancelWorkflowRun(runId, tenantId),
      resolveAgentTarget: (targetId) => {
        const entry = this.agentRegistry.getAgent(targetId);
        if (entry) {
          const dcfg = getEffectiveDelegationConfig(entry);
          return {
            roleId: entry.role,
            agentId: entry.id,
            ...(entry.display_name ? { displayName: entry.display_name } : {}),
            ...(entry.avatar ? { avatar: entry.avatar } : {}),
            chatExposure: entry.chat_exposure,
            delegationEnabled: dcfg.enabled,
            ...(dcfg.allowedSubagents !== undefined ? { allowedSubagents: [...dcfg.allowedSubagents] } : {}),
            ...(entry.memory_namespace ? { memoryNamespace: entry.memory_namespace } : {}),
          };
        }
        return { roleId: targetId };
      },
      defaultWorkspace: () =>
        this.config.security.allowedWorkspaces.find((dir) => fs.existsSync(dir))
        ?? this.config.security.allowedWorkspaces[0]
        ?? process.cwd(),
    });
    this.chatSessionSync = new ChatSessionSyncService({
      stateStore: this.stateStore,
      localNodeId: this.nodeFederation.localNodeId,
      createDeletionService: () => this.createSessionDeletionService(),
      cancelTask: (runId) => this.cancelTask(runId),
      cancelWorkflowRun: (runId) => this.cancelWorkflowRun(runId),
      cancelGroupTurnByThread: (threadId, tenantId) => this.agentTeams.cancelGroupTurnByThread(threadId, tenantId),
    });
    this.subagentProposals = new SubagentProposalService({
      stateStore: this.stateStore,
      roleRegistry: this.registry,
      getAgentPermissionProfile: (agentId) => this.agentRegistry.getAgent(agentId)?.permission_profile ?? null,
      cancelTask: (runId) => this.cancelTask(runId),
      dispatchTask: (rawRequest, opts) => this.dispatchTask(rawRequest, opts),
    });
    this.agentTeams = new AgentTeamService({
      stateStore: this.stateStore,
      subagentProposalCallbacks: {
        onParentTurnCompleted: (parentRunId, summary, originMessageId) =>
          this.subagentProposals.onParentTurnCompleted(parentRunId, summary, originMessageId),
      },
      dispatchTask: (rawRequest, opts) => this.dispatchTask(rawRequest, opts),
      getTaskAsync: (runId, auditContext) => this.getTaskAsync(runId, auditContext),
      subscribeRemoteTaskStream: (params) => this.nodeFederation.subscribeRemoteTaskStream(params),
      verifyRemoteWorkspaceFile: async ({ nodeId, remoteRunId, path: relPath }) => {
        try {
          return await this.nodeFederation.statRemoteTaskFile({
            nodeId,
            remoteRunId,
            kind: 'workspace',
            path: relPath,
          });
        } catch {
          return { ok: false };
        }
      },
      fetchRemoteWorkspaceFile: async ({ nodeId, remoteRunId, kind, pathOrName }) => {
        try {
          const fetched = await this.nodeFederation.fetchRemoteTaskFile({
            nodeId,
            remoteRunId,
            kind,
            ...(kind === 'artifact' ? { name: pathOrName } : { path: pathOrName }),
          });
          if (fetched.status !== 200 || fetched.body.byteLength > 25 * 1024 * 1024) return null;
          return { body: fetched.body };
        } catch {
          return null;
        }
      },
      cancelTask: (runId) => this.cancelTask(runId),
      resolveAgentTarget: (targetId) => {
        const entry = this.agentRegistry.getAgent(targetId);
        if (entry) {
          const dcfg = getEffectiveDelegationConfig(entry);
          return {
            roleId: entry.role,
            agentId: entry.id,
            ...(entry.display_name ? { displayName: entry.display_name } : {}),
            ...(entry.avatar ? { avatar: entry.avatar } : {}),
            chatExposure: entry.chat_exposure,
            delegationEnabled: dcfg.enabled,
            ...(dcfg.allowedSubagents !== undefined ? { allowedSubagents: [...dcfg.allowedSubagents] } : {}),
            ...(entry.memory_namespace ? { memoryNamespace: entry.memory_namespace } : {}),
            ...(entry.allowed_workflows && entry.allowed_workflows.length > 0
              ? { allowedWorkflows: [...entry.allowed_workflows] }
              : {}),
            ...(entry.subagent_policy ? { subagentPolicy: entry.subagent_policy } : {}),
          };
        }
        return { roleId: targetId };
      },
      invokeWorkflowForAgent: (params) => this.invokeWorkflowForAgent(params),
      getWorkflowRunSummaryForAgent: (params) => this.getWorkflowRunSummaryForAgent(params),
      startWorkflowRunForChat: (workflowId, opts) => this.startWorkflowRun(workflowId, opts),
      completeText: async ({ roleId, agentId, agentLabel, purpose, prompt, signal }) => {
        const role = this.registry.get(roleId);
        if (!role?.capability) {
          throw new Error(`Role '${roleId}' has no capability binding for group text completion`);
        }
        const binding = this.config.capabilityBindings[role.capability];
        if (!binding) {
          throw new Error(`Capability '${role.capability}' is not bound for group text completion`);
        }
        const agentEntry = agentId ? this.agentRegistry.getAgent(agentId) : undefined;
        const effectiveDataPolicy = agentEntry?.data_policy === 'local_only' ? 'local_only' : role.data_policy;
        const roleForPolicy = { ...role, data_policy: effectiveDataPolicy };
        const primaryBackend = this.backends.get(binding.backend);
        const hasModelOverride = Boolean(agentEntry?.model_backend && agentEntry?.model_id);

        let backend: InferenceBackend;
        let modelId = binding.model_id;
        const baseReasoningMode = binding.reasoning_mode;
        if (hasModelOverride) {
          const applied = applyAgentModelOverride({
            baseCapability: binding,
            ...(primaryBackend ? { baseBackend: primaryBackend } : {}),
            agent: agentEntry!,
            role: roleForPolicy,
            resolveBackend: (name) => this.backends.get(name),
          });
          backend = applied.backend!;
          modelId = applied.capability?.model_id ?? binding.model_id;
          assertDataPolicyCompliance(roleForPolicy, backend);
        } else {
          if (!primaryBackend) {
            throw new Error(`Backend '${binding.backend}' is unavailable for group text completion`);
          }
          assertDataPolicyCompliance(roleForPolicy, primaryBackend);
          backend = this.backendRouter
            ? this.backendRouter.createRoutedBackend({
                capabilityName: role.capability,
                dataPolicy: roleForPolicy.data_policy,
                ...(roleForPolicy.data_policy === 'local_only' ? { networkScope: 'local_only' as const } : {}),
              })
            : primaryBackend;
        }

        const personaLines: string[] = [];
        const displayName = agentLabel || agentEntry?.nickname || agentEntry?.name || agentId || undefined;
        if (displayName) {
          personaLines.push(`你是「${displayName}」，请保持你个人的专业判断与表达风格，不要冒充其他成员，不要写成千篇一律的协调助手腔调。`);
        }
        if (agentEntry?.soul) personaLines.push(String(agentEntry.soul).slice(0, 2200));
        if (agentEntry?.persona_overlay) personaLines.push(`个人补充设定：${agentEntry.persona_overlay}`);
        if (Array.isArray(agentEntry?.focus_bias) && agentEntry.focus_bias.length > 0) {
          personaLines.push(`重点关注方向：${agentEntry.focus_bias.join('、')}`);
        }

        const isDiscussion = purpose === 'discussion';
        const isJsonDecision = purpose === 'consensus' || purpose === 'plan' || purpose === 'review';
        const sysBase = isJsonDecision
          ? '本次为纯文本协调决策/评审调用，禁止调用工具或直接创建、修改文件。严格按用户要求输出 JSON 或正文，只基于给定材料作答，未实际执行的任务不得声称已完成。'
          : '本次为纯文本群聊讨论/总结调用，禁止调用工具或直接创建、修改文件。请基于个人专业视角给出有具体内容的观点与建议，只基于给定材料作答，未实际执行的任务不得声称已完成。';

        const reasoningMode = isDiscussion ? (baseReasoningMode || 'medium') : 'off';
        const temperature = isDiscussion ? 0.6 : purpose === 'summary' ? 0.3 : 0.2;

        const resp = await backend.chatCompletion(
          {
            model: modelId,
            messages: [
              {
                role: 'system',
                content: [...personaLines, sysBase].join('\n\n'),
              },
              { role: 'user', content: prompt },
            ],
            maxTokens: Math.min(4096, binding.max_output_tokens || 4096),
            temperature,
            reasoningMode,
          },
          signal,
        );
        return (resp.content ?? '').trim();
      },
      resolveArtifactWorkspaceDir: (threadId) =>
        path.join(
          this.config.paths.workspacesDir,
          'chats',
          threadId.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^\.+/, '_').slice(0, 80) || 'default',
        ),
      defaultWorkspace: () =>
        this.config.security.allowedWorkspaces.find((dir) => fs.existsSync(dir))
        ?? this.config.security.allowedWorkspaces[0]
        ?? process.cwd(),
    });
    this.scheduler = new TaskScheduler(
      {
        maxQueueSize: this.config.concurrency.max_queue_size,
        activeModelWorkers: this.config.concurrency.active_model_workers,
        activeToolWorkers: this.config.concurrency.active_tool_workers,
        degradeOnWarnTo: this.config.concurrency.degrade_on_warn_to,
        degradeOnCriticalTo: this.config.concurrency.degrade_on_critical_to,
        maxStarvationMs: this.config.dispatcher.maxStarvationMs,
      },
      this.platform.resources,
    );
    this.getFleetDeploymentService();
    this.getAgentOperationsService();
    this.getAgentWorkflowRunner();
    this.getWorktreeApprovalService();
    this.getExecutionFabricService();
    this.getObservabilityService();
    this.getTaskExecutionEngine();
  }

  /**
   * P1-1: Direct role concurrency override for personal/small-team operators,
   * bypassing the 5-step operation proposal/approval ceremony.
   */
  public setRoleConcurrency(
    roleKey: string,
    limit: number | null,
  ): {
    role_key: string;
    previous_override: number | null;
    current_override: number | null;
    default_limit: number | null;
    effective_limit: number | null;
  } {
    const trimmed = roleKey.trim();
    if (!trimmed) {
      throw new RangeError('role_key must be a non-empty string');
    }
    const role = this.registry.resolve(trimmed) ?? this.registry.get(trimmed);
    if (!role) {
      throw new Error(`Unknown role '${trimmed}'`);
    }
    if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)) {
      throw new RangeError('limit must be null (reset to role default) or an integer between 1 and 64');
    }
    const previousOverride = this.scheduler.setRoleConcurrencyOverride(role.id, limit);
    const defaultLimit = role.max_concurrent_tasks ?? null;
    return {
      role_key: role.id,
      previous_override: previousOverride,
      current_override: limit,
      default_limit: defaultLimit,
      effective_limit: limit ?? defaultLimit,
    };
  }

  public getRegisteredDeploymentProviders(): readonly string[] {
    return this.getFleetDeploymentService().getRegisteredDeploymentProviders();
  }

  public diagnoseDeploymentTransport(
    ...args: Parameters<FleetDeploymentService['diagnoseDeploymentTransport']>
  ): ReturnType<FleetDeploymentService['diagnoseDeploymentTransport']> {
    return this.getFleetDeploymentService().diagnoseDeploymentTransport(...args);
  }

  private isOtherLiveDispatcherRunning(pidFilePath: string): boolean {
    try {
      if (!fs.existsSync(pidFilePath)) return false;
      const raw = fs.readFileSync(pidFilePath, 'utf8').trim();
      const recordedPid = Number.parseInt(raw, 10);
      if (!Number.isSafeInteger(recordedPid) || recordedPid <= 1 || recordedPid === process.pid) {
        return false;
      }
      process.kill(recordedPid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private cleanupDispatcherPidFile(): void {
    const pidPath = this.pidFilePath;
    if (this.pidExitHandler) {
      process.off('exit', this.pidExitHandler);
      this.pidExitHandler = null;
    }
    this.pidFilePath = null;
    if (!pidPath) return;
    try {
      if (fs.existsSync(pidPath) && fs.readFileSync(pidPath, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(pidPath);
      }
    } catch {
      // best-effort cleanup
    }
  }

  private claimDispatcherPidFile(pidFilePath: string): void {
    try {
      this.cleanupDispatcherPidFile();
      fs.mkdirSync(path.dirname(pidFilePath), { recursive: true });
      fs.writeFileSync(pidFilePath, `${process.pid}\n`, 'utf8');
      this.pidFilePath = pidFilePath;
      const onExit = () => {
        try {
          if (fs.existsSync(pidFilePath) && fs.readFileSync(pidFilePath, 'utf8').trim() === String(process.pid)) {
            fs.unlinkSync(pidFilePath);
          }
        } catch {
          // best-effort cleanup
        }
      };
      this.pidExitHandler = onExit;
      process.once('exit', onExit);
    } catch {
      // non-fatal
    }
  }

  public async init(options: { recoverOrphaned?: boolean } = {}): Promise<{
    recoveredRunIds: string[];
    recoveredWorkflows: number;
    eventMirrors: ReturnType<StateStore['reconcileEventMirrors']>;
  }> {
    // SQLite is the authoritative event journal. Repair JSONL mirrors before
    // task recovery appends more records, so old crash/IO gaps cannot persist.
    const eventMirrors = this.stateStore.reconcileEventMirrors();
    const pidFilePath = path.join(this.config.paths.runsDir, '.dispatcher.pid');
    const shouldRecover =
      options.recoverOrphaned !== false && !this.isOtherLiveDispatcherRunning(pidFilePath);
    let recoveredWorkflows = 0;
    if (shouldRecover) {
      this.recoveredRunIds = await this.stateStore.recoverOrphanedTasks(
        this.platform.workspace,
      );
      recoveredWorkflows =
        this.stateStore.recoverInterruptedAgentWorkflows()
        + this.stateStore.recoverInterruptedWorkflowRuns();
      this.subagentProposals.recoverInterruptedProposals();
      // Reap ledger rows left `executing` by a crash between claim and finish
      // (60 min exceeds every release-stage timeout). `shouldRecover` already
      // proves no other live dispatcher holds the pid file, so in-flight rows
      // owned by a live daemon are never reaped.
      this.stateStore.opsReapStaleExecutingLedger(new Date(Date.now() - 60 * 60_000).toISOString());
      this.claimDispatcherPidFile(pidFilePath);
      // P19 Track A: best-effort stale sandbox/worktree cleanup on startup (never blocks init)
      await this.runRuntimeHygiene({ dryRun: false }).catch(() => null);
    } else {
      this.recoveredRunIds = [];
    }
    await this.scheduler.refreshResourcePressure(true);
    this.modelProber?.startBackgroundLoop();
    if (process.env['KDK_DISABLE_SCHEDULER'] !== '1') {
      this.agentScheduler.start();
    }
    if (!this.chatCompletionTimer) {
      void this.agentTeams.reconcilePendingChatMessages().catch(() => {});
      this.chatCompletionTimer = setInterval(() => {
        if (this.closed) return;
        void this.agentTeams.reconcilePendingChatMessages().catch(() => {});
      }, 10_000);
      this.chatCompletionTimer.unref();
    }
    return { recoveredRunIds: this.recoveredRunIds, recoveredWorkflows, eventMirrors };
  }

  /**
   * P19 Track A — Scans and cleans stale KestrelDock sandbox temp dirs and orphaned worktrees,
   * preserving all active runs and pending-approval worktrees.
   */
  public async runRuntimeHygiene(options: {
    dryRun?: boolean;
    maxAgeMs?: number;
    tmpDir?: string;
    nowMs?: number;
  } = {}): Promise<SandboxHygieneReport> {
    const activeRunIds = this.stateStore.listProtectedSandboxRunIds();
    return cleanupStaleSandboxTempDirs({
      workspacesDir: this.config.paths.workspacesDir,
      tmpDir: options.tmpDir,
      maxAgeMs: options.maxAgeMs,
      activeRunIds,
      dryRun: options.dryRun,
      nowMs: options.nowMs,
    });
  }

  public createBackup(
    outputDir: string,
    options: { includeSecrets?: boolean } = {},
  ): Promise<{ backupDir: string; manifest: BackupManifestV1 }> {
    return createStateBackup({
      stateStore: this.stateStore,
      paths: {
        sqliteDb: this.config.paths.sqliteDb,
        userDataDir: this.config.paths.userDataDir,
        gatewayFile: this.config.paths.gatewayFile,
        nodesFile: this.config.paths.nodesFile,
        projectsFile: this.config.paths.projectsFile,
        mcpServersFile: this.config.paths.mcpServersFile,
        workersFile: this.config.paths.workersFile,
        agentsFile: process.env['KESTRELDOCK_AGENTS_FILE'] ?? path.join(this.config.paths.userDataDir, 'agents.yaml'),
        backendsFile: this.config.paths.backendsFile,
      },
      outputDir,
      nodeId: this.nodeFederation.localNodeId,
      includeSecrets: options.includeSecrets,
    });
  }

  public verifyBackup(backupDir: string): Promise<BackupVerificationResult> {
    return verifyStateBackup(backupDir);
  }

  public restoreBackup(
    backupDir: string,
    options: { dryRun?: boolean } = {},
  ): Promise<BackupRestoreResult> {
    return restoreStateBackup({
      backupDir,
      targetPaths: {
        sqliteDb: this.config.paths.sqliteDb,
        userDataDir: this.config.paths.userDataDir,
        gatewayFile: this.config.paths.gatewayFile,
        nodesFile: this.config.paths.nodesFile,
        projectsFile: this.config.paths.projectsFile,
        mcpServersFile: this.config.paths.mcpServersFile,
        workersFile: this.config.paths.workersFile,
        agentsFile: process.env['KESTRELDOCK_AGENTS_FILE'] ?? path.join(this.config.paths.userDataDir, 'agents.yaml'),
        backendsFile: this.config.paths.backendsFile,
      },
      dryRun: options.dryRun,
    });
  }

  /**
   * P17.5 — Hub star-topology fleet & single-node observability context.
   * Node selection is purely explicit observability context and never alters authorization.
   */
  public async getHubFleetContext(options: {
    nodeId?: string;
    forceRefresh?: boolean;
  } = {}): Promise<HubFleetContextView | null> {
    const status = await this.getStatus({ recordObservations: false });
    const localSnapshotQuery = await this.queryNodeCapabilitySnapshot().catch(() => null);
    const remoteProbes = await this.nodeFederation.probeAllNodes({
      forceRefresh: options.forceRefresh === true,
      enabledOnly: false,
    });
    return buildHubFleetContextView({
      selectedNodeId: options.nodeId ?? 'all',
      localNodeId: this.nodeFederation.localNodeId,
      localEdition: getRuntimeEditionProfile(),
      localPressure: status.scheduler.pressureLevel,
      localProcessMemory: status.process_memory,
      localResourceProfile: status.resource_profile,
      localWorkerHealth: status.worker_health,
      localCapabilitySnapshot: localSnapshotQuery?.snapshot ?? null,
      remoteProbes,
    });
  }

  /**
   * P19 Track A — Builds a safe, auditable fleet sync rollout plan excluding dev nodes (e.g. mac-m5) by default.
   */
  public planFleetSync(options: {
    targetNodeId?: string;
    includeDev?: boolean;
    ref?: string;
  } = {}): FleetSyncPlan {
    return buildFleetSyncPlan({
      hubNodeId: this.nodeFederation.localNodeId,
      nodes: this.nodeFederation.listNodes(),
      nodesFilePath: this.config.paths.nodesFile,
      targetNodeId: options.targetNodeId,
      includeDev: options.includeDev,
      ref: options.ref,
    });
  }

  /**
   * P19 Track A — Live health and version alignment verification across Hub and all enabled fleet peers.
   */
  public checkLatestRelease(options: { forceRefresh?: boolean } = {}): Promise<GitHubReleaseCheckResult> {
    return this.releaseUpgrader.checkLatestRelease(options);
  }

  /**
   * P44 — Shared fleet-ops service host. Bridges the Task 7 `OpsServiceHost`
   * contract onto this dispatcher; cached after first use.
   */
  public getOpsServiceHost(): OpsServiceHost {
    return (this._opsServiceHost ??= createOpsServiceHost(this));
  }

  /**
   * P44 — Per-task fleet-ops runtime for the deterministic `ops_*` tools.
   * Routes local-direct vs Hub-client per call from `ops-hub.yaml`; a fresh
   * `OpsHubClient` is created and closed inside every tool call.
   */
  public buildOpsToolRuntimeForContext(context: OpsToolRuntimeContext): OpsToolRuntime {
    return buildOpsToolRuntime({
      config: this.config,
      stateStore: this.stateStore,
      getLocalHost: () => this.getOpsServiceHost(),
      releaseDryRun: (params) => buildOpsReleaseDryRun(this, params),
      context,
    });
  }

  /**
   * P44 Task 11 — Per-task read-only ops query hook backing the `ops_*` chat
   * tools mounted for the `ops/operator` role. Storage answers summarize the
   * local LifecycleManager (counts/bytes/quarantine only — never raw arrays).
   */
  public buildOpsQueryHook(context: OpsToolRuntimeContext): OpsQueryRuntimeHook {
    return buildOpsQueryRuntimeHook({
      runtime: this.buildOpsToolRuntimeForContext(context),
      stateStore: this.stateStore,
      userDataDir: this.config.paths.userDataDir,
      localNodeId: this.nodeFederation.localNodeId,
      getDiagnosticBundle: (opts) => this.getDiagnosticBundle(opts),
      runLocalLifecycleSummary: async () => {
        const manager = new LifecycleManager({
          config: this.config,
          stateStore: this.stateStore,
          projectManager: this.projectManager,
        });
        const status = await manager.status();
        const plan = await manager.plan();
        return {
          enabled: status.enabled,
          dry_run_by_default: status.dryRunByDefault,
          roots: Object.fromEntries(
            Object.entries(status.roots).map(([kind, root]) => [kind, { files: root.files, bytes: root.bytes }]),
          ),
          filesystem: status.filesystem
            ? {
                usedPercent: status.filesystem.usedPercent,
                level: status.filesystem.level,
                freeBytes: status.filesystem.freeBytes,
                availableBytes: status.filesystem.availableBytes,
                sampledAt: status.filesystem.sampledAt,
              }
            : null,
          quarantine_jobs: status.quarantineJobs,
          quarantine_days: status.quarantineDays,
          warnings: status.warnings,
          lifecycle_plan: {
            generatedAt: plan.generatedAt,
            candidateCount: plan.candidateCount,
            candidateBytes: plan.candidateBytes,
          },
        };
      },
    });
  }

  public previewReleaseUpgrade(options: {
    scope?: 'nodes' | 'hub' | 'all';
    targetTag?: string;
    targetCommit?: string;
    targetNodes?: string[];
    force?: boolean;
    forceRefresh?: boolean;
  } = {}): Promise<UpgradePlanPreview> {
    return this.releaseUpgrader.previewUpgrade(options);
  }

  public startReleaseUpgrade(options: {
    scope?: 'nodes' | 'hub' | 'all';
    targetTag?: string;
    targetCommit?: string;
    targetNodes?: string[];
    force?: boolean;
    confirm?: boolean;
    restartHubServices?: boolean;
    continueOnNodeFailure?: boolean;
    canaryNodeId?: string;
    batchSize?: number;
    allowLegacySshPushScript?: boolean;
    requireHubCache?: boolean;
  }): Promise<UpgradeJobStatus> {
    return this.releaseUpgrader.startUpgrade(options);
  }

  public getReleaseUpgradeStatus(): UpgradeJobStatus {
    return this.releaseUpgrader.getStatus();
  }

  public getReleaseUpgradeJob(jobId: string): UpgradeJobStatus | null {
    return this.releaseUpgrader.getJob(jobId);
  }

  public listReleaseUpgradeJobs(limit?: number): UpgradeJobStatus[] {
    return this.releaseUpgrader.listJobs(limit);
  }

  public cancelReleaseUpgrade(): { cancelled: boolean; reason: string | null; job: UpgradeJobStatus } {
    return this.releaseUpgrader.cancelUpgrade();
  }

  public isHubControlNode(): boolean {
    return this.releaseUpgrader.isHubControlNode();
  }

  private canUseDeploymentCoreForSsh(nodeId: string): boolean {
    return this.getFleetDeploymentService().canUseDeploymentCoreForSsh(nodeId);
  }

  private upgradeRemoteNodeViaDeploymentCore(
    ...args: Parameters<FleetDeploymentService['upgradeRemoteNodeViaDeploymentCore']>
  ): ReturnType<FleetDeploymentService['upgradeRemoteNodeViaDeploymentCore']> {
    return this.getFleetDeploymentService().upgradeRemoteNodeViaDeploymentCore(...args);
  }

  private executeFleetRolloutViaDeploymentCore(
    ...args: Parameters<FleetDeploymentService['executeFleetRolloutViaDeploymentCore']>
  ): ReturnType<FleetDeploymentService['executeFleetRolloutViaDeploymentCore']> {
    return this.getFleetDeploymentService().executeFleetRolloutViaDeploymentCore(...args);
  }

  public verifyFleetHealth(
    ...args: Parameters<FleetDeploymentService['verifyFleetHealth']>
  ): ReturnType<FleetDeploymentService['verifyFleetHealth']> {
    return this.getFleetDeploymentService().verifyFleetHealth(...args);
  }

  // ---- Phase 3 (P18): First-Class Sessions & Conversation Hub ----

  public createSession(input: Parameters<StateStore['createSession']>[0]): SessionRecord {
    return this.stateStore.createSession(input);
  }

  public getSession(sessionId: string, tenantId?: string): SessionRecord | null {
    return this.stateStore.getSession(sessionId, tenantId);
  }

  public listSessions(filter: Parameters<StateStore['listSessions']>[0] = {}): SessionRecord[] {
    const localNodeId = this.nodeFederation.localNodeId;
    this.stateStore.syncUnlinkedTasksToSessions(localNodeId);
    return this.stateStore.listSessions({
      ...filter,
      localNodeId: filter.localNodeId ?? localNodeId,
    });
  }

  public updateSession(
    sessionId: string,
    patch: Parameters<StateStore['updateSession']>[1],
    tenantId?: string,
  ): SessionRecord | null {
    const updated = this.stateStore.updateSession(sessionId, patch, tenantId);
    if (updated) this.chatSessionSync.onSessionUpdated(sessionId, tenantId);
    return updated;
  }

  public deleteSession(sessionId: string, tenantId?: string): { deleted: boolean; sessionId: string } {
    return this.stateStore.deleteSession(sessionId, tenantId);
  }

  private createSessionDeletionService(): SessionDeletionService {
    return new SessionDeletionService({
      config: this.config,
      stateStore: this.stateStore,
      projectManager: this.projectManager,
      localNodeId: this.nodeFederation.localNodeId,
    });
  }

  public previewSessionDeletion(
    sessionId: string,
    mode: SessionDeletionMode,
    tenantId?: string,
  ): SessionDeletionPreview | null {
    return this.createSessionDeletionService().preview(sessionId, mode, tenantId);
  }

  public async deleteSessionData(
    sessionId: string,
    mode: SessionDeletionMode,
    tenantId?: string,
  ): Promise<SessionDeletionResult> {
    return this.createSessionDeletionService().delete(sessionId, mode, tenantId);
  }

  public getSessionTimeline(
    sessionId: string,
    tenantId?: string,
    options?: { limit?: number; offset?: number },
  ): {
    session: SessionRecord;
    total: number;
    limit: number;
    offset: number;
    has_more: boolean;
    turns: Array<{
      runId: string;
      role: string;
      task: string;
      status: string;
      createdAt: string;
      finishedAt: string | null;
      artifacts: unknown[];
      transcript: string | null;
    }>;
  } | null {
    const session = this.stateStore.getSession(sessionId, tenantId);
    if (!session) return null;
    const total = this.stateStore.countTasksForSession(sessionId, tenantId);
    const limit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(500, Math.floor(options.limit)))
        : 100;
    // BUG-149: When offset is omitted on long sessions (>limit turns), show the latest page
    // in chronological order and expose `offset`/`total`/`has_more` so UI can load earlier turns.
    const offset =
      typeof options?.offset === 'number' && Number.isFinite(options.offset) && options.offset >= 0
        ? Math.floor(options.offset)
        : Math.max(0, total - limit);
    const tasks = this.stateStore.listTasksForSession(sessionId, tenantId, limit, offset);
    return {
      session,
      total,
      limit,
      offset,
      has_more: offset > 0 || offset + tasks.length < total,
      turns: tasks.map((t) => {
        let artifacts: unknown[] = [];
        try {
          if (t.artifactsJson) artifacts = JSON.parse(t.artifactsJson) as unknown[];
        } catch {
          artifacts = [];
        }
        return {
          runId: t.runId,
          role: t.role,
          task: t.task,
          status: t.status,
          createdAt: t.createdAt,
          finishedAt: t.finishedAt,
          artifacts,
          transcript: this.stateStore.readSessionTranscript(t.runId, t.createdAt),
        };
      }),
    };
  }

  public async dispatchInSession(
    sessionId: string,
    rawRequest: Record<string, unknown>,
    options: {
      initiator?: import('./types.js').TaskInitiator;
      initiatorId?: string;
      tenantId?: string | null;
      platformOperator?: boolean;
    } = {},
  ) {
    const tenantFilter = options.tenantId ?? undefined;
    const session = this.stateStore.getSession(sessionId, tenantFilter);
    if (!session) {
      throw new PolicyViolationError('session_not_found', `Session not found: ${sessionId}`);
    }
    const { workspace: topWorkspace, ...restRequest } = rawRequest;
    const rawInputs =
      restRequest['inputs'] && typeof restRequest['inputs'] === 'object' && !Array.isArray(restRequest['inputs'])
        ? { ...(restRequest['inputs'] as Record<string, unknown>) }
        : {};
    if (typeof topWorkspace === 'string' && topWorkspace.trim() && !rawInputs['workspace']) {
      rawInputs['workspace'] = topWorkspace.trim();
    }
    const defaultTargetNode =
      session.defaultNodeId && session.defaultNodeId !== this.nodeFederation.localNodeId
        ? session.defaultNodeId
        : undefined;
    const payload: Record<string, unknown> = {
      ...restRequest,
      ...(Object.keys(rawInputs).length > 0 ? { inputs: rawInputs } : {}),
      ...(session.projectId && !restRequest['project'] ? { project: session.projectId } : {}),
      ...(defaultTargetNode && !restRequest['target_node'] ? { target_node: defaultTargetNode } : {}),
    };
    const view = await this.dispatchTask(payload, {
      sessionId,
      auditContext: {
        initiator: options.initiator ?? 'web_api',
        initiatorId: options.initiatorId ?? 'local-dashboard',
        tenantId: options.tenantId ?? null,
        ...(options.tenantId ? {} : { platformOperator: options.platformOperator ?? true }),
      },
    });
    if (view?.run_id) {
      this.stateStore.attachTaskToSession(view.run_id, sessionId);
    }
    return { session: this.stateStore.getSession(sessionId, tenantFilter), task: view };
  }

  public async promoteSessionToProject(
    sessionId: string,
    options: { title?: string; description?: string; path?: string; tenantId?: string } = {},
  ) {
    const session = this.stateStore.getSession(sessionId, options.tenantId);
    if (!session) {
      throw new PolicyViolationError('session_not_found', `Session not found: ${sessionId}`);
    }
    const project = await this.projectManager.createProject({
      title: options.title?.trim() || session.title,
      description: options.description ?? session.summary ?? `Promoted from session ${session.sessionId}`,
      path: options.path,
      nodeId: session.defaultNodeId ?? undefined,
      allowedWorkspaces: this.config.security.allowedWorkspaces,
      tenantId: options.tenantId,
    });
    const updatedSession = this.stateStore.updateSession(
      sessionId,
      { workMode: 'project', projectId: project.id },
      options.tenantId,
    );
    return { session: updatedSession, project };
  }

  // ============================================================================
  // P15 Workflow Platform Facade (P15.1–P15.5)
  // ============================================================================

  public validateWorkflowDefinition(
    rawDef: unknown,
    options?: Parameters<WorkflowPlatformCoordinator['validateWorkflowDefinition']>[1],
  ) {
    return this.workflowCoordinator.validateWorkflowDefinition(rawDef, options);
  }

  public migrateLegacyWorkflowSpec(
    legacy: AgentWorkflowSpec,
    options: Parameters<WorkflowPlatformCoordinator['migrateLegacyWorkflowSpec']>[1],
  ) {
    return this.workflowCoordinator.migrateLegacyWorkflowSpec(legacy, options);
  }

  public createWorkflowDraft(
    rawDef: unknown,
    version: string,
    options?: Parameters<WorkflowPlatformCoordinator['createWorkflowDraft']>[2],
  ) {
    return this.workflowCoordinator.createWorkflowDraft(rawDef, version, options);
  }

  public updateWorkflowDraft(
    workflowId: string,
    version: string,
    rawDef: unknown,
    options?: Parameters<WorkflowPlatformCoordinator['updateWorkflowDraft']>[3],
  ) {
    return this.workflowCoordinator.updateWorkflowDraft(workflowId, version, rawDef, options);
  }

  public validateWorkflowVersion(
    workflowId: string,
    version: string,
    options?: Parameters<WorkflowPlatformCoordinator['validateWorkflowVersion']>[2],
  ) {
    return this.workflowCoordinator.validateWorkflowVersion(workflowId, version, options);
  }

  public publishWorkflowVersion(
    workflowId: string,
    version: string,
    options?: Parameters<WorkflowPlatformCoordinator['publishWorkflowVersion']>[2],
  ) {
    return this.workflowCoordinator.publishWorkflowVersion(workflowId, version, options);
  }

  public deprecateWorkflowVersion(
    workflowId: string,
    version: string,
    reason: string,
    options?: Parameters<WorkflowPlatformCoordinator['deprecateWorkflowVersion']>[3],
  ) {
    return this.workflowCoordinator.deprecateWorkflowVersion(workflowId, version, reason, options);
  }

  public exportWorkflowBundle(
    workflowId: string,
    version?: string,
    options?: Parameters<WorkflowPlatformCoordinator['exportWorkflowBundle']>[2],
  ) {
    return this.workflowCoordinator.exportWorkflowBundle(workflowId, version, options);
  }

  public inspectWorkflowBundle(
    bundle: Parameters<WorkflowPlatformCoordinator['inspectWorkflowBundle']>[0],
    options?: Parameters<WorkflowPlatformCoordinator['inspectWorkflowBundle']>[1],
  ) {
    return this.workflowCoordinator.inspectWorkflowBundle(bundle, options);
  }

  public installWorkflowBundle(
    bundle: Parameters<WorkflowPlatformCoordinator['installWorkflowBundle']>[0],
    options?: Parameters<WorkflowPlatformCoordinator['installWorkflowBundle']>[1],
  ) {
    return this.workflowCoordinator.installWorkflowBundle(bundle, options);
  }

  public uninstallWorkflowBundle(
    workflowId: string,
    version: string,
    options?: Parameters<WorkflowPlatformCoordinator['uninstallWorkflowBundle']>[2],
  ) {
    return this.workflowCoordinator.uninstallWorkflowBundle(workflowId, version, options);
  }

  public getWorkflowFleetReadiness(
    workflowId: string,
    options?: Parameters<WorkflowPlatformCoordinator['getWorkflowFleetReadiness']>[1],
  ) {
    return this.workflowCoordinator.getWorkflowFleetReadiness(workflowId, options);
  }

  public syncWorkflowToolsToNodes(
    workflowId: string,
    options?: Parameters<WorkflowPlatformCoordinator['syncWorkflowToolsToNodes']>[1],
  ) {
    return this.workflowCoordinator.syncWorkflowToolsToNodes(workflowId, options);
  }

  public pullCustomToolFromNode(
    input: Parameters<WorkflowPlatformCoordinator['pullCustomToolFromNode']>[0],
  ) {
    return this.workflowCoordinator.pullCustomToolFromNode(input);
  }

  public archiveWorkflowVersion(
    workflowId: string,
    version: string,
    options?: Parameters<WorkflowPlatformCoordinator['archiveWorkflowVersion']>[2],
  ) {
    return this.workflowCoordinator.archiveWorkflowVersion(workflowId, version, options);
  }

  public deleteWorkflowVersion(workflowId: string, version: string, options?: { tenantId?: string; actor?: string }) {
    return this.workflowCoordinator.deleteWorkflowVersion(workflowId, version, options);
  }

  public deleteWorkflow(workflowId: string, options?: { tenantId?: string; actor?: string }) {
    return this.workflowCoordinator.deleteWorkflow(workflowId, options);
  }
  public deleteWorkflowRun(runId: string, options?: { tenantId?: string; actor?: string }) {
    return this.workflowCoordinator.deleteWorkflowRun(runId, options);
  }

  public rollbackWorkflowVersion(
    workflowId: string,
    targetVersion: string,
    reason: string,
    options?: Parameters<WorkflowPlatformCoordinator['rollbackWorkflowVersion']>[3],
  ) {
    return this.workflowCoordinator.rollbackWorkflowVersion(workflowId, targetVersion, reason, options);
  }

  public listWorkflowCatalog(tenantId?: string): WorkflowCatalogSummaryView[] {
    return this.workflowCoordinator.listWorkflowCatalog(tenantId);
  }

  public listWorkflowVersions(workflowId: string, tenantId?: string) {
    return this.workflowCoordinator.listWorkflowVersions(workflowId, tenantId);
  }

  public getWorkflowVersion(workflowId: string, version: string, tenantId?: string) {
    return this.workflowCoordinator.getWorkflowVersion(workflowId, version, tenantId);
  }

  public getWorkflowCatalogEvents(workflowId: string, limit = 100, afterId = 0) {
    return this.workflowCoordinator.getWorkflowCatalogEvents(workflowId, limit, afterId);
  }

  public startWorkflowRun(workflowId: string, options?: WorkflowRunStartOptions) {
    return this.workflowCoordinator.startWorkflowRun(workflowId, options);
  }

  // ---- P35: Resident & Scheduled Agents + Persistent Agent Memory ----

  public createSchedule(input: CreateAgentScheduleInput, tenantId?: string): AgentScheduleView {
    return this.agentScheduler.createSchedule(input, tenantId);
  }

  public getSchedule(scheduleId: string, tenantId?: string): AgentScheduleView | null {
    return this.agentScheduler.getSchedule(scheduleId, tenantId);
  }

  public listSchedules(filter?: Parameters<AgentScheduleService['listSchedules']>[0]): AgentScheduleView[] {
    return this.agentScheduler.listSchedules(filter);
  }

  public updateSchedule(
    scheduleId: string,
    patch: UpdateAgentScheduleInput,
    tenantId?: string,
  ): AgentScheduleView | null {
    return this.agentScheduler.updateSchedule(scheduleId, patch, tenantId);
  }

  public deleteSchedule(scheduleId: string, tenantId?: string): boolean {
    return this.agentScheduler.deleteSchedule(scheduleId, tenantId);
  }

  public resetScheduleCircuit(scheduleId: string, tenantId?: string): AgentScheduleView | null {
    return this.agentScheduler.resetCircuit(scheduleId, tenantId);
  }

  public triggerScheduleNow(scheduleId: string, options?: TriggerScheduleOptions) {
    return this.agentScheduler.triggerNow(scheduleId, options);
  }

  public emitScheduleEvent(eventType: string, payload?: Record<string, unknown>, tenantId?: string | null) {
    return this.agentScheduler.emitEvent(eventType, payload, tenantId);
  }

  public listScheduleRuns(
    scheduleId: string,
    options?: { tenantId?: string; limit?: number },
  ) {
    return this.agentScheduler.listScheduleRuns(scheduleId, options);
  }

  public listAgentMemoryNamespaces(tenantId?: string) {
    return this.stateStore.listAgentMemoryNamespaces(tenantId);
  }

  public listAgentMemoryEntries(
    namespace: string,
    options?: Parameters<StateStore['listAgentMemoryEntries']>[1],
  ) {
    return this.stateStore.listAgentMemoryEntries(namespace, options);
  }

  public getAgentMemoryEntry(namespace: string, entryKey: string, tenantId?: string) {
    return this.stateStore.getAgentMemoryEntry(namespace, entryKey, tenantId);
  }

  public putAgentMemoryEntry(input: Parameters<StateStore['putAgentMemoryEntry']>[0]) {
    return this.stateStore.putAgentMemoryEntry(input);
  }

  public deleteAgentMemoryEntry(namespace: string, entryKey: string, tenantId?: string) {
    return this.stateStore.deleteAgentMemoryEntry(namespace, entryKey, tenantId);
  }

  public clearAgentMemoryNamespace(namespace: string, tenantId?: string) {
    return this.stateStore.clearAgentMemoryNamespace(namespace, tenantId);
  }

  public searchAgentMemory(
    namespace: string,
    options: Parameters<StateStore['searchAgentMemory']>[1],
  ) {
    return this.stateStore.searchAgentMemory(namespace, options);
  }

  public proposeAgentRuleMemory(input: Parameters<StateStore['proposeAgentRuleMemory']>[0]) {
    return this.stateStore.proposeAgentRuleMemory(input);
  }

  public confirmAgentRuleMemory(namespace: string, entryKey: string, tenantId?: string) {
    return this.stateStore.confirmAgentRuleMemory(namespace, entryKey, tenantId);
  }

  /**
   * P40.2 — Fail-closed Agent -> Workflow invocation gate shared by local `invoke_workflow`
   * tool calls and Hub-validated federated remote `invoke_workflow_request` handoffs.
   */
  public async invokeWorkflowForAgent(params: {
    agentId: string;
    workflowId: string;
    inputs?: Record<string, unknown>;
    waitSeconds?: number;
    auditContext?: Partial<TaskAuditContext>;
  }): Promise<{
    ok: boolean;
    decision: 'approved' | 'denied';
    run_id?: string;
    workflow_id?: string;
    status?: string;
    awaiting_approval_stage?: string | null;
    approval_context?: Record<string, unknown> | null;
    outputs?: Record<string, unknown> | null;
    summary?: string | null;
    errorCode?: string;
    errorMessage?: string;
  }> {
    const MAX_WORKFLOW_NESTING_DEPTH = 2;
    const wfId = String(params.workflowId ?? '').trim();
    if (!wfId) {
      return {
        ok: false,
        decision: 'denied',
        errorCode: 'invalid_workflow_id',
        errorMessage: 'workflow_id is required.',
      };
    }
    const agent = this.agentRegistry.getAgent(params.agentId);
    const allowlist = agent?.allowed_workflows ?? [];
    if (!agent || allowlist.length === 0 || !allowlist.includes(wfId)) {
      return {
        ok: false,
        decision: 'denied',
        errorCode: 'workflow_not_allowlisted',
        errorMessage: `Agent '${params.agentId}' is not authorized to invoke workflow '${wfId}'.`,
      };
    }
    const currentDepth = params.auditContext?.workflowNestingDepth ?? 0;
    if (currentDepth >= MAX_WORKFLOW_NESTING_DEPTH) {
      return {
        ok: false,
        decision: 'denied',
        errorCode: 'workflow_nesting_depth_exceeded',
        errorMessage: `Workflow nesting depth limit (${MAX_WORKFLOW_NESTING_DEPTH}) reached.`,
      };
    }
    const callStack = params.auditContext?.workflowCallStack ?? [];
    if (callStack.includes(wfId)) {
      return {
        ok: false,
        decision: 'denied',
        errorCode: 'workflow_recursion_cycle_blocked',
        errorMessage: `Recursive workflow invocation cycle detected for '${wfId}'.`,
      };
    }

    const tenantId = params.auditContext?.tenantId ?? null;
    const tenantFilter = tenantId ?? undefined;
    const versions = this.workflowCoordinator.listWorkflowVersions(wfId, tenantFilter);
    const published = versions.find((v) => v.state === 'published');
    if (!published) {
      return {
        ok: false,
        decision: 'denied',
        errorCode: 'workflow_not_published',
        errorMessage: `Published workflow '${wfId}' was not found in caller tenant scope.`,
      };
    }

    try {
      let run = await this.startWorkflowRun(wfId, {
        version: published.version,
        inputs: params.inputs ?? {},
        tenantId,
        traceId: params.auditContext?.traceId,
        parentRunId: params.auditContext?.parentRunId ?? null,
        chatThreadId: params.auditContext?.chatThreadId ?? null,
        depth: currentDepth + 1,
        workflowCallStack: [...callStack, wfId],
      });
      const waitSec = Math.max(0, Math.min(60, Math.round(params.waitSeconds ?? 25)));
      const deadline = Date.now() + waitSec * 1000;
      const stopStates = new Set(['succeeded', 'failed', 'cancelled', 'awaiting_approval']);
      while (!stopStates.has(run.status) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        const latest = this.getWorkflowRun(run.runId, tenantFilter);
        if (!latest) break;
        run = latest;
      }
      const awaitingStage = Object.values(run.stages).find((s) => s.status === 'awaiting_approval');
      let approvalContext: Record<string, unknown> | null = null;
      if (awaitingStage) {
        try {
          const ctx = this.getWorkflowApprovalContext(run.runId, awaitingStage.nodeId, tenantFilter);
          approvalContext = ctx ? (ctx as unknown as Record<string, unknown>) : null;
        } catch {
          approvalContext = null;
        }
      }
      return {
        ok: run.status !== 'failed' && run.status !== 'cancelled',
        decision: 'approved',
        run_id: run.runId,
        workflow_id: run.workflowId,
        status: run.status,
        awaiting_approval_stage: awaitingStage?.nodeId ?? null,
        approval_context: approvalContext,
        outputs: run.outputs ?? null,
        summary: `Workflow '${run.workflowId}' (${run.runId}) -> ${run.status}`,
      };
    } catch (err) {
      return {
        ok: false,
        decision: 'approved',
        errorCode: 'workflow_invocation_failed',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async getWorkflowRunSummaryForAgent(params: {
    runId: string;
    tenantId?: string;
  }): Promise<{
    ok: boolean;
    run_id?: string;
    workflow_id?: string;
    status?: string;
    stages?: Record<string, { status: string; summary?: string | null }>;
    awaiting_approval_stage?: string | null;
    approval_context?: Record<string, unknown> | null;
    outputs?: Record<string, unknown> | null;
    errorCode?: string;
    errorMessage?: string;
  }> {
    const run = this.getWorkflowRun(params.runId, params.tenantId);
    if (!run) {
      return {
        ok: false,
        errorCode: 'workflow_run_not_found',
        errorMessage: `Workflow run '${params.runId}' not found.`,
      };
    }
    const awaitingStage = Object.values(run.stages).find((s) => s.status === 'awaiting_approval');
    let approvalContext: Record<string, unknown> | null = null;
    if (awaitingStage) {
      try {
        const ctx = this.getWorkflowApprovalContext(run.runId, awaitingStage.nodeId, params.tenantId);
        approvalContext = ctx ? (ctx as unknown as Record<string, unknown>) : null;
      } catch {
        approvalContext = null;
      }
    }
    const stages = Object.fromEntries(
      Object.entries(run.stages).map(([k, v]) => [k, { status: v.status, summary: v.summary ?? null }]),
    );
    return {
      ok: true,
      run_id: run.runId,
      workflow_id: run.workflowId,
      status: run.status,
      stages,
      awaiting_approval_stage: awaitingStage?.nodeId ?? null,
      approval_context: approvalContext,
      outputs: run.outputs ?? null,
    };
  }

  public startEphemeralWorkflowRun(
    rawLegacySpec: unknown,
    options?: Parameters<WorkflowPlatformCoordinator['startEphemeralWorkflowRun']>[1],
  ) {
    return this.workflowCoordinator.startEphemeralWorkflowRun(rawLegacySpec, options);
  }

  /**
   * P28.2 — Unified ephemeral DAG entry: delegates to P15 via WorkflowPlatformHook
   * when Pro workflow_engine is active, falling back cleanly to Core P11.4 otherwise.
   */
  public async runEphemeralDag(
    rawLegacySpec: unknown,
    options: Parameters<WorkflowPlatformCoordinator['startEphemeralWorkflowRun']>[1] & {
      auditContext?: Partial<TaskAuditContext>;
    } = {},
  ): Promise<
    | { engine: 'p15_ephemeral'; run: Awaited<ReturnType<WorkflowPlatformCoordinator['startEphemeralWorkflowRun']>> }
    | { engine: 'core_p11'; workflow: ReturnType<KestrelDockDispatcher['createAgentWorkflow']> }
  > {
    if (this.workflowCoordinator.hasPlatform()) {
      const run = await this.workflowCoordinator.startEphemeralWorkflowRun(rawLegacySpec, options);
      return { engine: 'p15_ephemeral', run };
    }
    const workflow = this.createAgentWorkflow(rawLegacySpec, options.auditContext);
    return { engine: 'core_p11', workflow };
  }

  public executeFleetReadinessProposal(
    proposal: Parameters<WorkflowPlatformCoordinator['executeFleetReadinessProposal']>[0],
    options?: Parameters<WorkflowPlatformCoordinator['executeFleetReadinessProposal']>[1],
  ) {
    return this.workflowCoordinator.executeFleetReadinessProposal(proposal, options);
  }

  public getWorkflowRun(runId: string, tenantId?: string) {
    return this.workflowCoordinator.getWorkflowRun(runId, tenantId);
  }

  public listWorkflowRuns(filter?: Parameters<WorkflowPlatformCoordinator['listWorkflowRuns']>[0]) {
    return this.workflowCoordinator.listWorkflowRuns(filter);
  }

  public getWorkflowRunEvents(runId: string, limit = 100, afterId = 0, tenantId?: string) {
    return this.workflowCoordinator.getWorkflowRunEvents(runId, limit, afterId, tenantId);
  }

  public getWorkflowRunBlackboard(runId: string, tenantId?: string) {
    return this.workflowCoordinator.getWorkflowRunBlackboard(runId, tenantId);
  }

  public patchWorkflowRunBlackboard(
    runId: string,
    input: Parameters<WorkflowPlatformCoordinator['patchWorkflowRunBlackboard']>[1],
  ) {
    return this.workflowCoordinator.patchWorkflowRunBlackboard(runId, input);
  }

  public getWorkflowRunCollaboration(runId: string, tenantId?: string) {
    return this.workflowCoordinator.getWorkflowRunCollaboration(runId, tenantId);
  }

  public waitForWorkflowRun(runId: string, timeoutSeconds = 25, tenantId?: string) {
    return this.workflowCoordinator.waitForWorkflowRun(runId, timeoutSeconds, tenantId);
  }

  public getWorkflowApprovalContext(runId: string, stageId?: string, tenantId?: string) {
    return this.workflowCoordinator.getWorkflowApprovalContext(runId, stageId, tenantId);
  }

  public listPendingWorkflowApprovals(filter?: Parameters<WorkflowPlatformCoordinator['listPendingWorkflowApprovals']>[0]) {
    return this.workflowCoordinator.listPendingWorkflowApprovals(filter);
  }

  public cancelWorkflowRun(runId: string, tenantId?: string) {
    return this.workflowCoordinator.cancelWorkflowRun(runId, tenantId);
  }

  public resumeWorkflowRun(
    runId: string,
    options?: Parameters<WorkflowPlatformCoordinator['resumeWorkflowRun']>[1],
  ) {
    return this.workflowCoordinator.resumeWorkflowRun(runId, options);
  }

  public approveWorkflowStage(
    runId: string,
    stageId: string,
    decision: Parameters<WorkflowPlatformCoordinator['approveWorkflowStage']>[2],
    options?: { tenantId?: string },
  ) {
    return this.workflowCoordinator.approveWorkflowStage(runId, stageId, decision, options);
  }

  public registerWorkflowArtifact(
    artifact: Parameters<WorkflowPlatformCoordinator['registerWorkflowArtifact']>[0],
  ) {
    return this.workflowCoordinator.registerWorkflowArtifact(artifact);
  }

  public getWorkflowArtifact(artifactId: string, tenantId?: string) {
    return this.workflowCoordinator.getWorkflowArtifact(artifactId, tenantId);
  }

  public listWorkflowRunArtifacts(runId: string, tenantId?: string) {
    return this.workflowCoordinator.listWorkflowRunArtifacts(runId, tenantId);
  }

  public authorizeWorkflowArtifactTransfer(
    input: Parameters<WorkflowPlatformCoordinator['authorizeWorkflowArtifactTransfer']>[0],
  ) {
    return this.workflowCoordinator.authorizeWorkflowArtifactTransfer(input);
  }

  public traceWorkflowArtifactLineage(artifactId: string, tenantId?: string) {
    return this.workflowCoordinator.traceWorkflowArtifactLineage(artifactId, tenantId);
  }

  public evaluateWorkflowArtifactRetention(
    artifactId: string,
    policy: Parameters<WorkflowPlatformCoordinator['evaluateWorkflowArtifactRetention']>[1],
    options?: { tenantId?: string; nowMs?: number },
  ) {
    return this.workflowCoordinator.evaluateWorkflowArtifactRetention(artifactId, policy, options);
  }

  public reloadRegistry(): RoleRegistry {
    this.registry = this.roleManager.loadRegistry();
    this.agentRegistry.reload(this.registry);
    this.validator.clearCache();
    return this.registry;
  }

  private syncBackendRouterState(): void {
    if (!this.backendRouter) return;
    const effectiveConfigs: Record<string, import('./types.js').BackendConfig> = {
      ...this.config.backends,
    };
    for (const [name, inst] of this.backends.entries()) {
      if (!effectiveConfigs[name]) {
        effectiveConfigs[name] = {
          driver: (inst.driver as import('./types.js').BackendConfig['driver']) || 'openai_compat',
          base_url: inst.baseUrl || 'http://127.0.0.1:8800/v1',
          health_check: '/v1/models',
          api_key: inst.apiKey || '',
          is_local: inst.isLocal,
          capabilities: inst.capabilities,
        };
      }
    }
    this.backendRouter.syncConfiguration({
      backends: this.backends,
      backendConfigs: effectiveConfigs,
      capabilityBindings: this.config.capabilityBindings,
    });
  }

  public getBackendPoolHealth(backendName?: string): {
    keys: import('./types.js').KeyHealthSnapshot[];
    models: import('./types.js').ModelHealthSnapshot[];
  } {
    if (!this.backendRouter) {
      return { keys: [], models: [] };
    }
    return {
      keys: this.backendRouter.getKeyHealthSnapshots(backendName),
      models: this.backendRouter.getModelHealthSnapshots(backendName),
    };
  }

  public async probeBackendModels(
    backendName: string,
    options?: { modelIds?: string[]; force?: boolean; checkTools?: boolean; concurrency?: number },
  ) {
    if (!this.modelProber) {
      throw new Error('Model prober is unavailable in the current edition/runtime');
    }
    return this.modelProber.probeBackendModels(backendName, options);
  }

  public setBackendModelEnabled(
    backendName: string,
    modelId: string,
    enabled: boolean,
    extra?: Partial<Omit<import('./types.js').BackendModelEntry, 'id' | 'enabled'>>,
  ) {
    const updated = this.backendStore.setModelEnabled(backendName, modelId, enabled, extra);
    this.reloadBackends();
    return updated;
  }

  public setBackendKeyEnabled(backendName: string, keyId: string, enabled: boolean) {
    const updated = this.backendStore.setKeyEnabled(backendName, keyId, enabled);
    this.reloadBackends();
    return updated;
  }

  public reloadBackends(): {
    backends: string[];
    cloud_role_policy: import('./types.js').CloudRolePolicy;
  } {
    this.backendStore.reloadFromDisk();
    const merged = this.backendStore.getMerged();

    for (const k of Object.keys(this.config.backends)) {
      delete this.config.backends[k];
    }
    Object.assign(this.config.backends, merged.backends);

    for (const k of Object.keys(this.config.capabilityBindings)) {
      delete this.config.capabilityBindings[k];
    }
    Object.assign(this.config.capabilityBindings, merged.capabilityBindings);
    this.config.cloudRolePolicy = merged.cloudRolePolicy;

    if (this.backendFactory) {
      const rebuilt = this.backendFactory(merged.backends);
      this.backends.clear();
      for (const [k, v] of rebuilt.entries()) {
        this.backends.set(k, v);
      }
    }

    this.syncBackendRouterState();
    this.reloadRegistry();
    return {
      backends: Object.keys(merged.backends),
      cloud_role_policy: merged.cloudRolePolicy,
    };
  }

  public async testBackendConfig(
    nameOrDraft: string | ({ name?: string } & SaveBackendInput),
  ): Promise<import('./types.js').BackendHealth> {
    if (typeof nameOrDraft === 'string') {
      const existing = this.backends.get(nameOrDraft);
      if (!existing) {
        return {
          ok: false,
          backend: nameOrDraft,
          driver: 'unknown',
          baseUrl: '',
          latencyMs: 0,
          models: [],
          error: `Backend '${nameOrDraft}' is not loaded on this node`,
        };
      }
      return existing.healthCheck();
    }

    const name = (nameOrDraft.name ?? 'draft').trim() || 'draft';
    if (!this.backendFactory) {
      return {
        ok: false,
        backend: name,
        driver: nameOrDraft.driver ?? 'openai_compat',
        baseUrl: nameOrDraft.base_url,
        latencyMs: 0,
        models: [],
        error: 'Model backend factory is disabled in current edition/runtime',
      };
    }

    const existingMerged = this.backendStore.getMerged().backends[name];
    const resolvedKey =
      nameOrDraft.clear_api_key
        ? ''
        : typeof nameOrDraft.api_key === 'string' && nameOrDraft.api_key.trim().length > 0
          ? nameOrDraft.api_key.trim()
          : (existingMerged?.api_key ?? '');

    const cfg = normalizeBackendForRuntime({
      driver: nameOrDraft.driver ?? existingMerged?.driver ?? 'openai_compat',
      base_url: nameOrDraft.base_url,
      health_check: nameOrDraft.health_check ?? existingMerged?.health_check ?? '/v1/models',
      api_key: resolvedKey,
      api_key_env: nameOrDraft.api_key_env ?? existingMerged?.api_key_env,
      is_local: nameOrDraft.is_local ?? existingMerged?.is_local ?? false,
      capabilities: {
        continuous_batching: true,
        prefix_cache: 'none',
        dynamic_lora: false,
        native_grammar: false,
        ...(existingMerged?.capabilities ?? {}),
        ...(nameOrDraft.capabilities ?? {}),
      },
    });
    const ephemeral = this.backendFactory({ [name]: cfg }).get(name);
    if (!ephemeral) {
      return {
        ok: false,
        backend: name,
        driver: cfg.driver,
        baseUrl: cfg.base_url,
        latencyMs: 0,
        models: [],
        error: 'Model backends are disabled in current edition',
      };
    }
    return ephemeral.healthCheck();
  }

  public updateTaskLocalPlan(
    ...args: Parameters<ExecutionFabricService['updateTaskLocalPlan']>
  ): ReturnType<ExecutionFabricService['updateTaskLocalPlan']> {
    return this.getExecutionFabricService().updateTaskLocalPlan(...args);
  }

  public delegateChildTask(
    ...args: Parameters<ExecutionFabricService['delegateChildTask']>
  ): ReturnType<ExecutionFabricService['delegateChildTask']> {
    return this.getExecutionFabricService().delegateChildTask(...args);
  }

  public putScopedContext(
    ...args: Parameters<ExecutionFabricService['putScopedContext']>
  ): ReturnType<ExecutionFabricService['putScopedContext']> {
    return this.getExecutionFabricService().putScopedContext(...args);
  }

  public deleteScopedContext(
    ...args: Parameters<ExecutionFabricService['deleteScopedContext']>
  ): ReturnType<ExecutionFabricService['deleteScopedContext']> {
    return this.getExecutionFabricService().deleteScopedContext(...args);
  }

  public assembleTaskContext(
    ...args: Parameters<ExecutionFabricService['assembleTaskContext']>
  ): ReturnType<ExecutionFabricService['assembleTaskContext']> {
    return this.getExecutionFabricService().assembleTaskContext(...args);
  }

  public verifyTaskResult(
    ...args: Parameters<ExecutionFabricService['verifyTaskResult']>
  ): ReturnType<ExecutionFabricService['verifyTaskResult']> {
    return this.getExecutionFabricService().verifyTaskResult(...args);
  }

  public planTaskRecovery(
    ...args: Parameters<ExecutionFabricService['planTaskRecovery']>
  ): ReturnType<ExecutionFabricService['planTaskRecovery']> {
    return this.getExecutionFabricService().planTaskRecovery(...args);
  }
  public listAgentCatalogView(
    ...args: Parameters<AgentOperationsService['listAgentCatalogView']>
  ): ReturnType<AgentOperationsService['listAgentCatalogView']> {
    return this.getAgentOperationsService().listAgentCatalogView(...args);
  }

  public listAgentRuns(
    ...args: Parameters<AgentOperationsService['listAgentRuns']>
  ): ReturnType<AgentOperationsService['listAgentRuns']> {
    return this.getAgentOperationsService().listAgentRuns(...args);
  }

  public getAgentRunDetail(
    ...args: Parameters<AgentOperationsService['getAgentRunDetail']>
  ): ReturnType<AgentOperationsService['getAgentRunDetail']> {
    return this.getAgentOperationsService().getAgentRunDetail(...args);
  }

  public listAgents(
    ...args: Parameters<AgentOperationsService['listAgents']>
  ): ReturnType<AgentOperationsService['listAgents']> {
    return this.getAgentOperationsService().listAgents(...args);
  }

  public registerAgent(
    ...args: Parameters<AgentOperationsService['registerAgent']>
  ): ReturnType<AgentOperationsService['registerAgent']> {
    return this.getAgentOperationsService().registerAgent(...args);
  }

  public listAgentVersions(
    ...args: Parameters<AgentOperationsService['listAgentVersions']>
  ): ReturnType<AgentOperationsService['listAgentVersions']> {
    return this.getAgentOperationsService().listAgentVersions(...args);
  }

  public upsertAgent(
    ...args: Parameters<AgentOperationsService['upsertAgent']>
  ): ReturnType<AgentOperationsService['upsertAgent']> {
    return this.getAgentOperationsService().upsertAgent(...args);
  }

  public updateAgentPersona(
    ...args: Parameters<AgentOperationsService['updateAgentPersona']>
  ): ReturnType<AgentOperationsService['updateAgentPersona']> {
    return this.getAgentOperationsService().updateAgentPersona(...args);
  }

  public getAgentConfig(id: string) {
    return this.getAgentOperationsService().getAgentConfigView(id);
  }

  public restoreAgentDefault(id: string) {
    const r = this.agentRegistry.resetAgentOverride(id);
    return { reset: r.reset, id: r.id, agent: this.getAgentConfig(id) };
  }

  public getTombstonedAgentIds(): string[] {
    return this.agentRegistry.getTombstonedAgentIds();
  }

  public deleteAgent(
    ...args: Parameters<AgentOperationsService['deleteAgent']>
  ): ReturnType<AgentOperationsService['deleteAgent']> {
    return this.getAgentOperationsService().deleteAgent(...args);
  }

  public reloadAgents(): ReturnType<AgentOperationsService['reloadAgents']> {
    return this.getAgentOperationsService().reloadAgents();
  }

  public restoreLastAgentBackup(): ReturnType<AgentOperationsService['restoreLastAgentBackup']> {
    return this.getAgentOperationsService().restoreLastAgentBackup();
  }

  public registerAgentVersion(
    ...args: Parameters<AgentOperationsService['registerAgentVersion']>
  ): ReturnType<AgentOperationsService['registerAgentVersion']> {
    return this.getAgentOperationsService().registerAgentVersion(...args);
  }

  public activateAgentVersion(
    ...args: Parameters<AgentOperationsService['activateAgentVersion']>
  ): ReturnType<AgentOperationsService['activateAgentVersion']> {
    return this.getAgentOperationsService().activateAgentVersion(...args);
  }

  public rollbackAgentVersion(
    ...args: Parameters<AgentOperationsService['rollbackAgentVersion']>
  ): ReturnType<AgentOperationsService['rollbackAgentVersion']> {
    return this.getAgentOperationsService().rollbackAgentVersion(...args);
  }

  public setAgentRolloutPolicy(
    ...args: Parameters<AgentOperationsService['setAgentRolloutPolicy']>
  ): ReturnType<AgentOperationsService['setAgentRolloutPolicy']> {
    return this.getAgentOperationsService().setAgentRolloutPolicy(...args);
  }

  public deprecateAgentVersion(
    ...args: Parameters<AgentOperationsService['deprecateAgentVersion']>
  ): ReturnType<AgentOperationsService['deprecateAgentVersion']> {
    return this.getAgentOperationsService().deprecateAgentVersion(...args);
  }

  public getAgentRegistryEvents(
    ...args: Parameters<AgentOperationsService['getAgentRegistryEvents']>
  ): ReturnType<AgentOperationsService['getAgentRegistryEvents']> {
    return this.getAgentOperationsService().getAgentRegistryEvents(...args);
  }

  public getAgentCapabilityProfile(
    ...args: Parameters<AgentOperationsService['getAgentCapabilityProfile']>
  ): ReturnType<AgentOperationsService['getAgentCapabilityProfile']> {
    return this.getAgentOperationsService().getAgentCapabilityProfile(...args);
  }

  public getAgentQualityReport(
    ...args: Parameters<AgentOperationsService['getAgentQualityReport']>
  ): ReturnType<AgentOperationsService['getAgentQualityReport']> {
    return this.getAgentOperationsService().getAgentQualityReport(...args);
  }

  public saveWorker(
    ...args: Parameters<AgentOperationsService['saveWorker']>
  ): ReturnType<AgentOperationsService['saveWorker']> {
    return this.getAgentOperationsService().saveWorker(...args);
  }

  public planAgentRoute(
    ...args: Parameters<AgentOperationsService['planAgentRoute']>
  ): ReturnType<AgentOperationsService['planAgentRoute']> {
    return this.getAgentOperationsService().planAgentRoute(...args);
  }

  public shutdown(): void {
    this.closed = true;
    if (this.chatCompletionTimer) {
      clearInterval(this.chatCompletionTimer);
      this.chatCompletionTimer = null;
    }
    this.cleanupDispatcherPidFile();
    this.agentScheduler.stop();
    this.modelProber?.stop();
    if (this.loopbackProxy) {
      void this.loopbackProxy.close().catch(() => {});
    }
    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    this.scheduler.cancelAll();
    void this.mcpPool.closeAll().catch(() => {});
    this.stateStore.close();
  }

  public formatTaskView(
    ...args: Parameters<TaskExecutionEngine['formatTaskView']>
  ): ReturnType<TaskExecutionEngine['formatTaskView']> {
    return this.getTaskExecutionEngine().formatTaskView(...args);
  }

  public dispatchTask(
    ...args: Parameters<TaskExecutionEngine['dispatchTask']>
  ): ReturnType<TaskExecutionEngine['dispatchTask']> {
    return this.getTaskExecutionEngine().dispatchTask(...args);
  }

  public dispatchBatch(
    ...args: Parameters<TaskExecutionEngine['dispatchBatch']>
  ): ReturnType<TaskExecutionEngine['dispatchBatch']> {
    return this.getTaskExecutionEngine().dispatchBatch(...args);
  }

  public waitForTasks(
    ...args: Parameters<TaskExecutionEngine['waitForTasks']>
  ): ReturnType<TaskExecutionEngine['waitForTasks']> {
    return this.getTaskExecutionEngine().waitForTasks(...args);
  }

  public getMetricDefinitions(): ReturnType<ObservabilityService['getMetricDefinitions']> {
    return this.getObservabilityService().getMetricDefinitions();
  }

  public listMetricSamples(
    ...args: Parameters<ObservabilityService['listMetricSamples']>
  ): ReturnType<ObservabilityService['listMetricSamples']> {
    return this.getObservabilityService().listMetricSamples(...args);
  }

  public listFederatedMetricSamples(
    ...args: Parameters<ObservabilityService['listFederatedMetricSamples']>
  ): ReturnType<ObservabilityService['listFederatedMetricSamples']> {
    return this.getObservabilityService().listFederatedMetricSamples(...args);
  }

  public listLatestMetricSamples(
    ...args: Parameters<ObservabilityService['listLatestMetricSamples']>
  ): ReturnType<ObservabilityService['listLatestMetricSamples']> {
    return this.getObservabilityService().listLatestMetricSamples(...args);
  }

  public getTask(runId: string): TaskSummaryView | null {
    const task = this.stateStore.getTask(runId);
    return task ? this.formatTaskView(task) : null;
  }

  public getTraceTimeline(
    ...args: Parameters<ObservabilityService['getTraceTimeline']>
  ): ReturnType<ObservabilityService['getTraceTimeline']> {
    return this.getObservabilityService().getTraceTimeline(...args);
  }

  public getTraceEvents(
    ...args: Parameters<ObservabilityService['getTraceEvents']>
  ): ReturnType<ObservabilityService['getTraceEvents']> {
    return this.getObservabilityService().getTraceEvents(...args);
  }

  public getTaskEvents(
    ...args: Parameters<ObservabilityService['getTaskEvents']>
  ): ReturnType<ObservabilityService['getTaskEvents']> {
    return this.getObservabilityService().getTaskEvents(...args);
  }

  public getLocalFederationAgentDirectory(): LocalFederationAgentDirectoryV1 {
    const value = buildLocalFederationAgentDirectory({
      nodeId: this.nodeFederation.localNodeId,
      agents: this.agentRegistry.listAgents({ enabledOnly: true }),
      getRole: (roleId) => this.registry.get(roleId),
      getModelSummary: (agent, role) => {
        const capName = agent.model_backend ? undefined : role?.capability;
        const binding = capName ? this.config.capabilityBindings[capName] : undefined;
        const backendName = agent.model_backend || binding?.backend;
        const backend = backendName ? this.backends.get(backendName) : undefined;
        const modelId = agent.model_id || binding?.model_id || '';
        return {
          modelId,
          isLocal: backend ? Boolean(backend.isLocal) : null,
          reasoningMode: binding?.reasoning_mode ?? 'off',
        };
      },
    });
    return value;
  }

  public async getTaskAsync(
    runId: string,
    auditContext?: Partial<TaskAuditContext>,
  ): Promise<TaskSummaryView | null> {
    const fed = parseFederatedRunId(runId);
    if (!fed) {
      return this.getTask(runId);
    }
    try {
      const remoteView = await this.nodeFederation.callRemoteMcpTool<TaskSummaryView>(
        fed.nodeId,
        'get_task',
        { run_id: fed.remoteRunId, verbose: true },
        { auditContext },
      );
      const view: TaskSummaryView = {
        ...remoteView,
        run_id: encodeFederatedRunId(fed.nodeId, remoteView.run_id),
        node_id: fed.nodeId,
      };
      // P54.2: Feed async remote terminal outcomes back into NodeQualityLedger exactly once per run.
      if (
        (view.status === 'succeeded' || view.status === 'failed' || view.status === 'timed_out')
        && !this.recordedRemoteTerminalRunIds.has(view.run_id)
      ) {
        if (this.recordedRemoteTerminalRunIds.size >= 5000) {
          const oldest = this.recordedRemoteTerminalRunIds.values().next().value;
          if (oldest) this.recordedRemoteTerminalRunIds.delete(oldest);
        }
        this.recordedRemoteTerminalRunIds.add(view.run_id);
        const totalMs = typeof view.metrics?.totalMs === 'number' ? view.metrics.totalMs : undefined;
        this.nodeFederation.qualityLedger.recordOutcome(fed.nodeId, view.status === 'succeeded', {
          roleId: view.role ?? null,
          ...(totalMs !== undefined ? { latencyMs: totalMs } : {}),
        });
      }
      return view;
    } catch (err) {
      if (err instanceof PolicyViolationError && err.code === 'not_found') {
        return null;
      }
      throw err;
    }
  }

  public listTasks(filter: ListTasksFilter = {}): TaskSummaryView[] {
    return this.stateStore.listTasks(filter).map((t) => this.formatTaskView(t));
  }

  public async listNodes(
    options: { forceRefresh?: boolean } = {},
  ): Promise<{
    local: {
      node_id: string;
      profile: string;
      device: NodeDeviceInfo;
      pressure_level: string;
      active_model_workers: number;
      effective_model_limit: number;
      queued_jobs: number;
      capabilities: string[];
      enabled_roles_count: number;
    };
    nodes: Array<{
      id: string;
      title: string;
      url: string;
      enabled: boolean;
      readonly_only: boolean;
      allow_remote_shell: boolean;
      ops_ssh_enabled: boolean;
      trust_zone: string;
      priority: number;
      tags: string[];
      online: boolean;
      latency_ms: number;
      error?: string;
      info?: NodeProbeResult['info'];
      quality?: ReturnType<NodeFederationManager['qualityLedger']['evaluate']>;
    }>;
  }> {
    const stats = this.scheduler.getStats();
    const probes = await this.nodeFederation.probeAllNodes({
      forceRefresh: options.forceRefresh,
    });
    return {
      local: {
        node_id: this.nodeFederation.localNodeId,
        profile: this.config.profileName,
        device: detectDeviceInfo(),
        pressure_level: stats.pressureLevel,
        active_model_workers: stats.activeModel,
        effective_model_limit: stats.effectiveModelLimit,
        queued_jobs: stats.queuedTotal,
        capabilities: Object.keys(this.config.capabilityBindings),
        enabled_roles_count: this.registry.listAll({ enabledOnly: true }).length,
      },
      nodes: probes.map((p) => {
        const quality = this.nodeFederation.qualityLedger.evaluate(p.node.id);
        return {
          id: p.node.id,
          title: p.node.title,
          url: p.node.url,
          enabled: p.node.enabled,
          readonly_only: p.node.readonly_only,
          allow_remote_shell: !p.node.readonly_only && p.node.allow_remote_shell !== false,
          ops_ssh_enabled: !p.node.readonly_only && p.node.allow_remote_shell !== false && Boolean(p.node.ops_ssh?.enabled),
          trust_zone: p.node.trust_zone,
          priority: p.node.priority,
          tags: p.node.tags,
          online: p.online,
          latency_ms: p.latencyMs,
          quality,
          ...(p.error ? { error: p.error } : {}),
          ...(p.info ? { info: p.info } : {}),
        };
      }),
    };
  }

  public createAgentWorkflow(
    ...args: Parameters<AgentWorkflowRunner['createAgentWorkflow']>
  ): ReturnType<AgentWorkflowRunner['createAgentWorkflow']> {
    return this.getAgentWorkflowRunner().createAgentWorkflow(...args);
  }

  public getAgentWorkflow(
    ...args: Parameters<AgentWorkflowRunner['getAgentWorkflow']>
  ): ReturnType<AgentWorkflowRunner['getAgentWorkflow']> {
    return this.getAgentWorkflowRunner().getAgentWorkflow(...args);
  }

  public listAgentWorkflows(
    ...args: Parameters<AgentWorkflowRunner['listAgentWorkflows']>
  ): ReturnType<AgentWorkflowRunner['listAgentWorkflows']> {
    return this.getAgentWorkflowRunner().listAgentWorkflows(...args);
  }

  public getAgentWorkflowEvents(
    ...args: Parameters<AgentWorkflowRunner['getAgentWorkflowEvents']>
  ): ReturnType<AgentWorkflowRunner['getAgentWorkflowEvents']> {
    return this.getAgentWorkflowRunner().getAgentWorkflowEvents(...args);
  }

  public waitForAgentWorkflow(
    ...args: Parameters<AgentWorkflowRunner['waitForAgentWorkflow']>
  ): ReturnType<AgentWorkflowRunner['waitForAgentWorkflow']> {
    return this.getAgentWorkflowRunner().waitForAgentWorkflow(...args);
  }

  public resumeAgentWorkflow(
    ...args: Parameters<AgentWorkflowRunner['resumeAgentWorkflow']>
  ): ReturnType<AgentWorkflowRunner['resumeAgentWorkflow']> {
    return this.getAgentWorkflowRunner().resumeAgentWorkflow(...args);
  }

  public cancelAgentWorkflow(
    ...args: Parameters<AgentWorkflowRunner['cancelAgentWorkflow']>
  ): ReturnType<AgentWorkflowRunner['cancelAgentWorkflow']> {
    return this.getAgentWorkflowRunner().cancelAgentWorkflow(...args);
  }

  public cancelTask(
    ...args: Parameters<TaskExecutionEngine['cancelTask']>
  ): ReturnType<TaskExecutionEngine['cancelTask']> {
    return this.getTaskExecutionEngine().cancelTask(...args);
  }

  public getArtifact(
    ...args: Parameters<TaskExecutionEngine['getArtifact']>
  ): ReturnType<TaskExecutionEngine['getArtifact']> {
    return this.getTaskExecutionEngine().getArtifact(...args);
  }

  public getPatchPreview(
    ...args: Parameters<WorktreeApprovalService['getPatchPreview']>
  ): ReturnType<WorktreeApprovalService['getPatchPreview']> {
    return this.getWorktreeApprovalService().getPatchPreview(...args);
  }

  public requestReviewForWriter(
    ...args: Parameters<WorktreeApprovalService['requestReviewForWriter']>
  ): ReturnType<WorktreeApprovalService['requestReviewForWriter']> {
    return this.getWorktreeApprovalService().requestReviewForWriter(...args);
  }

  public approveAndMerge(
    ...args: Parameters<WorktreeApprovalService['approveAndMerge']>
  ): ReturnType<WorktreeApprovalService['approveAndMerge']> {
    return this.getWorktreeApprovalService().approveAndMerge(...args);
  }

  public rejectPatch(
    ...args: Parameters<WorktreeApprovalService['rejectPatch']>
  ): ReturnType<WorktreeApprovalService['rejectPatch']> {
    return this.getWorktreeApprovalService().rejectPatch(...args);
  }

  public getDiagnosticBundle(
    ...args: Parameters<ObservabilityService['getDiagnosticBundle']>
  ): ReturnType<ObservabilityService['getDiagnosticBundle']> {
    return this.getObservabilityService().getDiagnosticBundle(...args);
  }

  public getStatus(
    ...args: Parameters<ObservabilityService['getStatus']>
  ): ReturnType<ObservabilityService['getStatus']> {
    return this.getObservabilityService().getStatus(...args);
  }

  public getNodeCapabilitySnapshot(
    ...args: Parameters<ObservabilityService['getNodeCapabilitySnapshot']>
  ): ReturnType<ObservabilityService['getNodeCapabilitySnapshot']> {
    return this.getObservabilityService().getNodeCapabilitySnapshot(...args);
  }

  public queryNodeCapabilitySnapshot(
    ...args: Parameters<ObservabilityService['queryNodeCapabilitySnapshot']>
  ): ReturnType<ObservabilityService['queryNodeCapabilitySnapshot']> {
    return this.getObservabilityService().queryNodeCapabilitySnapshot(...args);
  }

  public listFederatedNodeCapabilitySnapshots(
    ...args: Parameters<ObservabilityService['listFederatedNodeCapabilitySnapshots']>
  ): ReturnType<ObservabilityService['listFederatedNodeCapabilitySnapshots']> {
    return this.getObservabilityService().listFederatedNodeCapabilitySnapshots(...args);
  }

  public previewNodeCapabilityMatch(
    ...args: Parameters<ObservabilityService['previewNodeCapabilityMatch']>
  ): ReturnType<ObservabilityService['previewNodeCapabilityMatch']> {
    return this.getObservabilityService().previewNodeCapabilityMatch(...args);
  }

}
