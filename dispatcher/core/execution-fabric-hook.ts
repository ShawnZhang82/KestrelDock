/**
 * Core-owned execution fabric hook contracts (P14.1 + P14.2).
 *
 * Shared Core defines these interfaces so Dispatcher, StateStore, and WorkerAdapters
 * remain completely independent of Pro-only modules (enforced by module-boundaries.test.ts).
 * The Pro composition root injects the concrete Pro implementation via DispatcherOverrides.
 */
import type { DispatchRequest, RoleDefinition } from './types.js';

export interface PersistedTaskContractRecord {
  readonly schemaVersion: 1;
  readonly contractId: string;
  readonly contractHash: string;
  readonly frozenAt: string;
  readonly executionMode: 'deterministic' | 'agent' | 'workflow' | 'hybrid';
  readonly placementScope: 'fleet_portable' | 'pool_restricted' | 'node_restricted';
  readonly placementStrategy: 'single_node' | 'per_stage' | 'multi_node';
  readonly contractJson: string;
}

export interface AgentBudgetLimits {
  readonly maxTurns: number;
  readonly maxToolCalls: number;
  readonly maxWallTimeMs: number;
  readonly maxTokens: number;
  readonly maxOutputBytes: number;
  readonly maxConcurrency: number;
  readonly maxRetries: number;
}

export interface AgentToolCallCheckpoint {
  readonly callId: string;
  readonly toolName: string;
  readonly idempotency: 'idempotent' | 'non_idempotent' | 'unknown';
  readonly state: string;
  readonly attempt: number;
  readonly startedAt?: string;
  readonly finishedAt?: string;
}

export interface AgentExecutionCheckpointRecord {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly contractId: string;
  readonly state: string;
  readonly stopReason?: string;
  readonly turnsUsed: number;
  readonly toolCallsUsed: number;
  readonly tokensUsed: number;
  readonly outputBytesUsed: number;
  readonly retriesUsed: number;
  readonly elapsedMs: number;
  readonly toolCalls: readonly AgentToolCallCheckpoint[];
  readonly resumable: boolean;
  readonly updatedAt: string;
}

export interface BudgetCheckOutcome {
  readonly allowed: boolean;
  readonly stopReason?: string;
  readonly reason?: string;
}

export interface ReplaySafetyDecision {
  readonly allowed: boolean;
  readonly reasonCode: string;
  readonly reason: string;
}

export interface AgentRuntimeSessionHook {
  readonly runId: string;
  readonly contractId: string;
  readonly limits: AgentBudgetLimits;
  transition(toState: string, stopReason?: string): void;
  getState(): string;
  getStopReason(): string | undefined;
  checkBeforeTurn(elapsedMs: number): BudgetCheckOutcome;
  recordTurnUsage(tokensDelta: number, elapsedMs: number): BudgetCheckOutcome;
  beginToolCall(
    callId: string,
    toolName: string,
    elapsedMs: number,
  ): BudgetCheckOutcome & { idempotency: 'idempotent' | 'non_idempotent' | 'unknown' };
  finishToolCall(
    callId: string,
    outcome: 'succeeded' | 'failed' | 'denied' | 'timed_out' | 'cancelled' | 'unknown_outcome',
    outputBytesDelta: number,
    elapsedMs: number,
  ): BudgetCheckOutcome;
  recordOutputBytes(bytesDelta: number, elapsedMs: number): BudgetCheckOutcome;
  recordRetry(elapsedMs: number): BudgetCheckOutcome;
  evaluateToolReplay(callId: string): ReplaySafetyDecision;
  sanitizeExecutionEvent(
    eventType: string,
    details: Record<string, unknown>,
    state?: string,
  ): Record<string, unknown>;
  getCheckpoint(elapsedMs: number): AgentExecutionCheckpointRecord;
}

export type ResolveTaskContractResult =
  | {
      readonly ok: true;
      readonly record: PersistedTaskContractRecord;
      readonly budget: AgentBudgetLimits;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly violations: readonly string[];
    };

export interface ExecutionFabricHook {
  resolveAndFreezeContract(input: {
    rawContract?: unknown;
    legacyRequest: DispatchRequest;
    role: RoleDefinition;
    defaultContractId: string;
    parentContractJson?: string | null;
    nowIso?: string;
  }): ResolveTaskContractResult;

  createRuntimeSession(input: {
    runId: string;
    contractRecord: PersistedTaskContractRecord;
    role: RoleDefinition;
    timeoutSeconds?: number;
    startedAtMs: number;
    previousCheckpoint?: AgentExecutionCheckpointRecord | null;
  }): AgentRuntimeSessionHook;

  evaluateResumeSafety(checkpoint: AgentExecutionCheckpointRecord): ReplaySafetyDecision;
}
