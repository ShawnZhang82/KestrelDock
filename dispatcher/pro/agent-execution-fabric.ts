/**
 * P14.1 + P14.2 Pro Agent Execution Fabric runtime implementation.
 *
 * Bridges the pure TaskContract (P14.1) and AgentRuntimeState / BudgetTracker /
 * ToolReplayGuard / ExecutionEvent (P14.2) modules into KestrelDock Core through
 * the Core-owned ExecutionFabricHook interface injected by dispatcher/runtime.ts.
 */
import crypto from 'node:crypto';
import type {
  AgentBudgetLimits,
  AgentExecutionCheckpointRecord,
  AgentPlanStepRecord,
  AgentRuntimeSessionHook,
  AgentToolCallCheckpoint,
  AssembledContextSummary,
  BudgetCheckOutcome,
  ClassifiedFailureRecord,
  DelegationArtifactRefInput,
  DelegationCandidateInput,
  DelegationEvaluationOutcome,
  DelegationPolicyInput,
  DelegationUsageInput,
  DeterministicValidatorInput,
  EvaluatorAgentVerdictInput,
  ExecutionFabricHook,
  ExecutionFailureSignalInput,
  PersistedAgentLocalPlanRecord,
  PersistedRecoveryPlanRecord,
  PersistedTaskContractRecord,
  PersistedVerificationResultRecord,
  RecoveryAttemptStateInput,
  RecoveryPolicyInput,
  ReplaySafetyDecision,
  ResolveTaskContractResult,
  ScopedContextEntryRecord,
} from '../core/execution-fabric-hook.js';
import type { DispatchRequest, PermissionTier, RoleDefinition, WriteAccess } from '../core/types.js';
import {
  AgentBudgetTracker,
  TERMINAL_AGENT_RUN_STATES,
  assertAgentRunTransition,
  canTransitionAgentRunState,
  createAgentExecutionEvent,
  evaluateToolCallReplay,
  type AgentExecutionEventV1,
  type AgentRunState,
  type AgentStopReason,
  type AgentToolCallRecordV1,
  type AgentToolCallState,
  type ToolIdempotencyClass,
} from './agent-runtime-state.js';
import {
  assembleBoundedContext,
  type ContextEntryInputV1,
} from './context-assembler.js';
import {
  createAgentLocalPlan,
  evaluateDelegationRequest,
  reviseAgentLocalPlan,
  type AgentLocalPlanV1,
  type AgentPlanStepV1,
} from './delegation-guard.js';
import {
  classifyExecutionFailure,
  planRecoveryAction,
  verifyTaskResultAgainstContract,
  type DeterministicValidatorSpecV1,
  type RunAcceptanceDecisionV1,
} from './result-verifier.js';
import {
  TASK_CONTRACT_SCHEMA_VERSION,
  freezeTaskContractSnapshot,
  fromLegacyDispatchRequest,
  validateChildContractInheritance,
  validateTaskContractV1,
  type TaskBudgetV1,
  type TaskContractV1,
  type TaskInputReferenceV1,
} from './task-contract.js';

const PERMISSION_TIER_RANK: Readonly<Record<PermissionTier, number>> = {
  read: 0,
  write: 1,
  execute: 2,
  deploy: 3,
  admin: 4,
};

const WRITE_ACCESS_RANK: Readonly<Record<WriteAccess, number>> = {
  none: 0,
  artifacts_only: 1,
  isolated_worktree: 2,
  workspace_direct: 3,
};

const DEFAULT_MAX_TOOL_CALLS = 128;
const DEFAULT_MAX_TOKENS = 1_000_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENCY = 4;

const IDEMPOTENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'fs_read',
  'fs_list',
  'fs_find',
  'rg_search',
  'repo_snapshot',
  'git_diff_bundle',
  'local_rag_retrieve',
  'office_extract',
  'sys_info',
  'custom_tool_list',
  'ops_node_health',
  'ops_node_inventory',
]);

const NON_IDEMPOTENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'fs_write',
  'fs_edit',
  'fs_mkdir',
  'shell_exec',
  'office_create_docx',
  'office_create_xlsx',
  'office_create_pptx',
  'custom_tool_create',
  'custom_tool_run',
  'custom_tool_delete',
  'ops_deploy_preflight',
  'ops_deploy_release',
  'ops_node_migrate_layout',
]);

export function classifyToolIdempotency(toolName: string): ToolIdempotencyClass {
  if (IDEMPOTENT_TOOL_NAMES.has(toolName)) return 'idempotent';
  if (NON_IDEMPOTENT_TOOL_NAMES.has(toolName)) return 'non_idempotent';
  return 'unknown';
}

function resolveEffectiveLimits(
  budget: TaskBudgetV1,
  role?: RoleDefinition,
  timeoutSecondsFallback?: number,
): AgentBudgetLimits {
  const roleMaxTurns = role ? Math.max(1, role.max_turns) : 16;
  const roleMaxRetries = role ? Math.max(0, role.max_retries) : 2;
  const roleWallMs = Math.max(1000, (timeoutSecondsFallback ?? role?.timeout_seconds ?? 300) * 1000);

  return Object.freeze({
    maxTurns: budget.maxTurns !== undefined ? Math.min(budget.maxTurns, roleMaxTurns) : roleMaxTurns,
    maxToolCalls: budget.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS,
    maxWallTimeMs: budget.maxWallTimeMs !== undefined ? Math.min(budget.maxWallTimeMs, roleWallMs) : roleWallMs,
    maxTokens: budget.maxTokens ?? DEFAULT_MAX_TOKENS,
    maxOutputBytes: budget.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    maxConcurrency: budget.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
    maxRetries: budget.maxRetries !== undefined ? Math.min(budget.maxRetries, roleMaxRetries) : roleMaxRetries,
  });
}

function checkContractAgainstRolePolicy(contract: TaskContractV1, role: RoleDefinition): string[] {
  const violations: string[] = [];
  const roleTier: PermissionTier = role.permission_tier ?? 'read';
  if (PERMISSION_TIER_RANK[contract.permissionScope.maxTier] > PERMISSION_TIER_RANK[roleTier]) {
    violations.push(
      `permissionScope.maxTier '${contract.permissionScope.maxTier}' exceeds role '${role.id}' tier '${roleTier}'`,
    );
  }
  if (WRITE_ACCESS_RANK[contract.permissionScope.writeAccess] > WRITE_ACCESS_RANK[role.write_access]) {
    violations.push(
      `permissionScope.writeAccess '${contract.permissionScope.writeAccess}' exceeds role '${role.id}' write_access '${role.write_access}'`,
    );
  }
  if (role.data_policy === 'local_only' && contract.dataPolicy !== 'local_only') {
    violations.push(
      `dataPolicy '${contract.dataPolicy}' relaxes role '${role.id}' data_policy 'local_only'`,
    );
  }
  if (contract.permissionScope.allowedTools && role.tools.length > 0) {
    const allowedSet = new Set(role.tools);
    const extra = contract.permissionScope.allowedTools.filter((tool) => !allowedSet.has(tool));
    if (extra.length > 0) {
      violations.push(
        `permissionScope.allowedTools includes tools not allowed by role '${role.id}': ${extra.join(', ')}`,
      );
    }
  }
  return violations;
}

function parseContractFromJson(contractJson: string): TaskContractV1 | null {
  try {
    const parsed = JSON.parse(contractJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const candidate = parsed as TaskContractV1;
    const validated = validateTaskContractV1(candidate);
    return validated.ok ? candidate : null;
  } catch {
    return null;
  }
}

function mapToolOutcomeToState(
  outcome: 'succeeded' | 'failed' | 'denied' | 'timed_out' | 'cancelled' | 'unknown_outcome',
): AgentToolCallState {
  if (outcome === 'succeeded') return 'succeeded';
  if (outcome === 'cancelled') return 'cancelled';
  if (outcome === 'unknown_outcome' || outcome === 'timed_out') return 'unknown_outcome';
  return 'failed';
}

function normalizeEventType(raw: string): AgentExecutionEventV1['eventType'] {
  if (
    raw === 'run_state_changed'
    || raw === 'turn_state_changed'
    || raw === 'tool_call_state_changed'
    || raw === 'checkpoint_saved'
    || raw === 'budget_exceeded'
  ) {
    return raw;
  }
  return 'run_state_changed';
}

class ProAgentRuntimeSession implements AgentRuntimeSessionHook {
  public readonly runId: string;
  public readonly contractId: string;
  public readonly limits: AgentBudgetLimits;
  private readonly startedAtMs: number;
  private readonly tracker: AgentBudgetTracker;
  private state: AgentRunState;
  private stopReason: AgentStopReason | undefined;
  private readonly toolCalls = new Map<string, AgentToolCallRecordV1>();

  constructor(params: {
    runId: string;
    contractId: string;
    limits: AgentBudgetLimits;
    startedAtMs: number;
    previousCheckpoint?: AgentExecutionCheckpointRecord | null;
  }) {
    this.runId = params.runId;
    this.contractId = params.contractId;
    this.limits = params.limits;
    this.startedAtMs = params.startedAtMs;
    this.tracker = new AgentBudgetTracker(params.limits, params.startedAtMs);
    this.state = 'created';

    if (params.previousCheckpoint) {
      for (const tc of params.previousCheckpoint.toolCalls) {
        this.toolCalls.set(tc.callId, {
          callId: tc.callId,
          toolName: tc.toolName,
          idempotency: tc.idempotency,
          state: tc.state as AgentToolCallState,
          attempt: tc.attempt,
          ...(tc.startedAt ? { startedAt: tc.startedAt } : {}),
          ...(tc.finishedAt ? { finishedAt: tc.finishedAt } : {}),
        });
      }
    }
  }

  public getState(): string {
    return this.state;
  }

  public getStopReason(): string | undefined {
    return this.stopReason;
  }

  public transition(toState: string, stopReason?: string): void {
    const next = toState as AgentRunState;
    if (this.state === next) {
      if (stopReason) this.stopReason = stopReason as AgentStopReason;
      return;
    }
    if (TERMINAL_AGENT_RUN_STATES.has(this.state)) {
      return;
    }
    if (!canTransitionAgentRunState(this.state, next)) {
      // Allow moving through `running` when jumping from `created` directly to terminal states like `completed`/`timed_out`
      if (this.state === 'created' && canTransitionAgentRunState('running', next)) {
        assertAgentRunTransition('created', 'running');
        this.state = 'running';
      } else if (this.state === 'waiting_tool' && canTransitionAgentRunState('running', next)) {
        assertAgentRunTransition('waiting_tool', 'running');
        this.state = 'running';
      }
    }
    assertAgentRunTransition(this.state, next);
    this.state = next;
    if (stopReason) {
      this.stopReason = stopReason as AgentStopReason;
    }
  }

  public checkBeforeTurn(elapsedMs: number): BudgetCheckOutcome {
    const nowMs = this.startedAtMs + Math.max(0, elapsedMs);
    const check = this.tracker.check(nowMs);
    if (!check.withinBudget) {
      this.stopReason = check.stopReason ?? undefined;
      return {
        allowed: false,
        stopReason: check.stopReason ?? undefined,
        reason: `Agent execution budget exceeded before turn (${check.stopReason ?? 'limit_reached'})`,
      };
    }
    const usage = this.tracker.getUsage(nowMs);
    if (usage.turns >= this.limits.maxTurns) {
      this.stopReason = 'turn_limit_reached';
      return {
        allowed: false,
        stopReason: 'turn_limit_reached',
        reason: `Agent turn limit reached (${this.limits.maxTurns})`,
      };
    }
    return { allowed: true };
  }

  public recordTurnUsage(tokensDelta: number, elapsedMs: number): BudgetCheckOutcome {
    const nowMs = this.startedAtMs + Math.max(0, elapsedMs);
    const turnCheck = this.tracker.recordTurn(nowMs);
    if (!turnCheck.withinBudget) {
      this.stopReason = turnCheck.stopReason ?? undefined;
      return {
        allowed: false,
        stopReason: turnCheck.stopReason ?? undefined,
        reason: `Agent turn budget exceeded (${turnCheck.stopReason ?? 'turn_limit_reached'})`,
      };
    }
    const tokenCheck = this.tracker.recordTokens(tokensDelta, nowMs);
    if (!tokenCheck.withinBudget) {
      this.stopReason = tokenCheck.stopReason ?? undefined;
      return {
        allowed: false,
        stopReason: tokenCheck.stopReason ?? undefined,
        reason: `Agent token/wall budget exceeded (${tokenCheck.stopReason ?? 'token_limit_reached'})`,
      };
    }
    return { allowed: true };
  }

  public beginToolCall(
    callId: string,
    toolName: string,
    elapsedMs: number,
  ): BudgetCheckOutcome & { idempotency: ToolIdempotencyClass } {
    const idempotency = classifyToolIdempotency(toolName);
    const nowMs = this.startedAtMs + Math.max(0, elapsedMs);
    const check = this.tracker.recordToolCall(nowMs);
    if (!check.withinBudget) {
      this.stopReason = check.stopReason ?? undefined;
      return {
        allowed: false,
        idempotency,
        stopReason: check.stopReason ?? undefined,
        reason: `Agent tool call budget exceeded (${check.stopReason ?? 'tool_call_limit_reached'})`,
      };
    }
    const prev = this.toolCalls.get(callId);
    this.toolCalls.set(callId, {
      callId,
      toolName,
      idempotency,
      state: 'dispatched',
      attempt: (prev?.attempt ?? 0) + 1,
      startedAt: new Date(nowMs).toISOString(),
    });
    if (canTransitionAgentRunState(this.state, 'waiting_tool')) {
      this.state = 'waiting_tool';
    }
    return { allowed: true, idempotency };
  }

  public finishToolCall(
    callId: string,
    outcome: 'succeeded' | 'failed' | 'denied' | 'timed_out' | 'cancelled' | 'unknown_outcome',
    outputBytesDelta: number,
    elapsedMs: number,
  ): BudgetCheckOutcome {
    const nowMs = this.startedAtMs + Math.max(0, elapsedMs);
    const existing = this.toolCalls.get(callId);
    if (existing) {
      this.toolCalls.set(callId, {
        ...existing,
        state: mapToolOutcomeToState(outcome),
        finishedAt: new Date(nowMs).toISOString(),
      });
    }
    if (this.state === 'waiting_tool' && canTransitionAgentRunState('waiting_tool', 'running')) {
      this.state = 'running';
    }
    return this.recordOutputBytes(outputBytesDelta, elapsedMs);
  }

  public recordOutputBytes(bytesDelta: number, elapsedMs: number): BudgetCheckOutcome {
    const nowMs = this.startedAtMs + Math.max(0, elapsedMs);
    const check = this.tracker.recordOutputBytes(bytesDelta, nowMs);
    if (!check.withinBudget) {
      this.stopReason = check.stopReason ?? undefined;
      return {
        allowed: false,
        stopReason: check.stopReason ?? undefined,
        reason: `Agent output size budget exceeded (${check.stopReason ?? 'output_size_limit_reached'})`,
      };
    }
    return { allowed: true };
  }

  public syncExternalUsage(
    usage: { turns?: number; toolCalls?: number; tokens?: number; outputBytes?: number },
    elapsedMs: number,
  ): void {
    const nowMs = this.startedAtMs + Math.max(0, elapsedMs);
    const current = this.tracker.getUsage(nowMs);
    if (current.turns === 0 && typeof usage.turns === 'number' && usage.turns > 0) {
      const turns = Math.floor(usage.turns);
      for (let i = 0; i < turns; i += 1) {
        this.tracker.recordTurn(nowMs);
      }
    }
    if (current.toolCalls === 0 && typeof usage.toolCalls === 'number' && usage.toolCalls > 0) {
      const calls = Math.floor(usage.toolCalls);
      for (let i = 0; i < calls; i += 1) {
        this.tracker.recordToolCall(nowMs);
      }
    }
    if (current.tokens === 0 && typeof usage.tokens === 'number' && usage.tokens > 0) {
      this.tracker.recordTokens(Math.floor(usage.tokens), nowMs);
    }
    if (current.outputBytes === 0 && typeof usage.outputBytes === 'number' && usage.outputBytes > 0) {
      this.tracker.recordOutputBytes(Math.floor(usage.outputBytes), nowMs);
    }
  }

  public recordRetry(elapsedMs: number): BudgetCheckOutcome {
    const nowMs = this.startedAtMs + Math.max(0, elapsedMs);
    const check = this.tracker.recordRetry(nowMs);
    if (!check.withinBudget) {
      this.stopReason = check.stopReason ?? undefined;
      return {
        allowed: false,
        stopReason: check.stopReason ?? undefined,
        reason: `Agent retry budget exhausted (${check.stopReason ?? 'retry_budget_exhausted'})`,
      };
    }
    return { allowed: true };
  }

  public evaluateToolReplay(callId: string): ReplaySafetyDecision {
    const rec = this.toolCalls.get(callId);
    if (!rec) {
      return {
        allowed: true,
        reasonCode: 'not_dispatched',
        reason: `Tool call '${callId}' has not been dispatched yet`,
      };
    }
    const decision = evaluateToolCallReplay(rec);
    return {
      allowed: decision.allowed,
      reasonCode: decision.reasonCode,
      reason: decision.allowed
        ? `Tool call '${rec.toolName}' replay permitted (${decision.reasonCode})`
        : `Tool call '${rec.toolName}' replay blocked (${decision.reasonCode})`,
    };
  }

  public sanitizeExecutionEvent(
    eventType: string,
    details: Record<string, unknown>,
    state?: string,
  ): Record<string, unknown> {
    const event = createAgentExecutionEvent({
      runId: this.runId,
      contractId: this.contractId,
      eventType: normalizeEventType(eventType),
      state: state ?? this.state,
      ...(this.stopReason ? { stopReason: this.stopReason } : {}),
      details,
    });
    return event as unknown as Record<string, unknown>;
  }

  public getCheckpoint(elapsedMs: number): AgentExecutionCheckpointRecord {
    const nowMs = this.startedAtMs + Math.max(0, elapsedMs);
    const usage = this.tracker.getUsage(nowMs);
    const toolCalls: AgentToolCallCheckpoint[] = Array.from(this.toolCalls.values()).map((tc) => ({
      callId: tc.callId,
      toolName: tc.toolName,
      idempotency: tc.idempotency,
      state: tc.state,
      attempt: tc.attempt,
      ...(tc.startedAt ? { startedAt: tc.startedAt } : {}),
      ...(tc.finishedAt ? { finishedAt: tc.finishedAt } : {}),
    }));
    const checkpoint: AgentExecutionCheckpointRecord = {
      schemaVersion: 1,
      runId: this.runId,
      contractId: this.contractId,
      state: this.state,
      ...(this.stopReason ? { stopReason: this.stopReason } : {}),
      turnsUsed: usage.turns,
      toolCallsUsed: usage.toolCalls,
      tokensUsed: usage.tokens,
      outputBytesUsed: usage.outputBytes,
      retriesUsed: usage.retries,
      elapsedMs: usage.wallTimeMs,
      toolCalls,
      resumable: false,
      updatedAt: new Date(nowMs).toISOString(),
    };
    const safety = evaluateCheckpointResumeSafety(checkpoint);
    return {
      ...checkpoint,
      resumable: safety.allowed,
    };
  }
}

export function evaluateCheckpointResumeSafety(
  checkpoint: AgentExecutionCheckpointRecord,
): ReplaySafetyDecision {
  if (TERMINAL_AGENT_RUN_STATES.has(checkpoint.state as AgentRunState)) {
    return {
      allowed: false,
      reasonCode: 'terminal_run_state',
      reason: `Agent run is already in terminal state '${checkpoint.state}'`,
    };
  }
  for (const tc of checkpoint.toolCalls) {
    if (tc.state === 'succeeded' || tc.state === 'pending') continue;
    const replay = evaluateToolCallReplay({
      callId: tc.callId,
      toolName: tc.toolName,
      idempotency: tc.idempotency,
      state: tc.state as AgentToolCallState,
      attempt: tc.attempt,
      startedAt: tc.startedAt,
      finishedAt: tc.finishedAt,
    });
    if (!replay.allowed) {
      return {
        allowed: false,
        reasonCode: replay.reasonCode,
        reason: `Automatic resume blocked because tool '${tc.toolName}' (${tc.callId}) has non-replayable state '${tc.state}' (${replay.reasonCode})`,
      };
    }
  }
  return {
    allowed: true,
    reasonCode: 'safe_to_resume',
    reason: 'Checkpoint contains no unverified non-idempotent side effects',
  };
}

export class ProAgentExecutionFabric implements ExecutionFabricHook {
  public resolveAndFreezeContract(input: {
    rawContract?: unknown;
    legacyRequest: DispatchRequest;
    role: RoleDefinition;
    defaultContractId: string;
    parentContractJson?: string | null;
    nowIso?: string;
  }): ResolveTaskContractResult {
    let contract: TaskContractV1;

    if (input.rawContract !== undefined) {
      if (!input.rawContract || typeof input.rawContract !== 'object' || Array.isArray(input.rawContract)) {
        return {
          ok: false,
          code: 'invalid_task_contract',
          message: 'Invalid task_contract: must be a JSON object',
          violations: ['task_contract: must be a JSON object'],
        };
      }
      const candidate = input.rawContract as TaskContractV1;
      const validated = validateTaskContractV1(candidate);
      if (!validated.ok) {
        return {
          ok: false,
          code: 'invalid_task_contract',
          message: `Invalid task_contract: ${validated.issues.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
          violations: validated.issues.map((e) => `${e.path}: ${e.message}`),
        };
      }
      contract = candidate;
    } else {
      contract = fromLegacyDispatchRequest(input.legacyRequest, {
        contractId: input.defaultContractId,
        defaultDataPolicy: input.role.data_policy,
        defaultPermissionScope: {
          maxTier: input.role.permission_tier ?? 'read',
          writeAccess: input.role.write_access,
          allowNetworkEgress: false,
          ...(input.role.tools.length > 0 ? { allowedTools: [...input.role.tools] } : {}),
        },
      });
      const validatedLegacy = validateTaskContractV1(contract);
      if (!validatedLegacy.ok) {
        return {
          ok: false,
          code: 'invalid_task_contract',
          message: `Adapted legacy task_contract is invalid: ${validatedLegacy.issues.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
          violations: validatedLegacy.issues.map((e) => `${e.path}: ${e.message}`),
        };
      }
    }

    const roleViolations = checkContractAgainstRolePolicy(contract, input.role);
    if (roleViolations.length > 0) {
      return {
        ok: false,
        code: 'contract_exceeds_role_policy',
        message: `TaskContract exceeds role policy: ${roleViolations.join('; ')}`,
        violations: roleViolations,
      };
    }

    if (input.parentContractJson) {
      const parentContract = parseContractFromJson(input.parentContractJson);
      if (!parentContract) {
        return {
          ok: false,
          code: 'invalid_parent_contract',
          message: 'Parent task contract could not be parsed for inheritance verification',
          violations: ['parentContractJson'],
        };
      }
      const inheritance = validateChildContractInheritance(parentContract, contract);
      if (!inheritance.ok) {
        return {
          ok: false,
          code: 'child_contract_escalation',
          message: `Child task contract widens parent constraints: ${inheritance.violations.map((v) => v.message).join('; ')}`,
          violations: inheritance.violations.map((v) => `${v.code}:${v.field}`),
        };
      }
    }

    const frozen = freezeTaskContractSnapshot(
      contract,
      input.nowIso ? { frozenAt: input.nowIso } : undefined,
    );
    const budget = resolveEffectiveLimits(
      frozen.contract.budget,
      input.role,
      input.legacyRequest.timeout_seconds,
    );

    const record: PersistedTaskContractRecord = {
      schemaVersion: 1,
      contractId: frozen.contractId,
      contractHash: frozen.contractHash,
      frozenAt: frozen.frozenAt,
      executionMode: frozen.contract.executionMode,
      placementScope: frozen.contract.placement.scope,
      placementStrategy: frozen.contract.placement.strategy,
      contractJson: JSON.stringify(frozen.contract),
    };

    return { ok: true, record, budget };
  }

  public createRuntimeSession(input: {
    runId: string;
    contractRecord: PersistedTaskContractRecord;
    role: RoleDefinition;
    timeoutSeconds?: number;
    startedAtMs: number;
    previousCheckpoint?: AgentExecutionCheckpointRecord | null;
  }): AgentRuntimeSessionHook {
    const parsed = parseContractFromJson(input.contractRecord.contractJson);
    const limits = resolveEffectiveLimits(parsed?.budget ?? {}, input.role, input.timeoutSeconds);
    return new ProAgentRuntimeSession({
      runId: input.runId,
      contractId: input.contractRecord.contractId,
      limits,
      startedAtMs: input.startedAtMs,
      previousCheckpoint: input.previousCheckpoint,
    });
  }

  public evaluateResumeSafety(checkpoint: AgentExecutionCheckpointRecord): ReplaySafetyDecision {
    return evaluateCheckpointResumeSafety(checkpoint);
  }

  public createOrReviseLocalPlan(input: {
    runId: string;
    contractRecord: PersistedTaskContractRecord;
    previousPlan?: PersistedAgentLocalPlanRecord | null;
    planId?: string;
    steps: readonly AgentPlanStepRecord[];
    revisionReason?: string;
    maxRevisions?: number;
    nowIso?: string;
  }): { ok: true; plan: PersistedAgentLocalPlanRecord } | { ok: false; code: string; message: string } {
    const contract = parseContractFromJson(input.contractRecord.contractJson);
    if (!contract) {
      return {
        ok: false,
        code: 'invalid_task_contract',
        message: 'Cannot create or revise local plan without a valid frozen TaskContractV1',
      };
    }
    const mutableSteps: AgentPlanStepV1[] = input.steps.map((s) => ({
      stepId: s.stepId,
      title: s.title,
      kind: s.kind,
      status: s.status,
      ...(s.targetAgentId ? { targetAgentId: s.targetAgentId } : {}),
      ...(s.toolName ? { toolName: s.toolName } : {}),
      ...(s.observation ? { observation: s.observation } : {}),
    }));
    try {
      const plan: AgentLocalPlanV1 = input.previousPlan
        ? reviseAgentLocalPlan(input.previousPlan as unknown as AgentLocalPlanV1, {
            steps: mutableSteps,
            revisionReason: input.revisionReason ?? 'Updated local execution plan',
            maxRevisions: input.maxRevisions,
            nowIso: input.nowIso,
          })
        : createAgentLocalPlan({
            planId: input.planId ?? `plan_${crypto.randomBytes(6).toString('hex')}`,
            runId: input.runId,
            contract,
            steps: mutableSteps,
            nowIso: input.nowIso,
          });
      return {
        ok: true,
        plan: {
          schemaVersion: 1,
          planId: plan.planId,
          runId: plan.runId,
          contractId: plan.contractId,
          revision: plan.revision,
          steps: plan.steps.map((step) => ({ ...step })),
          ...(plan.revisionReason ? { revisionReason: plan.revisionReason } : {}),
          updatedAt: plan.updatedAt,
          planHash: plan.planHash,
        },
      };
    } catch (err) {
      return {
        ok: false,
        code: 'invalid_local_plan',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public evaluateDelegation(input: {
    parentContractRecord: PersistedTaskContractRecord;
    childContractRaw?: unknown;
    childObjective: string;
    childRole: RoleDefinition;
    targetAgent: DelegationCandidateInput | null;
    traceContext: {
      traceId: string;
      parentRunId: string;
      correlationId?: string;
      workflowId?: string;
      depth: number;
    };
    artifactReferences?: readonly DelegationArtifactRefInput[];
    transportChannel?: 'kdk_dispatcher' | 'direct_http' | 'direct_socket' | 'peer_rpc';
    directEndpointUrl?: string;
    delegationAuthorized?: boolean;
    requestedBoundaryChange?: boolean;
    usage: DelegationUsageInput;
    policy: DelegationPolicyInput;
    nowIso?: string;
  }): DelegationEvaluationOutcome {
    const decidedAt = input.nowIso ?? new Date().toISOString();
    const parentContract = parseContractFromJson(input.parentContractRecord.contractJson);
    if (!parentContract) {
      return {
        decision: 'denied',
        issues: [
          {
            code: 'invalid_parent_contract',
            path: 'parentContract',
            message: 'Parent task does not have a valid frozen TaskContractV1',
          },
        ],
        decidedAt,
      };
    }

    let childContract: TaskContractV1;
    if (input.childContractRaw !== undefined) {
      if (!input.childContractRaw || typeof input.childContractRaw !== 'object' || Array.isArray(input.childContractRaw)) {
        return {
          decision: 'denied',
          issues: [
            {
              code: 'invalid_child_contract',
              path: 'childContract',
              message: 'Child task_contract must be a plain object',
            },
          ],
          decidedAt,
        };
      }
      childContract = input.childContractRaw as TaskContractV1;
    } else {
      const roleTier: PermissionTier = input.childRole.permission_tier ?? 'read';
      const minTier: PermissionTier =
        PERMISSION_TIER_RANK[roleTier] <= PERMISSION_TIER_RANK[parentContract.permissionScope.maxTier]
          ? roleTier
          : parentContract.permissionScope.maxTier;
      const minWriteAccess: WriteAccess =
        WRITE_ACCESS_RANK[input.childRole.write_access] <= WRITE_ACCESS_RANK[parentContract.permissionScope.writeAccess]
          ? input.childRole.write_access
          : parentContract.permissionScope.writeAccess;

      let allowedTools: string[] | undefined;
      if (parentContract.permissionScope.allowedTools && input.childRole.tools.length > 0) {
        const roleSet = new Set(input.childRole.tools);
        const intersection = parentContract.permissionScope.allowedTools.filter((t) => roleSet.has(t));
        allowedTools = intersection.length > 0 ? intersection : undefined;
      } else if (parentContract.permissionScope.allowedTools) {
        allowedTools = [...parentContract.permissionScope.allowedTools];
      } else if (input.childRole.tools.length > 0) {
        allowedTools = [...input.childRole.tools];
      }

      const dataPolicy =
        parentContract.dataPolicy === 'local_only' || input.childRole.data_policy === 'local_only'
          ? 'local_only'
          : 'cloud_allowed';

      const inheritedBudget: TaskBudgetV1 = {
        ...(parentContract.budget.maxTurns !== undefined
          ? { maxTurns: Math.min(parentContract.budget.maxTurns, Math.max(1, input.childRole.max_turns)) }
          : { maxTurns: Math.max(1, input.childRole.max_turns) }),
        ...(parentContract.budget.maxToolCalls !== undefined
          ? { maxToolCalls: parentContract.budget.maxToolCalls }
          : {}),
        ...(parentContract.budget.maxWallTimeMs !== undefined
          ? { maxWallTimeMs: Math.min(parentContract.budget.maxWallTimeMs, input.childRole.timeout_seconds * 1000) }
          : { maxWallTimeMs: input.childRole.timeout_seconds * 1000 }),
        ...(parentContract.budget.maxTokens !== undefined ? { maxTokens: parentContract.budget.maxTokens } : {}),
        ...(parentContract.budget.maxOutputBytes !== undefined
          ? { maxOutputBytes: parentContract.budget.maxOutputBytes }
          : {}),
        ...(parentContract.budget.maxConcurrency !== undefined
          ? { maxConcurrency: parentContract.budget.maxConcurrency }
          : {}),
        ...(parentContract.budget.maxRetries !== undefined
          ? { maxRetries: Math.min(parentContract.budget.maxRetries, input.childRole.max_retries) }
          : { maxRetries: input.childRole.max_retries }),
      };

      const isDeterministic =
        input.childRole.adapter === 'tool_worker'
        || input.childRole.id === 'general/tool_runner';

      childContract = {
        schemaVersion: TASK_CONTRACT_SCHEMA_VERSION,
        contractId: `ctr_child_${crypto.randomBytes(6).toString('hex')}`,
        parentContractId: parentContract.contractId,
        objective: input.childObjective,
        inputReferences: (input.artifactReferences ?? []).map((r) => ({ ...r })),
        acceptanceCriteria: [...parentContract.acceptanceCriteria],
        executionMode: isDeterministic ? 'deterministic' : 'agent',
        selector: input.targetAgent
          ? {
              agentId: input.targetAgent.agentId,
              ...(input.targetAgent.activeVersion ? { agentVersion: input.targetAgent.activeVersion } : {}),
            }
          : { role: input.childRole.id },
        placement: {
          ...parentContract.placement,
          ...(parentContract.placement.allowedNodes ? { allowedNodes: [...parentContract.placement.allowedNodes] } : {}),
          ...(parentContract.placement.allowedPools ? { allowedPools: [...parentContract.placement.allowedPools] } : {}),
          ...(parentContract.placement.allowedTrustZones
            ? { allowedTrustZones: [...parentContract.placement.allowedTrustZones] }
            : {}),
        },
        budget: inheritedBudget,
        dataPolicy,
        permissionScope: {
          maxTier: minTier,
          writeAccess: minWriteAccess,
          allowNetworkEgress: false,
          ...(allowedTools ? { allowedTools } : {}),
        },
        ...(parentContract.deadlineAt ? { deadlineAt: parentContract.deadlineAt } : {}),
        constraintAuthorities: {
          objective: 'parent_contract',
          acceptanceCriteria: 'parent_contract',
          executionMode: 'platform_default',
          placement: 'parent_contract',
          budget: 'parent_contract',
          dataPolicy: 'parent_contract',
          permissionScope: 'parent_contract',
        },
      };
    }

    const decision = evaluateDelegationRequest(
      {
        parentContract,
        childContract,
        targetAgent: input.targetAgent ? { ...input.targetAgent } : null,
        traceContext: { ...input.traceContext },
        artifactReferences: input.artifactReferences?.map((r): TaskInputReferenceV1 => ({ ...r })),
        transportChannel: input.transportChannel,
        directEndpointUrl: input.directEndpointUrl,
        delegationAuthorized: input.delegationAuthorized,
        requestedBoundaryChange: input.requestedBoundaryChange,
        nowIso: decidedAt,
      },
      { ...input.usage },
      { ...input.policy, allowedTransportChannel: 'kdk_dispatcher' },
    );

    if (decision.decision !== 'approved' || !decision.envelope) {
      return {
        decision: decision.decision,
        ...(decision.escalationReason ? { escalationReason: decision.escalationReason } : {}),
        issues: decision.issues.map((i) => ({ ...i })),
        decidedAt: decision.decidedAt,
      };
    }

    const roleViolations = checkContractAgainstRolePolicy(childContract, input.childRole);
    if (roleViolations.length > 0) {
      return {
        decision: 'denied',
        issues: roleViolations.map((msg) => ({
          code: 'contract_exceeds_role_policy',
          path: 'childContract.permissionScope',
          message: msg,
        })),
        decidedAt: decision.decidedAt,
      };
    }

    const snap = decision.envelope.childContractSnapshot;
    const childContractRecord: PersistedTaskContractRecord = {
      schemaVersion: 1,
      contractId: snap.contractId,
      contractHash: snap.contractHash,
      frozenAt: snap.frozenAt,
      executionMode: snap.contract.executionMode,
      placementScope: snap.contract.placement.scope,
      placementStrategy: snap.contract.placement.strategy,
      contractJson: JSON.stringify(snap.contract),
    };

    return {
      decision: 'approved',
      issues: [],
      childContract: snap.contract as unknown as Record<string, unknown>,
      childContractRecord,
      envelopeHash: decision.envelope.envelopeHash,
      targetAgentId: decision.envelope.targetAgentId,
      ...(decision.envelope.targetAgentVersion ? { targetAgentVersion: decision.envelope.targetAgentVersion } : {}),
      nextDepth: decision.envelope.propagatedTrace.depth,
      propagatedArtifactRefs: decision.envelope.artifactReferences.map((r) => ({ ...r })),
      decidedAt: decision.decidedAt,
    };
  }

  public assembleContext(input: {
    entries: readonly ScopedContextEntryRecord[];
    tenantId: string | null;
    runId: string;
    agentId?: string;
    workflowId?: string;
    allowLongTermMemory?: boolean;
    maxEntries?: number;
    maxTotalBytes?: number;
    maxEntryBytes?: number;
    nowMs?: number;
  }): AssembledContextSummary {
    const contextInputs: ContextEntryInputV1[] = input.entries.map((entry) => ({
      id: entry.id,
      scope: entry.scope,
      tenantId: entry.tenantId,
      ...(entry.runId ? { runId: entry.runId } : {}),
      ...(entry.agentId ? { agentId: entry.agentId } : {}),
      ...(entry.workflowId ? { workflowId: entry.workflowId } : {}),
      ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
      ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
      provenance: { ...entry.provenance },
      payload:
        entry.payload.kind === 'structured_summary'
          ? {
              kind: 'structured_summary' as const,
              title: entry.payload.title,
              summary: entry.payload.summary,
              ...(entry.payload.tags ? { tags: [...entry.payload.tags] } : {}),
            }
          : entry.payload.kind === 'artifact_ref'
            ? { ...entry.payload }
            : { ...entry.payload },
    }));

    const bundle = assembleBoundedContext(contextInputs, {
      tenantId: input.tenantId,
      runId: input.runId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.workflowId ? { workflowId: input.workflowId } : {}),
      allowLongTermMemory: input.allowLongTermMemory,
      maxEntries: input.maxEntries,
      maxTotalBytes: input.maxTotalBytes,
      maxEntryBytes: input.maxEntryBytes,
      nowMs: input.nowMs,
    });

    return {
      schemaVersion: 1,
      bundleHash: bundle.bundleHash,
      entries: bundle.entries.map((item) => ({
        id: item.id,
        scope: item.scope,
        kind: item.kind,
        priority: item.priority,
        byteLength: item.byteLength,
        truncated: item.truncated,
        provenance: { ...item.provenance },
        payload: item.payload,
      })),
      rejected: bundle.rejected.map((r) => ({
        id: r.id,
        scope: r.scope,
        reasonCode: r.reasonCode,
      })),
      stats: { ...bundle.stats },
    };
  }

  public classifyFailure(signal: ExecutionFailureSignalInput): ClassifiedFailureRecord {
    const classified = classifyExecutionFailure({ ...signal });
    return { ...classified };
  }

  public verifyResult(input: {
    contractRecord: PersistedTaskContractRecord;
    runId: string;
    producerAgentId?: string;
    agentDeclaredSuccess: boolean;
    summary?: string;
    structuredOutput?: Record<string, unknown>;
    artifacts?: ReadonlyArray<{ name: string; mimeType?: string; sizeBytes?: number; sha256?: string }>;
    outputBytes?: number;
    hasUncertainSideEffect?: boolean;
    sideEffectDetails?: string;
    errorSignal?: ExecutionFailureSignalInput;
    validators: readonly DeterministicValidatorInput[];
    evaluatorVerdicts?: readonly EvaluatorAgentVerdictInput[];
    requireAllCriteriaCovered?: boolean;
    allowSelfEvaluation?: boolean;
    nowIso?: string;
  }): PersistedVerificationResultRecord {
    const contract = parseContractFromJson(input.contractRecord.contractJson);
    if (!contract) {
      const decidedAt = input.nowIso ?? new Date().toISOString();
      const classified = classifyExecutionFailure({
        source: 'verifier',
        code: 'invalid_task_contract',
        message: 'Cannot verify result without a valid frozen TaskContractV1',
        retryableHint: false,
      });
      const fallback = {
        schemaVersion: 1 as const,
        decisionScope: 'per_run_acceptance' as const,
        contractId: input.contractRecord.contractId,
        runId: input.runId,
        accepted: false,
        outcome: 'rejected' as const,
        agentDeclaredSuccess: input.agentDeclaredSuccess,
        selfDeclarationOverridden: input.agentDeclaredSuccess,
        evidence: [
          {
            evidenceId: 'ev_1_invalid_task_contract',
            kind: 'policy_guard' as const,
            checkId: 'invalid_task_contract',
            required: true,
            passed: false,
            summary: 'Frozen task contract could not be parsed for verification.',
            recordedAt: decidedAt,
          },
        ],
        failedChecks: ['invalid_task_contract'],
        uncoveredCriteria: [],
        classifiedError: classified,
        qualityMetricsIsolation: {
          separatedFromHistoricalQualityMetrics: true as const,
          mutatesHistoricalMetrics: false as const,
          historicalMetricsUsedForAcceptance: false as const,
        },
        decidedAt,
      };
      const decisionHash = crypto
        .createHash('sha256')
        .update(JSON.stringify(fallback))
        .digest('hex');
      return { ...fallback, decisionHash };
    }

    const validators: DeterministicValidatorSpecV1[] = input.validators.map((v) => {
      if (v.kind === 'required_fields') {
        return {
          id: v.id,
          kind: 'required_fields',
          fields: [...v.fields],
          ...(v.criterion ? { criterion: v.criterion } : {}),
          ...(v.required !== undefined ? { required: v.required } : {}),
        };
      }
      if (v.kind === 'required_artifacts') {
        return {
          id: v.id,
          kind: 'required_artifacts',
          artifactNames: [...v.artifactNames],
          ...(v.requireSha256 !== undefined ? { requireSha256: v.requireSha256 } : {}),
          ...(v.criterion ? { criterion: v.criterion } : {}),
          ...(v.required !== undefined ? { required: v.required } : {}),
        };
      }
      return { ...v };
    });

    const decision = verifyTaskResultAgainstContract(
      contract,
      {
        runId: input.runId,
        ...(input.producerAgentId ? { producerAgentId: input.producerAgentId } : {}),
        agentDeclaredSuccess: input.agentDeclaredSuccess,
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        ...(input.structuredOutput !== undefined ? { structuredOutput: input.structuredOutput } : {}),
        ...(input.artifacts ? { artifacts: input.artifacts.map((a) => ({ ...a })) } : {}),
        ...(input.outputBytes !== undefined ? { outputBytes: input.outputBytes } : {}),
        ...(input.hasUncertainSideEffect !== undefined
          ? { hasUncertainSideEffect: input.hasUncertainSideEffect }
          : {}),
        ...(input.sideEffectDetails !== undefined ? { sideEffectDetails: input.sideEffectDetails } : {}),
        ...(input.errorSignal ? { errorSignal: { ...input.errorSignal } } : {}),
      },
      {
        validators,
        ...(input.evaluatorVerdicts
          ? { evaluatorVerdicts: input.evaluatorVerdicts.map((ev) => ({ ...ev })) }
          : {}),
        ...(input.requireAllCriteriaCovered !== undefined
          ? { requireAllCriteriaCovered: input.requireAllCriteriaCovered }
          : {}),
        ...(input.allowSelfEvaluation !== undefined
          ? { allowSelfEvaluation: input.allowSelfEvaluation }
          : {}),
        ...(input.nowIso ? { nowIso: input.nowIso } : {}),
      },
    );

    return {
      schemaVersion: 1,
      decisionScope: decision.decisionScope,
      contractId: decision.contractId,
      runId: decision.runId,
      accepted: decision.accepted,
      outcome: decision.outcome,
      agentDeclaredSuccess: decision.agentDeclaredSuccess,
      selfDeclarationOverridden: decision.selfDeclarationOverridden,
      evidence: decision.evidence.map((e) => ({ ...e })),
      failedChecks: [...decision.failedChecks],
      uncoveredCriteria: [...decision.uncoveredCriteria],
      ...(decision.classifiedError ? { classifiedError: { ...decision.classifiedError } } : {}),
      qualityMetricsIsolation: { ...decision.qualityMetricsIsolation },
      decidedAt: decision.decidedAt,
      decisionHash: decision.decisionHash,
    };
  }

  public planRecovery(input: {
    contractRecord: PersistedTaskContractRecord;
    decision: PersistedVerificationResultRecord;
    state: RecoveryAttemptStateInput;
    policy: RecoveryPolicyInput;
    nowIso?: string;
  }): PersistedRecoveryPlanRecord {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const contract = parseContractFromJson(input.contractRecord.contractJson);
    if (!contract) {
      return {
        action: 'fail_closed',
        policyPermitted: false,
        attemptNumber: input.state.retriesUsed,
        remainingRetries: 0,
        effectiveRetryCap: 0,
        reasonCode: 'invalid_task_contract',
        rationale: 'Cannot plan recovery without a valid frozen TaskContractV1.',
        recordedAt: nowIso,
      };
    }

    const plan = planRecoveryAction(
      input.decision as unknown as RunAcceptanceDecisionV1,
      {
        ...(input.state.currentAgentId ? { currentAgentId: input.state.currentAgentId } : {}),
        retriesUsed: input.state.retriesUsed,
        alternateAttemptsUsed: input.state.alternateAttemptsUsed,
        ...(input.state.attemptedAgentIds ? { attemptedAgentIds: [...input.state.attemptedAgentIds] } : {}),
      },
      {
        maxRetries: input.policy.maxRetries,
        allowRetryOnCategories: [...input.policy.allowRetryOnCategories],
        allowAlternateAgentRouting: input.policy.allowAlternateAgentRouting,
        ...(input.policy.alternateAgentIds ? { alternateAgentIds: [...input.policy.alternateAgentIds] } : {}),
        ...(input.policy.maxAlternateAttempts !== undefined
          ? { maxAlternateAttempts: input.policy.maxAlternateAttempts }
          : {}),
        allowHumanEscalation: input.policy.allowHumanEscalation,
      },
      contract,
      nowIso,
    );

    return {
      action: plan.action,
      policyPermitted: plan.policyPermitted,
      ...(plan.targetAgentId ? { targetAgentId: plan.targetAgentId } : {}),
      attemptNumber: plan.attemptNumber,
      remainingRetries: plan.remainingRetries,
      effectiveRetryCap: plan.effectiveRetryCap,
      reasonCode: plan.reasonCode,
      rationale: plan.rationale,
      ...(plan.category ? { category: plan.category } : {}),
      recordedAt: plan.recordedAt,
    };
  }
}
