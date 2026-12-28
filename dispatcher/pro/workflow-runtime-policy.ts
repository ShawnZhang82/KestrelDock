import type {
  WorkflowNodeDefinitionV1,
  WorkflowNodeKind,
} from './workflow-definition.js';
import type { WorkflowRunSnapshotV1 } from './workflow-versioning.js';
import type { TaskDataLocalityPolicy } from './task-contract.js';

export const WORKFLOW_RUNTIME_POLICY_SCHEMA_VERSION = 1 as const;

export type NodeIdempotencyClass = 'idempotent' | 'non_idempotent' | 'unknown';

export const NODE_KIND_DEFAULT_IDEMPOTENCY: Readonly<
  Record<WorkflowNodeKind, NodeIdempotencyClass>
> = Object.freeze({
  agent: 'unknown',
  worker_tool: 'unknown',
  compete: 'unknown',
  team: 'non_idempotent',
  condition: 'idempotent',
  quality_gate: 'idempotent',
  approval: 'idempotent',
  artifact: 'idempotent',
  subworkflow: 'unknown',
});

export type WorkflowStageOutcomeStatus =
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'awaiting_approval'
  | 'unknown_dispatch_outcome';

export interface WorkflowStageFailoverInputV1 {
  snapshot: WorkflowRunSnapshotV1;
  node: WorkflowNodeDefinitionV1;
  failedNodeId: string;
  outcomeStatus: WorkflowStageOutcomeStatus;
  attemptCount: number;
  maxAttempts: number;
  reworkCount?: number;
  maxReworkIterations?: number;
  idempotencyClass?: NodeIdempotencyClass;
  dispatchedToWorker?: boolean;
  dataLocality?: TaskDataLocalityPolicy;
  strictPinnedNode?: boolean;
  unavailableNodeIds?: readonly string[];
  nowIso?: string;
}

export interface WorkflowPlacementTraceEventV1 {
  readonly eventType: 'stage_failover_evaluated' | 'stage_failover_selected' | 'stage_failover_blocked';
  readonly runId: string;
  readonly workflowId: string;
  readonly stageId: string;
  readonly fromNodeId: string;
  readonly selectedNodeId: string | null;
  readonly rejectedCandidates: readonly Readonly<{ nodeId: string; reasonCode: string }>[];
  readonly reasonCode: string;
  readonly recordedAt: string;
}

export interface WorkflowStageFailoverDecisionV1 {
  readonly action: 'retry_same_node' | 'failover_eligible_node' | 'block_and_escalate' | 'fail_closed';
  readonly targetNodeId: string | null;
  readonly nextAttemptNumber: number;
  readonly safeToRetry: boolean;
  readonly reasonCode: string;
  readonly rationale: string;
  readonly traceEvent: WorkflowPlacementTraceEventV1;
}

export interface ConditionEvaluationResultV1 {
  ok: boolean;
  matched: boolean;
  errorCode?: string;
  message?: string;
}

export interface InputMappingResolutionResultV1 {
  ok: boolean;
  resolved: Record<string, unknown>;
  missingReferences: string[];
}

export interface PureWorkflowNodeOutcomeV1 {
  nodeId: string;
  kind: WorkflowNodeKind;
  status: WorkflowStageOutcomeStatus;
  output?: Record<string, unknown>;
  reasonCode: string;
  summary: string;
}

const SHA256_RE = /^[a-f0-9]{64}$/i;

function lookupPathValue(
  obj: Record<string, unknown>,
  fieldPath: string,
): { found: boolean; value: unknown } {
  if (Object.prototype.hasOwnProperty.call(obj, fieldPath)) {
    return { found: true, value: obj[fieldPath] };
  }
  let current: unknown = obj;
  for (const segment of fieldPath.split('.')) {
    if (
      current === null ||
      typeof current !== 'object' ||
      Array.isArray(current) ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return { found: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return { found: true, value: current };
}

function resolvePathValue(
  pathExpr: string,
  workflowInputs: Record<string, unknown>,
  upstreamOutputs: Record<string, Record<string, unknown>>,
): { found: boolean; value: unknown } {
  if (pathExpr.startsWith('$input.')) {
    const field = pathExpr.slice('$input.'.length);
    return lookupPathValue(workflowInputs, field);
  }
  if (pathExpr.startsWith('$node.')) {
    const rest = pathExpr.slice('$node.'.length);
    const dotIdx = rest.indexOf('.');
    if (dotIdx <= 0) return { found: false, value: undefined };
    const nodeId = rest.slice(0, dotIdx);
    const field = rest.slice(dotIdx + 1);
    const nodeOut = upstreamOutputs[nodeId];
    if (!nodeOut) return { found: false, value: undefined };
    return lookupPathValue(nodeOut, field);
  }
  return { found: false, value: undefined };
}

export function resolveNodeInputMappings(
  node: WorkflowNodeDefinitionV1,
  workflowInputs: Record<string, unknown>,
  upstreamOutputs: Record<string, Record<string, unknown>>,
): InputMappingResolutionResultV1 {
  const resolved: Record<string, unknown> = {};
  const missingReferences: string[] = [];
  const entries = Object.entries(node.inputMappings ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  for (const [targetKey, expr] of entries) {
    if (expr.startsWith('$input.') || expr.startsWith('$node.')) {
      const lookup = resolvePathValue(expr, workflowInputs, upstreamOutputs);
      if (!lookup.found) {
        missingReferences.push(`${targetKey}:${expr}`);
      } else {
        resolved[targetKey] = lookup.value;
      }
    } else {
      resolved[targetKey] = expr;
    }
  }

  return {
    ok: missingReferences.length === 0,
    resolved,
    missingReferences,
  };
}

function parseConditionAtom(
  raw: string,
  workflowInputs: Record<string, unknown>,
  upstreamOutputs: Record<string, Record<string, unknown>>,
): { ok: boolean; value: unknown } {
  const token = raw.trim();
  if (token === 'true') return { ok: true, value: true };
  if (token === 'false') return { ok: true, value: false };
  if (token === 'null') return { ok: true, value: null };
  if (/^-?[0-9]+(?:\.[0-9]+)?$/.test(token)) {
    return { ok: true, value: Number(token) };
  }
  if (
    (token.startsWith("'") && token.endsWith("'")) ||
    (token.startsWith('"') && token.endsWith('"'))
  ) {
    return { ok: true, value: token.slice(1, -1) };
  }
  if (token.startsWith('$input.') || token.startsWith('$node.')) {
    const lookup = resolvePathValue(token, workflowInputs, upstreamOutputs);
    return { ok: true, value: lookup.found ? lookup.value : undefined };
  }
  return { ok: false, value: undefined };
}

function evaluateSingleComparison(
  clause: string,
  workflowInputs: Record<string, unknown>,
  upstreamOutputs: Record<string, Record<string, unknown>>,
): ConditionEvaluationResultV1 {
  const trimmed = clause.trim();
  if (!trimmed) {
    return { ok: false, matched: false, errorCode: 'empty_clause', message: 'Empty condition clause.' };
  }

  // Negated single boolean reference: !$node.check.failed
  if (trimmed.startsWith('!')) {
    const inner = evaluateSingleComparison(trimmed.slice(1), workflowInputs, upstreamOutputs);
    if (!inner.ok) return inner;
    return { ok: true, matched: !inner.matched };
  }

  const match = trimmed.match(/^(.+?)\s*(==|!=|>=|<=|>|<)\s*(.+)$/);
  if (!match) {
    const atom = parseConditionAtom(trimmed, workflowInputs, upstreamOutputs);
    if (!atom.ok) {
      return {
        ok: false,
        matched: false,
        errorCode: 'unsupported_condition_syntax',
        message: `Unsupported condition expression '${trimmed}'.`,
      };
    }
    return { ok: true, matched: Boolean(atom.value) };
  }

  const leftAtom = parseConditionAtom(match[1] ?? '', workflowInputs, upstreamOutputs);
  const rightAtom = parseConditionAtom(match[3] ?? '', workflowInputs, upstreamOutputs);
  const op = match[2];
  if (!leftAtom.ok || !rightAtom.ok) {
    return {
      ok: false,
      matched: false,
      errorCode: 'invalid_condition_operand',
      message: `Invalid operand in clause '${trimmed}'.`,
    };
  }

  const l = leftAtom.value;
  const r = rightAtom.value;
  switch (op) {
    case '==':
      return { ok: true, matched: l === r };
    case '!=':
      return { ok: true, matched: l !== r };
    case '>':
      return { ok: true, matched: typeof l === 'number' && typeof r === 'number' && l > r };
    case '>=':
      return { ok: true, matched: typeof l === 'number' && typeof r === 'number' && l >= r };
    case '<':
      return { ok: true, matched: typeof l === 'number' && typeof r === 'number' && l < r };
    case '<=':
      return { ok: true, matched: typeof l === 'number' && typeof r === 'number' && l <= r };
    default:
      return { ok: false, matched: false, errorCode: 'unsupported_operator' };
  }
}

/**
 * Deterministic, eval-free condition evaluator supporting safe comparisons,
 * `&&`, `||`, and `!` over `$input.*` and `$node.*` references.
 */
export function evaluateWorkflowConditionExpression(
  expression: string,
  workflowInputs: Record<string, unknown>,
  upstreamOutputs: Record<string, Record<string, unknown>>,
): ConditionEvaluationResultV1 {
  const trimmed = expression.trim();
  if (!trimmed || trimmed.length > 512) {
    return {
      ok: false,
      matched: false,
      errorCode: 'invalid_condition_length',
      message: 'Condition expression must be 1..512 characters.',
    };
  }
  if (/[;{}()[\]`\\]/.test(trimmed)) {
    return {
      ok: false,
      matched: false,
      errorCode: 'disallowed_condition_characters',
      message: 'Condition expression contains disallowed syntax characters.',
    };
  }

  const orBranches = trimmed.split('||');
  for (const branch of orBranches) {
    const andClauses = branch.split('&&');
    let branchMatched = true;
    for (const clause of andClauses) {
      const res = evaluateSingleComparison(clause, workflowInputs, upstreamOutputs);
      if (!res.ok) return res;
      if (!res.matched) {
        branchMatched = false;
        break;
      }
    }
    if (branchMatched) {
      return { ok: true, matched: true };
    }
  }
  return { ok: true, matched: false };
}

export function executePureWorkflowNode(
  node: WorkflowNodeDefinitionV1,
  workflowInputs: Record<string, unknown>,
  upstreamOutputs: Record<string, Record<string, unknown>>,
  approvalDecision?: { status: 'approved' | 'rejected'; approverId: string; note?: string },
): PureWorkflowNodeOutcomeV1 {
  const mapped = resolveNodeInputMappings(node, workflowInputs, upstreamOutputs);
  if (!mapped.ok) {
    return {
      nodeId: node.id,
      kind: node.kind,
      status: 'failed',
      reasonCode: 'missing_mapped_inputs',
      summary: `Missing mapped inputs: ${mapped.missingReferences.join(', ')}.`,
    };
  }

  switch (node.kind) {
    case 'condition': {
      const evalResult = evaluateWorkflowConditionExpression(
        node.conditionExpression ?? '',
        workflowInputs,
        upstreamOutputs,
      );
      if (!evalResult.ok) {
        return {
          nodeId: node.id,
          kind: 'condition',
          status: 'failed',
          reasonCode: evalResult.errorCode ?? 'condition_eval_failed',
          summary: evalResult.message ?? 'Condition evaluation failed.',
        };
      }
      return {
        nodeId: node.id,
        kind: 'condition',
        status: 'succeeded',
        output: { matched: evalResult.matched },
        reasonCode: evalResult.matched ? 'condition_true' : 'condition_false',
        summary: `Condition evaluated to ${String(evalResult.matched)}.`,
      };
    }

    case 'approval': {
      if (!approvalDecision) {
        return {
          nodeId: node.id,
          kind: 'approval',
          status: 'awaiting_approval',
          output: { approverPolicy: node.approverPolicy, mappedInputs: mapped.resolved },
          reasonCode: 'approval_required',
          summary: `Paused for human approval under policy '${node.approverPolicy ?? 'default'}'.`,
        };
      }
      if (approvalDecision.status === 'rejected') {
        return {
          nodeId: node.id,
          kind: 'approval',
          status: 'failed',
          output: {
            approved: false,
            approverId: approvalDecision.approverId,
            note: approvalDecision.note,
          },
          reasonCode: 'approval_rejected',
          summary: `Approval rejected by '${approvalDecision.approverId}'.`,
        };
      }
      return {
        nodeId: node.id,
        kind: 'approval',
        status: 'succeeded',
        output: {
          approved: true,
          approverId: approvalDecision.approverId,
          note: approvalDecision.note,
        },
        reasonCode: 'approval_granted',
        summary: `Approval granted by '${approvalDecision.approverId}'.`,
      };
    }

    case 'artifact': {
      const sha = mapped.resolved['sha256'];
      if (sha !== undefined && (typeof sha !== 'string' || !SHA256_RE.test(sha))) {
        return {
          nodeId: node.id,
          kind: 'artifact',
          status: 'failed',
          reasonCode: 'invalid_artifact_sha256',
          summary: `Artifact '${node.artifactName ?? node.id}' has an invalid SHA-256 digest.`,
        };
      }
      return {
        nodeId: node.id,
        kind: 'artifact',
        status: 'succeeded',
        output: {
          artifactName: node.artifactName,
          ...mapped.resolved,
        },
        reasonCode: 'artifact_packaged',
        summary: `Artifact reference '${node.artifactName ?? node.id}' packaged for handoff.`,
      };
    }

    default:
      return {
        nodeId: node.id,
        kind: node.kind,
        status: 'failed',
        reasonCode: 'requires_runtime_executor',
        summary: `Node kind '${node.kind}' requires an async runtime executor.`,
      };
  }
}

export function planWorkflowStageFailover(
  input: WorkflowStageFailoverInputV1,
): WorkflowStageFailoverDecisionV1 {
  const recordedAt = input.nowIso ?? new Date().toISOString();
  const idempotency =
    input.idempotencyClass ?? NODE_KIND_DEFAULT_IDEMPOTENCY[input.node.kind];

  const makeDecision = (
    action: WorkflowStageFailoverDecisionV1['action'],
    targetNodeId: string | null,
    safeToRetry: boolean,
    reasonCode: string,
    rationale: string,
    rejectedCandidates: Array<{ nodeId: string; reasonCode: string }> = [],
  ): WorkflowStageFailoverDecisionV1 => {
    const eventType: WorkflowPlacementTraceEventV1['eventType'] =
      action === 'failover_eligible_node' || action === 'retry_same_node'
        ? 'stage_failover_selected'
        : 'stage_failover_blocked';
    return Object.freeze({
      action,
      targetNodeId,
      nextAttemptNumber:
        action === 'failover_eligible_node' || action === 'retry_same_node'
          ? input.attemptCount + 1
          : input.attemptCount,
      safeToRetry,
      reasonCode,
      rationale,
      traceEvent: Object.freeze({
        eventType,
        runId: input.snapshot.runId,
        workflowId: input.snapshot.workflowId,
        stageId: input.node.id,
        fromNodeId: input.failedNodeId,
        selectedNodeId: targetNodeId,
        rejectedCandidates: Object.freeze(rejectedCandidates.map((r) => Object.freeze({ ...r }))),
        reasonCode,
        recordedAt,
      }),
    });
  };

  // 1. Never auto-retry or failover after cancellation or unknown dispatch outcome.
  if (input.outcomeStatus === 'cancelled') {
    return makeDecision(
      'fail_closed',
      null,
      false,
      'stage_cancelled',
      'Cancelled stage cannot be automatically retried or failed over.',
    );
  }

  if (input.outcomeStatus === 'unknown_dispatch_outcome') {
    return makeDecision(
      'block_and_escalate',
      null,
      false,
      'unknown_dispatch_outcome_blocked',
      'Automatic retry/failover is blocked after an unknown dispatch outcome to prevent duplicate side effects.',
    );
  }

  // 2. If already dispatched to a worker, non-idempotent or unknown-idempotency operations cannot auto-replay.
  if (input.dispatchedToWorker && idempotency !== 'idempotent') {
    return makeDecision(
      'block_and_escalate',
      null,
      false,
      `dispatched_${idempotency}_replay_blocked`,
      `Stage '${input.node.id}' was dispatched with '${idempotency}' idempotency; automatic replay is blocked.`,
    );
  }

  // 3. Enforce bounded attempts & rework iterations.
  if (input.attemptCount >= input.maxAttempts) {
    return makeDecision(
      'fail_closed',
      null,
      false,
      'max_stage_attempts_reached',
      `Stage '${input.node.id}' reached maxAttempts (${input.maxAttempts}).`,
    );
  }
  if (
    typeof input.reworkCount === 'number' &&
    typeof input.maxReworkIterations === 'number' &&
    input.reworkCount >= input.maxReworkIterations
  ) {
    return makeDecision(
      'fail_closed',
      null,
      false,
      'max_rework_iterations_reached',
      `Stage '${input.node.id}' reached maxReworkIterations (${input.maxReworkIterations}).`,
    );
  }

  // 4. Respect strict pins and strict_local data locality: never drift to another node.
  const unavailable = new Set(input.unavailableNodeIds ?? []);
  const strictPin =
    input.strictPinnedNode === true ||
    input.dataLocality === 'strict_local' ||
    (input.snapshot.placementSnapshot.scope === 'node_restricted' &&
      (input.snapshot.definition.placement.allowedNodes?.length ?? 0) <= 1);

  if (strictPin) {
    if (!unavailable.has(input.failedNodeId)) {
      return makeDecision(
        'retry_same_node',
        input.failedNodeId,
        true,
        'strict_pin_same_node_retry',
        `Retrying stage '${input.node.id}' on strictly pinned node '${input.failedNodeId}'.`,
      );
    }
    return makeDecision(
      'block_and_escalate',
      null,
      false,
      'strict_pin_node_unavailable',
      `Pinned/strict_local node '${input.failedNodeId}' is unavailable; out-of-scope drift is forbidden.`,
      [{ nodeId: input.failedNodeId, reasonCode: 'node_unavailable' }],
    );
  }

  // 5. Find another eligible node strictly within the original snapshot's eligibleNodeIds.
  const stagePlacement = input.snapshot.placementSnapshot.resolution.stages.find(
    (s) => s.nodeId === input.node.id,
  );
  const eligibleIds =
    input.snapshot.placementSnapshot.strategy === 'single_node'
      ? (input.snapshot.placementSnapshot.resolution.sharedEligibleNodeIds ?? [])
      : (stagePlacement?.eligibleNodeIds ?? []);

  const rejectedCandidates: Array<{ nodeId: string; reasonCode: string }> = [];
  for (const candidateId of eligibleIds) {
    if (candidateId === input.failedNodeId) {
      rejectedCandidates.push({ nodeId: candidateId, reasonCode: 'failed_source_node' });
      continue;
    }
    if (unavailable.has(candidateId)) {
      rejectedCandidates.push({ nodeId: candidateId, reasonCode: 'node_unavailable' });
      continue;
    }
    return makeDecision(
      'failover_eligible_node',
      candidateId,
      true,
      'eligible_in_scope_failover',
      `Failing over stage '${input.node.id}' from '${input.failedNodeId}' to eligible in-scope node '${candidateId}'.`,
      rejectedCandidates,
    );
  }

  // Fallback: retry same node if it is still available
  if (!unavailable.has(input.failedNodeId) && eligibleIds.includes(input.failedNodeId)) {
    return makeDecision(
      'retry_same_node',
      input.failedNodeId,
      true,
      'no_alternate_eligible_retry_same_node',
      `No alternate eligible node available; retrying stage '${input.node.id}' on '${input.failedNodeId}'.`,
      rejectedCandidates,
    );
  }

  return makeDecision(
    'fail_closed',
    null,
    false,
    'no_eligible_failover_node',
    `No eligible in-scope node available for stage '${input.node.id}'.`,
    rejectedCandidates,
  );
}
