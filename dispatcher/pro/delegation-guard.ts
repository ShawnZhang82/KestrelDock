import crypto from 'node:crypto';
import {
  freezeTaskContractSnapshot,
  validateChildContractInheritance,
  validateTaskContractV1,
  type FrozenTaskContractSnapshotV1,
  type TaskContractV1,
  type TaskInputReferenceV1,
} from './task-contract.js';

export const DELEGATION_GUARD_SCHEMA_VERSION = 1 as const;

export const MAX_LOCAL_PLAN_STEPS = 32;
export const MAX_LOCAL_PLAN_REVISIONS = 16;

export const AGENT_PLAN_STEP_KINDS = [
  'tool_call',
  'delegate_agent',
  'synthesize',
  'verify',
] as const;
export type AgentPlanStepKind = (typeof AGENT_PLAN_STEP_KINDS)[number];

export const AGENT_PLAN_STEP_STATUSES = [
  'pending',
  'in_progress',
  'completed',
  'skipped',
  'blocked',
] as const;
export type AgentPlanStepStatus = (typeof AGENT_PLAN_STEP_STATUSES)[number];

export interface AgentPlanStepV1 {
  stepId: string;
  title: string;
  kind: AgentPlanStepKind;
  status: AgentPlanStepStatus;
  targetAgentId?: string;
  toolName?: string;
  observation?: string;
}

export interface AgentLocalPlanV1 {
  readonly schemaVersion: typeof DELEGATION_GUARD_SCHEMA_VERSION;
  readonly planId: string;
  readonly runId: string;
  readonly contractId: string;
  readonly revision: number;
  readonly steps: readonly Readonly<AgentPlanStepV1>[];
  readonly revisionReason?: string;
  readonly updatedAt: string;
  readonly planHash: string;
}

export interface CreateAgentLocalPlanInputV1 {
  planId: string;
  runId: string;
  contract: TaskContractV1;
  steps: AgentPlanStepV1[];
  nowIso?: string;
}

export interface ReviseAgentLocalPlanInputV1 {
  steps: AgentPlanStepV1[];
  revisionReason: string;
  maxRevisions?: number;
  nowIso?: string;
}

export interface DelegationCandidateAgentV1 {
  agentId: string;
  activeVersion?: string;
  registered: boolean;
  enabled: boolean;
  compatible: boolean;
  incompatibilityReason?: string;
}

export interface DelegationTraceContextV1 {
  traceId: string;
  parentRunId: string;
  correlationId?: string;
  workflowId?: string;
  depth: number;
}

export interface DelegationPolicyV1 {
  maxDepth: number;
  maxTotalChildren: number;
  maxConcurrentChildren: number;
  maxTotalDelegatedWallTimeMs: number;
  maxSharedTokens?: number;
  maxSharedToolCalls?: number;
  allowedTransportChannel?: 'kdk_dispatcher';
  requireExplicitDelegationAuthorization?: boolean;
}

export interface DelegationRuntimeUsageV1 {
  currentDepth: number;
  totalChildrenSpawned: number;
  activeChildrenCount: number;
  elapsedWallTimeMs: number;
  consumedTokens?: number;
  consumedToolCalls?: number;
}

export interface DelegationRequestV1 {
  parentContract: TaskContractV1;
  childContract: TaskContractV1;
  targetAgent: DelegationCandidateAgentV1 | null;
  traceContext: DelegationTraceContextV1;
  artifactReferences?: TaskInputReferenceV1[];
  transportChannel?: 'kdk_dispatcher' | 'direct_http' | 'direct_socket' | 'peer_rpc';
  directEndpointUrl?: string;
  delegationAuthorized?: boolean;
  requestedBoundaryChange?: boolean;
  nowIso?: string;
}

export type DelegationEscalationReason =
  | 'no_compatible_agent'
  | 'task_boundary_change'
  | 'missing_authorization'
  | 'delegation_limit_exceeded';

export interface DelegationValidationIssueV1 {
  code: string;
  path: string;
  message: string;
}

export interface FrozenDelegationEnvelopeV1 {
  readonly schemaVersion: typeof DELEGATION_GUARD_SCHEMA_VERSION;
  readonly dispatchChannel: 'kdk_dispatcher';
  readonly targetAgentId: string;
  readonly targetAgentVersion?: string;
  readonly parentContractId: string;
  readonly childContractSnapshot: FrozenTaskContractSnapshotV1;
  readonly propagatedTrace: Readonly<{
    traceId: string;
    parentRunId: string;
    correlationId?: string;
    workflowId?: string;
    depth: number;
  }>;
  readonly artifactReferences: readonly Readonly<TaskInputReferenceV1>[];
  readonly createdAt: string;
  readonly envelopeHash: string;
}

export interface DelegationDecisionV1 {
  readonly decision: 'approved' | 'escalated' | 'denied';
  readonly escalationReason?: DelegationEscalationReason;
  readonly issues: readonly Readonly<DelegationValidationIssueV1>[];
  readonly envelope?: FrozenDelegationEnvelopeV1;
  readonly decidedAt: string;
}

const SHA256_RE = /^[a-f0-9]{64}$/i;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

function validatePlanSteps(steps: AgentPlanStepV1[]): void {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error('Agent local plan must contain at least one step.');
  }
  if (steps.length > MAX_LOCAL_PLAN_STEPS) {
    throw new Error(`Agent local plan exceeds maximum step limit (${MAX_LOCAL_PLAN_STEPS}).`);
  }
  const seenIds = new Set<string>();
  for (const step of steps) {
    if (!isNonEmptyString(step.stepId) || !isNonEmptyString(step.title)) {
      throw new Error('Each plan step must have a non-empty stepId and title.');
    }
    if (seenIds.has(step.stepId)) {
      throw new Error(`Duplicate plan stepId '${step.stepId}'.`);
    }
    seenIds.add(step.stepId);
    if (!AGENT_PLAN_STEP_KINDS.includes(step.kind)) {
      throw new Error(`Unsupported plan step kind '${String(step.kind)}'.`);
    }
    if (!AGENT_PLAN_STEP_STATUSES.includes(step.status)) {
      throw new Error(`Unsupported plan step status '${String(step.status)}'.`);
    }
  }
}

function buildFrozenPlan(
  planId: string,
  runId: string,
  contractId: string,
  revision: number,
  steps: AgentPlanStepV1[],
  updatedAt: string,
  revisionReason?: string,
): AgentLocalPlanV1 {
  const frozenSteps = Object.freeze(steps.map((s) => Object.freeze({ ...s })));
  const base = {
    schemaVersion: DELEGATION_GUARD_SCHEMA_VERSION,
    planId,
    runId,
    contractId,
    revision,
    steps: frozenSteps,
    revisionReason,
    updatedAt,
  };
  const planHash = crypto
    .createHash('sha256')
    .update(stableStringify(base))
    .digest('hex');
  return Object.freeze({ ...base, planHash });
}

export function createAgentLocalPlan(input: CreateAgentLocalPlanInputV1): AgentLocalPlanV1 {
  if (!isNonEmptyString(input.planId) || !isNonEmptyString(input.runId)) {
    throw new Error('planId and runId must be non-empty strings.');
  }
  const contractValidation = validateTaskContractV1(input.contract);
  if (!contractValidation.ok) {
    throw new Error(
      `Cannot create local plan for invalid TaskContractV1: ${contractValidation.issues
        .map((i) => i.code)
        .join(', ')}`,
    );
  }
  validatePlanSteps(input.steps);
  return buildFrozenPlan(
    input.planId,
    input.runId,
    input.contract.contractId,
    1,
    input.steps,
    input.nowIso ?? new Date().toISOString(),
  );
}

export function reviseAgentLocalPlan(
  previous: AgentLocalPlanV1,
  input: ReviseAgentLocalPlanInputV1,
): AgentLocalPlanV1 {
  const maxRevisions = Math.min(
    MAX_LOCAL_PLAN_REVISIONS,
    Math.max(1, input.maxRevisions ?? MAX_LOCAL_PLAN_REVISIONS),
  );
  if (previous.revision >= maxRevisions) {
    throw new Error(`Agent local plan reached maximum revision limit (${maxRevisions}).`);
  }
  if (!isNonEmptyString(input.revisionReason)) {
    throw new Error('Plan revision must include a non-empty revisionReason.');
  }
  validatePlanSteps(input.steps);
  return buildFrozenPlan(
    previous.planId,
    previous.runId,
    previous.contractId,
    previous.revision + 1,
    input.steps,
    input.nowIso ?? new Date().toISOString(),
    input.revisionReason.trim(),
  );
}

export function evaluateDelegationRequest(
  request: DelegationRequestV1,
  usage: DelegationRuntimeUsageV1,
  policy: DelegationPolicyV1,
): DelegationDecisionV1 {
  const decidedAt = request.nowIso ?? new Date().toISOString();
  const issues: DelegationValidationIssueV1[] = [];

  const deny = (): DelegationDecisionV1 =>
    Object.freeze({
      decision: 'denied',
      issues: Object.freeze(issues.map((i) => Object.freeze({ ...i }))),
      decidedAt,
    });

  const escalate = (reason: DelegationEscalationReason): DelegationDecisionV1 =>
    Object.freeze({
      decision: 'escalated',
      escalationReason: reason,
      issues: Object.freeze(issues.map((i) => Object.freeze({ ...i }))),
      decidedAt,
    });

  // 1. Block any direct Agent-to-Agent network call bypassing KDK Dispatcher & audit.
  const channel = request.transportChannel ?? 'kdk_dispatcher';
  if (channel !== 'kdk_dispatcher' || isNonEmptyString(request.directEndpointUrl)) {
    issues.push({
      code: 'direct_agent_network_bypass_blocked',
      path: 'transportChannel',
      message:
        'Arbitrary Agent-to-Agent network calls are forbidden; all child delegations must route through KDK Dispatcher.',
    });
    return deny();
  }

  // 2. Trace propagation check.
  if (!isNonEmptyString(request.traceContext.traceId) || !isNonEmptyString(request.traceContext.parentRunId)) {
    issues.push({
      code: 'missing_trace_context',
      path: 'traceContext',
      message: 'Parent traceId and parentRunId are required for child delegation audit propagation.',
    });
    return deny();
  }

  // 3. Explicit authorization & task-boundary change escalation checks.
  if (policy.requireExplicitDelegationAuthorization && request.delegationAuthorized !== true) {
    issues.push({
      code: 'delegation_authorization_missing',
      path: 'delegationAuthorized',
      message: 'Delegation requires explicit authorization under the active policy.',
    });
    return escalate('missing_authorization');
  }

  if (request.requestedBoundaryChange) {
    issues.push({
      code: 'task_boundary_change_requested',
      path: 'requestedBoundaryChange',
      message: 'Child delegation would alter the parent task boundary; human escalation is required.',
    });
    return escalate('task_boundary_change');
  }

  // 4. Target Agent must be registered, enabled, and compatible via capability profile/routing.
  if (!request.targetAgent) {
    issues.push({
      code: 'no_compatible_agent',
      path: 'targetAgent',
      message: 'No registered, enabled, compatible Agent matched the delegation requirements.',
    });
    return escalate('no_compatible_agent');
  }

  if (!request.targetAgent.registered || !request.targetAgent.enabled || !request.targetAgent.compatible) {
    issues.push({
      code: 'target_agent_ineligible',
      path: 'targetAgent',
      message:
        request.targetAgent.incompatibilityReason ||
        `Target Agent '${request.targetAgent.agentId}' is not registered, enabled, and compatible.`,
    });
    return escalate('no_compatible_agent');
  }

  // 5. Enforce delegation depth, child count, concurrency, wall time, and shared budget.
  const nextDepth = Math.max(usage.currentDepth, request.traceContext.depth) + 1;
  if (nextDepth > policy.maxDepth) {
    issues.push({
      code: 'max_delegation_depth_exceeded',
      path: 'traceContext.depth',
      message: `Delegation depth ${nextDepth} exceeds policy maxDepth (${policy.maxDepth}).`,
    });
  }
  if (usage.totalChildrenSpawned + 1 > policy.maxTotalChildren) {
    issues.push({
      code: 'max_total_children_exceeded',
      path: 'usage.totalChildrenSpawned',
      message: `Spawning child #${usage.totalChildrenSpawned + 1} exceeds maxTotalChildren (${policy.maxTotalChildren}).`,
    });
  }
  if (usage.activeChildrenCount + 1 > policy.maxConcurrentChildren) {
    issues.push({
      code: 'max_concurrent_children_exceeded',
      path: 'usage.activeChildrenCount',
      message: `Concurrent children ${usage.activeChildrenCount + 1} exceeds maxConcurrentChildren (${policy.maxConcurrentChildren}).`,
    });
  }
  if (usage.elapsedWallTimeMs >= policy.maxTotalDelegatedWallTimeMs) {
    issues.push({
      code: 'max_delegated_wall_time_exceeded',
      path: 'usage.elapsedWallTimeMs',
      message: `Elapsed wall time (${usage.elapsedWallTimeMs}ms) reached limit (${policy.maxTotalDelegatedWallTimeMs}ms).`,
    });
  }
  if (
    typeof policy.maxSharedTokens === 'number' &&
    typeof usage.consumedTokens === 'number' &&
    usage.consumedTokens >= policy.maxSharedTokens
  ) {
    issues.push({
      code: 'shared_token_budget_exhausted',
      path: 'usage.consumedTokens',
      message: `Shared token usage (${usage.consumedTokens}) reached limit (${policy.maxSharedTokens}).`,
    });
  }
  if (
    typeof policy.maxSharedToolCalls === 'number' &&
    typeof usage.consumedToolCalls === 'number' &&
    usage.consumedToolCalls >= policy.maxSharedToolCalls
  ) {
    issues.push({
      code: 'shared_tool_call_budget_exhausted',
      path: 'usage.consumedToolCalls',
      message: `Shared tool call usage (${usage.consumedToolCalls}) reached limit (${policy.maxSharedToolCalls}).`,
    });
  }

  if (issues.length > 0) {
    return escalate('delegation_limit_exceeded');
  }

  // 6. Validate child TaskContractV1 and strict non-escalation against parent contract.
  const childValidation = validateTaskContractV1(request.childContract);
  if (!childValidation.ok) {
    for (const issue of childValidation.issues) {
      issues.push({
        code: `child_contract:${issue.code}`,
        path: `childContract.${issue.path}`,
        message: issue.message,
      });
    }
    return deny();
  }

  if (request.childContract.parentContractId !== request.parentContract.contractId) {
    issues.push({
      code: 'parent_contract_id_mismatch',
      path: 'childContract.parentContractId',
      message: `Child contract parentContractId must equal '${request.parentContract.contractId}'.`,
    });
    return deny();
  }

  const inheritance = validateChildContractInheritance(
    request.parentContract,
    request.childContract,
  );
  if (!inheritance.ok) {
    for (const v of inheritance.violations) {
      issues.push({
        code: `inheritance:${v.code}`,
        path: `childContract.${v.field}`,
        message: v.message,
      });
    }
    return escalate('task_boundary_change');
  }

  // 7. Validate propagated artifact references (if sha256 present, must be valid 64-hex).
  const artifactReferences = request.artifactReferences ?? [];
  for (let i = 0; i < artifactReferences.length; i += 1) {
    const item = artifactReferences[i];
    if (!item || !isNonEmptyString(item.ref) || !isNonEmptyString(item.kind)) {
      issues.push({
        code: 'invalid_artifact_reference',
        path: `artifactReferences[${i}]`,
        message: 'Artifact reference requires non-empty ref and kind.',
      });
      return deny();
    }
    if (item.sha256 && !SHA256_RE.test(item.sha256)) {
      issues.push({
        code: 'invalid_artifact_sha256',
        path: `artifactReferences[${i}].sha256`,
        message: `Artifact reference '${item.ref}' has an invalid SHA-256 digest.`,
      });
      return deny();
    }
  }

  // 8. Freeze child contract snapshot and build immutable Dispatcher delegation envelope.
  const childContractSnapshot = freezeTaskContractSnapshot(request.childContract, {
    frozenAt: decidedAt,
  });
  const propagatedTrace = Object.freeze({
    traceId: request.traceContext.traceId,
    parentRunId: request.traceContext.parentRunId,
    correlationId: request.traceContext.correlationId,
    workflowId: request.traceContext.workflowId,
    depth: nextDepth,
  });
  const frozenRefs = Object.freeze(artifactReferences.map((r) => Object.freeze({ ...r })));

  const baseEnvelope = {
    schemaVersion: DELEGATION_GUARD_SCHEMA_VERSION,
    dispatchChannel: 'kdk_dispatcher' as const,
    targetAgentId: request.targetAgent.agentId,
    targetAgentVersion: request.targetAgent.activeVersion,
    parentContractId: request.parentContract.contractId,
    childContractSnapshot,
    propagatedTrace,
    artifactReferences: frozenRefs,
    createdAt: decidedAt,
  };
  const envelopeHash = crypto
    .createHash('sha256')
    .update(stableStringify(baseEnvelope))
    .digest('hex');

  const envelope: FrozenDelegationEnvelopeV1 = Object.freeze({
    ...baseEnvelope,
    envelopeHash,
  });

  return Object.freeze({
    decision: 'approved',
    issues: Object.freeze([]),
    envelope,
    decidedAt,
  });
}
