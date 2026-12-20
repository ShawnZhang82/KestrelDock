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

export interface AgentPlanStepRecord {
  readonly stepId: string;
  readonly title: string;
  readonly kind: 'tool_call' | 'delegate_agent' | 'synthesize' | 'verify';
  readonly status: 'pending' | 'in_progress' | 'completed' | 'skipped' | 'blocked';
  readonly targetAgentId?: string;
  readonly toolName?: string;
  readonly observation?: string;
}

export interface PersistedAgentLocalPlanRecord {
  readonly schemaVersion: 1;
  readonly planId: string;
  readonly runId: string;
  readonly contractId: string;
  readonly revision: number;
  readonly steps: readonly AgentPlanStepRecord[];
  readonly revisionReason?: string;
  readonly updatedAt: string;
  readonly planHash: string;
}

export interface DelegationCandidateInput {
  readonly agentId: string;
  readonly activeVersion?: string;
  readonly registered: boolean;
  readonly enabled: boolean;
  readonly compatible: boolean;
  readonly incompatibilityReason?: string;
}

export interface DelegationPolicyInput {
  readonly maxDepth: number;
  readonly maxTotalChildren: number;
  readonly maxConcurrentChildren: number;
  readonly maxTotalDelegatedWallTimeMs: number;
  readonly maxSharedTokens?: number;
  readonly maxSharedToolCalls?: number;
  readonly requireExplicitDelegationAuthorization?: boolean;
}

export interface DelegationUsageInput {
  readonly currentDepth: number;
  readonly totalChildrenSpawned: number;
  readonly activeChildrenCount: number;
  readonly elapsedWallTimeMs: number;
  readonly consumedTokens?: number;
  readonly consumedToolCalls?: number;
}

export interface DelegationArtifactRefInput {
  readonly kind: 'artifact' | 'workspace_path' | 'project' | 'uri';
  readonly ref: string;
  readonly sha256?: string;
  readonly readOnly?: boolean;
}

export interface DelegationEvaluationOutcome {
  readonly decision: 'approved' | 'escalated' | 'denied';
  readonly escalationReason?: string;
  readonly issues: ReadonlyArray<{ code: string; path: string; message: string }>;
  readonly childContract?: Record<string, unknown>;
  readonly childContractRecord?: PersistedTaskContractRecord;
  readonly envelopeHash?: string;
  readonly targetAgentId?: string;
  readonly targetAgentVersion?: string;
  readonly nextDepth?: number;
  readonly propagatedArtifactRefs?: readonly DelegationArtifactRefInput[];
  readonly decidedAt: string;
}

export type ScopedContextPayloadRecord =
  | {
      readonly kind: 'artifact_ref';
      readonly runId: string;
      readonly artifactName: string;
      readonly nodeId?: string;
      readonly mimeType?: string;
      readonly sizeBytes?: number;
      readonly sha256: string;
      readonly summary: string;
    }
  | {
      readonly kind: 'structured_summary';
      readonly title: string;
      readonly summary: string;
      readonly tags?: readonly string[];
    }
  | {
      readonly kind: 'state_kv';
      readonly key: string;
      readonly value: string | number | boolean | null;
    };

export interface ScopedContextProvenanceRecord {
  readonly sourceKind:
    | 'caller'
    | 'agent'
    | 'tool'
    | 'workflow_node'
    | 'artifact_registry'
    | 'memory_store';
  readonly producerId: string;
  readonly createdAt: string;
  readonly sourceRunId?: string;
  readonly sha256?: string;
}

export interface ScopedContextEntryRecord {
  readonly id: string;
  readonly scope: 'task' | 'agent_local' | 'workflow_shared' | 'long_term';
  readonly tenantId: string | null;
  readonly runId?: string;
  readonly agentId?: string;
  readonly workflowId?: string;
  readonly priority?: number;
  readonly expiresAt?: string;
  readonly provenance: ScopedContextProvenanceRecord;
  readonly payload: ScopedContextPayloadRecord;
}

export interface AssembledContextSummary {
  readonly schemaVersion: 1;
  readonly bundleHash: string;
  readonly entries: ReadonlyArray<{
    readonly id: string;
    readonly scope: ScopedContextEntryRecord['scope'];
    readonly kind: ScopedContextPayloadRecord['kind'];
    readonly priority: number;
    readonly byteLength: number;
    readonly truncated: boolean;
    readonly provenance: ScopedContextProvenanceRecord;
    readonly payload: ScopedContextPayloadRecord;
  }>;
  readonly rejected: ReadonlyArray<{
    readonly id: string;
    readonly scope: ScopedContextEntryRecord['scope'];
    readonly reasonCode: string;
  }>;
  readonly stats: {
    readonly totalInputEntries: number;
    readonly includedEntries: number;
    readonly rejectedEntries: number;
    readonly droppedForBudget: number;
    readonly truncatedEntries: number;
    readonly totalBytes: number;
    readonly maxTotalBytes: number;
    readonly compacted: boolean;
  };
}

export type ExecutionErrorCategoryCode =
  | 'tool_error'
  | 'model_error'
  | 'policy_denial'
  | 'timeout'
  | 'incomplete_output'
  | 'uncertain_side_effect'
  | 'verification_failed'
  | 'budget_exhausted';

export type RecoveryActionKind =
  | 'none'
  | 'retry_same_agent'
  | 'route_alternate_agent'
  | 'escalate_human'
  | 'fail_closed';

export type DeterministicValidatorInput =
  | {
      readonly id: string;
      readonly kind: 'non_empty_output';
      readonly criterion?: string;
      readonly required?: boolean;
    }
  | {
      readonly id: string;
      readonly kind: 'required_fields';
      readonly fields: readonly string[];
      readonly criterion?: string;
      readonly required?: boolean;
    }
  | {
      readonly id: string;
      readonly kind: 'required_artifacts';
      readonly artifactNames: readonly string[];
      readonly requireSha256?: boolean;
      readonly criterion?: string;
      readonly required?: boolean;
    }
  | {
      readonly id: string;
      readonly kind: 'pattern_match';
      readonly pattern: string;
      readonly flags?: string;
      readonly criterion?: string;
      readonly required?: boolean;
    }
  | {
      readonly id: string;
      readonly kind: 'max_output_bytes';
      readonly maxBytes: number;
      readonly criterion?: string;
      readonly required?: boolean;
    };

export interface EvaluatorAgentVerdictInput {
  readonly evaluatorAgentId: string;
  readonly evaluatorRunId: string;
  readonly criterion: string;
  readonly verdict: 'pass' | 'fail' | 'uncertain';
  readonly rationale: string;
  readonly evaluatedAt: string;
}

export interface ExecutionFailureSignalInput {
  readonly code?: string;
  readonly message?: string;
  readonly source?: 'tool' | 'model' | 'policy' | 'runtime' | 'verifier';
  readonly timedOut?: boolean;
  readonly policyDenied?: boolean;
  readonly incompleteOutput?: boolean;
  readonly budgetExhausted?: boolean;
  readonly uncertainSideEffect?: boolean;
  readonly retryableHint?: boolean;
}

export interface ClassifiedFailureRecord {
  readonly category: ExecutionErrorCategoryCode;
  readonly reasonCode: string;
  readonly summary: string;
  readonly retryable: boolean;
  readonly alternateAgentEligible: boolean;
  readonly requiresHumanEscalation: boolean;
}

export interface VerificationEvidenceItemRecord {
  readonly evidenceId: string;
  readonly kind: 'deterministic' | 'evaluator_agent' | 'policy_guard';
  readonly checkId: string;
  readonly criterion?: string;
  readonly required: boolean;
  readonly passed: boolean;
  readonly summary: string;
  readonly recordedAt: string;
  readonly details?: Record<string, unknown>;
}

export interface PersistedVerificationResultRecord {
  readonly schemaVersion: 1;
  readonly decisionScope: 'per_run_acceptance';
  readonly contractId: string;
  readonly runId: string;
  readonly accepted: boolean;
  readonly outcome: 'accepted' | 'rejected' | 'escalated';
  readonly agentDeclaredSuccess: boolean;
  readonly selfDeclarationOverridden: boolean;
  readonly evidence: readonly VerificationEvidenceItemRecord[];
  readonly failedChecks: readonly string[];
  readonly uncoveredCriteria: readonly string[];
  readonly classifiedError?: ClassifiedFailureRecord;
  readonly qualityMetricsIsolation: {
    readonly separatedFromHistoricalQualityMetrics: true;
    readonly mutatesHistoricalMetrics: false;
    readonly historicalMetricsUsedForAcceptance: false;
  };
  readonly decidedAt: string;
  readonly decisionHash: string;
}

export interface RecoveryPolicyInput {
  readonly maxRetries: number;
  readonly allowRetryOnCategories: readonly ExecutionErrorCategoryCode[];
  readonly allowAlternateAgentRouting: boolean;
  readonly alternateAgentIds?: readonly string[];
  readonly maxAlternateAttempts?: number;
  readonly allowHumanEscalation: boolean;
}

export interface RecoveryAttemptStateInput {
  readonly currentAgentId?: string;
  readonly retriesUsed: number;
  readonly alternateAttemptsUsed: number;
  readonly attemptedAgentIds?: readonly string[];
}

export interface PersistedRecoveryPlanRecord {
  readonly action: RecoveryActionKind;
  readonly policyPermitted: boolean;
  readonly targetAgentId?: string;
  readonly attemptNumber: number;
  readonly remainingRetries: number;
  readonly effectiveRetryCap: number;
  readonly reasonCode: string;
  readonly rationale: string;
  readonly category?: ExecutionErrorCategoryCode;
  readonly recordedAt: string;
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
  syncExternalUsage?(usage: { turns?: number; toolCalls?: number; tokens?: number; outputBytes?: number }, elapsedMs: number): void;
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

  createOrReviseLocalPlan(input: {
    runId: string;
    contractRecord: PersistedTaskContractRecord;
    previousPlan?: PersistedAgentLocalPlanRecord | null;
    planId?: string;
    steps: readonly AgentPlanStepRecord[];
    revisionReason?: string;
    maxRevisions?: number;
    nowIso?: string;
  }): { ok: true; plan: PersistedAgentLocalPlanRecord } | { ok: false; code: string; message: string };

  evaluateDelegation(input: {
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
  }): DelegationEvaluationOutcome;

  assembleContext(input: {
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
  }): AssembledContextSummary;

  classifyFailure(signal: ExecutionFailureSignalInput): ClassifiedFailureRecord;

  verifyResult(input: {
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
  }): PersistedVerificationResultRecord;

  planRecovery(input: {
    contractRecord: PersistedTaskContractRecord;
    decision: PersistedVerificationResultRecord;
    state: RecoveryAttemptStateInput;
    policy: RecoveryPolicyInput;
    nowIso?: string;
  }): PersistedRecoveryPlanRecord;
}
