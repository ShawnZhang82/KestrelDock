import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { resolveEffectiveAgentRuntime } from '../../agent-effective-config.js';
import { applyPermissionProfileEnvelope } from '../../permission-profile.js';
import { createRuntimeDelegationHook } from '../delegation-runtime.js';
import { applyReasoningModeOverride } from '../../reasoning-override.js';
import type { SubagentPolicy } from '../../subagent-instance.js';
import path from 'node:path';
import { GenericAgentAdapter } from '../../../adapters/generic-agent.js';
import { runDeterministicTool } from '../../../adapters/tool-worker.js';
import { buildAgentProfileOverlayText } from '../../agent-registry.js';
import { formatProjectExtensionsPromptBlock, loadProjectExtensions } from '../../project-extensions.js';
import { AgentRoutingRequirementsSchema } from '../../agent-routing.js';
import type { AgentRuntimeSessionHook, DeterministicValidatorInput, ScopedContextEntryRecord } from '../../execution-fabric-hook.js';
import { appendRotatingLog } from '../../log-manager.js';
import { assertDataPolicyCompliance, PolicyViolationError } from '../../policy.js';
import { runPostPipeline, type PostPipelineOutcome } from '../../post-pipeline.js';
import { buildFrozenPrefixPrompt } from '../../prefix.js';
import { QueueBackpressureError } from '../../scheduler.js';
import { extractMentionedDiffPaths, validateWorkspaceGroundedPaths } from '../../schema-validator.js';
import { redactSensitiveText } from '../../secret-hygiene.js';
import { classifyTaskFailure, computeRetryBackoffMs, isTaskRetryIdempotent } from '../../task-recovery.js';
import { TERMINAL_TASK_STATUSES, type ArtifactEntry, type CapabilityBinding, type DispatchRequest, type InferenceBackend, type PreparedWorkspace, type ResolvedWorkerSelection, type RoleDefinition, type RunAuditRecord, type TaskMetrics, type TaskStatus, type WorkerAdapter, type WorkerExecutionContext } from '../../types.js';
import { shouldEnableOpsQueryForRole } from '../../ops-query-tools.js';
import { buildWorkerLogCallback } from '../../worker-log.js';
import { isBackendUnavailableError, runZeroModelFallback } from '../../zero-model-fallback.js';
import { runOpsAssistantConsult } from '../../ops-consult.js';
import {
  createSubagentProposalViaHook,
  type DispatchRuntimeOptions,
  type TaskExecutionEngineDeps,
  type TaskSummaryView,
} from './types-and-helpers.js';

export interface TaskLifecycleRunnerHost {
  formatTaskView: (task: import('../../types.js').TaskRecord) => TaskSummaryView;
  dispatchTask: (rawRequest: Record<string, unknown>, dispatchOpts?: DispatchRuntimeOptions) => Promise<TaskSummaryView>;
  cancelTask: (runId: string) => Promise<TaskSummaryView | null>;
}

/**
 * P57 Wave 3b (BUG-020): Cohesive Local Task Execution Lifecycle, Verification,
 * Post-Pipeline & Bounded Retry Runner extracted from TaskExecutionEngine.
 */
export class TaskLifecycleRunner {
  constructor(
    private readonly deps: TaskExecutionEngineDeps,
    private readonly host: TaskLifecycleRunnerHost,
  ) {}

  private resolveExtractor(role: RoleDefinition): {
    capability?: CapabilityBinding;
    backend?: InferenceBackend;
  } {
    const cap =
      this.deps.config.capabilityBindings['general_research'] ??
      (role.capability ? this.deps.config.capabilityBindings[role.capability] : undefined);
    if (!cap) return {};
    const backend = this.deps.getBackends().get(cap.backend);
    if (!backend) return {};
    if (role.data_policy === 'local_only' && !backend.isLocal) return {};
    return { capability: cap, backend };
  }

  public async executeTaskLifecycle(params: {
    runId: string;
    role: RoleDefinition;
    adapter: WorkerAdapter;
    resolvedWorker?: ResolvedWorkerSelection;
    request: DispatchRequest;
    workspacePath: string;
    capability?: CapabilityBinding;
    backend?: InferenceBackend;
    timeoutMs: number;
    tenantId?: string | null;
    blackboardContext?: DispatchRuntimeOptions['blackboardContext'];
    allowRuntimeDelegation?: boolean;
    delegationAllowedSubagents?: string[];
    delegationTargetMode?: 'subagents_only' | 'team_members';
    subagentPolicy?: SubagentPolicy;
    signal: AbortSignal;
  }): Promise<void> {
    const {
      runId,
      role: baseLifecycleRole,
      adapter,
      resolvedWorker,
      request,
      workspacePath,
      capability,
      backend,
      timeoutMs,
      tenantId,
      blackboardContext,
      allowRuntimeDelegation,
      delegationAllowedSubagents,
      delegationTargetMode = 'team_members',
      subagentPolicy,
      signal,
    } = params;
    const profileAgent = request.agent_id
      ? (request.agent_version
          ? this.deps.agentRegistry.getAgentVersion(request.agent_id, request.agent_version)
          : this.deps.agentRegistry.getAgent(request.agent_id))
      : undefined;
    const role = applyPermissionProfileEnvelope(baseLifecycleRole, profileAgent?.permission_profile ?? null);
    const effectiveAdapterName = resolvedWorker?.adapterName ?? role.adapter;
    const taskStart = Date.now();
    const existingTask = this.deps.stateStore.getTask(runId);
    if (!existingTask || TERMINAL_TASK_STATUSES.has(existingTask.status)) return;
    const createdMs = existingTask ? Date.parse(existingTask.createdAt) : taskStart;
    const queueMs = Math.max(0, taskStart - createdMs);

    let workspace: PreparedWorkspace | null = null;
    const allArtifacts: ArtifactEntry[] = [];
    let keepWorktreeForApproval = false;
    let finalTerminalStatus: TaskStatus | null = null;
    let agentRuntimeSession: AgentRuntimeSessionHook | undefined;
    let runStartedAtMs = taskStart;

    const cleanupWorktreeIfNeeded = async () => {
      if (workspace && workspace.isIsolatedWorktree && !keepWorktreeForApproval) {
        const ws = workspace;
        workspace = null;
        await ws.cleanup();
        this.deps.stateStore.updateWorktreePath(runId, null);
      }
    };

    try {
      // 1. PREPARING
      const prepareStart = Date.now();
      const attemptNumber = (existingTask?.attempts ?? 0) + 1;
      this.deps.stateStore.transitionStatus(runId, 'preparing', {
        attempts: attemptNumber,
      });
      if (attemptNumber > 1) {
        this.deps.liveTextStream?.reset(runId, { clearUsage: true });
        this.deps.stateStore.appendEvent(runId, 'retry_attempt_started', {
          attempt: attemptNumber,
          maxRetries: existingTask?.maxRetries ?? role.max_retries,
          idempotent: role.idempotent,
        });
      }

      const { runDir, artifactsDir } = this.deps.stateStore.ensureRunDirs(runId);
      const workspaceToolArgs = request.inputs?.tool_args;
      workspace = await this.deps.platform.workspace.prepare({
        runId,
        sourcePath: workspacePath,
        writeAccess: role.write_access,
        baseRevision: request.inputs?.base_revision,
        workspacesDir: this.deps.config.paths.workspacesDir,
        snapshotDirtyWorktree:
          workspaceToolArgs?.['snapshot_dirty_worktree'] === true,
        snapshotUntrackedPaths: Array.isArray(workspaceToolArgs?.['snapshot_untracked_paths'])
          ? workspaceToolArgs['snapshot_untracked_paths'].filter(
              (item): item is string => typeof item === 'string',
            )
          : undefined,
      });

      if (workspace.worktreePath) {
        this.deps.stateStore.updateWorktreePath(runId, workspace.worktreePath);
      }

      const deploymentAuthorization = {
        profileStorePath: path.join(path.dirname(this.deps.config.paths.nodesFile), 'deployment-profiles.yaml'),
        requester: tenantId
          ? { scope: 'tenant' as const, tenant_id: tenantId }
          : { scope: 'platform' as const },
        listNodes: () => this.deps.nodeFederation.listNodes(),
        probeNode: async (nodeId: string) => {
          const probe = await this.deps.nodeFederation.probeNode(nodeId, { forceRefresh: true, timeoutMs: 3_000 });
          return { online: probe.online, checkedAt: probe.checkedAt };
        },
        // Production remains fail-closed by default unless explicitly opted in or injected.
        providers: this.deps.deploymentProviders,
        locksDir: path.join(this.deps.config.paths.userDataDir, 'deploy-locks'),
      };

      // P44: Per-task fleet-ops runtime shared by pre-pipeline deterministic
      // steps and the tool_worker adapter (local-direct vs Hub-client routing).
      const opsRuntime = this.deps.opsRuntimeFactory
        ? this.deps.opsRuntimeFactory({
            taskRunId: runId,
            parentRunId: existingTask?.auditContext?.parentRunId ?? null,
            traceId: existingTask?.auditContext?.traceId ?? null,
          })
        : undefined;

      // Sandwich Stage 1: GATHER (pre_pipeline deterministic tools)
      const preSummaries: string[] = [];
      for (const step of role.pre_pipeline) {
        this.deps.stateStore.appendEvent(runId, 'pre_pipeline_start', { tool: step.tool });
        const toolRes = await runDeterministicTool(step.tool, {
          workdir: workspace.workdir,
          runId,
          stateStore: this.deps.stateStore,
          task: request.task,
          baseRevision: request.inputs?.base_revision,
          paths: request.inputs?.paths,
          toolArgs: { ...(step.args ?? {}), ...(request.inputs?.tool_args ?? {}) },
          permissionTier: role.permission_tier ?? 'read',
          deploymentAuthorization,
          ...(opsRuntime ? { opsRuntime } : {}),
          shellPolicy: {
            trustMode: this.deps.config.security.trustMode,
            extraAllowPatterns: this.deps.config.security.shellExtraAllowPatterns,
            extraDenyPatterns: this.deps.config.security.shellExtraDenyPatterns,
          },
          maxTimeoutSeconds: role.timeout_seconds,
          signal,
        });
        allArtifacts.push(...toolRes.artifacts);
        preSummaries.push(toolRes.contextMarkdown);
        this.deps.stateStore.appendEvent(runId, 'pre_pipeline_end', {
          tool: step.tool,
          ok: toolRes.ok,
        });
      }

      const prepareMs = Date.now() - prepareStart;
      const prePipelineSummaryText = preSummaries.join('\n\n');

      // Compute L1 prefix hash for audit
      const prefixPreview = buildFrozenPrefixPrompt({
        role,
        request,
        workspace,
        prePipelineSummaryText,
      });

      // 2. RUNNING (Sandwich Stage 2: REASON or TOOL)
      this.deps.stateStore.transitionStatus(runId, 'running');
      runStartedAtMs = Date.now();
      const taskRecordForSession = this.deps.stateStore.getTask(runId);
      agentRuntimeSession =
        this.deps.executionFabric && taskRecordForSession?.taskContract
          ? this.deps.executionFabric.createRuntimeSession({
              runId,
              contractRecord: taskRecordForSession.taskContract,
              role,
              timeoutSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)),
              startedAtMs: runStartedAtMs,
              previousCheckpoint: taskRecordForSession.agentCheckpoint ?? null,
            })
          : undefined;
      if (agentRuntimeSession) {
        agentRuntimeSession.transition('running');
        this.deps.stateStore.updateAgentCheckpoint(runId, agentRuntimeSession.getCheckpoint(0));
        this.deps.stateStore.appendEvent(
          runId,
          'agent_execution_event',
          agentRuntimeSession.sanitizeExecutionEvent('run_state_changed', { role: role.id }, 'running'),
          { source: request.agent_id ? 'agent' : 'worker' },
        );
      }

      // P14.4 — Assemble bounded, tenant-isolated task/agent/workflow context before execution
      let assembledContextText: string | undefined;
      if (this.deps.executionFabric && taskRecordForSession) {
        try {
          const artifactEntries: ScopedContextEntryRecord[] = allArtifacts
            .filter((art) => /^[a-f0-9]{64}$/.test(art.sha256))
            .map((art, idx) => ({
              id: `ctx_pre_art_${runId}_${idx}`,
              scope: 'task',
              tenantId: taskRecordForSession.auditContext?.tenantId ?? null,
              runId,
              priority: 50,
              provenance: {
                sourceKind: 'artifact_registry',
                producerId: 'pre_pipeline',
                sourceRunId: runId,
                createdAt: new Date().toISOString(),
                sha256: art.sha256,
              },
              payload: {
                kind: 'artifact_ref',
                runId,
                artifactName: art.name,
                mimeType: art.mimeType,
                sizeBytes: art.sizeBytes,
                sha256: art.sha256,
                summary: `Pre-pipeline artifact '${art.name}' (${art.sizeBytes} bytes)`,
              },
            }));
          const bundle = this.deps.assembleTaskContext(runId, { extraEntries: artifactEntries });
          if (bundle.entries.length > 0 || bundle.rejected.length > 0) {
            this.deps.stateStore.appendEvent(runId, 'context_assembled', {
              bundleHash: bundle.bundleHash,
              includedEntries: bundle.stats.includedEntries,
              rejectedEntries: bundle.stats.rejectedEntries,
              totalBytes: bundle.stats.totalBytes,
              compacted: bundle.stats.compacted,
            });
          }
          if (bundle.entries.length > 0) {
            const lines = bundle.entries.map((entry) => {
              const p = entry.payload;
              if (p.kind === 'artifact_ref') {
                return `- [${entry.scope}|artifact_ref] ${p.artifactName} (run=${p.runId}, sha256=${p.sha256.slice(0, 12)}): ${p.summary}`;
              }
              if (p.kind === 'structured_summary') {
                return `- [${entry.scope}|summary] ${p.title}: ${p.summary}`;
              }
              return `- [${entry.scope}|state] ${p.key}=${JSON.stringify(p.value)}`;
            });
            assembledContextText = `Scoped Context Bundle (hash=${bundle.bundleHash.slice(0, 12)}, bytes=${bundle.stats.totalBytes}):\n${lines.join('\n')}`;
          }
        } catch {
          // Best-effort context assembly must not prevent task execution if optional entries fail.
        }
      }

      const execAgent = request.agent_id
        ? (request.agent_version
            ? this.deps.agentRegistry.getAgentVersion(request.agent_id, request.agent_version)
            : this.deps.agentRegistry.getAgent(request.agent_id))
        : undefined;
      let effectiveExecRole: RoleDefinition = role;
      if (execAgent) {
        const independentAgent = Boolean(
          execAgent.source === 'local_registry' || execAgent.chat_exposure === 'assistant' || execAgent.has_local_override,
        );
        const runtime = resolveEffectiveAgentRuntime({
          role,
          agent: execAgent,
          chatExposure: execAgent.chat_exposure ?? 'subagent',
          independent: independentAgent,
          subjectId: execAgent.id,
          roleRegistry: this.deps.getRegistry(),
          validateMcpBindings: (sid, dp, binds) =>
            this.deps.mcpPool.assertRoleBindingsAllowed({ ...role, id: sid, data_policy: dp, mcp_tools: binds }),
        });
        effectiveExecRole = {
          ...role,
          data_policy: runtime.dataPolicy,
          mcp_tools: runtime.mcpTools,
          pre_pipeline: runtime.prePipeline,
          tools: runtime.tools,
          max_turns: runtime.maxTurns,
          soulContent: runtime.soulContent,
          skills: Array.from(new Set([...role.skills, ...(execAgent.skills ?? [])])),
          skillContents: runtime.skills,
        };
        this.deps.mcpPool.assertRoleBindingsAllowed(effectiveExecRole);
      }
      const isIndependentAssistantChat = Boolean(
        (execAgent && (execAgent.chat_exposure ?? 'subagent') === 'assistant') ||
          taskRecordForSession?.auditContext?.rawAssistantOutput === true,
      );
      const resultSchema = isIndependentAssistantChat ? undefined : this.deps.getRegistry().getSchema(role.id);
      const extractor = resultSchema ? this.resolveExtractor(role) : undefined;

      // P36.1 + P53.4: Inject tighten-only Agent cognitive profile & FTS5-recalled persistent memory (active rules prioritized, proposed rules excluded)
      if (execAgent) {
        const queryHint = String(request.task ?? '').slice(0, 400);
        const memEntries = execAgent.memory_namespace
          ? (() => {
              const tenantIdForMem = taskRecordForSession?.auditContext?.tenantId ?? undefined;
              const searched = this.deps.stateStore
                .searchAgentMemory(execAgent.memory_namespace, {
                  query: queryHint,
                  includeProposed: false,
                  tenantId: tenantIdForMem,
                  limit: 12,
                })
                .map((h) => h.entry);
              const activeRules = this.deps.stateStore
                .listAgentMemoryEntries(execAgent.memory_namespace, {
                  kind: 'rule',
                  tenantId: tenantIdForMem,
                  limit: 6,
                })
                .filter((e) => e.status === 'active');
              const seenKeys = new Set(activeRules.map((r) => r.entryKey));
              return [...activeRules, ...searched.filter((e) => !seenKeys.has(e.entryKey))].slice(0, 12);
            })()
          : [];
        const profileBlock = buildAgentProfileOverlayText(execAgent, memEntries);
        if (profileBlock) {
          assembledContextText = assembledContextText
            ? `${profileBlock}\n\n${assembledContextText}`
            : profileBlock;
        }
      }

      // P59.2: Best-effort non-privileged `.kdk/` project extensions (instructions.md & skills/).
      // Strictly read-only & isolated so missing or malformed `.kdk/` files never disrupt normal runs.
      const tenantIdForHooks = taskRecordForSession?.auditContext?.tenantId ?? undefined;
      if (request.project) {
        try {
          const projRec = this.deps.projectManager.getProject(request.project, { tenantId: tenantIdForHooks });
          if (projRec && this.deps.projectManager.isLocalProject(projRec)) {
            const projectExt = loadProjectExtensions(projRec.root_path);
            const extBlock = formatProjectExtensionsPromptBlock(projectExt, request.task);
            if (extBlock) {
              assembledContextText = assembledContextText
                ? `${assembledContextText}\n\n${extBlock}`
                : extBlock;
            }
          }
        } catch {
          // Never block task execution on optional `.kdk/` extensions
        }
      }

      // P37.1: Wire workflow Shared Blackboard CAS hook from trusted DispatchRuntimeOptions
      const wfRunId = blackboardContext?.workflowRunId?.trim() || null;
      const wfStageId = blackboardContext?.stageId?.trim() || null;
      const wfBlackboardNamespaces = blackboardContext?.writeNamespaces;

      const blackboardHook = wfRunId
        ? {
            read: () => {
              const wfRun = this.deps.stateStore.getWorkflowRun(wfRunId);
              if (!wfRun || (tenantIdForHooks !== undefined && wfRun.tenantId !== tenantIdForHooks)) return null;
              return wfRun.blackboard ?? null;
            },
            patch: (expectedVersion: number, entries: Record<string, unknown>) => {
              const res = this.deps.stateStore.patchWorkflowBlackboard(wfRunId, {
                expectedVersion,
                entries,
                writerStageId: wfStageId,
                allowedNamespaces: wfBlackboardNamespaces,
                tenantId: tenantIdForHooks,
              });
              if (res.ok && res.blackboard) {
                const wfRun = this.deps.stateStore.getWorkflowRun(wfRunId);
                if (wfRun && (tenantIdForHooks === undefined || wfRun.tenantId === tenantIdForHooks)) {
                  this.deps.stateStore.appendWorkflowRunEvent(
                    wfRunId,
                    wfRun.workflowId,
                    'workflow_blackboard_patched',
                    {
                      stageId: wfStageId,
                      version: res.blackboard.version,
                      keys: Object.keys(entries),
                    },
                  );
                }
              }
              return res;
            },
          }
        : undefined;

      const delegationBundle = createRuntimeDelegationHook({
        runId,
        agentRegistry: this.deps.agentRegistry,
        roleRegistry: this.deps.getRegistry(),
        workerRegistry: this.deps.workerRegistry,
        stateStore: this.deps.stateStore,
        getTaskViewAsync: async (id) => {
          const t = this.deps.stateStore.getTask(id);
          return t ? this.host.formatTaskView(t) : null;
        },
        cancelTask: (id) => this.host.cancelTask(id),
        mode: delegationTargetMode,
        ...(delegationAllowedSubagents !== undefined ? { allowedSubagents: delegationAllowedSubagents } : {}),
        parentDataPolicy: effectiveExecRole.data_policy ?? role.data_policy,
        subagentPolicy: subagentPolicy ?? execAgent?.subagent_policy ?? (delegationTargetMode === 'subagents_only' ? 'auto_review' : 'auto_all'),
        threadId: taskRecordForSession?.auditContext?.chatThreadId ?? null,
        tenantId: taskRecordForSession?.auditContext?.tenantId ?? null,
        validateMcpBindings: (subjectId, dataPolicy, bindings) =>
          this.deps.mcpPool.assertRoleBindingsAllowed({ ...effectiveExecRole, id: subjectId, data_policy: dataPolicy, mcp_tools: bindings }),
        instanceStore: {
          create: (input) => this.deps.stateStore.createSubagentInstance(input),
          get: (id) => this.deps.stateStore.getSubagentInstance(id),
          markUsed: (id) => this.deps.stateStore.markSubagentInstanceUsed(id),
        },
        createProposal: (input) => createSubagentProposalViaHook(input, {
          listPendingByParent: () => this.deps.stateStore.listSubagentProposals({ parentRunId: runId }),
          appendItems: (proposalId, items) => {
            const updated = this.deps.stateStore.appendItemsToPendingSubagentProposal(proposalId, items, 6);
            return updated ? { proposalId: updated.proposalId } : null;
          },
          create: (row) => this.deps.stateStore.createSubagentProposal(row),
          defaultContext: {
            threadId: taskRecordForSession?.auditContext?.chatThreadId ?? null,
            parentRunId: runId,
            parentAgentId: execAgent?.id ?? null,
            parentRole: role.id,
            tenantId: taskRecordForSession?.auditContext?.tenantId ?? null,
            originalRequest: String(taskRecordForSession?.task ?? request.task ?? '').slice(0, 6000),
            workspace: request.inputs?.workspace ?? workspace?.workdir ?? null,
          },
        }),
        workspaceWorkdir: workspace?.workdir ?? (typeof request.inputs?.workspace === 'string' ? request.inputs.workspace : null),
        originalRequest: String(taskRecordForSession?.task ?? request.task ?? '').slice(0, 6000),
        ...(execAgent?.id ? { selfAgentId: execAgent.id } : {}),
        ...(taskRecordForSession?.auditContext ? { auditContext: taskRecordForSession.auditContext } : {}),
        parentTaskContract: taskRecordForSession?.taskContract ?? undefined,
        delegateChildTaskFn: this.deps.delegateChildTask
          ? (parentRunId, input, opts) => this.deps.delegateChildTask!(parentRunId, input as never, opts)
          : undefined,
        dispatchChildTaskFn: this.deps.dispatchChildTaskFn,
      });
      const delegationHook = allowRuntimeDelegation === true && delegationBundle.enabled ? delegationBundle.hook : undefined;

      // P40.2: Wire fail-closed allowlisted workflow invocation hook only when Agent declares allowed_workflows
      const allowedWorkflowsForExec = execAgent?.allowed_workflows ?? [];
      const workflowInvocationHook =
        execAgent &&
        allowedWorkflowsForExec.length > 0 &&
        this.deps.invokeWorkflowForAgent &&
        this.deps.getWorkflowRunSummaryForAgent
          ? {
              allowedWorkflows: [...allowedWorkflowsForExec],
              invokeWorkflow: async (input: {
                workflowId: string;
                inputs?: Record<string, unknown>;
                waitSeconds?: number;
              }) => {
                const res = await this.deps.invokeWorkflowForAgent!({
                  agentId: execAgent.id,
                  workflowId: input.workflowId,
                  inputs: input.inputs,
                  waitSeconds: input.waitSeconds,
                  auditContext: {
                    ...(taskRecordForSession?.auditContext ?? {}),
                    parentRunId: runId,
                  },
                });
                if (res.ok && res.run_id) {
                  this.deps.stateStore.appendEvent(runId, 'workflow_invoked', {
                    workflowRunId: res.run_id,
                    workflowId: res.workflow_id ?? input.workflowId,
                    status: res.status ?? 'running',
                    awaitingApprovalStage: res.awaiting_approval_stage ?? null,
                  });
                }
                return res;
              },
              getWorkflowRun: async (targetWfRunId: string) =>
                this.deps.getWorkflowRunSummaryForAgent!({
                  runId: targetWfRunId,
                  tenantId: tenantIdForHooks,
                }),
            }
          : undefined;

      const effectiveExecCapability = applyReasoningModeOverride(capability, request.reasoning_mode);
      const execCtx: WorkerExecutionContext = {
        runId,
        role: effectiveExecRole,
        request,
        workspace,
        runDir,
        artifactsDir,
        prePipelineArtifacts: allArtifacts,
        prePipelineSummaryText,
        backend,
        capability: effectiveExecCapability,
        extractorBackend: extractor?.backend,
        extractorCapability: extractor?.capability,
        ...(this.deps.loopbackProxy ? { loopbackProxy: this.deps.loopbackProxy } : {}),
        platform: this.deps.platform,
        structuredOutputMode: this.deps.config.dispatcher.structuredOutputMode,
        resultSchema,
        toolCommandProfiles: this.deps.config.toolCommandProfiles,
        mcpPool: this.deps.mcpPool,
        deploymentAuthorization,
        ...(opsRuntime ? { opsRuntime } : {}),
        // P44 Task 11: read-only ops query chat tools are strictly gated to the
        // ops/operator role; general-assistant and every other role never sees them.
        ...(this.deps.opsQueryFactory && shouldEnableOpsQueryForRole(effectiveExecRole.id)
          ? {
              opsQuery: this.deps.opsQueryFactory({
                taskRunId: runId,
                parentRunId: existingTask?.auditContext?.parentRunId ?? null,
                traceId: existingTask?.auditContext?.traceId ?? null,
              }),
            }
          : {}),
        taskContract: taskRecordForSession?.taskContract ?? null,
        agentRuntimeSession,
        ...(assembledContextText ? { assembledContextText } : {}),
        ...(resolvedWorker ? { resolvedWorker } : {}),
        ...(blackboardHook ? { blackboard: blackboardHook } : {}),
        ...(delegationHook
          ? {
              delegation: delegationHook,
              ...(delegationTargetMode === 'subagents_only'
                ? { delegationSubagentsOnly: true, delegationCandidates: delegationBundle.candidates }
                : {}),
            }
          : {}),
        ...(workflowInvocationHook ? { workflowInvocation: workflowInvocationHook } : {}),
        ...(execAgent?.id === 'general-assistant'
          ? {
              opsConsult: {
                consultOpsAssistant: (input: { question: string }) =>
                  runOpsAssistantConsult(
                    {
                      dispatchTask: (req, opts) => this.host.dispatchTask(req, opts),
                      getTask: (id) => this.deps.stateStore.getTask(id),
                      getParentTask: () => {
                        const rec = this.deps.stateStore.getTask(runId);
                        return rec ? { runId: rec.runId, auditContext: rec.auditContext } : null;
                      },
                      listThreadMessages: (tid, tId) =>
                        this.deps.stateStore.listChatMessages(tid, { tenantId: tId, limit: 12 }).map((m) => ({
                          senderRole: m.senderRole,
                          senderLabel: m.senderLabel,
                          content: m.content,
                        })),
                      appendParentEvent: (et, pl) => { this.deps.stateStore.appendEvent(runId, et, pl); },
                      cancelTask: (id) => this.host.cancelTask(id),
                    },
                    { question: input.question, signal },
                  ),
              },
            }
          : {}),
        timeoutMs,
        signal,
        onPid: (pid, pgid) => {
          this.deps.stateStore.updateProcessInfo(runId, pid, pgid);
          this.deps.stateStore.appendEvent(runId, 'worker_spawned', { pid, pgid });
        },
        onEvent: (ev) => {
          // Adapter-originated events are attributed by the trusted dispatch request,
          // never by a source label supplied by the adapter payload.
          const source = request.agent_id ? 'agent' : 'worker';
          this.deps.stateStore.appendEvent(
            runId,
            String(ev['type'] ?? 'worker_event'),
            ev,
            { source },
          );
        },
        onTextDelta: (delta, opts) => {
          if (opts?.reset) this.deps.liveTextStream?.reset(runId);
          if (delta) this.deps.liveTextStream?.pushDelta(runId, delta);
        },
        onUsageUpdate: (usage) => {
          this.deps.liveTextStream?.pushUsage(runId, usage);
        },
      };

      let workerOutput;
      const lifecycleAgentRequirements = request.agent_requirements === undefined
        ? null
        : AgentRoutingRequirementsSchema.parse(request.agent_requirements);
      const hasExplicitModelRequirement = Boolean(
        lifecycleAgentRequirements?.backend || lifecycleAgentRequirements?.model_id,
      );
      const allowExplicitModelFallback = !hasExplicitModelRequirement || lifecycleAgentRequirements?.allow_partial === true;
      const explicitModelReason = hasExplicitModelRequirement
        ? `explicit model requirement unavailable (backend=${lifecycleAgentRequirements?.backend ?? 'any'}, model_id=${lifecycleAgentRequirements?.model_id ?? 'any'})`
        : null;
      try {
        // Fast pre-flight for subprocess pi_worker on thin hubs: avoid spawning `pi` to hang
        // against a dead local inference server when zero-model fallback can respond immediately.
        if (
          effectiveAdapterName === 'pi_worker' &&
          backend &&
          allowExplicitModelFallback
        ) {
          const preHealth = await backend.healthCheck(signal);
          if (!preHealth.ok) {
            workerOutput = await runZeroModelFallback(
              execCtx,
              this.deps.stateStore,
              [explicitModelReason, preHealth.error ?? 'fetch failed (backend offline)'].filter(Boolean).join('; '),
            );
          }
        }
        if (!workerOutput) {
          workerOutput = await adapter.execute(execCtx);
        }
      } catch (execErr) {
        // 1. Thin-hub / zero-model native fallback:
        // When a node has no running local LLM inference server (e.g. ECONNREFUSED / fetch failed)
        // and no federated compute peer took the task, gracefully execute via KestrelDock's
        // zero-model OOXML synthesizer (for office roles) or deterministic local context handoff
        // (for read-only analysis roles) instead of dead-ending on `worker_error: fetch failed`.
        const canTryZeroModelFallback =
          effectiveAdapterName !== 'tool_worker' &&
          !signal.aborted &&
          !(execErr instanceof PolicyViolationError) &&
          allowExplicitModelFallback &&
          isBackendUnavailableError(execErr);

        if (canTryZeroModelFallback) {
          const checkBackend = backend ?? extractor?.backend;
          const health = checkBackend ? await checkBackend.healthCheck() : { ok: false };
          if (!health.ok) {
            const origMsg = execErr instanceof Error ? execErr.message : String(execErr);
            workerOutput = await runZeroModelFallback(
              execCtx,
              this.deps.stateStore,
              [explicitModelReason, origMsg].filter(Boolean).join('; '),
            );
          }
        }

        if (!workerOutput) {
          // 2. Optional opt-in runtime fallback (`fallback_on_error: true` on external cli_worker):
          // Triggered ONLY for idempotent non-worktree roles after primary worker retries are exhausted,
          // never for user cancellation, timeout-aborted signals, or PolicyViolationError.
          const activeWorkerId = resolvedWorker?.workerId ?? role.worker_id;
          const extWorker =
            effectiveAdapterName === 'cli_worker' && activeWorkerId
              ? this.deps.workerRegistry.getWorker(activeWorkerId)
              : undefined;
          const currentAttempt = this.deps.stateStore.getTask(runId)?.attempts ?? 1;
          const hasRetriesLeft =
            role.idempotent && role.max_retries > 0 && currentAttempt <= role.max_retries;
          const canTryRuntimeFallback =
            Boolean(extWorker?.fallback_on_error) &&
            !signal.aborted &&
            !(execErr instanceof PolicyViolationError) &&
            !hasRetriesLeft;

          if (!canTryRuntimeFallback || !extWorker) {
            throw execErr;
          }

          if (!role.idempotent || role.write_access === 'isolated_worktree') {
            this.deps.stateStore.appendEvent(runId, 'worker_fallback_skipped', {
              from: `cli_worker:${extWorker.id}`,
              reason: 'non_idempotent_role',
              originalError: execErr instanceof Error ? execErr.message : String(execErr),
            });
            throw execErr;
          }

          const genericAdapter = this.deps.adapters.get('generic_agent');
          const fbBackend = backend ?? extractor?.backend;
          const fbCapability = capability ?? extractor?.capability;
          if (!(genericAdapter instanceof GenericAgentAdapter) || !fbBackend || !fbCapability) {
            throw execErr;
          }

          const effectiveFallbackRole =
            resolvedWorker?.effectiveNetworkPolicy === 'local_only'
              ? { ...role, data_policy: 'local_only' as const }
              : role;
          assertDataPolicyCompliance(effectiveFallbackRole, fbBackend);
          const origMsg = execErr instanceof Error ? execErr.message : String(execErr);
          const dispatcherLogLine = `[dispatcher] External worker '${extWorker.id}' failed (${origMsg}); fallback_on_error=true -> falling back to built-in generic_agent.\n`;
          await appendRotatingLog(
            path.join(runDir, 'worker.log'),
            dispatcherLogLine,
            'utf8',
            {},
            buildWorkerLogCallback(execCtx),
          );
          this.deps.stateStore.appendEvent(runId, 'worker_fallback', {
            from: `cli_worker:${extWorker.id}`,
            to: 'generic_agent',
            reason: 'worker_runtime_error',
            originalError: origMsg,
          });

          workerOutput = await genericAdapter.execute(
            {
              ...execCtx,
              backend: fbBackend,
              capability: fbCapability,
            },
            {
              enableWorkspaceTools: true,
              fallbackFrom: `cli_worker_error:${extWorker.id}`,
            },
          );
          workerOutput.sandboxType = `fallback_on_error_generic_agent:${extWorker.id}`;
        }
      }

      if (signal.aborted) {
        const timedOut = this.deps.scheduler.wasTimedOut(runId);
        throw new Error(timedOut ? 'Task execution timed out' : 'Task cancelled by user');
      }

      allArtifacts.push(...workerOutput.artifacts);

      // P58.2b: Auto-register RunFileJournal unified diff artifact (`changes.diff`) when workspace mutations occurred
      try {
        const changesDiffAbs = path.join(artifactsDir, 'changes.diff');
        if (
          fs.existsSync(changesDiffAbs) &&
          !allArtifacts.some((a) => a.name === 'changes.diff')
        ) {
          const buf = fs.readFileSync(changesDiffAbs);
          if (buf.byteLength > 0) {
            allArtifacts.push({
              name: 'changes.diff',
              relativePath: 'artifacts/changes.diff',
              sizeBytes: buf.byteLength,
              sha256: createHash('sha256').update(buf).digest('hex'),
              mimeType: 'text/plain; charset=utf-8',
            });
          }
        }
      } catch {
        // Best-effort artifact registration
      }

      // 3. VALIDATING (Sandwich Stage 3: VERIFY — deterministic post_pipeline + Schema check)
      const validateStart = Date.now();
      this.deps.stateStore.transitionStatus(runId, 'validating', {
        pid: null,
        pgid: null,
      });

      let postOutcome: PostPipelineOutcome | null = null;
      if (role.post_pipeline.length > 0) {
        postOutcome = await runPostPipeline(execCtx, this.deps.stateStore);
        allArtifacts.push(...postOutcome.artifacts);
      }

      const audit: RunAuditRecord = {
        role: role.name,
        roleConfigHash: role.configHash,
        profileName: this.deps.config.profileName,
        profileConfigHash: this.deps.config.profileConfigHash,
        adapterName: effectiveAdapterName,
        ...(resolvedWorker
          ? {
              resolvedWorkerRef: resolvedWorker.workerRef,
              resolvedWorkerId: resolvedWorker.workerId ?? null,
              effectiveNetworkPolicy: resolvedWorker.effectiveNetworkPolicy,
              workerSelectionReason: resolvedWorker.selectionReason,
            }
          : {}),
        capability: role.capability,
        fulfillment: workerOutput.fulfillment ?? 'complete',
        executionMode: workerOutput.fallbackPlanId ? 'degraded' : 'primary',
        ...(workerOutput.degradationReason ? { degradationReason: redactSensitiveText(workerOutput.degradationReason).slice(0, 300) } : {}),
        ...(workerOutput.fallbackPlanId ? { fallbackPlanId: workerOutput.fallbackPlanId } : {}),
        backendName: backend?.name ?? null,
        baseModelId: capability?.model_id ?? null,
        quant: capability?.quant ?? null,
        adapterId: capability?.adapter?.id ?? null,
        adapterCheckpoint: capability?.adapter?.checkpoint ?? null,
        adapterSha256: capability?.adapter?.sha256 ?? null,
        reasoningMode: capability?.reasoning_mode ?? null,
        dataPolicy: role.data_policy,
        sandboxProfile: role.sandbox_profile,
        sandboxed: workerOutput.sandboxed,
        sandboxType: workerOutput.sandboxType,
        baseRevision: workspace.baseRevision,
        isDirty: workspace.isDirty,
        l1PrefixHash: prefixPreview.l1Hash,
      };

      this.deps.stateStore.appendEvent(runId, 'worker_fulfillment', {
        fulfillment: audit.fulfillment,
        executionMode: audit.executionMode,
        degradationReason: audit.degradationReason ?? null,
        fallbackPlanId: audit.fallbackPlanId ?? null,
      });

      if (postOutcome && !postOutcome.ok) {
        const validateMs = Date.now() - validateStart;
        const metrics: TaskMetrics = {
          ...workerOutput.metrics,
          queueMs,
          prepareMs,
          validateMs,
          totalMs: Date.now() - createdMs,
        };
        this.deps.stateStore.transitionStatus(runId, 'failed', {
          pid: null,
          pgid: null,
          audit,
          metrics,
          artifacts: allArtifacts,
          errorCode: postOutcome.errorCode ?? 'post_pipeline_failed',
          errorMessage: postOutcome.errorMessage ?? 'Post-pipeline verification failed',
        });
        finalTerminalStatus = 'failed';
        return;
      }

      // For isolated_worktree roles (Writer), deterministic post_pipeline facts always win
      let preParsed = workerOutput.structuredResult;
      if (role.write_access === 'isolated_worktree' && postOutcome) {
        const directJson = this.deps.validator.tryExtractJsonFromText(workerOutput.rawText);
        const parsedSummary =
          directJson &&
          typeof directJson === 'object' &&
          !Array.isArray(directJson) &&
          typeof (directJson as Record<string, unknown>)['summary'] === 'string'
            ? ((directJson as Record<string, unknown>)['summary'] as string)
            : workerOutput.rawText
                .split('\n')
                .map((l) => l.replace(/^#+\s*/, '').trim())
                .find((l) => l.length > 0)
                ?.slice(0, 300) ?? `Updated ${postOutcome.changedFiles.length} file(s)`;

        preParsed = {
          summary: parsedSummary,
          changed_files: postOutcome.changedFiles,
          verification: {
            patch_scope_ok: postOutcome.patchScopeOk,
            lint_and_test_ok: postOutcome.lintAndTestOk,
            notes: postOutcome.notes.join(' | '),
          },
          patch_artifact: postOutcome.patchArtifactName,
          approval_status: 'pending_approval',
          notes: postOutcome.notes,
        };
      }

      const assistantText = workerOutput.rawText.trim();
      const validation: {
        valid: boolean;
        data?: Record<string, unknown>;
        errors?: string[];
        usedExtractor: boolean;
      } = resultSchema
        ? await this.deps.validator.validateOrExtract({
            roleName: role.name,
            schema: resultSchema,
            rawText: workerOutput.rawText,
            preParsed,
            extractorBackend:
              this.deps.config.dispatcher.structuredOutputMode === 'extract_markdown'
                ? extractor?.backend
                : undefined,
            extractorCapability:
              this.deps.config.dispatcher.structuredOutputMode === 'extract_markdown'
                ? extractor?.capability
                : undefined,
            signal,
          })
        : assistantText
          ? { valid: true, data: { summary: assistantText }, usedExtractor: false }
          : { valid: false, errors: ['Assistant produced an empty response'], usedExtractor: false };

      // Grounding check: for LLM-generated reviewer/scout/tester outputs, reject fabricated/hallucinated file paths
      const isRepoGroundedRole =
        role.name === 'reviewer' ||
        role.name === 'scout' ||
        role.name === 'tester' ||
        role.result_schema.endsWith('reviewer-result.json') ||
        role.result_schema.endsWith('scout-result.json') ||
        role.result_schema.endsWith('tester-result.json');
      if (validation.valid && validation.data && isRepoGroundedRole) {
        // Also cover deterministic Tester fast-path results; its current path arrays are empty,
        // but future schema additions must not silently bypass workspace grounding.
        const diffMentionedPaths = extractMentionedDiffPaths(prePipelineSummaryText);
        const groundingErrors = validateWorkspaceGroundedPaths({
          data: validation.data,
          workspacePath: workspace.workdir,
          allowedExtraPaths: diffMentionedPaths,
        });
        if (groundingErrors.length > 0) {
          validation.valid = false;
          validation.errors = groundingErrors;
          this.deps.stateStore.appendEvent(runId, 'grounding_validation_failed', {
            role: role.name,
            errors: groundingErrors,
          });
        }
      }

      const validateMs = Date.now() - validateStart;

      const metrics: TaskMetrics = {
        ...workerOutput.metrics,
        queueMs,
        prepareMs,
        validateMs,
        totalMs: Date.now() - createdMs,
        modelCalls:
          (workerOutput.metrics.modelCalls ?? 0) + (validation.usedExtractor ? 1 : 0),
      };

      if (agentRuntimeSession?.syncExternalUsage) {
        const totalTokens = (metrics.promptTokens ?? 0) + (metrics.completionTokens ?? 0);
        const outputBytes = Buffer.byteLength(workerOutput.rawText ?? '', 'utf8');
        agentRuntimeSession.syncExternalUsage(
          {
            turns: metrics.turns,
            toolCalls: metrics.toolCalls,
            tokens: totalTokens > 0 ? totalTokens : undefined,
            outputBytes: outputBytes > 0 ? outputBytes : undefined,
          },
          Date.now() - runStartedAtMs,
        );
      }

      if (!validation.valid || !validation.data) {
        const errMsg = (validation.errors ?? ['Invalid structured output']).join('; ');
        const currentAttempt = this.deps.stateStore.getTask(runId)?.attempts ?? 1;
        if (
          this.tryScheduleRetry({
            runId,
            role,
            adapter,
            request,
            workspacePath,
            capability,
            backend,
            timeoutMs,
            tenantId,
            attempt: currentAttempt,
            errorCode: 'schema_validation_failed',
            errorMessage: errMsg,
          })
        ) {
          return;
        }
        this.deps.stateStore.transitionStatus(runId, 'failed', {
          pid: null,
          pgid: null,
          audit,
          metrics,
          artifacts: allArtifacts,
          errorCode: 'schema_validation_failed',
          errorMessage: errMsg,
        });
        if (agentRuntimeSession) {
          agentRuntimeSession.transition('failed', 'unrecoverable_error');
          this.deps.stateStore.updateAgentCheckpoint(
            runId,
            agentRuntimeSession.getCheckpoint(Date.now() - runStartedAtMs),
          );
        }
        finalTerminalStatus = 'failed';
        return;
      }

      const summary =
        typeof validation.data['summary'] === 'string'
          ? validation.data['summary']
          : `Completed ${role.name} task`;

      // P14.5 — Mandatory deterministic verification gate before transitioning to 'succeeded'
      if (this.deps.executionFabric && taskRecordForSession?.taskContract) {
        const preCompletionCheckpoint = agentRuntimeSession
          ? agentRuntimeSession.getCheckpoint(Date.now() - runStartedAtMs)
          : taskRecordForSession.agentCheckpoint ?? null;
        const hasUncertainToolCall =
          preCompletionCheckpoint?.toolCalls.some((tc) => tc.state === 'unknown_outcome') ?? false;
        const autoValidators: DeterministicValidatorInput[] = [
          { id: 'non_empty_output', kind: 'non_empty_output', required: true },
        ];
        if (agentRuntimeSession && Number.isFinite(agentRuntimeSession.limits.maxOutputBytes)) {
          autoValidators.push({
            id: 'max_output_bytes',
            kind: 'max_output_bytes',
            maxBytes: agentRuntimeSession.limits.maxOutputBytes,
            required: true,
          });
        }
        const verification = this.deps.executionFabric.verifyResult({
          contractRecord: taskRecordForSession.taskContract,
          runId,
          ...(request.agent_id ? { producerAgentId: request.agent_id } : {}),
          agentDeclaredSuccess: true,
          summary,
          structuredOutput: validation.data,
          artifacts: allArtifacts.map((a) => ({
            name: a.name,
            mimeType: a.mimeType,
            sizeBytes: a.sizeBytes,
            sha256: a.sha256,
          })),
          ...(preCompletionCheckpoint ? { outputBytes: preCompletionCheckpoint.outputBytesUsed } : {}),
          hasUncertainSideEffect: hasUncertainToolCall,
          ...(hasUncertainToolCall
            ? { sideEffectDetails: 'One or more tool calls ended with unknown_outcome; auto-acceptance blocked.' }
            : {}),
          validators: autoValidators,
          requireAllCriteriaCovered: false,
        });
        this.deps.stateStore.updateVerificationResult(runId, verification);
        this.deps.stateStore.appendEvent(runId, 'task_result_verified', {
          contractId: verification.contractId,
          accepted: verification.accepted,
          outcome: verification.outcome,
          selfDeclarationOverridden: verification.selfDeclarationOverridden,
          failedChecks: [...verification.failedChecks],
          decisionHash: verification.decisionHash,
          evidenceCount: verification.evidence.length,
        });

        if (!verification.accepted) {
          const recoveryPlan = this.deps.executionFabric.planRecovery({
            contractRecord: taskRecordForSession.taskContract,
            decision: verification,
            state: {
              ...(request.agent_id ? { currentAgentId: request.agent_id } : {}),
              retriesUsed: Math.max(0, (taskRecordForSession.attempts || 1) - 1),
              alternateAttemptsUsed: 0,
            },
            policy: {
              maxRetries: taskRecordForSession.maxRetries,
              allowRetryOnCategories: role.idempotent ? ['incomplete_output', 'verification_failed'] : [],
              allowAlternateAgentRouting: false,
              allowHumanEscalation: true,
            },
          });
          this.deps.stateStore.updateRecoveryPlan(runId, recoveryPlan);
          this.deps.stateStore.appendEvent(runId, 'task_recovery_planned', {
            action: recoveryPlan.action,
            policyPermitted: recoveryPlan.policyPermitted,
            reasonCode: recoveryPlan.reasonCode,
            ...(recoveryPlan.category ? { category: recoveryPlan.category } : {}),
          });
          const failCode = verification.classifiedError?.reasonCode ?? 'verification_failed';
          const failMsg =
            verification.classifiedError?.summary
            ?? `Result verification rejected self-declared success (${verification.failedChecks.join(', ')})`;
          this.deps.stateStore.transitionStatus(runId, 'failed', {
            pid: null,
            pgid: null,
            audit,
            metrics,
            artifacts: allArtifacts,
            errorCode: failCode,
            errorMessage: failMsg,
          });
          if (agentRuntimeSession) {
            agentRuntimeSession.transition('failed', 'unrecoverable_error');
            this.deps.stateStore.updateAgentCheckpoint(
              runId,
              agentRuntimeSession.getCheckpoint(Date.now() - runStartedAtMs),
            );
          }
          finalTerminalStatus = 'failed';
          return;
        }
      }

      if (role.write_access === 'isolated_worktree') {
        keepWorktreeForApproval = true;
        this.deps.stateStore.updateApproval(runId, 'pending_approval');
      }

      this.deps.stateStore.transitionStatus(runId, 'succeeded', {
        pid: null,
        pgid: null,
        summary,
        result: validation.data,
        audit,
        metrics,
        artifacts: allArtifacts,
      });
      if (agentRuntimeSession) {
        agentRuntimeSession.transition('completed', 'objective_completed');
        this.deps.stateStore.updateAgentCheckpoint(
          runId,
          agentRuntimeSession.getCheckpoint(Date.now() - runStartedAtMs),
        );
        this.deps.stateStore.appendEvent(
          runId,
          'agent_execution_event',
          agentRuntimeSession.sanitizeExecutionEvent('run_state_changed', { role: role.id }, 'completed'),
          { source: request.agent_id ? 'agent' : 'worker' },
        );
      }
      finalTerminalStatus = 'succeeded';
    } catch (err) {
      const timedOut = this.deps.scheduler.wasTimedOut(runId);
      const isCancelled = signal.aborted && !timedOut;
      const errorCode = timedOut
        ? 'execution_timeout'
        : isCancelled
          ? 'cancelled_by_user'
          : err instanceof PolicyViolationError
            ? err.code
            : 'worker_error';
      const errorMessage = err instanceof Error ? err.message : String(err);

      const currentTask = this.deps.stateStore.getTask(runId);
      const activeSession =
        agentRuntimeSession ??
        (this.deps.executionFabric && currentTask?.taskContract
          ? this.deps.executionFabric.createRuntimeSession({
              runId,
              contractRecord: currentTask.taskContract,
              role,
              timeoutSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)),
              startedAtMs: runStartedAtMs,
              previousCheckpoint: currentTask.agentCheckpoint ?? null,
            })
          : undefined);
      if (err instanceof PolicyViolationError) {
        try {
          this.deps.stateStore.recordOperationsEvent({
            sourceEventType: err.code === 'ssrf_blocked' ? 'ssrf_blocked' : 'policy_denied',
            nodeId: this.deps.nodeFederation.localNodeId,
            resource: { kind: 'task', id: runId },
            runId,
            ...(currentTask?.auditContext?.correlationId ? { correlationId: currentTask.auditContext.correlationId } : {}),
            details: { policyCode: err.code },
          });
        } catch {
          // Event recording is best-effort and must not change the task failure/retry decision.
        }
      }
      const currentAttempt = currentTask?.attempts ?? 1;
      const maxRetries = currentTask?.maxRetries ?? role.max_retries;
      const effectiveRetryIdempotent = isTaskRetryIdempotent(role.idempotent, request.inputs?.['tool']);
      const classification = classifyTaskFailure({
        errorCode,
        cancelled: isCancelled,
        timedOut,
        policyViolation: err instanceof PolicyViolationError,
        idempotent: effectiveRetryIdempotent,
        attempt: currentAttempt,
        maxRetries,
        dispatcherClosed: this.deps.isClosed(),
      });
      this.deps.stateStore.appendEvent(runId, 'failure_classified', {
        attempt: currentAttempt,
        maxRetries,
        idempotent: effectiveRetryIdempotent,
        errorCode,
        decision: classification.decision,
        reasonCode: classification.reasonCode,
      });

      let replayBlocked = false;
      if (classification.decision === 'retry' && this.deps.executionFabric && currentTask?.agentCheckpoint) {
        const resumeSafety = this.deps.executionFabric.evaluateResumeSafety(currentTask.agentCheckpoint);
        if (!resumeSafety.allowed) {
          replayBlocked = true;
          this.deps.stateStore.appendEvent(runId, 'agent_replay_blocked', {
            attempt: currentAttempt,
            reasonCode: resumeSafety.reasonCode,
            errorCode,
          });
        }
      }

      if (classification.decision === 'retry' && !replayBlocked) {
        if (this.tryScheduleRetry({
          runId,
          role,
          adapter,
          resolvedWorker,
          request,
          workspacePath,
          capability,
          backend,
          timeoutMs,
          tenantId,
          attempt: currentAttempt,
          errorCode,
          errorMessage,
        })) {
          return;
        }
        this.deps.stateStore.appendEvent(runId, 'retry_declined', {
          attempt: currentAttempt,
          reasonCode: 'retry_scheduler_unavailable',
          errorCode,
        });
      } else if (classification.reasonCode === 'retry_budget_exhausted') {
        this.deps.stateStore.appendEvent(runId, 'retry_exhausted', {
          attempt: currentAttempt,
          maxRetries,
          errorCode,
        });
      }

      if (activeSession) {
        const terminalAgentState = timedOut ? 'timed_out' : isCancelled ? 'cancelled' : 'failed';
        const stopReason =
          activeSession.getStopReason()
          ?? currentTask?.agentCheckpoint?.stopReason
          ?? (timedOut
            ? 'wall_time_limit_reached'
            : isCancelled
              ? 'cancelled_by_caller'
              : err instanceof PolicyViolationError
                ? (err.code === 'budget_exhausted' ? 'token_limit_reached' : 'policy_violation')
                : 'unrecoverable_error');
        activeSession.transition(terminalAgentState, stopReason);
        this.deps.stateStore.updateAgentCheckpoint(
          runId,
          activeSession.getCheckpoint(Date.now() - runStartedAtMs),
        );
      }

      if (this.deps.executionFabric && currentTask?.taskContract && !isCancelled) {
        const latestCheckpoint = activeSession
          ? activeSession.getCheckpoint(Date.now() - runStartedAtMs)
          : currentTask.agentCheckpoint ?? null;
        const hasUncertainToolCall =
          replayBlocked
          || (latestCheckpoint?.toolCalls.some((tc) => tc.state === 'unknown_outcome') ?? false);
        const failureDecision = this.deps.executionFabric.verifyResult({
          contractRecord: currentTask.taskContract,
          runId,
          ...(request.agent_id ? { producerAgentId: request.agent_id } : {}),
          agentDeclaredSuccess: false,
          hasUncertainSideEffect: hasUncertainToolCall,
          errorSignal: {
            code: errorCode,
            message: errorMessage,
            source: err instanceof PolicyViolationError ? 'policy' : 'runtime',
            timedOut,
            policyDenied: err instanceof PolicyViolationError && errorCode !== 'budget_exhausted',
            budgetExhausted: errorCode === 'budget_exhausted',
            uncertainSideEffect: hasUncertainToolCall,
          },
          validators: [{ id: 'non_empty_output', kind: 'non_empty_output', required: true }],
          requireAllCriteriaCovered: false,
        });
        const recoveryPlan = this.deps.executionFabric.planRecovery({
          contractRecord: currentTask.taskContract,
          decision: failureDecision,
          state: {
            ...(request.agent_id ? { currentAgentId: request.agent_id } : {}),
            retriesUsed: Math.max(0, currentAttempt - 1),
            alternateAttemptsUsed: 0,
          },
          policy: {
            maxRetries,
            allowRetryOnCategories: role.idempotent
              ? ['tool_error', 'model_error', 'timeout', 'incomplete_output', 'verification_failed']
              : [],
            allowAlternateAgentRouting: false,
            allowHumanEscalation: true,
          },
        });
        this.deps.stateStore.updateRecoveryPlan(runId, recoveryPlan);
        this.deps.stateStore.appendEvent(runId, 'task_recovery_planned', {
          action: recoveryPlan.action,
          policyPermitted: recoveryPlan.policyPermitted,
          attemptNumber: recoveryPlan.attemptNumber,
          remainingRetries: recoveryPlan.remainingRetries,
          effectiveRetryCap: recoveryPlan.effectiveRetryCap,
          reasonCode: recoveryPlan.reasonCode,
          ...(recoveryPlan.category ? { category: recoveryPlan.category } : {}),
        });
      }

      this.deps.stateStore.transitionStatus(runId, classification.terminalStatus, {
        pid: null,
        pgid: null,
        artifacts: allArtifacts.length > 0 ? allArtifacts : undefined,
        errorCode,
        errorMessage,
      });
      finalTerminalStatus = classification.terminalStatus;
    } finally {
      if (finalTerminalStatus) {
        this.deps.liveTextStream?.complete(runId);
      }
      await cleanupWorktreeIfNeeded();
      if (finalTerminalStatus) {
        if (request.project) {
          const proj = this.deps.projectManager.getProject(request.project);
          const doneTask = this.deps.stateStore.getTask(runId);
          if (proj && doneTask) {
            this.deps.projectManager.mirrorCompletedTaskToProject(proj, doneTask, this.deps.stateStore);
          }
        }
        this.deps.scheduler.notifyTerminal(runId, finalTerminalStatus);
      }
    }
  }

  public tryScheduleRetry(params: {
    runId: string;
    role: RoleDefinition;
    adapter: WorkerAdapter;
    resolvedWorker?: ResolvedWorkerSelection;
    request: DispatchRequest;
    workspacePath: string;
    capability?: CapabilityBinding;
    backend?: InferenceBackend;
    timeoutMs: number;
    tenantId?: string | null;
    attempt: number;
    errorCode: string;
    errorMessage: string;
  }): boolean {
    if (this.deps.isClosed()) return false;
    const currentTask = this.deps.stateStore.getTask(params.runId);
    if (!currentTask) return false;
    if (this.deps.retryTimers.has(params.runId)) return currentTask.status === 'retry_wait';
    if (!['preparing', 'running', 'validating'].includes(currentTask.status)) return false;
    const maxRetries = currentTask.maxRetries;
    if (!isTaskRetryIdempotent(params.role.idempotent, params.request.inputs?.['tool']) || maxRetries <= 0) return false;
    if (params.attempt > maxRetries) return false;

    const backoffMs = computeRetryBackoffMs(this.deps.config.dispatcher.retryBaseDelayMs, params.attempt);
    const scheduledAtMs = Date.now();
    const retryAt = new Date(scheduledAtMs + backoffMs).toISOString();

    this.deps.stateStore.transitionStatus(params.runId, 'retry_wait', {
      pid: null,
      pgid: null,
      errorCode: params.errorCode,
      errorMessage: params.errorMessage,
    });
    this.deps.stateStore.appendEvent(params.runId, 'retry_scheduled', {
      attempt: params.attempt,
      maxRetries,
      idempotent: true,
      backoffMs,
      scheduledAt: new Date(scheduledAtMs).toISOString(),
      retryAt,
      reason: params.errorCode,
    });

    const adapterId = params.capability?.adapter?.id ?? 'base';
    const revKey = params.request.inputs?.base_revision ?? 'live';
    const affinityKey = `${adapterId}:${params.role.name}:${revKey}`;

    const timer = setTimeout(() => {
      this.deps.retryTimers.delete(params.runId);
      if (this.deps.isClosed()) return;
      const latest = this.deps.stateStore.getTask(params.runId);
      if (!latest || latest.status !== 'retry_wait') return;

      this.deps.stateStore.transitionStatus(params.runId, 'queued', {
        errorCode: null,
        errorMessage: null,
      });

      void this.deps.scheduler
        .enqueue({
          runId: params.runId,
          kind: params.adapter.kind,
          affinityKey,
          priority: currentTask.priority,
          roleKey: params.role.id,
          roleConcurrencyLimit: params.role.max_concurrent_tasks ?? null,
          enqueuedAt: Date.now(),
          timeoutMs: params.timeoutMs,
          shouldEnqueue: () => this.deps.stateStore.getTask(params.runId)?.status === 'queued',
          execute: async (signal) => {
            await this.executeTaskLifecycle({
              runId: params.runId,
              role: params.role,
              adapter: params.adapter,
              resolvedWorker: params.resolvedWorker,
              request: params.request,
              workspacePath: params.workspacePath,
              capability: params.capability,
              backend: params.backend,
              timeoutMs: params.timeoutMs,
              tenantId: params.tenantId ?? null,
              signal,
            });
          },
        })
        .catch((err) => {
          const latestAfterEnqueueError = this.deps.stateStore.getTask(params.runId);
          if (!latestAfterEnqueueError) return;
          if (latestAfterEnqueueError.status !== 'queued') {
            this.deps.stateStore.appendEvent(params.runId, 'retry_enqueue_superseded', {
              currentStatus: latestAfterEnqueueError.status,
            });
            return;
          }
          const code =
            err instanceof QueueBackpressureError ? err.code : 'retry_enqueue_failed';
          this.deps.stateStore.appendEvent(params.runId, 'retry_enqueue_failed', {
            errorCode: code,
          });
          this.deps.stateStore.transitionStatus(params.runId, 'failed', {
            pid: null,
            pgid: null,
            errorCode: code,
            errorMessage: err instanceof Error ? err.message : String(err),
          });
          this.deps.scheduler.notifyTerminal(params.runId, 'failed');
        });
    }, backoffMs);
    timer.unref();
    this.deps.retryTimers.set(params.runId, timer);
    return true;
  }
}
