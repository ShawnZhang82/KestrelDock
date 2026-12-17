import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createDefaultAdapters } from '../adapters/index.js';
import { GenericAgentAdapter } from '../adapters/generic-agent.js';
import { PiWorkerAdapter } from '../adapters/pi-worker.js';
import { runDeterministicTool } from '../adapters/tool-worker.js';
import { createBackendMap } from '../backends/index.js';
import { createPlatformProvider } from '../platforms/index.js';
import { loadConfig, type LoadConfigOptions, type LoadedConfig } from './config.js';
import { configureDefaultLogRotation } from './log-manager.js';
import { redactSensitiveJson } from './secret-hygiene.js';
import { LifecycleManager } from './lifecycle-manager.js';
import { collectNodeResourceProfile } from './resource-profile.js';
import { classifyTaskFailure, computeRetryBackoffMs } from './task-recovery.js';
import { buildNodeWorkerHealthProfile } from './worker-health.js';
import { detectDeviceInfo } from './device-identity.js';
import { McpClientPool, type McpServerStatusView } from './mcp-client-pool.js';
import {
  encodeFederatedRunId,
  NodeFederationManager,
  parseFederatedRunId,
  type NodeProbeResult,
} from './node-federation.js';
import { GatewayAuthStore } from './remote-server.js';
import { WorkerRegistry, type ExternalWorkerStatusView } from './worker-registry.js';
import {
  assertDataPolicyCompliance,
  assertNoForbiddenOverrides,
  PolicyViolationError,
  validateDispatchRequest,
} from './policy.js';
import { runPostPipeline, type PostPipelineOutcome } from './post-pipeline.js';
import { buildFrozenPrefixPrompt } from './prefix.js';
import { ProjectManager } from './project-manager.js';
import { RoleRegistry } from './registry.js';
import { RoleManager } from './role-manager.js';
import { QueueBackpressureError, TaskScheduler } from './scheduler.js';
import {
  extractMentionedDiffPaths,
  ResultSchemaValidator,
  validateWorkspaceGroundedPaths,
} from './schema-validator.js';
import { StateStore, type ArtifactChunk, type ListTasksFilter } from './state-store.js';
import { isBackendUnavailableError, runZeroModelFallback } from './zero-model-fallback.js';
import type {
  ApprovalStatus,
  ArtifactEntry,
  BackendHealth,
  CapabilityBinding,
  DispatchRequest,
  InferenceBackend,
  NodeDeviceInfo,
  NodeStorageCapacity,
  NodeWorkerHealthProfile,
  PlatformProvider,
  PreparedWorkspace,
  ProjectRecord,
  RoleDefinition,
  RunAuditRecord,
  TaskAuditContext,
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

const execFileAsync = promisify(execFile);

function readStorageRequirementBytes(inputs: unknown): number | null {
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return null;
  const raw = (inputs as Record<string, unknown>)['storage_requirements'];
  if (raw === undefined) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PolicyViolationError('invalid_request', 'inputs.storage_requirements must be an object');
  }

  const requirements = raw as Record<string, unknown>;
  const allowed = new Set(['scratch_bytes', 'output_bytes', 'minimum_free_bytes']);
  for (const key of Object.keys(requirements)) {
    if (!allowed.has(key)) {
      throw new PolicyViolationError('invalid_request', `Unsupported storage requirement '${key}'`);
    }
  }

  let workloadBytes = 0;
  let minimumFreeBytes = 0;
  for (const key of allowed) {
    const value = requirements[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new PolicyViolationError(
        'invalid_request',
        `inputs.storage_requirements.${key} must be a non-negative safe integer`,
      );
    }
    if (key === 'minimum_free_bytes') {
      minimumFreeBytes = value;
    } else {
      workloadBytes += value;
      if (!Number.isSafeInteger(workloadBytes)) {
        throw new PolicyViolationError('invalid_request', 'Combined storage requirement is too large');
      }
    }
  }
  const required = Math.max(workloadBytes, minimumFreeBytes);
  return required > 0 ? required : null;
}

function toNodeStorageCapacity(
  sample: Awaited<ReturnType<LifecycleManager['readFilesystemCapacity']>>,
): NodeStorageCapacity {
  return sample
    ? {
        state: 'ok',
        total_bytes: sample.totalBytes,
        available_bytes: sample.availableBytes,
        used_percent: sample.usedPercent,
        pressure_level: sample.level,
        sampled_at: sample.sampledAt,
      }
    : {
        state: 'unavailable',
        total_bytes: null,
        available_bytes: null,
        used_percent: null,
        pressure_level: null,
        sampled_at: null,
      };
}

export interface DispatcherOverrides {
  config?: LoadedConfig;
  registry?: RoleRegistry;
  stateStore?: StateStore;
  platform?: PlatformProvider;
  backends?: Map<string, InferenceBackend>;
  adapters?: Map<WorkerAdapterName, WorkerAdapter>;
  mcpPool?: McpClientPool;
  workerRegistry?: WorkerRegistry;
  nodeFederation?: NodeFederationManager;
  projectManager?: ProjectManager;
}

export interface DispatchRuntimeOptions {
  readOnlyMode?: boolean;
  allowedWorkspaces?: string[];
  /** Internal trusted metadata supplied by server/CLI entrypoints, never read from task payload. */
  auditContext?: Partial<TaskAuditContext>;
}

const TASK_INITIATORS = new Set<TaskInitiator>([
  'local_api', 'web_api', 'mcp_client', 'remote_mcp', 'system',
]);

function safeAuditValue(value: unknown, maxLength: number, pattern: RegExp): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= maxLength && pattern.test(normalized)
    ? normalized
    : null;
}

function normalizeTaskAuditContext(
  input: Partial<TaskAuditContext> | undefined,
  localNodeId: string,
): TaskAuditContext {
  const candidateInitiator = input?.initiator;
  const initiator = candidateInitiator && TASK_INITIATORS.has(candidateInitiator)
    ? candidateInitiator
    : 'local_api';
  return {
    correlationId: safeAuditValue(input?.correlationId, 96, /^[A-Za-z0-9][A-Za-z0-9._:-]{7,95}$/) ?? randomUUID(),
    initiator,
    initiatorId: safeAuditValue(input?.initiatorId, 128, /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/),
    originNodeId: safeAuditValue(input?.originNodeId, 64, /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/) ?? localNodeId,
    parentRunId: safeAuditValue(input?.parentRunId, 128, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  };
}

export interface TaskSummaryView {
  run_id: string;
  node_id?: string;
  work_mode?: WorkMode;
  project_id?: string | null;
  project_dir?: string | null;
  batch_id: string | null;
  role: string;
  status: TaskStatus;
  queue_position: number | null;
  poll_after_ms: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  summary: string | null;
  result: Record<string, unknown> | null;
  error: { code: string; message: string } | null;
  artifacts: ArtifactEntry[];
  output_files?: string[];
  conversation_log?: string | null;
  metrics: TaskMetrics | null;
  audit: RunAuditRecord | null;
  approval_status: ApprovalStatus | null;
  approval_note: string | null;
  approved_at: string | null;
  review_run_id: string | null;
  worktree_path: string | null;
  audit_context: TaskAuditContext | null;
}

export interface PatchPreview {
  run_id: string;
  role: string;
  status: TaskStatus;
  approval_status: ApprovalStatus | null;
  approval_note: string | null;
  approved_at: string | null;
  review_run_id: string | null;
  source_workspace: string;
  worktree_path: string | null;
  changed_files: string[];
  patch_diff: string;
}

function readResourceRequirements(inputs: unknown): {
  minimum_free_memory_bytes?: number;
  minimum_cpu_cores?: number;
  maximum_load_per_core?: number;
  maximum_memory_used_percent?: number;
  requires_gpu?: boolean;
} | null {
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return null;
  const raw = (inputs as Record<string, unknown>)['resource_requirements'];
  if (raw === undefined) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PolicyViolationError('invalid_request', 'inputs.resource_requirements must be an object');
  }
  const requirements = raw as Record<string, unknown>;
  const allowed = new Set([
    'minimum_free_memory_bytes', 'minimum_cpu_cores', 'maximum_load_per_core',
    'maximum_memory_used_percent', 'requires_gpu',
  ]);
  for (const key of Object.keys(requirements)) {
    if (!allowed.has(key)) {
      throw new PolicyViolationError('invalid_request', `Unsupported resource requirement '${key}'`);
    }
  }
  const result: {
    minimum_free_memory_bytes?: number;
    minimum_cpu_cores?: number;
    maximum_load_per_core?: number;
    maximum_memory_used_percent?: number;
    requires_gpu?: boolean;
  } = {};
  const memory = requirements['minimum_free_memory_bytes'];
  if (memory !== undefined) {
    if (typeof memory !== 'number' || !Number.isSafeInteger(memory) || memory < 0) {
      throw new PolicyViolationError('invalid_request', 'minimum_free_memory_bytes must be a non-negative safe integer');
    }
    result.minimum_free_memory_bytes = memory;
  }
  const cores = requirements['minimum_cpu_cores'];
  if (cores !== undefined) {
    if (typeof cores !== 'number' || !Number.isSafeInteger(cores) || cores < 1 || cores > 1024) {
      throw new PolicyViolationError('invalid_request', 'minimum_cpu_cores must be an integer from 1 to 1024');
    }
    result.minimum_cpu_cores = cores;
  }
  for (const key of ['maximum_load_per_core', 'maximum_memory_used_percent'] as const) {
    const value = requirements[key];
    if (value !== undefined) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
        throw new PolicyViolationError('invalid_request', `${key} must be a finite number from 0 to 100`);
      }
      result[key] = value;
    }
  }
  const gpu = requirements['requires_gpu'];
  if (gpu !== undefined) {
    if (typeof gpu !== 'boolean') {
      throw new PolicyViolationError('invalid_request', 'requires_gpu must be a boolean');
    }
    result.requires_gpu = gpu;
  }
  return Object.keys(result).length > 0 ? result : null;
}

export class KestrelDockDispatcher {
  public readonly config: LoadedConfig;
  public registry: RoleRegistry;
  public readonly roleManager: RoleManager;
  public readonly mcpPool: McpClientPool;
  public readonly workerRegistry: WorkerRegistry;
  public readonly nodeFederation: NodeFederationManager;
  public readonly projectManager: ProjectManager;
  public readonly stateStore: StateStore;
  public readonly platform: PlatformProvider;
  public readonly backends: Map<string, InferenceBackend>;
  public readonly adapters: Map<WorkerAdapterName, WorkerAdapter>;
  public readonly scheduler: TaskScheduler;
  private readonly validator: ResultSchemaValidator;
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private recoveredRunIds: string[] = [];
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
    this.nodeFederation =
      overrides.nodeFederation ??
      new NodeFederationManager(this.config.paths.nodesFile, {
        localNodeId: new GatewayAuthStore(this.config.paths.gatewayFile).peekNodeId(),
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
      });
    this.stateStore =
      overrides.stateStore ??
      new StateStore(this.config.paths.sqliteDb, this.config.paths.runsDir, {
        outputsDir: this.config.paths.outputsDir,
        conversationsDir: this.config.paths.conversationsDir,
      });
    this.platform = overrides.platform ?? createPlatformProvider(this.config);
    this.backends = overrides.backends ?? createBackendMap(this.config.backends);
    this.adapters =
      overrides.adapters ??
      createDefaultAdapters(this.stateStore, {
        gracefulKillMs: this.config.dispatcher.gracefulKillTimeoutMs,
        workerRegistry: this.workerRegistry,
        customToolsDir: this.config.paths.customToolsDir,
      });
    this.validator = new ResultSchemaValidator();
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
  }

  public async init(): Promise<{
    recoveredRunIds: string[];
    eventMirrors: ReturnType<StateStore['reconcileEventMirrors']>;
  }> {
    // SQLite is the authoritative event journal. Repair JSONL mirrors before
    // task recovery appends more records, so old crash/IO gaps cannot persist.
    const eventMirrors = this.stateStore.reconcileEventMirrors();
    this.recoveredRunIds = await this.stateStore.recoverOrphanedTasks(
      this.platform.workspace,
    );
    await this.scheduler.refreshResourcePressure(true);
    return { recoveredRunIds: this.recoveredRunIds, eventMirrors };
  }

  public reloadRegistry(): RoleRegistry {
    this.registry = this.roleManager.loadRegistry();
    this.validator.clearCache();
    return this.registry;
  }

  public shutdown(): void {
    this.closed = true;
    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    this.scheduler.cancelAll();
    void this.mcpPool.closeAll();
    this.stateStore.close();
  }

  public formatTaskView(task: TaskRecord): TaskSummaryView {
    const isTerminal = TERMINAL_TASK_STATUSES.has(task.status);
    let projectId: string | null = null;
    try {
      const reqObj = JSON.parse(task.requestJson) as { project?: unknown };
      if (typeof reqObj?.project === 'string' && reqObj.project.trim()) {
        projectId = reqObj.project.trim();
      }
    } catch {
      // ignore
    }
    const project = projectId ? this.projectManager.getProject(projectId) : null;
    const workMode: WorkMode = projectId ? 'project' : 'session';
    const artifacts: ArtifactEntry[] = task.artifactsJson
      ? (JSON.parse(task.artifactsJson) as ArtifactEntry[])
      : [];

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

    return {
      run_id: task.runId,
      node_id: 'local',
      work_mode: workMode,
      project_id: projectId,
      project_dir: project?.root_path ?? null,
      batch_id: task.batchId,
      role: task.role,
      status: task.status,
      queue_position:
        task.status === 'queued' ? this.scheduler.getQueuePosition(task.runId) : null,
      poll_after_ms: isTerminal ? null : this.config.dispatcher.pollHintMs,
      created_at: task.createdAt,
      started_at: task.startedAt,
      finished_at: task.finishedAt,
      summary: task.summary,
      result: task.resultJson
        ? (JSON.parse(task.resultJson) as Record<string, unknown>)
        : null,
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
      metrics: task.metricsJson
        ? (JSON.parse(task.metricsJson) as TaskMetrics)
        : null,
      audit: task.auditJson
        ? (JSON.parse(task.auditJson) as RunAuditRecord)
        : null,
      approval_status: task.approvalStatus,
      approval_note: task.approvalNote,
      approved_at: task.approvedAt,
      review_run_id: task.reviewRunId,
      worktree_path: task.worktreePath,
      audit_context: task.auditContext ?? null,
    };
  }

  private resolveCapability(role: RoleDefinition): {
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
    const backend = this.backends.get(binding.backend);
    if (!backend) {
      throw new Error(
        `Capability '${role.capability}' points to unknown backend '${binding.backend}'`,
      );
    }
    assertDataPolicyCompliance(role, backend);
    return { capability: binding, backend };
  }

  private resolveExtractor(role: RoleDefinition): {
    capability?: CapabilityBinding;
    backend?: InferenceBackend;
  } {
    const cap =
      this.config.capabilityBindings['general_research'] ??
      (role.capability ? this.config.capabilityBindings[role.capability] : undefined);
    if (!cap) return {};
    const backend = this.backends.get(cap.backend);
    if (!backend) return {};
    if (role.data_policy === 'local_only' && !backend.isLocal) return {};
    return { capability: cap, backend };
  }

  private async dispatchToRemoteNode(
    nodeId: string,
    rawRecord: Record<string, unknown>,
    role: RoleDefinition | undefined,
    dispatchOpts?: DispatchRuntimeOptions,
  ): Promise<TaskSummaryView> {
    const node = this.nodeFederation.getNode(nodeId);
    if (!node) {
      throw new PolicyViolationError(
        'unknown_node',
        `Unknown compute node '${nodeId}'. Use list_nodes or \`kdk node list\` to see registered nodes.`,
      );
    }
    if (dispatchOpts?.readOnlyMode && role?.write_access === 'isolated_worktree') {
      throw new PolicyViolationError(
        'readonly_endpoint_violation',
        `Role '${role.id}' requires write_access='${role.write_access}' and is blocked on read-only endpoints`,
      );
    }
    if (role) {
      this.nodeFederation.assertRoleAllowedOnNode(role, node);
    } else if (!node.enabled) {
      throw new PolicyViolationError('node_disabled', `Compute node '${nodeId}' is disabled.`);
    }

    const remotePayload: Record<string, unknown> = { ...rawRecord };
    delete remotePayload['target_node'];
    delete remotePayload['project'];

    if (node.default_workspace) {
      const inp =
        remotePayload['inputs'] &&
        typeof remotePayload['inputs'] === 'object' &&
        !Array.isArray(remotePayload['inputs'])
          ? { ...(remotePayload['inputs'] as Record<string, unknown>) }
          : {};
      if (!inp['workspace']) {
        inp['workspace'] = node.default_workspace;
      }
      remotePayload['inputs'] = inp;
    }

    const remoteView = await this.nodeFederation.callRemoteMcpTool<TaskSummaryView>(
      nodeId,
      'dispatch_task',
      remotePayload,
      { auditContext: dispatchOpts?.auditContext },
    );
    return {
      ...remoteView,
      run_id: encodeFederatedRunId(nodeId, remoteView.run_id),
      node_id: nodeId,
    };
  }

  public async dispatchTask(
    rawRequest: unknown,
    dispatchOpts: DispatchRuntimeOptions = {},
  ): Promise<TaskSummaryView> {
    // Correlation and initiator metadata are generated/validated out-of-band;
    // callers cannot grant themselves an identity through the task payload.
    const auditContext = normalizeTaskAuditContext(
      dispatchOpts.auditContext,
      this.nodeFederation.localNodeId,
    );
    dispatchOpts = { ...dispatchOpts, auditContext };
    assertNoForbiddenOverrides(rawRequest);
    const rawRecord: Record<string, unknown> = { ...(rawRequest as Record<string, unknown>) };
    const roleName = rawRecord['role'];
    if (typeof roleName !== 'string' || !roleName.trim()) {
      throw new PolicyViolationError('invalid_request', 'Missing required "role" field');
    }

    // Resolve optional Project Mode binding (when `project` is specified).
    // When omitted, task executes in Daily Session mode (~/.kestreldock/{outputs,conversations}).
    let activeProject: ProjectRecord | null = null;
    if (typeof rawRecord['project'] === 'string' && rawRecord['project'].trim()) {
      activeProject = this.projectManager.requireProject(rawRecord['project'].trim());
      rawRecord['project'] = activeProject.id;
      const existingInputs =
        rawRecord['inputs'] &&
        typeof rawRecord['inputs'] === 'object' &&
        !Array.isArray(rawRecord['inputs'])
          ? { ...(rawRecord['inputs'] as Record<string, unknown>) }
          : {};
      if (!existingInputs['workspace']) {
        existingInputs['workspace'] = activeProject.root_path;
      }
      rawRecord['inputs'] = existingInputs;
    }

    let requestedNode =
      typeof rawRecord['target_node'] === 'string' && rawRecord['target_node'].trim()
        ? rawRecord['target_node'].trim()
        : undefined;

    if (!requestedNode && activeProject && !this.projectManager.isLocalProject(activeProject)) {
      requestedNode = activeProject.node_id;
    }

    // Explicit remote node routing (or automatic routing for remote-bound project)
    if (requestedNode && requestedNode !== 'local' && requestedNode !== 'auto') {
      const maybeRole = this.registry.get(roleName.trim());
      const remoteView = await this.dispatchToRemoteNode(requestedNode, rawRecord, maybeRole, dispatchOpts);
      return activeProject
        ? {
            ...remoteView,
            work_mode: 'project',
            project_id: activeProject.id,
            project_dir: activeProject.root_path,
          }
        : remoteView;
    }

    const role = this.registry.requireEnabled(roleName.trim());

    // Automatic load-aware multi-node routing:
    // - Explicit `target_node: "auto"` always evaluates federated peers.
    // - Omitted `target_node` on a thin hub (no healthy local LLM backend) automatically offloads
    //   model-backed roles to a healthy policy-compliant federated peer node when available.
    const requiredAvailableBytes = readStorageRequirementBytes(rawRecord['inputs']);
    const resourceRequirements = readResourceRequirements(rawRecord['inputs']);
    const hasStorageRequirement = requiredAvailableBytes !== null;
    const hasResourceRequirements = resourceRequirements !== null;
    if (requestedNode === 'auto'
      || (requestedNode === undefined
        && (role.adapter !== 'tool_worker' || hasStorageRequirement || hasResourceRequirements))) {
      const stats = this.scheduler.getStats();
      const backendChecks = await Promise.all(
        Array.from(this.backends.values()).map((b) => b.healthCheck()),
      );
      const backendsOk = backendChecks.length === 0 || backendChecks.some((b) => b.ok);
      if (requestedNode === 'auto' || !backendsOk || hasStorageRequirement || hasResourceRequirements) {
        const localCapacitySample = await new LifecycleManager({
          config: this.config,
          stateStore: this.stateStore,
          projectManager: this.projectManager,
        }).readFilesystemCapacity();
        const localStorageCapacity = toNodeStorageCapacity(localCapacitySample);
        const localResourceProfile = collectNodeResourceProfile({
          device: detectDeviceInfo(),
          scheduler: {
            activeModel: stats.activeModel,
            activeTool: stats.activeTool,
            queuedTotal: stats.queuedTotal,
            queuedModel: stats.queuedModel,
            queuedTool: stats.queuedTool,
            effectiveModelLimit: stats.effectiveModelLimit,
            activeToolLimit: stats.activeToolLimit,
            maxQueueSize: stats.maxQueueSize,
          },
          storageCapacity: localStorageCapacity,
          backendReady: backendsOk,
        });
        const localWorkerHealth = buildNodeWorkerHealthProfile({
          backends: backendChecks,
          roles: this.registry.listAll().map((role) => ({
            id: role.id,
            enabled: role.enabled && role.groupEnabled,
            adapter: role.adapter,
            capability: role.capability,
          })),
          capabilityBindings: Object.fromEntries(
            Object.entries(this.config.capabilityBindings).map(([capability, binding]) => [
              capability,
              { backend: binding.backend },
            ]),
          ),
          scheduler: {
            activeModel: stats.activeModel,
            effectiveModelLimit: stats.effectiveModelLimit,
            activeTool: stats.activeTool,
            activeToolLimit: stats.activeToolLimit,
            queuedTotal: stats.queuedTotal,
            maxQueueSize: stats.maxQueueSize,
          },
          sampledAt: new Date().toISOString(),
        });
        const decision = await this.nodeFederation.selectBestNodeForRole({
          role,
          requiredAvailableBytes,
          resourceRequirements,
          localStats: {
            pressureLevel: stats.pressureLevel,
            activeModelWorkers: stats.activeModel,
            effectiveModelLimit: stats.effectiveModelLimit,
            activeToolWorkers: stats.activeTool,
            maxToolWorkers: stats.activeToolLimit,
            queuedJobs: stats.queuedTotal,
            backendsOk,
            storageCapacity: localStorageCapacity,
            resourceProfile: localResourceProfile,
            workerHealth: localWorkerHealth,
          },
        });
        if (decision.target === null) {
          // Keep the legacy local fallback when automatic offload is opportunistic.
          // Explicit auto routing and declared capacity constraints remain fail-closed.
          if (requestedNode === 'auto' || hasStorageRequirement || hasResourceRequirements) {
            const errorCode = decision.reasonCode.includes('storage')
              ? 'insufficient_storage_capacity' : 'insufficient_worker_resources';
            throw new PolicyViolationError(errorCode, decision.reason);
          }
        } else if (decision.target !== 'local') {
          const remoteView = await this.dispatchToRemoteNode(decision.target, rawRecord, role, dispatchOpts);
          return activeProject
            ? {
                ...remoteView,
                work_mode: 'project',
                project_id: activeProject.id,
                project_dir: activeProject.root_path,
              }
            : remoteView;
        }
      }
    }

    const baseAllowed = dispatchOpts.allowedWorkspaces ?? this.config.security.allowedWorkspaces;
    const effectiveAllowedWorkspaces =
      baseAllowed.length > 0
        ? Array.from(new Set([...baseAllowed, this.config.paths.projectsDir]))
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
    const validated = validateDispatchRequest(localRequest, role, {
      defaultWorkspace: activeProject?.root_path ?? this.config.projectRoot,
      maxWaitSeconds: this.config.dispatcher.maxWaitSeconds,
      allowedWorkspaces: effectiveAllowedWorkspaces,
      readOnlyMode: dispatchOpts.readOnlyMode,
    });

    const adapter = this.adapters.get(role.adapter);
    if (!adapter) {
      throw new Error(
        `Role '${role.name}' references adapter '${role.adapter}', which is not implemented in this phase`,
      );
    }

    const { capability, backend } = this.resolveCapability(role);
    // Hard guards: verify MCP bindings and external CLI worker policy before queueing
    this.mcpPool.assertRoleBindingsAllowed(role);
    this.workerRegistry.assertRoleWorkerAllowed(role);
    const canonicalRequestJson = JSON.stringify(validated.request, null, 2);
    if (auditContext.initiator === 'remote_mcp' || auditContext.initiator === 'web_api') {
      const existing = this.stateStore.getTaskByAuditContext(auditContext);
      if (existing) {
        if (
          existing.role !== role.name ||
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
        maxRetries: role.idempotent ? role.max_retries : 0,
        timeoutSeconds: validated.effectiveTimeoutSeconds,
        sourceWorkspace: validated.workspacePath,
      });
    } catch (error) {
      // A concurrent request may win the unique correlation insert between lookup and create.
      if (auditContext.initiator === 'remote_mcp' || auditContext.initiator === 'web_api') {
        const concurrent = this.stateStore.getTaskByAuditContext(auditContext);
        if (
          concurrent && concurrent.role === role.name &&
          concurrent.requestJson === redactSensitiveJson(canonicalRequestJson)
        ) {
          return this.formatTaskView(concurrent);
        }
      }
      throw error;
    }
    this.stateStore.appendEvent(runId, 'dispatch_admitted', {
      decision: 'allowed',
      role: role.name,
      adapter: role.adapter,
      permissionTier: role.permission_tier ?? 'read',
      dataPolicy: role.data_policy,
      writeAccess: role.write_access,
      sandboxProfile: role.sandbox_profile,
      requestedNode: requestedNode ?? 'local',
      selectedNode: this.nodeFederation.localNodeId,
      readOnlyEndpoint: dispatchOpts.readOnlyMode === true,
    });

    try {
      await this.scheduler.enqueue({
        runId,
        kind: adapter.kind,
        affinityKey,
        priority: role.queue_priority ?? 0,
        roleKey: role.id,
        roleConcurrencyLimit: role.max_concurrent_tasks ?? null,
        enqueuedAt: Date.now(),
        timeoutMs: validated.effectiveTimeoutSeconds * 1000,
        execute: async (signal) => {
          await this.executeTaskLifecycle({
            runId,
            role,
            adapter,
            request: validated.request,
            workspacePath: validated.workspacePath,
            capability,
            backend,
            timeoutMs: validated.effectiveTimeoutSeconds * 1000,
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
    const results: TaskSummaryView[] = [];
    for (const raw of tasks) {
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
      results.push(await this.dispatchTask(item, {
        ...dispatchOpts,
        ...(childAuditContext ? { auditContext: childAuditContext } : {}),
      }));
    }
    return { batch_id: effectiveBatchId, tasks: results };
  }

  public async waitForTasks(
    runIds: string[],
    mode: 'any' | 'all' = 'all',
    timeoutSeconds = 25,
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
            { timeoutMs: Math.max(clampedMs + 10000, 15000) },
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

  public getTask(runId: string): TaskSummaryView | null {
    const task = this.stateStore.getTask(runId);
    return task ? this.formatTaskView(task) : null;
  }

  public async getTaskEvents(
    runId: string,
    limit = 100,
    afterId = 0,
  ): Promise<{
    run_id: string;
    audit_context: TaskAuditContext | null;
    events: Array<{ id: number; ts: string; eventType: string; payload: Record<string, unknown> }>;
    next_after_id: number;
    has_more: boolean;
  } | null> {
    const fed = parseFederatedRunId(runId);
    if (fed) {
      const remotePage = await this.nodeFederation.callRemoteMcpTool<{
        run_id: string;
        audit_context: TaskAuditContext | null;
        events: Array<{ id: number; ts: string; eventType: string; payload: Record<string, unknown> }>;
        next_after_id: number;
        has_more: boolean;
      }>(fed.nodeId, 'get_task_events', {
        run_id: fed.remoteRunId,
        limit,
        after_id: afterId,
      });
      return { ...remotePage, run_id: encodeFederatedRunId(fed.nodeId, remotePage.run_id) };
    }
    const task = this.stateStore.getTask(runId);
    if (!task) return null;
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const safeAfterId = Math.max(0, Math.floor(Number.isFinite(afterId) ? afterId : 0));
    const events = this.stateStore.getEvents(runId, safeLimit + 1, safeAfterId);
    const hasMore = events.length > safeLimit;
    const page = hasMore ? events.slice(0, safeLimit) : events;
    return {
      run_id: runId,
      audit_context: task.auditContext ?? null,
      events: page,
      next_after_id: page.at(-1)?.id ?? safeAfterId,
      has_more: hasMore,
    };
  }

  public async getTaskAsync(runId: string): Promise<TaskSummaryView | null> {
    const fed = parseFederatedRunId(runId);
    if (!fed) {
      return this.getTask(runId);
    }
    try {
      const remoteView = await this.nodeFederation.callRemoteMcpTool<TaskSummaryView>(
        fed.nodeId,
        'get_task',
        { run_id: fed.remoteRunId },
      );
      return {
        ...remoteView,
        run_id: encodeFederatedRunId(fed.nodeId, remoteView.run_id),
        node_id: fed.nodeId,
      };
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
      trust_zone: string;
      priority: number;
      tags: string[];
      online: boolean;
      latency_ms: number;
      error?: string;
      info?: NodeProbeResult['info'];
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
      nodes: probes.map((p) => ({
        id: p.node.id,
        title: p.node.title,
        url: p.node.url,
        enabled: p.node.enabled,
        readonly_only: p.node.readonly_only,
        trust_zone: p.node.trust_zone,
        priority: p.node.priority,
        tags: p.node.tags,
        online: p.online,
        latency_ms: p.latencyMs,
        ...(p.error ? { error: p.error } : {}),
        ...(p.info ? { info: p.info } : {}),
      })),
    };
  }

  public async cancelTask(runId: string): Promise<TaskSummaryView | null> {
    const fed = parseFederatedRunId(runId);
    if (fed) {
      const remoteView = await this.nodeFederation.callRemoteMcpTool<TaskSummaryView>(
        fed.nodeId,
        'cancel_task',
        { run_id: fed.remoteRunId },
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

  public async getPatchPreview(runId: string): Promise<PatchPreview> {
    const task = this.stateStore.getTask(runId);
    if (!task) {
      throw new Error(`Unknown run_id: ${runId}`);
    }
    const artifactsDir = this.stateStore.getArtifactsDir(runId);
    const patchPath = path.join(artifactsDir, 'patch.diff');
    const changedPath = path.join(artifactsDir, 'changed-files.json');

    const patchDiff = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, 'utf8') : '';
    let changedFiles: string[] = [];
    if (fs.existsSync(changedPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(changedPath, 'utf8')) as {
          changed_files?: string[];
        };
        if (Array.isArray(parsed.changed_files)) {
          changedFiles = parsed.changed_files;
        }
      } catch {
        // ignore malformed metadata
      }
    }

    return {
      run_id: task.runId,
      role: task.role,
      status: task.status,
      approval_status: task.approvalStatus,
      approval_note: task.approvalNote,
      approved_at: task.approvedAt,
      review_run_id: task.reviewRunId,
      source_workspace: task.sourceWorkspace,
      worktree_path: task.worktreePath,
      changed_files: changedFiles,
      patch_diff: patchDiff,
    };
  }

  /**
   * Dispatches a read-only Reviewer cross-check against a Writer task's isolated worktree
   * before human approval.
   */
  public async requestReviewForWriter(runId: string): Promise<TaskSummaryView> {
    const task = this.stateStore.getTask(runId);
    if (!task) throw new Error(`Unknown run_id: ${runId}`);
    if (!task.worktreePath || !fs.existsSync(task.worktreePath)) {
      throw new Error(
        `Isolated worktree for ${runId} is no longer available on disk for cross-review`,
      );
    }
    const preview = await this.getPatchPreview(runId);
    const reviewView = await this.dispatchTask({
      role: 'reviewer',
      task: `Cross-review Writer run ${runId} changes before human approval: ${task.task}`,
      inputs: {
        workspace: task.worktreePath,
        paths: preview.changed_files.length > 0 ? preview.changed_files : undefined,
      },
      wait_seconds: 0,
    });
    this.stateStore.setReviewRunId(runId, reviewView.run_id);
    this.stateStore.appendEvent(runId, 'cross_review_requested', {
      reviewRunId: reviewView.run_id,
    });
    return reviewView;
  }

  /**
   * Human-confirmed merge: dry-run validates `git apply --check`, applies `patch.diff` to
   * sourceWorkspace, updates approval status to `approved`, and cleans up the isolated worktree.
   */
  public async approveAndMerge(
    runId: string,
    options: { note?: string } = {},
  ): Promise<{ task: TaskSummaryView; applied: boolean; changed_files: string[] }> {
    const task = this.stateStore.getTask(runId);
    if (!task) throw new Error(`Unknown run_id: ${runId}`);
    if (task.status !== 'succeeded') {
      throw new Error(
        `Cannot approve task ${runId} in status '${task.status}' (must be 'succeeded')`,
      );
    }
    if (task.approvalStatus !== 'pending_approval') {
      throw new Error(
        `Task ${runId} is not pending approval (current approval_status=${task.approvalStatus ?? 'none'})`,
      );
    }

    const preview = await this.getPatchPreview(runId);
    const patchPath = path.join(this.stateStore.getArtifactsDir(runId), 'patch.diff');
    let applied = false;

    if (preview.patch_diff.trim().length > 0 && fs.existsSync(patchPath)) {
      try {
        await execFileAsync('git', ['apply', '--check', patchPath], {
          cwd: task.sourceWorkspace,
          timeout: 15000,
        });
      } catch (err) {
        const e = err as { stderr?: string; message?: string };
        throw new Error(
          `merge_conflict: patch.diff cannot apply cleanly to ${task.sourceWorkspace}: ${(e.stderr ?? e.message ?? '').trim()}`,
        );
      }

      await execFileAsync('git', ['apply', patchPath], {
        cwd: task.sourceWorkspace,
        timeout: 15000,
      });
      applied = true;
    }

    if (task.worktreePath) {
      await this.platform.workspace.cleanupStaleWorktree(
        task.worktreePath,
        task.sourceWorkspace,
      );
      this.stateStore.updateWorktreePath(runId, null);
    }

    if (task.resultJson) {
      try {
        const parsed = JSON.parse(task.resultJson) as Record<string, unknown>;
        parsed['approval_status'] = 'approved';
        this.stateStore.transitionStatus(runId, 'succeeded', { result: parsed });
      } catch {
        // non-fatal
      }
    }

    const updated = this.stateStore.updateApproval(runId, 'approved', options.note ?? null);
    this.stateStore.appendEvent(runId, 'patch_approved_merged', {
      applied,
      changedFiles: preview.changed_files,
      note: options.note ?? null,
    });

    if (!updated) throw new Error(`Task ${runId} disappeared after approval`);
    return {
      task: this.formatTaskView(updated),
      applied,
      changed_files: preview.changed_files,
    };
  }

  /**
   * Human rejection: discards isolated worktree without touching sourceWorkspace.
   */
  public async rejectPatch(
    runId: string,
    options: { note?: string } = {},
  ): Promise<TaskSummaryView> {
    const task = this.stateStore.getTask(runId);
    if (!task) throw new Error(`Unknown run_id: ${runId}`);
    if (task.approvalStatus !== 'pending_approval') {
      throw new Error(
        `Task ${runId} is not pending approval (current approval_status=${task.approvalStatus ?? 'none'})`,
      );
    }

    if (task.worktreePath) {
      await this.platform.workspace.cleanupStaleWorktree(
        task.worktreePath,
        task.sourceWorkspace,
      );
      this.stateStore.updateWorktreePath(runId, null);
    }

    if (task.resultJson) {
      try {
        const parsed = JSON.parse(task.resultJson) as Record<string, unknown>;
        parsed['approval_status'] = 'rejected';
        this.stateStore.transitionStatus(runId, 'succeeded', { result: parsed });
      } catch {
        // non-fatal
      }
    }

    const updated = this.stateStore.updateApproval(runId, 'rejected', options.note ?? null);
    this.stateStore.appendEvent(runId, 'patch_rejected', {
      note: options.note ?? null,
    });

    if (!updated) throw new Error(`Task ${runId} disappeared after rejection`);
    return this.formatTaskView(updated);
  }

  public async getStatus(): Promise<{
    profile: string;
    platform: LoadedConfig['platform'];
    device: NodeDeviceInfo;
    resource_profile: import('./types.js').NodeResourceProfile;
    worker_health: NodeWorkerHealthProfile;
    scheduler: ReturnType<TaskScheduler['getStats']>;
    taskCounts: Record<string, number>;
    backends: BackendHealth[];
    mcpServers: McpServerStatusView[];
    workerRuntimes: {
      pi: {
        binary: string;
        available: boolean;
        resolvedPath: string | null;
        fallbackEnabled: boolean;
      };
      external: ExternalWorkerStatusView[];
    };
    recoveredOnStartup: string[];
    groups: Array<{
      id: string;
      title: string;
      description: string;
      enabled: boolean;
      source: string;
      roleCount: number;
    }>;
    roles: Array<{
      id: string;
      group: string;
      name: string;
      description: string;
      enabled: boolean;
      groupEnabled: boolean;
      source: string;
      adapter: string;
      capability: string | null;
    }>;
  }> {
    await this.scheduler.refreshResourcePressure(true);
    const backends = await Promise.all(
      Array.from(this.backends.values()).map((b) => b.healthCheck()),
    );
    const allRoles = this.registry.listAll();
    const piAdapter = this.adapters.get('pi_worker');
    const piStatus =
      piAdapter instanceof PiWorkerAdapter
        ? piAdapter.getRuntimeStatus()
        : {
            binary: process.env['KESTRELDOCK_PI_BIN'] ?? 'pi',
            available: false,
            resolvedPath: null,
            fallbackEnabled: true,
          };
    const device = detectDeviceInfo();
    const schedulerStats = this.scheduler.getStats();
    const filesystemSample = await new LifecycleManager({
      config: this.config,
      stateStore: this.stateStore,
      projectManager: this.projectManager,
    }).readFilesystemCapacity();
    const storageCapacity = filesystemSample ? {
      state: 'ok' as const,
      total_bytes: filesystemSample.totalBytes,
      available_bytes: filesystemSample.availableBytes,
      used_percent: filesystemSample.usedPercent,
      pressure_level: filesystemSample.level,
      sampled_at: filesystemSample.sampledAt,
    } : null;
    const resourceProfile = collectNodeResourceProfile({
      device,
      scheduler: {
        activeModel: schedulerStats.activeModel,
        activeTool: schedulerStats.activeTool,
        queuedTotal: schedulerStats.queuedTotal,
        queuedModel: schedulerStats.queuedModel,
        queuedTool: schedulerStats.queuedTool,
        effectiveModelLimit: schedulerStats.effectiveModelLimit,
        activeToolLimit: schedulerStats.activeToolLimit,
        maxQueueSize: schedulerStats.maxQueueSize,
      },
      storageCapacity,
      backendReady: backends.length === 0 || backends.some((backend) => backend.ok),
    });
    const workerHealth = buildNodeWorkerHealthProfile({
      backends,
      roles: allRoles.map((role) => ({
        id: role.id,
        enabled: role.enabled && role.groupEnabled,
        adapter: role.adapter,
        capability: role.capability,
      })),
      capabilityBindings: Object.fromEntries(
        Object.entries(this.config.capabilityBindings).map(([capability, binding]) => [
          capability,
          { backend: binding.backend },
        ]),
      ),
      scheduler: {
        activeModel: schedulerStats.activeModel,
        effectiveModelLimit: schedulerStats.effectiveModelLimit,
        activeTool: schedulerStats.activeTool,
        activeToolLimit: schedulerStats.activeToolLimit,
        queuedTotal: schedulerStats.queuedTotal,
        maxQueueSize: schedulerStats.maxQueueSize,
      },
      sampledAt: new Date().toISOString(),
    });
    return {
      profile: this.config.profileName,
      platform: this.config.platform,
      device,
      resource_profile: resourceProfile,
      worker_health: workerHealth,
      scheduler: schedulerStats,
      taskCounts: this.stateStore.countByStatus(),
      backends,
      mcpServers: this.mcpPool.listServers(),
      workerRuntimes: {
        pi: piStatus,
        external: this.workerRegistry.listWorkers(),
      },
      recoveredOnStartup: this.recoveredRunIds,
      groups: this.registry.listGroups().map((g) => ({
        id: g.id,
        title: g.title,
        description: g.description,
        enabled: g.enabled,
        source: g.source,
        roleCount: allRoles.filter((r) => r.group === g.id).length,
      })),
      roles: allRoles.map((r) => ({
        id: r.id,
        group: r.group,
        name: r.name,
        description: r.description,
        enabled: r.enabled && r.groupEnabled,
        groupEnabled: r.groupEnabled,
        source: r.source,
        adapter: r.adapter,
        capability: r.capability,
      })),
    };
  }

  private async executeTaskLifecycle(params: {
    runId: string;
    role: RoleDefinition;
    adapter: WorkerAdapter;
    request: DispatchRequest;
    workspacePath: string;
    capability?: CapabilityBinding;
    backend?: InferenceBackend;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<void> {
    const { runId, role, adapter, request, workspacePath, capability, backend, timeoutMs, signal } =
      params;
    const taskStart = Date.now();
    const existingTask = this.stateStore.getTask(runId);
    const createdMs = existingTask ? Date.parse(existingTask.createdAt) : taskStart;
    const queueMs = Math.max(0, taskStart - createdMs);

    let workspace: PreparedWorkspace | null = null;
    const allArtifacts: ArtifactEntry[] = [];
    let keepWorktreeForApproval = false;
    let finalTerminalStatus: TaskStatus | null = null;

    const cleanupWorktreeIfNeeded = async () => {
      if (workspace && workspace.isIsolatedWorktree && !keepWorktreeForApproval) {
        const ws = workspace;
        workspace = null;
        await ws.cleanup();
        this.stateStore.updateWorktreePath(runId, null);
      }
    };

    try {
      // 1. PREPARING
      const prepareStart = Date.now();
      const attemptNumber = (existingTask?.attempts ?? 0) + 1;
      this.stateStore.transitionStatus(runId, 'preparing', {
        attempts: attemptNumber,
      });
      if (attemptNumber > 1) {
        this.stateStore.appendEvent(runId, 'retry_attempt_started', {
          attempt: attemptNumber,
          maxRetries: existingTask?.maxRetries ?? role.max_retries,
          idempotent: role.idempotent,
        });
      }

      const { runDir, artifactsDir } = this.stateStore.ensureRunDirs(runId);
      workspace = await this.platform.workspace.prepare({
        runId,
        sourcePath: workspacePath,
        writeAccess: role.write_access,
        baseRevision: request.inputs?.base_revision,
        workspacesDir: this.config.paths.workspacesDir,
      });

      if (workspace.worktreePath) {
        this.stateStore.updateWorktreePath(runId, workspace.worktreePath);
      }

      // Sandwich Stage 1: GATHER (pre_pipeline deterministic tools)
      const preSummaries: string[] = [];
      for (const step of role.pre_pipeline) {
        this.stateStore.appendEvent(runId, 'pre_pipeline_start', { tool: step.tool });
        const toolRes = await runDeterministicTool(step.tool, {
          workdir: workspace.workdir,
          runId,
          stateStore: this.stateStore,
          task: request.task,
          baseRevision: request.inputs?.base_revision,
          paths: request.inputs?.paths,
          toolArgs: { ...(step.args ?? {}), ...(request.inputs?.tool_args ?? {}) },
          permissionTier: role.permission_tier ?? 'read',
          signal,
        });
        allArtifacts.push(...toolRes.artifacts);
        preSummaries.push(toolRes.contextMarkdown);
        this.stateStore.appendEvent(runId, 'pre_pipeline_end', {
          tool: step.tool,
          ok: toolRes.ok,
        });
      }

      const prepareMs = Date.now() - prepareStart;
      const prePipelineSummaryText = preSummaries.join('\n\n');

      // Compute L1 prefix hash for audit
      const prefixPreview = buildFrozenPrefixPrompt({
        role,
        request,
        workspace,
        prePipelineSummaryText,
      });

      // 2. RUNNING (Sandwich Stage 2: REASON or TOOL)
      this.stateStore.transitionStatus(runId, 'running');
      const resultSchema = this.registry.getSchema(role.id);
      const extractor = this.resolveExtractor(role);

      const execCtx: WorkerExecutionContext = {
        runId,
        role,
        request,
        workspace,
        runDir,
        artifactsDir,
        prePipelineArtifacts: allArtifacts,
        prePipelineSummaryText,
        backend,
        capability,
        extractorBackend: extractor.backend,
        extractorCapability: extractor.capability,
        platform: this.platform,
        structuredOutputMode: this.config.dispatcher.structuredOutputMode,
        resultSchema,
        toolCommandProfiles: this.config.toolCommandProfiles,
        mcpPool: this.mcpPool,
        timeoutMs,
        signal,
        onPid: (pid, pgid) => {
          this.stateStore.updateProcessInfo(runId, pid, pgid);
          this.stateStore.appendEvent(runId, 'worker_spawned', { pid, pgid });
        },
        onEvent: (ev) => {
          this.stateStore.appendEvent(runId, String(ev['type'] ?? 'worker_event'), ev);
        },
      };

      let workerOutput;
      try {
        // Fast pre-flight for subprocess pi_worker on thin hubs: avoid spawning `pi` to hang
        // against a dead local inference server when zero-model fallback can respond immediately.
        if (
          role.adapter === 'pi_worker' &&
          role.write_access !== 'isolated_worktree' &&
          backend
        ) {
          const preHealth = await backend.healthCheck(signal);
          if (!preHealth.ok) {
            workerOutput = await runZeroModelFallback(
              execCtx,
              this.stateStore,
              preHealth.error ?? 'fetch failed (backend offline)',
            );
          }
        }
        if (!workerOutput) {
          workerOutput = await adapter.execute(execCtx);
        }
      } catch (execErr) {
        // 1. Thin-hub / zero-model native fallback:
        // When a node has no running local LLM inference server (e.g. ECONNREFUSED / fetch failed)
        // and no federated compute peer took the task, gracefully execute via KestrelDock's
        // zero-model OOXML synthesizer (for office roles) or deterministic local context handoff
        // (for read-only analysis roles) instead of dead-ending on `worker_error: fetch failed`.
        const canTryZeroModelFallback =
          role.adapter !== 'tool_worker' &&
          role.write_access !== 'isolated_worktree' &&
          !signal.aborted &&
          !(execErr instanceof PolicyViolationError) &&
          isBackendUnavailableError(execErr);

        if (canTryZeroModelFallback) {
          const checkBackend = backend ?? extractor.backend;
          const health = checkBackend ? await checkBackend.healthCheck() : { ok: false };
          if (!health.ok) {
            const origMsg = execErr instanceof Error ? execErr.message : String(execErr);
            workerOutput = await runZeroModelFallback(execCtx, this.stateStore, origMsg);
          }
        }

        if (!workerOutput) {
          // 2. Optional opt-in runtime fallback (`fallback_on_error: true` on external cli_worker):
          // Triggered ONLY for idempotent non-worktree roles after primary worker retries are exhausted,
          // never for user cancellation, timeout-aborted signals, or PolicyViolationError.
          const extWorker =
            role.adapter === 'cli_worker' && role.worker_id
              ? this.workerRegistry.getWorker(role.worker_id)
              : undefined;
          const currentAttempt = this.stateStore.getTask(runId)?.attempts ?? 1;
          const hasRetriesLeft =
            role.idempotent && role.max_retries > 0 && currentAttempt <= role.max_retries;
          const canTryRuntimeFallback =
            Boolean(extWorker?.fallback_on_error) &&
            !signal.aborted &&
            !(execErr instanceof PolicyViolationError) &&
            !hasRetriesLeft;

          if (!canTryRuntimeFallback || !extWorker) {
            throw execErr;
          }

          if (!role.idempotent || role.write_access === 'isolated_worktree') {
            this.stateStore.appendEvent(runId, 'worker_fallback_skipped', {
              from: `cli_worker:${extWorker.id}`,
              reason: 'non_idempotent_role',
              originalError: execErr instanceof Error ? execErr.message : String(execErr),
            });
            throw execErr;
          }

          const genericAdapter = this.adapters.get('generic_agent');
          const fbBackend = backend ?? extractor.backend;
          const fbCapability = capability ?? extractor.capability;
          if (!(genericAdapter instanceof GenericAgentAdapter) || !fbBackend || !fbCapability) {
            throw execErr;
          }

          assertDataPolicyCompliance(role, fbBackend);
          const origMsg = execErr instanceof Error ? execErr.message : String(execErr);
          fs.appendFileSync(
            path.join(runDir, 'worker.log'),
            `[dispatcher] External worker '${extWorker.id}' failed (${origMsg}); fallback_on_error=true -> falling back to built-in generic_agent.\n`,
            'utf8',
          );
          this.stateStore.appendEvent(runId, 'worker_fallback', {
            from: `cli_worker:${extWorker.id}`,
            to: 'generic_agent',
            reason: 'worker_runtime_error',
            originalError: origMsg,
          });

          workerOutput = await genericAdapter.execute(
            {
              ...execCtx,
              backend: fbBackend,
              capability: fbCapability,
            },
            {
              enableWorkspaceTools: true,
              fallbackFrom: `cli_worker_error:${extWorker.id}`,
            },
          );
          workerOutput.sandboxType = `fallback_on_error_generic_agent:${extWorker.id}`;
        }
      }

      allArtifacts.push(...workerOutput.artifacts);

      // 3. VALIDATING (Sandwich Stage 3: VERIFY — deterministic post_pipeline + Schema check)
      const validateStart = Date.now();
      this.stateStore.transitionStatus(runId, 'validating', {
        pid: null,
        pgid: null,
      });

      let postOutcome: PostPipelineOutcome | null = null;
      if (role.post_pipeline.length > 0) {
        postOutcome = await runPostPipeline(execCtx, this.stateStore);
        allArtifacts.push(...postOutcome.artifacts);
      }

      const audit: RunAuditRecord = {
        role: role.name,
        roleConfigHash: role.configHash,
        profileName: this.config.profileName,
        profileConfigHash: this.config.profileConfigHash,
        adapterName: role.adapter,
        capability: role.capability,
        backendName: backend?.name ?? null,
        baseModelId: capability?.model_id ?? null,
        quant: capability?.quant ?? null,
        adapterId: capability?.adapter?.id ?? null,
        adapterCheckpoint: capability?.adapter?.checkpoint ?? null,
        adapterSha256: capability?.adapter?.sha256 ?? null,
        reasoningMode: capability?.reasoning_mode ?? null,
        dataPolicy: role.data_policy,
        sandboxProfile: role.sandbox_profile,
        sandboxed: workerOutput.sandboxed,
        sandboxType: workerOutput.sandboxType,
        baseRevision: workspace.baseRevision,
        isDirty: workspace.isDirty,
        l1PrefixHash: prefixPreview.l1Hash,
      };

      if (postOutcome && !postOutcome.ok) {
        const validateMs = Date.now() - validateStart;
        const metrics: TaskMetrics = {
          ...workerOutput.metrics,
          queueMs,
          prepareMs,
          validateMs,
          totalMs: Date.now() - createdMs,
        };
        this.stateStore.transitionStatus(runId, 'failed', {
          pid: null,
          pgid: null,
          audit,
          metrics,
          artifacts: allArtifacts,
          errorCode: postOutcome.errorCode ?? 'post_pipeline_failed',
          errorMessage: postOutcome.errorMessage ?? 'Post-pipeline verification failed',
        });
        finalTerminalStatus = 'failed';
        return;
      }

      // For isolated_worktree roles (Writer), deterministic post_pipeline facts always win
      let preParsed = workerOutput.structuredResult;
      if (role.write_access === 'isolated_worktree' && postOutcome) {
        const directJson = this.validator.tryExtractJsonFromText(workerOutput.rawText);
        const parsedSummary =
          directJson &&
          typeof directJson === 'object' &&
          !Array.isArray(directJson) &&
          typeof (directJson as Record<string, unknown>)['summary'] === 'string'
            ? ((directJson as Record<string, unknown>)['summary'] as string)
            : workerOutput.rawText
                .split('\n')
                .map((l) => l.replace(/^#+\s*/, '').trim())
                .find((l) => l.length > 0)
                ?.slice(0, 300) ?? `Updated ${postOutcome.changedFiles.length} file(s)`;

        preParsed = {
          summary: parsedSummary,
          changed_files: postOutcome.changedFiles,
          verification: {
            patch_scope_ok: postOutcome.patchScopeOk,
            lint_and_test_ok: postOutcome.lintAndTestOk,
            notes: postOutcome.notes.join(' | '),
          },
          patch_artifact: postOutcome.patchArtifactName,
          approval_status: 'pending_approval',
          notes: postOutcome.notes,
        };
      }

      const validation = await this.validator.validateOrExtract({
        roleName: role.name,
        schema: resultSchema,
        rawText: workerOutput.rawText,
        preParsed,
        extractorBackend:
          this.config.dispatcher.structuredOutputMode === 'extract_markdown'
            ? extractor.backend
            : undefined,
        extractorCapability:
          this.config.dispatcher.structuredOutputMode === 'extract_markdown'
            ? extractor.capability
            : undefined,
        signal,
      });

      // Grounding check: for LLM-generated reviewer/scout/tester outputs, reject fabricated/hallucinated file paths
      const isRepoGroundedRole =
        role.name === 'reviewer' ||
        role.name === 'scout' ||
        role.name === 'tester' ||
        role.result_schema.endsWith('reviewer-result.json') ||
        role.result_schema.endsWith('scout-result.json') ||
        role.result_schema.endsWith('tester-result.json');
      if (validation.valid && validation.data && !preParsed && isRepoGroundedRole) {
        const diffMentionedPaths = extractMentionedDiffPaths(prePipelineSummaryText);
        const groundingErrors = validateWorkspaceGroundedPaths({
          data: validation.data,
          workspacePath: workspace.workdir,
          allowedExtraPaths: diffMentionedPaths,
        });
        if (groundingErrors.length > 0) {
          validation.valid = false;
          validation.errors = groundingErrors;
          this.stateStore.appendEvent(runId, 'grounding_validation_failed', {
            role: role.name,
            errors: groundingErrors,
          });
        }
      }

      const validateMs = Date.now() - validateStart;

      const metrics: TaskMetrics = {
        ...workerOutput.metrics,
        queueMs,
        prepareMs,
        validateMs,
        totalMs: Date.now() - createdMs,
        modelCalls:
          (workerOutput.metrics.modelCalls ?? 0) + (validation.usedExtractor ? 1 : 0),
      };

      if (!validation.valid || !validation.data) {
        const errMsg = (validation.errors ?? ['Invalid structured output']).join('; ');
        const currentAttempt = this.stateStore.getTask(runId)?.attempts ?? 1;
        if (
          this.tryScheduleRetry({
            runId,
            role,
            adapter,
            request,
            workspacePath,
            capability,
            backend,
            timeoutMs,
            attempt: currentAttempt,
            errorCode: 'schema_validation_failed',
            errorMessage: errMsg,
          })
        ) {
          return;
        }
        this.stateStore.transitionStatus(runId, 'failed', {
          pid: null,
          pgid: null,
          audit,
          metrics,
          artifacts: allArtifacts,
          errorCode: 'schema_validation_failed',
          errorMessage: errMsg,
        });
        finalTerminalStatus = 'failed';
        return;
      }

      const summary =
        typeof validation.data['summary'] === 'string'
          ? validation.data['summary']
          : `Completed ${role.name} task`;

      if (role.write_access === 'isolated_worktree') {
        keepWorktreeForApproval = true;
        this.stateStore.updateApproval(runId, 'pending_approval');
      }

      this.stateStore.transitionStatus(runId, 'succeeded', {
        pid: null,
        pgid: null,
        summary,
        result: validation.data,
        audit,
        metrics,
        artifacts: allArtifacts,
      });
      finalTerminalStatus = 'succeeded';
    } catch (err) {
      const timedOut = this.scheduler.wasTimedOut(runId);
      const isCancelled = signal.aborted && !timedOut;
      const errorCode = timedOut
        ? 'execution_timeout'
        : isCancelled
          ? 'cancelled_by_user'
          : err instanceof PolicyViolationError
            ? err.code
            : 'worker_error';
      const errorMessage = err instanceof Error ? err.message : String(err);

      const currentTask = this.stateStore.getTask(runId);
      const currentAttempt = currentTask?.attempts ?? 1;
      const maxRetries = currentTask?.maxRetries ?? role.max_retries;
      const classification = classifyTaskFailure({
        errorCode,
        cancelled: isCancelled,
        timedOut,
        policyViolation: err instanceof PolicyViolationError,
        idempotent: role.idempotent,
        attempt: currentAttempt,
        maxRetries,
        dispatcherClosed: this.closed,
      });
      this.stateStore.appendEvent(runId, 'failure_classified', {
        attempt: currentAttempt,
        maxRetries,
        idempotent: role.idempotent,
        errorCode,
        decision: classification.decision,
        reasonCode: classification.reasonCode,
      });

      if (classification.decision === 'retry') {
        if (this.tryScheduleRetry({
          runId,
          role,
          adapter,
          request,
          workspacePath,
          capability,
          backend,
          timeoutMs,
          attempt: currentAttempt,
          errorCode,
          errorMessage,
        })) {
          return;
        }
        this.stateStore.appendEvent(runId, 'retry_declined', {
          attempt: currentAttempt,
          reasonCode: 'retry_scheduler_unavailable',
          errorCode,
        });
      } else if (classification.reasonCode === 'retry_budget_exhausted') {
        this.stateStore.appendEvent(runId, 'retry_exhausted', {
          attempt: currentAttempt,
          maxRetries,
          errorCode,
        });
      }

      this.stateStore.transitionStatus(runId, classification.terminalStatus, {
        pid: null,
        pgid: null,
        artifacts: allArtifacts.length > 0 ? allArtifacts : undefined,
        errorCode,
        errorMessage,
      });
      finalTerminalStatus = classification.terminalStatus;
    } finally {
      await cleanupWorktreeIfNeeded();
      if (finalTerminalStatus) {
        if (request.project) {
          const proj = this.projectManager.getProject(request.project);
          const doneTask = this.stateStore.getTask(runId);
          if (proj && doneTask) {
            this.projectManager.mirrorCompletedTaskToProject(proj, doneTask, this.stateStore);
          }
        }
        this.scheduler.notifyTerminal(runId, finalTerminalStatus);
      }
    }
  }

  private tryScheduleRetry(params: {
    runId: string;
    role: RoleDefinition;
    adapter: WorkerAdapter;
    request: DispatchRequest;
    workspacePath: string;
    capability?: CapabilityBinding;
    backend?: InferenceBackend;
    timeoutMs: number;
    attempt: number;
    errorCode: string;
    errorMessage: string;
  }): boolean {
    if (this.closed) return false;
    const currentTask = this.stateStore.getTask(params.runId);
    if (!currentTask) return false;
    if (this.retryTimers.has(params.runId)) return currentTask.status === 'retry_wait';
    if (!['preparing', 'running', 'validating'].includes(currentTask.status)) return false;
    const maxRetries = currentTask.maxRetries;
    if (!params.role.idempotent || maxRetries <= 0) return false;
    if (params.attempt > maxRetries) return false;

    const backoffMs = computeRetryBackoffMs(this.config.dispatcher.retryBaseDelayMs, params.attempt);
    const scheduledAtMs = Date.now();
    const retryAt = new Date(scheduledAtMs + backoffMs).toISOString();

    this.stateStore.transitionStatus(params.runId, 'retry_wait', {
      pid: null,
      pgid: null,
      errorCode: params.errorCode,
      errorMessage: params.errorMessage,
    });
    this.stateStore.appendEvent(params.runId, 'retry_scheduled', {
      attempt: params.attempt,
      maxRetries,
      idempotent: true,
      backoffMs,
      scheduledAt: new Date(scheduledAtMs).toISOString(),
      retryAt,
      reason: params.errorCode,
    });

    const adapterId = params.capability?.adapter?.id ?? 'base';
    const revKey = params.request.inputs?.base_revision ?? 'live';
    const affinityKey = `${adapterId}:${params.role.name}:${revKey}`;

    const timer = setTimeout(() => {
      this.retryTimers.delete(params.runId);
      if (this.closed) return;
      const latest = this.stateStore.getTask(params.runId);
      if (!latest || latest.status !== 'retry_wait') return;

      this.stateStore.transitionStatus(params.runId, 'queued', {
        errorCode: null,
        errorMessage: null,
      });

      void this.scheduler
        .enqueue({
          runId: params.runId,
          kind: params.adapter.kind,
          affinityKey,
          priority: currentTask.priority,
          roleKey: params.role.id,
          roleConcurrencyLimit: params.role.max_concurrent_tasks ?? null,
          enqueuedAt: Date.now(),
          timeoutMs: params.timeoutMs,
          shouldEnqueue: () => this.stateStore.getTask(params.runId)?.status === 'queued',
          execute: async (signal) => {
            await this.executeTaskLifecycle({
              runId: params.runId,
              role: params.role,
              adapter: params.adapter,
              request: params.request,
              workspacePath: params.workspacePath,
              capability: params.capability,
              backend: params.backend,
              timeoutMs: params.timeoutMs,
              signal,
            });
          },
        })
        .catch((err) => {
          const latestAfterEnqueueError = this.stateStore.getTask(params.runId);
          if (!latestAfterEnqueueError) return;
          if (latestAfterEnqueueError.status !== 'queued') {
            this.stateStore.appendEvent(params.runId, 'retry_enqueue_superseded', {
              currentStatus: latestAfterEnqueueError.status,
            });
            return;
          }
          const code =
            err instanceof QueueBackpressureError ? err.code : 'retry_enqueue_failed';
          this.stateStore.appendEvent(params.runId, 'retry_enqueue_failed', {
            errorCode: code,
          });
          this.stateStore.transitionStatus(params.runId, 'failed', {
            pid: null,
            pgid: null,
            errorCode: code,
            errorMessage: err instanceof Error ? err.message : String(err),
          });
          this.scheduler.notifyTerminal(params.runId, 'failed');
        });
    }, backoffMs);
    this.retryTimers.set(params.runId, timer);
    return true;
  }
}
