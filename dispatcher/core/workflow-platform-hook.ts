/**
 * Core-owned P15 Workflow Platform hook contracts.
 *
 * Shared Core defines these interfaces so KestrelDockDispatcher, StateStore,
 * WebServer, MCP, and CLI never import Pro-only modules directly (enforced by
 * tests/unit/module-boundaries.test.ts). The Pro composition root injects
 * ProWorkflowPlatformEngine via DispatcherOverrides.workflowPlatform.
 */
import type { AgentWorkflowSpec } from './agent-workflow.js';
import type { NodeCapabilityMatchCandidateV1 } from './node-capability-matching.js';
import type { NodeCapabilityRequirementSetV1 } from './node-capability-requirements.js';
import type {
  DecisionTrailAttentionFlag,
  DecisionTrailEntry,
} from './decision-trail.js';
import type { SelectedRoleWorker } from './worker-candidates.js';
import type { PersistedVerificationResultRecord } from './execution-fabric-hook.js';
import type {
  AgentRoutingRequirementsRequest,
  DataPolicy,
  NodeTrustZone,
  PermissionTier,
  WorkerSelectionReason,
} from './types.js';

export type WorkflowPlacementScopeRecord =
  | 'fleet_portable'
  | 'pool_restricted'
  | 'node_restricted';

export type WorkflowPlacementStrategyRecord =
  | 'single_node'
  | 'per_stage'
  | 'multi_node';

export type WorkflowNodeKindRecord =
  | 'agent'
  | 'worker_tool'
  | 'compete'
  | 'team'
  | 'condition'
  | 'quality_gate'
  | 'approval'
  | 'artifact'
  | 'subworkflow';

export interface WorkflowTeamStageConfigRecord {
  teamId: string;
  modeOverride?: 'collaborative' | 'pipeline' | 'debate' | 'supervisor';
  targetNode?: string;
  maxDurationSeconds?: number;
}

export type WorkflowCompeteStrategyRecord = 'first_verified' | 'judge_best' | 'synthesize';

export interface WorkflowCompeteCandidateRecord {
  id: string;
  agentId?: string;
  roleId?: string;
  workerRef?: string;
  personaHint?: string;
  taskPromptOverride?: string;
}

export interface WorkflowCompeteConfigRecord {
  candidates: WorkflowCompeteCandidateRecord[];
  selectionStrategy: WorkflowCompeteStrategyRecord;
  judgeAgentId?: string;
  judgeRoleId?: string;
  rubric?: string[];
  maxConcurrent?: number;
}

export const MAX_WORKFLOW_BLACKBOARD_BYTES = 64 * 1024;

export interface WorkflowBlackboardStateRecord {
  version: number;
  data: Record<string, unknown>;
  updatedAt: string;
  lastWriterStageId?: string | null;
}

export interface WorkflowBlackboardPatchResult {
  ok: boolean;
  code?: 'not_found' | 'cas_conflict' | 'namespace_forbidden' | 'size_limit_exceeded' | 'invalid_patch';
  message?: string;
  blackboard?: WorkflowBlackboardStateRecord;
}

export interface WorkflowStageReworkFeedbackRecord {
  round: number;
  fromGateId: string;
  blockingReasons: string[];
  summary?: string | null;
}

export type WorkflowFailurePolicyRecord = 'stop' | 'continue' | 'fallback';

export type WorkflowLifecycleStateRecord =
  | 'draft'
  | 'validated'
  | 'published'
  | 'deprecated'
  | 'archived';

export type WorkflowRunStatusRecord =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'partial';

export type WorkflowStageStatusRecord =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'skipped'
  | 'awaiting_approval'
  | 'unknown_dispatch_outcome';

export interface WorkflowFieldSchemaRecord {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'artifact_ref';
  required?: boolean;
  description?: string;
  /** Optional default applied to run inputs when the caller omits the field. */
  default?: unknown;
}

export interface WorkflowIOSchemaRecord {
  fields: Record<string, WorkflowFieldSchemaRecord>;
}

export interface WorkflowNodeDefinitionRecord {
  id: string;
  kind: WorkflowNodeKindRecord;
  description?: string;
  dependsOn: string[];
  timeoutSeconds?: number;
  failurePolicy?: WorkflowFailurePolicyRecord;
  requiredPermissionTier?: PermissionTier;
  allowedNodes?: string[];
  capabilityRequirements?: NodeCapabilityRequirementSetV1;
  runtimeDependencies?: {
    schemaVersion: 1;
    binaries?: Array<{ name: string; minVersion?: string; optional?: boolean }>;
    customTools?: Array<{ name: string; runtime?: 'bash' | 'python' | 'node'; sha256?: string }>;
    pythonEnv?: { envId: string; manager?: 'uv' | 'venv'; minPython?: string; packages: string[] };
    fonts?: Array<{ family: string; fallbackFamilies?: string[] }>;
    networkEgress?: Array<{ host: string; port?: number; required?: boolean; reason: string }>;
  };
  inputMappings?: Record<string, string>;
  outputFields?: string[];
  agentId?: string;
  /** P24.1: Optional direct role binding (alternative to agentId / agentRequirements). */
  roleId?: string;
  agentRequirements?: AgentRoutingRequirementsRequest;
  taskPrompt?: string;
  /** P34.3: Optional per-stage turn ceiling (tighten-only budget). */
  maxTurns?: number;
  /** P34.3: Optional tighten-only MCP server/tool allowlist subset for agent stages. */
  mcpTools?: Array<{ server: string; allow: string[] }>;
  acceptDegradedFulfillment?: boolean;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  /** P36.2: Multi-agent Best-of-N competition / tournament configuration (kind === 'compete'). */
  competeConfig?: WorkflowCompeteConfigRecord;
  /** P40.3: Multi-agent Workgroup (Team) stage configuration (kind === 'team'). */
  teamConfig?: WorkflowTeamStageConfigRecord;
  /** P37.1: Optional Shared Blackboard key/prefix write allowlist for this stage. */
  blackboardWriteNamespaces?: string[];
  conditionExpression?: string;
  qualityGateValidatorIds?: string[];
  /** P16/P34: Persisted quality gate policy (survives Hub restarts while awaiting approval). */
  qualityGatePolicy?: {
    gateId?: string;
    requireTechnicalValidity?: boolean;
    requireContentQuality?: boolean;
    minContentQualityScore?: number;
    impactFlags?: Array<'customer_visible' | 'paid' | 'irreversible' | 'high_impact'>;
    requireHumanApproval?: boolean;
    maxReworkIterations?: number;
    escalateOnReworkExhausted?: boolean;
    /** Explicit upstream stage IDs to reset when bounded rework triggers (defaults to node.dependsOn). */
    reworkTargetStageIds?: string[];
  };
  approverPolicy?: string;
  artifactName?: string;
  subworkflowId?: string;
  subworkflowVersion?: string;
  approvedSubworkflow?: boolean;
  /** P44: Pin the stage to the coordinator's local node (no remote placement/failover/dispatch). */
  localOnly?: boolean;
}

export interface WorkflowEdgeDefinitionRecord {
  from: string;
  to: string;
  condition?: string;
}

export interface WorkflowDefinitionRecord {
  schemaVersion: 1;
  workflowId: string;
  name: string;
  owner: string;
  description: string;
  tags: string[];
  inputSchema: WorkflowIOSchemaRecord;
  outputSchema: WorkflowIOSchemaRecord;
  permissionRequirements: {
    maxTier: PermissionTier;
    allowedTools?: string[];
    requireHumanApprovalForWrites?: boolean;
  };
  compatibility: {
    minKdkVersion?: string;
    migratedFromLegacySchemaVersion?: 1;
  };
  placement: {
    scope: WorkflowPlacementScopeRecord;
    strategy: WorkflowPlacementStrategyRecord;
    allowedNodes?: string[];
    allowedPools?: string[];
    defaultCapabilityRequirements?: NodeCapabilityRequirementSetV1;
    /** P24.1: Controls automatic worker.role.<role>.readiness == "ready" injection. */
    roleReadinessPolicy?: 'auto' | 'required' | 'off';
  };
  runtimeDependencies?: {
    schemaVersion: 1;
    binaries?: Array<{ name: string; minVersion?: string; optional?: boolean }>;
    customTools?: Array<{ name: string; runtime?: 'bash' | 'python' | 'node'; sha256?: string }>;
    pythonEnv?: { envId: string; manager?: 'uv' | 'venv'; minPython?: string; packages: string[] };
    fonts?: Array<{ family: string; fallbackFamilies?: string[] }>;
    networkEgress?: Array<{ host: string; port?: number; required?: boolean; reason: string }>;
  };
  maxParallel: number;
  failurePolicy: WorkflowFailurePolicyRecord;
  nodes: WorkflowNodeDefinitionRecord[];
  edges: WorkflowEdgeDefinitionRecord[];
}

export interface WorkflowValidationIssueRecord {
  code: string;
  path: string;
  message: string;
}

export interface WorkflowValidationOutcome {
  ok: boolean;
  issues: WorkflowValidationIssueRecord[];
  topologicalOrder: string[];
  graphDepth: number;
  definitionHash?: string;
}

export interface WorkflowStageDependencyDiffRecord {
  status: 'ready' | 'missing_dependencies' | 'node_offline' | 'incompatible';
  missingBinaries: string[];
  missingCustomTools: string[];
  mismatchedCustomTools: string[];
  missingPythonEnvs: string[];
  missingFonts: boolean;
  missingInternetEgress: boolean;
  /** P24.1: Role IDs whose readiness was missing/not ready on this node. */
  missingRoles?: string[];
  /** Non-dependency hard constraints (e.g. platform.os, gpu.present) that rejected this node. */
  incompatibleConstraints?: string[];
  /** P25.4: Actionable readiness issues for external CLI workers or builtin adapters (e.g. auth_missing, auth_failed, quota_exceeded, degraded_fallback). */
  workerIssues?: Array<{ worker: string; state: string; hint: string }>;
  /** P24.1: Advisory when legacy backend.summary.health failed while bound backends are ready. */
  backendSummaryHint?: string;
  suggestedRecipe?: string;
}

export interface WorkflowStagePlacementEvidenceRecord {
  nodeId: string;
  eligibleNodeIds: string[];
  rejectedNodeIds: string[];
  selectedNodeId: string | null;
  selectedWorker?: SelectedRoleWorker;
  requirementSnapshot?: NodeCapabilityRequirementSetV1;
  missingHardRequirements: string[];
  unknownHardRequirements: string[];
  unavailableSoftPreferences: string[];
  dependencyDiff?: Record<string, WorkflowStageDependencyDiffRecord>;
}

export interface WorkflowPlacementResolutionRecord {
  ok: boolean;
  strategy: WorkflowPlacementStrategyRecord;
  scope: WorkflowPlacementScopeRecord;
  evaluatedAt: string;
  sharedEligibleNodeIds?: string[];
  selectedSingleNodeId?: string | null;
  stages: WorkflowStagePlacementEvidenceRecord[];
  issues: WorkflowValidationIssueRecord[];
}

export interface WorkflowCompatibilityIssueRecord {
  code: string;
  path: string;
  severity: 'breaking' | 'warning';
  message: string;
}

export interface WorkflowCompatibilityOutcome {
  compatible: boolean;
  requiresExplicitUpgrade: boolean;
  issues: WorkflowCompatibilityIssueRecord[];
}

export interface PersistedWorkflowVersionRecord {
  schemaVersion: 1;
  workflowId: string;
  version: string;
  state: WorkflowLifecycleStateRecord;
  active: boolean;
  tenantId: string | null;
  definition: WorkflowDefinitionRecord;
  definitionHash: string;
  createdAt: string;
  updatedAt: string;
  validatedAt?: string | null;
  publishedAt?: string | null;
  deprecatedAt?: string | null;
  deprecationReason?: string | null;
  archivedAt?: string | null;
}

export interface WorkflowCatalogAuditEventRecord {
  id: number;
  workflowId: string;
  version: string;
  action:
    | 'draft_created'
    | 'draft_updated'
    | 'validated'
    | 'published'
    | 'deprecated'
    | 'archived'
    | 'rolled_back'
    | 'tools_synced'
    | 'tool_pulled'
    | 'version_deleted';
  fromState: WorkflowLifecycleStateRecord | null;
  toState: WorkflowLifecycleStateRecord;
  actor: string;
  reason: string | null;
  recordedAt: string;
}

export interface WorkflowStageRuntimeBindingRecord {
  nodeId: string;
  agentId?: string;
  agentVersion?: string;
  roleBinding?: string;
  workerToolName?: string;
  workerToolVersion?: string;
  promptRef?: string;
  skillRefs?: readonly string[];
  modelId?: string;
  backendName?: string;
  parameters?: Record<string, unknown>;
}

export interface WorkflowStageAssignmentRecord {
  nodeId: string;
  assignedNodeId: string;
  assignedWorkerRef?: string;
  workerSelectionReason?: WorkerSelectionReason;
  requirementSnapshot?: NodeCapabilityRequirementSetV1;
  reason: string;
  assignedAt: string;
}

export interface WorkflowStageReassignmentRecord {
  nodeId: string;
  fromNodeId: string;
  toNodeId: string;
  reason: string;
  reassignedAt: string;
}

export interface PersistedWorkflowRunSnapshotRecord {
  schemaVersion: 1;
  runId: string;
  workflowId: string;
  pinnedVersion: string;
  definitionHash: string;
  definition: WorkflowDefinitionRecord;
  stageBindings: readonly WorkflowStageRuntimeBindingRecord[];
  placementSnapshot: {
    scope: WorkflowPlacementScopeRecord;
    strategy: WorkflowPlacementStrategyRecord;
    defaultCapabilityRequirements?: NodeCapabilityRequirementSetV1;
    resolution: WorkflowPlacementResolutionRecord;
    stageAssignments: readonly WorkflowStageAssignmentRecord[];
    reassignmentHistory: readonly WorkflowStageReassignmentRecord[];
  };
  createdAt: string;
  snapshotHash: string;
}

export interface WorkflowApprovalArtifactSummary {
  artifactId: string;
  stageId: string;
  uri: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  producerNodeId: string;
}

export interface WorkflowApprovalContextRecord {
  schemaVersion: 1;
  runId: string;
  workflowId: string;
  workflowVersion: string;
  stageId: string;
  approverPolicy: string;
  description: string | null;
  summary: string;
  reviewInputs: Record<string, unknown>;
  upstreamSummaries: Record<string, { status: WorkflowStageStatusRecord; summary: string | null }>;
  artifacts: WorkflowApprovalArtifactSummary[];
  availableActions: {
    approve: boolean;
    reject: boolean;
    supportsRedoStages: boolean;
    supportsInputOverrides: boolean;
    allowedInputOverrideKeys: string[];
    redoCandidateStages: string[];
  };
  decisionTrail?: DecisionTrailEntry[];
  attentionFlags?: DecisionTrailAttentionFlag[];
  capturedAt: string;
}

export interface WorkflowStageExecutionStateRecord {
  nodeId: string;
  kind: WorkflowNodeKindRecord;
  status: WorkflowStageStatusRecord;
  assignedNodeId: string | null;
  taskRunId: string | null;
  childWorkflowRunId: string | null;
  attempts: number;
  reworkCount: number;
  dispatchedToWorker: boolean;
  output: Record<string, unknown> | null;
  summary: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  artifactIds: string[];
  qualityGateResult?: WorkflowQualityGateResultRecord | null;
  approvalDecision?: {
    status: 'approved' | 'rejected' | 'pending';
    approverId?: string;
    note?: string;
    decisions?: Record<string, unknown>;
    decidedAt?: string;
  } | null;
  approvalContext?: WorkflowApprovalContextRecord | null;
  /** P36.2: Maker–Checker revision feedback injected from a downstream quality_gate rework trigger. */
  reworkFeedback?: WorkflowStageReworkFeedbackRecord | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface PersistedWorkflowRunRecord {
  runId: string;
  workflowId: string;
  pinnedVersion: string;
  tenantId: string | null;
  traceId: string;
  parentRunId: string | null;
  /** Bound execution session grouping this run and its stage child tasks. */
  sessionId?: string | null;
  /** Originating chat thread when invoked from a conversation; null for standalone runs. */
  chatThreadId?: string | null;
  status: WorkflowRunStatusRecord;
  inputs: Record<string, unknown>;
  snapshot: PersistedWorkflowRunSnapshotRecord;
  stages: Record<string, WorkflowStageExecutionStateRecord>;
  /** P37.1: Workflow-scoped Shared Blackboard with CAS version counter (<= 64 KiB). */
  blackboard?: WorkflowBlackboardStateRecord;
  outputs: Record<string, unknown> | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface WorkflowRunEventRecord {
  id: number;
  runId: string;
  workflowId: string;
  ts: string;
  eventType: string;
  payload: Record<string, unknown>;
}

export type WorkflowArtifactRoleRecord = 'input' | 'intermediate' | 'deliverable';
export type WorkflowArtifactRetentionClassRecord =
  | 'ephemeral'
  | 'standard'
  | 'deliverable'
  | 'compliance';

export interface PersistedWorkflowArtifactRecord {
  schemaVersion: 1;
  artifactId: string;
  role: WorkflowArtifactRoleRecord;
  uri: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  producer: {
    nodeId: string;
    agentId?: string;
    agentVersion?: string;
    workerToolName?: string;
    workerToolVersion?: string;
  };
  workflowId: string;
  runId: string;
  stageId: string;
  version: number;
  retentionClass: WorkflowArtifactRetentionClassRecord;
  tenantId: string;
  workspaceId?: string;
  dataPolicy: DataPolicy;
  trustZone: NodeTrustZone;
  strictLocalOnly?: boolean;
  parentArtifactIds: readonly string[];
  validationEvidenceIds: readonly string[];
  createdAt: string;
}

export interface WorkflowArtifactTransferDecision {
  allowed: boolean;
  reasonCode: string;
  message: string;
  crossNode: boolean;
  handoffRef?: {
    artifactId: string;
    uri: string;
    sha256: string;
    sizeBytes: number;
    mimeType: string;
    producerNodeId: string;
    version: number;
  };
  evaluatedAt: string;
}

export interface WorkflowArtifactLineageTraceRecord {
  targetArtifactId: string;
  rootInputArtifactIds: readonly string[];
  orderedChain: readonly PersistedWorkflowArtifactRecord[];
  producingNodes: readonly string[];
  producerVersions: readonly string[];
  validationEvidenceIds: readonly string[];
}

export interface WorkflowArtifactRetentionPolicyInput {
  approvedPolicyId: string;
  ttlMsByClass: Readonly<Record<WorkflowArtifactRetentionClassRecord, number>>;
  allowComplianceCleanup?: boolean;
}

export interface WorkflowArtifactRetentionDecision {
  artifactId: string;
  eligibleForCleanup: boolean;
  reasonCode: string;
  expiresAt?: string;
}

export type WorkflowHighImpactFlag =
  | 'customer_visible'
  | 'paid'
  | 'irreversible'
  | 'high_impact';

export interface WorkflowQualityGatePolicyInput {
  gateId: string;
  requireTechnicalValidity: boolean;
  requireContentQuality: boolean;
  minContentQualityScore?: number;
  impactFlags: readonly WorkflowHighImpactFlag[];
  requireHumanApproval?: boolean;
  maxReworkIterations: number;
  escalateOnReworkExhausted: boolean;
}

export interface WorkflowSemanticQualityInput {
  evaluatorAgentId: string;
  evaluatorRunId: string;
  score: number;
  status: 'passed' | 'failed' | 'unknown';
  rationale: string;
  evaluatedAt: string;
}

export interface WorkflowHumanApprovalInput {
  status: 'approved' | 'rejected' | 'pending';
  approverId?: string;
  policyId: string;
  note?: string;
  decidedAt?: string;
}

export interface WorkflowQualityGateResultRecord {
  schemaVersion: 1;
  gateId: string;
  workflowId: string;
  runId: string;
  stageId: string;
  outcome: 'passed' | 'failed' | 'needs_review';
  canDeliverFinalOutput: boolean;
  nextAction: 'deliver' | 'rework' | 'await_approval' | 'escalate_human' | 'block_delivery';
  dimensions: {
    technicalValidity: 'passed' | 'failed' | 'unknown' | 'pending' | 'not_required';
    contentQuality: 'passed' | 'failed' | 'unknown' | 'pending' | 'not_required';
    humanApproval: 'passed' | 'failed' | 'unknown' | 'pending' | 'not_required';
  };
  blockingReasons: readonly string[];
  reworkIterationsUsed: number;
  maxReworkIterations: number;
  evaluatedAt: string;
  gateDecisionHash: string;
}

export interface WorkflowStageFailoverDecisionRecord {
  action: 'retry_same_node' | 'failover_eligible_node' | 'block_and_escalate' | 'fail_closed';
  targetNodeId: string | null;
  nextAttemptNumber: number;
  safeToRetry: boolean;
  reasonCode: string;
  rationale: string;
  traceEvent: {
    eventType: 'stage_failover_evaluated' | 'stage_failover_selected' | 'stage_failover_blocked';
    runId: string;
    workflowId: string;
    stageId: string;
    fromNodeId: string;
    selectedNodeId: string | null;
    rejectedCandidates: readonly { nodeId: string; reasonCode: string }[];
    reasonCode: string;
    recordedAt: string;
  };
}


export interface WorkflowBundleFileEntryRecord {
  path: string;
  content: string;
  kind?: 'file' | 'symlink';
  sizeBytes?: number;
}

export interface WorkflowBundledToolEntryRecord {
  name: string;
  runtime: 'bash' | 'python' | 'node';
  entry: string;
  description?: string;
  timeoutSeconds?: number;
  sha256: string;
}

export interface WorkflowBundleManifestRecord {
  schemaVersion: 1;
  bundleId: string;
  workflowId: string;
  version: string;
  minKdkVersion?: string;
  workflowFile: string;
  bundledTools?: WorkflowBundledToolEntryRecord[];
  platformRecipes?: Record<string, unknown>;
  pythonLockfile?: string;
  sanitizedForSharing?: boolean;
  integrity: {
    algorithm: 'sha256';
    workflowSha256: string;
    bundleDigest: string;
  };
}

export interface WorkflowBundleArchiveRecord {
  manifest: WorkflowBundleManifestRecord;
  files: WorkflowBundleFileEntryRecord[];
}

export interface WorkflowBundleSanitizeOptionsRecord {
  stripNodePins?: boolean;
  stripLocalPaths?: boolean;
  blockOnSecrets?: boolean;
}

export interface WorkflowBundleBuildOutcome {
  ok: boolean;
  bundle?: WorkflowBundleArchiveRecord;
  sanitizeReport: {
    ok: boolean;
    strippedNodePins: boolean;
    strippedLocalPathCount: number;
    secretFindings: Array<{ location: string; snippet: string }>;
  };
  issues: WorkflowValidationIssueRecord[];
}

export interface WorkflowBundleInspectionOutcome {
  ok: boolean;
  issues: WorkflowValidationIssueRecord[];
  manifest?: WorkflowBundleManifestRecord;
  workflowValidation?: WorkflowValidationOutcome;
  bundledTools: Array<{
    name: string;
    runtime: 'bash' | 'python' | 'node';
    entry: string;
    sha256: string;
    codePreview: string;
    sizeBytes: number;
  }>;
  networkEgressHosts: Array<{ host: string; port: number; required: boolean; reason: string }>;
  secretFindings: Array<{ location: string; snippet: string }>;
  totalBytes: number;
}

export interface WorkflowPlatformHook {
  validateDefinition(rawDef: unknown): WorkflowValidationOutcome;

  resolvePlacement(input: {
    definition: WorkflowDefinitionRecord;
    candidates: readonly NodeCapabilityMatchCandidateV1[];
    nodePoolsByNodeId?: Readonly<Record<string, readonly string[]>>;
    /** P24.1: Resolved stageId -> roleId map (e.g. from AgentRegistry) for adaptive role-readiness checks. */
    stageRoleBindings?: Readonly<Record<string, string>>;
    nowMs?: number;
  }): WorkflowPlacementResolutionRecord;

  migrateLegacySpec(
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
  ): WorkflowDefinitionRecord;

  checkVersionCompatibility(
    previous: WorkflowDefinitionRecord,
    next: WorkflowDefinitionRecord,
  ): WorkflowCompatibilityOutcome;

  createRunSnapshot(input: {
    runId: string;
    versionRecord: PersistedWorkflowVersionRecord;
    stageBindings: readonly WorkflowStageRuntimeBindingRecord[];
    placementResolution: WorkflowPlacementResolutionRecord;
    stageAssignments: readonly WorkflowStageAssignmentRecord[];
    nowIso?: string;
  }): PersistedWorkflowRunSnapshotRecord;

  recordStageReassignment(
    snapshot: PersistedWorkflowRunSnapshotRecord,
    reassignment: WorkflowStageReassignmentRecord,
  ): PersistedWorkflowRunSnapshotRecord;

  resolveNodeInputs(
    node: WorkflowNodeDefinitionRecord,
    workflowInputs: Record<string, unknown>,
    upstreamOutputs: Record<string, Record<string, unknown>>,
  ): { ok: boolean; resolved: Record<string, unknown>; missingReferences: string[] };

  evaluateConditionExpression(
    expression: string,
    workflowInputs: Record<string, unknown>,
    upstreamOutputs: Record<string, Record<string, unknown>>,
  ): { ok: boolean; matched: boolean; errorCode?: string; message?: string };

  executePureNode(
    node: WorkflowNodeDefinitionRecord,
    workflowInputs: Record<string, unknown>,
    upstreamOutputs: Record<string, Record<string, unknown>>,
    approvalDecision?: { status: 'approved' | 'rejected'; approverId: string; note?: string },
  ): {
    nodeId: string;
    kind: WorkflowNodeKindRecord;
    status: WorkflowStageStatusRecord;
    output?: Record<string, unknown>;
    reasonCode: string;
    summary: string;
  };

  planStageFailover(input: {
    snapshot: PersistedWorkflowRunSnapshotRecord;
    node: WorkflowNodeDefinitionRecord;
    failedNodeId: string;
    outcomeStatus:
      | 'succeeded'
      | 'failed'
      | 'timed_out'
      | 'cancelled'
      | 'awaiting_approval'
      | 'unknown_dispatch_outcome';
    attemptCount: number;
    maxAttempts: number;
    reworkCount?: number;
    maxReworkIterations?: number;
    idempotencyClass?: 'idempotent' | 'non_idempotent' | 'unknown';
    dispatchedToWorker?: boolean;
    dataLocality?: 'strict_local' | 'prefer_local' | 'any';
    strictPinnedNode?: boolean;
    unavailableNodeIds?: readonly string[];
    nowIso?: string;
  }): WorkflowStageFailoverDecisionRecord;

  authorizeArtifactTransfer(input: {
    artifacts: readonly PersistedWorkflowArtifactRecord[];
    artifactId: string;
    consumerNodeId: string;
    consumerTrustZone: NodeTrustZone;
    consumerTenantId: string;
    consumerWorkspaceId?: string;
    consumerAuthorized: boolean;
    expectedSha256?: string;
    nowIso?: string;
  }): WorkflowArtifactTransferDecision;

  traceArtifactLineage(
    artifacts: readonly PersistedWorkflowArtifactRecord[],
    artifactId: string,
  ): WorkflowArtifactLineageTraceRecord;

  evaluateArtifactRetention(
    artifacts: readonly PersistedWorkflowArtifactRecord[],
    artifactId: string,
    policy: WorkflowArtifactRetentionPolicyInput,
    nowMs?: number,
  ): WorkflowArtifactRetentionDecision;

  evaluateQualityGate(input: {
    workflowId: string;
    runId: string;
    stageId: string;
    policy: WorkflowQualityGatePolicyInput;
    technicalDecision?: PersistedVerificationResultRecord | null;
    semanticEvaluation?: WorkflowSemanticQualityInput | null;
    humanApproval?: WorkflowHumanApprovalInput | null;
    reworkIterationsUsed: number;
    nowIso?: string;
  }): WorkflowQualityGateResultRecord;

  buildWorkflowBundle(input: {
    bundleId?: string;
    version: string;
    definition: WorkflowDefinitionRecord;
    tools?: Array<{
      name: string;
      runtime: 'bash' | 'python' | 'node';
      entry?: string;
      description?: string;
      timeoutSeconds?: number;
      content: string;
    }>;
    extraFiles?: WorkflowBundleFileEntryRecord[];
    platformRecipes?: Record<string, unknown>;
    pythonLockfile?: string;
    sanitize?: WorkflowBundleSanitizeOptionsRecord;
  }): WorkflowBundleBuildOutcome;

  inspectWorkflowBundle(bundle: WorkflowBundleArchiveRecord): WorkflowBundleInspectionOutcome;
}
