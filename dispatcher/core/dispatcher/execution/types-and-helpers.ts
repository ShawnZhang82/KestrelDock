import type { SubagentProposalItem, SubagentProposalSelectionMode } from '../../store/subagent-proposal-repository.js';
import type { SubagentPolicy } from '../../subagent-instance.js';
import { randomUUID } from 'node:crypto';
import type { AgentRegistry } from '../../agent-registry.js';
import type { AgentRoutePlan } from '../../agent-routing.js';
import type { LoadedConfig } from '../../config.js';
import type { DeploymentTransportProvider } from '../../deployment-transport.js';
import type { AgentExecutionCheckpointRecord, ExecutionFabricHook, PersistedAgentLocalPlanRecord, PersistedRecoveryPlanRecord, PersistedTaskContractRecord, PersistedVerificationResultRecord } from '../../execution-fabric-hook.js';
import { LifecycleManager } from '../../lifecycle-manager.js';
import type { McpClientPool } from '../../mcp-client-pool.js';
import type { NodeCapabilityRequirementSetV1 } from '../../node-capability-requirements.js';
import type { NodeFederationManager, NodeVirtualLoadDelta } from '../../node-federation.js';
import { PolicyViolationError } from '../../policy.js';
import type { ProjectManager } from '../../project-manager.js';
import type { RoleRegistry } from '../../registry.js';
import type { TaskScheduler } from '../../scheduler.js';
import type { ResultSchemaValidator } from '../../schema-validator.js';
import type { StateStore } from '../../state-store.js';
import { deriveTenantIdFromPrincipal, isValidTenantId } from '../../tenant-scope.js';
import type { ToolReadinessProber } from '../../tool-readiness-prober.js';
import type { ApprovalStatus, ArtifactEntry, BackendHealth, BackendRouterHook, InferenceBackend, LoopbackModelProxyHook, NodeStorageCapacity, PlatformProvider, ProjectRecord, RoleDefinition, RunAuditRecord, TaskAuditContext, TaskExecutionMode, TaskFulfillment, TaskInitiator, TaskMetrics, TaskStatus, WorkMode, WorkerAdapter, WorkerAdapterName } from '../../types.js';
import type { OpsQueryRuntimeHook, OpsToolRuntime, OpsToolRuntimeContext } from '../../ops-types.js';
import type { NodeWorkerRouteCandidateEvidence, RoleWorkerRoutePreference, SelectedRoleWorker } from '../../worker-candidates.js';
import type { WorkerRegistry } from '../../worker-registry.js';
import type { AgentOperationsService } from '../agent-operations-service.js';
import type { ExecutionFabricService } from '../execution-fabric-service.js';
import type { ObservabilityService } from '../observability-service.js';

export function readStorageRequirementBytes(inputs: unknown): number | null {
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

export function toNodeStorageCapacity(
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
  /** Trusted internal opt-in for verified read-only shell_exec inspection (e.g. ops_host_shell mode="inspect") on readonly_only/allow_remote_shell=false nodes. Never read from task payload. */
  allowReadOnlyShell?: boolean;
}

export const MAX_REMOTE_BATCH_NODE_FANOUT = 8;
export const MAX_REMOTE_PER_NODE_TASK_FANOUT = 4;

export interface AgentRoutingDecision {
  agentId: string | null;
  agentVersion: string | null;
  routeStatus: 'exact' | 'partial' | 'pinned' | null;
}

export interface BatchRoutingState {
  virtualLoadByNode: Map<string, NodeVirtualLoadDelta>;
  backendChecksPromise?: Promise<BackendHealth[]>;
  localCapacityPromise?: Promise<Awaited<ReturnType<LifecycleManager['readFilesystemCapacity']>>>;
}

export interface PlannedRemoteDispatchItem {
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
    selectedRouteAgent?: import('../../agent-registry.js').AgentRegistryEntry | null;
    localStats: Parameters<NodeFederationManager['selectBestNodeForRole']>[0]['localStats'];
    localFallbackPlan?: PlannedLocalDispatchItem;
  };
}

export interface PlannedLocalDispatchItem {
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

export type PlannedDispatchItem = PlannedRemoteDispatchItem | PlannedLocalDispatchItem;

export function recordBatchVirtualLoad(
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

export async function runWithBoundedConcurrency<T>(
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

export function safeAuditValue(value: unknown, maxLength: number, pattern: RegExp): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= maxLength && pattern.test(normalized)
    ? normalized
    : null;
}

export function normalizeTaskAuditContext(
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

export function readResourceRequirements(inputs: unknown): {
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
