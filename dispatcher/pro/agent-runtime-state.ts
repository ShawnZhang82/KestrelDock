/**
 * P14.2 — Agent Runtime lifecycle state machine, bounded execution budget tracker,
 * idempotency-aware tool replay guard, and secret/reasoning-safe execution events.
 *
 * Lives strictly under dispatcher/pro with zero dependency on core internals.
 */
import type { TaskBudgetV1 } from './task-contract.js';

export const AGENT_RUN_STATES = [
  'created',
  'planning',
  'running',
  'waiting_tool',
  'checkpointed',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'escalated',
] as const;
export type AgentRunState = (typeof AGENT_RUN_STATES)[number];

export const TERMINAL_AGENT_RUN_STATES: ReadonlySet<AgentRunState> = new Set([
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'escalated',
]);

export const AGENT_TURN_STATES = ['started', 'model_waiting', 'tool_dispatching', 'completed', 'failed'] as const;
export type AgentTurnState = (typeof AGENT_TURN_STATES)[number];

export const AGENT_TOOL_CALL_STATES = [
  'pending',
  'dispatched',
  'succeeded',
  'failed',
  'cancelled',
  'unknown_outcome',
] as const;
export type AgentToolCallState = (typeof AGENT_TOOL_CALL_STATES)[number];

export const AGENT_STOP_REASONS = [
  'objective_completed',
  'turn_limit_reached',
  'tool_call_limit_reached',
  'wall_time_limit_reached',
  'token_limit_reached',
  'output_size_limit_reached',
  'retry_budget_exhausted',
  'cancelled_by_caller',
  'policy_violation',
  'escalation_required',
  'unrecoverable_error',
] as const;
export type AgentStopReason = (typeof AGENT_STOP_REASONS)[number];

export type ToolIdempotencyClass = 'idempotent' | 'non_idempotent' | 'unknown';

export interface AgentToolCallRecordV1 {
  callId: string;
  toolName: string;
  idempotency: ToolIdempotencyClass;
  state: AgentToolCallState;
  attempt: number;
  startedAt?: string;
  finishedAt?: string;
}

export const AGENT_RUN_TRANSITIONS: Readonly<Record<AgentRunState, readonly AgentRunState[]>> = {
  created: ['planning', 'running', 'cancelled', 'failed'],
  planning: ['running', 'checkpointed', 'escalated', 'cancelled', 'timed_out', 'failed'],
  running: ['planning', 'waiting_tool', 'checkpointed', 'completed', 'escalated', 'cancelled', 'timed_out', 'failed'],
  waiting_tool: ['running', 'checkpointed', 'cancelled', 'timed_out', 'failed'],
  checkpointed: ['planning', 'running', 'cancelled', 'timed_out', 'failed'],
  completed: [],
  failed: [],
  cancelled: [],
  timed_out: [],
  escalated: [],
};

export const AGENT_TURN_TRANSITIONS: Readonly<Record<AgentTurnState, readonly AgentTurnState[]>> = {
  started: ['model_waiting', 'tool_dispatching', 'completed', 'failed'],
  model_waiting: ['tool_dispatching', 'completed', 'failed'],
  tool_dispatching: ['completed', 'failed'],
  completed: [],
  failed: [],
};

export const AGENT_TOOL_CALL_TRANSITIONS: Readonly<Record<AgentToolCallState, readonly AgentToolCallState[]>> = {
  pending: ['dispatched', 'cancelled', 'failed'],
  dispatched: ['succeeded', 'failed', 'cancelled', 'unknown_outcome'],
  succeeded: [],
  failed: [],
  cancelled: [],
  unknown_outcome: [],
};

export function canTransitionAgentRunState(from: AgentRunState, to: AgentRunState): boolean {
  return AGENT_RUN_TRANSITIONS[from].includes(to);
}

export function assertAgentRunTransition(from: AgentRunState, to: AgentRunState): void {
  if (!canTransitionAgentRunState(from, to)) {
    throw new RangeError(`Illegal AgentRunState transition: ${from} -> ${to}`);
  }
}

export function canTransitionAgentTurnState(from: AgentTurnState, to: AgentTurnState): boolean {
  return AGENT_TURN_TRANSITIONS[from].includes(to);
}

export function canTransitionAgentToolCallState(from: AgentToolCallState, to: AgentToolCallState): boolean {
  return AGENT_TOOL_CALL_TRANSITIONS[from].includes(to);
}

export interface ToolReplayDecision {
  allowed: boolean;
  reasonCode:
    | 'not_dispatched'
    | 'idempotent_retry_allowed'
    | 'already_succeeded'
    | 'unknown_side_effect_outcome'
    | 'non_idempotent_dispatched';
}

/**
 * P14.2 idempotency guard: never automatically replay unknown side-effect outcomes
 * or non-idempotent tool calls once dispatched.
 */
export function evaluateToolCallReplay(record: AgentToolCallRecordV1): ToolReplayDecision {
  if (record.state === 'succeeded') {
    return { allowed: false, reasonCode: 'already_succeeded' };
  }
  if (record.state === 'pending') {
    return { allowed: true, reasonCode: 'not_dispatched' };
  }
  if (record.state === 'unknown_outcome') {
    return { allowed: false, reasonCode: 'unknown_side_effect_outcome' };
  }
  if (record.idempotency === 'idempotent') {
    return { allowed: true, reasonCode: 'idempotent_retry_allowed' };
  }
  return { allowed: false, reasonCode: 'non_idempotent_dispatched' };
}

export interface AgentBudgetUsageV1 {
  turns: number;
  toolCalls: number;
  wallTimeMs: number;
  tokens: number;
  outputBytes: number;
  retries: number;
}

export interface BudgetCheckResult {
  withinBudget: boolean;
  stopReason: AgentStopReason | null;
}

export class AgentBudgetTracker {
  private readonly limits: Readonly<TaskBudgetV1>;
  private readonly startedAtMs: number;
  private usage: AgentBudgetUsageV1 = {
    turns: 0,
    toolCalls: 0,
    wallTimeMs: 0,
    tokens: 0,
    outputBytes: 0,
    retries: 0,
  };

  constructor(limits: TaskBudgetV1, nowMs = Date.now()) {
    this.limits = Object.freeze({ ...limits });
    this.startedAtMs = nowMs;
  }

  public recordTurn(nowMs = Date.now()): BudgetCheckResult {
    this.usage.turns += 1;
    return this.check(nowMs);
  }

  public recordToolCall(nowMs = Date.now()): BudgetCheckResult {
    this.usage.toolCalls += 1;
    return this.check(nowMs);
  }

  public recordTokens(count: number, nowMs = Date.now()): BudgetCheckResult {
    if (count > 0 && Number.isFinite(count)) {
      this.usage.tokens += Math.trunc(count);
    }
    return this.check(nowMs);
  }

  public recordOutputBytes(bytes: number, nowMs = Date.now()): BudgetCheckResult {
    if (bytes > 0 && Number.isFinite(bytes)) {
      this.usage.outputBytes += Math.trunc(bytes);
    }
    return this.check(nowMs);
  }

  public recordRetry(nowMs = Date.now()): BudgetCheckResult {
    this.usage.retries += 1;
    return this.check(nowMs);
  }

  public check(nowMs = Date.now()): BudgetCheckResult {
    this.usage.wallTimeMs = Math.max(0, nowMs - this.startedAtMs);
    if (this.limits.maxTurns !== undefined && this.usage.turns > this.limits.maxTurns) {
      return { withinBudget: false, stopReason: 'turn_limit_reached' };
    }
    if (this.limits.maxToolCalls !== undefined && this.usage.toolCalls > this.limits.maxToolCalls) {
      return { withinBudget: false, stopReason: 'tool_call_limit_reached' };
    }
    if (this.limits.maxWallTimeMs !== undefined && this.usage.wallTimeMs > this.limits.maxWallTimeMs) {
      return { withinBudget: false, stopReason: 'wall_time_limit_reached' };
    }
    if (this.limits.maxTokens !== undefined && this.usage.tokens > this.limits.maxTokens) {
      return { withinBudget: false, stopReason: 'token_limit_reached' };
    }
    if (this.limits.maxOutputBytes !== undefined && this.usage.outputBytes > this.limits.maxOutputBytes) {
      return { withinBudget: false, stopReason: 'output_size_limit_reached' };
    }
    if (this.limits.maxRetries !== undefined && this.usage.retries > this.limits.maxRetries) {
      return { withinBudget: false, stopReason: 'retry_budget_exhausted' };
    }
    return { withinBudget: true, stopReason: null };
  }

  public getUsage(nowMs = Date.now()): Readonly<AgentBudgetUsageV1> {
    this.usage.wallTimeMs = Math.max(0, nowMs - this.startedAtMs);
    return Object.freeze({ ...this.usage });
  }
}

export interface AgentExecutionEventV1 {
  schemaVersion: 1;
  runId: string;
  contractId: string;
  eventType:
    | 'run_state_changed'
    | 'turn_state_changed'
    | 'tool_call_state_changed'
    | 'checkpoint_saved'
    | 'budget_exceeded';
  occurredAt: string;
  state: string;
  stopReason?: AgentStopReason;
  details: Record<string, string | number | boolean | null>;
}

const FORBIDDEN_DETAIL_KEY = /(reason|thought|chain_of_thought|secret|token|password|api_?key|authorization|cookie)/i;

/** Creates a sanitized structured execution event without leaking hidden reasoning or secrets. */
export function createAgentExecutionEvent(params: {
  runId: string;
  contractId: string;
  eventType: AgentExecutionEventV1['eventType'];
  state: string;
  stopReason?: AgentStopReason;
  occurredAt?: string;
  details?: Record<string, unknown>;
}): AgentExecutionEventV1 {
  const safeDetails: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(params.details ?? {})) {
    if (FORBIDDEN_DETAIL_KEY.test(key)) continue;
    if (typeof value === 'string') {
      safeDetails[key] = value.slice(0, 256);
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      safeDetails[key] = value;
    }
  }
  return {
    schemaVersion: 1,
    runId: params.runId,
    contractId: params.contractId,
    eventType: params.eventType,
    occurredAt: params.occurredAt ?? new Date().toISOString(),
    state: params.state,
    ...(params.stopReason ? { stopReason: params.stopReason } : {}),
    details: safeDetails,
  };
}
