import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AgentRegistry } from '../agent-registry.js';
import type { DispatchRuntimeOptions, TaskSummaryView } from '../dispatcher.js';
import type {
  AgentPlanStepRecord,
  AssembledContextSummary,
  DelegationArtifactRefInput,
  DelegationCandidateInput,
  DelegationPolicyInput,
  DeterministicValidatorInput,
  EvaluatorAgentVerdictInput,
  ExecutionErrorCategoryCode,
  ExecutionFabricHook,
  ExecutionFailureSignalInput,
  PersistedAgentLocalPlanRecord,
  PersistedRecoveryPlanRecord,
  PersistedVerificationResultRecord,
  RecoveryPolicyInput,
  ScopedContextEntryRecord,
} from '../execution-fabric-hook.js';
import type { NodeFederationManager } from '../node-federation.js';
import { PolicyViolationError } from '../policy.js';
import type { RoleRegistry } from '../registry.js';
import type { StateStore } from '../state-store.js';
import {
  TERMINAL_TASK_STATUSES,
  type DispatchRequest,
  type RoleDefinition,
  type TaskRecord,
} from '../types.js';

export interface ExecutionFabricServiceDeps {
  stateStore: StateStore;
  getRegistry: () => RoleRegistry;
  agentRegistry: AgentRegistry;
  nodeFederation: NodeFederationManager;
  executionFabric?: ExecutionFabricHook;
  dispatchTask: (
    rawRequest: unknown,
    runtimeOptions?: DispatchRuntimeOptions,
  ) => Promise<TaskSummaryView>;
  formatTaskView: (task: TaskRecord) => TaskSummaryView;
}

export class ExecutionFabricService {
  private readonly stateStore: StateStore;
  private readonly getRegistry: () => RoleRegistry;
  private readonly agentRegistry: AgentRegistry;
  private readonly nodeFederation: NodeFederationManager;
  private readonly executionFabric?: ExecutionFabricHook;
  private readonly dispatchTaskFn: ExecutionFabricServiceDeps['dispatchTask'];
  private readonly formatTaskViewFn: ExecutionFabricServiceDeps['formatTaskView'];

  constructor(deps: ExecutionFabricServiceDeps) {
    this.stateStore = deps.stateStore;
    this.getRegistry = deps.getRegistry;
    this.agentRegistry = deps.agentRegistry;
    this.nodeFederation = deps.nodeFederation;
    this.executionFabric = deps.executionFabric;
    this.dispatchTaskFn = deps.dispatchTask;
    this.formatTaskViewFn = deps.formatTaskView;
  }

  /**
   * P14.3 — Creates or revises a bounded, hashed local execution plan attached to a task.
   */
  public updateTaskLocalPlan(
    runId: string,
    input: {
      planId?: string;
      steps: readonly AgentPlanStepRecord[];
      revisionReason?: string;
      maxRevisions?: number;
    },
    callerTenantId?: string | null,
  ): PersistedAgentLocalPlanRecord {
    if (!this.executionFabric) {
      throw new PolicyViolationError(
        'pro_feature_required',
        'Agent local planning requires the Pro Agent Execution Fabric',
      );
    }
    const task = this.stateStore.getTask(runId);
    if (!task) {
      throw new PolicyViolationError('task_not_found', `Task '${runId}' not found`);
    }
    if (callerTenantId !== undefined && callerTenantId !== null && task.auditContext?.tenantId !== callerTenantId) {
      throw new PolicyViolationError('task_not_found', `Task '${runId}' not found`);
    }
    if (!task.taskContract) {
      throw new PolicyViolationError(
        'invalid_task_contract',
        `Task '${runId}' does not have a frozen TaskContractV1`,
      );
    }
    const res = this.executionFabric.createOrReviseLocalPlan({
      runId,
      contractRecord: task.taskContract,
      previousPlan: task.agentPlan ?? null,
      planId: input.planId,
      steps: input.steps,
      revisionReason: input.revisionReason,
      maxRevisions: input.maxRevisions,
    });
    if (!res.ok) {
      throw new PolicyViolationError(res.code, res.message);
    }
    this.stateStore.updateAgentPlan(runId, res.plan);
    this.stateStore.appendEvent(runId, 'agent_plan_updated', {
      planId: res.plan.planId,
      revision: res.plan.revision,
      planHash: res.plan.planHash,
      stepCount: res.plan.steps.length,
      ...(res.plan.revisionReason ? { revisionReason: res.plan.revisionReason } : {}),
    });
    return res.plan;
  }

  /**
   * P14.3 — Evaluates and dispatches a bounded child Agent delegation strictly through
   * KestrelDock Dispatcher, enforcing parent TaskContract inheritance, depth/concurrency/budget
   * limits, trace propagation, artifact reference passing, and anti-bypass network guards.
   */
  public async delegateChildTask(
    parentRunId: string,
    input: {
      targetAgentId?: string;
      role?: string;
      task: string;
      childContract?: Record<string, unknown>;
      inputs?: DispatchRequest['inputs'];
      artifactReferences?: readonly DelegationArtifactRefInput[];
      transportChannel?: 'kdk_dispatcher' | 'direct_http' | 'direct_socket' | 'peer_rpc';
      directEndpointUrl?: string;
      delegationAuthorized?: boolean;
      requestedBoundaryChange?: boolean;
      policy?: Partial<DelegationPolicyInput>;
      wait_seconds?: number;
    },
    dispatchOpts: DispatchRuntimeOptions = {},
  ): Promise<{
    decision: 'approved' | 'escalated' | 'denied';
    escalation_reason?: string;
    issues: ReadonlyArray<{ code: string; path: string; message: string }>;
    envelope_hash?: string;
    depth?: number;
    child_task: TaskSummaryView | null;
  }> {
    if (!this.executionFabric) {
      throw new PolicyViolationError(
        'pro_feature_required',
        'Agent delegation requires the Pro Agent Execution Fabric',
      );
    }
    const parentTask = this.stateStore.getTask(parentRunId);
    if (!parentTask) {
      throw new PolicyViolationError('task_not_found', `Parent task '${parentRunId}' not found`);
    }
    const callerTenantId = dispatchOpts.auditContext?.tenantId;
    if (callerTenantId !== undefined && callerTenantId !== null && parentTask.auditContext?.tenantId !== callerTenantId) {
      throw new PolicyViolationError('task_not_found', `Parent task '${parentRunId}' not found`);
    }
    if (!parentTask.taskContract) {
      throw new PolicyViolationError(
        'invalid_task_contract',
        `Parent task '${parentRunId}' does not have a frozen TaskContractV1`,
      );
    }

    // Compute delegation depth by walking parentRunId ancestry in SQLite
    let currentDepth = 0;
    let cursorParent = parentTask.auditContext?.parentRunId ?? null;
    const seenAncestors = new Set<string>([parentRunId]);
    while (cursorParent && !seenAncestors.has(cursorParent) && currentDepth < 32) {
      seenAncestors.add(cursorParent);
      currentDepth += 1;
      cursorParent = this.stateStore.getTask(cursorParent)?.auditContext?.parentRunId ?? null;
    }

    const existingChildren = this.stateStore.listChildTasks(parentRunId);
    const activeChildrenCount = existingChildren.filter(
      (c) => !TERMINAL_TASK_STATUSES.has(c.status),
    ).length;
    const elapsedWallTimeMs = Math.max(
      0,
      Date.now() - Date.parse(parentTask.startedAt ?? parentTask.createdAt),
    );
    const consumedTokens =
      (parentTask.agentCheckpoint?.tokensUsed ?? 0) +
      existingChildren.reduce((sum, c) => sum + (c.agentCheckpoint?.tokensUsed ?? 0), 0);
    const consumedToolCalls =
      (parentTask.agentCheckpoint?.toolCallsUsed ?? 0) +
      existingChildren.reduce((sum, c) => sum + (c.agentCheckpoint?.toolCallsUsed ?? 0), 0);

    // Resolve candidate Agent through AgentRegistry (never arbitrary unregistered agents)
    let targetAgent: DelegationCandidateInput | null = null;
    let childRole: RoleDefinition | undefined;
    if (input.targetAgentId) {
      const entry = this.agentRegistry.getAgent(input.targetAgentId);
      if (!entry) {
        targetAgent = {
          agentId: input.targetAgentId,
          registered: false,
          enabled: false,
          compatible: false,
          incompatibilityReason: `Agent '${input.targetAgentId}' is not registered`,
        };
      } else {
        const resolvedRole = this.getRegistry().resolve(entry.role);
        const compatible = Boolean(resolvedRole && resolvedRole.enabled && entry.compatible);
        childRole = resolvedRole;
        targetAgent = {
          agentId: entry.id,
          activeVersion: entry.version,
          registered: true,
          enabled: entry.effective_enabled,
          compatible,
          ...(!compatible
            ? {
                incompatibilityReason:
                  entry.compatibility_reason ?? `Role '${entry.role}' is unavailable or disabled`,
              }
            : {}),
        };
      }
    } else if (input.role) {
      const resolvedRole = this.getRegistry().resolve(input.role);
      if (resolvedRole) {
        childRole = resolvedRole;
        const builtinId = `builtin:${resolvedRole.id}`;
        const entry = this.agentRegistry.getAgent(builtinId);
        targetAgent = {
          agentId: entry?.id ?? builtinId,
          activeVersion: entry?.version,
          registered: Boolean(entry),
          enabled: Boolean(entry?.effective_enabled && resolvedRole.enabled),
          compatible: Boolean(resolvedRole.enabled && (entry ? entry.compatible : true)),
        };
      }
    }

    const fallbackRole = childRole ?? this.getRegistry().resolve(parentTask.role) ?? this.getRegistry().requireEnabled(parentTask.role);
    const defaultPolicy: DelegationPolicyInput = {
      maxDepth: Math.min(3, Math.max(1, input.policy?.maxDepth ?? 3)),
      maxTotalChildren: Math.min(16, Math.max(1, input.policy?.maxTotalChildren ?? 8)),
      maxConcurrentChildren: Math.min(8, Math.max(1, input.policy?.maxConcurrentChildren ?? 4)),
      maxTotalDelegatedWallTimeMs: Math.min(
        parentTask.timeoutSeconds * 1000,
        Math.max(1000, input.policy?.maxTotalDelegatedWallTimeMs ?? parentTask.timeoutSeconds * 1000),
      ),
      ...(input.policy?.maxSharedTokens !== undefined ? { maxSharedTokens: input.policy.maxSharedTokens } : {}),
      ...(input.policy?.maxSharedToolCalls !== undefined ? { maxSharedToolCalls: input.policy.maxSharedToolCalls } : {}),
      requireExplicitDelegationAuthorization: input.policy?.requireExplicitDelegationAuthorization,
    };

    const evaluation = this.executionFabric.evaluateDelegation({
      parentContractRecord: parentTask.taskContract,
      childContractRaw: input.childContract,
      childObjective: input.task,
      childRole: fallbackRole,
      targetAgent,
      traceContext: {
        traceId: parentTask.auditContext?.traceId ?? randomUUID(),
        parentRunId,
        correlationId: parentTask.auditContext?.correlationId,
        workflowId: parentTask.auditContext?.workflowId ?? undefined,
        depth: currentDepth,
      },
      artifactReferences: input.artifactReferences,
      transportChannel: input.transportChannel,
      directEndpointUrl: input.directEndpointUrl,
      delegationAuthorized: input.delegationAuthorized,
      requestedBoundaryChange: input.requestedBoundaryChange,
      usage: {
        currentDepth,
        totalChildrenSpawned: existingChildren.length,
        activeChildrenCount,
        elapsedWallTimeMs,
        consumedTokens,
        consumedToolCalls,
      },
      policy: defaultPolicy,
    });

    this.stateStore.appendEvent(parentRunId, 'agent_delegation_evaluated', {
      decision: evaluation.decision,
      ...(evaluation.escalationReason ? { escalationReason: evaluation.escalationReason } : {}),
      ...(evaluation.targetAgentId ? { targetAgentId: evaluation.targetAgentId } : {}),
      ...(evaluation.envelopeHash ? { envelopeHash: evaluation.envelopeHash } : {}),
      issueCodes: evaluation.issues.map((i) => i.code),
    });

    if (evaluation.decision !== 'approved' || !evaluation.childContract) {
      return {
        decision: evaluation.decision,
        ...(evaluation.escalationReason ? { escalation_reason: evaluation.escalationReason } : {}),
        issues: evaluation.issues,
        child_task: null,
      };
    }

    const childView = await this.dispatchTaskFn(
      {
        role: fallbackRole.id,
        ...(evaluation.targetAgentId ? { agent_id: evaluation.targetAgentId } : {}),
        ...(evaluation.targetAgentVersion ? { agent_version: evaluation.targetAgentVersion } : {}),
        task: input.task,
        task_contract: evaluation.childContract,
        ...(input.inputs ? { inputs: input.inputs } : { inputs: { workspace: parentTask.sourceWorkspace } }),
        ...(input.wait_seconds !== undefined ? { wait_seconds: input.wait_seconds } : {}),
      },
      {
        ...dispatchOpts,
        auditContext: {
          traceId: parentTask.auditContext?.traceId,
          parentRunId,
          workflowId: parentTask.auditContext?.workflowId ?? undefined,
          tenantId: parentTask.auditContext?.tenantId ?? null,
          initiator: parentTask.auditContext?.initiator ?? 'system',
          initiatorId: parentTask.auditContext?.initiatorId ?? 'agent-delegation',
          originNodeId: parentTask.auditContext?.originNodeId ?? this.nodeFederation.localNodeId,
          ...(parentTask.auditContext?.chatThreadId ? { chatThreadId: parentTask.auditContext.chatThreadId } : {}),
        },
      },
    );

    // Propagate validated artifact references into child task context (reference-first, no raw payload copy)
    const nowIso = new Date().toISOString();
    for (let i = 0; i < (evaluation.propagatedArtifactRefs ?? []).length; i += 1) {
      const ref = evaluation.propagatedArtifactRefs![i]!;
      if (ref.kind === 'artifact' && ref.sha256) {
        this.stateStore.putContextEntry({
          id: `ctx_del_${childView.run_id}_${i}`,
          scope: 'task',
          tenantId: parentTask.auditContext?.tenantId ?? null,
          runId: childView.run_id,
          priority: 100,
          provenance: {
            sourceKind: 'artifact_registry',
            producerId: parentRunId,
            sourceRunId: parentRunId,
            createdAt: nowIso,
            sha256: ref.sha256,
          },
          payload: {
            kind: 'artifact_ref',
            runId: parentRunId,
            artifactName: ref.ref,
            sha256: ref.sha256,
            summary: `Propagated artifact reference from parent run ${parentRunId}`,
          },
        });
      }
    }

    return {
      decision: 'approved',
      issues: [],
      envelope_hash: evaluation.envelopeHash,
      depth: evaluation.nextDepth,
      child_task: childView,
    };
  }

  /**
   * P14.4 — Persists a scoped context/memory entry (task, agent_local, workflow_shared, or opt-in long_term).
   */
  public putScopedContext(entry: ScopedContextEntryRecord): void {
    if (entry.scope === 'long_term' && !entry.expiresAt) {
      throw new PolicyViolationError(
        'invalid_context_entry',
        'Opt-in long_term memory entries must specify an explicit expiresAt timestamp',
      );
    }
    this.stateStore.putContextEntry(entry);
  }

  /**
   * P14.4 — Deletes a scoped context/memory entry within the caller's tenant boundary.
   */
  public deleteScopedContext(id: string, tenantId: string | null): boolean {
    return this.stateStore.deleteContextEntry(id, tenantId);
  }

  /**
   * P14.4 — Assembles a bounded, tenant-isolated, provenance-attributed context bundle for a task.
   */
  public assembleTaskContext(
    runId: string,
    options: {
      allowLongTermMemory?: boolean;
      maxEntries?: number;
      maxTotalBytes?: number;
      maxEntryBytes?: number;
      extraEntries?: readonly ScopedContextEntryRecord[];
      nowMs?: number;
    } = {},
  ): AssembledContextSummary {
    if (!this.executionFabric) {
      throw new PolicyViolationError(
        'pro_feature_required',
        'Bounded scoped context assembly requires the Pro Agent Execution Fabric',
      );
    }
    const task = this.stateStore.getTask(runId);
    if (!task) {
      throw new PolicyViolationError('task_not_found', `Task '${runId}' not found`);
    }
    const workflowId = task.auditContext?.workflowId ?? undefined;
    const stored = this.stateStore.listContextEntries({
      runId,
      workflowId,
      includeLongTerm: options.allowLongTermMemory === true,
    });
    const combined = [...stored, ...(options.extraEntries ?? [])];
    return this.executionFabric.assembleContext({
      entries: combined,
      tenantId: task.auditContext?.tenantId ?? null,
      runId,
      agentId: task.auditContext?.agentId ?? undefined,
      workflowId,
      allowLongTermMemory: options.allowLongTermMemory === true,
      maxEntries: options.maxEntries,
      maxTotalBytes: options.maxTotalBytes,
      maxEntryBytes: options.maxEntryBytes,
      nowMs: options.nowMs,
    });
  }

  /**
   * P14.5 — Verifies a task run's result against its frozen TaskContract acceptance criteria.
   * Deterministic checks are mandatory; optional independent Evaluator Agent verdicts are supported
   * while blocking self-evaluation. Per-run acceptance is strictly isolated from historical quality metrics.
   */
  public verifyTaskResult(
    runId: string,
    options: {
      validators: readonly DeterministicValidatorInput[];
      evaluatorVerdicts?: readonly EvaluatorAgentVerdictInput[];
      agentDeclaredSuccess?: boolean;
      hasUncertainSideEffect?: boolean;
      sideEffectDetails?: string;
      errorSignal?: ExecutionFailureSignalInput;
      requireAllCriteriaCovered?: boolean;
      allowSelfEvaluation?: boolean;
      nowIso?: string;
    },
  ): PersistedVerificationResultRecord {
    if (!this.executionFabric) {
      throw new PolicyViolationError(
        'pro_feature_required',
        'Result verification requires the Pro Agent Execution Fabric',
      );
    }
    const task = this.stateStore.getTask(runId);
    if (!task) {
      throw new PolicyViolationError('task_not_found', `Task '${runId}' not found`);
    }
    if (!task.taskContract) {
      throw new PolicyViolationError(
        'missing_task_contract',
        `Task '${runId}' does not have a frozen TaskContract for verification`,
      );
    }

    const view = this.formatTaskViewFn(task);
    const hasUncertainToolCall =
      task.agentCheckpoint?.toolCalls.some((tc) => tc.state === 'unknown_outcome') ?? false;
    const hasUncertainSideEffect = options.hasUncertainSideEffect ?? hasUncertainToolCall;
    const structuredOutput = view.result ?? undefined;
    const summary = task.summary ?? undefined;
    const artifacts = view.artifacts.map((a) => ({
      name: a.name,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
      sha256: a.sha256,
    }));

    const decision = this.executionFabric.verifyResult({
      contractRecord: task.taskContract,
      runId,
      ...(view.agent_id ? { producerAgentId: view.agent_id } : {}),
      agentDeclaredSuccess: options.agentDeclaredSuccess ?? task.status === 'succeeded',
      ...(summary !== undefined ? { summary } : {}),
      ...(structuredOutput !== undefined ? { structuredOutput } : {}),
      artifacts,
      ...(task.agentCheckpoint ? { outputBytes: task.agentCheckpoint.outputBytesUsed } : {}),
      hasUncertainSideEffect,
      ...(options.sideEffectDetails
        ? { sideEffectDetails: options.sideEffectDetails }
        : hasUncertainToolCall
          ? { sideEffectDetails: 'One or more tool calls ended in unknown_outcome state.' }
          : {}),
      ...(options.errorSignal ? { errorSignal: options.errorSignal } : {}),
      validators: options.validators,
      ...(options.evaluatorVerdicts ? { evaluatorVerdicts: options.evaluatorVerdicts } : {}),
      ...(options.requireAllCriteriaCovered !== undefined
        ? { requireAllCriteriaCovered: options.requireAllCriteriaCovered }
        : {}),
      ...(options.allowSelfEvaluation !== undefined
        ? { allowSelfEvaluation: options.allowSelfEvaluation }
        : {}),
      ...(options.nowIso ? { nowIso: options.nowIso } : {}),
    });

    this.stateStore.updateVerificationResult(runId, decision);
    this.stateStore.appendEvent(runId, 'task_result_verified', {
      contractId: decision.contractId,
      accepted: decision.accepted,
      outcome: decision.outcome,
      selfDeclarationOverridden: decision.selfDeclarationOverridden,
      failedChecks: [...decision.failedChecks],
      uncoveredCriteria: [...decision.uncoveredCriteria],
      decisionHash: decision.decisionHash,
      evidenceCount: decision.evidence.length,
    });
    return decision;
  }

  /**
   * P14.5 — Plans a bounded, policy-constrained recovery action (retry, alternate-Agent routing,
   * human escalation, or fail_closed) for a rejected or failed task run.
   */
  public planTaskRecovery(
    runId: string,
    options: {
      decision?: PersistedVerificationResultRecord;
      errorSignal?: ExecutionFailureSignalInput;
      policy?: Partial<RecoveryPolicyInput>;
      alternateAttemptsUsed?: number;
      attemptedAgentIds?: readonly string[];
      nowIso?: string;
    } = {},
  ): PersistedRecoveryPlanRecord {
    if (!this.executionFabric) {
      throw new PolicyViolationError(
        'pro_feature_required',
        'Recovery planning requires the Pro Agent Execution Fabric',
      );
    }
    const task = this.stateStore.getTask(runId);
    if (!task) {
      throw new PolicyViolationError('task_not_found', `Task '${runId}' not found`);
    }
    if (!task.taskContract) {
      throw new PolicyViolationError(
        'missing_task_contract',
        `Task '${runId}' does not have a frozen TaskContract for recovery planning`,
      );
    }

    const view = this.formatTaskViewFn(task);
    const role = this.getRegistry().resolve(task.role) ?? this.getRegistry().get(task.role);
    const defaultRetryCategories: ExecutionErrorCategoryCode[] = role?.idempotent
      ? ['tool_error', 'model_error', 'timeout', 'incomplete_output', 'verification_failed']
      : [];

    let decision = options.decision ?? task.verificationResult ?? null;
    if (!decision) {
      const hasUncertainToolCall =
        task.agentCheckpoint?.toolCalls.some((tc) => tc.state === 'unknown_outcome') ?? false;
      decision = this.executionFabric.verifyResult({
        contractRecord: task.taskContract,
        runId,
        ...(view.agent_id ? { producerAgentId: view.agent_id } : {}),
        agentDeclaredSuccess: false,
        hasUncertainSideEffect: options.errorSignal?.uncertainSideEffect ?? hasUncertainToolCall,
        errorSignal: options.errorSignal ?? {
          code: task.errorCode ?? 'worker_error',
          message: task.errorMessage ?? 'Task execution failed',
          timedOut: task.status === 'timed_out' || task.errorCode === 'execution_timeout',
          budgetExhausted: task.errorCode === 'budget_exhausted',
          uncertainSideEffect: hasUncertainToolCall,
        },
        validators: [{ id: 'non_empty_output', kind: 'non_empty_output', required: true }],
        requireAllCriteriaCovered: false,
        nowIso: options.nowIso,
      });
    }

    const allowAlternate = options.policy?.allowAlternateAgentRouting ?? false;
    const discoveredAlternates =
      allowAlternate && options.policy?.alternateAgentIds === undefined
        ? this.agentRegistry
            .listAgents({ enabledOnly: true })
            .filter(
              (a) =>
                a.compatible
                && a.id !== view.agent_id
                && (a.role === task.role || (role !== undefined && (a.role === role.id || a.role === role.name))),
            )
            .sort((a, b) => Number(a.source !== 'local_registry') - Number(b.source !== 'local_registry') || a.id.localeCompare(b.id))
            .map((a) => a.id)
        : options.policy?.alternateAgentIds;

    const effectivePolicy: RecoveryPolicyInput = {
      maxRetries: options.policy?.maxRetries ?? task.maxRetries,
      allowRetryOnCategories: options.policy?.allowRetryOnCategories ?? defaultRetryCategories,
      allowAlternateAgentRouting: allowAlternate,
      ...(discoveredAlternates ? { alternateAgentIds: discoveredAlternates } : {}),
      ...(options.policy?.maxAlternateAttempts !== undefined
        ? { maxAlternateAttempts: options.policy.maxAlternateAttempts }
        : {}),
      allowHumanEscalation: options.policy?.allowHumanEscalation ?? true,
    };

    const retriesUsed = Math.max(0, (task.attempts || 1) - 1, task.agentCheckpoint?.retriesUsed ?? 0);
    const plan = this.executionFabric.planRecovery({
      contractRecord: task.taskContract,
      decision,
      state: {
        ...(view.agent_id ? { currentAgentId: view.agent_id } : {}),
        retriesUsed,
        alternateAttemptsUsed: options.alternateAttemptsUsed ?? 0,
        ...(options.attemptedAgentIds ? { attemptedAgentIds: options.attemptedAgentIds } : {}),
      },
      policy: effectivePolicy,
      nowIso: options.nowIso,
    });

    this.stateStore.updateRecoveryPlan(runId, plan);
    this.stateStore.appendEvent(runId, 'task_recovery_planned', {
      action: plan.action,
      policyPermitted: plan.policyPermitted,
      ...(plan.targetAgentId ? { targetAgentId: plan.targetAgentId } : {}),
      attemptNumber: plan.attemptNumber,
      remainingRetries: plan.remainingRetries,
      effectiveRetryCap: plan.effectiveRetryCap,
      reasonCode: plan.reasonCode,
      ...(plan.category ? { category: plan.category } : {}),
    });
    return plan;
  }
}
