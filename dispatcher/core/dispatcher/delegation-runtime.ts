import type { AgentRegistry } from '../agent-registry.js';
import type { RoleRegistry } from '../registry.js';
import type { StateStore } from '../state-store.js';
import type { DelegationRuntimeHook, TaskAuditContext } from '../types.js';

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
  agentRegistry: Pick<AgentRegistry, 'getAgent' | 'listAgents'>;
  roleRegistry: Pick<RoleRegistry, 'resolve'>;
  stateStore: Pick<StateStore, 'getTask' | 'listChildTasks'>;
  mode: 'subagents_only' | 'team_members';
  allowedSubagents?: string[];
  parentDataPolicy: 'local_only' | 'cloud_allowed';
  selfAgentId?: string;
  auditContext?: Partial<TaskAuditContext>;
  parentTaskContract?: unknown;
  delegateChildTaskFn?: (
    parentRunId: string,
    input: Record<string, unknown>,
    opts: { auditContext?: Partial<TaskAuditContext> },
  ) => Promise<DelegateChildResult>;
  dispatchChildTaskFn?: (
    request: Record<string, unknown>,
    opts: { auditContext?: Partial<TaskAuditContext> },
  ) => Promise<{
    run_id: string;
    status: string;
    summary?: string | null;
    result?: Record<string, unknown> | null;
  }>;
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
  } = args;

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
  const enabled =
    mode === 'subagents_only'
      ? (canPro || canCore) && candidates.length > 0 && (allowedSubagents === undefined || allowedSubagents.length > 0)
      : canPro;

  const denied = (errorCode: string, errorMessage: string) => ({
    ok: false,
    decision: 'denied' as const,
    errorCode,
    errorMessage,
  });

  const hook: DelegationRuntimeHook = {
    delegateSubtask: async (input) => {
      try {
        const waitSeconds = Math.max(1, Math.min(120, input.waitSeconds ?? 30));
        if (mode === 'subagents_only') {
          const targetId = input.targetAgentId?.trim();
          let entry = targetId ? agentRegistry.getAgent(targetId) : undefined;
          if (!entry && !targetId && input.role) {
            const rid = roleRegistry.resolve(input.role)?.id ?? input.role.trim();
            const byBuiltin = agentRegistry.getAgent(`builtin:${rid}`);
            const byRole = agentRegistry.getAgent(`role:${rid}`);
            const candidate = byBuiltin ?? byRole;
            if (candidate && candidate.role === rid) entry = candidate;
          }
          if (
            !entry ||
            entry.chat_exposure !== 'subagent' ||
            !entry.effective_enabled ||
            entry.compatible === false
          ) {
            return denied(
              'delegation_target_invalid',
              `Target '${input.targetAgentId ?? input.role ?? ''}' is not an enabled Subagent`,
            );
          }
          if (allowedSubagents !== undefined && !allowedSubagents.includes(entry.id)) {
            return denied('delegation_not_allowed', `Subagent '${entry.id}' is not in the assistant allowlist`);
          }
          if (selfAgentId && entry.id === selfAgentId) {
            return denied('delegation_self_forbidden', 'An Agent cannot delegate to itself');
          }
          const childRole = roleRegistry.resolve(entry.role);
          const childDp = entry.data_policy ?? childRole?.data_policy ?? 'local_only';
          if (parentDataPolicy === 'local_only' && childDp === 'cloud_allowed') {
            return denied('delegation_policy_denied', `Subagent '${entry.id}' data_policy exceeds parent local_only policy`);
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

          if (canPro && delegateChildTaskFn) {
            const delRes = await delegateChildTaskFn(
              runId,
              {
                targetAgentId: entry.id,
                task: input.task,
                ...(input.inputs ? { inputs: input.inputs } : {}),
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
            return {
              ok: delRes.child_task.status === 'succeeded',
              decision: 'approved',
              runId: delRes.child_task.run_id,
              status: delRes.child_task.status,
              summary: delRes.child_task.summary ?? null,
              result: delRes.child_task.result ?? null,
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
              ...(input.inputs ? { inputs: input.inputs } : {}),
              wait_seconds: waitSeconds,
            },
            {
              auditContext: {
                ...(auditContext ?? {}),
                parentRunId: runId,
                initiator: 'system',
                initiatorId: selfAgentId ?? 'assistant',
              },
            },
          );
          return {
            ok: child.status === 'succeeded',
            decision: 'approved',
            runId: child.run_id,
            status: child.status,
            summary: child.summary ?? null,
            result: child.result ?? null,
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
        return {
          ok: delRes.child_task.status === 'succeeded',
          decision: 'approved',
          runId: delRes.child_task.run_id,
          status: delRes.child_task.status,
          summary: delRes.child_task.summary ?? null,
          result: delRes.child_task.result ?? null,
        };
      } catch (err) {
        return denied('delegation_error', err instanceof Error ? err.message : String(err));
      }
    },
  };

  return { hook, candidates, enabled };
}
