import fs from 'node:fs';
import path from 'node:path';
import { collectWorkflowBindingIssues, type WorkflowBindingPreflightDeps } from './workflow-binding-preflight.js';
import { runDeliverableVerification } from './deliverable-verifiers.js';
import { normalizeLimit } from './store/sqlite-helpers.js';
/**
 * Core-owned P15 Workflow Platform Coordinator (P15.1–P15.5).
 *
 * Orchestrates typed workflow catalog management, semantic versioning,
 * P13.7 capability-aware placement preflight, immutable run snapshots,
 * mixed-node DAG execution (agent, worker_tool, condition, quality_gate,
 * approval, artifact, subworkflow), bounded retry/rework/failover,
 * first-class artifact lineage, and multi-dimensional quality gates.
 *
 * Depends strictly on dispatcher/core/* and delegates Pro policy/validation
 * logic through the injected WorkflowPlatformHook interface.
 */
import crypto, { createHash, randomUUID } from 'node:crypto';
import {
  buildRemoteBlackboardContextText,
  consolidateAgentMemoryEntry,
  extractBlackboardPatchesFromOutput,
} from './agent-memory-consolidator.js';
import type { AgentRegistry } from './agent-registry.js';
import {
  AgentWorkflowSpecSchema,
  validateAgentWorkflowGraph,
  type AgentWorkflowSpec,
} from './agent-workflow.js';
import {
  buildFleetReadinessAdvisoryProposals,
  type FleetReadinessAdvisoryProposalV1,
} from './operation-proposals.js';
import type {
  PersistedVerificationResultRecord,
} from './execution-fabric-hook.js';
import type { NodeCapabilityMatchCandidateV1 } from './node-capability-matching.js';
import type { NodeFederationManager } from './node-federation.js';
import {
  assertSafeShellCommand,
  computeCustomToolSha256,
  CustomToolRegistry,
  type CustomToolRuntime,
} from './custom-tools.js';
import { assertWorkspaceAllowed, PolicyViolationError } from './policy.js';
import { renderWorkflowPromptTemplate } from './workflow-template.js';
import type { RoleRegistry } from './registry.js';
import { redactSensitiveText } from './secret-hygiene.js';
import { buildDecisionTrailFromWorkflowRun } from './decision-trail.js';
import type { StateStore } from './state-store.js';
import type {
  CapabilityBinding,
  DispatchRequest,
  NodeTrustZone,
  PermissionTier,
  TaskAuditContext,
  TaskFulfillment,
} from './types.js';
import { TERMINAL_TASK_STATUSES, type TaskStatus } from './types.js';
import type {
  PersistedWorkflowArtifactRecord,
  PersistedWorkflowRunRecord,
  PersistedWorkflowRunSnapshotRecord,
  PersistedWorkflowVersionRecord,
  WorkflowApprovalArtifactSummary,
  WorkflowApprovalContextRecord,
  WorkflowArtifactLineageTraceRecord,
  WorkflowArtifactRetentionDecision,
  WorkflowArtifactRetentionPolicyInput,
  WorkflowArtifactTransferDecision,
  WorkflowCatalogAuditEventRecord,
  WorkflowCompatibilityOutcome,
  WorkflowDefinitionRecord,
  WorkflowHumanApprovalInput,
  WorkflowNodeDefinitionRecord,
  WorkflowPlacementResolutionRecord,
  WorkflowPlacementScopeRecord,
  WorkflowPlacementStrategyRecord,
  WorkflowPlatformHook,
  WorkflowQualityGatePolicyInput,
  WorkflowQualityGateResultRecord,
  WorkflowRunEventRecord,
  WorkflowRunStatusRecord,
  WorkflowSemanticQualityInput,
  WorkflowStageAssignmentRecord,
  WorkflowStageExecutionStateRecord,
  WorkflowStageRuntimeBindingRecord,
  WorkflowBundleArchiveRecord,
  WorkflowBundleBuildOutcome,
  WorkflowBundleInspectionOutcome,
  WorkflowBundleSanitizeOptionsRecord,
  WorkflowValidationOutcome,
} from './workflow-platform-hook.js';

const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/;
const MAX_SUBWORKFLOW_DEPTH = 3;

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

function applyStageFulfillmentPolicy(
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

interface ActiveRunContext {
  promise: Promise<void>;
  options: WorkflowRunStartOptions;
}

export class WorkflowPlatformCoordinator {
  private readonly deps: WorkflowCoordinatorDeps;
  private readonly activeRuns = new Map<string, ActiveRunContext>();
  private readonly runOptionsByRunId = new Map<string, WorkflowRunStartOptions>();
  private readonly cancelledRuns = new Set<string>();

  constructor(deps: WorkflowCoordinatorDeps) {
    this.deps = deps;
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

  // ============================================================================
  // P15.1 — Definition Validation, Placement Preflight & Legacy Migration
  // ============================================================================

  private bindingPreflightDeps(tenantId?: string): WorkflowBindingPreflightDeps {
    return {
      getAgent: (id) => this.deps.agentRegistry.getAgent(id),
      getRole: (id) => this.deps.roleRegistry.get(id),
      hasWorkflowVersion: (workflowId, version) =>
        version !== undefined
          ? Boolean(this.getWorkflowVersion(workflowId, version, tenantId))
          : this.listWorkflowVersions(workflowId, tenantId).length > 0,
    };
  }

  private validateDefinitionWithBindings(rawDef: unknown, tenantId?: string): WorkflowValidationOutcome {
    const base = this.requirePlatform().validateDefinition(rawDef);
    const bindingIssues = collectWorkflowBindingIssues(
      rawDef && typeof rawDef === 'object' ? (rawDef as { nodes?: Array<Record<string, unknown>> }) : undefined,
      this.bindingPreflightDeps(tenantId),
    );
    return {
      ...base,
      ok: base.ok && bindingIssues.length === 0,
      issues: [...base.issues, ...bindingIssues],
    };
  }

  public async validateWorkflowDefinition(
    rawDef: unknown,
    options: {
      resolvePlacement?: boolean;
      placementCandidates?: readonly NodeCapabilityMatchCandidateV1[];
      nodePoolsByNodeId?: Readonly<Record<string, readonly string[]>>;
      nowMs?: number;
      tenantId?: string;
    } = {},
  ): Promise<{
    validation: WorkflowValidationOutcome;
    placement?: WorkflowPlacementResolutionRecord;
  }> {
    const platform = this.requirePlatform();
    const validation = this.validateDefinitionWithBindings(rawDef, options.tenantId);
    if (!validation.ok || !options.resolvePlacement) {
      return { validation };
    }

    const def = rawDef as WorkflowDefinitionRecord;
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

    const placement = platform.resolvePlacement({
      definition: def,
      candidates,
      nodePoolsByNodeId,
      stageRoleBindings: this.resolveStageRoleBindings(def),
      nowMs: options.nowMs,
    });
    return { validation, placement };
  }

  private resolveStageRoleBindings(def: WorkflowDefinitionRecord): Record<string, string> {
    const bindings: Record<string, string> = {};
    for (const node of def.nodes ?? []) {
      if (node.kind !== 'agent') continue;
      if (typeof node.roleId === 'string' && node.roleId.trim().length > 0) {
        bindings[node.id] = node.roleId.trim();
        continue;
      }
      if (typeof node.agentId === 'string' && node.agentId.trim().length > 0) {
        const agent = this.deps.agentRegistry.getAgent(node.agentId);
        if (agent?.role) bindings[node.id] = agent.role;
      }
    }
    return bindings;
  }

  private extractReferencedCustomTools(def: WorkflowDefinitionRecord): WorkflowReferencedCustomToolInfo[] {
    const map = new Map<
      string,
      { stages: Set<string>; pinnedSha256?: string; declaredRuntime?: CustomToolRuntime }
    >();
    const ensure = (rawName: string) => {
      const name = rawName.trim().toLowerCase();
      let entry = map.get(name);
      if (!entry) {
        entry = { stages: new Set<string>() };
        map.set(name, entry);
      }
      return entry;
    };

    for (const ct of def.runtimeDependencies?.customTools ?? []) {
      const entry = ensure(ct.name);
      if (ct.sha256) entry.pinnedSha256 = ct.sha256;
      if (ct.runtime) entry.declaredRuntime = ct.runtime;
    }
    for (const node of def.nodes ?? []) {
      if (node.toolName === 'custom_tool_run' && typeof node.toolArgs?.['name'] === 'string') {
        const entry = ensure(String(node.toolArgs['name']));
        entry.stages.add(node.id);
      }
      for (const ct of node.runtimeDependencies?.customTools ?? []) {
        const entry = ensure(ct.name);
        entry.stages.add(node.id);
        if (ct.sha256) entry.pinnedSha256 = ct.sha256;
        if (ct.runtime) entry.declaredRuntime = ct.runtime;
      }
    }

    const registry = new CustomToolRegistry(this.deps.customToolsDir);
    const out: WorkflowReferencedCustomToolInfo[] = [];
    for (const [name, meta] of [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      let localAvailable = false;
      let localRuntime: CustomToolRuntime | undefined;
      let localSha256: string | undefined;
      try {
        const loaded = registry.getTool(name);
        if (loaded) {
          localAvailable = true;
          localRuntime = loaded.runtime;
          localSha256 = computeCustomToolSha256(Buffer.from(loaded.code, 'utf8'));
        }
      } catch {
        // invalid or unreadable custom tool name
      }
      out.push({
        name,
        stages: [...meta.stages].sort(),
        ...(meta.pinnedSha256 ? { pinnedSha256: meta.pinnedSha256 } : {}),
        ...(meta.declaredRuntime ? { declaredRuntime: meta.declaredRuntime } : {}),
        localAvailable,
        ...(localRuntime ? { localRuntime } : {}),
        ...(localSha256 ? { localSha256 } : {}),
      });
    }
    return out;
  }

  private resolveTargetWorkflowVersion(
    workflowId: string,
    version?: string,
    tenantId?: string,
  ): PersistedWorkflowVersionRecord {
    const rec = version
      ? this.getWorkflowVersion(workflowId, version, tenantId)
      : (() => {
          const versions = this.listWorkflowVersions(workflowId, tenantId);
          return versions.find((v) => v.active) ?? versions[versions.length - 1] ?? null;
        })();
    if (!rec) {
      throw new PolicyViolationError(
        'workflow_not_found',
        `Workflow '${workflowId}${version ? `@${version}` : ''}' not found`,
      );
    }
    return rec;
  }

  public migrateLegacyWorkflowSpec(
    legacy: AgentWorkflowSpec,
    options: {
      workflowId: string;
      owner: string;
      description?: string;
      tags?: string[];
      placementScope?: WorkflowPlacementScopeRecord;
      placementStrategy?: WorkflowPlacementStrategyRecord;
      allowedNodes?: string[];
      allowedPools?: string[];
      maxTier?: PermissionTier;
    },
  ): WorkflowDefinitionRecord {
    return this.requirePlatform().migrateLegacySpec(legacy, options);
  }

  // ============================================================================
  // P15.2 — Version Lifecycle & Catalog Management
  // ============================================================================

  public createWorkflowDraft(
    rawDef: unknown,
    version: string,
    options: { tenantId?: string | null; actor?: string } = {},
  ): PersistedWorkflowVersionRecord {
    const platform = this.requirePlatform();
    if (!SEMVER_RE.test(version)) {
      throw new PolicyViolationError('invalid_workflow_version', `Workflow version '${version}' must follow semver (e.g. 1.0.0)`);
    }
    if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) {
      throw new PolicyViolationError('invalid_workflow_definition', 'Workflow definition must be a JSON object');
    }
    const def = rawDef as WorkflowDefinitionRecord;
    if (typeof def.workflowId !== 'string' || !/^[a-z][a-z0-9._:-]{0,63}$/.test(def.workflowId)) {
      throw new PolicyViolationError('invalid_workflow_id', 'workflowId must match safe identifier pattern');
    }
    const existing = this.deps.stateStore.getWorkflowCatalogVersion(def.workflowId, version);
    if (existing) {
      throw new PolicyViolationError(
        'workflow_version_exists',
        `Workflow '${def.workflowId}@${version}' already exists; create a new version instead`,
      );
    }

    const now = new Date().toISOString();
    const validation = platform.validateDefinition(def);
    const definitionHash =
      validation.definitionHash
      ?? crypto.createHash('sha256').update(JSON.stringify(def)).digest('hex');

    const record: PersistedWorkflowVersionRecord = {
      schemaVersion: 1,
      workflowId: def.workflowId,
      version,
      state: 'draft',
      active: false,
      tenantId: options.tenantId ?? null,
      definition: JSON.parse(JSON.stringify(def)) as WorkflowDefinitionRecord,
      definitionHash,
      createdAt: now,
      updatedAt: now,
      validatedAt: null,
      publishedAt: null,
      deprecatedAt: null,
      deprecationReason: null,
      archivedAt: null,
    };
    this.deps.stateStore.upsertWorkflowCatalogVersion(record);
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId: record.workflowId,
      version: record.version,
      action: 'draft_created',
      fromState: null,
      toState: 'draft',
      actor: options.actor ?? 'local',
      reason: null,
      recordedAt: now,
    });
    return record;
  }

  public updateWorkflowDraft(
    workflowId: string,
    version: string,
    rawDef: unknown,
    options: { tenantId?: string; actor?: string } = {},
  ): PersistedWorkflowVersionRecord {
    const platform = this.requirePlatform();
    const existing = this.requireCatalogVersion(workflowId, version, options.tenantId);
    if (existing.state !== 'draft') {
      throw new PolicyViolationError(
        'workflow_version_immutable',
        `Cannot mutate '${workflowId}@${version}' in state '${existing.state}'; create a new draft version instead`,
      );
    }
    if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) {
      throw new PolicyViolationError('invalid_workflow_definition', 'Workflow definition must be a JSON object');
    }
    const def = rawDef as WorkflowDefinitionRecord;
    if (def.workflowId !== workflowId) {
      throw new PolicyViolationError(
        'workflow_id_mismatch',
        `Updated definition workflowId '${def.workflowId}' does not match '${workflowId}'`,
      );
    }
    const now = new Date().toISOString();
    const validation = platform.validateDefinition(def);
    const definitionHash =
      validation.definitionHash
      ?? crypto.createHash('sha256').update(JSON.stringify(def)).digest('hex');
    const updated: PersistedWorkflowVersionRecord = {
      ...existing,
      definition: JSON.parse(JSON.stringify(def)) as WorkflowDefinitionRecord,
      definitionHash,
      updatedAt: now,
    };
    this.deps.stateStore.upsertWorkflowCatalogVersion(updated);
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId,
      version,
      action: 'draft_updated',
      fromState: 'draft',
      toState: 'draft',
      actor: options.actor ?? 'local',
      reason: null,
      recordedAt: now,
    });
    return updated;
  }

  /**
   * BUG-019: Fail-closed verification of all `kind: 'team'` stages (existence, tenant
   * ownership, and Role permission ceiling <= workflow maxTier) shared by validate,
   * publish, and runtime execution.
   */
  private assertWorkflowTeamStagesValid(
    definition: WorkflowDefinitionRecord,
    tenantId?: string,
  ): void {
    const PERM_RANK: Record<string, number> = {
      read: 0,
      write: 1,
      execute: 2,
      deploy: 3,
      admin: 4,
    };
    const maxTier = definition.permissionRequirements?.maxTier ?? 'read';
    const maxRank = PERM_RANK[maxTier] ?? 0;
    for (const node of definition.nodes) {
      if (node.kind !== 'team') continue;
      const teamId = node.teamConfig?.teamId?.trim();
      if (!teamId) {
        throw new PolicyViolationError(
          'missing_team_config',
          `Team stage '${node.id}' requires teamConfig.teamId.`,
        );
      }
      const team = this.deps.stateStore.getTeam(teamId, tenantId);
      if (!team) {
        throw new PolicyViolationError(
          'team_not_found',
          `Team stage '${node.id}' references unknown or inaccessible team '${teamId}'.`,
        );
      }
      for (const member of team.members) {
        const boundAgent = member.agentId ? this.deps.agentRegistry.getAgent(member.agentId) : undefined;
        const roleId = boundAgent?.role ?? member.roleId;
        const role = this.deps.roleRegistry.get(roleId);
        if (!role) {
          throw new PolicyViolationError(
            'team_member_role_unknown',
            `Team '${team.name}' member '${member.label}' references unknown role '${roleId}'.`,
          );
        }
        const memberRank = PERM_RANK[role.permission_tier ?? 'read'] ?? 99;
        if (memberRank > maxRank) {
          throw new PolicyViolationError(
            'team_permission_tier_exceeded',
            `Team '${team.name}' member '${member.label}' role '${roleId}' has permission_tier='${role.permission_tier}' exceeding workflow maxTier='${maxTier}'.`,
          );
        }
      }
    }
  }

  public validateWorkflowVersion(
    workflowId: string,
    version: string,
    options: { tenantId?: string; actor?: string } = {},
  ): { record: PersistedWorkflowVersionRecord; validation: WorkflowValidationOutcome } {
    this.requirePlatform();
    const existing = this.requireCatalogVersion(workflowId, version, options.tenantId);
    if (existing.state !== 'draft') {
      throw new PolicyViolationError(
        'invalid_workflow_state_transition',
        `Only 'draft' versions can be validated (current state: '${existing.state}')`,
      );
    }
    const validation = this.validateDefinitionWithBindings(existing.definition, options.tenantId);
    if (!validation.ok) {
      throw Object.assign(
        new PolicyViolationError(
          'workflow_validation_failed',
          `Workflow '${workflowId}@${version}' failed validation: ${validation.issues.map((i) => i.code).join(', ')}`,
        ),
        { issues: validation.issues },
      );
    }
    this.assertWorkflowTeamStagesValid(existing.definition, options.tenantId);
    const now = new Date().toISOString();
    const validated: PersistedWorkflowVersionRecord = {
      ...existing,
      state: 'validated',
      definitionHash: validation.definitionHash ?? existing.definitionHash,
      validatedAt: now,
      updatedAt: now,
    };
    this.deps.stateStore.upsertWorkflowCatalogVersion(validated);
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId,
      version,
      action: 'validated',
      fromState: 'draft',
      toState: 'validated',
      actor: options.actor ?? 'local',
      reason: null,
      recordedAt: now,
    });
    return { record: validated, validation };
  }

  public publishWorkflowVersion(
    workflowId: string,
    version: string,
    options: { allowBreakingUpgrade?: boolean; tenantId?: string; actor?: string } = {},
  ): { record: PersistedWorkflowVersionRecord; compatibility?: WorkflowCompatibilityOutcome } {
    const platform = this.requirePlatform();
    const existing = this.requireCatalogVersion(workflowId, version, options.tenantId);
    if (existing.state !== 'validated') {
      throw new PolicyViolationError(
        'invalid_workflow_state_transition',
        `Only 'validated' versions can be published (current state: '${existing.state}')`,
      );
    }
    this.assertWorkflowTeamStagesValid(existing.definition, options.tenantId);
    const publishBindingIssues = collectWorkflowBindingIssues(
      existing.definition as unknown as { nodes?: Array<Record<string, unknown>> },
      this.bindingPreflightDeps(options.tenantId),
    );
    if (publishBindingIssues.length > 0) {
      throw Object.assign(
        new PolicyViolationError(
          'workflow_agent_binding_invalid',
          `Workflow binding preflight failed: ${publishBindingIssues.map((i) => i.code).join(', ')}`,
        ),
        { issues: publishBindingIssues },
      );
    }
    let compatibility: WorkflowCompatibilityOutcome | undefined;
    const currentActive = this.deps.stateStore.getActiveWorkflowCatalogVersion(workflowId);
    if (currentActive) {
      compatibility = platform.checkVersionCompatibility(currentActive.definition, existing.definition);
      if (compatibility.requiresExplicitUpgrade && options.allowBreakingUpgrade !== true) {
        throw new PolicyViolationError(
          'workflow_breaking_upgrade_requires_opt_in',
          `Publishing '${workflowId}@${version}' introduces breaking changes (${compatibility.issues
            .filter((i) => i.severity === 'breaking')
            .map((i) => i.code)
            .join(', ')}); pass allowBreakingUpgrade=true for explicit upgrade`,
        );
      }
    }

    const now = new Date().toISOString();
    const published: PersistedWorkflowVersionRecord = {
      ...existing,
      state: 'published',
      active: true,
      publishedAt: now,
      updatedAt: now,
    };
    this.deps.stateStore.upsertWorkflowCatalogVersion(published);
    this.deps.stateStore.setActiveWorkflowCatalogVersion(workflowId, version);
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId,
      version,
      action: 'published',
      fromState: 'validated',
      toState: 'published',
      actor: options.actor ?? 'local',
      reason: null,
      recordedAt: now,
    });
    return { record: this.deps.stateStore.getWorkflowCatalogVersion(workflowId, version)!, compatibility };
  }

  public deprecateWorkflowVersion(
    workflowId: string,
    version: string,
    reason: string,
    options: { tenantId?: string; actor?: string } = {},
  ): PersistedWorkflowVersionRecord {
    this.requirePlatform();
    if (!reason || !reason.trim()) {
      throw new PolicyViolationError('invalid_request', 'Deprecation requires a non-empty reason');
    }
    const existing = this.requireCatalogVersion(workflowId, version, options.tenantId);
    if (existing.state !== 'published') {
      throw new PolicyViolationError(
        'invalid_workflow_state_transition',
        `Only 'published' versions can be deprecated (current state: '${existing.state}')`,
      );
    }
    if (existing.active) {
      throw new PolicyViolationError(
        'cannot_deprecate_active_workflow',
        `Cannot deprecate currently active version '${workflowId}@${version}'; publish or rollback to another version first`,
      );
    }
    const now = new Date().toISOString();
    const deprecated: PersistedWorkflowVersionRecord = {
      ...existing,
      state: 'deprecated',
      deprecatedAt: now,
      deprecationReason: reason.trim(),
      updatedAt: now,
    };
    this.deps.stateStore.upsertWorkflowCatalogVersion(deprecated);
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId,
      version,
      action: 'deprecated',
      fromState: 'published',
      toState: 'deprecated',
      actor: options.actor ?? 'local',
      reason: reason.trim(),
      recordedAt: now,
    });
    return deprecated;
  }

  public archiveWorkflowVersion(
    workflowId: string,
    version: string,
    options: { tenantId?: string; actor?: string } = {},
  ): PersistedWorkflowVersionRecord {
    this.requirePlatform();
    const existing = this.requireCatalogVersion(workflowId, version, options.tenantId);
    if (existing.active) {
      throw new PolicyViolationError(
        'cannot_archive_active_workflow',
        `Cannot archive currently active version '${workflowId}@${version}'`,
      );
    }
    if (existing.state === 'published') {
      throw new PolicyViolationError(
        'invalid_workflow_state_transition',
        `Published version '${workflowId}@${version}' must be deprecated before archiving`,
      );
    }
    if (existing.state === 'archived') return existing;
    const now = new Date().toISOString();
    const archived: PersistedWorkflowVersionRecord = {
      ...existing,
      state: 'archived',
      archivedAt: now,
      updatedAt: now,
    };
    this.deps.stateStore.upsertWorkflowCatalogVersion(archived);
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId,
      version,
      action: 'archived',
      fromState: existing.state,
      toState: 'archived',
      actor: options.actor ?? 'local',
      reason: null,
      recordedAt: now,
    });
    return archived;
  }

  public rollbackWorkflowVersion(
    workflowId: string,
    targetVersion: string,
    reason: string,
    options: { tenantId?: string; actor?: string } = {},
  ): PersistedWorkflowVersionRecord {
    this.requirePlatform();
    if (!reason || !reason.trim()) {
      throw new PolicyViolationError('invalid_request', 'Rollback requires a non-empty reason');
    }
    const target = this.requireCatalogVersion(workflowId, targetVersion, options.tenantId);
    if (!target.publishedAt || (target.state !== 'published' && target.state !== 'deprecated')) {
      throw new PolicyViolationError(
        'workflow_rollback_rejected',
        `Cannot rollback to '${workflowId}@${targetVersion}': target must be a previously published version (state: '${target.state}')`,
      );
    }
    const now = new Date().toISOString();
    const restored: PersistedWorkflowVersionRecord = {
      ...target,
      state: 'published',
      active: true,
      updatedAt: now,
    };
    this.deps.stateStore.upsertWorkflowCatalogVersion(restored);
    this.deps.stateStore.setActiveWorkflowCatalogVersion(workflowId, targetVersion);
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId,
      version: targetVersion,
      action: 'rolled_back',
      fromState: target.state,
      toState: 'published',
      actor: options.actor ?? 'local',
      reason: reason.trim(),
      recordedAt: now,
    });
    return this.deps.stateStore.getWorkflowCatalogVersion(workflowId, targetVersion)!;
  }

  public listWorkflowCatalog(tenantId?: string): WorkflowCatalogSummaryView[] {
    const all = this.deps.stateStore.listAllWorkflowCatalogVersions(tenantId);
    const byId = new Map<string, PersistedWorkflowVersionRecord[]>();
    for (const rec of all) {
      const list = byId.get(rec.workflowId) ?? [];
      list.push(rec);
      byId.set(rec.workflowId, list);
    }
    const summaries: WorkflowCatalogSummaryView[] = [];
    for (const [workflowId, versions] of byId.entries()) {
      const active = versions.find((v) => v.active) ?? null;
      const latest = versions[versions.length - 1]!;
      const ref = active ?? latest;
      const states: Record<string, string> = {};
      for (const v of versions) states[v.version] = v.state;
      summaries.push({
        workflowId,
        name: ref.definition.name,
        owner: ref.definition.owner,
        description: ref.definition.description,
        tags: [...ref.definition.tags],
        activeVersion: active?.version ?? null,
        latestVersion: latest.version,
        states,
        versionsCount: versions.length,
        updatedAt: versions.reduce((max, v) => (v.updatedAt > max ? v.updatedAt : max), latest.updatedAt),
      });
    }
    return summaries;
  }

  public listWorkflowVersions(workflowId: string, tenantId?: string): PersistedWorkflowVersionRecord[] {
    return this.deps.stateStore.listWorkflowCatalogVersions(workflowId, tenantId);
  }

  public getWorkflowVersion(
    workflowId: string,
    version: string,
    tenantId?: string,
  ): PersistedWorkflowVersionRecord | null {
    const rec = this.deps.stateStore.getWorkflowCatalogVersion(workflowId, version);
    if (!rec) return null;
    if (tenantId !== undefined && rec.tenantId !== tenantId) return null;
    return rec;
  }

  private findSubworkflowReferences(
    targetWorkflowId: string,
    targetVersion?: string,
    tenantId?: string,
  ): string[] {
    const refs: string[] = [];
    for (const v of this.deps.stateStore.listAllWorkflowCatalogVersions(tenantId)) {
      if (v.state === 'archived') continue;
      if (v.workflowId === targetWorkflowId && (targetVersion === undefined || v.version === targetVersion)) continue;
      const nodes = v.definition.nodes ?? [];
      for (const n of nodes) {
        if (
          n.kind === 'subworkflow' &&
          n.subworkflowId === targetWorkflowId &&
          (targetVersion === undefined || !n.subworkflowVersion || n.subworkflowVersion === targetVersion)
        ) {
          refs.push(`${v.workflowId}@${v.version}`);
          break;
        }
      }
    }
    return Array.from(new Set(refs));
  }

  public deleteWorkflowVersion(
    workflowId: string,
    version: string,
    options: { tenantId?: string; actor?: string } = {},
  ): { deleted: boolean; workflowId: string; version: string } {
    const rec = this.getWorkflowVersion(workflowId, version, options.tenantId);
    if (!rec) {
      throw new PolicyViolationError('workflow_version_not_found', `Workflow '${workflowId}@${version}' not found.`);
    }
    if (rec.active) {
      throw new PolicyViolationError(
        'workflow_version_active',
        `Cannot delete active workflow version '${workflowId}@${version}'. Roll back or change active version first, or delete the whole workflow.`,
      );
    }
    const nonTerminal = new Set(['queued', 'running', 'awaiting_approval', 'partial']);
    const activeRunIds = this.deps.stateStore.listWorkflowRunIdsByStatus(
      {
        workflowId,
        pinnedVersion: version,
        ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
      },
      [...nonTerminal],
    );
    if (activeRunIds.length > 0) {
      const runIds = activeRunIds;
      throw Object.assign(
        new PolicyViolationError('workflow_version_in_use_by_run', `Workflow version '${workflowId}@${version}' is pinned by non-terminal runs: ${runIds.join(', ')}`),
        { runIds },
      );
    }
    const references = this.findSubworkflowReferences(workflowId, version, options.tenantId);
    if (references.length > 0) {
      throw Object.assign(
        new PolicyViolationError('workflow_version_in_use_by_workflow', `Workflow version '${workflowId}@${version}' is referenced as a subworkflow by: ${references.join(', ')}`),
        { references },
      );
    }
    const res = this.deps.stateStore.deleteWorkflowCatalogVersion(workflowId, version, options.tenantId);
    if (!res.deleted) {
      throw new PolicyViolationError(
        res.reason === 'active' ? 'workflow_version_active' : 'workflow_version_not_found',
        `Could not delete workflow version '${workflowId}@${version}' (${res.reason ?? 'unknown'}).`,
      );
    }
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId,
      version,
      action: 'version_deleted',
      fromState: rec.state,
      toState: 'archived',
      actor: options.actor ?? 'local',
      reason: 'hard_delete',
      recordedAt: new Date().toISOString(),
    });
    return { deleted: true, workflowId, version };
  }

  public deleteWorkflow(
    workflowId: string,
    options: { tenantId?: string; actor?: string } = {},
  ): { deleted: boolean; workflowId: string; removedVersions: number } {
    const versions = this.listWorkflowVersions(workflowId, options.tenantId);
    if (versions.length === 0) {
      throw new PolicyViolationError('workflow_not_found', `Workflow '${workflowId}' not found.`);
    }
    const nonTerminal = new Set(['queued', 'running', 'awaiting_approval', 'partial']);
    const activeRunIds = this.deps.stateStore.listWorkflowRunIdsByStatus(
      {
        workflowId,
        ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
      },
      [...nonTerminal],
    );
    if (activeRunIds.length > 0) {
      const runIds = activeRunIds;
      throw Object.assign(
        new PolicyViolationError('workflow_runs_active', `Workflow '${workflowId}' has non-terminal runs (${runIds.join(', ')}). Cancel them first.`),
        { runIds },
      );
    }
    const references = this.findSubworkflowReferences(workflowId, undefined, options.tenantId);
    if (references.length > 0) {
      throw Object.assign(
        new PolicyViolationError('workflow_referenced_by_subworkflow', `Workflow '${workflowId}' is referenced as a subworkflow by: ${references.join(', ')}`),
        { references },
      );
    }
    const res = this.deps.stateStore.deleteAllWorkflowCatalogVersions(workflowId, options.tenantId);
    for (const removed of res.removed) {
      this.deps.stateStore.appendWorkflowCatalogEvent({
        workflowId,
        version: removed.version,
        action: 'version_deleted',
        fromState: removed.state,
        toState: 'archived',
        actor: options.actor ?? 'local',
        reason: 'hard_delete',
        recordedAt: new Date().toISOString(),
      });
    }
    return { deleted: true, workflowId, removedVersions: res.removedVersions };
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

  public getWorkflowCatalogEvents(
    workflowId: string,
    limit = 100,
    afterId = 0,
  ): WorkflowCatalogAuditEventRecord[] {
    return this.deps.stateStore.getWorkflowCatalogEvents(workflowId, limit, afterId);
  }

  private requireCatalogVersion(
    workflowId: string,
    version: string,
    tenantId?: string,
  ): PersistedWorkflowVersionRecord {
    const rec = this.getWorkflowVersion(workflowId, version, tenantId);
    if (!rec) {
      throw new PolicyViolationError('workflow_not_found', `Workflow '${workflowId}@${version}' not found`);
    }
    return rec;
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
      stageRoleBindings: this.resolveStageRoleBindings(versionRecord.definition),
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
      stageRoleBindings: this.resolveStageRoleBindings(migrated),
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

  public listPendingWorkflowApprovals(filter?: {
    workflowId?: string;
    tenantId?: string;
    limit?: number;
  }): WorkflowApprovalContextRecord[] {
    const runs = this.listWorkflowRuns({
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
    const run = this.getWorkflowRun(runId, tenantId);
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

  private buildWorkflowApprovalContext(
    run: PersistedWorkflowRunRecord,
    node: WorkflowNodeDefinitionRecord,
    stageState: WorkflowStageExecutionStateRecord,
    upstreamOutputs: Record<string, Record<string, unknown>>,
    extraInputs?: Record<string, unknown>,
  ): WorkflowApprovalContextRecord {
    const platform = this.requirePlatform();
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
    const allowedInputOverrideKeys = Object.keys(run.snapshot.definition.inputSchema?.fields ?? {});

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
    if (this.activeRuns.has(runId)) this.cancelledRuns.add(runId);
    const stages = { ...run.stages };
    const now = new Date().toISOString();
    const cancelPromises: Promise<unknown>[] = [];
    for (const [nodeId, st] of Object.entries(stages)) {
      if (st.taskRunId && st.status === 'running') {
        cancelPromises.push(this.deps.cancelTask(st.taskRunId).catch(() => null));
      }
      if (st.childWorkflowRunId && st.status === 'running') {
        cancelPromises.push(this.cancelWorkflowRun(st.childWorkflowRunId, tenantId).catch(() => null));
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
    await Promise.all(cancelPromises);
    const updated = this.deps.stateStore.updateWorkflowRun(runId, {
      status: 'cancelled',
      stages,
      errorCode: 'workflow_cancelled',
      errorMessage: 'Workflow run cancelled by caller.',
    });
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
    const run = this.getWorkflowRun(runId, options.tenantId);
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
    if (decision.inputOverrides && typeof decision.inputOverrides === 'object' && !Array.isArray(decision.inputOverrides)) {
      const declaredFields = run.snapshot.definition.inputSchema?.fields ?? {};
      for (const [k, v] of Object.entries(decision.inputOverrides)) {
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
      const opts = this.runOptionsByRunId.get(runId) ?? {};
      this.launchWorkflowRun(runId, opts);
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

    const opts = this.runOptionsByRunId.get(runId) ?? {};
    this.launchWorkflowRun(runId, opts);
    return this.deps.stateStore.getWorkflowRun(runId);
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
        } else if (latest.status === 'awaiting_approval') {
          this.cancelledRuns.delete(runId);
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
        batch.map((node) => this.executeSingleStage(run!, node, options)),
      );

      // Re-read and merge batch stage results cleanly
      const latestRun = this.deps.stateStore.getWorkflowRun(runId);
      if (!latestRun || this.cancelledRuns.has(runId) || latestRun.status === 'cancelled') return;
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

  private async executeSingleStage(
    run: PersistedWorkflowRunRecord,
    node: WorkflowNodeDefinitionRecord,
    options: WorkflowRunStartOptions,
  ): Promise<{
    nodeId: string;
    stageState: WorkflowStageExecutionStateRecord;
    updatedSnapshot?: PersistedWorkflowRunSnapshotRecord;
    reworkResetNodeIds?: string[];
    reworkFeedback?: import('./workflow-platform-hook.js').WorkflowStageReworkFeedbackRecord;
  }> {
    const platform = this.requirePlatform();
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
        const approvalContext = this.buildWorkflowApprovalContext(run, node, stageState, upstreamOutputs);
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
        const approvalContext = this.buildWorkflowApprovalContext(run, node, stageState, upstreamOutputs, {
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
      const childRun = await this.startWorkflowRun(node.subworkflowId, {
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
      const completedChild = await this.waitForWorkflowRun(childRun.runId, node.timeoutSeconds ?? 60, run.tenantId ?? undefined);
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
    const platform = this.requirePlatform();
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

    const platform = this.requirePlatform();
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
        const res = await pollUntilTerminal(initialRes, stageTimeoutSec);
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
      const res = await pollUntilTerminal(initialRes, stageTimeoutSec);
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

  // ============================================================================
  // P15.4 — First-Class Artifact Management, Transfer & Lineage
  // ============================================================================

  public registerWorkflowArtifact(
    artifact: Omit<PersistedWorkflowArtifactRecord, 'schemaVersion' | 'createdAt'> & { createdAt?: string },
  ): PersistedWorkflowArtifactRecord {
    this.requirePlatform();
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
    if (!this.getWorkflowRun(runId, tenantId)) return [];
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
    const platform = this.requirePlatform();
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
    const platform = this.requirePlatform();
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
    const platform = this.requirePlatform();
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
    return this.requirePlatform().evaluateQualityGate(input);
  }

  // ============================================================================
  // P21 — Portable Workflow Bundles (Export, Quarantine Inspect, Install, Uninstall)
  // ============================================================================

  public exportWorkflowBundle(
    workflowId: string,
    version?: string,
    options?: {
      tenantId?: string;
      sanitize?: WorkflowBundleSanitizeOptionsRecord;
      includeCustomTools?: boolean;
    },
  ): WorkflowBundleBuildOutcome {
    const platform = this.requirePlatform();
    const versions = this.listWorkflowVersions(workflowId, options?.tenantId);
    const targetRec = version
      ? versions.find((v) => v.version === version)
      : versions.find((v) => v.active) ?? versions[versions.length - 1];
    if (!targetRec) {
      throw new PolicyViolationError(
        'workflow_version_not_found',
        `Workflow '${workflowId}'${version ? `@${version}` : ''} not found.`,
      );
    }

    const tools: Array<{
      name: string;
      runtime: 'bash' | 'python' | 'node';
      description?: string;
      timeoutSeconds?: number;
      content: string;
    }> = [];

    if (options?.includeCustomTools !== false) {
      const registry = new CustomToolRegistry(this.deps.customToolsDir);
      const referencedNames = new Set<string>();
      const def = targetRec.definition as unknown as {
        runtimeDependencies?: { customTools?: Array<{ name: string }> };
        nodes?: Array<{
          toolName?: string;
          toolArgs?: Record<string, unknown>;
          runtimeDependencies?: { customTools?: Array<{ name: string }> };
        }>;
      };
      for (const ct of def.runtimeDependencies?.customTools ?? []) referencedNames.add(ct.name);
      for (const n of def.nodes ?? []) {
        if (n.toolName === 'custom_tool_run' && typeof n.toolArgs?.['name'] === 'string') {
          referencedNames.add(String(n.toolArgs['name']));
        }
        for (const ct of n.runtimeDependencies?.customTools ?? []) referencedNames.add(ct.name);
      }
      for (const toolName of referencedNames) {
        try {
          const loaded = registry.getTool(toolName);
          if (loaded) {
            tools.push({
              name: loaded.name,
              runtime: loaded.runtime,
              description: loaded.description,
              timeoutSeconds: loaded.timeout_seconds,
              content: loaded.code,
            });
          }
        } catch {
          // Skip invalid/unreadable custom tool name
        }
      }
    }

    return platform.buildWorkflowBundle({
      version: targetRec.version,
      definition: targetRec.definition,
      tools,
      sanitize: options?.sanitize,
    });
  }

  public async inspectWorkflowBundle(
    bundle: WorkflowBundleArchiveRecord,
    options?: { resolvePlacement?: boolean },
  ): Promise<WorkflowBundleInspectionOutcome & { placement?: WorkflowPlacementResolutionRecord }> {
    const platform = this.requirePlatform();
    const inspection = platform.inspectWorkflowBundle(bundle);
    if (!inspection.ok || !options?.resolvePlacement) {
      return inspection;
    }
    const wfFile = bundle.files.find((f) => f.path === bundle.manifest.workflowFile);
    if (!wfFile) return inspection;
    try {
      const parsed = JSON.parse(wfFile.content);
      const valRes = await this.validateWorkflowDefinition(parsed, { resolvePlacement: true });
      return {
        ...inspection,
        ...(valRes.placement ? { placement: valRes.placement } : {}),
      };
    } catch {
      return inspection;
    }
  }

  public async installWorkflowBundle(
    bundle: WorkflowBundleArchiveRecord,
    options?: {
      dryRun?: boolean;
      installTools?: boolean;
      overwriteTools?: boolean;
      allowToolInstall?: boolean;
      conflictPolicy?: 'fail' | 'rename_id' | 'bump_version' | 'skip';
      overrideWorkflowId?: string;
      overrideVersion?: string;
      /** P24.2: Optional explicit opt-in to sync installed custom tools to federated nodes. */
      syncToNodes?: string[] | 'all_online';
      tenantId?: string | null;
      actor?: string;
    },
  ): Promise<{
    ok: boolean;
    dryRun: boolean;
    inspection: WorkflowBundleInspectionOutcome;
    placement?: WorkflowPlacementResolutionRecord;
    installedTools: string[];
    skippedTools: string[];
    toolSync?: WorkflowToolSyncResult;
    version?: PersistedWorkflowVersionRecord;
    skipped?: boolean;
    issues: Array<{ code: string; path: string; message: string }>;
  }> {
    const inspected = await this.inspectWorkflowBundle(bundle, { resolvePlacement: true });
    if (!inspected.ok || !inspected.manifest) {
      return {
        ok: false,
        dryRun: options?.dryRun === true,
        inspection: inspected,
        placement: inspected.placement,
        installedTools: [],
        skippedTools: [],
        issues: inspected.issues,
      };
    }

    if (
      options?.allowToolInstall === false &&
      inspected.bundledTools.length > 0 &&
      (options?.installTools !== false || options?.overwriteTools === true)
    ) {
      throw new PolicyViolationError(
        'platform_operator_required',
        'Installing or overwriting host-global bundled custom tools requires platform operator privileges (pass install_tools=false to import only the workflow definition).',
      );
    }

    if (options?.dryRun) {
      return {
        ok: true,
        dryRun: true,
        inspection: inspected,
        placement: inspected.placement,
        installedTools: [],
        skippedTools: [],
        issues: [],
      };
    }

    const wfFile = bundle.files.find((f) => f.path === inspected.manifest!.workflowFile);
    if (!wfFile) {
      return {
        ok: false,
        dryRun: false,
        inspection: inspected,
        installedTools: [],
        skippedTools: [],
        issues: [{ code: 'missing_workflow_file', path: 'workflowFile', message: 'Workflow file missing in bundle.' }],
      };
    }

    const parsedDef = JSON.parse(wfFile.content) as Record<string, unknown>;
    let targetWorkflowId = options?.overrideWorkflowId?.trim() || inspected.manifest.workflowId;
    let targetVersion = options?.overrideVersion?.trim() || inspected.manifest.version;
    const conflictPolicy = options?.conflictPolicy ?? 'fail';

    const existing = this.getWorkflowVersion(targetWorkflowId, targetVersion, options?.tenantId ?? undefined);
    if (existing) {
      if (conflictPolicy === 'skip') {
        return {
          ok: true,
          dryRun: false,
          inspection: inspected,
          placement: inspected.placement,
          installedTools: [],
          skippedTools: [],
          version: existing,
          skipped: true,
          issues: [],
        };
      }
      if (conflictPolicy === 'rename_id') {
        const suffix = Date.now().toString(36).slice(-4);
        const safeBase = targetWorkflowId
          .toLowerCase()
          .replace(/[^a-z0-9._:-]+/g, '-')
          .replace(/^[^a-z]+/, 'wf-')
          .slice(0, 48);
        let candidate = `${safeBase}-imported-${suffix}`;
        let attempt = 1;
        while (this.getWorkflowVersion(candidate, targetVersion, options?.tenantId ?? undefined) && attempt < 50) {
          candidate = `${safeBase.slice(0, 44)}-imported-${suffix}-${attempt++}`;
        }
        targetWorkflowId = candidate;
      } else if (conflictPolicy === 'bump_version') {
        const parts = targetVersion.split('.').map((n) => Number.parseInt(n, 10));
        if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
          let patch = (parts[2] ?? 0) + 1;
          let candidate = `${parts[0]}.${parts[1]}.${patch}`;
          for (let tries = 0; tries < 200 && this.getWorkflowVersion(targetWorkflowId, candidate, options?.tenantId ?? undefined); tries++) {
            patch += 1;
            candidate = `${parts[0]}.${parts[1]}.${patch}`;
          }
          targetVersion = candidate;
        } else {
          targetVersion = `${targetVersion}-imported-${Date.now().toString(36).slice(-4)}`;
        }
      } else {
        throw new PolicyViolationError(
          'workflow_version_conflict',
          `Workflow '${targetWorkflowId}@${targetVersion}' already exists (specify conflictPolicy: rename_id | bump_version | skip).`,
        );
      }
    }

    // Create/validate the workflow draft BEFORE mutating host-global customToolsDir
    // so invalid override IDs/versions never leave orphaned scripts on disk.
    const draft = this.createWorkflowDraft(
      { ...parsedDef, workflowId: targetWorkflowId },
      targetVersion,
      {
        tenantId: options?.tenantId ?? null,
        actor: options?.actor ?? 'bundle_installer',
      },
    );

    const installedTools: string[] = [];
    const skippedTools: string[] = [];
    if (options?.installTools !== false && inspected.bundledTools.length > 0) {
      const registry = new CustomToolRegistry(this.deps.customToolsDir);
      for (const tool of inspected.bundledTools) {
        const alreadyExists = registry.getTool(tool.name) !== null;
        if (alreadyExists && !options?.overwriteTools) {
          skippedTools.push(tool.name);
          continue;
        }
        await registry.createTool({
          name: tool.name,
          description: `Bundled tool from ${targetWorkflowId}@${targetVersion}`,
          runtime: tool.runtime,
          code: tool.codePreview,
          overwrite: true,
        });
        installedTools.push(tool.name);
      }
    }

    let toolSync: WorkflowToolSyncResult | undefined;
    if (
      options?.syncToNodes &&
      options?.installTools !== false &&
      inspected.bundledTools.length > 0
    ) {
      toolSync = await this.syncWorkflowToolsToNodes(targetWorkflowId, {
        version: targetVersion,
        ...(Array.isArray(options.syncToNodes) ? { targetNodes: options.syncToNodes } : {}),
        overwrite: options.overwriteTools === true,
        allowToolSync: options.allowToolInstall,
        tenantId: options.tenantId ?? undefined,
        actor: options.actor ?? 'bundle_installer',
      });
    }

    return {
      ok: true,
      dryRun: false,
      inspection: inspected,
      placement: inspected.placement,
      installedTools,
      skippedTools,
      ...(toolSync ? { toolSync } : {}),
      version: draft,
      issues: [],
    };
  }

  // ============================================================================
  // P24.2 & P24.3 — Fleet Readiness Matrix, Hub -> Node sync-tools, Node -> Hub pull-tool
  // ============================================================================

  public async getWorkflowFleetReadiness(
    workflowId: string,
    options: {
      version?: string;
      tenantId?: string;
      placementCandidates?: readonly NodeCapabilityMatchCandidateV1[];
      nodePoolsByNodeId?: Readonly<Record<string, readonly string[]>>;
      nowMs?: number;
    } = {},
  ): Promise<WorkflowFleetReadinessReport> {
    const platform = this.requirePlatform();
    const record = this.resolveTargetWorkflowVersion(workflowId, options.version, options.tenantId);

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

    const placement = platform.resolvePlacement({
      definition: record.definition,
      candidates,
      nodePoolsByNodeId,
      stageRoleBindings: this.resolveStageRoleBindings(record.definition),
      nowMs: options.nowMs,
    });

    const referencedCustomTools = this.extractReferencedCustomTools(record.definition);
    const localAvailableToolSet = new Set(
      referencedCustomTools.filter((t) => t.localAvailable).map((t) => t.name),
    );
    const totalStages = placement.stages.length;
    const localNodeId = this.deps.nodeFederation.localNodeId;

    const nodes: WorkflowNodeFleetReadinessEntry[] = candidates.map((cand) => {
      const eligibleStages: string[] = [];
      const blockedStages: string[] = [];
      const missingCustomTools = new Set<string>();
      const mismatchedCustomTools = new Set<string>();
      const missingBinaries = new Set<string>();
      const missingRoles = new Set<string>();
      const workerIssuesMap = new Map<string, { worker: string; state: string; hint: string }>();
      const missingPythonEnvs = new Set<string>();
      const incompatibleConstraints = new Set<string>();
      const backendSummaryHints = new Set<string>();
      let missingFonts = false;
      let missingInternetEgress = false;
      let nodeOffline = !cand.snapshot || Boolean(cand.unavailableReasonCode);

      for (const stage of placement.stages) {
        if (stage.eligibleNodeIds.includes(cand.nodeId)) {
          eligibleStages.push(stage.nodeId);
        } else {
          blockedStages.push(stage.nodeId);
        }
        const diff = stage.dependencyDiff?.[cand.nodeId];
        if (diff) {
          if (diff.status === 'node_offline') {
            nodeOffline = true;
            continue;
          }
          for (const t of diff.missingCustomTools) missingCustomTools.add(t);
          for (const t of diff.mismatchedCustomTools) mismatchedCustomTools.add(t);
          for (const b of diff.missingBinaries) missingBinaries.add(b);
          for (const r of diff.missingRoles ?? []) missingRoles.add(r);
          for (const wi of diff.workerIssues ?? []) {
            if (!workerIssuesMap.has(wi.worker)) workerIssuesMap.set(wi.worker, wi);
          }
          for (const p of diff.missingPythonEnvs) missingPythonEnvs.add(p);
          for (const ic of diff.incompatibleConstraints ?? []) incompatibleConstraints.add(ic);
          if (diff.missingFonts) missingFonts = true;
          if (diff.missingInternetEgress) missingInternetEgress = true;
          if (diff.backendSummaryHint) backendSummaryHints.add(diff.backendSummaryHint);
        }
      }

      const missingCtList = nodeOffline ? [] : [...missingCustomTools].sort();
      const mismatchedCtList = nodeOffline ? [] : [...mismatchedCustomTools].sort();
      const syncableTools = nodeOffline || cand.nodeId === localNodeId
        ? []
        : [...new Set([...missingCtList, ...mismatchedCtList])]
            .filter((name) => localAvailableToolSet.has(name))
            .sort();

      const suggestedActions: string[] = [];
      if (nodeOffline) {
        suggestedActions.push(
          `node ${cand.nodeId} is offline or unreachable (${cand.unavailableReasonCode ?? 'snapshot_unavailable'}); verify connectivity and kdk serve health`,
        );
      } else {
        if (syncableTools.length > 0) {
          suggestedActions.push(`sync-tools to ${cand.nodeId}: ${syncableTools.join(', ')}`);
        }
        if (missingRoles.size > 0) {
          suggestedActions.push(`enable/bind ready roles on ${cand.nodeId}: ${[...missingRoles].sort().join(', ')}`);
        }
        for (const wi of [...workerIssuesMap.values()].sort((a, b) => a.worker.localeCompare(b.worker))) {
          suggestedActions.push(`fix worker '${wi.worker}' on ${cand.nodeId} (${wi.state}): ${wi.hint}`);
        }
        if (missingBinaries.size > 0) {
          suggestedActions.push(`install binaries on ${cand.nodeId}: ${[...missingBinaries].sort().join(', ')}`);
        }
        if (missingFonts) {
          suggestedActions.push(`install CJK fonts on ${cand.nodeId}`);
        }
        if (incompatibleConstraints.size > 0) {
          suggestedActions.push(`incompatible constraints on ${cand.nodeId}: ${[...incompatibleConstraints].sort().join(', ')}`);
        }
        if (backendSummaryHints.size > 0) {
          suggestedActions.push('replace legacy backend.summary.health == "ready" with backend.summary.active_health or role readiness');
        }
      }

      return {
        nodeId: cand.nodeId,
        isLocal: cand.nodeId === localNodeId,
        online: !nodeOffline,
        eligibleStages,
        blockedStages,
        readyStageCount: eligibleStages.length,
        totalStages,
        missingCustomTools: missingCtList,
        mismatchedCustomTools: mismatchedCtList,
        missingBinaries: [...missingBinaries].sort(),
        missingRoles: [...missingRoles].sort(),
        ...(workerIssuesMap.size > 0
          ? { workerIssues: [...workerIssuesMap.values()].sort((a, b) => a.worker.localeCompare(b.worker)) }
          : {}),
        missingPythonEnvs: [...missingPythonEnvs].sort(),
        missingFonts,
        missingInternetEgress,
        backendSummaryHints: [...backendSummaryHints],
        syncableTools,
        suggestedActions,
      };
    });

    const uncoveredStages = placement.stages
      .filter((s) => s.eligibleNodeIds.length === 0)
      .map((s) => s.nodeId);

    const advisoryProposals = buildFleetReadinessAdvisoryProposals({
      workflowId: record.workflowId,
      version: record.version,
      evaluatedAt: placement.evaluatedAt,
      nodes,
    });

    return {
      workflowId: record.workflowId,
      version: record.version,
      state: record.state,
      evaluatedAt: placement.evaluatedAt,
      placement,
      referencedCustomTools,
      nodes,
      advisoryProposals,
      fleetSummary: {
        totalNodes: nodes.length,
        fullyReadyNodes: nodes.filter((n) => n.totalStages > 0 && n.readyStageCount === n.totalStages).length,
        partiallyReadyNodes: nodes.filter((n) => n.readyStageCount > 0 && n.readyStageCount < n.totalStages).length,
        nodesNeedingToolSync: nodes.filter((n) => n.syncableTools.length > 0).length,
        allStagesCoveredByFleet: uncoveredStages.length === 0 && totalStages > 0,
        uncoveredStages,
      },
    };
  }

  /**
   * P28.4 — Guarded executor for Fleet Readiness Advisory Proposals.
   * Strictly permits ONLY SHA-256-verified P24 `sync_workflow_tools` execution
   * (with post-sync capability snapshot refresh); fails closed on any attempt
   * to remotely mutate Role permissions, credentials, or run shell_exec installs.
   */
  public hasPlatform(): boolean {
    return Boolean(this.deps.workflowPlatform);
  }

  public async executeFleetReadinessProposal(
    proposal: FleetReadinessAdvisoryProposalV1,
    options: {
      dryRun?: boolean;
      tenantId?: string | null;
      auditContext?: Partial<TaskAuditContext>;
    } = {},
  ) {
    if (
      proposal.action.kind !== 'sync_workflow_tools' ||
      proposal.risk.advisoryOnly ||
      !proposal.risk.autoExecutableViaP24
    ) {
      throw new PolicyViolationError(
        'advisory_only_remediation_blocked',
        `Fleet readiness proposal '${proposal.id}' (${proposal.action.kind}) is strictly advisory-only; remote role mutation or shell_exec dependency installation is prohibited.`,
      );
    }
    return this.syncWorkflowToolsToNodes(proposal.source.workflowId, {
      version: proposal.source.version,
      targetNodes: [proposal.action.targetNodeId],
      toolNames: proposal.action.tools,
      dryRun: options.dryRun ?? false,
      refreshCapabilities: true,
      tenantId: options.tenantId ?? undefined,
    });
  }

  public async syncWorkflowToolsToNodes(
    workflowId: string,
    options: {
      version?: string;
      targetNodes?: string[];
      toolNames?: string[];
      overwrite?: boolean;
      dryRun?: boolean;
      refreshCapabilities?: boolean;
      allowToolSync?: boolean;
      tenantId?: string;
      actor?: string;
      placementCandidates?: readonly NodeCapabilityMatchCandidateV1[];
      nodePoolsByNodeId?: Readonly<Record<string, readonly string[]>>;
    } = {},
  ): Promise<WorkflowToolSyncResult> {
    if (options.allowToolSync === false) {
      throw new PolicyViolationError(
        'platform_operator_required',
        'Synchronizing custom workflow tools to federated nodes requires platform operator privileges.',
      );
    }

    const record = this.resolveTargetWorkflowVersion(workflowId, options.version, options.tenantId);
    const referenced = this.extractReferencedCustomTools(record.definition);
    const requestedToolFilter =
      Array.isArray(options.toolNames) && options.toolNames.length > 0
        ? new Set(options.toolNames.map((t) => t.trim().toLowerCase()))
        : null;
    const candidateToolNames = requestedToolFilter
      ? [...requestedToolFilter].sort()
      : referenced.map((r) => r.name);

    const registry = new CustomToolRegistry(this.deps.customToolsDir);
    const localTools: Array<{
      name: string;
      description: string;
      runtime: CustomToolRuntime;
      timeout_seconds: number;
      input_schema?: Record<string, unknown>;
      code: string;
      sha256: string;
    }> = [];
    const missingLocalTools: string[] = [];

    for (const toolName of candidateToolNames) {
      const loaded = registry.getTool(toolName);
      if (!loaded) {
        missingLocalTools.push(toolName);
        continue;
      }
      assertSafeShellCommand(loaded.code);
      if (redactSensitiveText(loaded.code) !== loaded.code) {
        throw new PolicyViolationError(
          'secret_detected_in_custom_tool',
          `Refusing to sync custom tool '${loaded.name}': potential secret material detected in tool source`,
        );
      }
      const sha256 = computeCustomToolSha256(Buffer.from(loaded.code, 'utf8'));
      localTools.push({
        name: loaded.name,
        description: loaded.description,
        runtime: loaded.runtime,
        timeout_seconds: loaded.timeout_seconds,
        ...(loaded.input_schema ? { input_schema: loaded.input_schema } : {}),
        code: loaded.code,
        sha256,
      });
    }

    let candidates: readonly NodeCapabilityMatchCandidateV1[];
    if (options.placementCandidates) {
      candidates = options.placementCandidates;
    } else {
      const live = await this.deps.collectPlacementCandidates();
      candidates = live.candidates;
    }
    const snapshotByNodeId = new Map(candidates.map((c) => [c.nodeId, c.snapshot]));
    const localNodeId = this.deps.nodeFederation.localNodeId;
    const configuredNodes = this.deps.nodeFederation.listNodes();
    const configuredById = new Map(configuredNodes.map((n) => [n.id, n]));

    let resolvedTargetNodes: string[];
    if (Array.isArray(options.targetNodes) && options.targetNodes.length > 0) {
      resolvedTargetNodes = [...new Set(options.targetNodes.map((n) => n.trim()).filter((n) => n && n !== localNodeId))];
    } else if (options.placementCandidates) {
      resolvedTargetNodes = candidates.map((c) => c.nodeId).filter((id) => id !== localNodeId);
    } else {
      resolvedTargetNodes = configuredNodes.filter((n) => n.enabled && n.id !== localNodeId).map((n) => n.id);
    }

    const dryRun = options.dryRun === true;
    const overwrite = options.overwrite !== false;
    const actions: WorkflowToolSyncNodeAction[] = [];
    const nodesToRefresh = new Set<string>();
    const syncedToolSet = new Set<string>();
    const workspace = this.deps.defaultWorkspace();

    for (const nodeId of resolvedTargetNodes) {
      const cfgNode = configuredById.get(nodeId);
      const isOfflineNode = !options.placementCandidates && cfgNode && !cfgNode.enabled;
      const snap = snapshotByNodeId.get(nodeId);
      const snapCaps =
        snap && typeof snap === 'object' && Array.isArray((snap as { capabilities?: unknown }).capabilities)
          ? ((snap as { capabilities: Array<{ key?: unknown; value?: unknown }> }).capabilities)
          : [];

      for (const tool of localTools) {
        const slug = tool.name.toLowerCase();
        const availFact = snapCaps.find((f) => f.key === `tool.custom.${slug}.available`);
        const shaFact = snapCaps.find((f) => f.key === `tool.custom.${slug}.sha256`);
        const remoteExists = availFact?.value === true;
        const remoteSha256 = typeof shaFact?.value === 'string' ? shaFact.value : null;

        if (isOfflineNode) {
          actions.push({
            nodeId,
            toolName: tool.name,
            runtime: tool.runtime,
            localSha256: tool.sha256,
            remoteSha256,
            action: 'skipped_offline',
          });
          continue;
        }

        if (remoteExists && remoteSha256 === tool.sha256) {
          actions.push({
            nodeId,
            toolName: tool.name,
            runtime: tool.runtime,
            localSha256: tool.sha256,
            remoteSha256,
            action: 'skipped_up_to_date',
          });
          continue;
        }

        if (remoteExists && !overwrite) {
          actions.push({
            nodeId,
            toolName: tool.name,
            runtime: tool.runtime,
            localSha256: tool.sha256,
            remoteSha256,
            action: 'skipped_overwrite_disabled',
          });
          continue;
        }

        if (dryRun) {
          actions.push({
            nodeId,
            toolName: tool.name,
            runtime: tool.runtime,
            localSha256: tool.sha256,
            remoteSha256,
            action: remoteExists ? 'planned_update' : 'planned_create',
          });
          continue;
        }

        try {
          const res = await this.deps.dispatchTask(
            {
              role: 'general/tool_runner',
              target_node: nodeId,
              task: `Sync custom workflow tool '${tool.name}' (${record.workflowId}@${record.version}) to '${nodeId}'`,
              wait_seconds: 60,
              inputs: {
                tool: 'custom_tool_create',
                tool_args: {
                  name: tool.name,
                  description: tool.description,
                  runtime: tool.runtime,
                  code: tool.code,
                  timeout_seconds: tool.timeout_seconds,
                  ...(tool.input_schema ? { input_schema: tool.input_schema } : {}),
                  overwrite: true,
                },
              },
            },
            {
              auditContext: {
                workflowId: record.workflowId,
                initiator: 'system',
                initiatorId: options.actor ?? 'workflow_tool_sync',
                tenantId: options.tenantId ?? record.tenantId ?? null,
                ...((options.tenantId ?? record.tenantId ?? null) === null ? { platformOperator: true } : {}),
              },
            },
          );

          if (res.status === 'succeeded') {
            actions.push({
              nodeId,
              toolName: tool.name,
              runtime: tool.runtime,
              localSha256: tool.sha256,
              remoteSha256,
              action: remoteExists ? 'updated' : 'created',
              taskRunId: res.run_id,
            });
            nodesToRefresh.add(nodeId);
            syncedToolSet.add(tool.name);
          } else {
            actions.push({
              nodeId,
              toolName: tool.name,
              runtime: tool.runtime,
              localSha256: tool.sha256,
              remoteSha256,
              action: 'failed',
              taskRunId: res.run_id,
              error: res.error?.message ?? res.summary ?? `Remote sync status: ${res.status}`,
            });
          }
        } catch (err) {
          actions.push({
            nodeId,
            toolName: tool.name,
            runtime: tool.runtime,
            localSha256: tool.sha256,
            remoteSha256,
            action: 'failed',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    const refreshedNodes: string[] = [];
    if (!dryRun && options.refreshCapabilities !== false && nodesToRefresh.size > 0) {
      for (const nodeId of nodesToRefresh) {
        if (!configuredById.has(nodeId)) continue;
        try {
          await this.deps.nodeFederation.probeNode(nodeId, { forceRefresh: true });
          refreshedNodes.push(nodeId);
        } catch {
          // Non-fatal: capability snapshot will refresh on next probe cycle
        }
      }
    }

    const summary = {
      planned: actions.filter((a) => a.action === 'planned_create' || a.action === 'planned_update').length,
      created: actions.filter((a) => a.action === 'created').length,
      updated: actions.filter((a) => a.action === 'updated').length,
      skipped: actions.filter((a) => a.action.startsWith('skipped_')).length,
      failed: actions.filter((a) => a.action === 'failed').length,
    };

    if (!dryRun && (summary.created > 0 || summary.updated > 0)) {
      this.deps.stateStore.appendWorkflowCatalogEvent({
        workflowId: record.workflowId,
        version: record.version,
        action: 'tools_synced',
        fromState: record.state,
        toState: record.state,
        actor: options.actor ?? 'workflow_tool_sync',
        reason: `Synced [${[...syncedToolSet].join(', ')}] to [${[...nodesToRefresh].join(', ')}]`,
        recordedAt: new Date().toISOString(),
      });
    }

    return {
      ok: summary.failed === 0 && missingLocalTools.length === 0,
      dryRun,
      workflowId: record.workflowId,
      version: record.version,
      targetNodes: resolvedTargetNodes,
      syncedTools: [...syncedToolSet].sort(),
      missingLocalTools,
      refreshedNodes,
      actions,
      summary,
    };
  }

  public async pullCustomToolFromNode(input: {
    sourceNodeId: string;
    toolName: string;
    overwriteLocal?: boolean;
    dryRun?: boolean;
    attachToWorkflow?: {
      workflowId: string;
      baseVersion?: string;
      nextVersion?: string;
      pinSha256?: boolean;
      publish?: boolean;
      allowBreakingUpgrade?: boolean;
    };
    allowToolPull?: boolean;
    tenantId?: string;
    actor?: string;
    placementCandidates?: readonly NodeCapabilityMatchCandidateV1[];
    nodePoolsByNodeId?: Readonly<Record<string, readonly string[]>>;
  }): Promise<WorkflowToolPullResult> {
    if (input.allowToolPull === false) {
      throw new PolicyViolationError(
        'platform_operator_required',
        'Pulling custom tools from federated nodes onto the Hub requires platform operator privileges.',
      );
    }

    const sourceNodeId = input.sourceNodeId.trim();
    if (!sourceNodeId) {
      throw new PolicyViolationError('invalid_request', 'sourceNodeId is required');
    }
    if (sourceNodeId === this.deps.nodeFederation.localNodeId) {
      throw new PolicyViolationError(
        'cannot_pull_from_local_node',
        `Cannot pull custom tool from local Hub node '${sourceNodeId}'`,
      );
    }

    const registry = new CustomToolRegistry(this.deps.customToolsDir);
    const cleanName = registry.assertValidName(input.toolName);
    const workspace = this.deps.defaultWorkspace();

    const res = await this.deps.dispatchTask(
      {
        role: 'general/tool_runner',
        target_node: sourceNodeId,
        task: `Fetch custom tool '${cleanName}' from federated node '${sourceNodeId}'`,
        wait_seconds: 60,
        inputs: {
          tool: 'custom_tool_get',
          tool_args: { name: cleanName },
        },
      },
      {
        auditContext: {
          workflowId: input.attachToWorkflow?.workflowId,
          initiator: 'system',
          initiatorId: input.actor ?? 'workflow_tool_pull',
          tenantId: input.tenantId ?? null,
          ...((input.tenantId ?? null) === null ? { platformOperator: true } : {}),
        },
      },
    );

    if (res.status !== 'succeeded') {
      throw new PolicyViolationError(
        'remote_tool_pull_failed',
        `Failed to fetch custom tool '${cleanName}' from '${sourceNodeId}': ${res.error?.message ?? res.summary ?? res.status}`,
      );
    }

    const stats =
      res.result && typeof res.result['stats'] === 'object' && res.result['stats'] !== null
        ? (res.result['stats'] as Record<string, unknown>)
        : res.result;
    const remoteTool =
      stats && typeof stats['tool'] === 'object' && stats['tool'] !== null
        ? (stats['tool'] as Record<string, unknown>)
        : null;
    if (!remoteTool || typeof remoteTool['code'] !== 'string' || typeof remoteTool['runtime'] !== 'string') {
      throw new PolicyViolationError(
        'remote_tool_not_found',
        `Remote node '${sourceNodeId}' did not return valid source for custom tool '${cleanName}'`,
      );
    }

    const runtime = remoteTool['runtime'].trim().toLowerCase() as CustomToolRuntime;
    if (!['node', 'python', 'bash'].includes(runtime)) {
      throw new PolicyViolationError('invalid_request', `Unsupported remote tool runtime '${runtime}'`);
    }
    const code = remoteTool['code'];
    const description =
      typeof remoteTool['description'] === 'string' && remoteTool['description'].trim()
        ? remoteTool['description'].trim()
        : `Pulled from node '${sourceNodeId}'`;
    const timeoutSeconds =
      typeof remoteTool['timeout_seconds'] === 'number' && Number.isFinite(remoteTool['timeout_seconds'])
        ? remoteTool['timeout_seconds']
        : 60;
    const inputSchema =
      remoteTool['input_schema'] &&
      typeof remoteTool['input_schema'] === 'object' &&
      !Array.isArray(remoteTool['input_schema'])
        ? (remoteTool['input_schema'] as Record<string, unknown>)
        : undefined;

    assertSafeShellCommand(code);
    if (redactSensitiveText(code) !== code) {
      throw new PolicyViolationError(
        'secret_detected_in_custom_tool',
        `Refusing to pull custom tool '${cleanName}' from '${sourceNodeId}': potential secret material detected in tool source`,
      );
    }

    const computedSha256 = computeCustomToolSha256(Buffer.from(code, 'utf8'));
    if (typeof remoteTool['sha256'] === 'string' && remoteTool['sha256'] !== computedSha256) {
      throw new PolicyViolationError(
        'remote_tool_sha256_mismatch',
        `SHA-256 mismatch for pulled tool '${cleanName}': reported ${remoteTool['sha256']} != computed ${computedSha256}`,
      );
    }

    const existingLocal = registry.getTool(cleanName);
    const localSha256 = existingLocal
      ? computeCustomToolSha256(Buffer.from(existingLocal.code, 'utf8'))
      : null;
    const changeKind: 'new' | 'updated' | 'unchanged' = !localSha256
      ? 'new'
      : localSha256 === computedSha256
        ? 'unchanged'
        : 'updated';

    const dryRun = input.dryRun === true;
    const toolSummary = {
      name: cleanName,
      runtime,
      description,
      timeoutSeconds,
      sha256: computedSha256,
      sizeBytes: Buffer.byteLength(code, 'utf8'),
      codePreview: code.slice(0, 4000),
    };

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        sourceNodeId,
        tool: toolSummary,
        localSha256,
        changeKind,
      };
    }

    if (changeKind === 'updated' && input.overwriteLocal === false) {
      throw new PolicyViolationError(
        'tool_already_exists',
        `Local custom tool '${cleanName}' already exists with different SHA-256 (pass overwriteLocal=true to update)`,
      );
    }

    if (changeKind !== 'unchanged') {
      await registry.createTool({
        name: cleanName,
        description,
        runtime,
        code,
        input_schema: inputSchema,
        timeout_seconds: timeoutSeconds,
        overwrite: true,
      });
    }

    let workflowVersion: PersistedWorkflowVersionRecord | undefined;
    let fleetReadiness: WorkflowFleetReadinessReport | undefined;

    if (input.attachToWorkflow) {
      const attach = input.attachToWorkflow;
      const baseRec = this.resolveTargetWorkflowVersion(attach.workflowId, attach.baseVersion, input.tenantId);
      const clonedDef = JSON.parse(JSON.stringify(baseRec.definition)) as WorkflowDefinitionRecord;
      const pinSha256 = attach.pinSha256 !== false;
      const depEntry = {
        name: cleanName,
        runtime,
        ...(pinSha256 ? { sha256: computedSha256 } : {}),
      };

      let updatedOnStage = false;
      for (const node of clonedDef.nodes) {
        const matchesToolRun =
          node.toolName === 'custom_tool_run' &&
          typeof node.toolArgs?.['name'] === 'string' &&
          node.toolArgs['name'].trim().toLowerCase() === cleanName;
        const stageList = node.runtimeDependencies?.customTools;
        const idx = stageList ? stageList.findIndex((ct) => ct.name.toLowerCase() === cleanName) : -1;
        if (idx >= 0 && stageList) {
          stageList[idx] = { ...stageList[idx], ...depEntry };
          updatedOnStage = true;
        } else if (matchesToolRun) {
          if (!node.runtimeDependencies) {
            node.runtimeDependencies = { schemaVersion: 1, customTools: [depEntry] };
          } else {
            node.runtimeDependencies.customTools = [...(node.runtimeDependencies.customTools ?? []), depEntry];
          }
          updatedOnStage = true;
        }
      }

      const wfList = clonedDef.runtimeDependencies?.customTools;
      const wfIdx = wfList ? wfList.findIndex((ct) => ct.name.toLowerCase() === cleanName) : -1;
      if (wfIdx >= 0 && wfList) {
        wfList[wfIdx] = { ...wfList[wfIdx], ...depEntry };
      } else if (!updatedOnStage) {
        if (!clonedDef.runtimeDependencies) {
          clonedDef.runtimeDependencies = { schemaVersion: 1, customTools: [depEntry] };
        } else {
          clonedDef.runtimeDependencies.customTools = [...(clonedDef.runtimeDependencies.customTools ?? []), depEntry];
        }
      }

      let nextVersion = attach.nextVersion?.trim() || '';
      if (!nextVersion) {
        const parts = baseRec.version.split('.').map((n) => Number.parseInt(n, 10));
        if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
          let patch = (parts[2] ?? 0) + 1;
          let candidate = `${parts[0]}.${parts[1]}.${patch}`;
          for (
            let tries = 0;
            tries < 200 && this.getWorkflowVersion(attach.workflowId, candidate, input.tenantId);
            tries++
          ) {
            patch += 1;
            candidate = `${parts[0]}.${parts[1]}.${patch}`;
          }
          nextVersion = candidate;
        } else {
          nextVersion = `${baseRec.version}-tool-${Date.now().toString(36).slice(-4)}`;
        }
      }

      const actor = input.actor ?? 'workflow_tool_pull';
      workflowVersion = this.createWorkflowDraft(clonedDef, nextVersion, {
        tenantId: input.tenantId ?? baseRec.tenantId ?? null,
        actor,
      });

      if (attach.publish === true) {
        const valRes = this.validateWorkflowVersion(attach.workflowId, nextVersion, {
          tenantId: input.tenantId,
          actor,
        });
        if (!valRes.validation.ok) {
          throw new PolicyViolationError(
            'workflow_validation_failed',
            `Cannot publish promoted workflow '${attach.workflowId}@${nextVersion}': ${valRes.validation.issues.map((i) => i.code).join(', ')}`,
          );
        }
        const pubRes = this.publishWorkflowVersion(attach.workflowId, nextVersion, {
          allowBreakingUpgrade: attach.allowBreakingUpgrade,
          tenantId: input.tenantId,
          actor,
        });
        workflowVersion = pubRes.record;
      }

      this.deps.stateStore.appendWorkflowCatalogEvent({
        workflowId: attach.workflowId,
        version: nextVersion,
        action: 'tool_pulled',
        fromState: baseRec.state,
        toState: workflowVersion.state,
        actor,
        reason: `Pulled custom tool '${cleanName}' (${computedSha256.slice(0, 12)}) from '${sourceNodeId}'`,
        recordedAt: new Date().toISOString(),
      });

      fleetReadiness = await this.getWorkflowFleetReadiness(attach.workflowId, {
        version: nextVersion,
        tenantId: input.tenantId,
        placementCandidates: input.placementCandidates,
        nodePoolsByNodeId: input.nodePoolsByNodeId,
      });
    }

    return {
      ok: true,
      dryRun: false,
      sourceNodeId,
      tool: toolSummary,
      localSha256,
      changeKind,
      ...(workflowVersion ? { workflowVersion } : {}),
      ...(fleetReadiness ? { fleetReadiness } : {}),
    };
  }

  public async uninstallWorkflowBundle(
    workflowId: string,
    version: string,
    options?: {
      purgeTools?: boolean;
      allowPurgeTools?: boolean;
      tenantId?: string;
      actor?: string;
    },
  ): Promise<{
    ok: boolean;
    archivedVersion: PersistedWorkflowVersionRecord;
    removedTools: string[];
  }> {
    if (options?.purgeTools && options?.allowPurgeTools === false) {
      throw new PolicyViolationError(
        'platform_operator_required',
        'Purging host-global bundled custom tools requires platform operator privileges.',
      );
    }
    const existing = this.getWorkflowVersion(workflowId, version, options?.tenantId);
    if (!existing) {
      throw new PolicyViolationError('workflow_version_not_found', `Workflow '${workflowId}@${version}' not found.`);
    }
    const archived = this.archiveWorkflowVersion(workflowId, version, {
      tenantId: options?.tenantId,
      actor: options?.actor ?? 'bundle_uninstaller',
    });

    const removedTools: string[] = [];
    if (options?.purgeTools) {
      const registry = new CustomToolRegistry(this.deps.customToolsDir);
      const def = existing.definition as unknown as {
        nodes?: Array<{ toolName?: string; toolArgs?: Record<string, unknown> }>;
      };
      const names = new Set<string>();
      for (const n of def.nodes ?? []) {
        if (n.toolName === 'custom_tool_run' && typeof n.toolArgs?.['name'] === 'string') {
          names.add(String(n.toolArgs['name']));
        }
      }
      for (const name of names) {
        try {
          if (await registry.deleteTool(name)) removedTools.push(name);
        } catch {
          // non-fatal
        }
      }
    }

    return { ok: true, archivedVersion: archived, removedTools };
  }
}
