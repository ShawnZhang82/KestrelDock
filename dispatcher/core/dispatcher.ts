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
import { collectNodeResourceProfile } from './resource-profile.js';
import { classifyTaskFailure, computeRetryBackoffMs } from './task-recovery.js';
import { buildNodeWorkerHealthProfile } from './worker-health.js';
import { ToolReadinessProber } from './tool-readiness-prober.js';
import type { NodeWorkerRouteCandidateEvidence, RoleWorkerRoutePreference, SelectedRoleWorker } from './worker-candidates.js';
import { getRoleAllowedWorkers, getRoleDefaultWorkerRef, parseWorkerRef } from './worker-registry.js';
import { buildNodeCapabilitySnapshotFromSources } from './node-capability-sources.js';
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

export interface DispatchRuntimeOptions {
  readOnlyMode?: boolean;
  allowedWorkspaces?: string[];
  /** Internal trusted metadata supplied by server/CLI entrypoints, never read from task payload. */
  auditContext?: Partial<TaskAuditContext>;
  /** Trusted internal parent constraints; never populated from a task payload. */
  inheritedCapabilityRequirements?: NodeCapabilityRequirementSetV1;
  /** Optional explicit session ID (e.g. from dispatchInSession) to attach the task directly. */
  sessionId?: string;
}

const MAX_REMOTE_BATCH_NODE_FANOUT = 8;
const MAX_REMOTE_PER_NODE_TASK_FANOUT = 4;

interface AgentRoutingDecision {
  agentId: string | null;
  agentVersion: string | null;
  routeStatus: 'exact' | 'partial' | 'pinned' | null;
}

interface BatchRoutingState {
  virtualLoadByNode: Map<string, NodeVirtualLoadDelta>;
  backendChecksPromise?: Promise<BackendHealth[]>;
  localCapacityPromise?: Promise<Awaited<ReturnType<LifecycleManager['readFilesystemCapacity']>>>;
}

interface PlannedRemoteDispatchItem {
  kind: 'remote';
  targetNodeId: string;
  remotePayload: Record<string, unknown>;
  agentRouting: AgentRoutingDecision;
  activeProject: ProjectRecord | null;
  auditContext: TaskAuditContext;
  inheritedCapabilityRequirements?: NodeCapabilityRequirementSetV1;
}

interface PlannedLocalDispatchItem {
  kind: 'local';
  role: RoleDefinition;
  rawRecord: Record<string, unknown>;
  callerProvidedRole: boolean;
  requestedAgentId: unknown;
  requestedAgentVersion: unknown;
  agentRequirements: unknown;
  selectedAgentId: string | null;
  selectedAgentVersion: string | null;
  agentRoutePlan: AgentRoutePlan | null;
  agentRouteStatus: 'exact' | 'partial' | 'pinned' | null;
  activeProject: ProjectRecord | null;
  requestedNode: string | undefined;
  plannedWorker?: SelectedRoleWorker;
  routeRequirements?: NodeCapabilityRequirementSetV1;
  routeCandidates?: NodeWorkerRouteCandidateEvidence[];
  auditContext: TaskAuditContext;
  dispatchOpts: DispatchRuntimeOptions;
}

type PlannedDispatchItem = PlannedRemoteDispatchItem | PlannedLocalDispatchItem;

function recordBatchVirtualLoad(
  state: BatchRoutingState,
  targetNodeId: string,
  role?: RoleDefinition,
): void {
  const prev = state.virtualLoadByNode.get(targetNodeId) ?? {};
  if (!role) {
    state.virtualLoadByNode.set(targetNodeId, {
      ...prev,
      queued: (prev.queued ?? 0) + 1,
    });
  } else if (role.adapter === 'tool_worker') {
    state.virtualLoadByNode.set(targetNodeId, {
      ...prev,
      activeTool: (prev.activeTool ?? 0) + 1,
    });
  } else {
    state.virtualLoadByNode.set(targetNodeId, {
      ...prev,
      activeModel: (prev.activeModel ?? 0) + 1,
    });
  }
}

async function runWithBoundedConcurrency<T>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(maxConcurrency, items.length));
  let cursor = 0;
  let firstError: unknown = null;
  const runWorker = async (): Promise<void> => {
    while (firstError === null) {
      const idx = cursor++;
      if (idx >= items.length) break;
      try {
        await worker(items[idx]!, idx);
      } catch (err) {
        if (firstError === null) firstError = err;
        break;
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  if (firstError !== null) throw firstError;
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
  const initiatorId = safeAuditValue(input?.initiatorId, 128, /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/);
  const tenantId = input?.tenantId === null
    ? null
    : (isValidTenantId(input?.tenantId)
      ? input!.tenantId!
      : deriveTenantIdFromPrincipal(initiatorId));
  return {
    traceId: safeAuditValue(input?.traceId, 96, /^[A-Za-z0-9][A-Za-z0-9._:-]{7,95}$/)
      ?? safeAuditValue(input?.correlationId, 96, /^[A-Za-z0-9][A-Za-z0-9._:-]{7,95}$/)
      ?? randomUUID(),
    correlationId: safeAuditValue(input?.correlationId, 96, /^[A-Za-z0-9][A-Za-z0-9._:-]{7,95}$/) ?? randomUUID(),
    initiator,
    initiatorId,
    tenantId,
    ...(input?.platformOperator === true && tenantId === null ? { platformOperator: true } : {}),
    originNodeId: safeAuditValue(input?.originNodeId, 64, /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/) ?? localNodeId,
    parentRunId: safeAuditValue(input?.parentRunId, 128, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
    workflowId: safeAuditValue(input?.workflowId, 128, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
    workflowNodeId: safeAuditValue(input?.workflowNodeId, 48, /^[a-z][a-z0-9_-]{0,47}$/),
    agentId: safeAuditValue(input?.agentId, 128, /^(?:[a-z][a-z0-9_-]{0,47}|(?:builtin|role):[a-z][a-z0-9_-]{0,47}\/[a-z][a-z0-9_-]{0,47})$/),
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
  fulfillment: TaskFulfillment;
  execution_mode: TaskExecutionMode;
  degradation_reason: string | null;
  fallback_plan_id: string | null;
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
  agent_id?: string | null;
  agent_version?: string | null;
  agent_route_status?: 'exact' | 'partial' | 'pinned' | null;
  task_contract?: {
    contract_id: string;
    contract_hash: string;
    execution_mode: PersistedTaskContractRecord['executionMode'];
    placement_scope: PersistedTaskContractRecord['placementScope'];
    placement_strategy: PersistedTaskContractRecord['placementStrategy'];
    frozen_at: string;
  } | null;
  agent_checkpoint?: AgentExecutionCheckpointRecord | null;
  agent_plan?: PersistedAgentLocalPlanRecord | null;
  verification_result?: PersistedVerificationResultRecord | null;
  recovery_plan?: PersistedRecoveryPlanRecord | null;
}

export interface AgentCatalogEntryView {
  id: string;
  version: string;
  active_version: string;
  role: string;
  description: string;
  source: AgentRegistryEntry['source'];
  enabled: boolean;
  effective_enabled: boolean;
  compatible: boolean;
  compatibility_reason: string | null;
  deprecated: boolean;
  rollout_candidate: boolean;
  versions_count: number;
  declared_capability: {
    role: string;
    adapter: string | null;
    capability: string | null;
    backend: string | null;
    model_id: string | null;
    permission_tier: string;
    write_access: string;
    data_policy: string;
    sandbox_profile: string;
    built_in_tools: string[];
    mcp_tools: Array<{ server: string; allow: string[] }>;
    max_turns: number | null;
    max_retries: number | null;
    timeout_seconds: number | null;
  };
  verified_runtime_readiness: {
    overall_status: AgentCapabilityProfile['overall_status'];
    verification_requested: boolean;
    role: AgentCapabilityProfile['verified']['role'] | null;
    built_in_tools: AgentCapabilityProfile['verified']['built_in_tools'] | null;
    mcp_tools: AgentCapabilityProfile['verified']['mcp_tools'] | null;
    worker: AgentCapabilityProfile['verified']['worker'] | null;
    backend: AgentCapabilityProfile['verified']['backend'] | null;
    context_limits: AgentCapabilityProfile['verified']['context_limits'] | null;
  };
  links: {
    capabilities: string;
    quality_report: string;
    versions: string;
    runs: string;
  };
}

export interface AgentRunSummaryView {
  run_id: string;
  agent_id: string | null;
  agent_version: string | null;
  role: string;
  status: TaskStatus;
  node_id: string;
  trace_id: string | null;
  parent_run_id: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  summary: string | null;
  error: { code: string; message: string } | null;
  stop_reason: string | null;
  turns_used: number | null;
  tool_calls_used: number | null;
  tokens_used: number | null;
  child_runs_count: number;
  artifacts_count: number;
  verification_outcome: PersistedVerificationResultRecord['outcome'] | null;
  recovery_action: PersistedRecoveryPlanRecord['action'] | null;
  links: {
    detail: string;
    trace_timeline: string | null;
    quality_report: string;
  };
}

export interface AgentRunDetailView {
  run: TaskSummaryView;
  agent_id: string | null;
  agent_version: string | null;
  role: string;
  status: TaskStatus;
  node_id: string;
  trace_id: string | null;
  parent_run_id: string | null;
  stop_reason: string | null;
  contract_summary: {
    contract_id: string;
    contract_hash: string;
    execution_mode: string;
    placement_scope: string;
    placement_strategy: string;
    objective: string | null;
    acceptance_criteria: string[];
    budget: Record<string, unknown> | null;
    permission_scope: Record<string, unknown> | null;
    frozen_at: string;
  } | null;
  plan_summary: PersistedAgentLocalPlanRecord | null;
  checkpoint: AgentExecutionCheckpointRecord | null;
  child_runs: Array<{
    run_id: string;
    agent_id: string | null;
    agent_version: string | null;
    role: string;
    status: TaskStatus;
    created_at: string;
    finished_at: string | null;
    stop_reason: string | null;
  }>;
  artifacts: ArtifactEntry[];
  verification_result: PersistedVerificationResultRecord | null;
  recovery_plan: PersistedRecoveryPlanRecord | null;
  links: {
    trace_timeline: string | null;
    quality_report: string;
    task_events: string;
  };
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
  public readonly agentRegistry: AgentRegistry;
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
  private readonly executionFabric?: ExecutionFabricHook;
  public readonly workflowCoordinator: WorkflowPlatformCoordinator;
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly activeAgentWorkflowRuns = new Map<string, Promise<void>>();
  private readonly cancelledAgentWorkflows = new Set<string>();
  private readonly backendHealthStates = new Map<string, boolean>();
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
    this.nodeFederation =
      overrides.nodeFederation ??
      new NodeFederationManager(this.config.paths.nodesFile, {
        localNodeId: new GatewayAuthStore(this.config.paths.gatewayFile).peekNodeId(),
      });
    this.releaseUpgrader = new ReleaseUpgradeManager({
      projectRoot: this.config.projectRoot,
      nodesFilePath: this.config.paths.nodesFile,
      userDataDir: this.config.paths.userDataDir,
      listRegisteredNodes: () => this.nodeFederation.listNodes(),
      probeAllNodes: (opts) => this.nodeFederation.probeAllNodes(opts),
      createBackup: (outDir) => this.createBackup(outDir),
      ...(process.env['KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL']?.trim() ? {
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
          const downloadOrigin = process.env['KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL']!.trim().replace(/\/+$/, '');
          const credential = new GatewayAuthStore(this.config.paths.gatewayFile).getEffectiveMasterToken();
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
    );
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
    this.nodeFederation.setOperationsEventSink((event) => {
      try { this.stateStore.recordOperationsEvent(event); } catch { /* observability must not alter federation behavior */ }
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
      capabilityBindings: this.config.capabilityBindings,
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
      cancelTask: (runId) => this.cancelTask(runId),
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
    return this.deploymentProviders.map((provider) => provider.provider);
  }

  /**
   * Secret-free transport readiness diagnostic for a registered node.
   * Distinguishes missing provider, missing/mismatched transport binding,
   * missing/unresolvable credentials, and disabled/readonly node state.
   */
  public diagnoseDeploymentTransport(nodeId: string): {
    node_id: string;
    registered_providers: readonly string[];
    ok: boolean;
    provider?: string;
    endpoint_url?: string;
    reason_code?:
      | 'node_not_found'
      | 'node_disabled'
      | 'node_readonly'
      | 'missing_transport_binding'
      | 'provider_unavailable'
      | 'transport_binding_mismatch'
      | 'missing_credentials'
      | 'invalid_endpoint';
  } {
    const registeredProviders = this.getRegisteredDeploymentProviders();
    const node = this.nodeFederation.getNode(nodeId);
    if (!node) {
      return { node_id: nodeId, registered_providers: registeredProviders, ok: false, reason_code: 'node_not_found' };
    }
    if (!node.enabled) {
      return { node_id: nodeId, registered_providers: registeredProviders, ok: false, reason_code: 'node_disabled' };
    }
    if (node.readonly_only) {
      return { node_id: nodeId, registered_providers: registeredProviders, ok: false, reason_code: 'node_readonly' };
    }
    const binding = node.deployment_transport;
    if (!binding) {
      return {
        node_id: nodeId,
        registered_providers: registeredProviders,
        ok: false,
        reason_code: 'missing_transport_binding',
      };
    }
    if (!registeredProviders.includes(binding.provider)) {
      return {
        node_id: nodeId,
        registered_providers: registeredProviders,
        ok: false,
        provider: binding.provider,
        reason_code: 'provider_unavailable',
      };
    }
    if (binding.provider === 'kdk_agent') {
      const diag = this.nodeFederation.diagnoseKdkAgentDeploymentEndpoint(binding.control_channel_id, nodeId);
      if (!diag.ok) {
        return {
          node_id: nodeId,
          registered_providers: registeredProviders,
          ok: false,
          provider: binding.provider,
          reason_code: diag.reasonCode,
        };
      }
      return {
        node_id: nodeId,
        registered_providers: registeredProviders,
        ok: true,
        provider: binding.provider,
        endpoint_url: diag.url,
      };
    }
    return {
      node_id: nodeId,
      registered_providers: registeredProviders,
      ok: true,
      provider: binding.provider,
    };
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
      this.claimDispatcherPidFile(pidFilePath);
      // P19 Track A: best-effort stale sandbox/worktree cleanup on startup (never blocks init)
      await this.runRuntimeHygiene({ dryRun: false }).catch(() => null);
    } else {
      this.recoveredRunIds = [];
    }
    await this.scheduler.refreshResourcePressure(true);
    this.modelProber?.startBackgroundLoop();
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
    const activeRunIds = new Set<string>();
    for (const status of ['queued', 'preparing', 'running', 'validating', 'retry_wait'] as const) {
      for (const t of this.stateStore.listTasks({ status, limit: 500 })) {
        activeRunIds.add(t.runId);
      }
    }
    for (const t of this.stateStore.listTasks({ status: 'succeeded', limit: 200 })) {
      if (t.approvalStatus === 'pending_approval' && t.worktreePath) {
        activeRunIds.add(t.runId);
      }
    }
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
  }): Promise<UpgradeJobStatus> {
    return this.releaseUpgrader.startUpgrade(options);
  }

  public getReleaseUpgradeStatus(): UpgradeJobStatus {
    return this.releaseUpgrader.getStatus();
  }

  private canUseDeploymentCoreForSsh(nodeId: string): boolean {
    if (!this.deploymentProviders.some((p) => p.provider === 'ssh')) {
      return false;
    }
    const registeredNodes = this.nodeFederation.listNodes();
    const profilesPath = path.join(path.dirname(this.config.paths.nodesFile), 'deployment-profiles.yaml');
    const profileStore = new DeploymentProfileStore(profilesPath);
    const profile = profileStore.getProfile(nodeId, registeredNodes);
    if (!profile) return false;
    const hasHostKey = profile.secret_refs.some((ref) => ref.purpose === 'ssh_host_key');
    const hasIdentity = profile.secret_refs.some((ref) => ref.purpose === 'ssh_identity');
    return hasHostKey && hasIdentity;
  }

  private resolveDeploymentCoreTarget(params: {
    nodeId: string;
    platform: UpgradeTargetPlatform;
    arch?: string;
  }) {
    const registeredNodes = this.nodeFederation.listNodes();
    const node = registeredNodes.find((n) => n.id === params.nodeId);
    if (!node) {
      throw new Error(`Registered node '${params.nodeId}' not found in Hub registry.`);
    }

    const profilesPath = path.join(path.dirname(this.config.paths.nodesFile), 'deployment-profiles.yaml');
    const profileStore = new DeploymentProfileStore(profilesPath);
    const existingProfile = profileStore.getProfile(params.nodeId, registeredNodes);

    const osKey: 'linux' | 'macos' | 'windows' =
      existingProfile?.platform.os ??
      (params.platform === 'windows' ? 'windows' : params.platform === 'macos' ? 'macos' : 'linux');
    const adapterKey: DeploymentProfileV1['adapter'] =
      existingProfile?.adapter ??
      (osKey === 'windows'
        ? 'windows_scheduled_task'
        : osKey === 'macos'
          ? 'macos_launchd'
          : 'linux_systemd');
    const managerKey: DeploymentProfileV1['install']['service_manager'] =
      existingProfile?.install.service_manager ??
      (osKey === 'windows'
        ? 'scheduled_task'
        : osKey === 'macos'
          ? 'launchd'
          : 'systemd');
    const serviceName =
      existingProfile?.install.service_name ??
      (osKey === 'windows'
        ? 'KestrelDockServe'
        : osKey === 'macos'
          ? 'com.kestreldock.serve'
          : 'kdk-serve.service');
    const resolvedRoot = resolveDeploymentInstallRoot(osKey, existingProfile?.install.install_root);

    const effectiveProfile: DeploymentProfileV1 = existingProfile
      ? {
          ...existingProfile,
          install: {
            ...existingProfile.install,
            install_root: resolvedRoot.path,
          },
        }
      : {
          schema_version: 1,
          node_id: params.nodeId,
          owner: { scope: 'platform' },
          deploy_enabled: !node.readonly_only && node.enabled,
          purpose: 'production',
          platform: {
            os: osKey,
            architecture: params.arch ?? 'x64',
            runtime: managerKey,
          },
          adapter: adapterKey,
          channel: 'stable',
          install: {
            service_name: serviceName,
            service_manager: managerKey,
            install_root: resolvedRoot.path,
          },
          secret_refs: [],
        };

    const effectiveNode = node.deployment_transport
      ? node
      : {
          ...node,
          deployment_transport: {
            provider: 'kdk_agent' as const,
            control_channel_id: `federation:${node.id}`,
          },
        };

    const binding = resolveTrustedDeploymentTransportBinding(effectiveNode, effectiveProfile);
    const provider = selectDeploymentTransportProvider(effectiveProfile, binding, this.deploymentProviders);
    return { profile: effectiveProfile, binding, provider };
  }

  private buildDeploymentVerificationCallbacks(params: {
    nodeId: string;
    providerKind: 'kdk_agent' | 'ssh';
    releaseId: string;
    targetVersion: string;
    expectedCommit: string;
    previousVersion: string | null;
    previousCommit: string | null;
    allowDowngrade: boolean;
  }): Parameters<DeploymentCore['deployRelease']>[2] {
    const fullCommitRe = /^[a-f0-9]{40}$/i;
    const expectedCommitNorm = params.expectedCommit.trim().toLowerCase();
    return {
      allowDowngrade: params.allowDowngrade,
      previousVersion: params.previousVersion,
      previousCommit: params.previousCommit,
      waitForPostActivate: async () => {
        const deadline = Date.now() + 45_000;
        await new Promise((r) => setTimeout(r, 800));
        while (Date.now() < deadline) {
          const probe = await this.nodeFederation
            .probeNode(params.nodeId, { forceRefresh: true, timeoutMs: 4_000 })
            .catch(() => null);
          if (probe?.online && !probe.healthTelemetryInvalid && probe.info) {
            const runtime = probe.info.deployment_runtime;
            if (runtime?.last_switch_status === 'rolled_back') {
              throw new Error(
                `Node '${params.nodeId}' Watchdog rolled back release '${params.releaseId}': ${runtime.last_switch_reason ?? 'startup_failed'}`,
              );
            }
            const observedCommit =
              typeof probe.info.git_commit === 'string' ? probe.info.git_commit.trim().toLowerCase() : '';
            const versionMatches = probe.info.version === params.targetVersion;
            const commitMatches = fullCommitRe.test(observedCommit) && observedCommit === expectedCommitNorm;
            const runtimeMatches =
              params.providerKind !== 'kdk_agent' ||
              (runtime?.managed === true &&
                runtime.active_release === params.releaseId &&
                (runtime.pending_release === null || runtime.pending_release === undefined));
            if (versionMatches && commitMatches && runtimeMatches) {
              return;
            }
          }
          await new Promise((r) => setTimeout(r, 1_000));
        }
        throw new Error('post_activate_verification_timeout');
      },
      waitForPostRollback: async ({ previousVersion, previousCommit, failedReleaseId, failedCommit }) => {
        const deadline = Date.now() + 45_000;
        const prevCommitNorm =
          previousCommit && fullCommitRe.test(previousCommit.trim()) ? previousCommit.trim().toLowerCase() : null;
        const failedCommitNorm = fullCommitRe.test(failedCommit.trim()) ? failedCommit.trim().toLowerCase() : null;
        let lastOnline = false;
        let lastCommit: string | undefined;
        await new Promise((r) => setTimeout(r, 800));
        while (Date.now() < deadline) {
          const probe = await this.nodeFederation
            .probeNode(params.nodeId, { forceRefresh: true, timeoutMs: 4_000 })
            .catch(() => null);
          if (probe?.online && !probe.healthTelemetryInvalid && probe.info) {
            lastOnline = true;
            const rawCommit = typeof probe.info.git_commit === 'string' ? probe.info.git_commit.trim().toLowerCase() : '';
            if (rawCommit) lastCommit = rawCommit;
            const runtime = probe.info.deployment_runtime;
            const noPending = runtime?.pending_release === null || runtime?.pending_release === undefined;
            const notFailedRelease =
              params.providerKind !== 'kdk_agent' || runtime?.active_release !== failedReleaseId;
            const versionOk = !previousVersion || probe.info.version === previousVersion;
            const commitOk = fullCommitRe.test(rawCommit) &&
              (!failedCommitNorm || rawCommit !== failedCommitNorm) &&
              (!prevCommitNorm || rawCommit === prevCommitNorm);
            if (noPending && notFailedRelease && versionOk && commitOk) {
              return { verified: true, observedCommit: rawCommit, health: 'healthy' };
            }
          }
          await new Promise((r) => setTimeout(r, 1_000));
        }
        return {
          verified: false,
          ...(lastCommit ? { observedCommit: lastCommit } : {}),
          health: lastOnline ? 'unhealthy' : 'unknown',
        };
      },
    };
  }

  private async upgradeRemoteNodeViaDeploymentCore(params: {
    nodeId: string;
    targetTag: string;
    targetVersion: string;
    platform: UpgradeTargetPlatform;
    arch?: string;
    artifactRef: string;
    expectedSha256: string;
    expectedCommit: string;
    allowDowngrade?: boolean;
  }): Promise<{ message: string }> {
    const fullCommitRe = /^[a-f0-9]{40}$/i;
    const expectedCommit = params.expectedCommit.trim().toLowerCase();
    if (!fullCommitRe.test(expectedCommit)) {
      throw new Error(`Invalid expectedCommit for '${params.nodeId}': full 40-char hex commit is required.`);
    }
    const target = this.resolveDeploymentCoreTarget({
      nodeId: params.nodeId,
      platform: params.platform,
      arch: params.arch,
    });
    const preProbe = await this.nodeFederation
      .probeNode(params.nodeId, { forceRefresh: true, timeoutMs: 4_000 })
      .catch(() => null);
    const previousVersion = preProbe?.info?.version ?? null;
    const rawPrevCommit = preProbe?.info?.git_commit;
    const previousCommit =
      typeof rawPrevCommit === 'string' && fullCommitRe.test(rawPrevCommit.trim())
        ? rawPrevCommit.trim().toLowerCase()
        : null;

    const releaseId = params.targetTag.startsWith('v') ? params.targetTag : `v${params.targetVersion}`;
    const lockManager = new DeploymentLockManager(path.join(this.config.paths.userDataDir, 'deploy-locks'));
    const core = new DeploymentCore({ lockManager });

    const verifyCallbacks = this.buildDeploymentVerificationCallbacks({
      nodeId: params.nodeId,
      providerKind: target.binding.provider,
      releaseId,
      targetVersion: params.targetVersion,
      expectedCommit,
      previousVersion,
      previousCommit,
      allowDowngrade: params.allowDowngrade === true,
    });

    const outcome = await core.deployRelease(
      target,
      {
        releaseId,
        artifactRef: params.artifactRef,
        manifestSha256: params.expectedSha256,
        artifact: {
          version: params.targetVersion,
          gitCommit: expectedCommit,
          platform: 'any',
          arch: 'any',
          sha256: params.expectedSha256,
        },
      },
      {
        ...verifyCallbacks,
        runId: `upgrade_${params.nodeId}_${releaseId}`,
      },
    );

    if (!outcome.ok) {
      throw new Error(
        `DeploymentCore upgrade of '${params.nodeId}' to ${releaseId} failed (${outcome.error_code ?? 'unknown'}; rollback_attempted=${outcome.rollback_attempted}, rollback_verified=${outcome.rollback_verified}).`,
      );
    }

    return {
      message: `Upgraded to ${releaseId} cleanly via DeploymentCore (${target.binding.provider}, adapter=${outcome.adapter}, commit=${expectedCommit.slice(0, 12)}).`,
    };
  }

  private async executeFleetRolloutViaDeploymentCore(params: {
    nodes: Array<{
      nodeId: string;
      platform: UpgradeTargetPlatform;
      arch?: string;
      deployMethod: 'ssh_release' | 'federation_agent';
    }>;
    targetTag: string;
    targetVersion: string;
    artifactRef: string;
    expectedSha256: string;
    expectedCommit: string;
    allowDowngrade?: boolean;
    canaryNodeId?: string;
    batchSize?: number;
  }): Promise<RolloutExecutionReport> {
    const fullCommitRe = /^[a-f0-9]{40}$/i;
    const expectedCommit = params.expectedCommit.trim().toLowerCase();
    if (!fullCommitRe.test(expectedCommit)) {
      throw new Error('Invalid expectedCommit for fleet rollout: full 40-char hex commit is required.');
    }
    const releaseId = params.targetTag.startsWith('v') ? params.targetTag : `v${params.targetVersion}`;
    const lockManager = new DeploymentLockManager(path.join(this.config.paths.userDataDir, 'deploy-locks'));
    const core = new DeploymentCore({ lockManager });
    const rolloutController = new DeploymentRolloutController(core);

    const targetsByChannel = new Map<DeploymentProfileV1['channel'], Array<ReturnType<KestrelDockDispatcher['resolveDeploymentCoreTarget']>>>();
    const prevByNode = new Map<string, { version: string | null; commit: string | null }>();
    const resolutionErrors: RolloutNodeReport[] = [];

    for (const item of params.nodes) {
      try {
        const target = this.resolveDeploymentCoreTarget({
          nodeId: item.nodeId,
          platform: item.platform,
          arch: item.arch,
        });
        const preProbe = await this.nodeFederation
          .probeNode(item.nodeId, { forceRefresh: true, timeoutMs: 4_000 })
          .catch(() => null);
        const rawPrevCommit = preProbe?.info?.git_commit;
        prevByNode.set(item.nodeId, {
          version: preProbe?.info?.version ?? null,
          commit:
            typeof rawPrevCommit === 'string' && fullCommitRe.test(rawPrevCommit.trim())
              ? rawPrevCommit.trim().toLowerCase()
              : null,
        });
        const list = targetsByChannel.get(target.profile.channel) ?? [];
        list.push(target);
        targetsByChannel.set(target.profile.channel, list);
      } catch (err) {
        resolutionErrors.push({
          node_id: item.nodeId,
          phase: 'canary',
          channel: 'stable',
          status: 'failed',
          version: params.targetVersion,
          expected_commit: expectedCommit,
          error_code: err instanceof Error ? err.message.slice(0, 160) : 'target_resolution_failed',
        });
      }
    }

    const channelOrder: DeploymentProfileV1['channel'][] = ['canary', 'beta', 'stable', 'development'];
    const allReports: RolloutNodeReport[] = [...resolutionErrors];
    let halted = resolutionErrors.length > 0;
    let canaryNodeId: string | null = null;

    for (const channel of channelOrder) {
      const targets = targetsByChannel.get(channel);
      if (!targets || targets.length === 0) continue;
      if (halted) {
        for (const t of targets) {
          allReports.push({
            node_id: t.profile.node_id,
            phase: 'batch',
            channel,
            status: 'skipped_fail_stop',
            version: params.targetVersion,
            expected_commit: expectedCommit,
            error_code: 'halted_after_channel_failure',
          });
        }
        continue;
      }

      const explicitCanary =
        params.canaryNodeId && targets.some((t) => t.profile.node_id === params.canaryNodeId)
          ? params.canaryNodeId
          : undefined;
      const report = await rolloutController.executeRollout({
        channel,
        release: {
          releaseId,
          artifactRef: params.artifactRef,
          manifestSha256: params.expectedSha256,
          artifact: {
            version: params.targetVersion,
            gitCommit: expectedCommit,
            platform: 'any',
            arch: 'any',
            sha256: params.expectedSha256,
          },
        },
        targets,
        canaryNodeId: explicitCanary,
        batchSize: params.batchSize ?? 1,
        runIdPrefix: `upgrade_${releaseId}_${channel}`,
        getDeployOptions: (target) => {
          const prev = prevByNode.get(target.profile.node_id) ?? { version: null, commit: null };
          return this.buildDeploymentVerificationCallbacks({
            nodeId: target.profile.node_id,
            providerKind: target.binding.provider,
            releaseId,
            targetVersion: params.targetVersion,
            expectedCommit,
            previousVersion: prev.version,
            previousCommit: prev.commit,
            allowDowngrade: params.allowDowngrade === true,
          });
        },
      });
      if (!canaryNodeId) canaryNodeId = report.canary_node_id;
      allReports.push(...report.nodes);
      if (!report.ok || report.halted_on_failure) {
        halted = true;
      }
    }

    const succeededCount = allReports.filter((r) => r.status === 'succeeded').length;
    const failedCount = allReports.filter((r) => r.status === 'failed' || r.status === 'channel_mismatch').length;
    const skippedCount = allReports.filter((r) => r.status === 'skipped_fail_stop').length;

    return {
      ok: failedCount === 0 && skippedCount === 0,
      channel: targetsByChannel.size === 1 ? [...targetsByChannel.keys()][0]! : 'stable',
      release_id: releaseId,
      version: params.targetVersion,
      expected_commit: expectedCommit,
      canary_node_id: canaryNodeId,
      halted_on_failure: halted,
      succeeded_count: succeededCount,
      failed_count: failedCount,
      skipped_count: skippedCount,
      nodes: allReports,
    };
  }

  public async verifyFleetHealth(options: {
    forceRefresh?: boolean;
  } = {}): Promise<FleetHealthVerificationReport> {
    const status = await this.getStatus({ recordObservations: false, probeToolReadiness: true });
    const remoteProbes = await this.nodeFederation.probeAllNodes({
      forceRefresh: options.forceRefresh !== false,
      enabledOnly: true,
    });
    return buildFleetHealthVerification({
      hubNodeId: this.nodeFederation.localNodeId,
      localEdition: getRuntimeEditionProfile(),
      localPressure: status.scheduler.pressureLevel,
      localWorkerHealth: status.worker_health,
      remoteProbes,
    });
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
    return this.stateStore.updateSession(sessionId, patch, tenantId);
  }

  public deleteSession(sessionId: string, tenantId?: string): { deleted: boolean; sessionId: string } {
    return this.stateStore.deleteSession(sessionId, tenantId);
  }

  public getSessionTimeline(sessionId: string, tenantId?: string): {
    session: SessionRecord;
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
    const tasks = this.stateStore.listTasksForSession(sessionId, tenantId, 100);
    return {
      session,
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
      tenantId?: string;
    } = {},
  ) {
    const session = this.stateStore.getSession(sessionId, options.tenantId);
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
        ...(options.tenantId ? { tenantId: options.tenantId } : {}),
      },
    });
    if (view?.run_id) {
      this.stateStore.attachTaskToSession(view.run_id, sessionId);
    }
    return { session: this.stateStore.getSession(sessionId, options.tenantId), task: view };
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

  public waitForWorkflowRun(runId: string, timeoutSeconds = 25, tenantId?: string) {
    return this.workflowCoordinator.waitForWorkflowRun(runId, timeoutSeconds, tenantId);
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
    decision: { status: 'approved' | 'rejected'; approverId: string; note?: string },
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

  /**
   * P14.3 — Creates or revises a bounded, hashed local execution plan attached to a task.
   */
  public updateTaskLocalPlan(
    runId: string,
    input: {
      planId?: string;
      steps: readonly AgentPlanStepRecord[];
      revisionReason?: string;
      maxRevisions?: number;
    },
    callerTenantId?: string | null,
  ): PersistedAgentLocalPlanRecord {
    if (!this.executionFabric) {
      throw new PolicyViolationError(
        'pro_feature_required',
        'Agent local planning requires the Pro Agent Execution Fabric',
      );
    }
    const task = this.stateStore.getTask(runId);
    if (!task) {
      throw new PolicyViolationError('task_not_found', `Task '${runId}' not found`);
    }
    if (callerTenantId !== undefined && callerTenantId !== null && task.auditContext?.tenantId !== callerTenantId) {
      throw new PolicyViolationError('task_not_found', `Task '${runId}' not found`);
    }
    if (!task.taskContract) {
      throw new PolicyViolationError(
        'invalid_task_contract',
        `Task '${runId}' does not have a frozen TaskContractV1`,
      );
    }
    const res = this.executionFabric.createOrReviseLocalPlan({
      runId,
      contractRecord: task.taskContract,
      previousPlan: task.agentPlan ?? null,
      planId: input.planId,
      steps: input.steps,
      revisionReason: input.revisionReason,
      maxRevisions: input.maxRevisions,
    });
    if (!res.ok) {
      throw new PolicyViolationError(res.code, res.message);
    }
    this.stateStore.updateAgentPlan(runId, res.plan);
    this.stateStore.appendEvent(runId, 'agent_plan_updated', {
      planId: res.plan.planId,
      revision: res.plan.revision,
      planHash: res.plan.planHash,
      stepCount: res.plan.steps.length,
      ...(res.plan.revisionReason ? { revisionReason: res.plan.revisionReason } : {}),
    });
    return res.plan;
  }

  /**
   * P14.3 — Evaluates and dispatches a bounded child Agent delegation strictly through
   * KestrelDock Dispatcher, enforcing parent TaskContract inheritance, depth/concurrency/budget
   * limits, trace propagation, artifact reference passing, and anti-bypass network guards.
   */
  public async delegateChildTask(
    parentRunId: string,
    input: {
      targetAgentId?: string;
      role?: string;
      task: string;
      childContract?: Record<string, unknown>;
      inputs?: DispatchRequest['inputs'];
      artifactReferences?: readonly DelegationArtifactRefInput[];
      transportChannel?: 'kdk_dispatcher' | 'direct_http' | 'direct_socket' | 'peer_rpc';
      directEndpointUrl?: string;
      delegationAuthorized?: boolean;
      requestedBoundaryChange?: boolean;
      policy?: Partial<DelegationPolicyInput>;
      wait_seconds?: number;
    },
    dispatchOpts: DispatchRuntimeOptions = {},
  ): Promise<{
    decision: 'approved' | 'escalated' | 'denied';
    escalation_reason?: string;
    issues: ReadonlyArray<{ code: string; path: string; message: string }>;
    envelope_hash?: string;
    depth?: number;
    child_task: TaskSummaryView | null;
  }> {
    if (!this.executionFabric) {
      throw new PolicyViolationError(
        'pro_feature_required',
        'Agent delegation requires the Pro Agent Execution Fabric',
      );
    }
    const parentTask = this.stateStore.getTask(parentRunId);
    if (!parentTask) {
      throw new PolicyViolationError('task_not_found', `Parent task '${parentRunId}' not found`);
    }
    const callerTenantId = dispatchOpts.auditContext?.tenantId;
    if (callerTenantId !== undefined && callerTenantId !== null && parentTask.auditContext?.tenantId !== callerTenantId) {
      throw new PolicyViolationError('task_not_found', `Parent task '${parentRunId}' not found`);
    }
    if (!parentTask.taskContract) {
      throw new PolicyViolationError(
        'invalid_task_contract',
        `Parent task '${parentRunId}' does not have a frozen TaskContractV1`,
      );
    }

    // Compute delegation depth by walking parentRunId ancestry in SQLite
    let currentDepth = 0;
    let cursorParent = parentTask.auditContext?.parentRunId ?? null;
    const seenAncestors = new Set<string>([parentRunId]);
    while (cursorParent && !seenAncestors.has(cursorParent) && currentDepth < 32) {
      seenAncestors.add(cursorParent);
      currentDepth += 1;
      cursorParent = this.stateStore.getTask(cursorParent)?.auditContext?.parentRunId ?? null;
    }

    const existingChildren = this.stateStore.listChildTasks(parentRunId);
    const activeChildrenCount = existingChildren.filter(
      (c) => !TERMINAL_TASK_STATUSES.has(c.status),
    ).length;
    const elapsedWallTimeMs = Math.max(
      0,
      Date.now() - Date.parse(parentTask.startedAt ?? parentTask.createdAt),
    );
    const consumedTokens =
      (parentTask.agentCheckpoint?.tokensUsed ?? 0) +
      existingChildren.reduce((sum, c) => sum + (c.agentCheckpoint?.tokensUsed ?? 0), 0);
    const consumedToolCalls =
      (parentTask.agentCheckpoint?.toolCallsUsed ?? 0) +
      existingChildren.reduce((sum, c) => sum + (c.agentCheckpoint?.toolCallsUsed ?? 0), 0);

    // Resolve candidate Agent through AgentRegistry (never arbitrary unregistered agents)
    let targetAgent: DelegationCandidateInput | null = null;
    let childRole: RoleDefinition | undefined;
    if (input.targetAgentId) {
      const entry = this.agentRegistry.getAgent(input.targetAgentId);
      if (!entry) {
        targetAgent = {
          agentId: input.targetAgentId,
          registered: false,
          enabled: false,
          compatible: false,
          incompatibilityReason: `Agent '${input.targetAgentId}' is not registered`,
        };
      } else {
        const resolvedRole = this.registry.resolve(entry.role);
        const compatible = Boolean(resolvedRole && resolvedRole.enabled && entry.compatible);
        childRole = resolvedRole;
        targetAgent = {
          agentId: entry.id,
          activeVersion: entry.version,
          registered: true,
          enabled: entry.effective_enabled,
          compatible,
          ...(!compatible
            ? {
                incompatibilityReason:
                  entry.compatibility_reason ?? `Role '${entry.role}' is unavailable or disabled`,
              }
            : {}),
        };
      }
    } else if (input.role) {
      const resolvedRole = this.registry.resolve(input.role);
      if (resolvedRole) {
        childRole = resolvedRole;
        const builtinId = `builtin:${resolvedRole.id}`;
        const entry = this.agentRegistry.getAgent(builtinId);
        targetAgent = {
          agentId: entry?.id ?? builtinId,
          activeVersion: entry?.version,
          registered: Boolean(entry),
          enabled: Boolean(entry?.effective_enabled && resolvedRole.enabled),
          compatible: Boolean(resolvedRole.enabled && (entry ? entry.compatible : true)),
        };
      }
    }

    const fallbackRole = childRole ?? this.registry.resolve(parentTask.role) ?? this.registry.requireEnabled(parentTask.role);
    const defaultPolicy: DelegationPolicyInput = {
      maxDepth: Math.min(3, Math.max(1, input.policy?.maxDepth ?? 3)),
      maxTotalChildren: Math.min(16, Math.max(1, input.policy?.maxTotalChildren ?? 8)),
      maxConcurrentChildren: Math.min(8, Math.max(1, input.policy?.maxConcurrentChildren ?? 4)),
      maxTotalDelegatedWallTimeMs: Math.min(
        parentTask.timeoutSeconds * 1000,
        Math.max(1000, input.policy?.maxTotalDelegatedWallTimeMs ?? parentTask.timeoutSeconds * 1000),
      ),
      ...(input.policy?.maxSharedTokens !== undefined ? { maxSharedTokens: input.policy.maxSharedTokens } : {}),
      ...(input.policy?.maxSharedToolCalls !== undefined ? { maxSharedToolCalls: input.policy.maxSharedToolCalls } : {}),
      requireExplicitDelegationAuthorization: input.policy?.requireExplicitDelegationAuthorization,
    };

    const evaluation = this.executionFabric.evaluateDelegation({
      parentContractRecord: parentTask.taskContract,
      childContractRaw: input.childContract,
      childObjective: input.task,
      childRole: fallbackRole,
      targetAgent,
      traceContext: {
        traceId: parentTask.auditContext?.traceId ?? randomUUID(),
        parentRunId,
        correlationId: parentTask.auditContext?.correlationId,
        workflowId: parentTask.auditContext?.workflowId ?? undefined,
        depth: currentDepth,
      },
      artifactReferences: input.artifactReferences,
      transportChannel: input.transportChannel,
      directEndpointUrl: input.directEndpointUrl,
      delegationAuthorized: input.delegationAuthorized,
      requestedBoundaryChange: input.requestedBoundaryChange,
      usage: {
        currentDepth,
        totalChildrenSpawned: existingChildren.length,
        activeChildrenCount,
        elapsedWallTimeMs,
        consumedTokens,
        consumedToolCalls,
      },
      policy: defaultPolicy,
    });

    this.stateStore.appendEvent(parentRunId, 'agent_delegation_evaluated', {
      decision: evaluation.decision,
      ...(evaluation.escalationReason ? { escalationReason: evaluation.escalationReason } : {}),
      ...(evaluation.targetAgentId ? { targetAgentId: evaluation.targetAgentId } : {}),
      ...(evaluation.envelopeHash ? { envelopeHash: evaluation.envelopeHash } : {}),
      issueCodes: evaluation.issues.map((i) => i.code),
    });

    if (evaluation.decision !== 'approved' || !evaluation.childContract) {
      return {
        decision: evaluation.decision,
        ...(evaluation.escalationReason ? { escalation_reason: evaluation.escalationReason } : {}),
        issues: evaluation.issues,
        child_task: null,
      };
    }

    const childView = await this.dispatchTask(
      {
        role: fallbackRole.id,
        ...(evaluation.targetAgentId ? { agent_id: evaluation.targetAgentId } : {}),
        ...(evaluation.targetAgentVersion ? { agent_version: evaluation.targetAgentVersion } : {}),
        task: input.task,
        task_contract: evaluation.childContract,
        ...(input.inputs ? { inputs: input.inputs } : { inputs: { workspace: parentTask.sourceWorkspace } }),
        ...(input.wait_seconds !== undefined ? { wait_seconds: input.wait_seconds } : {}),
      },
      {
        ...dispatchOpts,
        auditContext: {
          traceId: parentTask.auditContext?.traceId,
          parentRunId,
          workflowId: parentTask.auditContext?.workflowId ?? undefined,
          tenantId: parentTask.auditContext?.tenantId ?? null,
          initiator: parentTask.auditContext?.initiator ?? 'system',
          initiatorId: parentTask.auditContext?.initiatorId ?? 'agent-delegation',
          originNodeId: parentTask.auditContext?.originNodeId ?? this.nodeFederation.localNodeId,
        },
      },
    );

    // Propagate validated artifact references into child task context (reference-first, no raw payload copy)
    const nowIso = new Date().toISOString();
    for (let i = 0; i < (evaluation.propagatedArtifactRefs ?? []).length; i += 1) {
      const ref = evaluation.propagatedArtifactRefs![i]!;
      if (ref.kind === 'artifact' && ref.sha256) {
        this.stateStore.putContextEntry({
          id: `ctx_del_${childView.run_id}_${i}`,
          scope: 'task',
          tenantId: parentTask.auditContext?.tenantId ?? null,
          runId: childView.run_id,
          priority: 100,
          provenance: {
            sourceKind: 'artifact_registry',
            producerId: parentRunId,
            sourceRunId: parentRunId,
            createdAt: nowIso,
            sha256: ref.sha256,
          },
          payload: {
            kind: 'artifact_ref',
            runId: parentRunId,
            artifactName: ref.ref,
            sha256: ref.sha256,
            summary: `Propagated artifact reference from parent run ${parentRunId}`,
          },
        });
      }
    }

    return {
      decision: 'approved',
      issues: [],
      envelope_hash: evaluation.envelopeHash,
      depth: evaluation.nextDepth,
      child_task: childView,
    };
  }

  /**
   * P14.4 — Persists a scoped context/memory entry (task, agent_local, workflow_shared, or opt-in long_term).
   */
  public putScopedContext(entry: ScopedContextEntryRecord): void {
    if (entry.scope === 'long_term' && !entry.expiresAt) {
      throw new PolicyViolationError(
        'invalid_context_entry',
        'Opt-in long_term memory entries must specify an explicit expiresAt timestamp',
      );
    }
    this.stateStore.putContextEntry(entry);
  }

  /**
   * P14.4 — Deletes a scoped context/memory entry within the caller's tenant boundary.
   */
  public deleteScopedContext(id: string, tenantId: string | null): boolean {
    return this.stateStore.deleteContextEntry(id, tenantId);
  }

  /**
   * P14.4 — Assembles a bounded, tenant-isolated, provenance-attributed context bundle for a task.
   */
  public assembleTaskContext(
    runId: string,
    options: {
      allowLongTermMemory?: boolean;
      maxEntries?: number;
      maxTotalBytes?: number;
      maxEntryBytes?: number;
      extraEntries?: readonly ScopedContextEntryRecord[];
      nowMs?: number;
    } = {},
  ): AssembledContextSummary {
    if (!this.executionFabric) {
      throw new PolicyViolationError(
        'pro_feature_required',
        'Bounded scoped context assembly requires the Pro Agent Execution Fabric',
      );
    }
    const task = this.stateStore.getTask(runId);
    if (!task) {
      throw new PolicyViolationError('task_not_found', `Task '${runId}' not found`);
    }
    const workflowId = task.auditContext?.workflowId ?? undefined;
    const stored = this.stateStore.listContextEntries({
      runId,
      workflowId,
      includeLongTerm: options.allowLongTermMemory === true,
    });
    const combined = [...stored, ...(options.extraEntries ?? [])];
    return this.executionFabric.assembleContext({
      entries: combined,
      tenantId: task.auditContext?.tenantId ?? null,
      runId,
      agentId: task.auditContext?.agentId ?? undefined,
      workflowId,
      allowLongTermMemory: options.allowLongTermMemory === true,
      maxEntries: options.maxEntries,
      maxTotalBytes: options.maxTotalBytes,
      maxEntryBytes: options.maxEntryBytes,
      nowMs: options.nowMs,
    });
  }

  /**
   * P14.5 — Verifies a task run's result against its frozen TaskContract acceptance criteria.
   * Deterministic checks are mandatory; optional independent Evaluator Agent verdicts are supported
   * while blocking self-evaluation. Per-run acceptance is strictly isolated from historical quality metrics.
   */
  public verifyTaskResult(
    runId: string,
    options: {
      validators: readonly DeterministicValidatorInput[];
      evaluatorVerdicts?: readonly EvaluatorAgentVerdictInput[];
      agentDeclaredSuccess?: boolean;
      hasUncertainSideEffect?: boolean;
      sideEffectDetails?: string;
      errorSignal?: ExecutionFailureSignalInput;
      requireAllCriteriaCovered?: boolean;
      allowSelfEvaluation?: boolean;
      nowIso?: string;
    },
  ): PersistedVerificationResultRecord {
    if (!this.executionFabric) {
      throw new PolicyViolationError(
        'pro_feature_required',
        'Result verification requires the Pro Agent Execution Fabric',
      );
    }
    const task = this.stateStore.getTask(runId);
    if (!task) {
      throw new PolicyViolationError('task_not_found', `Task '${runId}' not found`);
    }
    if (!task.taskContract) {
      throw new PolicyViolationError(
        'missing_task_contract',
        `Task '${runId}' does not have a frozen TaskContract for verification`,
      );
    }

    const view = this.formatTaskView(task);
    const hasUncertainToolCall =
      task.agentCheckpoint?.toolCalls.some((tc) => tc.state === 'unknown_outcome') ?? false;
    const hasUncertainSideEffect = options.hasUncertainSideEffect ?? hasUncertainToolCall;
    const structuredOutput = view.result ?? undefined;
    const summary = task.summary ?? undefined;
    const artifacts = view.artifacts.map((a) => ({
      name: a.name,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
      sha256: a.sha256,
    }));

    const decision = this.executionFabric.verifyResult({
      contractRecord: task.taskContract,
      runId,
      ...(view.agent_id ? { producerAgentId: view.agent_id } : {}),
      agentDeclaredSuccess: options.agentDeclaredSuccess ?? task.status === 'succeeded',
      ...(summary !== undefined ? { summary } : {}),
      ...(structuredOutput !== undefined ? { structuredOutput } : {}),
      artifacts,
      ...(task.agentCheckpoint ? { outputBytes: task.agentCheckpoint.outputBytesUsed } : {}),
      hasUncertainSideEffect,
      ...(options.sideEffectDetails
        ? { sideEffectDetails: options.sideEffectDetails }
        : hasUncertainToolCall
          ? { sideEffectDetails: 'One or more tool calls ended in unknown_outcome state.' }
          : {}),
      ...(options.errorSignal ? { errorSignal: options.errorSignal } : {}),
      validators: options.validators,
      ...(options.evaluatorVerdicts ? { evaluatorVerdicts: options.evaluatorVerdicts } : {}),
      ...(options.requireAllCriteriaCovered !== undefined
        ? { requireAllCriteriaCovered: options.requireAllCriteriaCovered }
        : {}),
      ...(options.allowSelfEvaluation !== undefined
        ? { allowSelfEvaluation: options.allowSelfEvaluation }
        : {}),
      ...(options.nowIso ? { nowIso: options.nowIso } : {}),
    });

    this.stateStore.updateVerificationResult(runId, decision);
    this.stateStore.appendEvent(runId, 'task_result_verified', {
      contractId: decision.contractId,
      accepted: decision.accepted,
      outcome: decision.outcome,
      selfDeclarationOverridden: decision.selfDeclarationOverridden,
      failedChecks: [...decision.failedChecks],
      uncoveredCriteria: [...decision.uncoveredCriteria],
      decisionHash: decision.decisionHash,
      evidenceCount: decision.evidence.length,
    });
    return decision;
  }

  /**
   * P14.5 — Plans a bounded, policy-constrained recovery action (retry, alternate-Agent routing,
   * human escalation, or fail_closed) for a rejected or failed task run.
   */
  public planTaskRecovery(
    runId: string,
    options: {
      decision?: PersistedVerificationResultRecord;
      errorSignal?: ExecutionFailureSignalInput;
      policy?: Partial<RecoveryPolicyInput>;
      alternateAttemptsUsed?: number;
      attemptedAgentIds?: readonly string[];
      nowIso?: string;
    } = {},
  ): PersistedRecoveryPlanRecord {
    if (!this.executionFabric) {
      throw new PolicyViolationError(
        'pro_feature_required',
        'Recovery planning requires the Pro Agent Execution Fabric',
      );
    }
    const task = this.stateStore.getTask(runId);
    if (!task) {
      throw new PolicyViolationError('task_not_found', `Task '${runId}' not found`);
    }
    if (!task.taskContract) {
      throw new PolicyViolationError(
        'missing_task_contract',
        `Task '${runId}' does not have a frozen TaskContract for recovery planning`,
      );
    }

    const view = this.formatTaskView(task);
    const role = this.registry.resolve(task.role) ?? this.registry.get(task.role);
    const defaultRetryCategories: ExecutionErrorCategoryCode[] = role?.idempotent
      ? ['tool_error', 'model_error', 'timeout', 'incomplete_output', 'verification_failed']
      : [];

    let decision = options.decision ?? task.verificationResult ?? null;
    if (!decision) {
      const hasUncertainToolCall =
        task.agentCheckpoint?.toolCalls.some((tc) => tc.state === 'unknown_outcome') ?? false;
      decision = this.executionFabric.verifyResult({
        contractRecord: task.taskContract,
        runId,
        ...(view.agent_id ? { producerAgentId: view.agent_id } : {}),
        agentDeclaredSuccess: false,
        hasUncertainSideEffect: options.errorSignal?.uncertainSideEffect ?? hasUncertainToolCall,
        errorSignal: options.errorSignal ?? {
          code: task.errorCode ?? 'worker_error',
          message: task.errorMessage ?? 'Task execution failed',
          timedOut: task.status === 'timed_out' || task.errorCode === 'execution_timeout',
          budgetExhausted: task.errorCode === 'budget_exhausted',
          uncertainSideEffect: hasUncertainToolCall,
        },
        validators: [{ id: 'non_empty_output', kind: 'non_empty_output', required: true }],
        requireAllCriteriaCovered: false,
        nowIso: options.nowIso,
      });
    }

    const allowAlternate = options.policy?.allowAlternateAgentRouting ?? false;
    const discoveredAlternates =
      allowAlternate && options.policy?.alternateAgentIds === undefined
        ? this.agentRegistry
            .listAgents({ enabledOnly: true })
            .filter(
              (a) =>
                a.compatible
                && a.id !== view.agent_id
                && (a.role === task.role || (role !== undefined && (a.role === role.id || a.role === role.name))),
            )
            .sort((a, b) => Number(a.source !== 'local_registry') - Number(b.source !== 'local_registry') || a.id.localeCompare(b.id))
            .map((a) => a.id)
        : options.policy?.alternateAgentIds;

    const effectivePolicy: RecoveryPolicyInput = {
      maxRetries: options.policy?.maxRetries ?? task.maxRetries,
      allowRetryOnCategories: options.policy?.allowRetryOnCategories ?? defaultRetryCategories,
      allowAlternateAgentRouting: allowAlternate,
      ...(discoveredAlternates ? { alternateAgentIds: discoveredAlternates } : {}),
      ...(options.policy?.maxAlternateAttempts !== undefined
        ? { maxAlternateAttempts: options.policy.maxAlternateAttempts }
        : {}),
      allowHumanEscalation: options.policy?.allowHumanEscalation ?? true,
    };

    const retriesUsed = Math.max(0, (task.attempts || 1) - 1, task.agentCheckpoint?.retriesUsed ?? 0);
    const plan = this.executionFabric.planRecovery({
      contractRecord: task.taskContract,
      decision,
      state: {
        ...(view.agent_id ? { currentAgentId: view.agent_id } : {}),
        retriesUsed,
        alternateAttemptsUsed: options.alternateAttemptsUsed ?? 0,
        ...(options.attemptedAgentIds ? { attemptedAgentIds: options.attemptedAgentIds } : {}),
      },
      policy: effectivePolicy,
      nowIso: options.nowIso,
    });

    this.stateStore.updateRecoveryPlan(runId, plan);
    this.stateStore.appendEvent(runId, 'task_recovery_planned', {
      action: plan.action,
      policyPermitted: plan.policyPermitted,
      ...(plan.targetAgentId ? { targetAgentId: plan.targetAgentId } : {}),
      attemptNumber: plan.attemptNumber,
      remainingRetries: plan.remainingRetries,
      effectiveRetryCap: plan.effectiveRetryCap,
      reasonCode: plan.reasonCode,
      ...(plan.category ? { category: plan.category } : {}),
    });
    return plan;
  }

  /**
   * P14.6 — Read-only Agent catalog view separating declared capabilities from verified runtime readiness.
   */
  public async listAgentCatalogView(
    options: { enabledOnly?: boolean; verify?: boolean } = {},
  ): Promise<AgentCatalogEntryView[]> {
    const agents = this.agentRegistry.listAgents({ enabledOnly: options.enabledOnly });
    const entries: AgentCatalogEntryView[] = [];
    for (const agent of agents) {
      const role = this.registry.get(agent.role);
      const binding = role?.capability ? this.config.capabilityBindings[role.capability] ?? null : null;
      const profile = await this.getAgentCapabilityProfile(agent.id, {
        verify: options.verify === true,
        version: agent.version,
      });
      const versions = this.agentRegistry.listAgentVersions(agent.id);
      entries.push({
        id: agent.id,
        version: agent.version,
        active_version: agent.version,
        role: agent.role,
        description: agent.description,
        source: agent.source,
        enabled: agent.enabled,
        effective_enabled: agent.effective_enabled,
        compatible: agent.compatible,
        compatibility_reason: agent.compatibility_reason ?? null,
        deprecated: Boolean(agent.deprecated),
        rollout_candidate: Boolean(agent.rollout_candidate),
        versions_count: versions.length,
        declared_capability: {
          role: agent.role,
          adapter: role?.adapter ?? null,
          capability: role?.capability ?? null,
          backend: binding?.backend ?? null,
          model_id: binding?.model_id ?? null,
          permission_tier: role?.permission_tier ?? 'read',
          write_access: role?.write_access ?? 'none',
          data_policy: role?.data_policy ?? 'local_only',
          sandbox_profile: role?.sandbox_profile ?? 'readonly_local_only',
          built_in_tools: role ? [...role.tools] : [],
          mcp_tools: role ? role.mcp_tools.map((m) => ({ server: m.server, allow: [...m.allow] })) : [],
          max_turns: role?.max_turns ?? null,
          max_retries: role?.max_retries ?? null,
          timeout_seconds: role?.timeout_seconds ?? null,
        },
        verified_runtime_readiness: profile
          ? {
              overall_status: profile.overall_status,
              verification_requested: profile.verification_requested,
              role: profile.verified.role,
              built_in_tools: profile.verified.built_in_tools,
              mcp_tools: profile.verified.mcp_tools,
              worker: profile.verified.worker,
              backend: profile.verified.backend,
              context_limits: profile.verified.context_limits,
            }
          : {
              overall_status: 'unavailable',
              verification_requested: options.verify === true,
              role: null,
              built_in_tools: null,
              mcp_tools: null,
              worker: null,
              backend: null,
              context_limits: null,
            },
        links: {
          capabilities: `/api/agents/${encodeURIComponent(agent.id)}/capabilities?verify=true`,
          quality_report: `/api/agents/quality?agent_id=${encodeURIComponent(agent.id)}`,
          versions: `/api/agents/${encodeURIComponent(agent.id)}/versions`,
          runs: `/api/agents/runs?agent_id=${encodeURIComponent(agent.id)}`,
        },
      });
    }
    return entries;
  }

  /**
   * P14.6 — Filtered list of Agent runs with plan/checkpoint/verification/recovery summaries and trace/quality links.
   */
  public listAgentRuns(
    filter: {
      agentId?: string;
      agentVersion?: string;
      status?: TaskStatus;
      nodeId?: string;
      since?: string;
      until?: string;
      tenantId?: string;
      limit?: number;
    } = {},
  ): AgentRunSummaryView[] {
    const requestedLimit = Number.isFinite(filter.limit) ? Math.min(200, Math.max(1, Math.floor(filter.limit!))) : 50;
    const scanLimit = Math.min(500, Math.max(requestedLimit * 4, 200));
    const sinceMs = filter.since ? Date.parse(filter.since) : NaN;
    const untilMs = filter.until ? Date.parse(filter.until) : NaN;

    const tasks = this.stateStore.listTasks({
      status: filter.status,
      tenantId: filter.tenantId,
      limit: scanLimit,
    });

    const results: AgentRunSummaryView[] = [];
    for (const task of tasks) {
      const createdMs = Date.parse(task.createdAt);
      if (Number.isFinite(sinceMs) && Number.isFinite(createdMs) && createdMs < sinceMs) continue;
      if (Number.isFinite(untilMs) && Number.isFinite(createdMs) && createdMs > untilMs) continue;

      const view = this.formatTaskView(task);
      const nodeId = task.auditContext?.originNodeId ?? view.node_id ?? 'local';
      let resolvedAgentId = view.agent_id ?? task.auditContext?.agentId ?? null;
      let resolvedAgentVersion = view.agent_version ?? null;
      if (!resolvedAgentId && task.taskContract) {
        try {
          const parsed = JSON.parse(task.taskContract.contractJson) as {
            selector?: { agentId?: unknown; agentVersion?: unknown };
          };
          if (typeof parsed.selector?.agentId === 'string') resolvedAgentId = parsed.selector.agentId;
          if (!resolvedAgentVersion && typeof parsed.selector?.agentVersion === 'string') {
            resolvedAgentVersion = parsed.selector.agentVersion;
          }
        } catch {
          // ignore
        }
      }

      if (filter.agentId && resolvedAgentId !== filter.agentId) continue;
      if (filter.agentVersion && resolvedAgentVersion !== filter.agentVersion) continue;
      if (filter.nodeId && nodeId !== filter.nodeId) continue;

      const traceId = task.auditContext?.traceId ?? null;
      const children = this.stateStore.listChildTasks(task.runId);
      const stopReason =
        task.agentCheckpoint?.stopReason
        ?? task.errorCode
        ?? (task.status === 'succeeded' ? 'objective_completed' : null);

      results.push({
        run_id: task.runId,
        agent_id: resolvedAgentId,
        agent_version: resolvedAgentVersion,
        role: task.role,
        status: task.status,
        node_id: nodeId,
        trace_id: traceId,
        parent_run_id: task.auditContext?.parentRunId ?? null,
        created_at: task.createdAt,
        started_at: task.startedAt,
        finished_at: task.finishedAt,
        summary: task.summary,
        error: view.error,
        stop_reason: stopReason,
        turns_used: task.agentCheckpoint?.turnsUsed ?? view.metrics?.turns ?? null,
        tool_calls_used: task.agentCheckpoint?.toolCallsUsed ?? view.metrics?.toolCalls ?? null,
        tokens_used: task.agentCheckpoint?.tokensUsed ?? null,
        child_runs_count: children.length,
        artifacts_count: view.artifacts.length,
        verification_outcome: task.verificationResult?.outcome ?? null,
        recovery_action: task.recoveryPlan?.action ?? null,
        links: {
          detail: `/api/agents/runs/${encodeURIComponent(task.runId)}`,
          trace_timeline: traceId ? `/api/traces/${encodeURIComponent(traceId)}/timeline` : null,
          quality_report: resolvedAgentId
            ? `/api/agents/quality?agent_id=${encodeURIComponent(resolvedAgentId)}`
            : '/api/agents/quality',
        },
      });

      if (results.length >= requestedLimit) break;
    }

    return results;
  }

  /**
   * P14.6 — Detailed observability view for a single Agent run (plan, turns, tool calls,
   * child runs, artifacts, budgets, verification evidence, recovery plan, stop reason, links).
   */
  public getAgentRunDetail(runId: string, tenantId?: string): AgentRunDetailView | null {
    const task = this.stateStore.getTask(runId);
    if (!task) return null;
    if (tenantId !== undefined && task.auditContext?.tenantId !== tenantId) {
      return null;
    }
    const view = this.formatTaskView(task);
    const nodeId = task.auditContext?.originNodeId ?? view.node_id ?? 'local';
    let resolvedAgentId = view.agent_id ?? task.auditContext?.agentId ?? null;
    let resolvedAgentVersion = view.agent_version ?? null;
    let contractSummary: AgentRunDetailView['contract_summary'] = null;
    if (task.taskContract) {
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(task.taskContract.contractJson) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
      const selector = parsed?.['selector'] as Record<string, unknown> | undefined;
      if (!resolvedAgentId && typeof selector?.['agentId'] === 'string') {
        resolvedAgentId = selector['agentId'];
      }
      if (!resolvedAgentVersion && typeof selector?.['agentVersion'] === 'string') {
        resolvedAgentVersion = selector['agentVersion'];
      }
      contractSummary = {
        contract_id: task.taskContract.contractId,
        contract_hash: task.taskContract.contractHash,
        execution_mode: task.taskContract.executionMode,
        placement_scope: task.taskContract.placementScope,
        placement_strategy: task.taskContract.placementStrategy,
        objective: typeof parsed?.['objective'] === 'string' ? parsed['objective'] : null,
        acceptance_criteria: Array.isArray(parsed?.['acceptanceCriteria'])
          ? (parsed!['acceptanceCriteria'] as unknown[]).filter((c): c is string => typeof c === 'string')
          : [],
        budget:
          parsed?.['budget'] && typeof parsed['budget'] === 'object' && !Array.isArray(parsed['budget'])
            ? (parsed['budget'] as Record<string, unknown>)
            : null,
        permission_scope:
          parsed?.['permissionScope'] && typeof parsed['permissionScope'] === 'object' && !Array.isArray(parsed['permissionScope'])
            ? (parsed['permissionScope'] as Record<string, unknown>)
            : null,
        frozen_at: task.taskContract.frozenAt,
      };
    }

    const childRows = this.stateStore
      .listChildTasks(runId)
      .filter((child) => tenantId === undefined || child.auditContext?.tenantId === tenantId);
    const childRuns = childRows.map((child) => {
      const childView = this.formatTaskView(child);
      return {
        run_id: child.runId,
        agent_id: childView.agent_id ?? child.auditContext?.agentId ?? null,
        agent_version: childView.agent_version ?? null,
        role: child.role,
        status: child.status,
        created_at: child.createdAt,
        finished_at: child.finishedAt,
        stop_reason:
          child.agentCheckpoint?.stopReason
          ?? child.errorCode
          ?? (child.status === 'succeeded' ? 'objective_completed' : null),
      };
    });

    const traceId = task.auditContext?.traceId ?? null;
    const stopReason =
      task.agentCheckpoint?.stopReason
      ?? task.errorCode
      ?? (task.status === 'succeeded' ? 'objective_completed' : null);

    return {
      run: view,
      agent_id: resolvedAgentId,
      agent_version: resolvedAgentVersion,
      role: task.role,
      status: task.status,
      node_id: nodeId,
      trace_id: traceId,
      parent_run_id: task.auditContext?.parentRunId ?? null,
      stop_reason: stopReason,
      contract_summary: contractSummary,
      plan_summary: task.agentPlan ?? null,
      checkpoint: task.agentCheckpoint ?? null,
      child_runs: childRuns,
      artifacts: view.artifacts,
      verification_result: task.verificationResult ?? null,
      recovery_plan: task.recoveryPlan ?? null,
      links: {
        trace_timeline: traceId ? `/api/traces/${encodeURIComponent(traceId)}/timeline` : null,
        quality_report: resolvedAgentId
          ? `/api/agents/quality?agent_id=${encodeURIComponent(resolvedAgentId)}`
          : '/api/agents/quality',
        task_events: `/api/tasks/${encodeURIComponent(runId)}/events`,
      },
    };
  }

  public listAgents(options: { enabledOnly?: boolean; explicitOnly?: boolean } = {}): AgentRegistryEntry[] {
    return this.agentRegistry.listAgents(options);
  }

  public registerAgent(input: unknown): AgentRegistryEntry {
    return this.agentRegistry.registerAgent(input);
  }

  public listAgentVersions(agentId: string) {
    return this.agentRegistry.listAgentVersions(agentId);
  }

  public upsertAgent(input: {
    id: string;
    role: string;
    version?: string;
    owner?: string;
    enabled?: boolean;
    description?: string;
    compatibility?: { platforms?: ('linux' | 'darwin' | 'win32')[]; architectures?: string[] };
    preferred_worker?: string;
    network_scope?: 'local_only' | 'any';
  }) {
    return this.agentRegistry.upsertAgent(input);
  }

  public deleteAgent(id: string): { deleted: boolean; id: string } {
    return this.agentRegistry.deleteAgent(id);
  }

  public reloadAgents(): { agent_count: number } {
    this.agentRegistry.reload(this.registry);
    return { agent_count: this.agentRegistry.listAgents().length };
  }

  public restoreLastAgentBackup(): { restored: boolean; agent_count: number } {
    const result = this.agentRegistry.restoreLastBackup();
    return { restored: result.restored, agent_count: result.agentCount };
  }

  public registerAgentVersion(
    agentId: string,
    input: unknown,
    actor: 'web_api' | 'mcp_client' | 'local_operator' = 'local_operator',
  ) {
    const fromVersion = this.agentRegistry.getAgent(agentId)?.version ?? null;
    const release = this.agentRegistry.registerAgentVersion(agentId, input);
    this.stateStore.appendAgentRegistryEvent({
      agentId,
      action: 'release_registered',
      actor,
      fromVersion,
      toVersion: release.version,
      reason: 'registered new immutable Agent release',
      payload: { role: release.role },
    });
    return release;
  }

  public activateAgentVersion(
    agentId: string,
    version: string,
    reason: string,
    actor: 'web_api' | 'mcp_client' | 'local_operator' = 'local_operator',
    allowDeprecated = false,
  ) {
    const fromVersion = this.agentRegistry.getAgent(agentId)?.version ?? null;
    const release = this.agentRegistry.activateAgentVersion(agentId, version, { reason, allowDeprecated });
    this.stateStore.appendAgentRegistryEvent({
      agentId,
      action: 'version_activated',
      actor,
      fromVersion,
      toVersion: version,
      reason,
      payload: { role: release.role, allowDeprecated },
    });
    return release;
  }

  public rollbackAgentVersion(
    agentId: string,
    version: string,
    reason: string,
    actor: 'web_api' | 'mcp_client' | 'local_operator' = 'local_operator',
    allowDeprecated = false,
  ) {
    const fromVersion = this.agentRegistry.getAgent(agentId)?.version ?? null;
    const release = this.agentRegistry.activateAgentVersion(agentId, version, { reason, allowDeprecated });
    this.stateStore.appendAgentRegistryEvent({
      agentId,
      action: 'version_rolled_back',
      actor,
      fromVersion,
      toVersion: version,
      reason,
      payload: { role: release.role, allowDeprecated },
    });
    return release;
  }

  public setAgentRolloutPolicy(
    agentId: string,
    policy: unknown,
    actor: 'web_api' | 'mcp_client' | 'local_operator' = 'local_operator',
  ) {
    const previous = this.agentRegistry.getAgentRolloutPolicy(agentId) ?? null;
    const current = this.agentRegistry.setAgentRolloutPolicy(agentId, policy);
    this.stateStore.appendAgentRegistryEvent({
      agentId,
      action: 'rollout_changed',
      actor,
      fromVersion: previous?.candidate_version ?? null,
      toVersion: current?.candidate_version ?? null,
      reason: 'Agent rollout policy updated',
      payload: current ? {
        strategy: current.strategy,
        candidateVersion: current.candidate_version,
        percentage: current.strategy === 'percentage' ? current.percentage : null,
        allowlistCount: current.strategy === 'allowlist' ? current.initiator_ids.length : null,
      } : { strategy: null },
    });
    if (!current) return null;
    return current.strategy === 'percentage'
      ? { strategy: current.strategy, candidate_version: current.candidate_version, percentage: current.percentage }
      : { strategy: current.strategy, candidate_version: current.candidate_version, allowlist_count: current.initiator_ids.length };
  }

  public deprecateAgentVersion(
    agentId: string,
    version: string,
    note: string,
    actor: 'web_api' | 'mcp_client' | 'local_operator' = 'local_operator',
  ) {
    const release = this.agentRegistry.deprecateAgentVersion(agentId, version, note);
    this.stateStore.appendAgentRegistryEvent({
      agentId,
      action: 'version_deprecated',
      actor,
      fromVersion: version,
      toVersion: version,
      reason: note,
      payload: { role: release.role },
    });
    return release;
  }

  public getAgentRegistryEvents(agentId: string, limit = 100, afterId = 0) {
    return this.stateStore.getAgentRegistryEvents(agentId, limit, afterId);
  }

  public async getAgentCapabilityProfile(
    agentId: string,
    options: { verify?: boolean; version?: string } = {},
  ): Promise<AgentCapabilityProfile | null> {
    const agent = options.version
      ? this.agentRegistry.getAgentVersion(agentId, options.version)
      : this.agentRegistry.getAgent(agentId);
    if (!agent) return null;
    const role = this.registry.get(agent.role);
    if (!role) return null;
    const binding = role.capability ? this.config.capabilityBindings[role.capability] ?? null : null;
    const profile = buildDeclaredAgentCapabilityProfile(agent, role, binding);
    const verify = options.verify === true;
    profile.verification_requested = verify;

    for (const tool of role.tools) {
      try {
        assertToolPermission(tool, role.permission_tier ?? 'read', 'dispatch_admission');
        profile.verified.built_in_tools.allowed.push(tool);
      } catch (error) {
        profile.verified.built_in_tools.denied.push({
          name: tool,
          reason_code: error instanceof PolicyViolationError ? error.code : 'tool_permission_check_failed',
        });
      }
    }
    if (profile.verified.built_in_tools.allowed.length > 0 && profile.verified.built_in_tools.denied.length === 0) {
      profile.verified.built_in_tools.status = 'verified';
    } else if (profile.verified.built_in_tools.allowed.length > 0) {
      profile.verified.built_in_tools.status = 'partial';
    } else if (profile.verified.built_in_tools.denied.length > 0) {
      profile.verified.built_in_tools.status = 'unavailable';
    }

    const registeredWorkers = (() => {
      try {
        return this.workerRegistry.listWorkers();
      } catch {
        return [];
      }
    })();
    const workerById = new Map(registeredWorkers.map((entry) => [entry.id, entry]));
    const allowedWorkerRefs = getRoleAllowedWorkers(role);
    const eligibleWorkers: NonNullable<AgentCapabilityProfile['verified']['worker']['eligible_workers']> = allowedWorkerRefs.map((ref) => {
      const parsed = parseWorkerRef(ref);
      if (parsed.kind === 'builtin') {
        return {
          worker_ref: ref,
          adapter: parsed.adapterName,
          worker_id: null,
          available: true,
          enabled: true,
          effective_network_policy: 'local_only',
          reason_code: null,
        };
      }
      const entry = workerById.get(parsed.workerId);
      if (!entry) {
        return {
          worker_ref: ref,
          adapter: 'cli_worker',
          worker_id: parsed.workerId,
          available: false,
          enabled: false,
          effective_network_policy: null,
          reason_code: 'worker_not_registered',
        };
      }
      const networkPolicy = entry.network_policy ?? 'allow_egress';
      if (role.data_policy === 'local_only' && networkPolicy === 'allow_egress') {
        return {
          worker_ref: ref,
          adapter: 'cli_worker',
          worker_id: parsed.workerId,
          available: entry.available,
          enabled: entry.enabled,
          effective_network_policy: networkPolicy,
          reason_code: 'role_data_policy_forbids_egress',
        };
      }
      if (!entry.enabled) {
        return {
          worker_ref: ref,
          adapter: 'cli_worker',
          worker_id: parsed.workerId,
          available: entry.available,
          enabled: false,
          effective_network_policy: networkPolicy,
          reason_code: 'worker_disabled',
        };
      }
      if (!entry.available) {
        return {
          worker_ref: ref,
          adapter: 'cli_worker',
          worker_id: parsed.workerId,
          available: false,
          enabled: true,
          effective_network_policy: networkPolicy,
          reason_code: 'worker_executable_not_found',
        };
      }
      return {
        worker_ref: ref,
        adapter: 'cli_worker',
        worker_id: parsed.workerId,
        available: true,
        enabled: true,
        effective_network_policy: networkPolicy,
        reason_code: null,
      };
    });
    profile.verified.worker.eligible_workers = eligibleWorkers;

    if (role.adapter === 'cli_worker') {
      try {
        const worker = role.worker_id
          ? workerById.get(role.worker_id)
          : undefined;
        if (!role.worker_id) {
          profile.verified.worker.status = 'unavailable';
          profile.verified.worker.reason_code = 'worker_id_not_configured';
        } else if (!worker) {
          profile.verified.worker.status = 'unavailable';
          profile.verified.worker.reason_code = 'worker_not_registered';
        } else if (!worker.enabled) {
          profile.verified.worker.status = 'unavailable';
          profile.verified.worker.reason_code = 'worker_disabled';
        } else if (!worker.available) {
          profile.verified.worker.status = 'unavailable';
          profile.verified.worker.reason_code = 'worker_executable_not_found';
        } else {
          profile.verified.worker.status = 'verified';
          profile.verified.worker.reason_code = null;
          profile.verified.worker.evidence = 'executable_resolution';
        }
      } catch {
        profile.verified.worker.status = 'unavailable';
        profile.verified.worker.reason_code = 'worker_registry_unavailable';
      }
    } else {
      profile.verified.worker.status = 'not_required';
    }

    if (!role.capability) {
      profile.verified.backend.status = 'not_required';
      profile.verified.context_limits.status = 'not_required';
    } else if (!binding) {
      profile.verified.backend.status = 'unavailable';
      profile.verified.backend.reason_code = 'capability_binding_missing';
    } else {
      const backend = this.backends.get(binding.backend);
      if (!backend) {
        profile.verified.backend.status = 'unavailable';
        profile.verified.backend.reason_code = 'backend_not_configured';
      } else if (verify && agent.effective_enabled) {
        try {
          assertDataPolicyCompliance(role, backend);
        } catch {
          profile.verified.backend.status = 'unavailable';
          profile.verified.backend.reason_code = 'data_policy_backend_mismatch';
        }
        if (profile.verified.backend.status !== 'unavailable') {
          try {
            const health = await backend.healthCheck();
            profile.verified.backend.health_ok = health.ok;
            profile.verified.backend.latency_ms = Number.isFinite(health.latencyMs)
              ? Math.max(0, health.latencyMs)
              : null;
            profile.verified.backend.evidence = 'backend_health_check';
            if (!health.ok) {
              profile.verified.backend.status = 'unavailable';
              profile.verified.backend.reason_code = 'backend_health_failed';
            } else if (health.models.length === 0) {
              profile.verified.backend.status = 'partial';
              profile.verified.backend.reason_code = 'backend_model_list_empty';
            } else if (!health.models.includes(binding.model_id)) {
              profile.verified.backend.model_available = false;
              profile.verified.backend.status = 'unavailable';
              profile.verified.backend.reason_code = 'model_not_advertised';
            } else {
              profile.verified.backend.model_available = true;
              profile.verified.backend.status = 'verified';
              profile.verified.backend.reason_code = null;
            }
          } catch {
            profile.verified.backend.status = 'unavailable';
            profile.verified.backend.reason_code = 'backend_health_check_failed';
          }
        }
      } else if (verify && !agent.effective_enabled) {
        profile.verified.backend.reason_code = 'agent_disabled_probe_skipped';
      }
    }

    if (role.mcp_tools.length === 0) {
      profile.verified.mcp_tools.status = 'not_required';
    } else if (verify && agent.effective_enabled) {
      try {
        const resolved = await this.mcpPool.resolveToolsForRole(role);
        const resolvedSet = new Set(resolved.map((tool) => `${tool.serverId}/${tool.toolName}`));
        profile.verified.mcp_tools.resolved = resolved.map((tool) => tool.qualifiedName);
        const missing = role.mcp_tools.flatMap((item) => item.allow.includes('*')
          ? (resolved.some((tool) => tool.serverId === item.server) ? [] : [`${item.server}/*`])
          : item.allow.filter((toolName) => !resolvedSet.has(`${item.server}/${toolName}`))
            .map((toolName) => `${item.server}/${toolName}`));
        profile.verified.mcp_tools.missing = [...new Set(missing)].sort();
        profile.verified.mcp_tools.evidence = 'live_mcp_discovery';
        profile.verified.mcp_tools.status = profile.verified.mcp_tools.missing.length === 0
          ? 'verified'
          : resolved.length > 0 ? 'partial' : 'unavailable';
        profile.verified.mcp_tools.reason_code = profile.verified.mcp_tools.missing.length > 0
          ? 'mcp_binding_tools_missing'
          : null;
      } catch (error) {
        profile.verified.mcp_tools.status = 'unavailable';
        profile.verified.mcp_tools.reason_code = error instanceof PolicyViolationError
          ? error.code
          : 'mcp_discovery_failed';
      }
    } else if (verify && !agent.effective_enabled) {
      profile.verified.mcp_tools.reason_code = 'agent_disabled_probe_skipped';
    }

    const componentStatuses = [
      profile.verified.role.status,
      profile.verified.built_in_tools.status,
      profile.verified.mcp_tools.status,
      profile.verified.worker.status,
      profile.verified.backend.status,
      profile.verified.context_limits.status,
    ];
    profile.overall_status = !agent.effective_enabled || componentStatuses.includes('unavailable')
      ? 'unavailable'
      : componentStatuses.every((status) => status === 'verified' || status === 'not_required')
        ? 'verified'
        : 'partial';
    return profile;
  }

  public getAgentQualityReport(rawOptions: unknown): AgentQualityReport {
    const parsed = AgentQualityReportOptionsSchema.safeParse(rawOptions ?? {});
    if (!parsed.success) {
      throw new PolicyViolationError('invalid_agent_quality_query', 'Agent quality report options failed validation');
    }
    const options = parsed.data;
    const generatedAt = new Date();
    const since = new Date(generatedAt.getTime() - options.days * 24 * 60 * 60 * 1000);
    const page = this.stateStore.listAgentQualitySamples(since.toISOString(), options.limit);
    return buildAgentQualityReport(page.samples, options, page.truncated, generatedAt);
  }

  public async saveWorker(input: SaveWorkerInput): Promise<ExternalWorkerConfig> {
    const existing = this.workerRegistry.getWorker(input.id);
    const mode = input.inference_mode ?? existing?.inference_mode;
    if (mode === 'local_backend') {
      const backendName = input.backend === null ? undefined : input.backend ?? existing?.backend;
      const modelId = input.model_id === null ? undefined : input.model_id ?? existing?.model_id;
      const backend = backendName ? this.config.backends[backendName] : undefined;
      if (!backend || !modelId) {
        throw new PolicyViolationError(
          'invalid_worker_inference',
          `Local Backend Worker '${input.id}' requires an existing backend and model_id.`,
        );
      }
      if (!backend.is_local) {
        throw new PolicyViolationError(
          'invalid_worker_inference',
          `Worker '${input.id}' requires a local Backend, but '${backendName}' is not local.`,
        );
      }
      if (backend.models !== undefined) {
        const model = backend.models.find((entry) => entry.id === modelId);
        if (!model?.enabled) {
          throw new PolicyViolationError(
            'invalid_worker_inference',
            `Worker '${input.id}' model '${modelId}' is not enabled on Backend '${backendName}'.`,
          );
        }
      }
    }
    return this.workerRegistry.saveWorker(input);
  }

  public async planAgentRoute(
    rawRequirements: unknown,
    routingContext: { assignmentKey?: string; initiatorId?: string | null } = {},
  ): Promise<AgentRoutePlan> {
    const parsed = AgentRoutingRequirementsSchema.safeParse(rawRequirements);
    if (!parsed.success) {
      throw new PolicyViolationError('invalid_agent_requirements', 'Agent routing requirements failed schema validation');
    }
    const requirements = parsed.data;
    const matching = this.agentRegistry.listAgents().filter((agent) =>
      this.agentRegistry.listAgentVersions(agent.id).some((version) =>
        version.role === requirements.task_class || version.role.split('/')[0] === requirements.task_class,
      ),
    ).sort((a, b) => Number(b.effective_enabled) - Number(a.effective_enabled) || a.id.localeCompare(b.id));
    const candidateLimit = 32;
    const candidates = matching.slice(0, candidateLimit);
    const candidatesTruncated = matching.length > candidateLimit;
    const profiles: AgentCapabilityProfile[] = [];
    let cursor = 0;
    const concurrency = Math.min(4, candidates.length);
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (cursor < candidates.length) {
        const current = candidates[cursor++];
        if (!current) continue;
        const resolved = this.agentRegistry.resolveAgentForDispatch(current.id, {
          assignmentKey: routingContext.assignmentKey,
          initiatorId: routingContext.initiatorId,
        });
        const profile = await this.getAgentCapabilityProfile(current.id, {
          verify: requirements.verify && resolved?.effective_enabled === true,
          version: resolved?.version ?? current.version,
        });
        if (profile) profiles.push(profile);
      }
    }));
    return buildAgentRoutePlan(profiles, requirements, { candidatesTruncated });
  }

  public shutdown(): void {
    this.closed = true;
    this.cleanupDispatcherPidFile();
    this.modelProber?.stop();
    if (this.loopbackProxy) {
      void this.loopbackProxy.close().catch(() => {});
    }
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

    const runAudit = task.auditJson
      ? (JSON.parse(task.auditJson) as RunAuditRecord)
      : null;

    return {
      run_id: task.runId,
      node_id: 'local',
      work_mode: workMode,
      project_id: projectId,
      project_dir: project?.root_path ?? null,
      batch_id: task.batchId,
      role: task.role,
      status: task.status,
      fulfillment: runAudit?.fulfillment ?? 'complete',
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
    const primaryBackend = this.backends.get(binding.backend);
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

  private recordPolicyViolationAudit(
    error: unknown,
    auditContext?: Partial<TaskAuditContext>,
  ): void {
    if (!(error instanceof PolicyViolationError)) return;
    try {
      const correlationId = auditContext && typeof auditContext.correlationId === 'string'
        ? auditContext.correlationId : undefined;
      this.stateStore.recordOperationsEvent({
        sourceEventType: error.code === 'ssrf_blocked' ? 'ssrf_blocked' : 'policy_denied',
        nodeId: this.nodeFederation.localNodeId,
        resource: { kind: 'system', id: 'dispatcher' },
        ...(correlationId ? { correlationId } : {}),
        details: { policyCode: error.code },
      });
    } catch {
      // Recording is best-effort and must never mask the original policy decision.
    }
  }

  private prepareRemoteDispatch(
    nodeId: string,
    rawRecord: Record<string, unknown>,
    role: RoleDefinition | undefined,
    dispatchOpts?: DispatchRuntimeOptions,
    plannedWorker?: SelectedRoleWorker,
  ): { remotePayload: Record<string, unknown> } {
    const node = this.nodeFederation.getNode(nodeId);
    if (!node) {
      throw new PolicyViolationError(
        'unknown_node',
        `Unknown compute node '${nodeId}'. Use list_nodes or \`kdk node list\` to see registered nodes.`,
      );
    }
    if (
      dispatchOpts?.readOnlyMode &&
      (role?.write_access === 'isolated_worktree' ||
        (role?.write_access === 'workspace_direct' && role.adapter !== 'tool_worker'))
    ) {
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
    // Agent selection is a Hub-side routing decision. The Worker receives only the
    // canonical Role/task and independently enforces its own Role policy.
    delete remotePayload['agent_id'];
    delete remotePayload['agent_version'];
    delete remotePayload['agent_requirements'];

    if (plannedWorker) {
      const currentConstraints = remotePayload['constraints'];
      const constraints = currentConstraints && typeof currentConstraints === 'object' && !Array.isArray(currentConstraints)
        ? { ...(currentConstraints as Record<string, unknown>) }
        : {};
      constraints['worker'] = plannedWorker.workerRef;
      remotePayload['constraints'] = constraints;
    }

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

    return { remotePayload };
  }

  private decorateRemoteTaskView(
    nodeId: string,
    remoteView: TaskSummaryView,
    agentRouting?: AgentRoutingDecision,
    activeProject?: ProjectRecord | null,
  ): TaskSummaryView {
    const baseView: TaskSummaryView = {
      ...remoteView,
      run_id: encodeFederatedRunId(nodeId, remoteView.run_id),
      node_id: nodeId,
      agent_id: agentRouting?.agentId ?? null,
      agent_version: agentRouting?.agentVersion ?? null,
      agent_route_status: agentRouting?.routeStatus ?? null,
    };
    return activeProject
      ? {
          ...baseView,
          work_mode: 'project',
          project_id: activeProject.id,
          project_dir: activeProject.root_path,
        }
      : baseView;
  }

  private async dispatchRemotePlannedItem(
    plan: PlannedRemoteDispatchItem,
  ): Promise<TaskSummaryView> {
    const remoteView = await this.nodeFederation.callRemoteMcpTool<TaskSummaryView>(
      plan.targetNodeId,
      'dispatch_task',
      { ...plan.remotePayload, verbose: true },
      {
        auditContext: plan.auditContext,
        inheritedCapabilityRequirements: plan.inheritedCapabilityRequirements,
      },
    );
    return this.decorateRemoteTaskView(
      plan.targetNodeId,
      remoteView,
      plan.agentRouting,
      plan.activeProject,
    );
  }

  public async dispatchTask(
    rawRequest: unknown,
    dispatchOpts: DispatchRuntimeOptions = {},
  ): Promise<TaskSummaryView> {
    try {
      return await this.dispatchTaskInternal(rawRequest, dispatchOpts);
    } catch (error) {
      this.recordPolicyViolationAudit(error, dispatchOpts.auditContext);
      throw error;
    }
  }

  private async dispatchTaskInternal(
    rawRequest: unknown,
    dispatchOpts: DispatchRuntimeOptions = {},
  ): Promise<TaskSummaryView> {
    const plan = await this.planDispatchItem(rawRequest, dispatchOpts);
    if (plan.kind === 'remote') {
      return this.dispatchRemotePlannedItem(plan);
    }
    return this.executeLocalPlannedDispatch(plan);
  }

  private async planDispatchItem(
    rawRequest: unknown,
    dispatchOpts: DispatchRuntimeOptions = {},
    batchRoutingState?: BatchRoutingState,
  ): Promise<PlannedDispatchItem> {
    // Correlation and initiator metadata are generated/validated out-of-band;
    // callers cannot grant themselves an identity through the task payload.
    const auditContext = normalizeTaskAuditContext(
      dispatchOpts.auditContext,
      this.nodeFederation.localNodeId,
    );
    dispatchOpts = { ...dispatchOpts, auditContext };
    if (dispatchOpts.inheritedCapabilityRequirements !== undefined
      && !validateNodeCapabilityRequirementSetV1(dispatchOpts.inheritedCapabilityRequirements)) {
      throw new PolicyViolationError(
        'invalid_inherited_capability_requirements',
        'Trusted inherited capability requirements failed validation',
      );
    }
    if (!rawRequest || typeof rawRequest !== 'object' || Array.isArray(rawRequest)) {
      throw new PolicyViolationError('invalid_request', 'Task request must be an object');
    }
    const rawRecord: Record<string, unknown> = { ...(rawRequest as Record<string, unknown>) };
    const callerProvidedRole = rawRecord['role'] !== undefined;
    const overrideScan = { ...rawRecord };
    // Agent requirements are validated by AgentRoutingRequirementsSchema; their
    // descriptive backend/model criteria are not execution overrides.
    delete overrideScan['agent_requirements'];
    assertNoForbiddenOverrides(overrideScan);

    let selectedAgentId: string | null = null;
    let selectedAgentVersion: string | null = null;
    let agentRoutePlan: AgentRoutePlan | null = null;
    let agentRouteStatus: 'exact' | 'partial' | 'pinned' | null = null;
    const requestedAgentId = rawRecord['agent_id'];
    const requestedAgentVersion = rawRecord['agent_version'];
    const agentRequirements = rawRecord['agent_requirements'];
    if (requestedAgentVersion !== undefined && requestedAgentId === undefined) {
      throw new PolicyViolationError('invalid_agent_version', 'agent_version requires agent_id');
    }
    if ((requestedAgentId !== undefined && agentRequirements !== undefined) ||
        (requestedAgentVersion !== undefined && agentRequirements !== undefined)) {
      throw new PolicyViolationError('invalid_agent_route', 'Specify an Agent pin or Agent requirements, not both');
    }
    if (requestedAgentId !== undefined) {
      if (typeof requestedAgentId !== 'string') {
        throw new PolicyViolationError('invalid_agent_id', 'agent_id must be a string');
      }
      const agent = this.agentRegistry.resolveAgentForDispatch(requestedAgentId, {
        assignmentKey: auditContext.correlationId,
        initiatorId: auditContext.initiatorId,
        requestedVersion: typeof requestedAgentVersion === 'string' ? requestedAgentVersion : undefined,
      });
      if (!agent) {
        throw new PolicyViolationError(
          requestedAgentVersion !== undefined ? 'unknown_agent_version' : 'unknown_agent',
          requestedAgentVersion !== undefined
            ? `Agent '${requestedAgentId}' has no release '${String(requestedAgentVersion)}'`
            : `Unknown Agent '${requestedAgentId}'`,
        );
      }
      if (!agent.effective_enabled) {
        throw new PolicyViolationError('agent_unavailable', `Agent '${requestedAgentId}' release is disabled, deprecated or incompatible with this runtime`);
      }
      if (typeof rawRecord['role'] === 'string') {
        const providedRole = this.registry.get(rawRecord['role'].trim());
        if (!providedRole || providedRole.id !== agent.role) {
          throw new PolicyViolationError('agent_role_conflict', 'The supplied role does not match the selected Agent canonical Role');
        }
      }
      rawRecord['role'] = agent.role;
      selectedAgentId = agent.id;
      selectedAgentVersion = agent.version;
      agentRouteStatus = 'pinned';
    } else if (agentRequirements !== undefined) {
      agentRoutePlan = await this.planAgentRoute(agentRequirements, {
        assignmentKey: auditContext.correlationId,
        initiatorId: auditContext.initiatorId,
      });
      if (!agentRoutePlan.selected_agent_id || !agentRoutePlan.selected_agent_version || !agentRoutePlan.selected_role) {
        const explanation = agentRoutePlan.candidates.slice(0, 8)
          .map((candidate) => `${candidate.agent_id}:${candidate.status}:${candidate.reasons.join('+')}`)
          .join('; ');
        throw new PolicyViolationError(
          'agent_route_unavailable',
          `No acceptable Agent route for task class '${agentRoutePlan.task_class}'. ${explanation || 'No compatible Agent candidates were found.'}`,
        );
      }
      if (typeof rawRecord['role'] === 'string') {
        const providedRole = this.registry.get(rawRecord['role'].trim());
        if (!providedRole || providedRole.id !== agentRoutePlan.selected_role) {
          throw new PolicyViolationError('agent_role_conflict', 'The supplied role does not match the Agent selected by the routing requirements');
        }
      }
      rawRecord['role'] = agentRoutePlan.selected_role;
      rawRecord['agent_id'] = agentRoutePlan.selected_agent_id;
      selectedAgentId = agentRoutePlan.selected_agent_id;
      selectedAgentVersion = agentRoutePlan.selected_agent_version;
      agentRouteStatus = agentRoutePlan.status === 'partial' ? 'partial' : 'exact';
    }

    const roleName = rawRecord['role'];
    if (typeof roleName !== 'string' || !roleName.trim()) {
      throw new PolicyViolationError('invalid_request', 'Missing required "role" field');
    }

    // Resolve optional Project Mode binding (when `project` is specified).
    // When omitted, task executes in Daily Session mode (~/.kestreldock/{outputs,conversations}).
    let activeProject: ProjectRecord | null = null;
    if (typeof rawRecord['project'] === 'string' && rawRecord['project'].trim()) {
      activeProject = this.projectManager.requireProject(rawRecord['project'].trim(), {
        tenantId: getTenantFilterForPrincipal(auditContext),
      });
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

    const agentRouting: AgentRoutingDecision = {
      agentId: selectedAgentId,
      agentVersion: selectedAgentVersion,
      routeStatus: agentRouteStatus,
    };

    // Explicit remote node routing (or automatic routing for remote-bound project)
    if (requestedNode && requestedNode !== 'local' && requestedNode !== 'auto') {
      const maybeRole = this.registry.get(roleName.trim());
      const { remotePayload } = this.prepareRemoteDispatch(
        requestedNode,
        rawRecord,
        maybeRole,
        dispatchOpts,
      );
      if (batchRoutingState) {
        recordBatchVirtualLoad(batchRoutingState, requestedNode, maybeRole);
      }
      return {
        kind: 'remote',
        targetNodeId: requestedNode,
        remotePayload,
        agentRouting,
        activeProject,
        auditContext,
        inheritedCapabilityRequirements: dispatchOpts.inheritedCapabilityRequirements,
      };
    }

    const role = this.registry.requireEnabled(roleName.trim());
    const selectedRouteAgent = selectedAgentId
      ? (selectedAgentVersion
          ? this.agentRegistry.getAgentVersion(selectedAgentId, selectedAgentVersion)
          : this.agentRegistry.getAgent(selectedAgentId))
      : undefined;
    const rawConstraints = rawRecord['constraints'];
    const constraintRecord = rawConstraints && typeof rawConstraints === 'object' && !Array.isArray(rawConstraints)
      ? rawConstraints as Record<string, unknown>
      : {};
    const taskWorker = typeof constraintRecord['worker'] === 'string' ? constraintRecord['worker'] : undefined;
    const workerPreference: RoleWorkerRoutePreference = taskWorker
      ? {
          workerRef: taskWorker,
          selectionReason: 'task_constraint',
          allowAlternative: false,
          networkScope: constraintRecord['network_scope'] === 'local_only' ? 'local_only' : 'any',
        }
      : selectedRouteAgent?.preferred_worker
        ? {
            workerRef: selectedRouteAgent.preferred_worker,
            selectionReason: 'agent_preference',
            allowAlternative: false,
            networkScope: constraintRecord['network_scope'] === 'local_only' || selectedRouteAgent.network_scope === 'local_only' ? 'local_only' : 'any',
          }
        : {
            workerRef: getRoleDefaultWorkerRef(role),
            selectionReason: role.default_worker ? 'role_default' : 'role_legacy',
            allowAlternative: true,
            networkScope: constraintRecord['network_scope'] === 'local_only' ? 'local_only' : 'any',
          };
    if (agentRoutePlan?.required_backend) workerPreference.requiredBackend = agentRoutePlan.required_backend;
    if (agentRoutePlan?.required_model_id) workerPreference.requiredModelId = agentRoutePlan.required_model_id;
    let plannedWorker: SelectedRoleWorker | undefined;
    let routeRequirements: NodeCapabilityRequirementSetV1 | undefined;
    let routeCandidates: NodeWorkerRouteCandidateEvidence[] | undefined;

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
      const backendChecksPromise = batchRoutingState
        ? (batchRoutingState.backendChecksPromise ??= Promise.all(
            Array.from(this.backends.values()).map((b) => b.healthCheck()),
          ))
        : Promise.all(Array.from(this.backends.values()).map((b) => b.healthCheck()));
      const backendChecks = await backendChecksPromise;
      const backendsOk = backendChecks.length === 0 || backendChecks.some((b) => b.ok);
      if (requestedNode === 'auto' || !backendsOk || hasStorageRequirement || hasResourceRequirements) {
        const localCapacityPromise = batchRoutingState
          ? (batchRoutingState.localCapacityPromise ??= new LifecycleManager({
              config: this.config,
              stateStore: this.stateStore,
              projectManager: this.projectManager,
            }).readFilesystemCapacity())
          : new LifecycleManager({
              config: this.config,
              stateStore: this.stateStore,
              projectManager: this.projectManager,
            }).readFilesystemCapacity();
        const localCapacitySample = await localCapacityPromise;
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
        await this.workerRegistry.refreshWorkerAuth();
        const localPiAdapter = this.adapters.get('pi_worker');
        const localPiStatus =
          localPiAdapter instanceof PiWorkerAdapter
            ? localPiAdapter.getRuntimeStatus()
            : { available: false, resolvedPath: null, fallbackEnabled: true };
        const localToolReadiness = this.toolReadinessProber.getCachedSnapshot();
        const localWorkerHealth = buildNodeWorkerHealthProfile({
          backends: backendChecks,
          roles: this.registry.listAll().map((r) => ({
            id: r.id,
            enabled: r.enabled && r.groupEnabled,
            adapter: r.adapter,
            capability: r.capability,
            data_policy: r.data_policy,
            tools: r.tools,
            allowed_workers: getRoleAllowedWorkers(r),
            default_worker: getRoleDefaultWorkerRef(r),
          })),
          builtinAdapters: {
            pi_worker: {
              available: localPiStatus.available,
              fallback_enabled: localPiStatus.fallbackEnabled,
              resolved_path: localPiStatus.resolvedPath,
            },
          },
          externalWorkers: this.workerRegistry.listWorkers().map((w) => ({
            id: w.id,
            enabled: w.enabled,
            available: w.available,
            network_policy: w.network_policy ?? 'allow_egress',
            state: w.state,
            use_node_backend_proxy: w.use_node_backend_proxy,
            protocol: w.protocol,
            acp_default_model: w.acp_default_model,
            inference_mode: w.inference_mode,
            backend: w.backend,
            model_id: w.model_id,
            execution_verified_at: w.execution_verified_at,
            execution_verification_source: w.execution_verification_source,
            execution_verification_state: w.execution_verification_state,
            ...(w.auth_hint ? { auth_hint: w.auth_hint } : {}),
          })),
          capabilityBindings: Object.fromEntries(
            Object.entries(this.config.capabilityBindings).map(([capability, binding]) => [
              capability,
              {
            backend: binding.backend,
            model_id: binding.model_id,
            is_local: this.backends.get(binding.backend)?.isLocal,
            supports_tools: this.backendRouter?.getModelHealthSnapshots(binding.backend)
              .find((model) => model.model_id === binding.model_id)?.supports_tools,
          },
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
          toolReadiness: localToolReadiness,
          modelSnapshots: this.backendRouter?.getModelHealthSnapshots(),
          sampledAt: new Date().toISOString(),
        });
        const decision = await this.nodeFederation.selectBestNodeForRole({
          role,
          workerPreference,
          requiredAvailableBytes,
          resourceRequirements,
          virtualLoadByNode: batchRoutingState?.virtualLoadByNode,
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
        } else if (decision.target === 'local') {
          plannedWorker = decision.selectedWorker;
          routeRequirements = decision.requirements;
          routeCandidates = decision.candidates;
        } else if (decision.target !== 'local') {
          const { remotePayload } = this.prepareRemoteDispatch(
            decision.target,
            rawRecord,
            role,
            dispatchOpts,
            decision.selectedWorker,
          );
          if (batchRoutingState) {
            recordBatchVirtualLoad(batchRoutingState, decision.target, role);
          }
          return {
            kind: 'remote',
            targetNodeId: decision.target,
            remotePayload,
            agentRouting,
            activeProject,
            auditContext,
            inheritedCapabilityRequirements: dispatchOpts.inheritedCapabilityRequirements,
          };
        }
      }
    }

    if (batchRoutingState) {
      recordBatchVirtualLoad(batchRoutingState, 'local', role);
    }

    return {
      kind: 'local',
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
      ...(plannedWorker ? { plannedWorker } : {}),
      ...(routeRequirements ? { routeRequirements } : {}),
      ...(routeCandidates ? { routeCandidates } : {}),
      auditContext,
      dispatchOpts,
    };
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
      const localCapability = await this.queryNodeCapabilitySnapshot();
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
        ? Array.from(new Set([...baseAllowed, this.config.paths.projectsDir, this.config.paths.outputsDir]))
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
    const resolveDefaultWorkspace = (): string => {
      if (activeProject?.root_path) return activeProject.root_path;
      if (effectiveAllowedWorkspaces.length === 0) return this.config.projectRoot;
      try {
        assertWorkspaceAllowed(this.config.projectRoot, effectiveAllowedWorkspaces);
        return this.config.projectRoot;
      } catch {
        // When a remote node runs from an immutable release directory (e.g. /opt/kestreldock/current)
        // outside allowedWorkspaces, fall back to the first existing permitted workspace directory.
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
        return this.config.projectRoot;
      }
    };
    const validated = validateDispatchRequest(localRequest, role, {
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

    const { capability, backend } = this.resolveCapability(
      role,
      validated.request.constraints?.network_scope,
    );
    // Hard guards: verify MCP bindings and resolve allowed worker + tighten-only network policy before queueing
    this.mcpPool.assertRoleBindingsAllowed(role);
    const selectedAgent = selectedAgentId
      ? (selectedAgentVersion
          ? this.agentRegistry.getAgentVersion(selectedAgentId, selectedAgentVersion)
          : this.agentRegistry.getAgent(selectedAgentId))
      : undefined;
    const resolvedWorker = this.workerRegistry.resolveWorkerForRole({
      role,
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
      const parentContractJson = auditContext.parentRunId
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
      this.stateStore.ensureAutoSessionForTask(runId, this.nodeFederation.localNodeId);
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
            resolvedWorker,
            request: validated.request,
            workspacePath: validated.workspacePath,
            capability,
            backend,
            timeoutMs: validated.effectiveTimeoutSeconds * 1000,
            tenantId: auditContext.tenantId ?? null,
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
        const plan = await this.planDispatchItem(item, itemOpts, batchRoutingState);
        if (plan.kind === 'local') {
          localEntries.push({ index, plan });
        } else {
          const group = remoteGroups.get(plan.targetNodeId) ?? [];
          group.push({ index, plan });
          remoteGroups.set(plan.targetNodeId, group);
        }
      } catch (error) {
        this.recordPolicyViolationAudit(error, itemOpts.auditContext);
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
        this.recordPolicyViolationAudit(error, entry.plan.auditContext);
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
              results[entry.index] = this.decorateRemoteTaskView(
                nodeId,
                remoteBatch.tasks[i]!,
                entry.plan.agentRouting,
                entry.plan.activeProject,
              );
            }
          } catch (error) {
            this.recordPolicyViolationAudit(error, groupAuditContext);
            throw error;
          }
          return;
        }

        await runWithBoundedConcurrency(
          entries,
          MAX_REMOTE_PER_NODE_TASK_FANOUT,
          async (entry) => {
            try {
              results[entry.index] = await this.dispatchRemotePlannedItem(entry.plan);
            } catch (error) {
              this.recordPolicyViolationAudit(error, entry.plan.auditContext);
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

  /** Metric definitions are global schema; sample values are intentionally local-node scoped here. */
  public getMetricDefinitions() {
    return { scope: 'metric_schema', definitions: getMetricDefinitionList() };
  }

  /** Query local metric samples with bounded ID-cursor pagination. */
  public listMetricSamples(input: unknown) {
    const query = validateMetricSampleQuery(input);
    const rows = this.stateStore.listMetricSamples({
      name: query.name,
      subjectKind: query.subjectKind,
      subjectId: query.subjectId,
      since: query.since,
      until: query.until,
      afterId: query.afterId,
      limit: query.limit + 1,
    });
    const hasMore = rows.length > query.limit;
    const samples = hasMore ? rows.slice(0, query.limit) : rows;
    return {
      scope: 'local_node' as const,
      node_id: this.nodeFederation.localNodeId,
      samples,
      next_after_id: samples.at(-1)?.id ?? query.afterId,
      has_more: hasMore,
    };
  }

  /** Federated metric query with a topology- and filter-bound per-node vector cursor. */
  public async listFederatedMetricSamples(input: unknown, cursor?: string) {
    const query = validateMetricSampleQuery(input);
    const localNodeId = this.nodeFederation.localNodeId;
    const configuredNodes = this.nodeFederation.listNodes();
    const enabledNodes = configuredNodes.filter((node) => node.enabled).sort((a, b) => a.id.localeCompare(b.id));
    const disabledNodes = configuredNodes.filter((node) => !node.enabled).map((node) => node.id).sort();
    const nodeIds = [localNodeId, ...enabledNodes.map((node) => node.id)].sort();
    const afterByNode: Record<string, number> = Object.fromEntries(nodeIds.map((id) => [id, 0]));

    if (cursor) {
      try {
        if (cursor.length > 8192) throw new Error('cursor too large');
        const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
          version?: number; node_ids?: unknown; after_by_node?: unknown; query?: unknown;
        };
        if (decoded.version !== 1 || !Array.isArray(decoded.node_ids) || !decoded.after_by_node
          || typeof decoded.after_by_node !== 'object' || Array.isArray(decoded.after_by_node)) throw new Error('invalid shape');
        const cursorNodeIds = decoded.node_ids;
        if (cursorNodeIds.length !== nodeIds.length || cursorNodeIds.some((id, index) => typeof id !== 'string' || id !== nodeIds[index])) throw new Error('topology changed');
        if (JSON.stringify(decoded.query) !== JSON.stringify(query)) throw new Error('query changed');
        const offsets = decoded.after_by_node as Record<string, unknown>;
        if (Object.keys(offsets).length !== nodeIds.length || Object.keys(offsets).sort().some((id, index) => id !== [...nodeIds].sort()[index])) throw new Error('offset keys changed');
        for (const id of nodeIds) {
          const offset = offsets[id];
          if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('invalid offset');
          afterByNode[id] = offset;
        }
      } catch {
        throw new Error('Invalid or stale federated metric cursor; restart the query');
      }
    } else {
      for (const id of nodeIds) afterByNode[id] = query.afterId;
    }

    type SampleEntry = { id: number; event_key: string; node_id: string; sample: NonNullable<ReturnType<typeof validateMetricSample>> };
    const pages = new Map<string, SampleEntry[]>();
    const localRows = this.stateStore.listMetricSamples({
      name: query.name, subjectKind: query.subjectKind, subjectId: query.subjectId,
      since: query.since, until: query.until, afterId: afterByNode[localNodeId] ?? 0,
      limit: query.limit + 1,
    });
    const localHasMore = localRows.length > query.limit;
    pages.set(localNodeId, localRows.slice(0, query.limit).map((row) => ({
      id: row.id, event_key: `${localNodeId}:${row.id}`, node_id: localNodeId, sample: row.sample,
    })));

    const failures: Array<{ node_id: string; status: 'offline' | 'invalid_telemetry' | 'query_failed'; message: string }> = [];
    const queriedNodes: string[] = [localNodeId];
    const disabledNodeIds = disabledNodes;
    let hasMoreFromSource = localHasMore;

    if (enabledNodes.length > 0) {
      let probes = [] as Awaited<ReturnType<typeof this.nodeFederation.probeAllNodes>>;
      let probeFailed = false;
      try { probes = await this.nodeFederation.probeAllNodes({ forceRefresh: true, enabledOnly: true }); }
      catch { probeFailed = true; }
      const probeMap = new Map(probes.map((item) => [item.node.id, item]));
      const remoteResults = await Promise.all(enabledNodes.map(async (node) => {
        if (probeFailed) return { kind: 'failure' as const, nodeId: node.id, failure: { node_id: node.id, status: 'offline' as const, message: 'Node health probe failed' } };
        const probe = probeMap.get(node.id);
        if (!probe || !probe.online) return { kind: 'failure' as const, nodeId: node.id, failure: { node_id: node.id, status: 'offline' as const, message: 'Node is unavailable' } };
        if (probe.healthTelemetryInvalid === true) return { kind: 'failure' as const, nodeId: node.id, failure: { node_id: node.id, status: 'invalid_telemetry' as const, message: 'Node health telemetry is invalid' } };
        try {
          const remote = await this.nodeFederation.callRemoteMcpTool<{
            scope?: string; node_id?: string;
            samples?: Array<{ id: number; sample: unknown }>;
            has_more?: boolean; next_after_id?: number;
          }>(node.id, 'list_metric_samples', {
            name: query.name, subject_kind: query.subjectKind, subject_id: query.subjectId,
            since: query.since, until: query.until, after_id: afterByNode[node.id] ?? 0, limit: query.limit,
          });
          if (remote.scope !== 'local_node' || typeof probe.info?.node_id !== 'string' || !probe.info.node_id
            || remote.node_id !== probe.info.node_id || !Array.isArray(remote.samples)
            || remote.samples.length > query.limit || typeof remote.has_more !== 'boolean') throw new Error('invalid response');
          const page: SampleEntry[] = [];
          let priorId = afterByNode[node.id] ?? 0;
          for (const row of remote.samples) {
            if (!Number.isSafeInteger(row.id) || row.id <= priorId) throw new Error('invalid sample cursor');
            const sample = validateMetricSample(row.sample);
            if (!sample || (query.name && sample.name !== query.name)
              || (query.subjectKind && sample.subject.kind !== query.subjectKind)
              || (query.subjectId && sample.subject.id !== query.subjectId)
              || (query.since && Date.parse(sample.sampledAt) < Date.parse(query.since))
              || (query.until && Date.parse(sample.sampledAt) > Date.parse(query.until))) throw new Error('invalid sample');
            page.push({ id: row.id, event_key: `${node.id}:${row.id}`, node_id: node.id, sample });
            priorId = row.id;
          }
          const expectedNextAfterId = page.at(-1)?.id ?? (afterByNode[node.id] ?? 0);
          if (!Number.isSafeInteger(remote.next_after_id) || remote.next_after_id !== expectedNextAfterId) throw new Error('invalid next cursor');
          return { kind: 'success' as const, nodeId: node.id, page, hasMore: remote.has_more };
        } catch {
          return { kind: 'failure' as const, nodeId: node.id, failure: { node_id: node.id, status: 'query_failed' as const, message: 'Remote metric query failed or is unsupported' } };
        }
      }));
      for (const result of remoteResults) {
        if (result.kind === 'failure') {
          failures.push(result.failure);
          continue;
        }
        pages.set(result.nodeId, result.page);
        queriedNodes.push(result.nodeId);
        hasMoreFromSource ||= result.hasMore;
      }
    }

    // Each source page stays in ascending local-ID order. K-way merge by sample
    // time preserves a consumable prefix for every vector-cursor component.
    const positions = new Map<string, number>(nodeIds.map((id) => [id, 0]));
    const merged: SampleEntry[] = [];
    const fetchedCount = Array.from(pages.values()).reduce((sum, page) => sum + page.length, 0);
    while (merged.length < query.limit) {
      let next: SampleEntry | undefined;
      for (const id of nodeIds) {
        const candidate = pages.get(id)?.[positions.get(id) ?? 0];
        if (!candidate) continue;
        if (!next || candidate.sample.sampledAt.localeCompare(next.sample.sampledAt) > 0
          || (candidate.sample.sampledAt === next.sample.sampledAt && (candidate.node_id.localeCompare(next.node_id) < 0
            || (candidate.node_id === next.node_id && candidate.id < next.id)))) next = candidate;
      }
      if (!next) break;
      merged.push(next);
      positions.set(next.node_id, (positions.get(next.node_id) ?? 0) + 1);
    }

    const nextOffsets = { ...afterByNode };
    for (const entry of merged) nextOffsets[entry.node_id] = Math.max(nextOffsets[entry.node_id] ?? 0, entry.id);
    const hasUnconsumed = fetchedCount > merged.length;
    const hasMore = hasUnconsumed || hasMoreFromSource || failures.length > 0;
    const nextCursor = hasMore
      ? Buffer.from(JSON.stringify({ version: 1, node_ids: nodeIds, after_by_node: nextOffsets, query })).toString('base64url')
      : null;
    return {
      scope: 'federated' as const,
      samples: merged,
      next_cursor: nextCursor,
      has_more: hasMore,
      coverage: {
        complete: failures.length === 0 && disabledNodeIds.length === 0,
        local_node_id: localNodeId,
        queried_nodes: queriedNodes,
        failures,
        disabled_nodes: disabledNodeIds,
      },
    };
  }

  /** Latest bounded metric observations for the local node dashboard. */
  public listLatestMetricSamples(input: unknown = {}) {
    const query = validateMetricSampleQuery(input);
    const samples = this.stateStore.listLatestMetricSamples({
      name: query.name, subjectKind: query.subjectKind, subjectId: query.subjectId,
      since: query.since, until: query.until, limit: query.limit,
    });
    return {
      scope: 'local_node' as const,
      node_id: this.nodeFederation.localNodeId,
      sampled_at: samples[0]?.sample.sampledAt ?? null,
      samples,
    };
  }

  public getTask(runId: string): TaskSummaryView | null {
    const task = this.stateStore.getTask(runId);
    return task ? this.formatTaskView(task) : null;
  }

  public async getTraceTimeline(
    traceId: string,
    limit = 100,
    afterId = 0,
    cursor?: string,
    includeFederated = true,
    auditContext?: Partial<TaskAuditContext>,
  ) {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const safeAfterId = Math.max(0, Math.floor(Number.isFinite(afterId) ? afterId : 0));
    const localNodeId = this.nodeFederation.localNodeId;
    const configuredNodes = includeFederated ? this.nodeFederation.listNodes() : [];
    const enabledNodes = configuredNodes.filter((node) => node.enabled).sort((a, b) => a.id.localeCompare(b.id));
    const disabledNodes = configuredNodes.filter((node) => !node.enabled).map((node) => node.id).sort();
    const nodeIds = [localNodeId, ...enabledNodes.map((node) => node.id)].sort();
    const afterByNode: Record<string, number> = Object.fromEntries(nodeIds.map((id) => [id, 0]));

    if (cursor) {
      if (!includeFederated) throw new Error('Federated trace cursor is not valid in local-only mode');
      try {
        if (cursor.length > 8192) throw new Error('cursor too large');
        const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
          version?: number; node_ids?: unknown; after_by_node?: unknown;
        };
        if (decoded.version !== 1 || !Array.isArray(decoded.node_ids) || !decoded.after_by_node || typeof decoded.after_by_node !== 'object') {
          throw new Error('invalid cursor shape');
        }
        const cursorNodeIds = decoded.node_ids.filter((value): value is string => typeof value === 'string').sort();
        if (cursorNodeIds.length !== nodeIds.length || cursorNodeIds.some((id, index) => id !== nodeIds[index])) {
          throw new Error('node topology changed');
        }
        const offsets = decoded.after_by_node as Record<string, unknown>;
        if (Object.keys(offsets).sort().some((id, index) => id !== nodeIds[index]) || Object.keys(offsets).length !== nodeIds.length) {
          throw new Error('invalid cursor offsets');
        }
        for (const id of nodeIds) {
          const value = offsets[id];
          if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('invalid cursor offset');
          afterByNode[id] = value;
        }
      } catch {
        throw new Error('Invalid or stale trace cursor; restart the timeline query');
      }
    } else {
      afterByNode[localNodeId] = safeAfterId;
    }

    const localRunRows = this.stateStore.getTraceRuns(traceId, 501);
    const localRunsTruncated = localRunRows.length > 500;
    const localRunIds = new Set(localRunRows.slice(0, 500).map((run) => run.runId));
    const localRuns = localRunRows.slice(0, 500).map((run) => {
      const parentNodeId = run.parentRunId
        ? (localRunIds.has(run.parentRunId) ? localNodeId : run.originNodeId && run.originNodeId !== localNodeId ? run.originNodeId : null)
        : null;
      const parentRunId = run.parentRunId && parentNodeId && parentNodeId !== localNodeId
        ? encodeFederatedRunId(parentNodeId, run.parentRunId)
        : run.parentRunId;
      return {
        run_id: run.runId, node_id: localNodeId, parent_run_id: parentRunId, parent_node_id: parentNodeId,
        origin_node_id: run.originNodeId,
        kind: run.workflowNodeId ? 'workflow_node' : run.agentId ? 'agent' : run.workflowId ? 'workflow' : run.parentRunId ? 'child_task' : 'root',
        role: run.role, status: run.status, created_at: run.createdAt, started_at: run.startedAt,
        finished_at: run.finishedAt, workflow_id: run.workflowId, workflow_node_id: run.workflowNodeId, agent_id: run.agentId,
      };
    });

    const localRows = this.stateStore.getTraceEvents(traceId, safeLimit + 1, afterByNode[localNodeId] ?? 0);
    const localHasMore = localRows.length > safeLimit;
    type TimelineEvent = { id: number; event_key: string; node_id: string; run_id: string; ts: string; eventType: string; payload: Record<string, unknown> };
    const eventPages = new Map<string, TimelineEvent[]>();
    eventPages.set(localNodeId, localRows.slice(0, safeLimit).map((event) => ({
      id: event.id, event_key: `${localNodeId}:${event.id}`, node_id: localNodeId, run_id: event.runId,
      ts: event.ts, eventType: event.eventType, payload: event.payload,
    })).sort((a, b) => a.id - b.id));
    let hasMoreFromSource = localHasMore;
    let remoteRunsTruncated = false;
    const failures: Array<{ node_id: string; status: 'offline' | 'invalid_telemetry' | 'query_failed'; message: string }> = [];
    const queriedNodes: string[] = [];
    const remoteRuns: Array<Record<string, unknown>> = [];

    if (includeFederated && enabledNodes.length > 0) {
      let probes: NodeProbeResult[] = [];
      try {
        probes = await this.nodeFederation.probeAllNodes({ forceRefresh: true, enabledOnly: true });
      } catch {
        for (const node of enabledNodes) failures.push({ node_id: node.id, status: 'offline', message: 'Node health probe failed' });
      }
      const probeById = new Map(probes.map((probe) => [probe.node.id, probe]));
      const remoteResults = await Promise.all(enabledNodes.map(async (node) => {
        const probe = probeById.get(node.id);
        if (!probe || !probe.online) {
          return { kind: 'failure' as const, nodeId: node.id, failure: { node_id: node.id, status: 'offline' as const, message: 'Node is unavailable' } };
        }
        if (probe.healthTelemetryInvalid === true) {
          return { kind: 'failure' as const, nodeId: node.id, failure: { node_id: node.id, status: 'invalid_telemetry' as const, message: 'Node health telemetry is invalid' } };
        }
        try {
          const remote = await this.nodeFederation.callRemoteMcpTool<{
            events: Array<{ id: number; run_id: string; ts: string; eventType: string; payload: Record<string, unknown> }>;
            runs: Array<Record<string, unknown>>; has_more?: boolean; runs_truncated?: boolean;
          }>(node.id, 'get_trace_timeline', {
            trace_id: traceId, limit: safeLimit, after_id: afterByNode[node.id] ?? 0, include_federated: false,
          }, { auditContext });
          if (!Array.isArray(remote.events) || !Array.isArray(remote.runs)) throw new Error('Invalid remote timeline response');
          return { nodeId: node.id, remote };
        } catch {
          return { nodeId: node.id, failure: { node_id: node.id, status: 'query_failed' as const, message: 'Remote trace query failed or is unsupported' } };
        }
      }));

      for (const result of remoteResults) {
        if ('failure' in result && result.failure) {
          failures.push(result.failure);
          continue;
        }
        if (!('remote' in result) || !result.remote || !Array.isArray(result.remote.events) || !Array.isArray(result.remote.runs)) {
          failures.push({ node_id: result.nodeId, status: 'query_failed', message: 'Remote trace response is invalid' });
          continue;
        }
        queriedNodes.push(result.nodeId);
        const remote = result.remote;
        hasMoreFromSource ||= remote.has_more === true;
        remoteRunsTruncated ||= remote.runs_truncated === true;
        const remoteRunIds = new Set(remote.runs.map((run) => typeof run['run_id'] === 'string' ? run['run_id'] as string : ''));
        for (const run of remote.runs) {
          const rawRunId = typeof run['run_id'] === 'string' ? run['run_id'] : '';
          if (!rawRunId) continue;
          const rawParentId = typeof run['parent_run_id'] === 'string' ? run['parent_run_id'] : null;
          const originNodeId = typeof run['origin_node_id'] === 'string' ? run['origin_node_id'] : null;
          const parsedParent = rawParentId ? parseFederatedRunId(rawParentId) : null;
          const parentNodeId = !rawParentId ? null : parsedParent?.nodeId
            ?? (remoteRunIds.has(rawParentId) ? result.nodeId : originNodeId && originNodeId !== result.nodeId ? originNodeId : null);
          const parentRunId = !rawParentId ? null : parsedParent ? rawParentId
            : parentNodeId === localNodeId ? rawParentId
              : parentNodeId ? encodeFederatedRunId(parentNodeId, rawParentId) : rawParentId;
          remoteRuns.push({ ...run, run_id: encodeFederatedRunId(result.nodeId, rawRunId), node_id: result.nodeId,
            parent_run_id: parentRunId, parent_node_id: parentNodeId });
        }
        const page = remote.events
          .filter((event) => Number.isSafeInteger(event.id) && typeof event.run_id === 'string' && typeof event.ts === 'string')
          .map((event) => ({ ...event, event_key: `${result.nodeId}:${event.id}`, node_id: result.nodeId,
            run_id: encodeFederatedRunId(result.nodeId, event.run_id) }))
          .sort((a, b) => a.id - b.id);
        eventPages.set(result.nodeId, page);
      }
    }

    // K-way merge the node-local ID-ordered pages. This preserves a prefix per
    // node, so advancing each vector-cursor offset cannot skip a prefetched row.
    const pagePositions = new Map<string, number>(nodeIds.map((id) => [id, 0]));
    const events: TimelineEvent[] = [];
    const fetchedEventCount = Array.from(eventPages.values()).reduce((sum, page) => sum + page.length, 0);
    while (events.length < safeLimit) {
      let next: TimelineEvent | undefined;
      for (const nodeId of nodeIds) {
        const candidate = eventPages.get(nodeId)?.[pagePositions.get(nodeId) ?? 0];
        if (!candidate) continue;
        if (!next || candidate.ts.localeCompare(next.ts) < 0
          || (candidate.ts === next.ts && (candidate.node_id.localeCompare(next.node_id) < 0
            || (candidate.node_id === next.node_id && candidate.id < next.id)))) next = candidate;
      }
      if (!next) break;
      events.push(next);
      pagePositions.set(next.node_id, (pagePositions.get(next.node_id) ?? 0) + 1);
    }
    const nextOffsets = { ...afterByNode };
    for (const event of events) nextOffsets[event.node_id] = Math.max(nextOffsets[event.node_id] ?? 0, event.id);
    const hasMore = fetchedEventCount > events.length || hasMoreFromSource || failures.length > 0;
    const nextCursor = hasMore && includeFederated
      ? Buffer.from(JSON.stringify({ version: 1, node_ids: nodeIds, after_by_node: nextOffsets })).toString('base64url')
      : null;

    const allRuns = [...localRuns, ...remoteRuns];
    const allRunIds = new Set(allRuns.map((run) => run['run_id'] as string));
    const rootRunIds = allRuns.filter((run) => {
      const parent = typeof run['parent_run_id'] === 'string' ? run['parent_run_id'] : null;
      return !parent || !allRunIds.has(parent);
    }).map((run) => run['run_id'] as string);

    return {
      trace_id: traceId,
      events,
      runs: allRuns,
      root_run_ids: rootRunIds,
      runs_truncated: localRunsTruncated || remoteRunsTruncated,
      next_after_id: nextOffsets[localNodeId] ?? safeAfterId,
      next_cursor: nextCursor,
      has_more: hasMore,
      coverage: {
        complete: failures.length === 0 && disabledNodes.length === 0,
        local_node_id: localNodeId,
        queried_nodes: queriedNodes,
        failures,
        disabled_nodes: disabledNodes,
      },
    };
  }

  public getTraceEvents(
    traceId: string, limit = 100, afterId = 0,
  ): { trace_id: string; events: Array<{ id: number; run_id: string; ts: string; eventType: string; payload: Record<string, unknown> }>; next_after_id: number; has_more: boolean } {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const safeAfterId = Math.max(0, Math.floor(Number.isFinite(afterId) ? afterId : 0));
    const rows = this.stateStore.getTraceEvents(traceId, safeLimit + 1, safeAfterId);
    const hasMore = rows.length > safeLimit;
    const events = (hasMore ? rows.slice(0, safeLimit) : rows).map((event) => ({
      id: event.id, run_id: event.runId, ts: event.ts, eventType: event.eventType, payload: event.payload,
    }));
    return { trace_id: traceId, events, next_after_id: events.at(-1)?.id ?? safeAfterId, has_more: hasMore };
  }

  public async getTaskEvents(
    runId: string,
    limit = 100,
    afterId = 0,
    auditContext?: Partial<TaskAuditContext>,
  ): Promise<{
    run_id: string;
    node_id: string;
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
      }, { auditContext });
      return {
        ...remotePage,
        run_id: encodeFederatedRunId(fed.nodeId, remotePage.run_id),
        node_id: fed.nodeId,
        events: remotePage.events.map((event) => ({
          ...event,
          payload: this.backfillTaskEventMetadata(
            event.payload,
            fed.remoteRunId,
            fed.nodeId,
            remotePage.audit_context?.correlationId ?? null,
          ),
        })),
      };
    }
    const task = this.stateStore.getTask(runId);
    if (!task) return null;
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const safeAfterId = Math.max(0, Math.floor(Number.isFinite(afterId) ? afterId : 0));
    const events = this.stateStore.getEvents(runId, safeLimit + 1, safeAfterId);
    const hasMore = events.length > safeLimit;
    const page = hasMore ? events.slice(0, safeLimit) : events;
    const localNodeId = this.nodeFederation.localNodeId;
    const trustedCorrelationId = task.auditContext?.correlationId ?? null;
    return {
      run_id: runId,
      node_id: localNodeId,
      audit_context: task.auditContext ?? null,
      events: page.map((event) => ({
        ...event,
        payload: this.backfillTaskEventMetadata(
          event.payload,
          runId,
          localNodeId,
          trustedCorrelationId,
        ),
      })),
      next_after_id: page.at(-1)?.id ?? safeAfterId,
      has_more: hasMore,
    };
  }

  /**
   * Backfills trusted structural metadata onto a task event payload so legacy
   * events (written before StateStore enrichment) read back with the same
   * schema as new ones. The trusted node id always overrides any self-reported
   * payload value; other fields keep existing values when already present.
   * `source` is a producer-classification hint, not node identity: current writes
   * are stamped through StateStore's trusted source option, while historical
   * whitelisted labels remain for backward compatibility. `node_id` is authoritative.
   */
  private backfillTaskEventMetadata(
    payload: Record<string, unknown>,
    runId: string,
    nodeId: string,
    correlationId: string | null,
  ): Record<string, unknown> {
    const schemaVersion =
      typeof payload['schema_version'] === 'number' ? payload['schema_version'] : 1;
    const resolvedRunId =
      typeof payload['run_id'] === 'string' ? payload['run_id'] : runId;
    const trustedCorrelationId =
      correlationId
      ?? (typeof payload['correlation_id'] === 'string' ? payload['correlation_id'] : null)
      ?? (typeof payload['correlationId'] === 'string' ? payload['correlationId'] : null);
    const agentId =
      typeof payload['agent_id'] === 'string' ? payload['agent_id']
      : typeof payload['agentId'] === 'string' ? payload['agentId']
      : null;
    const source = payload['source'] === 'worker' || payload['source'] === 'agent' || payload['source'] === 'hub'
      ? payload['source']
      : 'hub';
    return {
      ...payload,
      source,
      schema_version: schemaVersion,
      run_id: resolvedRunId,
      node_id: nodeId,
      correlation_id: trustedCorrelationId,
      agent_id: agentId,
    };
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

  private toAgentWorkflowView(record: import('./types.js').AgentWorkflowRecord): AgentWorkflowRecord & {
    spec: AgentWorkflowSpec | null;
    execution: AgentWorkflowExecutionResult | null;
  } {
    let spec: AgentWorkflowSpec | null = null;
    try { spec = AgentWorkflowSpecSchema.parse(JSON.parse(record.specJson)); } catch { /* malformed persisted specs fail closed */ }
    return { ...record, spec, execution: parseAgentWorkflowResult(record.resultJson) };
  }

  public createAgentWorkflow(
    rawSpec: unknown,
    auditContext?: Partial<TaskAuditContext>,
  ): ReturnType<KestrelDockDispatcher['getAgentWorkflow']> {
    const parsed = AgentWorkflowSpecSchema.safeParse(rawSpec);
    if (!parsed.success) {
      throw new PolicyViolationError('invalid_agent_workflow', 'Agent workflow specification failed schema validation');
    }
    try { validateAgentWorkflowGraph(parsed.data); } catch (error) {
      throw new PolicyViolationError('invalid_agent_workflow_graph', error instanceof Error ? error.message : 'Invalid workflow dependency graph');
    }
    const workflowId = `wf_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const batchId = `awb_${randomUUID().slice(0, 12)}`;
    const initial = initialAgentWorkflowResult(parsed.data);
    this.stateStore.createAgentWorkflow({
      workflowId,
      batchId,
      tenantId: getTenantFilterForPrincipal(auditContext) ?? null,
      spec: { ...parsed.data },
      result: initial as unknown as Record<string, unknown>,
      maxParallel: parsed.data.max_parallel,
    });
    this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_queued', {
      nodeCount: parsed.data.nodes.length,
      dependencyEdgeCount: parsed.data.nodes.reduce((sum, node) => sum + node.depends_on.length, 0),
      maxParallel: parsed.data.max_parallel,
      failurePolicy: parsed.data.failure_policy,
    });
    this.launchAgentWorkflowRun(workflowId);
    return this.getAgentWorkflow(workflowId);
  }

  public getAgentWorkflow(workflowId: string, tenantId?: string): (AgentWorkflowRecord & {
    spec: AgentWorkflowSpec | null;
    execution: AgentWorkflowExecutionResult | null;
  }) | null {
    const record = this.stateStore.getAgentWorkflow(workflowId);
    if (!record || (tenantId !== undefined && record.tenantId !== tenantId)) return null;
    return this.toAgentWorkflowView(record);
  }

  public listAgentWorkflows(limit = 50, tenantId?: string): Array<AgentWorkflowRecord & {
    spec: AgentWorkflowSpec | null;
    execution: AgentWorkflowExecutionResult | null;
  }> {
    return this.stateStore.listAgentWorkflows(limit, tenantId).map((record) => this.toAgentWorkflowView(record));
  }

  public getAgentWorkflowEvents(workflowId: string, limit = 100, afterId = 0, tenantId?: string) {
    if (!this.getAgentWorkflow(workflowId, tenantId)) return null;
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const fetched = this.stateStore.getAgentWorkflowEvents(workflowId, safeLimit + 1, afterId);
    const events = fetched.slice(0, safeLimit);
    const nextId = events.at(-1)?.id ?? afterId;
    return {
      workflow_id: workflowId,
      events,
      next_after_id: nextId,
      has_more: fetched.length > safeLimit,
    };
  }

  public async waitForAgentWorkflow(workflowId: string, timeoutSeconds = 25, tenantId?: string) {
    if (!this.getAgentWorkflow(workflowId, tenantId)) return null;
    const running = this.activeAgentWorkflowRuns.get(workflowId);
    const bounded = Math.max(0, Math.min(300, Number.isFinite(timeoutSeconds) ? timeoutSeconds : 25));
    if (running && bounded > 0) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          running,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, bounded * 1000);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return this.getAgentWorkflow(workflowId, tenantId);
  }

  public resumeAgentWorkflow(workflowId: string, tenantId?: string) {
    if (!this.getAgentWorkflow(workflowId, tenantId)) return null;
    const record = this.stateStore.getAgentWorkflow(workflowId);
    if (!record) return null;
    if (record.status !== 'partial') {
      throw new PolicyViolationError('workflow_not_resumable', 'Only partial Agent workflows can be explicitly resumed');
    }
    const view = this.toAgentWorkflowView(record);
    if (!view.spec || !view.execution) {
      throw new PolicyViolationError('workflow_state_invalid', 'Persisted Agent workflow state is invalid');
    }
    this.cancelledAgentWorkflows.delete(workflowId);
    this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_resume_requested', {
      pendingNodes: Object.values(view.execution.nodes).filter((node) => node.status === 'pending').map((node) => node.nodeId),
      replayExistingChildren: false,
    });
    this.launchAgentWorkflowRun(workflowId);
    return this.getAgentWorkflow(workflowId, tenantId);
  }

  public async cancelAgentWorkflow(workflowId: string, tenantId?: string) {
    if (!this.getAgentWorkflow(workflowId, tenantId)) return null;
    const record = this.stateStore.getAgentWorkflow(workflowId);
    if (!record) return null;
    if (['succeeded', 'failed', 'cancelled'].includes(record.status)) return this.getAgentWorkflow(workflowId, tenantId);
    this.cancelledAgentWorkflows.add(workflowId);
    const view = this.toAgentWorkflowView(record);
    const execution: AgentWorkflowExecutionResult = view.execution ?? {
      version: 1,
      nodes: {} as Record<string, AgentWorkflowNodeResult>,
      cancelRequested: true,
    };
    execution.cancelRequested = true;
    this.stateStore.updateAgentWorkflow(workflowId, 'running', {
      result: execution as unknown as Record<string, unknown>,
    });
    this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_cancel_requested', {});
    const active = Object.values(execution.nodes).filter((node) =>
      node.runId && ['queued', 'running'].includes(node.status),
    );
    await Promise.all(active.map((node) => this.cancelTask(node.runId!).catch(() => null)));
    for (const node of Object.values(execution.nodes)) {
      if (['pending', 'queued', 'running'].includes(node.status)) {
        node.status = node.runId ? 'cancelled' : 'blocked';
        node.errorCode = 'workflow_cancelled';
        node.finishedAt = new Date().toISOString();
      }
    }
    const updated = this.stateStore.updateAgentWorkflow(workflowId, 'cancelled', {
      result: execution as unknown as Record<string, unknown>,
      errorCode: 'workflow_cancelled',
    });
    this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_cancelled', {});
    return updated ? this.toAgentWorkflowView(updated) : null;
  }

  private launchAgentWorkflowRun(workflowId: string): void {
    if (this.activeAgentWorkflowRuns.has(workflowId)) return;
    const run = this.executeAgentWorkflow(workflowId).catch(() => {
      const current = this.stateStore.getAgentWorkflow(workflowId);
      if (current && !['succeeded', 'failed', 'cancelled'].includes(current.status)) {
        this.stateStore.updateAgentWorkflow(workflowId, 'failed', { errorCode: 'workflow_runner_failed' });
        this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_runner_failed', {
          errorCode: 'workflow_runner_failed',
        });
      }
    });
    this.activeAgentWorkflowRuns.set(workflowId, run);
    void run.finally(() => {
      if (this.activeAgentWorkflowRuns.get(workflowId) === run) {
        this.activeAgentWorkflowRuns.delete(workflowId);
      }
    });
  }

  private async executeAgentWorkflow(workflowId: string): Promise<void> {
    let record = this.stateStore.getAgentWorkflow(workflowId);
    if (!record) return;
    const view = this.toAgentWorkflowView(record);
    if (!view.spec || !view.execution) {
      this.stateStore.updateAgentWorkflow(workflowId, 'failed', { errorCode: 'workflow_state_invalid' });
      return;
    }
    const spec = view.spec;
    const order = validateAgentWorkflowGraph(spec);
    let execution = view.execution;
    if (execution.cancelRequested || this.cancelledAgentWorkflows.has(workflowId)) {
      await this.cancelAgentWorkflow(workflowId);
      return;
    }
    this.stateStore.updateAgentWorkflow(workflowId, 'running', {
      result: execution as unknown as Record<string, unknown>,
    });
    this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_started', {
      resumed: record.status === 'partial',
    });

    const persist = () => {
      const latestRecord = this.stateStore.getAgentWorkflow(workflowId);
      const latestExecution = parseAgentWorkflowResult(latestRecord?.resultJson ?? null);
      if (latestExecution?.cancelRequested) execution.cancelRequested = true;
      this.stateStore.updateAgentWorkflow(workflowId, 'running', {
        result: execution as unknown as Record<string, unknown>,
      });
    };
    const setNode = (nodeId: string, patch: Partial<AgentWorkflowNodeResult>) => {
      const current = execution.nodes[nodeId];
      if (!current) return;
      execution.nodes[nodeId] = { ...current, ...patch };
      persist();
    };

    // Recover child run IDs that committed locally before the workflow result was
    // updated. Remote dispatch uncertainty is never replayed automatically.
    const localChildren = this.stateStore.listTasks({ batchId: record.batchId, limit: 100 });
    for (const child of localChildren) {
      const context = child.auditContext;
      if (context?.workflowId !== workflowId || !context.workflowNodeId) continue;
      const current = execution.nodes[context.workflowNodeId];
      if (current && !current.runId) {
        setNode(context.workflowNodeId, { runId: child.runId, status: 'queued' });
        this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_recovered', {
          nodeId: context.workflowNodeId,
          runId: child.runId,
        });
      }
    }
    const intentEvents = this.stateStore.getAgentWorkflowEvents(workflowId, 501, 0)
      .filter((event) => event.eventType === 'workflow_node_dispatch_intent');
    const intentNodeIds = new Set(intentEvents.map((event) => String(event.payload['nodeId'] ?? '')));
    for (const node of Object.values(execution.nodes)) {
      if (!node.runId && ['queued', 'running'].includes(node.status) && !intentNodeIds.has(node.nodeId)) {
        setNode(node.nodeId, { status: 'pending', startedAt: null });
      }
    }
    for (const nodeId of intentNodeIds) {
      const current = execution.nodes[nodeId];
      if (current && !current.runId && current.status === 'pending') {
        setNode(nodeId, {
          status: 'failed',
          errorCode: 'workflow_dispatch_outcome_unknown_no_replay',
          finishedAt: new Date().toISOString(),
        });
        this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_outcome_unknown', {
          nodeId,
          replay: false,
          errorCode: 'workflow_dispatch_outcome_unknown_no_replay',
        });
      }
    }

    const syncChildStates = async (): Promise<void> => {
      const runIds = Object.values(execution.nodes)
        .filter((node) => node.runId && ['queued', 'running'].includes(node.status))
        .map((node) => node.runId!);
      if (runIds.length === 0) return;
      const page = await this.waitForTasks(runIds, 'all', 0);
      for (const task of page.tasks) {
        const node = Object.values(execution.nodes).find((candidate) => candidate.runId === task.run_id);
        if (!node) continue;
        const mapped = task.status === 'succeeded' ? 'succeeded'
          : task.status === 'cancelled' ? 'cancelled'
          : ['failed', 'timed_out'].includes(task.status) ? 'failed'
          : task.status === 'running' ? 'running' : 'queued';
        if (mapped !== node.status || node.summary !== task.summary || node.errorCode !== (task.error?.code ?? null)) {
          setNode(node.nodeId, {
            status: mapped,
            summary: task.summary,
            errorCode: task.error?.code ?? null,
            finishedAt: ['succeeded', 'failed', 'cancelled'].includes(mapped) ? task.finished_at : null,
          });
          if (['succeeded', 'failed', 'cancelled'].includes(mapped)) {
            this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_completed', {
              nodeId: node.nodeId,
              runId: task.run_id,
              status: mapped,
              errorCode: task.error?.code ?? null,
            });
          }
        }
      }
    };

    while (true) {
      record = this.stateStore.getAgentWorkflow(workflowId);
      if (!record) return;
      if (this.cancelledAgentWorkflows.has(workflowId)) {
        await this.cancelAgentWorkflow(workflowId);
        return;
      }
      const latestExecution = parseAgentWorkflowResult(record.resultJson);
      if (latestExecution?.cancelRequested) {
        await this.cancelAgentWorkflow(workflowId);
        return;
      }
      await syncChildStates();

      let changed = false;
      for (const nodeId of order) {
        const nodeSpec = spec.nodes.find((candidate) => candidate.id === nodeId);
        const nodeState = execution.nodes[nodeId];
        if (!nodeSpec || !nodeState || nodeState.status !== 'pending') continue;
        const dependencyStates = nodeSpec.depends_on.map((dependency) => execution.nodes[dependency]);
        if (dependencyStates.some((dependency) => dependency && ['failed', 'cancelled', 'blocked'].includes(dependency.status))) {
          setNode(nodeId, { status: 'blocked', errorCode: 'workflow_dependency_failed', finishedAt: new Date().toISOString() });
          this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_blocked', {
            nodeId, reasonCode: 'workflow_dependency_failed',
          });
          changed = true;
          continue;
        }
        const failureAlreadyObserved = Object.values(execution.nodes).some((item) =>
          ['failed', 'cancelled', 'blocked'].includes(item.status),
        );
        if (spec.failure_policy === 'stop' && failureAlreadyObserved) {
          setNode(nodeId, { status: 'blocked', errorCode: 'workflow_failure_policy_stop', finishedAt: new Date().toISOString() });
          this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_blocked', {
            nodeId, reasonCode: 'workflow_failure_policy_stop',
          });
          changed = true;
          continue;
        }
        if (!dependencyStates.every((dependency) => dependency?.status === 'succeeded')) continue;
        const activeNodes = Object.values(execution.nodes).filter((item) =>
          ['queued', 'running'].includes(item.status) && item.runId,
        );
        if (activeNodes.length >= spec.max_parallel) break;

        const correlationId = `wf_${workflowId.slice(-32)}_${nodeId}`.slice(0, 96);
        const now = new Date().toISOString();
        setNode(nodeId, { status: 'queued', startedAt: now, errorCode: null });
        this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_dispatch_intent', {
          nodeId,
          correlationId,
          replaySafe: 'persistent_scoped_idempotency',
        });

        const dependencyEntries = nodeSpec.depends_on.map((dependency) => execution.nodes[dependency]).filter(Boolean);
        const dependencyRunIds = dependencyEntries.map((dependency) => dependency!.runId).filter((id): id is string => Boolean(id));
        const dependencyViews = dependencyRunIds.length > 0
          ? (await this.waitForTasks(dependencyRunIds, 'all', 0)).tasks
          : [];
        const handoff = dependencyViews.map((dependencyTask) => {
          const node = dependencyEntries.find((entry) => entry?.runId === dependencyTask.run_id);
          let result: unknown = dependencyTask.result;
          if (result !== null && Buffer.byteLength(JSON.stringify(result), 'utf8') > 4096) result = null;
          return {
            node_id: node?.nodeId ?? dependencyTask.run_id,
            run_id: dependencyTask.run_id,
            status: dependencyTask.status,
            summary: dependencyTask.summary?.slice(0, 4000) ?? null,
            result,
            artifacts: dependencyTask.artifacts.slice(0, 20).map((artifact) => ({ name: artifact.name, mime_type: artifact.mimeType })),
          };
        });
        let handoffJson = JSON.stringify(handoff);
        while (Buffer.byteLength(handoffJson, 'utf8') > 12 * 1024 && handoff.length > 0) {
          const last = handoff[handoff.length - 1];
          if (last) {
            last.result = null;
            last.summary = last.summary?.slice(0, 1000) ?? null;
            last.artifacts = [];
          }
          handoffJson = JSON.stringify(handoff);
          if (Buffer.byteLength(handoffJson, 'utf8') > 12 * 1024 && handoff.length > 1) handoff.pop();
          else break;
        }
        const originalInputs = nodeSpec.inputs ? { ...nodeSpec.inputs } : {};
        const originalExtra = originalInputs.extra ? { ...originalInputs.extra } : {};
        if (Object.prototype.hasOwnProperty.call(originalExtra, 'kestreldock_workflow')) {
          setNode(nodeId, { status: 'failed', errorCode: 'workflow_reserved_input_collision', finishedAt: new Date().toISOString() });
          continue;
        }
        originalExtra['kestreldock_workflow'] = {
          workflow_id: workflowId,
          node_id: nodeId,
          dependencies: handoff,
        };
        originalInputs.extra = originalExtra;
        const enrichedTask = handoff.length > 0
          ? `${nodeSpec.task}\n\nCompleted Agent workflow dependency context (JSON):\n${handoffJson}`
          : nodeSpec.task;
        const childRequest: Record<string, unknown> = {
          ...(nodeSpec.agent_id ? { agent_id: nodeSpec.agent_id } : {}),
          ...(nodeSpec.agent_requirements ? { agent_requirements: nodeSpec.agent_requirements } : {}),
          task: enrichedTask,
          inputs: originalInputs,
          wait_seconds: 0,
          batch_id: record.batchId,
          ...(nodeSpec.timeout_seconds ? { timeout_seconds: nodeSpec.timeout_seconds } : {}),
        };
        try {
          let inheritedCapabilityRequirements: NodeCapabilityRequirementSetV1 | undefined;
          try {
            inheritedCapabilityRequirements = mergeNodeCapabilityRequirementSetsV1(
              view.spec.capability_requirements,
              nodeSpec.capability_requirements,
            );
          } catch {
            throw new PolicyViolationError(
              'invalid_inherited_capability_requirements',
              'Workflow parent and child capability requirements could not be safely merged',
            );
          }
          const child = await this.dispatchTask(childRequest, {
            inheritedCapabilityRequirements,
            auditContext: {
              initiator: 'system',
              initiatorId: 'agent-workflow',
              tenantId: record.tenantId,
              originNodeId: this.nodeFederation.localNodeId,
              parentRunId: null,
              workflowId,
              workflowNodeId: nodeId,
              correlationId,
            },
          });
          const childStatus: AgentWorkflowNodeResult['status'] = child.status === 'succeeded' ? 'succeeded'
            : child.status === 'failed' || child.status === 'timed_out' ? 'failed'
            : child.status === 'cancelled' ? 'cancelled'
            : child.status === 'running' ? 'running' : 'queued';
          setNode(nodeId, {
            runId: child.run_id,
            status: childStatus,
            summary: child.summary,
            errorCode: child.error?.code ?? null,
            finishedAt: ['succeeded', 'failed', 'cancelled'].includes(childStatus) ? child.finished_at : null,
          });
          this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_dispatched', {
            nodeId,
            runId: child.run_id,
            status: childStatus,
            agentId: child.agent_id ?? null,
            routeStatus: child.agent_route_status ?? null,
          });
          if (['succeeded', 'failed', 'cancelled'].includes(childStatus)) {
            this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_completed', {
              nodeId, runId: child.run_id, status: childStatus, errorCode: child.error?.code ?? null,
            });
          }
        } catch (error) {
          const errorCode = error instanceof PolicyViolationError ? error.code : 'workflow_node_dispatch_failed';
          setNode(nodeId, { status: 'failed', errorCode, finishedAt: new Date().toISOString() });
          this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_node_dispatch_failed', { nodeId, errorCode });
        }
        changed = true;
      }

      const activeIds = Object.values(execution.nodes)
        .filter((node) => node.runId && ['queued', 'running'].includes(node.status))
        .map((node) => node.runId!);
      const pending = Object.values(execution.nodes).some((node) => node.status === 'pending');
      if (activeIds.length > 0) {
        await this.waitForTasks(activeIds, 'any', 2);
        continue;
      }
      if (pending && changed) continue;
      if (pending && !changed) {
        for (const node of Object.values(execution.nodes)) {
          if (node.status === 'pending') {
            node.status = 'blocked';
            node.errorCode = 'workflow_dependencies_unresolved';
            node.finishedAt = new Date().toISOString();
          }
        }
        persist();
      }
      break;
    }

    const statuses = Object.values(execution.nodes).map((node) => node.status);
    const succeededCount = statuses.filter((status) => status === 'succeeded').length;
    const failedCount = statuses.filter((status) => ['failed', 'blocked'].includes(status)).length;
    const cancelledCount = statuses.filter((status) => status === 'cancelled').length;
    const finalStatus = this.cancelledAgentWorkflows.has(workflowId) || execution.cancelRequested
      ? 'cancelled'
      : succeededCount === statuses.length ? 'succeeded'
      : succeededCount === 0 && cancelledCount === statuses.length ? 'cancelled'
      : succeededCount === 0 && failedCount > 0 ? 'failed'
      : 'partial';
    this.stateStore.updateAgentWorkflow(workflowId, finalStatus, {
      result: execution as unknown as Record<string, unknown>,
      ...(finalStatus === 'failed' ? { errorCode: 'workflow_nodes_failed' } : {}),
    });
    this.stateStore.appendAgentWorkflowEvent(workflowId, 'workflow_completed', {
      status: finalStatus,
      succeeded: succeededCount,
      failedOrBlocked: failedCount,
      cancelled: cancelledCount,
    });
    this.cancelledAgentWorkflows.delete(workflowId);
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

  private recordBackendHealthTransitions(backends: BackendHealth[]): void {
    for (const backend of backends) {
      const backendId = backend.backend;
      let previous = this.backendHealthStates.get(backendId);
      if (previous === undefined) {
        const latest = this.stateStore.getLatestOperationsEventByResource('backend', backendId);
        if (latest?.event.eventType === 'backend.unavailable') previous = false;
        else if (latest?.event.eventType === 'backend.recovered') previous = true;
      }
      if (previous === backend.ok) {
        this.backendHealthStates.set(backendId, backend.ok);
        continue;
      }
      if (previous === undefined && backend.ok) {
        this.backendHealthStates.set(backendId, true);
        continue;
      }
      this.backendHealthStates.set(backendId, backend.ok);
      try {
        this.stateStore.recordOperationsEvent({
          sourceEventType: backend.ok ? 'backend_recovered' : 'backend_unavailable',
          nodeId: this.nodeFederation.localNodeId,
          resource: { kind: 'backend', id: backendId },
          details: { backendCode: backend.driver },
        });
      } catch {
        // Keep the previous observation so a later health read can retry event persistence.
        if (previous === undefined) this.backendHealthStates.delete(backendId);
        else this.backendHealthStates.set(backendId, previous);
      }
    }
  }

  public async getDiagnosticBundle(options: { maxBytes?: number } = {}): Promise<DiagnosticBundleV1> {
    const status = await this.getStatus();
    const incidents = [
      ...this.stateStore.listOperationsIncidents({ status: 'open', limit: 100 }).items,
      ...this.stateStore.listOperationsIncidents({ status: 'acknowledged', limit: 100 }).items,
    ].map(({ incident }) => ({
      id: incident.id, incidentKey: incident.incidentKey, titleCode: incident.titleCode,
      category: incident.category, severity: incident.severity, status: incident.status,
      resource: incident.resource, ...(incident.runId ? { runId: incident.runId } : {}),
      nodeId: incident.nodeId, ...(incident.traceId ? { traceId: incident.traceId } : {}),
      ...(incident.correlationId ? { correlationId: incident.correlationId } : {}),
      firstSeenAt: incident.firstSeenAt, lastSeenAt: incident.lastSeenAt,
      occurrenceCount: incident.occurrenceCount,
    }));
    const recentEvents = this.stateStore.listLatestOperationsEvents(100).map(({ event }) => ({
      eventKey: event.eventKey, eventType: event.eventType, summaryCode: event.summaryCode,
      category: event.category, severity: event.severity, occurredAt: event.occurredAt,
      resource: event.resource, ...(event.runId ? { runId: event.runId } : {}),
      nodeId: event.nodeId, ...(event.traceId ? { traceId: event.traceId } : {}),
      ...(event.correlationId ? { correlationId: event.correlationId } : {}),
    }));
    const metrics = this.stateStore.listLatestMetricSamples({ limit: 100 }).map(({ sample }) => ({
      name: sample.name, kind: sample.kind, value: sample.value, unit: sample.unit,
      subjectKind: sample.subject.kind, sampledAt: sample.sampledAt, source: sample.source,
      confidence: sample.confidence, attribution: sample.attribution,
      ...(sample.freshnessTtlMs !== undefined ? { freshnessTtlMs: sample.freshnessTtlMs } : {}),
    }));
    const nodes = this.nodeFederation.listNodes().filter((node) => node.id === this.nodeFederation.localNodeId).map((node) => ({
      id: node.id, enabled: node.enabled, priority: node.priority,
      trustZone: node.trust_zone, readonlyOnly: node.readonly_only,
    }));
    return buildDiagnosticBundle({
      generatedAt: new Date().toISOString(),
      nodeId: this.nodeFederation.localNodeId,
      sections: {
        health: {
          platform: {
            os: status.resource_profile.platform.os,
            release: status.resource_profile.platform.release,
            architecture: status.resource_profile.platform.architecture,
          },
          resources: {
            state: status.resource_profile.state,
            sampledAt: status.resource_profile.sampled_at,
            freshnessTtlMs: status.resource_profile.freshness_ttl_ms,
            cpu: {
              logicalCores: status.resource_profile.cpu.logical_cores,
              loadAverage1m: status.resource_profile.cpu.load_average_1m,
              loadAverage5m: status.resource_profile.cpu.load_average_5m,
              loadAverage15m: status.resource_profile.cpu.load_average_15m,
            },
            memory: {
              totalBytes: status.resource_profile.memory.total_bytes,
              freeBytes: status.resource_profile.memory.free_bytes,
              usedBytes: status.resource_profile.memory.used_bytes,
              usedPercent: status.resource_profile.memory.used_percent,
            },
            disk: status.resource_profile.disk ? {
              state: status.resource_profile.disk.state,
              totalBytes: status.resource_profile.disk.total_bytes,
              availableBytes: status.resource_profile.disk.available_bytes,
              usedPercent: status.resource_profile.disk.used_percent,
              pressureLevel: status.resource_profile.disk.pressure_level,
              sampledAt: status.resource_profile.disk.sampled_at,
            } : null,
            gpu: {
              state: status.resource_profile.gpu.state,
              backendReady: status.resource_profile.gpu.backend_ready,
              runtimeMetricsState: status.resource_profile.gpu.runtime_metrics_state,
            },
            confidence: status.resource_profile.confidence,
          },
          workerHealth: {
            state: status.worker_health.state,
          },
        },
        scheduler: {
          queuedTotal: status.scheduler.queuedTotal,
          queuedModel: status.scheduler.queuedModel,
          queuedTool: status.scheduler.queuedTool,
          activeModel: status.scheduler.activeModel,
          activeTool: status.scheduler.activeTool,
          maxQueueSize: status.scheduler.maxQueueSize,
          effectiveModelLimit: status.scheduler.effectiveModelLimit,
          activeToolLimit: status.scheduler.activeToolLimit,
          pressureLevel: status.scheduler.pressureLevel,
        },
        taskCounts: status.taskCounts,
        backends: status.backends.map((backend) => ({
          name: backend.backend, driver: backend.driver, available: backend.ok,
          latencyMs: backend.latencyMs, modelCount: backend.models.length,
        })),
        nodes,
        incidents,
        recentEvents,
        metrics,
      },
    }, options);
  }

  public async getStatus(options: { recordObservations?: boolean; probeToolReadiness?: boolean } = {}): Promise<{
    profile: string;
    platform: LoadedConfig['platform'];
    device: NodeDeviceInfo;
    process_memory: ProcessMemorySnapshot;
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
    await this.scheduler.refreshResourcePressure(options.recordObservations !== false);
    const backends = await Promise.all(
      Array.from(this.backends.values()).map((b) => b.healthCheck()),
    );
    if (options.recordObservations !== false) this.recordBackendHealthTransitions(backends);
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
    // Status callers may explicitly request observation-only reads (no event or metric writes).
    if (options.recordObservations !== false) {
      try {
        this.stateStore.appendMetricSamples(
          nodeResourceProfileToSamples(resourceProfile, this.nodeFederation.localNodeId),
        );
      } catch {
        // The status response remains useful even when telemetry storage is unavailable.
      }
    }
    await this.workerRegistry.refreshWorkerAuth();
    const shouldProbeTool = options.probeToolReadiness ?? (options.recordObservations !== false);
    const statusToolReadiness = shouldProbeTool
      ? await this.toolReadinessProber.probe().catch(() => null)
      : this.toolReadinessProber.getCachedSnapshot();
    const workerHealth = buildNodeWorkerHealthProfile({
      backends,
      roles: allRoles.map((role) => ({
        id: role.id,
        enabled: role.enabled && role.groupEnabled,
        adapter: role.adapter,
        capability: role.capability,
        data_policy: role.data_policy,
        tools: role.tools,
        allowed_workers: getRoleAllowedWorkers(role),
        default_worker: getRoleDefaultWorkerRef(role),
      })),
      builtinAdapters: {
        pi_worker: {
          available: piStatus.available,
          fallback_enabled: piStatus.fallbackEnabled,
          resolved_path: piStatus.resolvedPath,
        },
      },
      externalWorkers: this.workerRegistry.listWorkers().map((w) => ({
        id: w.id,
        enabled: w.enabled,
        available: w.available,
        network_policy: w.network_policy ?? 'allow_egress',
        state: w.state,
        use_node_backend_proxy: w.use_node_backend_proxy,
        protocol: w.protocol,
        acp_default_model: w.acp_default_model,
        inference_mode: w.inference_mode,
        backend: w.backend,
        model_id: w.model_id,
        execution_verified_at: w.execution_verified_at,
        execution_verification_source: w.execution_verification_source,
        execution_verification_state: w.execution_verification_state,
        ...(w.auth_hint ? { auth_hint: w.auth_hint } : {}),
      })),
      capabilityBindings: Object.fromEntries(
        Object.entries(this.config.capabilityBindings).map(([capability, binding]) => [
          capability,
          {
            backend: binding.backend,
            model_id: binding.model_id,
            is_local: this.backends.get(binding.backend)?.isLocal,
            supports_tools: this.backendRouter?.getModelHealthSnapshots(binding.backend)
              .find((model) => model.model_id === binding.model_id)?.supports_tools,
          },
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
      toolReadiness: statusToolReadiness,
      modelSnapshots: this.backendRouter?.getModelHealthSnapshots(),
      sampledAt: new Date().toISOString(),
    });
    return {
      profile: this.config.profileName,
      platform: this.config.platform,
      device,
      process_memory: captureProcessMemorySnapshot(),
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

  /** Build the local versioned capability snapshot from the same source views used by getStatus. */
  public async getNodeCapabilitySnapshot(status?: {
    resource_profile: NodeResourceProfile;
    worker_health: NodeWorkerHealthProfile;
    backends: BackendHealth[];
    mcpServers: McpServerStatusView[];
  }): Promise<NodeCapabilitySnapshotV1> {
    const current = status ?? await this.getStatus({ recordObservations: false });
    const nodeId = this.nodeFederation.localNodeId;
    const configuredLocalNode = this.nodeFederation.getNode(nodeId);
    const collectedAt = new Date().toISOString();
    return buildNodeCapabilitySnapshotFromSources({
      sourceMode: 'local',
      nodeId,
      trustZone: configuredLocalNode?.trust_zone ?? 'private_lan',
      producerVersion: KESTRELDOCK_VERSION,
      probeVersion: NODE_CAPABILITY_PROBE_VERSION,
      collectedAt,
      resourceProfile: current.resource_profile,
      workerHealth: current.worker_health,
      backendHealth: current.backends,
      mcpServers: current.mcpServers,
      extraFacts: probeLocalRuntimeDependencies({
        customToolsDir: this.config.paths.customToolsDir,
        collectedAt,
      }),
    });
  }

  /** Query the local node or one configured federation peer without exposing its URL/token. */
  public async queryNodeCapabilitySnapshot(nodeId?: string): Promise<NodeCapabilitySnapshotQueryV1> {
    const checkedAt = new Date().toISOString();
    const localNodeId = this.nodeFederation.localNodeId;
    if (nodeId === undefined || nodeId === '' || nodeId === localNodeId) {
      const snapshot = await this.getNodeCapabilitySnapshot();
      return buildNodeCapabilitySnapshotQueryResult({
        sourceNodeId: localNodeId, sourceMode: 'local', compatibility: 'native_v1',
        checkedAt, snapshot,
      });
    }

    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(nodeId)) return buildNodeCapabilitySnapshotQueryResult({
      sourceNodeId: 'unknown', sourceMode: 'federated', compatibility: 'unavailable',
      checkedAt, reasonCode: 'node_id_invalid',
    });

    const configuredNode = this.nodeFederation.getNode(nodeId);
    if (!configuredNode) return buildNodeCapabilitySnapshotQueryResult({
      sourceNodeId: nodeId, sourceMode: 'federated', compatibility: 'unavailable',
      checkedAt, reasonCode: 'node_not_found',
    });
    if (!configuredNode.enabled) return buildNodeCapabilitySnapshotQueryResult({
      sourceNodeId: nodeId, sourceMode: 'federated', compatibility: 'unavailable',
      checkedAt, reasonCode: 'node_disabled',
    });

    const probe = await this.nodeFederation.probeNode(nodeId, { timeoutMs: 3_000 });
    if (!probe.online || !probe.info) return buildNodeCapabilitySnapshotQueryResult({
      sourceNodeId: nodeId, sourceMode: 'federated', compatibility: 'unavailable',
      checkedAt, reasonCode: 'node_unreachable',
    });
    if (probe.info.node_id !== nodeId) return buildNodeCapabilitySnapshotQueryResult({
      sourceNodeId: nodeId, sourceMode: 'federated', compatibility: 'unavailable',
      checkedAt, reasonCode: 'node_identity_mismatch',
    });

    if (probe.info.capability_snapshot) return buildNodeCapabilitySnapshotQueryResult({
      sourceNodeId: nodeId, sourceMode: 'federated', compatibility: 'native_v1',
      checkedAt, snapshot: probe.info.capability_snapshot,
    });

    try {
      const peerVersion = typeof probe.info.version === 'string'
        && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(probe.info.version)
        ? probe.info.version : '0.0.0';
      const snapshot = buildNodeCapabilitySnapshotFromSources({
        sourceMode: 'federated',
        nodeId,
        trustZone: configuredNode.trust_zone,
        producerVersion: peerVersion,
        probeVersion: '0.0.0',
        collectedAt: checkedAt,
        federationInfo: probe.info,
      });
      return buildNodeCapabilitySnapshotQueryResult({
        sourceNodeId: nodeId,
        sourceMode: 'federated',
        compatibility: probe.capabilitySnapshotInvalid ? 'invalid_snapshot_legacy_fallback' : 'legacy_federation_info',
        checkedAt,
        snapshot,
        ...(probe.capabilitySnapshotInvalid ? { reasonCode: 'peer_snapshot_invalid_legacy_fallback' } : {}),
      });
    } catch {
      return buildNodeCapabilitySnapshotQueryResult({
        sourceNodeId: nodeId, sourceMode: 'federated', compatibility: 'unavailable',
        checkedAt, reasonCode: 'legacy_peer_data_invalid',
      });
    }
  }

  /** Bounded list of enabled federation peers. Probe concurrency and fan-out are capped. */
  public async listFederatedNodeCapabilitySnapshots(
    limit = DEFAULT_FEDERATED_CAPABILITY_NODE_LIMIT,
  ): Promise<FederatedNodeCapabilitySnapshotListV1> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FEDERATED_CAPABILITY_NODE_LIMIT) {
      throw new RangeError('Invalid federated capability node limit');
    }
    const checkedAt = new Date().toISOString();
    const nodes = this.nodeFederation.listNodes()
      .filter((node) => node.enabled && node.id !== this.nodeFederation.localNodeId);
    const selected = nodes.slice(0, limit);
    const items: NodeCapabilitySnapshotQueryV1[] = [];
    for (let offset = 0; offset < selected.length; offset += FEDERATED_CAPABILITY_PROBE_CONCURRENCY) {
      const batch = selected.slice(offset, offset + FEDERATED_CAPABILITY_PROBE_CONCURRENCY);
      const results = await Promise.all(batch.map((node) => this.queryNodeCapabilitySnapshot(node.id)));
      items.push(...results);
    }
    return {
      schemaVersion: 1,
      checkedAt,
      totalEnabledNodes: nodes.length,
      returnedNodes: items.length,
      truncated: nodes.length > selected.length,
      items,
    };
  }

  /**
   * Read-only placement preview over the local node and a bounded set of configured peers.
   * This returns an explainable recommendation only; it never dispatches work or grants access.
   */
  public async previewNodeCapabilityMatch(requirementValue: unknown, limit = DEFAULT_FEDERATED_CAPABILITY_NODE_LIMIT) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FEDERATED_CAPABILITY_NODE_LIMIT) {
      throw new RangeError('Invalid capability match candidate limit');
    }
    if (!validateNodeCapabilityRequirementSetV1(requirementValue)) {
      return {
        ...buildNodeCapabilityMatchResult([], requirementValue),
        sourceCoverage: {
          checkedAt: new Date().toISOString(), totalCandidates: 0, availableSnapshots: 0,
          unavailableNodeIds: [], totalEnabledFederationPeers: 0, returnedFederationPeers: 0, federationTruncated: false,
        },
      };
    }

    const checkedAt = new Date().toISOString();
    const localNodeId = this.nodeFederation.localNodeId;
    const candidates: Array<{ nodeId: string; snapshot?: unknown; unavailableReasonCode?: string }> = [];
    try {
      const local = await this.queryNodeCapabilitySnapshot();
      candidates.push(local.snapshot
        ? { nodeId: localNodeId, snapshot: local.snapshot }
        : { nodeId: localNodeId, unavailableReasonCode: local.reasonCode ?? 'local_snapshot_unavailable' });
    } catch {
      candidates.push({ nodeId: localNodeId, unavailableReasonCode: 'local_snapshot_unavailable' });
    }

    const peers = await this.listFederatedNodeCapabilitySnapshots(limit);
    for (const peer of peers.items) {
      const safeReason = typeof peer.reasonCode === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(peer.reasonCode)
        ? peer.reasonCode : 'snapshot_unavailable';
      candidates.push(peer.snapshot
        ? { nodeId: peer.sourceNodeId, snapshot: peer.snapshot }
        : { nodeId: peer.sourceNodeId, unavailableReasonCode: safeReason });
    }

    const result = buildNodeCapabilityMatchResult(candidates, requirementValue);
    return {
      ...result,
      sourceCoverage: {
        checkedAt,
        totalCandidates: candidates.length,
        availableSnapshots: candidates.filter((item) => item.snapshot !== undefined).length,
        unavailableNodeIds: candidates.filter((item) => item.snapshot === undefined).map((item) => item.nodeId),
        totalEnabledFederationPeers: peers.totalEnabledNodes,
        returnedFederationPeers: peers.returnedNodes,
        federationTruncated: peers.truncated,
      },
    };
  }

  private async executeTaskLifecycle(params: {
    runId: string;
    role: RoleDefinition;
    adapter: WorkerAdapter;
    resolvedWorker?: ResolvedWorkerSelection;
    request: DispatchRequest;
    workspacePath: string;
    capability?: CapabilityBinding;
    backend?: InferenceBackend;
    timeoutMs: number;
    tenantId?: string | null;
    signal: AbortSignal;
  }): Promise<void> {
    const { runId, role, adapter, resolvedWorker, request, workspacePath, capability, backend, timeoutMs, tenantId, signal } =
      params;
    const effectiveAdapterName = resolvedWorker?.adapterName ?? role.adapter;
    const taskStart = Date.now();
    const existingTask = this.stateStore.getTask(runId);
    const createdMs = existingTask ? Date.parse(existingTask.createdAt) : taskStart;
    const queueMs = Math.max(0, taskStart - createdMs);

    let workspace: PreparedWorkspace | null = null;
    const allArtifacts: ArtifactEntry[] = [];
    let keepWorktreeForApproval = false;
    let finalTerminalStatus: TaskStatus | null = null;
    let agentRuntimeSession: AgentRuntimeSessionHook | undefined;
    let runStartedAtMs = taskStart;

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
      const workspaceToolArgs = request.inputs?.tool_args;
      workspace = await this.platform.workspace.prepare({
        runId,
        sourcePath: workspacePath,
        writeAccess: role.write_access,
        baseRevision: request.inputs?.base_revision,
        workspacesDir: this.config.paths.workspacesDir,
        snapshotDirtyWorktree:
          workspaceToolArgs?.['snapshot_dirty_worktree'] === true,
        snapshotUntrackedPaths: Array.isArray(workspaceToolArgs?.['snapshot_untracked_paths'])
          ? workspaceToolArgs['snapshot_untracked_paths'].filter(
              (item): item is string => typeof item === 'string',
            )
          : undefined,
      });

      if (workspace.worktreePath) {
        this.stateStore.updateWorktreePath(runId, workspace.worktreePath);
      }

      const deploymentAuthorization = {
        profileStorePath: path.join(path.dirname(this.config.paths.nodesFile), 'deployment-profiles.yaml'),
        requester: tenantId
          ? { scope: 'tenant' as const, tenant_id: tenantId }
          : { scope: 'platform' as const },
        listNodes: () => this.nodeFederation.listNodes(),
        probeNode: async (nodeId: string) => {
          const probe = await this.nodeFederation.probeNode(nodeId, { forceRefresh: true, timeoutMs: 3_000 });
          return { online: probe.online, checkedAt: probe.checkedAt };
        },
        // Production remains fail-closed by default unless explicitly opted in or injected.
        providers: this.deploymentProviders,
        locksDir: path.join(this.config.paths.userDataDir, 'deploy-locks'),
      };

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
          deploymentAuthorization,
          shellPolicy: {
            trustMode: this.config.security.trustMode,
            extraAllowPatterns: this.config.security.shellExtraAllowPatterns,
            extraDenyPatterns: this.config.security.shellExtraDenyPatterns,
          },
          maxTimeoutSeconds: role.timeout_seconds,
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
      runStartedAtMs = Date.now();
      const taskRecordForSession = this.stateStore.getTask(runId);
      agentRuntimeSession =
        this.executionFabric && taskRecordForSession?.taskContract
          ? this.executionFabric.createRuntimeSession({
              runId,
              contractRecord: taskRecordForSession.taskContract,
              role,
              timeoutSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)),
              startedAtMs: runStartedAtMs,
              previousCheckpoint: taskRecordForSession.agentCheckpoint ?? null,
            })
          : undefined;
      if (agentRuntimeSession) {
        agentRuntimeSession.transition('running');
        this.stateStore.updateAgentCheckpoint(runId, agentRuntimeSession.getCheckpoint(0));
        this.stateStore.appendEvent(
          runId,
          'agent_execution_event',
          agentRuntimeSession.sanitizeExecutionEvent('run_state_changed', { role: role.id }, 'running'),
          { source: request.agent_id ? 'agent' : 'worker' },
        );
      }
      const resultSchema = this.registry.getSchema(role.id);
      const extractor = this.resolveExtractor(role);

      // P14.4 — Assemble bounded, tenant-isolated task/agent/workflow context before execution
      let assembledContextText: string | undefined;
      if (this.executionFabric && taskRecordForSession) {
        try {
          const artifactEntries: ScopedContextEntryRecord[] = allArtifacts
            .filter((art) => /^[a-f0-9]{64}$/.test(art.sha256))
            .map((art, idx) => ({
              id: `ctx_pre_art_${runId}_${idx}`,
              scope: 'task',
              tenantId: taskRecordForSession.auditContext?.tenantId ?? null,
              runId,
              priority: 50,
              provenance: {
                sourceKind: 'artifact_registry',
                producerId: 'pre_pipeline',
                sourceRunId: runId,
                createdAt: new Date().toISOString(),
                sha256: art.sha256,
              },
              payload: {
                kind: 'artifact_ref',
                runId,
                artifactName: art.name,
                mimeType: art.mimeType,
                sizeBytes: art.sizeBytes,
                sha256: art.sha256,
                summary: `Pre-pipeline artifact '${art.name}' (${art.sizeBytes} bytes)`,
              },
            }));
          const bundle = this.assembleTaskContext(runId, { extraEntries: artifactEntries });
          if (bundle.entries.length > 0 || bundle.rejected.length > 0) {
            this.stateStore.appendEvent(runId, 'context_assembled', {
              bundleHash: bundle.bundleHash,
              includedEntries: bundle.stats.includedEntries,
              rejectedEntries: bundle.stats.rejectedEntries,
              totalBytes: bundle.stats.totalBytes,
              compacted: bundle.stats.compacted,
            });
          }
          if (bundle.entries.length > 0) {
            const lines = bundle.entries.map((entry) => {
              const p = entry.payload;
              if (p.kind === 'artifact_ref') {
                return `- [${entry.scope}|artifact_ref] ${p.artifactName} (run=${p.runId}, sha256=${p.sha256.slice(0, 12)}): ${p.summary}`;
              }
              if (p.kind === 'structured_summary') {
                return `- [${entry.scope}|summary] ${p.title}: ${p.summary}`;
              }
              return `- [${entry.scope}|state] ${p.key}=${JSON.stringify(p.value)}`;
            });
            assembledContextText = `Scoped Context Bundle (hash=${bundle.bundleHash.slice(0, 12)}, bytes=${bundle.stats.totalBytes}):\n${lines.join('\n')}`;
          }
        } catch {
          // Best-effort context assembly must not prevent task execution if optional entries fail.
        }
      }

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
        ...(this.loopbackProxy ? { loopbackProxy: this.loopbackProxy } : {}),
        platform: this.platform,
        structuredOutputMode: this.config.dispatcher.structuredOutputMode,
        resultSchema,
        toolCommandProfiles: this.config.toolCommandProfiles,
        mcpPool: this.mcpPool,
        deploymentAuthorization,
        taskContract: taskRecordForSession?.taskContract ?? null,
        agentRuntimeSession,
        ...(assembledContextText ? { assembledContextText } : {}),
        ...(resolvedWorker ? { resolvedWorker } : {}),
        timeoutMs,
        signal,
        onPid: (pid, pgid) => {
          this.stateStore.updateProcessInfo(runId, pid, pgid);
          this.stateStore.appendEvent(runId, 'worker_spawned', { pid, pgid });
        },
        onEvent: (ev) => {
          // Adapter-originated events are attributed by the trusted dispatch request,
          // never by a source label supplied by the adapter payload.
          const source = request.agent_id ? 'agent' : 'worker';
          this.stateStore.appendEvent(
            runId,
            String(ev['type'] ?? 'worker_event'),
            ev,
            { source },
          );
        },
      };

      let workerOutput;
      const lifecycleAgentRequirements = request.agent_requirements === undefined
        ? null
        : AgentRoutingRequirementsSchema.parse(request.agent_requirements);
      const hasExplicitModelRequirement = Boolean(
        lifecycleAgentRequirements?.backend || lifecycleAgentRequirements?.model_id,
      );
      const allowExplicitModelFallback = !hasExplicitModelRequirement || lifecycleAgentRequirements?.allow_partial === true;
      const explicitModelReason = hasExplicitModelRequirement
        ? `explicit model requirement unavailable (backend=${lifecycleAgentRequirements?.backend ?? 'any'}, model_id=${lifecycleAgentRequirements?.model_id ?? 'any'})`
        : null;
      try {
        // Fast pre-flight for subprocess pi_worker on thin hubs: avoid spawning `pi` to hang
        // against a dead local inference server when zero-model fallback can respond immediately.
        if (
          effectiveAdapterName === 'pi_worker' &&
          backend &&
          allowExplicitModelFallback
        ) {
          const preHealth = await backend.healthCheck(signal);
          if (!preHealth.ok) {
            workerOutput = await runZeroModelFallback(
              execCtx,
              this.stateStore,
              [explicitModelReason, preHealth.error ?? 'fetch failed (backend offline)'].filter(Boolean).join('; '),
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
          effectiveAdapterName !== 'tool_worker' &&
          !signal.aborted &&
          !(execErr instanceof PolicyViolationError) &&
          allowExplicitModelFallback &&
          isBackendUnavailableError(execErr);

        if (canTryZeroModelFallback) {
          const checkBackend = backend ?? extractor.backend;
          const health = checkBackend ? await checkBackend.healthCheck() : { ok: false };
          if (!health.ok) {
            const origMsg = execErr instanceof Error ? execErr.message : String(execErr);
            workerOutput = await runZeroModelFallback(
              execCtx,
              this.stateStore,
              [explicitModelReason, origMsg].filter(Boolean).join('; '),
            );
          }
        }

        if (!workerOutput) {
          // 2. Optional opt-in runtime fallback (`fallback_on_error: true` on external cli_worker):
          // Triggered ONLY for idempotent non-worktree roles after primary worker retries are exhausted,
          // never for user cancellation, timeout-aborted signals, or PolicyViolationError.
          const activeWorkerId = resolvedWorker?.workerId ?? role.worker_id;
          const extWorker =
            effectiveAdapterName === 'cli_worker' && activeWorkerId
              ? this.workerRegistry.getWorker(activeWorkerId)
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

          const effectiveFallbackRole =
            resolvedWorker?.effectiveNetworkPolicy === 'local_only'
              ? { ...role, data_policy: 'local_only' as const }
              : role;
          assertDataPolicyCompliance(effectiveFallbackRole, fbBackend);
          const origMsg = execErr instanceof Error ? execErr.message : String(execErr);
          const dispatcherLogLine = `[dispatcher] External worker '${extWorker.id}' failed (${origMsg}); fallback_on_error=true -> falling back to built-in generic_agent.\n`;
          await appendRotatingLog(
            path.join(runDir, 'worker.log'),
            dispatcherLogLine,
            'utf8',
            {},
            buildWorkerLogCallback(execCtx),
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

      if (signal.aborted) {
        const timedOut = this.scheduler.wasTimedOut(runId);
        throw new Error(timedOut ? 'Task execution timed out' : 'Task cancelled by user');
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
        adapterName: effectiveAdapterName,
        ...(resolvedWorker
          ? {
              resolvedWorkerRef: resolvedWorker.workerRef,
              resolvedWorkerId: resolvedWorker.workerId ?? null,
              effectiveNetworkPolicy: resolvedWorker.effectiveNetworkPolicy,
              workerSelectionReason: resolvedWorker.selectionReason,
            }
          : {}),
        capability: role.capability,
        fulfillment: workerOutput.fulfillment ?? 'complete',
        executionMode: workerOutput.fallbackPlanId ? 'degraded' : 'primary',
        ...(workerOutput.degradationReason ? { degradationReason: redactSensitiveText(workerOutput.degradationReason).slice(0, 300) } : {}),
        ...(workerOutput.fallbackPlanId ? { fallbackPlanId: workerOutput.fallbackPlanId } : {}),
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

      this.stateStore.appendEvent(runId, 'worker_fulfillment', {
        fulfillment: audit.fulfillment,
        executionMode: audit.executionMode,
        degradationReason: audit.degradationReason ?? null,
        fallbackPlanId: audit.fallbackPlanId ?? null,
      });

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
      if (validation.valid && validation.data && isRepoGroundedRole) {
        // Also cover deterministic Tester fast-path results; its current path arrays are empty,
        // but future schema additions must not silently bypass workspace grounding.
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

      if (agentRuntimeSession?.syncExternalUsage) {
        const totalTokens = (metrics.promptTokens ?? 0) + (metrics.completionTokens ?? 0);
        const outputBytes = Buffer.byteLength(workerOutput.rawText ?? '', 'utf8');
        agentRuntimeSession.syncExternalUsage(
          {
            turns: metrics.turns,
            toolCalls: metrics.toolCalls,
            tokens: totalTokens > 0 ? totalTokens : undefined,
            outputBytes: outputBytes > 0 ? outputBytes : undefined,
          },
          Date.now() - runStartedAtMs,
        );
      }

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
            tenantId,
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
        if (agentRuntimeSession) {
          agentRuntimeSession.transition('failed', 'unrecoverable_error');
          this.stateStore.updateAgentCheckpoint(
            runId,
            agentRuntimeSession.getCheckpoint(Date.now() - runStartedAtMs),
          );
        }
        finalTerminalStatus = 'failed';
        return;
      }

      const summary =
        typeof validation.data['summary'] === 'string'
          ? validation.data['summary']
          : `Completed ${role.name} task`;

      // P14.5 — Mandatory deterministic verification gate before transitioning to 'succeeded'
      if (this.executionFabric && taskRecordForSession?.taskContract) {
        const preCompletionCheckpoint = agentRuntimeSession
          ? agentRuntimeSession.getCheckpoint(Date.now() - runStartedAtMs)
          : taskRecordForSession.agentCheckpoint ?? null;
        const hasUncertainToolCall =
          preCompletionCheckpoint?.toolCalls.some((tc) => tc.state === 'unknown_outcome') ?? false;
        const autoValidators: DeterministicValidatorInput[] = [
          { id: 'non_empty_output', kind: 'non_empty_output', required: true },
        ];
        if (agentRuntimeSession && Number.isFinite(agentRuntimeSession.limits.maxOutputBytes)) {
          autoValidators.push({
            id: 'max_output_bytes',
            kind: 'max_output_bytes',
            maxBytes: agentRuntimeSession.limits.maxOutputBytes,
            required: true,
          });
        }
        const verification = this.executionFabric.verifyResult({
          contractRecord: taskRecordForSession.taskContract,
          runId,
          ...(request.agent_id ? { producerAgentId: request.agent_id } : {}),
          agentDeclaredSuccess: true,
          summary,
          structuredOutput: validation.data,
          artifacts: allArtifacts.map((a) => ({
            name: a.name,
            mimeType: a.mimeType,
            sizeBytes: a.sizeBytes,
            sha256: a.sha256,
          })),
          ...(preCompletionCheckpoint ? { outputBytes: preCompletionCheckpoint.outputBytesUsed } : {}),
          hasUncertainSideEffect: hasUncertainToolCall,
          ...(hasUncertainToolCall
            ? { sideEffectDetails: 'One or more tool calls ended with unknown_outcome; auto-acceptance blocked.' }
            : {}),
          validators: autoValidators,
          requireAllCriteriaCovered: false,
        });
        this.stateStore.updateVerificationResult(runId, verification);
        this.stateStore.appendEvent(runId, 'task_result_verified', {
          contractId: verification.contractId,
          accepted: verification.accepted,
          outcome: verification.outcome,
          selfDeclarationOverridden: verification.selfDeclarationOverridden,
          failedChecks: [...verification.failedChecks],
          decisionHash: verification.decisionHash,
          evidenceCount: verification.evidence.length,
        });

        if (!verification.accepted) {
          const recoveryPlan = this.executionFabric.planRecovery({
            contractRecord: taskRecordForSession.taskContract,
            decision: verification,
            state: {
              ...(request.agent_id ? { currentAgentId: request.agent_id } : {}),
              retriesUsed: Math.max(0, (taskRecordForSession.attempts || 1) - 1),
              alternateAttemptsUsed: 0,
            },
            policy: {
              maxRetries: taskRecordForSession.maxRetries,
              allowRetryOnCategories: role.idempotent ? ['incomplete_output', 'verification_failed'] : [],
              allowAlternateAgentRouting: false,
              allowHumanEscalation: true,
            },
          });
          this.stateStore.updateRecoveryPlan(runId, recoveryPlan);
          this.stateStore.appendEvent(runId, 'task_recovery_planned', {
            action: recoveryPlan.action,
            policyPermitted: recoveryPlan.policyPermitted,
            reasonCode: recoveryPlan.reasonCode,
            ...(recoveryPlan.category ? { category: recoveryPlan.category } : {}),
          });
          const failCode = verification.classifiedError?.reasonCode ?? 'verification_failed';
          const failMsg =
            verification.classifiedError?.summary
            ?? `Result verification rejected self-declared success (${verification.failedChecks.join(', ')})`;
          this.stateStore.transitionStatus(runId, 'failed', {
            pid: null,
            pgid: null,
            audit,
            metrics,
            artifacts: allArtifacts,
            errorCode: failCode,
            errorMessage: failMsg,
          });
          if (agentRuntimeSession) {
            agentRuntimeSession.transition('failed', 'unrecoverable_error');
            this.stateStore.updateAgentCheckpoint(
              runId,
              agentRuntimeSession.getCheckpoint(Date.now() - runStartedAtMs),
            );
          }
          finalTerminalStatus = 'failed';
          return;
        }
      }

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
      if (agentRuntimeSession) {
        agentRuntimeSession.transition('completed', 'objective_completed');
        this.stateStore.updateAgentCheckpoint(
          runId,
          agentRuntimeSession.getCheckpoint(Date.now() - runStartedAtMs),
        );
        this.stateStore.appendEvent(
          runId,
          'agent_execution_event',
          agentRuntimeSession.sanitizeExecutionEvent('run_state_changed', { role: role.id }, 'completed'),
          { source: request.agent_id ? 'agent' : 'worker' },
        );
      }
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
      const activeSession =
        agentRuntimeSession ??
        (this.executionFabric && currentTask?.taskContract
          ? this.executionFabric.createRuntimeSession({
              runId,
              contractRecord: currentTask.taskContract,
              role,
              timeoutSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)),
              startedAtMs: runStartedAtMs,
              previousCheckpoint: currentTask.agentCheckpoint ?? null,
            })
          : undefined);
      if (err instanceof PolicyViolationError) {
        try {
          this.stateStore.recordOperationsEvent({
            sourceEventType: err.code === 'ssrf_blocked' ? 'ssrf_blocked' : 'policy_denied',
            nodeId: this.nodeFederation.localNodeId,
            resource: { kind: 'task', id: runId },
            runId,
            ...(currentTask?.auditContext?.correlationId ? { correlationId: currentTask.auditContext.correlationId } : {}),
            details: { policyCode: err.code },
          });
        } catch {
          // Event recording is best-effort and must not change the task failure/retry decision.
        }
      }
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

      let replayBlocked = false;
      if (classification.decision === 'retry' && this.executionFabric && currentTask?.agentCheckpoint) {
        const resumeSafety = this.executionFabric.evaluateResumeSafety(currentTask.agentCheckpoint);
        if (!resumeSafety.allowed) {
          replayBlocked = true;
          this.stateStore.appendEvent(runId, 'agent_replay_blocked', {
            attempt: currentAttempt,
            reasonCode: resumeSafety.reasonCode,
            errorCode,
          });
        }
      }

      if (classification.decision === 'retry' && !replayBlocked) {
        if (this.tryScheduleRetry({
          runId,
          role,
          adapter,
          resolvedWorker,
          request,
          workspacePath,
          capability,
          backend,
          timeoutMs,
          tenantId,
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

      if (activeSession) {
        const terminalAgentState = timedOut ? 'timed_out' : isCancelled ? 'cancelled' : 'failed';
        const stopReason =
          activeSession.getStopReason()
          ?? currentTask?.agentCheckpoint?.stopReason
          ?? (timedOut
            ? 'wall_time_limit_reached'
            : isCancelled
              ? 'cancelled_by_caller'
              : err instanceof PolicyViolationError
                ? (err.code === 'budget_exhausted' ? 'token_limit_reached' : 'policy_violation')
                : 'unrecoverable_error');
        activeSession.transition(terminalAgentState, stopReason);
        this.stateStore.updateAgentCheckpoint(
          runId,
          activeSession.getCheckpoint(Date.now() - runStartedAtMs),
        );
      }

      if (this.executionFabric && currentTask?.taskContract && !isCancelled) {
        const latestCheckpoint = activeSession
          ? activeSession.getCheckpoint(Date.now() - runStartedAtMs)
          : currentTask.agentCheckpoint ?? null;
        const hasUncertainToolCall =
          replayBlocked
          || (latestCheckpoint?.toolCalls.some((tc) => tc.state === 'unknown_outcome') ?? false);
        const failureDecision = this.executionFabric.verifyResult({
          contractRecord: currentTask.taskContract,
          runId,
          ...(request.agent_id ? { producerAgentId: request.agent_id } : {}),
          agentDeclaredSuccess: false,
          hasUncertainSideEffect: hasUncertainToolCall,
          errorSignal: {
            code: errorCode,
            message: errorMessage,
            source: err instanceof PolicyViolationError ? 'policy' : 'runtime',
            timedOut,
            policyDenied: err instanceof PolicyViolationError && errorCode !== 'budget_exhausted',
            budgetExhausted: errorCode === 'budget_exhausted',
            uncertainSideEffect: hasUncertainToolCall,
          },
          validators: [{ id: 'non_empty_output', kind: 'non_empty_output', required: true }],
          requireAllCriteriaCovered: false,
        });
        const recoveryPlan = this.executionFabric.planRecovery({
          contractRecord: currentTask.taskContract,
          decision: failureDecision,
          state: {
            ...(request.agent_id ? { currentAgentId: request.agent_id } : {}),
            retriesUsed: Math.max(0, currentAttempt - 1),
            alternateAttemptsUsed: 0,
          },
          policy: {
            maxRetries,
            allowRetryOnCategories: role.idempotent
              ? ['tool_error', 'model_error', 'timeout', 'incomplete_output', 'verification_failed']
              : [],
            allowAlternateAgentRouting: false,
            allowHumanEscalation: true,
          },
        });
        this.stateStore.updateRecoveryPlan(runId, recoveryPlan);
        this.stateStore.appendEvent(runId, 'task_recovery_planned', {
          action: recoveryPlan.action,
          policyPermitted: recoveryPlan.policyPermitted,
          attemptNumber: recoveryPlan.attemptNumber,
          remainingRetries: recoveryPlan.remainingRetries,
          effectiveRetryCap: recoveryPlan.effectiveRetryCap,
          reasonCode: recoveryPlan.reasonCode,
          ...(recoveryPlan.category ? { category: recoveryPlan.category } : {}),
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
    resolvedWorker?: ResolvedWorkerSelection;
    request: DispatchRequest;
    workspacePath: string;
    capability?: CapabilityBinding;
    backend?: InferenceBackend;
    timeoutMs: number;
    tenantId?: string | null;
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
              resolvedWorker: params.resolvedWorker,
              request: params.request,
              workspacePath: params.workspacePath,
              capability: params.capability,
              backend: params.backend,
              timeoutMs: params.timeoutMs,
              tenantId: params.tenantId ?? null,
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
