import { resolveEffectiveAgentRuntime, buildPreQueueEffectiveRole } from '../agent-effective-config.js';
import { applyPermissionProfileEnvelope } from '../permission-profile.js';
import { applyAgentModelOverride } from '../agent-model-override.js';
import { createRuntimeDelegationHook } from './delegation-runtime.js';
import { computeTaskTimeoutSeconds, resolveLocalModelTimeoutMultiplier } from '../timeout-policy.js';
import { applyReasoningModeOverride } from '../reasoning-override.js';
import type { SubagentProposalItem, SubagentProposalSelectionMode } from '../store/subagent-proposal-repository.js';
import type { SubagentPolicy } from '../subagent-instance.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GenericAgentAdapter } from '../../adapters/generic-agent.js';
import { PiWorkerAdapter } from '../../adapters/pi-worker.js';
import { runDeterministicTool } from '../../adapters/tool-worker.js';
import { buildRemoteBlackboardContextText } from '../agent-memory-consolidator.js';
import {
  buildAgentProfileOverlayText,
  narrowRoleMcpTools,
  type AgentDefinition,
  type AgentRegistry,
} from '../agent-registry.js';
import {
  AgentRoutingRequirementsSchema,
  type AgentRoutePlan,
} from '../agent-routing.js';
import type { LoadedConfig } from '../config.js';
import type { DeploymentTransportProvider } from '../deployment-transport.js';
import { detectDeviceInfo } from '../device-identity.js';
import type {
  AgentExecutionCheckpointRecord,
  AgentRuntimeSessionHook,
  DeterministicValidatorInput,
  ExecutionFabricHook,
  PersistedAgentLocalPlanRecord,
  PersistedRecoveryPlanRecord,
  PersistedTaskContractRecord,
  PersistedVerificationResultRecord,
  ScopedContextEntryRecord,
} from '../execution-fabric-hook.js';
import { LifecycleManager } from '../lifecycle-manager.js';
import { appendRotatingLog } from '../log-manager.js';
import type { McpClientPool } from '../mcp-client-pool.js';
import {
  evaluateNodeCapabilityHardRequirements,
  validateNodeCapabilityRequirementSetV1,
  type NodeCapabilityRequirementSetV1,
} from '../node-capability-requirements.js';
import {
  encodeFederatedRunId,
  parseFederatedRunId,
  type NodeFederationManager,
  type NodeVirtualLoadDelta,
} from '../node-federation.js';
import {
  assertDataPolicyCompliance,
  assertNoForbiddenOverrides,
  assertWorkspaceAllowed,
  PolicyViolationError,
  validateDispatchRequest,
} from '../policy.js';
import { runPostPipeline, type PostPipelineOutcome } from '../post-pipeline.js';
import { buildFrozenPrefixPrompt } from '../prefix.js';
import type { ProjectManager } from '../project-manager.js';
import type { RoleRegistry } from '../registry.js';
import { collectNodeResourceProfile } from '../resource-profile.js';
import { QueueBackpressureError, type TaskScheduler } from '../scheduler.js';
import {
  extractMentionedDiffPaths,
  validateWorkspaceGroundedPaths,
  type ResultSchemaValidator,
} from '../schema-validator.js';
import { redactSensitiveJson, redactSensitiveText } from '../secret-hygiene.js';
import type { ArtifactChunk, StateStore } from '../state-store.js';
import { classifyTaskFailure, computeRetryBackoffMs, isTaskRetryIdempotent } from '../task-recovery.js';
import {
  deriveTenantIdFromPrincipal,
  getTenantFilterForPrincipal,
  isValidTenantId,
} from '../tenant-scope.js';
import type { ToolReadinessProber } from '../tool-readiness-prober.js';
import {
  TERMINAL_TASK_STATUSES,
  type ApprovalStatus,
  type ArtifactEntry,
  type BackendHealth,
  type BackendRouterHook,
  type CapabilityBinding,
  type DispatchRequest,
  type InferenceBackend,
  type LoopbackModelProxyHook,
  type NodeStorageCapacity,
  type PlatformProvider,
  type PreparedWorkspace,
  type ProjectRecord,
  type ResolvedWorkerSelection,
  type RoleDefinition,
  type RunAuditRecord,
  type TaskAuditContext,
  type TaskExecutionMode,
  type TaskFulfillment,
  type TaskInitiator,
  type TaskMetrics,
  type TaskRecord,
  type TaskStatus,
  type WorkMode,
  type WorkerAdapter,
  type WorkerAdapterName,
  type WorkerExecutionContext,
} from '../types.js';
import type { OpsQueryRuntimeHook, OpsToolRuntime, OpsToolRuntimeContext } from '../ops-types.js';
import { shouldEnableOpsQueryForRole } from '../ops-query-tools.js';
import type {
  NodeWorkerRouteCandidateEvidence,
  RoleWorkerRoutePreference,
  SelectedRoleWorker,
} from '../worker-candidates.js';
import { buildNodeWorkerHealthProfile } from '../worker-health.js';
import { buildWorkerLogCallback } from '../worker-log.js';
import {
  getRoleAllowedWorkers,
  getRoleDefaultWorkerRef,
  type WorkerRegistry,
} from '../worker-registry.js';
import { isBackendUnavailableError, runZeroModelFallback } from '../zero-model-fallback.js';
import { runOpsAssistantConsult } from '../ops-consult.js';
import type { AgentOperationsService } from './agent-operations-service.js';
import type { ExecutionFabricService } from './execution-fabric-service.js';
import type { ObservabilityService } from './observability-service.js';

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


export interface DispatchRuntimeOptions {
  readOnlyMode?: boolean;
  allowedWorkspaces?: string[];
  /** Internal trusted metadata supplied by server/CLI entrypoints, never read from task payload. */
  auditContext?: Partial<TaskAuditContext>;
  /** Trusted internal parent constraints; never populated from a task payload. */
  inheritedCapabilityRequirements?: NodeCapabilityRequirementSetV1;
  /** Optional explicit session ID (e.g. from dispatchInSession) to attach the task directly. */
  sessionId?: string;
  /** P37.1: Trusted workflow Shared Blackboard binding (never read from untrusted inputs). */
  blackboardContext?: {
    workflowRunId: string;
    stageId?: string | null;
    writeNamespaces?: readonly string[];
  };
  /** P37.2: Trusted opt-in flag enabling runtime P14.3-gated delegate_subtask tool. */
  allowRuntimeDelegation?: boolean;
  delegationAllowedSubagents?: string[];
  delegationTargetMode?: 'subagents_only' | 'team_members';
  /** Trusted server-side subagent policy; never read from untrusted task payload. */
  subagentPolicy?: SubagentPolicy;
  /** Trusted internal opt-in for user-authorized assistant subagent delegation: keep parentRunId lineage while letting child Role contract define its own permissions/budget. Never read from task payload. */
  skipParentContractInheritance?: boolean;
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
  /** P54.3: Opt-in read-only / idempotent failover metadata when routed via auto/opportunistic placement. */
  failover?: {
    canFailover: boolean;
    role: RoleDefinition;
    rawRecord: Record<string, unknown>;
    dispatchOpts: DispatchRuntimeOptions;
    workerPreference?: RoleWorkerRoutePreference;
    requiredAvailableBytes: number | null;
    resourceRequirements: Parameters<NodeFederationManager['selectBestNodeForRole']>[0]['resourceRequirements'];
    selectedRouteAgent?: import('../agent-registry.js').AgentRegistryEntry | null;
    localStats: Parameters<NodeFederationManager['selectBestNodeForRole']>[0]['localStats'];
    localFallbackPlan?: PlannedLocalDispatchItem;
  };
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
    ...(typeof input?.workflowNestingDepth === 'number' &&
    Number.isSafeInteger(input.workflowNestingDepth) &&
    input.workflowNestingDepth >= 0 &&
    input.workflowNestingDepth <= 8
      ? { workflowNestingDepth: input.workflowNestingDepth }
      : {}),
    ...(Array.isArray(input?.workflowCallStack)
      ? {
          workflowCallStack: input.workflowCallStack
            .filter((w): w is string => typeof w === 'string' && /^[a-z0-9][a-z0-9._-]{1,63}$/.test(w))
            .slice(0, 8),
        }
      : {}),
    agentId: safeAuditValue(input?.agentId, 128, /^(?:[a-z][a-z0-9_-]{0,47}|(?:builtin|role):[a-z][a-z0-9_-]{0,47}\/[a-z][a-z0-9_-]{0,47})$/),
    ...(safeAuditValue(input?.chatThreadId, 96, /^[A-Za-z0-9._:-]{1,96}$/)
      ? { chatThreadId: safeAuditValue(input?.chatThreadId, 96, /^[A-Za-z0-9._:-]{1,96}$/)! }
      : {}),
    ...(input?.rawAssistantOutput === true ? { rawAssistantOutput: true } : {}),
  };
}

export interface TaskSummaryView {
  run_id: string;
  timeout_seconds?: number;
  node_id?: string;
  work_mode?: WorkMode;
  project_id?: string | null;
  project_dir?: string | null;
  batch_id: string | null;
  role: string;
  status: TaskStatus;
  fulfillment: TaskFulfillment | null;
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


export interface TaskExecutionEngineDeps {
  config: LoadedConfig;
  stateStore: StateStore;
  getRegistry: () => RoleRegistry;
  agentRegistry: AgentRegistry;
  getBackends: () => Map<string, InferenceBackend>;
  backendRouter?: BackendRouterHook;
  loopbackProxy?: LoopbackModelProxyHook;
  adapters: Map<WorkerAdapterName, WorkerAdapter>;
  mcpPool: McpClientPool;
  workerRegistry: WorkerRegistry;
  toolReadinessProber: ToolReadinessProber;
  nodeFederation: NodeFederationManager;
  projectManager: ProjectManager;
  platform: PlatformProvider;
  scheduler: TaskScheduler;
  validator: ResultSchemaValidator;
  deploymentProviders: readonly DeploymentTransportProvider[];
  executionFabric?: ExecutionFabricHook;
  retryTimers: Map<string, NodeJS.Timeout>;
  isClosed: () => boolean;
  assembleTaskContext: ExecutionFabricService['assembleTaskContext'];
  delegateChildTask?: ExecutionFabricService['delegateChildTask'];
  ensureChatThreadSession?: (chatThreadId: string, tenantId?: string | null) => string | null;
  dispatchChildTaskFn?: (
    request: Record<string, unknown>,
    opts: DispatchRuntimeOptions,
  ) => Promise<{ run_id: string; status: string; summary?: string | null; result?: Record<string, unknown> | null }>;
  invokeWorkflowForAgent?: (params: {
    agentId: string;
    workflowId: string;
    inputs?: Record<string, unknown>;
    waitSeconds?: number;
    auditContext?: Partial<TaskAuditContext>;
  }) => Promise<{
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
  }>;
  getWorkflowRunSummaryForAgent?: (params: {
    runId: string;
    tenantId?: string;
  }) => Promise<{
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
  }>;
  planAgentRoute: AgentOperationsService['planAgentRoute'];
  queryNodeCapabilitySnapshot: ObservabilityService['queryNodeCapabilitySnapshot'];
  /** P44: Builds the per-task fleet-ops runtime for deterministic `ops_*` tools. */
  opsRuntimeFactory?: (context: OpsToolRuntimeContext) => OpsToolRuntime;
  /** P44 Task 11: Builds the read-only ops query hook; gated to `ops/operator` at the call site. */
  opsQueryFactory?: (context: OpsToolRuntimeContext) => OpsQueryRuntimeHook;
}

type CreateSubagentProposalRow = Parameters<StateStore['createSubagentProposal']>[0];

export function createSubagentProposalViaHook(
  input: {
    policy: string;
    reason: string;
    items: SubagentProposalItem[];
    selectionMode?: SubagentProposalSelectionMode;
    proposalId?: string;
  },
  deps: {
    listPendingByParent: () => Array<{ proposalId: string; status: string; selectionMode: SubagentProposalSelectionMode }>;
    appendItems: (proposalId: string, items: SubagentProposalItem[]) => { proposalId: string } | null;
    create: (row: CreateSubagentProposalRow) => { proposalId: string };
    defaultContext: Partial<Omit<CreateSubagentProposalRow, 'proposalId' | 'policy' | 'reason' | 'items' | 'selectionMode'>>;
  },
): { proposalId: string } {
  if (input.selectionMode !== 'single') {
    const existing = deps.listPendingByParent().find((p) => p.status === 'pending' && p.selectionMode !== 'single');
    if (existing) {
      const appended = deps.appendItems(existing.proposalId, input.items);
      if (appended) return appended;
    }
  }
  const created = deps.create({
    ...deps.defaultContext,
    proposalId: input.proposalId ?? `sp_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    policy: input.policy,
    reason: input.reason,
    items: input.items,
    selectionMode: input.selectionMode ?? 'multi',
  } as CreateSubagentProposalRow);
  return { proposalId: created.proposalId };
}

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

  private resolveExtractor(role: RoleDefinition): {
    capability?: CapabilityBinding;
    backend?: InferenceBackend;
  } {
    const cap =
      this.config.capabilityBindings['general_research'] ??
      (role.capability ? this.config.capabilityBindings[role.capability] : undefined);
    if (!cap) return {};
    const backend = this.getBackends().get(cap.backend);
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
    selectedAgent?: AgentDefinition,
    auditContext?: Partial<TaskAuditContext>,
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

    // P39 + P40.1: Propagate Hub-side Agent Soul overlay, persistent memory, extra shared skills,
    // and read-only Shared Workflow Blackboard snapshot to remote federated worker nodes in a
    // bounded, tighten-only context block inside `task`.
    // The remote worker still enforces its own canonical Role tools, sandbox, and data_policy.
    if (typeof remotePayload['task'] === 'string' && remotePayload['task'].trim()) {
      const overlaySections: string[] = [];
      if (selectedAgent) {
        const queryHint = String(remotePayload['task'] ?? '').slice(0, 400);
        const memEntries = selectedAgent.memory_namespace
          ? (() => {
              const searched = this.stateStore
                .searchAgentMemory(selectedAgent.memory_namespace, {
                  query: queryHint,
                  includeProposed: false,
                  tenantId: auditContext?.tenantId ?? undefined,
                  limit: 12,
                })
                .map((h) => h.entry);
              const activeRules = this.stateStore
                .listAgentMemoryEntries(selectedAgent.memory_namespace, {
                  kind: 'rule',
                  tenantId: auditContext?.tenantId ?? undefined,
                  limit: 6,
                })
                .filter((e) => e.status === 'active');
              const seenKeys = new Set(activeRules.map((r) => r.entryKey));
              return [...activeRules, ...searched.filter((e) => !seenKeys.has(e.entryKey))].slice(0, 12);
            })()
          : [];
        if (selectedAgent.soul?.trim()) {
          overlaySections.push(
            ['## Agent Soul（个人人格设定）', selectedAgent.soul.trim().slice(0, 12000)].join('\n'),
          );
        }
        const profileBlock = buildAgentProfileOverlayText(selectedAgent, memEntries);
        if (profileBlock) {
          overlaySections.push(profileBlock);
        }
        if (role && selectedAgent.skills && selectedAgent.skills.length > 0) {
          try {
            const baseSkillCount = role.skillContents.length;
            const mergedSkills = this.getRegistry().resolveSkillsForRole(role, selectedAgent.skills);
            const extraSkills = mergedSkills.slice(baseSkillCount);
            if (extraSkills.length > 0) {
              const skillLines: string[] = ['### Agent-Scoped Shared Skills'];
              let budget = 0;
              for (const sk of extraSkills) {
                const header = `#### Skill: ${sk.name ?? sk.id ?? 'skill'}`;
                const chunk = `${header}\n${sk.content.trim()}`;
                if (budget + chunk.length > 6000) {
                  const remaining = Math.max(0, 6000 - budget);
                  if (remaining > 120) {
                    skillLines.push(`${chunk.slice(0, remaining)}\n...(truncated)`);
                  }
                  break;
                }
                skillLines.push(chunk);
                budget += chunk.length;
              }
              if (skillLines.length > 1) {
                overlaySections.push(skillLines.join('\n\n'));
              }
            }
          } catch {
            // Best-effort: skill compatibility is already enforced fail-closed at Agent registration.
          }
        }
        if (selectedAgent.allowed_workflows && selectedAgent.allowed_workflows.length > 0) {
          overlaySections.push(
            [
              '### Allowlisted Workflow Triggers (Hub-Enforced)',
              `- Authorized published workflows: ${selectedAgent.allowed_workflows.join(', ')}`,
              '- If the user asks to launch one of these workflows and no local `invoke_workflow` tool is mounted on this worker, include `"invoke_workflow_request": { "workflow_id": "<id>", "inputs": { ... }, "wait_seconds": 25 }` in your structured JSON output; Hub will validate the allowlist, start the workflow, and surface any approval gate directly to the operator.',
            ].join('\n'),
          );
        }
      }
      const remoteBbRunId = dispatchOpts?.blackboardContext?.workflowRunId?.trim();
      if (remoteBbRunId) {
        try {
          const wfRun = this.stateStore.getWorkflowRun(remoteBbRunId);
          const tenantFilter = auditContext?.tenantId ?? undefined;
          const visibleRun =
            wfRun && (tenantFilter === undefined || wfRun.tenantId === tenantFilter) ? wfRun : null;
          const bbText = buildRemoteBlackboardContextText(
            visibleRun?.blackboard ?? null,
            dispatchOpts?.blackboardContext?.writeNamespaces,
          );
          if (bbText) {
            overlaySections.push(bbText);
          }
        } catch {
          // Best-effort snapshot injection
        }
      }
      if (overlaySections.length > 0) {
        remotePayload['task'] =
          `${overlaySections.join('\n\n')}\n\n---\n\n### User Request\n${remotePayload['task']}`;
      }
    }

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
    try {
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
    } catch (err) {
      // P54.3 + BUG-124: Fail over read-only/idempotent auto-routed tasks across up to 2 backup candidates
      // (including 'local') on transient transport/node errors. Policy violations NEVER silently fail over.
      const fo = plan.failover;
      if (!fo?.canFailover || err instanceof PolicyViolationError) {
        throw err;
      }
      const excludedNodes: string[] = [plan.targetNodeId];
      let lastErr: unknown = err;
      const MAX_FAILOVER_HOPS = 2;
      for (let hop = 0; hop < MAX_FAILOVER_HOPS; hop += 1) {
        const fallback = await this.nodeFederation.selectBestNodeForRole({
          role: fo.role,
          workerPreference: fo.workerPreference,
          requiredAvailableBytes: fo.requiredAvailableBytes,
          resourceRequirements: fo.resourceRequirements,
          localStats: fo.localStats,
          excludeNodeIds: excludedNodes,
        });
        if (!fallback.target) {
          break;
        }
        if (fallback.target === 'local') {
          if (!fo.localFallbackPlan) {
            break;
          }
          return this.executeLocalPlannedDispatch({
            ...fo.localFallbackPlan,
            ...(fallback.selectedWorker ? { plannedWorker: fallback.selectedWorker } : {}),
            routeRequirements: fallback.requirements,
            routeCandidates: fallback.candidates,
          });
        }
        excludedNodes.push(fallback.target);
        try {
          const { remotePayload: backupPayload } = this.prepareRemoteDispatch(
            fallback.target,
            fo.rawRecord,
            fo.role,
            fo.dispatchOpts,
            fallback.selectedWorker,
            fo.selectedRouteAgent ?? undefined,
            plan.auditContext,
          );
          const backupView = await this.nodeFederation.callRemoteMcpTool<TaskSummaryView>(
            fallback.target,
            'dispatch_task',
            { ...backupPayload, verbose: true },
            {
              auditContext: plan.auditContext,
              inheritedCapabilityRequirements: plan.inheritedCapabilityRequirements,
            },
          );
          return this.decorateRemoteTaskView(
            fallback.target,
            backupView,
            plan.agentRouting,
            plan.activeProject,
          );
        } catch (hopErr) {
          lastErr = hopErr;
          if (hopErr instanceof PolicyViolationError) {
            throw hopErr;
          }
        }
      }
      throw lastErr;
    }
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
        const providedRole = this.getRegistry().get(rawRecord['role'].trim());
        if (!providedRole || providedRole.id !== agent.role) {
          throw new PolicyViolationError('agent_role_conflict', 'The supplied role does not match the selected Agent canonical Role');
        }
      }
      rawRecord['role'] = agent.role;
      selectedAgentId = agent.id;
      selectedAgentVersion = agent.version;
      agentRouteStatus = 'pinned';
    } else if (agentRequirements !== undefined) {
      agentRoutePlan = await this.planAgentRouteFn(agentRequirements, {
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
        const providedRole = this.getRegistry().get(rawRecord['role'].trim());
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

    const selectedRouteAgent = selectedAgentId
      ? (selectedAgentVersion
          ? this.agentRegistry.getAgentVersion(selectedAgentId, selectedAgentVersion)
          : this.agentRegistry.getAgent(selectedAgentId))
      : undefined;

    const remoteTargetAgentId = typeof rawRecord['remote_target_agent_id'] === 'string' && rawRecord['remote_target_agent_id'].trim()
      ? rawRecord['remote_target_agent_id'].trim()
      : undefined;
    if (remoteTargetAgentId) {
      if (!requestedNode || requestedNode === 'local' || requestedNode === 'auto' || requestedNode === this.nodeFederation.localNodeId) {
        throw new PolicyViolationError('remote_agent_target_required', 'remote_target_agent_id requires an explicit remote target_node');
      }
      if (requestedAgentId !== undefined || rawRecord['agent_requirements'] !== undefined) {
        throw new PolicyViolationError('invalid_agent_route', 'remote_target_agent_id cannot be combined with local agent_id or agent_requirements');
      }
    }

    // Explicit remote node routing (or automatic routing for remote-bound project)
    if (requestedNode && requestedNode !== 'local' && requestedNode !== 'auto' && requestedNode !== this.nodeFederation.localNodeId) {
      const maybeRole = this.getRegistry().get(roleName.trim());
      const { remotePayload } = this.prepareRemoteDispatch(
        requestedNode,
        rawRecord,
        maybeRole,
        dispatchOpts,
        undefined,
        selectedRouteAgent,
        auditContext,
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

    const role = this.getRegistry().requireEnabled(roleName.trim());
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
            Array.from(this.getBackends().values()).map((b) => b.healthCheck()),
          ))
        : Promise.all(Array.from(this.getBackends().values()).map((b) => b.healthCheck()));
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
          roles: this.getRegistry().listAll().map((r) => ({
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
            is_local: this.getBackends().get(binding.backend)?.isLocal,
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
            selectedRouteAgent,
            auditContext,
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
            failover: {
              canFailover: role.write_access === 'none' || role.idempotent === true,
              role,
              rawRecord,
              dispatchOpts,
              workerPreference,
              requiredAvailableBytes,
              resourceRequirements,
              selectedRouteAgent,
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
              localFallbackPlan: {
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
                auditContext,
                dispatchOpts,
              },
            },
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
          await this.executeTaskLifecycle({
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
    blackboardContext?: DispatchRuntimeOptions['blackboardContext'];
    allowRuntimeDelegation?: boolean;
    delegationAllowedSubagents?: string[];
    delegationTargetMode?: 'subagents_only' | 'team_members';
    subagentPolicy?: SubagentPolicy;
    signal: AbortSignal;
  }): Promise<void> {
    const {
      runId,
      role: baseLifecycleRole,
      adapter,
      resolvedWorker,
      request,
      workspacePath,
      capability,
      backend,
      timeoutMs,
      tenantId,
      blackboardContext,
      allowRuntimeDelegation,
      delegationAllowedSubagents,
      delegationTargetMode = 'team_members',
      subagentPolicy,
      signal,
    } = params;
    const profileAgent = request.agent_id
      ? (request.agent_version
          ? this.agentRegistry.getAgentVersion(request.agent_id, request.agent_version)
          : this.agentRegistry.getAgent(request.agent_id))
      : undefined;
    const role = applyPermissionProfileEnvelope(baseLifecycleRole, profileAgent?.permission_profile ?? null);
    const effectiveAdapterName = resolvedWorker?.adapterName ?? role.adapter;
    const taskStart = Date.now();
    const existingTask = this.stateStore.getTask(runId);
    if (!existingTask || TERMINAL_TASK_STATUSES.has(existingTask.status)) return;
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

      // P44: Per-task fleet-ops runtime shared by pre-pipeline deterministic
      // steps and the tool_worker adapter (local-direct vs Hub-client routing).
      const opsRuntime = this.opsRuntimeFactory
        ? this.opsRuntimeFactory({
            taskRunId: runId,
            parentRunId: existingTask?.auditContext?.parentRunId ?? null,
            traceId: existingTask?.auditContext?.traceId ?? null,
          })
        : undefined;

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
          ...(opsRuntime ? { opsRuntime } : {}),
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
          const bundle = this.assembleTaskContextFn(runId, { extraEntries: artifactEntries });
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

      const execAgent = request.agent_id
        ? (request.agent_version
            ? this.agentRegistry.getAgentVersion(request.agent_id, request.agent_version)
            : this.agentRegistry.getAgent(request.agent_id))
        : undefined;
      let effectiveExecRole: RoleDefinition = role;
      if (execAgent) {
        const independentAgent = Boolean(
          execAgent.source === 'local_registry' || execAgent.chat_exposure === 'assistant' || execAgent.has_local_override,
        );
        const runtime = resolveEffectiveAgentRuntime({
          role,
          agent: execAgent,
          chatExposure: execAgent.chat_exposure ?? 'subagent',
          independent: independentAgent,
          subjectId: execAgent.id,
          roleRegistry: this.getRegistry(),
          validateMcpBindings: (sid, dp, binds) =>
            this.mcpPool.assertRoleBindingsAllowed({ ...role, id: sid, data_policy: dp, mcp_tools: binds }),
        });
        effectiveExecRole = {
          ...role,
          data_policy: runtime.dataPolicy,
          mcp_tools: runtime.mcpTools,
          pre_pipeline: runtime.prePipeline,
          tools: runtime.tools,
          max_turns: runtime.maxTurns,
          soulContent: runtime.soulContent,
          skills: Array.from(new Set([...role.skills, ...(execAgent.skills ?? [])])),
          skillContents: runtime.skills,
        };
        this.mcpPool.assertRoleBindingsAllowed(effectiveExecRole);
      }
      const isIndependentAssistantChat = Boolean(
        (execAgent && (execAgent.chat_exposure ?? 'subagent') === 'assistant') ||
          taskRecordForSession?.auditContext?.rawAssistantOutput === true,
      );
      const resultSchema = isIndependentAssistantChat ? undefined : this.getRegistry().getSchema(role.id);
      const extractor = resultSchema ? this.resolveExtractor(role) : undefined;

      // P36.1 + P53.4: Inject tighten-only Agent cognitive profile & FTS5-recalled persistent memory (active rules prioritized, proposed rules excluded)
      if (execAgent) {
        const queryHint = String(request.task ?? '').slice(0, 400);
        const memEntries = execAgent.memory_namespace
          ? (() => {
              const tenantIdForMem = taskRecordForSession?.auditContext?.tenantId ?? undefined;
              const searched = this.stateStore
                .searchAgentMemory(execAgent.memory_namespace, {
                  query: queryHint,
                  includeProposed: false,
                  tenantId: tenantIdForMem,
                  limit: 12,
                })
                .map((h) => h.entry);
              const activeRules = this.stateStore
                .listAgentMemoryEntries(execAgent.memory_namespace, {
                  kind: 'rule',
                  tenantId: tenantIdForMem,
                  limit: 6,
                })
                .filter((e) => e.status === 'active');
              const seenKeys = new Set(activeRules.map((r) => r.entryKey));
              return [...activeRules, ...searched.filter((e) => !seenKeys.has(e.entryKey))].slice(0, 12);
            })()
          : [];
        const profileBlock = buildAgentProfileOverlayText(execAgent, memEntries);
        if (profileBlock) {
          assembledContextText = assembledContextText
            ? `${profileBlock}\n\n${assembledContextText}`
            : profileBlock;
        }
      }

      // P37.1: Wire workflow Shared Blackboard CAS hook from trusted DispatchRuntimeOptions
      const wfRunId = blackboardContext?.workflowRunId?.trim() || null;
      const wfStageId = blackboardContext?.stageId?.trim() || null;
      const wfBlackboardNamespaces = blackboardContext?.writeNamespaces;
      const tenantIdForHooks = taskRecordForSession?.auditContext?.tenantId ?? undefined;

      const blackboardHook = wfRunId
        ? {
            read: () => {
              const wfRun = this.stateStore.getWorkflowRun(wfRunId);
              if (!wfRun || (tenantIdForHooks !== undefined && wfRun.tenantId !== tenantIdForHooks)) return null;
              return wfRun.blackboard ?? null;
            },
            patch: (expectedVersion: number, entries: Record<string, unknown>) => {
              const res = this.stateStore.patchWorkflowBlackboard(wfRunId, {
                expectedVersion,
                entries,
                writerStageId: wfStageId,
                allowedNamespaces: wfBlackboardNamespaces,
                tenantId: tenantIdForHooks,
              });
              if (res.ok && res.blackboard) {
                const wfRun = this.stateStore.getWorkflowRun(wfRunId);
                if (wfRun && (tenantIdForHooks === undefined || wfRun.tenantId === tenantIdForHooks)) {
                  this.stateStore.appendWorkflowRunEvent(
                    wfRunId,
                    wfRun.workflowId,
                    'workflow_blackboard_patched',
                    {
                      stageId: wfStageId,
                      version: res.blackboard.version,
                      keys: Object.keys(entries),
                    },
                  );
                }
              }
              return res;
            },
          }
        : undefined;

      const delegationBundle = createRuntimeDelegationHook({
        runId,
        agentRegistry: this.agentRegistry,
        roleRegistry: this.getRegistry(),
        stateStore: this.stateStore,
        getTaskViewAsync: async (id) => {
          const t = this.stateStore.getTask(id);
          return t ? this.formatTaskView(t) : null;
        },
        cancelTask: (id) => this.cancelTask(id),
        mode: delegationTargetMode,
        ...(delegationAllowedSubagents !== undefined ? { allowedSubagents: delegationAllowedSubagents } : {}),
        parentDataPolicy: effectiveExecRole.data_policy ?? role.data_policy,
        subagentPolicy: subagentPolicy ?? execAgent?.subagent_policy ?? (delegationTargetMode === 'subagents_only' ? 'auto_review' : 'auto_all'),
        threadId: taskRecordForSession?.auditContext?.chatThreadId ?? null,
        tenantId: taskRecordForSession?.auditContext?.tenantId ?? null,
        validateMcpBindings: (subjectId, dataPolicy, bindings) =>
          this.mcpPool.assertRoleBindingsAllowed({ ...effectiveExecRole, id: subjectId, data_policy: dataPolicy, mcp_tools: bindings }),
        instanceStore: {
          create: (input) => this.stateStore.createSubagentInstance(input),
          get: (id) => this.stateStore.getSubagentInstance(id),
          markUsed: (id) => this.stateStore.markSubagentInstanceUsed(id),
        },
        createProposal: (input) => createSubagentProposalViaHook(input, {
          listPendingByParent: () => this.stateStore.listSubagentProposals({ parentRunId: runId }),
          appendItems: (proposalId, items) => {
            const updated = this.stateStore.appendItemsToPendingSubagentProposal(proposalId, items, 6);
            return updated ? { proposalId: updated.proposalId } : null;
          },
          create: (row) => this.stateStore.createSubagentProposal(row),
          defaultContext: {
            threadId: taskRecordForSession?.auditContext?.chatThreadId ?? null,
            parentRunId: runId,
            parentAgentId: execAgent?.id ?? null,
            parentRole: role.id,
            tenantId: taskRecordForSession?.auditContext?.tenantId ?? null,
            originalRequest: String(taskRecordForSession?.task ?? request.task ?? '').slice(0, 6000),
            workspace: request.inputs?.workspace ?? workspace?.workdir ?? null,
          },
        }),
        workspaceWorkdir: workspace?.workdir ?? (typeof request.inputs?.workspace === 'string' ? request.inputs.workspace : null),
        originalRequest: String(taskRecordForSession?.task ?? request.task ?? '').slice(0, 6000),
        ...(execAgent?.id ? { selfAgentId: execAgent.id } : {}),
        ...(taskRecordForSession?.auditContext ? { auditContext: taskRecordForSession.auditContext } : {}),
        parentTaskContract: taskRecordForSession?.taskContract ?? undefined,
        delegateChildTaskFn: this.delegateChildTaskFn
          ? (parentRunId, input, opts) => this.delegateChildTaskFn!(parentRunId, input as never, opts)
          : undefined,
        dispatchChildTaskFn: this.dispatchChildTaskFn,
      });
      const delegationHook = allowRuntimeDelegation === true && delegationBundle.enabled ? delegationBundle.hook : undefined;

      // P40.2: Wire fail-closed allowlisted workflow invocation hook only when Agent declares allowed_workflows
      const allowedWorkflowsForExec = execAgent?.allowed_workflows ?? [];
      const workflowInvocationHook =
        execAgent &&
        allowedWorkflowsForExec.length > 0 &&
        this.invokeWorkflowForAgentFn &&
        this.getWorkflowRunSummaryForAgentFn
          ? {
              allowedWorkflows: [...allowedWorkflowsForExec],
              invokeWorkflow: async (input: {
                workflowId: string;
                inputs?: Record<string, unknown>;
                waitSeconds?: number;
              }) => {
                const res = await this.invokeWorkflowForAgentFn!({
                  agentId: execAgent.id,
                  workflowId: input.workflowId,
                  inputs: input.inputs,
                  waitSeconds: input.waitSeconds,
                  auditContext: {
                    ...(taskRecordForSession?.auditContext ?? {}),
                    parentRunId: runId,
                  },
                });
                if (res.ok && res.run_id) {
                  this.stateStore.appendEvent(runId, 'workflow_invoked', {
                    workflowRunId: res.run_id,
                    workflowId: res.workflow_id ?? input.workflowId,
                    status: res.status ?? 'running',
                    awaitingApprovalStage: res.awaiting_approval_stage ?? null,
                  });
                }
                return res;
              },
              getWorkflowRun: async (targetWfRunId: string) =>
                this.getWorkflowRunSummaryForAgentFn!({
                  runId: targetWfRunId,
                  tenantId: tenantIdForHooks,
                }),
            }
          : undefined;

      const effectiveExecCapability = applyReasoningModeOverride(capability, request.reasoning_mode);
      const execCtx: WorkerExecutionContext = {
        runId,
        role: effectiveExecRole,
        request,
        workspace,
        runDir,
        artifactsDir,
        prePipelineArtifacts: allArtifacts,
        prePipelineSummaryText,
        backend,
        capability: effectiveExecCapability,
        extractorBackend: extractor?.backend,
        extractorCapability: extractor?.capability,
        ...(this.loopbackProxy ? { loopbackProxy: this.loopbackProxy } : {}),
        platform: this.platform,
        structuredOutputMode: this.config.dispatcher.structuredOutputMode,
        resultSchema,
        toolCommandProfiles: this.config.toolCommandProfiles,
        mcpPool: this.mcpPool,
        deploymentAuthorization,
        ...(opsRuntime ? { opsRuntime } : {}),
        // P44 Task 11: read-only ops query chat tools are strictly gated to the
        // ops/operator role; general-assistant and every other role never sees them.
        ...(this.opsQueryFactory && shouldEnableOpsQueryForRole(effectiveExecRole.id)
          ? {
              opsQuery: this.opsQueryFactory({
                taskRunId: runId,
                parentRunId: existingTask?.auditContext?.parentRunId ?? null,
                traceId: existingTask?.auditContext?.traceId ?? null,
              }),
            }
          : {}),
        taskContract: taskRecordForSession?.taskContract ?? null,
        agentRuntimeSession,
        ...(assembledContextText ? { assembledContextText } : {}),
        ...(resolvedWorker ? { resolvedWorker } : {}),
        ...(blackboardHook ? { blackboard: blackboardHook } : {}),
        ...(delegationHook
          ? {
              delegation: delegationHook,
              ...(delegationTargetMode === 'subagents_only'
                ? { delegationSubagentsOnly: true, delegationCandidates: delegationBundle.candidates }
                : {}),
            }
          : {}),
        ...(workflowInvocationHook ? { workflowInvocation: workflowInvocationHook } : {}),
        ...(execAgent?.id === 'general-assistant'
          ? {
              opsConsult: {
                consultOpsAssistant: (input: { question: string }) =>
                  runOpsAssistantConsult(
                    {
                      dispatchTask: (req, opts) => this.dispatchTask(req, opts),
                      getTask: (id) => this.stateStore.getTask(id),
                      getParentTask: () => {
                        const rec = this.stateStore.getTask(runId);
                        return rec ? { runId: rec.runId, auditContext: rec.auditContext } : null;
                      },
                      listThreadMessages: (tid, tId) =>
                        this.stateStore.listChatMessages(tid, { tenantId: tId, limit: 12 }).map((m) => ({
                          senderRole: m.senderRole,
                          senderLabel: m.senderLabel,
                          content: m.content,
                        })),
                      appendParentEvent: (et, pl) => { this.stateStore.appendEvent(runId, et, pl); },
                      cancelTask: (id) => this.cancelTask(id),
                    },
                    { question: input.question, signal },
                  ),
              },
            }
          : {}),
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
          const checkBackend = backend ?? extractor?.backend;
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
          const fbBackend = backend ?? extractor?.backend;
          const fbCapability = capability ?? extractor?.capability;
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

      const assistantText = workerOutput.rawText.trim();
      const validation: {
        valid: boolean;
        data?: Record<string, unknown>;
        errors?: string[];
        usedExtractor: boolean;
      } = resultSchema
        ? await this.validator.validateOrExtract({
            roleName: role.name,
            schema: resultSchema,
            rawText: workerOutput.rawText,
            preParsed,
            extractorBackend:
              this.config.dispatcher.structuredOutputMode === 'extract_markdown'
                ? extractor?.backend
                : undefined,
            extractorCapability:
              this.config.dispatcher.structuredOutputMode === 'extract_markdown'
                ? extractor?.capability
                : undefined,
            signal,
          })
        : assistantText
          ? { valid: true, data: { summary: assistantText }, usedExtractor: false }
          : { valid: false, errors: ['Assistant produced an empty response'], usedExtractor: false };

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
      const effectiveRetryIdempotent = isTaskRetryIdempotent(role.idempotent, request.inputs?.['tool']);
      const classification = classifyTaskFailure({
        errorCode,
        cancelled: isCancelled,
        timedOut,
        policyViolation: err instanceof PolicyViolationError,
        idempotent: effectiveRetryIdempotent,
        attempt: currentAttempt,
        maxRetries,
        dispatcherClosed: this.isClosed(),
      });
      this.stateStore.appendEvent(runId, 'failure_classified', {
        attempt: currentAttempt,
        maxRetries,
        idempotent: effectiveRetryIdempotent,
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
    if (this.isClosed()) return false;
    const currentTask = this.stateStore.getTask(params.runId);
    if (!currentTask) return false;
    if (this.retryTimers.has(params.runId)) return currentTask.status === 'retry_wait';
    if (!['preparing', 'running', 'validating'].includes(currentTask.status)) return false;
    const maxRetries = currentTask.maxRetries;
    if (!isTaskRetryIdempotent(params.role.idempotent, params.request.inputs?.['tool']) || maxRetries <= 0) return false;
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
      if (this.isClosed()) return;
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
    timer.unref();
    this.retryTimers.set(params.runId, timer);
    return true;
  }
}
