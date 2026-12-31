import type { AgentRegistry } from '../agent-registry.js';
import type { CustomToolRuntime } from '../custom-tools.js';
import type { PersistedVerificationResultRecord } from '../execution-fabric-hook.js';
import type { NodeCapabilityMatchCandidateV1 } from '../node-capability-matching.js';
import type { NodeFederationManager } from '../node-federation.js';
import type { FleetReadinessAdvisoryProposalV1 } from '../operation-proposals.js';
import type { RoleRegistry } from '../registry.js';
import type { StateStore } from '../state-store.js';
import type {
  CapabilityBinding,
  DispatchRequest,
  TaskAuditContext,
  TaskFulfillment,
} from '../types.js';
import type {
  PersistedWorkflowRunRecord,
  PersistedWorkflowVersionRecord,
  WorkflowNodeDefinitionRecord,
  WorkflowPlacementResolutionRecord,
  WorkflowPlatformHook,
  WorkflowQualityGatePolicyInput,
  WorkflowSemanticQualityInput,
} from '../workflow-platform-hook.js';

export interface WorkflowStageRuntimeOverrideResult {
  status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'unknown_dispatch_outcome';
  output?: Record<string, unknown>;
  summary?: string;
  taskRunId?: string;
  fulfillment?: TaskFulfillment;
  degradationReason?: string;
  fallbackPlanId?: string;
  errorCode?: string;
  errorMessage?: string;
  verificationResult?: PersistedVerificationResultRecord | null;
  semanticEvaluation?: WorkflowSemanticQualityInput | null;
  artifacts?: Array<{
    name: string;
    uri?: string;
    sha256: string;
    sizeBytes: number;
    mimeType: string;
  }>;
  dispatchedToWorker?: boolean;
}

export function applyStageFulfillmentPolicy(
  node: WorkflowNodeDefinitionRecord,
  outcome: WorkflowStageRuntimeOverrideResult,
): WorkflowStageRuntimeOverrideResult {
  const fulfillment = outcome.fulfillment ?? 'complete';
  if (fulfillment === 'complete') return outcome;
  const accepted = node.acceptDegradedFulfillment === true;
  const reject = !accepted && outcome.status === 'succeeded';
  return {
    ...outcome,
    status: reject ? 'failed' : outcome.status,
    output: {
      ...(outcome.output ?? {}),
      fulfillment,
      ...(outcome.fallbackPlanId ? { fallbackPlanId: outcome.fallbackPlanId } : {}),
    },
    ...(reject ? {
      errorCode: 'degraded_fulfillment_unaccepted',
      errorMessage: `Stage '${node.id}' produced '${fulfillment}' fulfillment without an explicit degradation acceptance contract.`,
    } : {}),
  };
}

export type WorkflowStageExecutorOverride = (ctx: {
  run: PersistedWorkflowRunRecord;
  node: WorkflowNodeDefinitionRecord;
  assignedNodeId: string;
  mappedInputs: Record<string, unknown>;
  upstreamOutputs: Record<string, Record<string, unknown>>;
  attempt: number;
}) => Promise<WorkflowStageRuntimeOverrideResult | null>;

export interface WorkflowRunStartOptions {
  version?: string;
  inputs?: Record<string, unknown>;
  tenantId?: string | null;
  traceId?: string;
  parentRunId?: string | null;
  sessionId?: string | null;
  chatThreadId?: string | null;
  depth?: number;
  workflowCallStack?: readonly string[];
  workspace?: string;
  placementCandidates?: readonly NodeCapabilityMatchCandidateV1[];
  nodePoolsByNodeId?: Readonly<Record<string, readonly string[]>>;
  unavailableNodeIds?: readonly string[];
  maxStageAttempts?: number;
  qualityGatePolicies?: Readonly<Record<string, WorkflowQualityGatePolicyInput>>;
  stageExecutorOverride?: WorkflowStageExecutorOverride;
  stageIdempotencyOverrides?: Readonly<Record<string, 'idempotent' | 'non_idempotent' | 'unknown'>>;
  dataLocality?: 'strict_local' | 'prefer_local' | 'any';
  strictPinnedNodes?: readonly string[];
  nowMs?: number;
}

export interface WorkflowCoordinatorDeps {
  stateStore: StateStore;
  roleRegistry: RoleRegistry;
  agentRegistry: AgentRegistry;
  nodeFederation: NodeFederationManager;
  /** Ensure chat-bound execution session for a conversation thread (wired by dispatcher). */
  ensureChatThreadSession?: (chatThreadId: string, tenantId: string | null) => string | null;
  /** P56.5: Notify scheduler event bus when a workflow run reaches terminal state. */
  onWorkflowRunFinished?: (info: {
    runId: string;
    workflowId: string;
    status: 'succeeded' | 'failed' | 'partial';
    errorCode?: string | null;
    tenantId?: string | null;
  }) => void;
  capabilityBindings: Record<string, CapabilityBinding>;
  allowedWorkspaces?: string[];
  workflowPlatform?: WorkflowPlatformHook;
  collectPlacementCandidates: () => Promise<{
    candidates: NodeCapabilityMatchCandidateV1[];
    nodePoolsByNodeId: Record<string, string[]>;
  }>;
  dispatchTask: (
    rawRequest: DispatchRequest | Record<string, unknown>,
    options?: {
      auditContext?: Partial<TaskAuditContext>;
      sessionId?: string;
      readOnlyMode?: boolean;
      blackboardContext?: {
        workflowRunId: string;
        stageId?: string | null;
        writeNamespaces?: readonly string[];
      };
      allowRuntimeDelegation?: boolean;
    },
  ) => Promise<{
    run_id: string;
    status: string;
    summary: string | null;
    result: Record<string, unknown> | null;
    fulfillment?: TaskFulfillment | null;
    degradation_reason?: string | null;
    fallback_plan_id?: string | null;
    error: { code: string; message: string } | null;
    artifacts: Array<{ name: string; relativePath: string; mimeType: string; sizeBytes: number; sha256: string }>;
    verification_result?: PersistedVerificationResultRecord | null;
  }>;
  cancelTask: (runId: string) => Promise<unknown>;
  getTaskAsync?: (
    runId: string,
    auditContext?: Partial<TaskAuditContext>,
  ) => Promise<{
    run_id: string;
    status: string;
    summary: string | null;
    result: Record<string, unknown> | null;
    fulfillment?: TaskFulfillment | null;
    degradation_reason?: string | null;
    fallback_plan_id?: string | null;
    error: { code: string; message: string } | null;
    artifacts: Array<{ name: string; relativePath: string; mimeType: string; sizeBytes: number; sha256: string }>;
    verification_result?: PersistedVerificationResultRecord | null;
  } | null>;
  taskPollIntervalMs?: number;
  /** P40.3: Optional runner for Workflow `kind: 'team'` stages backed by AgentTeamService. */
  runTeamTask?: (
    teamId: string,
    options: {
      prompt: string;
      workspace?: string;
      targetNode?: string | null;
      tenantId?: string;
      modeOverride?: 'collaborative' | 'pipeline' | 'debate' | 'supervisor';
      workflowNestingDepth?: number;
      workflowCallStack?: readonly string[];
    },
  ) => Promise<{
    teamRunId: string;
    status: string;
    results: Record<
      string,
      {
        teamId: string;
        teamName: string;
        coordinationMode: string;
        status: string;
        finalSummary: string;
        memberResults: Array<{
          memberId: string;
          label: string;
          agentId: string | null;
          roleId: string;
          taskRunId: string | null;
          status: string;
          summary: string;
          output?: Record<string, unknown> | null;
        }>;
      }
    >;
  }>;
  defaultWorkspace: () => string;
  customToolsDir?: string;
}

export interface WorkflowCatalogSummaryView {
  workflowId: string;
  name: string;
  owner: string;
  description: string;
  tags: string[];
  activeVersion: string | null;
  latestVersion: string;
  states: Record<string, string>;
  versionsCount: number;
  updatedAt: string;
}

export interface WorkflowReferencedCustomToolInfo {
  name: string;
  stages: string[];
  pinnedSha256?: string;
  declaredRuntime?: CustomToolRuntime;
  localAvailable: boolean;
  localRuntime?: CustomToolRuntime;
  localSha256?: string;
}

export interface WorkflowNodeFleetReadinessEntry {
  nodeId: string;
  isLocal: boolean;
  online: boolean;
  eligibleStages: string[];
  blockedStages: string[];
  readyStageCount: number;
  totalStages: number;
  missingCustomTools: string[];
  mismatchedCustomTools: string[];
  missingBinaries: string[];
  missingRoles: string[];
  workerIssues?: Array<{ worker: string; state: string; hint: string }>;
  missingPythonEnvs: string[];
  missingFonts: boolean;
  missingInternetEgress: boolean;
  backendSummaryHints: string[];
  syncableTools: string[];
  suggestedActions: string[];
}

export interface WorkflowFleetReadinessReport {
  workflowId: string;
  version: string;
  state: PersistedWorkflowVersionRecord['state'];
  evaluatedAt: string;
  placement: WorkflowPlacementResolutionRecord;
  referencedCustomTools: WorkflowReferencedCustomToolInfo[];
  nodes: WorkflowNodeFleetReadinessEntry[];
  advisoryProposals?: FleetReadinessAdvisoryProposalV1[];
  fleetSummary: {
    totalNodes: number;
    fullyReadyNodes: number;
    partiallyReadyNodes: number;
    nodesNeedingToolSync: number;
    allStagesCoveredByFleet: boolean;
    uncoveredStages: string[];
  };
}

export interface WorkflowToolSyncNodeAction {
  nodeId: string;
  toolName: string;
  runtime: CustomToolRuntime;
  localSha256: string;
  remoteSha256: string | null;
  action:
    | 'planned_create'
    | 'planned_update'
    | 'created'
    | 'updated'
    | 'skipped_up_to_date'
    | 'skipped_overwrite_disabled'
    | 'skipped_offline'
    | 'failed';
  taskRunId?: string;
  error?: string;
}

export interface WorkflowToolSyncResult {
  ok: boolean;
  dryRun: boolean;
  workflowId: string;
  version: string;
  targetNodes: string[];
  syncedTools: string[];
  missingLocalTools: string[];
  refreshedNodes: string[];
  actions: WorkflowToolSyncNodeAction[];
  summary: {
    planned: number;
    created: number;
    updated: number;
    skipped: number;
    failed: number;
  };
}

export interface WorkflowToolPullResult {
  ok: boolean;
  dryRun: boolean;
  sourceNodeId: string;
  tool: {
    name: string;
    runtime: CustomToolRuntime;
    description: string;
    timeoutSeconds: number;
    sha256: string;
    sizeBytes: number;
    codePreview: string;
  };
  localSha256: string | null;
  changeKind: 'new' | 'updated' | 'unchanged';
  workflowVersion?: PersistedWorkflowVersionRecord;
  fleetReadiness?: WorkflowFleetReadinessReport;
}

export interface ActiveRunContext {
  promise: Promise<void>;
  options: WorkflowRunStartOptions;
}
