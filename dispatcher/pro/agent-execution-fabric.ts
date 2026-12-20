/**
 * P14.1 + P14.2 Pro Agent Execution Fabric runtime implementation.
 *
 * Bridges the pure TaskContract (P14.1) and AgentRuntimeState / BudgetTracker /
 * ToolReplayGuard / ExecutionEvent (P14.2) modules into KestrelDock Core through
 * the Core-owned ExecutionFabricHook interface injected by dispatcher/runtime.ts.
 */
import type {
  AgentBudgetLimits,
  AgentExecutionCheckpointRecord,
  AgentRuntimeSessionHook,
  AgentToolCallCheckpoint,
  BudgetCheckOutcome,
  ExecutionFabricHook,
  PersistedTaskContractRecord,
  ReplaySafetyDecision,
  ResolveTaskContractResult,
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
  freezeTaskContractSnapshot,
  fromLegacyDispatchRequest,
  validateChildContractInheritance,
  validateTaskContractV1,
  type TaskBudgetV1,
  type TaskContractV1,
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
}
