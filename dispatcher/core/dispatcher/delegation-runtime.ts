import { TERMINAL_TASK_STATUSES } from '../types.js';
import { randomUUID } from 'node:crypto';
import type { AgentRegistry, AgentRegistryEntry, ValidateMcpBindingsFn } from '../agent-registry.js';
import type { RoleRegistry } from '../registry.js';
import type { StateStore } from '../state-store.js';
import type { DelegationRuntimeHook, ExternalWorkerConfig, RoleDefinition, TaskAuditContext } from '../types.js';
import { PolicyViolationError } from '../policy.js';
import { validateToolWorkerToolArgs } from '../tool-args-validation.js';
import { applyPermissionProfileEnvelope } from '../permission-profile.js';
import {
  buildEphemeralAgentEntry,
  createSubagentInstanceId,
  isSubagentInstanceId,
  matchesAllowedSubagentsForInstance,
  resolveEffectiveToolWorkerTool,
  resolveSubagentSessionGrantCategory,
  shouldAutoExecuteUnderPolicy,
  SUBAGENT_SESSION_GRANT_KIND,
  validateRuntimeSubagentSpec,
  type SubagentPolicy,
} from '../subagent-instance.js';
import type { SubagentInstanceRecord } from '../store/subagent-instance-repository.js';
import type { SubagentProposalItem, SubagentProposalSelectionMode } from '../store/subagent-proposal-repository.js';
import {
  PROPOSAL_STAGING_DEFAULT_DIR,
  buildFileWriteChannelItems,
  validateProposeFileWriteInput,
} from '../file-write-channels.js';

type DelegateChildResult = {
  decision: 'approved' | 'escalated' | 'denied' | string;
  escalation_reason?: string;
  issues?: ReadonlyArray<{ code: string; message: string }>;
  child_task: {
    run_id: string;
    status: string;
    summary?: string | null;
    result?: Record<string, unknown> | null;
  } | null;
};

export interface CreateRuntimeDelegationArgs {
  runId: string;
  getTaskViewAsync?: (runId: string) => Promise<{ run_id: string; status: string; summary?: string | null; result?: Record<string, unknown> | null } | null>;
  cancelTask?: (runId: string) => Promise<unknown> | unknown;
  childPollIntervalMs?: number;
  childMaxWaitMsOverride?: number;
  agentRegistry: Pick<AgentRegistry, 'getAgent' | 'listAgents'>;
  roleRegistry: RoleRegistry;
  workerRegistry?: { listWorkers: () => Array<Pick<ExternalWorkerConfig, 'id' | 'title' | 'enabled' | 'network_policy' | 'capabilities'>> };
  stateStore: Pick<StateStore, 'getTask' | 'listChildTasks'> & {
    hasSessionApprovalGrant?: StateStore['hasSessionApprovalGrant'];
  };
  mode: 'subagents_only' | 'team_members';
  allowedSubagents?: string[];
  parentDataPolicy: 'local_only' | 'cloud_allowed';
  selfAgentId?: string;
  auditContext?: Partial<TaskAuditContext>;
  parentTaskContract?: unknown;
  subagentPolicy?: SubagentPolicy;
  threadId?: string | null;
  tenantId?: string | null;
  validateMcpBindings?: ValidateMcpBindingsFn;
  instanceStore?: {
    create: (input: {
      instanceId: string;
      threadId?: string | null;
      originRunId?: string | null;
      tenantId?: string | null;
      baseRole: string;
      label: string;
      spec: Record<string, unknown>;
    }) => SubagentInstanceRecord;
    get: (id: string) => SubagentInstanceRecord | null;
    markUsed: (id: string) => void;
  };
  workspaceWorkdir?: string | null;
  originalRequest?: string;
  proposalStagingDir?: string;
  isGitWorkTree?: (dir: string) => boolean;
  createProposal?: (input: {
    policy: SubagentPolicy;
    reason: string;
    items: SubagentProposalItem[];
    selectionMode?: SubagentProposalSelectionMode;
    proposalId?: string;
  }) => { proposalId: string };
  delegateChildTaskFn?: (
    parentRunId: string,
    input: Record<string, unknown>,
    opts: { auditContext?: Partial<TaskAuditContext> },
  ) => Promise<DelegateChildResult>;
  dispatchChildTaskFn?: (
    request: Record<string, unknown>,
    opts: { auditContext?: Partial<TaskAuditContext>; skipParentContractInheritance?: boolean },
  ) => Promise<{
    run_id: string;
    status: string;
    summary?: string | null;
    result?: Record<string, unknown> | null;
  }>;
}

export interface FreshSubagentHandoffInput {
  originalGoal: string;
  directives?: readonly string[];
  priorRunId?: string | null;
  priorOutcomeSummary?: string | null;
  priorFailureReason?: string | null;
  artifactRefs?: readonly string[];
  nextStepFocus: string;
}

/**
 * P48.4 — Builds a compact, bounded handoff prompt for a fresh subagent retry/rework
 * (inspired by pstack "Fresh subagents by default" & session-pickup) so retries inherit
 * verified state and failure evidence without carrying polluted prior conversation context.
 */
export function buildFreshSubagentHandoff(input: FreshSubagentHandoffInput): string {
  const sections: string[] = [
    '## Original Goal',
    input.originalGoal.trim(),
  ];

  const directives = (input.directives ?? []).map((d) => d.trim()).filter(Boolean);
  if (directives.length > 0) {
    sections.push('', '## Active Constraints & Directives', ...directives.map((d) => `- ${d}`));
  }

  if (input.priorRunId || input.priorOutcomeSummary || input.priorFailureReason) {
    sections.push('', '## Prior Attempt Handoff (Read-Only Context; Do Not Redo Completed Work)');
    if (input.priorRunId) sections.push(`- Prior Run ID: ${input.priorRunId}`);
    if (input.priorOutcomeSummary?.trim()) {
      sections.push(`- Prior Result Summary: ${input.priorOutcomeSummary.trim().slice(0, 1200)}`);
    }
    if (input.priorFailureReason?.trim()) {
      sections.push(`- Failure / Blocker to Resolve: ${input.priorFailureReason.trim().slice(0, 800)}`);
    }
  }

  const artifacts = (input.artifactRefs ?? []).map((a) => a.trim()).filter(Boolean);
  if (artifacts.length > 0) {
    sections.push('', '## Artifact References', ...artifacts.slice(0, 20).map((a) => `- ${a}`));
  }

  sections.push('', '## Scope For This Fresh Run', input.nextStepFocus.trim());
  return sections.join('\n').trim();
}

export function createRuntimeDelegationHook(args: CreateRuntimeDelegationArgs): {
  hook: DelegationRuntimeHook;
  candidates: Array<{ id: string; role: string; description: string }>;
  enabled: boolean;
} {
  const {
    runId,
    agentRegistry,
    roleRegistry,
    stateStore,
    mode,
    allowedSubagents,
    parentDataPolicy,
    selfAgentId,
    auditContext,
    parentTaskContract,
    delegateChildTaskFn,
    dispatchChildTaskFn,
    instanceStore,
    createProposal,
    validateMcpBindings,
  } = args;
  const subagentPolicy: SubagentPolicy = args.subagentPolicy ?? 'auto_all';
  const threadId = args.threadId ?? null;
  const tenantId = args.tenantId ?? null;

  const candidates: Array<{ id: string; role: string; description: string }> = [];
  if (mode === 'subagents_only') {
    for (const e of agentRegistry.listAgents({ enabledOnly: true })) {
      if (e.chat_exposure !== 'subagent' || !e.effective_enabled || e.compatible === false) continue;
      if (allowedSubagents !== undefined && !allowedSubagents.includes(e.id)) continue;
      const childRole = roleRegistry.resolve(e.role);
      const childDp = e.data_policy ?? childRole?.data_policy ?? 'local_only';
      if (parentDataPolicy === 'local_only' && childDp === 'cloud_allowed') continue;
      candidates.push({ id: e.id, role: e.role, description: (e.description || '').slice(0, 120) });
      if (candidates.length >= 50) break;
    }
  }

  const canPro = Boolean(delegateChildTaskFn && parentTaskContract);
  const canCore = Boolean(dispatchChildTaskFn);
  const dynamicReady = Boolean(instanceStore && createProposal);
  const enabled =
    mode === 'subagents_only'
      ? ((canPro || canCore || dynamicReady) && (candidates.length > 0 || dynamicReady) && (allowedSubagents === undefined || allowedSubagents.length > 0))
      : canPro;

  const denied = (errorCode: string, errorMessage: string) => ({
    ok: false,
    decision: 'denied' as const,
    errorCode,
    errorMessage,
  });

  const proposeFileWrite: NonNullable<DelegationRuntimeHook['proposeFileWrite']> = async (input) => {
    if (mode !== 'subagents_only') {
      return { ok: false, decision: 'denied', errorCode: 'delegation_unavailable', errorMessage: 'File creation proposals are only available in subagents_only mode' };
    }
    const checked = validateProposeFileWriteInput(input);
    if (!checked.ok) {
      return { ok: false, decision: 'denied', errorCode: 'invalid_file_request', errorMessage: checked.error };
    }
    if (!createProposal) {
      return { ok: false, decision: 'denied', errorCode: 'delegation_proposal_unavailable', errorMessage: 'Proposal store is not configured' };
    }
    const proposalId = `sp_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const items = buildFileWriteChannelItems({
      input: checked.value,
      originalRequest: String(args.originalRequest ?? stateStore.getTask(runId)?.task ?? input.brief),
      workspaceWorkdir: args.workspaceWorkdir ?? null,
      parentDataPolicy,
      roleRegistry,
      ...(args.workerRegistry ? { workerRegistry: args.workerRegistry } : {}),
      ...(args.isGitWorkTree ? { isGitWorkTree: args.isGitWorkTree } : {}),
      stagingDir: args.proposalStagingDir ?? PROPOSAL_STAGING_DEFAULT_DIR,
      proposalId,
    });
    const created = createProposal({
      policy: subagentPolicy,
      reason: 'Choose how to create the requested file',
      items,
      selectionMode: 'single',
      proposalId,
    });
    return {
      ok: true,
      decision: 'proposed',
      proposalId: created.proposalId,
      status: 'awaiting_user_confirmation',
    };
  };

  async function awaitChildTerminal<
    T extends { run_id: string; status: string; summary?: string | null; result?: Record<string, unknown> | null },
  >(child: T, waitSeconds: number): Promise<T> {
    if (!args.getTaskViewAsync || TERMINAL_TASK_STATUSES.has(child.status as never)) return child;
    const timeoutSec = stateStore.getTask(child.run_id)?.timeoutSeconds ?? 900;
    const maxWaitMs =
      args.childMaxWaitMsOverride
      ?? Math.min(3_660_000, Math.max(waitSeconds * 1000 + 15_000, timeoutSec * 1000 + 30_000));
    const deadline = Date.now() + maxWaitMs;
    const pollMs = Math.max(2, args.childPollIntervalMs ?? 1000);
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollMs));
      const v = await args.getTaskViewAsync(child.run_id);
      if (v && TERMINAL_TASK_STATUSES.has(v.status as never)) return v as T;
    }
    if (args.cancelTask) {
      try { await args.cancelTask(child.run_id); } catch { /* best-effort cancel */ }
    }
    return {
      ...child,
      status: 'timed_out',
      summary: child.summary || `Delegated child task ${child.run_id} timed out after ${Math.round(maxWaitMs / 1000)}s and was cancelled`,
    } as T;
  }

  const hook: DelegationRuntimeHook = {
    proposeFileWrite,
    delegateSubtask: async (input) => {
      try {
        const waitSeconds = Math.max(1, Math.min(120, input.waitSeconds ?? 30));
        if (mode === 'subagents_only') {
          const targetId = input.targetAgentId?.trim();
          let entry: AgentRegistryEntry | undefined;
          let childRole: RoleDefinition | undefined;
          let childDp: 'local_only' | 'cloud_allowed' = 'local_only';
          let instanceIdForItem: string | null = null;
          let pendingSpecCreation: { spec: Record<string, unknown>; label: string } | null = null;

          if (input.agentSpec !== undefined) {
            if (!instanceStore) return denied('delegation_unavailable', 'Runtime subagent instance store is not configured');
            let validated: ReturnType<typeof validateRuntimeSubagentSpec>;
            try {
              validated = validateRuntimeSubagentSpec({
                spec: input.agentSpec,
                roleRegistry,
                parentDataPolicy,
                ...(validateMcpBindings ? { validateMcpBindings } : {}),
              });
            } catch (err) {
              const code = err instanceof PolicyViolationError ? err.code : 'invalid_subagent_spec';
              return denied(code, err instanceof Error ? err.message : String(err));
            }
            const mintedId = createSubagentInstanceId();
            pendingSpecCreation = {
              spec: validated.spec as unknown as Record<string, unknown>,
              label: (validated.spec.label ?? validated.role.description ?? validated.role.id).slice(0, 80),
            };
            instanceIdForItem = mintedId;
            childRole = validated.role;
            childDp = validated.dataPolicy;
            entry = {
              id: mintedId,
              version: '1.0.0',
              owner: 'runtime',
              role: validated.role.id,
              enabled: true,
              description: pendingSpecCreation.label,
              compatibility: { platforms: [], architectures: [] },
              ...(validated.spec.preferred_worker !== undefined ? { preferred_worker: validated.spec.preferred_worker } : {}),
              data_policy: validated.dataPolicy,
              chat_exposure: 'subagent',
              source: 'ephemeral_instance',
              role_enabled: true,
              compatible: true,
              compatibility_reason: null,
              effective_enabled: true,
            };
          } else if (input.instanceId !== undefined || (targetId && isSubagentInstanceId(targetId))) {
            if (!instanceStore) return denied('delegation_unavailable', 'Runtime subagent instance store is not configured');
            const lookupId = (input.instanceId ?? targetId ?? '').trim();
            const inst = instanceStore.get(lookupId);
            if (!inst || inst.status !== 'active') {
              return denied('delegation_target_invalid', `Runtime subagent instance '${lookupId}' is not available`);
            }
            if ((inst.tenantId ?? null) !== (tenantId ?? null) || !threadId || inst.threadId !== threadId) {
              return denied('subagent_instance_forbidden', 'Runtime subagent instance does not belong to this conversation/tenant');
            }
            const instEntry = buildEphemeralAgentEntry({ instance: inst, roleRegistry });
            if (!instEntry || !instEntry.effective_enabled) {
              return denied('delegation_target_invalid', `Runtime subagent instance '${lookupId}' role is disabled or invalid`);
            }
            entry = instEntry;
            instanceIdForItem = inst.instanceId;
            childRole = roleRegistry.resolve(entry.role);
            childDp = entry.data_policy ?? childRole?.data_policy ?? 'local_only';
          } else {
            let resolvedEntry = targetId ? agentRegistry.getAgent(targetId) : undefined;
            if (!resolvedEntry && !targetId && input.role) {
              const rid = roleRegistry.resolve(input.role)?.id ?? input.role.trim();
              const byBuiltin = agentRegistry.getAgent(`builtin:${rid}`);
              const byRole = agentRegistry.getAgent(`role:${rid}`);
              const candidate = byBuiltin ?? byRole;
              if (candidate && candidate.role === rid) resolvedEntry = candidate;
            }
            if (!resolvedEntry || resolvedEntry.chat_exposure !== 'subagent' || !resolvedEntry.effective_enabled || resolvedEntry.compatible === false) {
              return denied('delegation_target_invalid', `Target '${input.targetAgentId ?? input.role ?? ''}' is not an enabled Subagent`);
            }
            entry = resolvedEntry;
          }

          const resolvedChildRole = childRole ?? roleRegistry.resolve(entry.role);
          if (!resolvedChildRole) {
            return denied('delegation_target_invalid', `Role '${entry.role}' cannot be resolved`);
          }
          childRole = resolvedChildRole;
          if (!pendingSpecCreation) childDp = entry.data_policy ?? childRole.data_policy ?? 'local_only';
          const effectiveInputs = childRole.adapter === 'tool_worker'
            ? { ...(input.inputs ?? {}), tool: resolveEffectiveToolWorkerTool(input.inputs) }
            : input.inputs;

          if (instanceIdForItem !== null) {
            if (!matchesAllowedSubagentsForInstance(allowedSubagents, { id: entry.id, role: entry.role })) {
              return denied('delegation_not_allowed', `Runtime subagent role '${entry.role}' is not in the assistant allowlist`);
            }
          } else if (allowedSubagents !== undefined && !allowedSubagents.includes(entry.id)) {
            return denied('delegation_not_allowed', `Subagent '${entry.id}' is not in the assistant allowlist`);
          }
          if (selfAgentId && entry.id === selfAgentId) {
            return denied('delegation_self_forbidden', 'An Agent cannot delegate to itself');
          }
          if (parentDataPolicy === 'local_only' && childDp === 'cloud_allowed') {
            return denied('delegation_policy_denied', `Subagent '${entry.id}' data_policy exceeds parent local_only policy`);
          }
          if (childRole.adapter === 'tool_worker') {
            const workerTool = resolveEffectiveToolWorkerTool(effectiveInputs);
            const argError = validateToolWorkerToolArgs(workerTool, effectiveInputs?.['tool_args']);
            if (argError) {
              return denied(
                'invalid_tool_args',
                `${argError}。tool_runner 是零模型执行器，不读取 task 自动编写参数，请在 inputs.tool_args 中直接提供完整参数；创建新文件请改用 propose_file_write。`,
              );
            }
          }

          let depthHops = 0;
          let cursor = runId;
          while (depthHops <= 32) {
            const parent = stateStore.getTask(cursor)?.auditContext?.parentRunId;
            if (!parent) break;
            depthHops += 1;
            cursor = parent;
          }
          if (depthHops + 1 > 2) {
            return denied('delegation_depth_exceeded', 'Maximum delegation depth (2) exceeded');
          }
          if (stateStore.listChildTasks(runId).length >= 6) {
            return denied('delegation_budget_exceeded', 'Maximum child tasks per run (6) exceeded');
          }

          if (pendingSpecCreation && instanceStore && instanceIdForItem) {
            const inst = instanceStore.create({
              instanceId: instanceIdForItem,
              threadId: threadId ?? null,
              originRunId: runId,
              tenantId: tenantId ?? null,
              baseRole: entry.role,
              label: pendingSpecCreation.label,
              spec: pendingSpecCreation.spec,
            });
            entry = buildEphemeralAgentEntry({ instance: inst, roleRegistry }) ?? entry;
          }

          const effectiveChildRole = applyPermissionProfileEnvelope(childRole, entry.permission_profile ?? null);
          const autoExecute = shouldAutoExecuteUnderPolicy({
            policy: subagentPolicy,
            role: effectiveChildRole,
            dataPolicy: childDp,
            ...(entry.preferred_worker ? { preferredWorker: entry.preferred_worker } : {}),
            ...(effectiveInputs !== undefined ? { inputs: effectiveInputs } : {}),
          });
          const sessionGrantCategory = threadId ? resolveSubagentSessionGrantCategory(effectiveChildRole, effectiveInputs) : null;
          const sessionGranted = Boolean(
            !autoExecute &&
            sessionGrantCategory &&
            threadId &&
            typeof stateStore.hasSessionApprovalGrant === 'function' &&
            stateStore.hasSessionApprovalGrant(threadId, SUBAGENT_SESSION_GRANT_KIND, sessionGrantCategory, tenantId ?? null),
          );
          if (!autoExecute && !sessionGranted) {
            if (!createProposal) {
              return denied('delegation_proposal_unavailable', 'Subagent policy requires user confirmation, but proposal store is unavailable');
            }
            const itemId = `it_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
            const item: SubagentProposalItem = instanceIdForItem !== null
              ? {
                  itemId,
                  kind: 'instance',
                  agentId: null,
                  instanceId: instanceIdForItem,
                  role: entry.role,
                  label: (entry.description || entry.role).slice(0, 80),
                  task: input.task.slice(0, 12000),
                  ...(effectiveInputs ? { inputs: effectiveInputs } : {}),
                  runId: null,
                }
              : {
                  itemId,
                  kind: 'agent',
                  agentId: entry.id,
                  instanceId: null,
                  role: entry.role,
                  label: (entry.source === 'local_registry' && entry.description && entry.description.length <= 30
                    ? entry.description
                    : (childRole.name || entry.role.split('/').pop() || entry.role)).slice(0, 40),
                  task: input.task.slice(0, 12000),
                  ...(effectiveInputs ? { inputs: effectiveInputs } : {}),
                  runId: null,
                };
            const created = createProposal({
              policy: subagentPolicy,
              reason: `Subagent '${item.label}' (${item.role}) requires confirmation under policy '${subagentPolicy}'`,
              items: [item],
            });
            return {
              ok: true,
              decision: 'proposed' as const,
              proposalId: created.proposalId,
              ...(instanceIdForItem !== null ? { instanceId: instanceIdForItem } : {}),
              status: 'awaiting_user_confirmation',
            };
          }

          if (instanceIdForItem !== null) instanceStore?.markUsed(instanceIdForItem);

          // tool_worker executes a single deterministic inputs.tool governed by policy.ts admission checks,
          // not LLM workspace tool names in Pro permissionScope.allowedTools; use core dispatch so namespaces
          // don't trigger false 'allowed_tools_widened' escalations (proposal approvals already use this path).
          if (canPro && delegateChildTaskFn && childRole.adapter !== 'tool_worker') {
            const delRes = await delegateChildTaskFn(
              runId,
              {
                targetAgentId: entry.id,
                task: input.task,
                ...(effectiveInputs ? { inputs: effectiveInputs } : {}),
                delegationAuthorized: true,
                policy: { maxDepth: 2, maxTotalChildren: 6, maxConcurrentChildren: 4 },
                wait_seconds: waitSeconds,
              },
              { auditContext },
            );
            if (delRes.decision !== 'approved' || !delRes.child_task) {
              const issues = delRes.issues ?? [];
              return {
                ok: false,
                decision: (delRes.decision as 'approved' | 'escalated' | 'denied') || 'denied',
                errorCode: issues[0]?.code ?? 'delegation_denied',
                errorMessage:
                  (delRes.escalation_reason ?? issues.map((i) => i.message).join('; ')) || `Delegation ${delRes.decision}`,
              };
            }
            const finalChild = await awaitChildTerminal(delRes.child_task, waitSeconds);
            return {
              ok: finalChild.status === 'succeeded',
              decision: 'approved',
              ...(instanceIdForItem !== null ? { instanceId: instanceIdForItem } : {}),
              runId: finalChild.run_id,
              status: finalChild.status,
              summary: finalChild.summary ?? null,
              result: finalChild.result ?? null,
            };
          }
          if (!dispatchChildTaskFn) {
            return denied('delegation_unavailable', 'No child task dispatch channel is configured');
          }
          const child = await dispatchChildTaskFn(
            {
              role: entry.role,
              agent_id: entry.id,
              task: input.task,
              ...(effectiveInputs ? { inputs: effectiveInputs } : {}),
              wait_seconds: waitSeconds,
            },
            {
              skipParentContractInheritance: true,
              auditContext: {
                ...(auditContext ?? {}),
                parentRunId: runId,
                initiator: 'system',
                initiatorId: selfAgentId ?? 'assistant',
                ...(threadId ? { chatThreadId: threadId } : {}),
              },
            },
          );
          const finalChild = await awaitChildTerminal(child, waitSeconds);
          return {
            ok: finalChild.status === 'succeeded',
            decision: 'approved',
            ...(instanceIdForItem !== null ? { instanceId: instanceIdForItem } : {}),
            runId: finalChild.run_id,
            status: finalChild.status,
            summary: finalChild.summary ?? null,
            result: finalChild.result ?? null,
          };
        }

        if (!delegateChildTaskFn) return denied('delegation_unavailable', 'Delegation is not available');
        const delRes = await delegateChildTaskFn(
          runId,
          {
            role: input.role,
            targetAgentId: input.targetAgentId,
            task: input.task,
            inputs: input.inputs,
            delegationAuthorized: true,
            policy: { maxDepth: 2, maxTotalChildren: 6 },
            wait_seconds: waitSeconds,
          },
          { auditContext },
        );
        if (delRes.decision !== 'approved' || !delRes.child_task) {
          const issues = delRes.issues ?? [];
          return {
            ok: false,
            decision: (delRes.decision as 'approved' | 'escalated' | 'denied') || 'denied',
            errorCode: issues[0]?.code ?? 'delegation_denied',
            errorMessage:
              (delRes.escalation_reason ?? issues.map((i) => i.message).join('; ')) || `Delegation ${delRes.decision}`,
          };
        }
        const finalChild = await awaitChildTerminal(delRes.child_task, waitSeconds);
        return {
          ok: finalChild.status === 'succeeded',
          decision: 'approved',
          runId: finalChild.run_id,
          status: finalChild.status,
          summary: finalChild.summary ?? null,
          result: finalChild.result ?? null,
        };
      } catch (err) {
        return denied('delegation_error', err instanceof Error ? err.message : String(err));
      }
    },
  };

  return { hook, candidates, enabled };
}
