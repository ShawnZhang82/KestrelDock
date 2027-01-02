import { randomUUID } from 'node:crypto';
import { consolidateAgentMemoryEntry } from './agent-memory-consolidator.js';
import {
  buildArenaGraftPrompt,
  buildBlindedArenaPrompt,
  buildInterrogatePrompt,
  evaluateCrossVendorJudge,
  filterAndMergeInterrogateFindings,
  parseBlindedJudgeResult,
  scoreArenaOutcomeDeterministically,
  type InterrogateReport,
} from './arena-governance.js';
import { buildFederatedTaskFileAttachments, enrichChatMessageWithFiles, type ChatFileAttachment } from './chat-file-attachments.js';
import {
  buildCompactedSummary,
  buildCompactionAwareConversationContext,
  computeThreadContextStats,
  estimateTextTokens,
  findLatestCompactionIndex,
  isCompactionCheckpointMessage,
  type ThreadContextStats,
} from './chat-context-compaction.js';
import { prepareChatInputAttachments, type RawChatInputAttachment } from './chat-input-attachments.js';
import { parseFederatedRunId } from './node-federation.js';
import type { ScheduledTaskView } from './agent-scheduler.js';
import type {
  AgentChatMessageRecord,
  AgentChatThreadSummary,
  AgentTeamMember,
  AgentTeamRecord,
  AgentTeamRunRecord,
  ArenaJudgeVerdict,
  ChatTargetKind,
  StateStore,
  TeamCoordinationMode,
  TeamExecutionOutcome,
  TeamMemberExecutionResult,
} from './state-store.js';
import { PolicyViolationError } from './policy.js';
import { detectReviewVerificationIntent, type SubagentPolicy } from './subagent-instance.js';
import { TERMINAL_TASK_STATUSES, type InlineImageInput, type ReasoningMode, type TaskAuditContext } from './types.js';
import { OPS_ASSISTANT_AGENT_ID, OPS_CONSULT_EVENT } from './ops-consult.js';
import {
  GroupChatOrchestrator,
  collectMentionMemberIdsFromText,
  decideGroupRouting,
} from './group-chat-orchestrator.js';
import type {
  GroupChatMemberRecord,
  GroupChatTurnRecord,
  GroupResponsePolicy,
} from './state-store.js';
import { assertValidDiscussionRounds } from './store/team-repository.js';

export interface GroupMemberInputItem {
  memberKey?: string;
  agentId?: string | null;
  roleId: string;
  label: string;
  responsibility?: string | null;
  workerRef?: string | null;
  nodeId?: string | null;
  remoteAgentId?: string | null;
  isCoordinator?: boolean;
}

export interface AgentTeamServiceDeps {
  stateStore: StateStore;
  dispatchTask: (
    rawRequest: Record<string, unknown>,
    opts?: {
      auditContext?: Partial<TaskAuditContext>;
      allowRuntimeDelegation?: boolean;
      delegationAllowedSubagents?: string[];
      delegationTargetMode?: 'subagents_only' | 'team_members';
      subagentPolicy?: SubagentPolicy;
    },
  ) => Promise<ScheduledTaskView>;
  getTaskAsync: (
    runId: string,
    auditContext?: Partial<TaskAuditContext>,
  ) => Promise<ScheduledTaskView | null>;
  subscribeRemoteTaskStream?: (params: {
    nodeId: string;
    remoteRunId: string;
    afterId?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    onFrame: (frame: { event: string; data: unknown }) => void;
  }) => Promise<{ completed: boolean; finalStatus?: string }>;
  verifyRemoteWorkspaceFile?: (params: {
    nodeId: string;
    remoteRunId: string;
    path: string;
  }) => Promise<{ ok: boolean; sizeBytes?: number }>;
  fetchRemoteWorkspaceFile?: (params: {
    nodeId: string;
    remoteRunId: string;
    kind: 'workspace' | 'artifact';
    pathOrName: string;
  }) => Promise<{ body: Buffer } | null>;
  cancelTask?: (runId: string) => Promise<unknown> | unknown;
  /** Pure text-only model completion for coordination decisions/reviews/summaries — never spawns tool workers. */
  completeText?: (params: {
    roleId: string;
    agentId?: string | null;
    agentLabel?: string;
    purpose?: string;
    prompt: string;
    signal?: AbortSignal;
  }) => Promise<string>;
  resolveAgentTarget: (
    targetId: string,
  ) => {
    roleId: string;
    agentId?: string;
    displayName?: string;
    avatar?: string;
    memoryNamespace?: string;
    allowedWorkflows?: string[];
    chatExposure?: 'assistant' | 'subagent';
    delegationEnabled?: boolean;
    allowedSubagents?: string[];
    subagentPolicy?: SubagentPolicy;
  };
  invokeWorkflowForAgent?: (params: {
    agentId: string;
    workflowId: string;
    inputs?: Record<string, unknown>;
    waitSeconds?: number;
    auditContext?: Partial<TaskAuditContext>;
  }) => Promise<{
    ok: boolean;
    decision: 'approved' | 'denied';
    run_id?: string;
    workflow_id?: string;
    status?: string;
    awaiting_approval_stage?: string | null;
    approval_context?: Record<string, unknown> | null;
    outputs?: Record<string, unknown> | null;
    summary?: string | null;
    errorCode?: string;
    errorMessage?: string;
  }>;
  getWorkflowRunSummaryForAgent?: (params: {
    runId: string;
    tenantId?: string;
  }) => Promise<{
    ok: boolean;
    run_id?: string;
    workflow_id?: string;
    status?: string;
    stages?: Record<string, { status: string; summary?: string | null }>;
    awaiting_approval_stage?: string | null;
    approval_context?: Record<string, unknown> | null;
    outputs?: Record<string, unknown> | null;
    errorCode?: string;
    errorMessage?: string;
  }>;
  startWorkflowRunForChat?: (
    workflowId: string,
    options: {
      version?: string;
      inputs: Record<string, unknown>;
      tenantId: string | null;
      chatThreadId: string;
    },
  ) => Promise<{ runId: string; workflowId: string; status: string }>;
  defaultWorkspace: () => string;
  resolveArtifactWorkspaceDir?: (threadId: string) => string;
  memberPollTimeoutMs?: number;
  subagentProposalCallbacks?: {
    onParentTurnCompleted: (parentRunId: string, summary: string, originMessageId: number) => void;
  };
}

const MAX_CONVERSATION_CONTEXT_CHARS = 4_000;
const MEMBER_POLL_TIMEOUT_MS = 10 * 60_000;

function extractSummaryFromTask(task: ScheduledTaskView): string {
  if (task.summary && task.summary.trim()) return task.summary.trim();
  const res = task.result;
  if (res && typeof res === 'object') {
    for (const k of ['summary', 'answer', 'response', 'report', 'text', 'conclusion']) {
      const v = res[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return JSON.stringify(res, null, 2).slice(0, 3000);
  }
  if (task.error?.message) return `Error: ${task.error.message}`;
  return `Task '${task.run_id}' finished with status '${task.status}'.`;
}

export class AgentTeamService {
  private readonly deps: AgentTeamServiceDeps;
  private readonly memberPollTimeoutMs: number;
  private readonly groupOrchestrator: GroupChatOrchestrator;
  private reconcilingPending = false;

  constructor(deps: AgentTeamServiceDeps) {
    this.deps = deps;
    this.memberPollTimeoutMs =
      typeof deps.memberPollTimeoutMs === 'number' && deps.memberPollTimeoutMs > 0
        ? deps.memberPollTimeoutMs
        : MEMBER_POLL_TIMEOUT_MS;
    this.groupOrchestrator = new GroupChatOrchestrator({
      stateStore: deps.stateStore,
      cancelTask: deps.cancelTask,
      runMember: async (p) => {
        const canonical = p.member.agentId
          ? this.resolveCanonicalAgentRole(p.member.agentId, p.member.roleId)
          : { roleId: p.member.roleId, agentId: null };
        if (p.member.remoteAgentId) {
          const targetNodeId = p.member.nodeId ?? p.targetNode;
          if (!targetNodeId || targetNodeId === 'auto' || targetNodeId === 'local') {
            return { taskRunId: null, status: 'failed', summary: '远端 Agent 成员未绑定具体的远端执行节点，无法派发。' };
          }
          const { task } = await this.dispatchAndAwaitMember({
            roleId: p.member.roleId,
            agentId: null,
            remoteTargetAgentId: p.member.remoteAgentId,
            workerRef: null,
            prompt: p.prompt,
            traceId: p.traceId,
            targetNode: targetNodeId,
            ...(p.workspace ? { workspace: p.workspace } : {}),
            tenantId: p.tenantId ?? null,
            allowRuntimeDelegation: false,
            rawAssistantOutput: true,
            allowTaskBudgetDeadline: true,
            ...(p.reasoningModeOverride ? { reasoningMode: p.reasoningModeOverride } : {}),
            ...(p.chatThreadId ? { chatThreadId: p.chatThreadId } : {}),
            ...(p.onTaskDispatched ? { onTaskDispatched: p.onTaskDispatched } : {}),
            ...(p.isCancelled ? { isCancelled: p.isCancelled } : {}),
          });
          const files = await this.buildRemoteMemberFiles(task);
          const remoteTokens = this.extractTaskTokenUsage(task);
          return {
            taskRunId: task.run_id,
            status: task.status,
            summary: extractSummaryFromTask(task),
            ...(remoteTokens > 0 ? { tokensUsed: remoteTokens } : {}),
            ...(files && files.length > 0 ? { files } : {}),
          };
        }
        if (
          this.deps.completeText
          && (p.purpose === 'plan' || p.purpose === 'review' || p.purpose === 'summary' || p.purpose === 'discussion' || p.purpose === 'consensus')
        ) {
          if (p.isCancelled?.()) {
            return { taskRunId: null, status: 'cancelled', summary: 'Cancelled' };
          }
          const timeoutMs = Math.min(Math.max(this.memberPollTimeoutMs, 120_000), 600_000);
          try {
            const text = await this.deps.completeText({
              roleId: canonical.roleId,
              agentId: canonical.agentId,
              agentLabel: p.member.label,
              purpose: p.purpose,
              prompt: p.prompt,
              signal: AbortSignal.timeout(timeoutMs),
            });
            return { taskRunId: null, status: 'succeeded', summary: text.trim() };
          } catch (err) {
            if (p.purpose !== 'discussion' && p.purpose !== 'consensus') throw err;
            if (p.isCancelled?.()) return { taskRunId: null, status: 'cancelled', summary: 'Cancelled' };
          }
        }
        const { task } = await this.dispatchAndAwaitMember({
          roleId: canonical.roleId,
          agentId: canonical.agentId,
          workerRef: p.member.workerRef ?? null,
          prompt: p.prompt,
          traceId: p.traceId,
          targetNode: p.targetNode ?? null,
          ...(p.workspace ? { workspace: p.workspace } : {}),
          tenantId: p.tenantId ?? null,
          allowRuntimeDelegation: false,
          rawAssistantOutput: true,
          ...(p.reasoningModeOverride ? { reasoningMode: p.reasoningModeOverride } : {}),
          ...(p.chatThreadId ? { chatThreadId: p.chatThreadId } : {}),
          ...(p.onTaskDispatched ? { onTaskDispatched: p.onTaskDispatched } : {}),
          ...(p.isCancelled ? { isCancelled: p.isCancelled } : {}),
          allowTaskBudgetDeadline: true,
        });
        if (task.status !== 'succeeded' && task.status !== 'failed' && task.status !== 'timed_out' && task.status !== 'cancelled') {
          if (this.deps.cancelTask) {
            await Promise.resolve(this.deps.cancelTask(task.run_id)).catch(() => {});
          }
          return {
            taskRunId: task.run_id,
            status: 'timed_out',
            summary: task.summary || `成员任务超时未完成（原状态 ${task.status}），已清理仍在后台运行的执行进程。`,
          };
        }
        const files = await this.buildRemoteMemberFiles(task);
        const localTokens = this.extractTaskTokenUsage(task);
        return {
          taskRunId: task.run_id,
          status: task.status,
          summary: extractSummaryFromTask(task),
          ...(localTokens > 0 ? { tokensUsed: localTokens } : {}),
          ...(files && files.length > 0 ? { files } : {}),
        };
      },
      ...(deps.fetchRemoteWorkspaceFile ? { fetchRemoteWorkspaceFile: deps.fetchRemoteWorkspaceFile } : {}),
    });
    try {
      deps.stateStore.failStaleGroupTurns((pid) => {
        try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
      });
    } catch {
      // best-effort stale turn recovery
    }
  }

  private extractTaskTokenUsage(task: ScheduledTaskView): number {
    const m = (task as unknown as Record<string, unknown>)['metrics'] as Record<string, unknown> | undefined;
    if (!m) return 0;
    const direct = m['totalTokens'] ?? m['total_tokens'] ?? m['tokensUsed'] ?? m['tokens_used'];
    if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) return direct;
    const pTok = typeof m['promptTokens'] === 'number' ? m['promptTokens'] : (typeof m['prompt_tokens'] === 'number' ? m['prompt_tokens'] : 0);
    const cTok = typeof m['completionTokens'] === 'number' ? m['completionTokens'] : (typeof m['completion_tokens'] === 'number' ? m['completion_tokens'] : 0);
    return pTok + cTok;
  }

  private async buildRemoteMemberFiles(task: ScheduledTaskView): Promise<ChatFileAttachment[] | undefined> {
    const fedRef = parseFederatedRunId(task.run_id);
    if (!fedRef) return undefined;
    const files = await buildFederatedTaskFileAttachments({
      runId: task.run_id,
      artifacts: task.artifacts ?? null,
      summary: task.summary ?? null,
      result: task.result ?? null,
      ...(this.deps.verifyRemoteWorkspaceFile
        ? {
            verifyWorkspaceFile: (relPath: string) =>
              this.deps.verifyRemoteWorkspaceFile!({
                nodeId: fedRef.nodeId,
                remoteRunId: fedRef.remoteRunId,
                path: relPath,
              }),
          }
        : {}),
    });
    return files.length > 0 ? files : undefined;
  }

  private resolveSpeakerMeta(
    resolved: { agentId?: string; roleId: string; displayName?: string; avatar?: string },
    fallbackId: string,
  ): { senderLabel: string; meta: { agentId: string; senderAvatar?: string } } {
    return {
      senderLabel: resolved.displayName?.trim() || resolved.agentId || resolved.roleId || fallbackId,
      meta: {
        agentId: resolved.agentId ?? fallbackId,
        ...(resolved.avatar ? { senderAvatar: resolved.avatar } : {}),
      },
    };
  }

  private assertThreadOwnedByTenant(threadId: string, tenantId?: string): void {
    if (tenantId === undefined) return;
    const meta = this.deps.stateStore.getChatThreadMeta(threadId);
    if (meta && (meta.tenantId ?? null) !== tenantId) {
      throw new PolicyViolationError('chat_thread_forbidden', 'Conversation does not belong to this tenant');
    }
    const existingAny = this.deps.stateStore.getChatThread(threadId);
    if (existingAny && !this.deps.stateStore.getChatThread(threadId, tenantId)) {
      throw new PolicyViolationError('chat_thread_forbidden', 'Conversation does not belong to this tenant');
    }
  }

  public getGroupConfig(threadId: string, tenantId?: string) {
    this.assertThreadOwnedByTenant(threadId, tenantId);
    let cfg = this.deps.stateStore.getGroupConfig(threadId);
    if (cfg.members.length === 0) {
      const th = this.deps.stateStore.getChatThread(threadId, tenantId) as { targetKind?: string; targetId?: string } | null;
      const kind = th?.targetKind ?? (th as { target_kind?: string } | null)?.target_kind;
      const tid = th?.targetId ?? (th as { target_id?: string } | null)?.target_id;
      if (kind === 'team' && tid) {
        try { cfg = this.ensureGroupFromTeam(threadId, tid, tenantId); } catch { /* team deleted; leave empty */ }
      }
    }
    const activeTurn = this.deps.stateStore.getActiveGroupTurnForThread(threadId);
    const latestTurn = this.deps.stateStore.getLatestGroupTurnForThread(threadId);
    const visibleTurn = (turn: GroupChatTurnRecord | null) =>
      turn && (tenantId === undefined || (turn.tenantId ?? null) === tenantId) ? turn : null;
    return {
      ...cfg,
      members: cfg.members.map((m) => {
        if (!m.agentId) return m;
        const r = this.resolveCanonicalAgentRole(m.agentId, m.roleId);
        return { ...m, agentId: r.agentId, roleId: r.roleId };
      }),
      activeTurn: visibleTurn(activeTurn),
      latestTurn: visibleTurn(latestTurn),
    };
  }

  public ensureGroupFromTeam(threadId: string, teamId: string, tenantId?: string) {
    const team = this.getTeam(teamId, tenantId);
    if (!team) throw new Error(`Team '${teamId}' not found`);
    const inputs: GroupMemberInputItem[] = this.normalizeGroupMemberInputs(team.members.map((m) => ({
      memberKey: m.memberId,
      agentId: m.agentId ?? null,
      roleId: m.roleId,
      label: m.label || m.agentId || m.roleId,
      responsibility: m.responsibility ?? null,
      workerRef: m.workerRef ?? null,
      isCoordinator: false,
    })));
    if (team.leadAgentId) {
      const leadCanonical = this.resolveCanonicalAgentRole(team.leadAgentId, team.leadRoleId ?? '');
      const knownAgent = this.isKnownAgentId(team.leadAgentId);
      let coordIdx = inputs.findIndex((m) => m.agentId && (m.agentId === team.leadAgentId || m.agentId === leadCanonical.agentId));
      if (coordIdx < 0 && team.leadRoleId) coordIdx = inputs.findIndex((m) => m.roleId === team.leadRoleId);
      if (coordIdx >= 0) {
        inputs[coordIdx]!.isCoordinator = true;
      } else if (knownAgent && inputs.length < 8) {
        inputs.push({
          memberKey: `lead_${leadCanonical.agentId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 56)}`,
          agentId: leadCanonical.agentId,
          roleId: leadCanonical.roleId,
          label: team.leadAgentId,
          responsibility: null,
          workerRef: null,
          isCoordinator: true,
        });
      } else if (inputs.length > 0) {
        inputs[0]!.isCoordinator = true;
      }
    } else if (team.leadRoleId) {
      const coordIdx = inputs.findIndex((m) => m.roleId === team.leadRoleId);
      if (coordIdx >= 0) inputs[coordIdx]!.isCoordinator = true;
      else if (inputs.length < 8) {
        inputs.push({
          memberKey: `lead_${team.leadRoleId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 56)}`,
          agentId: null,
          roleId: team.leadRoleId,
          label: team.leadRoleId,
          responsibility: null,
          workerRef: null,
          isCoordinator: true,
        });
      }
    } else if (inputs.length > 0) {
      inputs[0]!.isCoordinator = true;
    }
    const existingMeta = this.deps.stateStore.getChatThreadMeta?.(threadId);
    const initialPolicy = existingMeta
      ? this.deps.stateStore.getGroupPolicy(threadId)
      : (team.defaultGroupPolicy ?? 'smart_host');
    return this.deps.stateStore.replaceGroupMembers(threadId, {
      members: inputs,
      policy: initialPolicy,
      ...(tenantId !== undefined ? { tenantId } : {}),
    });
  }

  public saveGroupConfig(
    threadId: string,
    input: {
      members?: GroupMemberInputItem[];
      policy?: GroupResponsePolicy;
      discussionRounds?: number;
      budget?: { maxWallClockMs?: number; maxTotalTokens?: number; earlyStopOnConvergence?: boolean } | null;
      syncToTeam?: boolean;
    },
    tenantId?: string,
  ) {
    this.assertThreadOwnedByTenant(threadId, tenantId);
    if (input.discussionRounds !== undefined) assertValidDiscussionRounds(input.discussionRounds);
    const normalizedMembers = input.members ? this.normalizeGroupMemberInputs(input.members) : undefined;
    if (normalizedMembers) {
      this.deps.stateStore.replaceGroupMembers(threadId, { members: normalizedMembers, ...(input.policy ? { policy: input.policy } : {}), ...(tenantId !== undefined ? { tenantId } : {}) });
    } else if (input.policy) {
      this.deps.stateStore.setGroupPolicy(threadId, input.policy, tenantId ?? null);
    }
    if (input.discussionRounds !== undefined) {
      this.deps.stateStore.setDiscussionRounds(threadId, input.discussionRounds, tenantId ?? null);
    }
    if (input.budget !== undefined) {
      this.deps.stateStore.setGroupBudget(threadId, input.budget, tenantId ?? null);
    }
    if (input.syncToTeam) {
      const th = this.deps.stateStore.getChatThread(threadId, tenantId);
      if (th?.targetKind === 'team' && th.targetId) {
        const coord = normalizedMembers?.find((m) => m.isCoordinator) ?? normalizedMembers?.[0];
        try {
          this.updateTeam(
            th.targetId,
            {
              ...(normalizedMembers
                ? {
                    members: normalizedMembers.map((m) => ({
                      memberId: m.memberKey ?? `gm_${randomUUID().slice(0, 8)}`,
                      agentId: m.agentId ?? null,
                      roleId: m.roleId,
                      label: m.label,
                      responsibility: m.responsibility ?? null,
                      workerRef: m.workerRef ?? null,
                    })),
                    leadAgentId: coord?.agentId ?? null,
                    leadRoleId: coord?.agentId ? null : (coord?.roleId ?? null),
                  }
                : {}),
              ...(input.policy ? { defaultGroupPolicy: input.policy } : {}),
            },
            tenantId,
          );
        } catch {
          // Best-effort sync if backing team was deleted
        }
      }
    }
    return this.getGroupConfig(threadId, tenantId);
  }

  public getGroupTurn(turnId: string, tenantId?: string): GroupChatTurnRecord | null {
    const t = this.deps.stateStore.getGroupTurn(turnId);
    if (!t) return null;
    if (tenantId !== undefined && (t.tenantId ?? null) !== tenantId) return null;
    return t;
  }

  public cancelGroupTurn(turnId: string, tenantId?: string): boolean {
    const t = this.deps.stateStore.getGroupTurn(turnId);
    if (!t) return false;
    if (tenantId !== undefined && (t.tenantId ?? null) !== tenantId) return false;
    return this.groupOrchestrator.cancelTurn(turnId);
  }

  public startGroupTurn(input: {
    threadId?: string | null;
    teamId: string;
    message: string;
    mentionMemberIds?: string[];
    members?: GroupMemberInputItem[];
    policy?: GroupResponsePolicy;
    discussionRounds?: number;
    maxWallClockMs?: number;
    maxTotalTokens?: number;
    earlyStopOnConvergence?: boolean;
    targetNode?: string | null;
    workspace?: string;
    tenantId?: string;
  }): { threadId: string; turnId: string; status: 'running' } {
    const message = input.message.trim();
    if (!message) throw new Error('Message content is required');
    const teamId = input.teamId.trim();
    if (!teamId) throw new Error('team_id is required for group chat');
    const team = this.getTeam(teamId, input.tenantId);
    if (!team) throw new Error(`Team '${teamId}' not found`);

    const threadId = input.threadId?.trim() || `chat_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    if (input.threadId) {
      this.assertThreadOwnedByTenant(threadId, input.tenantId);
    }
    if (input.threadId && this.deps.stateStore.isChatThreadDeleted?.(threadId)) {
      throw new PolicyViolationError('chat_thread_deleted', 'This conversation has been deleted and cannot receive new messages');
    }
    if (this.deps.stateStore.getActiveGroupTurnForThread(threadId)) {
      throw new Error('Group chat turn is already running for this thread');
    }
    if (input.members && input.members.length > 0) {
      this.deps.stateStore.replaceGroupMembers(threadId, {
        members: this.normalizeGroupMemberInputs(input.members),
        ...(input.policy ? { policy: input.policy } : {}),
        ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
      });
    } else {
      if (this.deps.stateStore.listGroupMembers(threadId).length === 0) {
        this.ensureGroupFromTeam(threadId, teamId, input.tenantId);
      }
      if (input.policy) this.deps.stateStore.setGroupPolicy(threadId, input.policy, input.tenantId ?? null);
    }
    if (input.discussionRounds !== undefined) {
      this.deps.stateStore.setDiscussionRounds(threadId, input.discussionRounds, input.tenantId ?? null);
    }
    const cfg = this.deps.stateStore.getGroupConfig(threadId);
    const memberKeys = new Set(cfg.members.map((m) => m.memberKey));
    const mentions = Array.from(
      new Set([...(input.mentionMemberIds ?? []), ...collectMentionMemberIdsFromText(message, cfg.members)]).values(),
    ).filter((k) => memberKeys.has(k));
    const coordinatorKey = (cfg.members.find((m) => m.isCoordinator) ?? cfg.members[0]!).memberKey;
    const mode = decideGroupRouting({ mentionMemberIds: mentions, coordinatorKey, policy: cfg.policy });

    this.deps.stateStore.appendChatMessage({
      threadId,
      title: message.slice(0, 60),
      targetKind: 'team',
      targetId: teamId,
      senderRole: 'user',
      senderLabel: 'You',
      content: message,
      metadata: { mentions },
      tenantId: input.tenantId ?? null,
    });
    if (input.workspace) {
      try { this.deps.stateStore.touchChatThreadLastWorkspace?.(threadId, input.workspace, input.tenantId ?? null); } catch { /* ignore */ }
    }
    const turn = this.deps.stateStore.createGroupTurn({
      threadId,
      prompt: message,
      mentionMemberIds: mentions,
      mode,
      tenantId: input.tenantId ?? null,
    });
    void this.groupOrchestrator
      .runTurn(turn.turnId, {
        targetId: teamId,
        targetNode: input.targetNode ?? null,
        workspace: input.workspace,
        tenantId: input.tenantId ?? null,
        maxReworkRounds: 1,
        discussionRounds: cfg.discussionRounds,
        ...(() => {
          const effMs = input.maxWallClockMs ?? cfg.budget?.maxWallClockMs;
          const effTok = input.maxTotalTokens ?? cfg.budget?.maxTotalTokens;
          const effEs = input.earlyStopOnConvergence ?? cfg.budget?.earlyStopOnConvergence;
          return {
            ...(effMs !== undefined ? { maxWallClockMs: effMs } : {}),
            ...(effTok !== undefined ? { maxTotalTokens: effTok } : {}),
            ...(effEs !== undefined ? { earlyStopOnConvergence: effEs } : {}),
          };
        })(),
        ...(input.workspace
          ? { artifactWorkspaceDir: input.workspace }
          : (() => {
              const resolved = this.deps.resolveArtifactWorkspaceDir?.(threadId)
                ?? (typeof this.deps.defaultWorkspace === 'function' ? this.deps.defaultWorkspace() : null);
              return resolved ? { artifactWorkspaceDir: resolved } : {};
            })()),
      })
      .catch(() => {});
    return { threadId, turnId: turn.turnId, status: 'running' };
  }

  public cancelGroupTurnByThread(threadId: string, tenantId?: string): boolean {
    this.assertThreadOwnedByTenant(threadId, tenantId);
    const active = this.deps.stateStore.getActiveGroupTurnForThread(threadId);
    if (!active) return false;
    return this.cancelGroupTurn(active.turnId, tenantId);
  }

  public steerGroupTurnByThread(
    threadId: string,
    instruction: string,
    tenantId?: string,
  ): { ok: boolean; queuedCount: number; turnId: string } {
    this.assertThreadOwnedByTenant(threadId, tenantId);
    const active = this.deps.stateStore.getActiveGroupTurnForThread(threadId);
    if (!active) {
      throw new Error('No active group turn running for this thread');
    }
    return this.groupOrchestrator.steerTurn(active.turnId, instruction, tenantId ?? null);
  }

  // ---- Team CRUD ----

  public createTeam(
    input: Parameters<StateStore['createTeam']>[0],
    tenantId?: string,
  ): AgentTeamRecord {
    return this.deps.stateStore.createTeam({
      ...input,
      ...(input.members ? { members: this.normalizeTeamMembers(input.members) } : {}),
      tenantId: tenantId ?? null,
    });
  }

  public getTeam(teamId: string, tenantId?: string): AgentTeamRecord | null {
    const team = this.deps.stateStore.getTeam(teamId, tenantId);
    return team ? { ...team, members: this.normalizeTeamMembers(team.members) } : null;
  }

  public listTeams(tenantId?: string, limit = 100): AgentTeamRecord[] {
    return this.deps.stateStore.listTeams(tenantId, limit).map((team) => ({ ...team, members: this.normalizeTeamMembers(team.members) }));
  }

  public updateTeam(
    teamId: string,
    patch: Parameters<StateStore['updateTeam']>[1],
    tenantId?: string,
  ): AgentTeamRecord | null {
    const normalizedPatch = patch.members ? { ...patch, members: this.normalizeTeamMembers(patch.members) } : patch;
    return this.deps.stateStore.updateTeam(teamId, normalizedPatch, tenantId);
  }

  public deleteTeam(teamId: string, tenantId?: string): boolean {
    return this.deps.stateStore.deleteTeam(teamId, tenantId);
  }

  public archiveTeamRun(
    teamRunId: string,
    archived: boolean,
    tenantId?: string,
  ): AgentTeamRunRecord | null {
    return this.deps.stateStore.updateTeamRun(teamRunId, { archived }, tenantId);
  }

  public deleteTeamRun(teamRunId: string, tenantId?: string): boolean {
    const existing = this.getTeamRun(teamRunId, tenantId);
    if (!existing) return false;
    if (existing.status === 'running') {
      throw new Error(`Team run '${teamRunId}' is still running and cannot be deleted`);
    }
    return this.deps.stateStore.deleteTeamRun(teamRunId, tenantId);
  }

  public getTeamRun(teamRunId: string, tenantId?: string): AgentTeamRunRecord | null {
    return this.deps.stateStore.getTeamRun(teamRunId, tenantId);
  }

  public listTeamRuns(
    filter: Parameters<StateStore['listTeamRuns']>[0] = {},
  ): AgentTeamRunRecord[] {
    return this.deps.stateStore.listTeamRuns(filter);
  }

  // ---- Internal task dispatch + poll helper ----

  private async dispatchAndAwaitMember(params: {
    roleId: string;
    agentId?: string | null;
    remoteTargetAgentId?: string | null;
    workerRef?: string | null;
    targetNode?: string | null;
    prompt: string;
    workspace?: string;
    inlineImages?: InlineImageInput[];
    traceId: string;
    tenantId?: string | null;
    chatThreadId?: string | null;
    allowRuntimeDelegation?: boolean;
    delegationAllowedSubagents?: string[];
    delegationTargetMode?: 'subagents_only' | 'team_members';
    subagentPolicy?: SubagentPolicy;
    reasoningMode?: ReasoningMode;
    workflowNestingDepth?: number;
    workflowCallStack?: readonly string[];
    rawAssistantOutput?: boolean;
    allowTaskBudgetDeadline?: boolean;
    onTaskDispatched?: (runId: string) => void;
    isCancelled?: () => boolean;
  }): Promise<{ task: ScheduledTaskView; durationMs: number }> {
    const startMs = Date.now();
    const auditContext: Partial<TaskAuditContext> = {
      initiator: 'web_api',
      initiatorId: 'dashboard-command-center',
      traceId: params.traceId,
      tenantId: params.tenantId ?? null,
      ...(params.rawAssistantOutput ? { rawAssistantOutput: true } : {}),
      ...(params.chatThreadId ? { chatThreadId: params.chatThreadId } : {}),
      ...(params.tenantId ? {} : { platformOperator: true }),
      ...(params.workflowNestingDepth !== undefined
        ? { workflowNestingDepth: params.workflowNestingDepth }
        : {}),
      ...(params.workflowCallStack && params.workflowCallStack.length > 0
        ? { workflowCallStack: [...params.workflowCallStack] }
        : {}),
    };
    const constraints: Record<string, unknown> = {};
    if (params.workerRef) constraints['worker'] = params.workerRef;

    let res = await this.deps.dispatchTask(
      {
        role: params.roleId,
        ...(params.agentId ? { agent_id: params.agentId } : {}),
        ...(params.remoteTargetAgentId ? { remote_target_agent_id: params.remoteTargetAgentId } : {}),
        ...(Object.keys(constraints).length > 0 ? { constraints } : {}),
        ...(params.targetNode
          ? { target_node: params.targetNode }
          : {}),
        task: params.prompt,
        wait_seconds: 0,
        ...(params.reasoningMode ? { reasoning_mode: params.reasoningMode } : {}),
        ...(params.workspace || (params.inlineImages && params.inlineImages.length > 0)
          ? {
              inputs: {
                ...(params.workspace ? { workspace: params.workspace } : {}),
                ...(params.inlineImages && params.inlineImages.length > 0
                  ? { inline_images: params.inlineImages }
                  : {}),
              },
            }
          : {}),
      },
      {
        auditContext,
        ...(params.allowRuntimeDelegation ? { allowRuntimeDelegation: true } : {}),
        ...(params.delegationAllowedSubagents !== undefined
          ? { delegationAllowedSubagents: [...params.delegationAllowedSubagents] }
          : {}),
        ...(params.delegationTargetMode ? { delegationTargetMode: params.delegationTargetMode } : {}),
        ...(params.subagentPolicy ? { subagentPolicy: params.subagentPolicy } : {}),
      },
    );

    params.onTaskDispatched?.(res.run_id);

    const taskTimeoutSec = res.timeout_seconds ?? 600;
    const pollBudgetMs = params.allowTaskBudgetDeadline
      ? Math.min(3_600_000, Math.max(this.memberPollTimeoutMs, taskTimeoutSec * 1000 + 60_000))
      : this.memberPollTimeoutMs;
    const deadline = Date.now() + pollBudgetMs;
    // P54.1: Prefer low-latency peer SSE stream for federated tasks, falling back cleanly to 800ms polling.
    const fedRef = parseFederatedRunId(res.run_id);
    if (
      fedRef
      && !TERMINAL_TASK_STATUSES.has(res.status as never)
      && this.deps.subscribeRemoteTaskStream
    ) {
      const remainingMs = Math.max(2_000, deadline - Date.now());
      const abortCtrl = new AbortController();
      const cancelWatch = params.isCancelled
        ? setInterval(() => {
            if (params.isCancelled?.()) abortCtrl.abort();
          }, 400)
        : null;
      cancelWatch?.unref?.();
      try {
        await this.deps.subscribeRemoteTaskStream({
          nodeId: fedRef.nodeId,
          remoteRunId: fedRef.remoteRunId,
          timeoutMs: remainingMs,
          signal: abortCtrl.signal,
          onFrame: () => {},
        });
        if (!params.isCancelled?.()) {
          const refreshed = await this.deps.getTaskAsync(res.run_id, auditContext);
          if (refreshed) res = refreshed;
        }
      } catch {
        // Older peers without /federation/tasks/:runId/stream or interrupted streams fall through to polling below.
      } finally {
        if (cancelWatch) clearInterval(cancelWatch);
      }
    }

    while (!TERMINAL_TASK_STATUSES.has(res.status as never) && Date.now() < deadline) {
      if (params.isCancelled?.()) {
        if (this.deps.cancelTask) {
          await Promise.resolve(this.deps.cancelTask(res.run_id)).catch(() => {});
        }
        break;
      }
      await new Promise((r) => setTimeout(r, 800));
      if (params.isCancelled?.()) {
        if (this.deps.cancelTask) {
          await Promise.resolve(this.deps.cancelTask(res.run_id)).catch(() => {});
        }
        break;
      }
      const refreshed = await this.deps.getTaskAsync(res.run_id, auditContext);
      if (!refreshed) break;
      res = refreshed;
    }

    return { task: res, durationMs: Date.now() - startMs };
  }

  private consolidateAgentMemory(params: {
    memoryNamespace?: string;
    taskRunId?: string | null;
    prompt: string;
    replySummary: string;
    result?: Record<string, unknown> | null;
    tenantId?: string | null;
    source?: 'chat' | 'team';
  }): void {
    consolidateAgentMemoryEntry({
      stateStore: this.deps.stateStore,
      memoryNamespace: params.memoryNamespace,
      source: params.source ?? 'chat',
      runId: params.taskRunId ?? null,
      prompt: params.prompt,
      replySummary: params.replySummary,
      result: params.result ?? null,
      tenantId: params.tenantId ?? null,
    });
  }

  private isKnownAgentId(agentId: string): boolean {
    try {
      return Boolean(this.deps.resolveAgentTarget(agentId)?.agentId);
    } catch {
      return false;
    }
  }

  private resolveCanonicalAgentRole(agentId: string, fallbackRoleId: string): { roleId: string; agentId: string } {
    const trimmed = agentId.trim();
    const fallback = fallbackRoleId || 'general/researcher';
    try {
      const resolved = this.deps.resolveAgentTarget(trimmed);
      if (resolved.agentId) return { roleId: resolved.roleId, agentId: resolved.agentId };
    } catch { /* fall back to supplied roleId */ }
    return { roleId: fallback, agentId: trimmed };
  }

  private normalizeGroupMemberInputs(items: GroupMemberInputItem[]): GroupMemberInputItem[] {
    return items.map((m) => {
      if (m.remoteAgentId && m.remoteAgentId.trim()) {
        return {
          ...m,
          remoteAgentId: m.remoteAgentId.trim(),
          agentId: null,
          roleId: (m.roleId || '').trim() || 'general/researcher',
        };
      }
      if (!m.agentId || !m.agentId.trim()) return { ...m, remoteAgentId: null };
      const r = this.resolveCanonicalAgentRole(m.agentId, m.roleId);
      return { ...m, remoteAgentId: null, agentId: r.agentId, roleId: r.roleId };
    });
  }

  private normalizeTeamMembers<T extends { agentId?: string | null; roleId: string }>(members: T[]): T[] {
    return members.map((m) => {
      if (!m.agentId || !m.agentId.trim()) return m;
      const r = this.resolveCanonicalAgentRole(m.agentId, m.roleId);
      return { ...m, agentId: r.agentId, roleId: r.roleId };
    });
  }

  private resolveMemberTarget(member: AgentTeamMember): {
    roleId: string;
    agentId: string | null;
    memoryNamespace?: string;
  } {
    if (member.agentId) {
      const resolved = this.deps.resolveAgentTarget(member.agentId);
      return {
        roleId: resolved.roleId,
        agentId: resolved.agentId ?? member.agentId,
        memoryNamespace: resolved.memoryNamespace,
      };
    }
    return { roleId: member.roleId, agentId: null };
  }

  private async executeSingleTeam(
    team: AgentTeamRecord,
    prompt: string,
    options: {
      traceId: string;
      workspace?: string;
      targetNode?: string | null;
      tenantId?: string | null;
      workflowNestingDepth?: number;
      workflowCallStack?: readonly string[];
    },
  ): Promise<TeamExecutionOutcome> {
    const teamStart = Date.now();
    const sharedPrefix = team.sharedInstructions
      ? `## Team Guidelines (${team.name})\n${team.sharedInstructions}\n\n`
      : '';
    const memberResults: TeamMemberExecutionResult[] = [];

    const runMember = async (
      member: AgentTeamMember,
      extraContext = '',
      allowDelegation = false,
    ): Promise<TeamMemberExecutionResult> => {
      const target = this.resolveMemberTarget(member);
      const label = member.label || target.agentId || target.roleId;
      const roleNote = [
        `You are acting as member **${label}** in workgroup **${team.name}** (coordination mode: ${team.coordinationMode}).`,
        member.responsibility ? `Responsibility: ${member.responsibility}` : '',
        member.personaHint ? `Focus & Perspective: ${member.personaHint}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      const fullPrompt = `${sharedPrefix}${roleNote}\n\n${extraContext ? `${extraContext}\n\n` : ''}## Task\n${prompt}`;
      try {
        const { task, durationMs } = await this.dispatchAndAwaitMember({
          roleId: target.roleId,
          agentId: target.agentId,
          workerRef: member.workerRef,
          targetNode: options.targetNode,
          prompt: fullPrompt,
          workspace: options.workspace,
          traceId: options.traceId,
          tenantId: options.tenantId,
          allowRuntimeDelegation: allowDelegation,
          workflowNestingDepth: options.workflowNestingDepth,
          workflowCallStack: options.workflowCallStack,
        });
        const memberSummary = extractSummaryFromTask(task);
        if (task.status === 'succeeded' && target.memoryNamespace) {
          this.consolidateAgentMemory({
            memoryNamespace: target.memoryNamespace,
            taskRunId: task.run_id,
            prompt,
            replySummary: memberSummary,
            result: task.result ?? null,
            tenantId: options.tenantId ?? null,
          });
        }
        return {
          memberId: member.memberId,
          label,
          agentId: target.agentId,
          roleId: target.roleId,
          responsibility: member.responsibility ?? null,
          taskRunId: task.run_id,
          status: task.status,
          summary: memberSummary,
          output: task.result ?? null,
          durationMs,
        };
      } catch (err) {
        return {
          memberId: member.memberId,
          label,
          agentId: target.agentId,
          roleId: target.roleId,
          responsibility: member.responsibility ?? null,
          taskRunId: null,
          status: 'failed',
          summary: `Dispatch error: ${err instanceof Error ? err.message : String(err)}`,
          output: null,
          durationMs: 0,
        };
      }
    };

    if (team.coordinationMode === 'pipeline') {
      let rollingContext = '';
      for (const member of team.members) {
        const res = await runMember(member, rollingContext);
        memberResults.push(res);
        rollingContext += `\n### Previous Stage Output (${res.label} — ${res.status})\n${res.summary.slice(0, 2500)}\n`;
      }
    } else if (team.coordinationMode === 'debate' && team.members.length >= 2) {
      // Round 1: Proposer(s)
      const proposer = team.members[0]!;
      const proposerRes = await runMember(
        proposer,
        'You are the **Advocate / Builder**. Present a concrete, well-reasoned proposal.',
      );
      memberResults.push(proposerRes);

      // Round 2: Critic(s) run in parallel against the proposal
      const critics = team.members.slice(1);
      const criticContext = `### Proposal by ${proposerRes.label}\n${proposerRes.summary.slice(0, 3000)}\n\nCritically challenge assumptions, spot edge cases/risks, and propose improvements.`;
      const criticResults = await Promise.all(critics.map((c) => runMember(c, criticContext)));
      memberResults.push(...criticResults);
    } else if (team.coordinationMode === 'supervisor') {
      const rosterLines = team.members.map(
        (m) => `- ${m.label || m.agentId || m.roleId} (role=${m.roleId}${m.agentId ? `, agent_id=${m.agentId}` : ''}${m.responsibility ? `, duty=${m.responsibility}` : ''})`,
      );
      const leadTarget = team.leadAgentId
        ? this.deps.resolveAgentTarget(team.leadAgentId)
        : team.leadRoleId
          ? { roleId: team.leadRoleId, agentId: undefined }
          : this.resolveMemberTarget(team.members[0]!);
      const leadMember: AgentTeamMember = {
        memberId: 'lead',
        agentId: leadTarget.agentId ?? null,
        roleId: leadTarget.roleId,
        label: `Lead (${leadTarget.agentId ?? leadTarget.roleId})`,
        responsibility: 'Decompose task, delegate subtasks via delegate_subtask when available, and synthesize final answer.',
      };
      const leadRes = await runMember(
        leadMember,
        `## Available Teammates\n${rosterLines.join('\n')}`,
        true,
      );
      memberResults.push(leadRes);
    } else {
      // Default: 'collaborative' — run teammates in parallel waves of up to 4
      const maxConcurrent = 4;
      for (let i = 0; i < team.members.length; i += maxConcurrent) {
        const wave = team.members.slice(i, i + maxConcurrent);
        const waveResults = await Promise.all(wave.map((m) => runMember(m)));
        memberResults.push(...waveResults);
      }
    }

    const succeededMembers = memberResults.filter((m) => m.status === 'succeeded');
    let finalSummary = '';
    let finalOutput: Record<string, unknown> | null = null;

    // Optional Lead Synthesis when multiple members contributed (collaborative / debate)
    const shouldSynthesize =
      team.coordinationMode !== 'supervisor' &&
      team.coordinationMode !== 'pipeline' &&
      succeededMembers.length >= 2 &&
      Boolean(team.leadAgentId || team.leadRoleId);

    if (shouldSynthesize) {
      const leadResolved = team.leadAgentId
        ? this.deps.resolveAgentTarget(team.leadAgentId)
        : { roleId: team.leadRoleId!, agentId: undefined };
      const contributions = succeededMembers
        .map((m) => `### ${m.label} (${m.roleId})\n${m.summary.slice(0, 3000)}`)
        .join('\n\n');
      const synthPrompt = `${sharedPrefix}You are the Lead Synthesizer for team **${team.name}** (${team.coordinationMode}).\nCombine the teammates' findings below into one authoritative, actionable final answer to the original task.\n\n## Original Task\n${prompt}\n\n## Teammate Contributions\n${contributions}`;
      try {
        const { task, durationMs } = await this.dispatchAndAwaitMember({
          roleId: leadResolved.roleId,
          agentId: leadResolved.agentId ?? null,
          targetNode: options.targetNode,
          prompt: synthPrompt,
          workspace: options.workspace,
          traceId: options.traceId,
          tenantId: options.tenantId,
        });
        const synthSummary = extractSummaryFromTask(task);
        memberResults.push({
          memberId: 'lead_synthesizer',
          label: `Lead Synthesizer (${leadResolved.agentId ?? leadResolved.roleId})`,
          agentId: leadResolved.agentId ?? null,
          roleId: leadResolved.roleId,
          responsibility: 'Synthesize team deliverable',
          taskRunId: task.run_id,
          status: task.status,
          summary: synthSummary,
          output: task.result ?? null,
          durationMs,
        });
        if (task.status === 'succeeded') {
          finalSummary = synthSummary;
          finalOutput = task.result ?? { summary: synthSummary };
        }
      } catch {
        // Fallback to merged member summaries below
      }
    }

    if (!finalSummary) {
      if (team.coordinationMode === 'pipeline' && memberResults.length > 0) {
        const last = memberResults[memberResults.length - 1]!;
        finalSummary = last.summary;
        finalOutput = last.output ?? { summary: last.summary };
      } else if (succeededMembers.length === 1) {
        finalSummary = succeededMembers[0]!.summary;
        finalOutput = succeededMembers[0]!.output ?? { summary: finalSummary };
      } else if (succeededMembers.length > 1) {
        finalSummary = succeededMembers
          .map((m) => `**${m.label}**: ${m.summary}`)
          .join('\n\n');
        finalOutput = {
          summary: finalSummary,
          contributions: succeededMembers.map((m) => ({
            memberId: m.memberId,
            label: m.label,
            summary: m.summary,
          })),
        };
      } else {
        finalSummary =
          memberResults.map((m) => `${m.label}: ${m.summary}`).join(' | ') ||
          'All team members failed.';
      }
    }

    const status: TeamExecutionOutcome['status'] =
      succeededMembers.length === 0
        ? 'failed'
        : succeededMembers.length < memberResults.filter((m) => m.memberId !== 'lead_synthesizer').length
          ? 'partial'
          : 'succeeded';

    return {
      teamId: team.teamId,
      teamName: team.name,
      coordinationMode: team.coordinationMode,
      status,
      finalSummary,
      finalOutput,
      durationMs: Date.now() - teamStart,
      memberResults,
    };
  }

  public async runTeamTask(
    teamId: string,
    input: {
      prompt: string;
      threadId?: string | null;
      workspace?: string;
      targetNode?: string | null;
      tenantId?: string;
      modeOverride?: TeamCoordinationMode;
      workflowNestingDepth?: number;
      workflowCallStack?: readonly string[];
    },
  ): Promise<AgentTeamRunRecord> {
    const team = this.deps.stateStore.getTeam(teamId, input.tenantId);
    if (!team) throw new Error(`Team '${teamId}' not found`);
    if (!input.prompt.trim()) throw new Error('Task prompt is required');
    const effectiveTeam = input.modeOverride ? { ...team, coordinationMode: input.modeOverride } : team;

    const runRec = this.deps.stateStore.createTeamRun({
      mode: 'single_team',
      threadId: input.threadId ?? null,
      prompt: input.prompt,
      teamIds: [team.teamId],
      tenantId: input.tenantId ?? null,
    });

    const outcome = await this.executeSingleTeam(effectiveTeam, input.prompt, {
      traceId: `tr_team_${randomUUID().slice(0, 12)}`,
      workspace: input.workspace,
      targetNode: input.targetNode,
      tenantId: input.tenantId ?? null,
      workflowNestingDepth: input.workflowNestingDepth,
      workflowCallStack: input.workflowCallStack,
    });

    return this.deps.stateStore.updateTeamRun(
      runRec.teamRunId,
      {
        status: outcome.status,
        results: { [team.teamId]: outcome },
        finishedAt: new Date().toISOString(),
      },
      input.tenantId,
    )!;
  }

  // ---- Multi-Team Arena (Team A vs Team B vs ...) ----

  public async runTeamArena(input: {
    teamIds: string[];
    prompt: string;
    rubric?: string[];
    judgeAgentId?: string | null;
    judgeRoleId?: string | null;
    judgeVendorHint?: string | null;
    participantVendorHints?: string[];
    blinded?: boolean;
    swapOrder?: boolean;
    graft?: boolean;
    graftAgentId?: string | null;
    graftRoleId?: string | null;
    threadId?: string | null;
    workspace?: string;
    targetNode?: string | null;
    tenantId?: string;
  }): Promise<AgentTeamRunRecord> {
    const uniqueTeamIds = Array.from(new Set(input.teamIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueTeamIds.length < 2 || uniqueTeamIds.length > 4) {
      throw new Error('Arena competition requires between 2 and 4 distinct teams');
    }
    if (!input.prompt.trim()) throw new Error('Arena task prompt is required');

    const teams: AgentTeamRecord[] = [];
    for (const id of uniqueTeamIds) {
      const t = this.deps.stateStore.getTeam(id, input.tenantId);
      if (!t) throw new Error(`Team '${id}' not found`);
      teams.push(t);
    }

    const rubric = (input.rubric ?? [])
      .map((r) => String(r).trim())
      .filter(Boolean)
      .slice(0, 10);

    const useBlinded = input.blinded !== false;
    const checkSwapOrder = input.swapOrder === true;

    const runRec = this.deps.stateStore.createTeamRun({
      mode: 'arena',
      threadId: input.threadId ?? null,
      prompt: input.prompt,
      teamIds: uniqueTeamIds,
      judgeAgentId: input.judgeAgentId ?? null,
      judgeRoleId: input.judgeRoleId ?? null,
      rubric,
      tenantId: input.tenantId ?? null,
    });

    const traceId = `tr_arena_${randomUUID().slice(0, 12)}`;
    const outcomes = await Promise.all(
      teams.map((team) =>
        this.executeSingleTeam(team, input.prompt, {
          traceId,
          workspace: input.workspace,
          targetNode: input.targetNode,
          tenantId: input.tenantId ?? null,
        }),
      ),
    );

    const resultsMap: Record<string, TeamExecutionOutcome> = {};
    for (const o of outcomes) resultsMap[o.teamId] = o;

    const viable = outcomes.filter((o) => o.status !== 'failed');
    let verdict: ArenaJudgeVerdict | null = null;

    const crossVendor = evaluateCrossVendorJudge(
      input.judgeVendorHint ?? input.judgeAgentId ?? input.judgeRoleId,
      input.participantVendorHints ??
        teams.flatMap((t) => t.members.map((m) => m.workerRef ?? m.agentId ?? m.roleId)),
    );

    if (viable.length === 1) {
      const only = viable[0]!;
      verdict = {
        winnerTeamId: only.teamId,
        winnerTeamName: only.teamName,
        rationale: 'Only team that completed successfully.',
        scoresByTeamId: Object.fromEntries(
          outcomes.map((o) => [o.teamId, o.teamId === only.teamId ? 100 : 0]),
        ),
        judgedBy: 'deterministic',
        decidedAt: new Date().toISOString(),
        blinded: useBlinded,
        crossVendorStatus: crossVendor.status,
        judgeVendor: crossVendor.judgeVendor,
        participantVendors: crossVendor.participantVendors,
      };
    } else if (viable.length >= 2) {
      // Optional Judge Agent/Role evaluation (P48.1: blinded by default + optional swap-order check)
      if (input.judgeAgentId || input.judgeRoleId) {
        const judgeTarget = input.judgeAgentId
          ? this.deps.resolveAgentTarget(input.judgeAgentId)
          : { roleId: input.judgeRoleId!, agentId: undefined };

        const forwardBundle = buildBlindedArenaPrompt({
          taskPrompt: input.prompt,
          outcomes: viable,
          rubric,
          reverseOrder: false,
        });

        const judgePromptForward = useBlinded
          ? forwardBundle.prompt
          : (() => {
              const rubricText =
                rubric.length > 0
                  ? `\n\nEvaluation Rubric:\n${rubric.map((r, i) => `${i + 1}. ${r}`).join('\n')}`
                  : '\n\nEvaluation Rubric:\n1. Correctness & completeness\n2. Depth & actionability\n3. Clarity & rigor';
              const submissions = viable
                .map(
                  (o) =>
                    `### Team "${o.teamName}" (team_id: ${o.teamId}, mode: ${o.coordinationMode})\n${o.finalSummary.slice(0, 4000)}`,
                )
                .join('\n\n');
              return `You are an impartial Arena Judge comparing ${viable.length} competing Agent Teams on the exact same task.${rubricText}\n\n## Task\n${input.prompt}\n\n## Team Submissions\n${submissions}\n\nReturn JSON with { "winner_team_id": "<team_id>", "scores": { "<team_id>": <0-100> }, "rationale": "<concise comparison explaining why the winning team performed best>" }.`;
            })();

        try {
          const { task: forwardTask } = await this.dispatchAndAwaitMember({
            roleId: judgeTarget.roleId,
            agentId: judgeTarget.agentId ?? null,
            prompt: judgePromptForward,
            workspace: input.workspace,
            traceId,
            tenantId: input.tenantId ?? null,
          });
          const forwardParsed =
            forwardTask.status === 'succeeded'
              ? parseBlindedJudgeResult(
                  forwardTask.result,
                  extractSummaryFromTask(forwardTask),
                  forwardBundle.labelToTeamId,
                  outcomes,
                )
              : null;

          if (forwardParsed && forwardParsed.winnerTeamId) {
            let finalWinnerTeamId: string | null = forwardParsed.winnerTeamId;
            let finalScores = { ...forwardParsed.scoresByTeamId };
            let finalRationale = forwardParsed.rationale;
            let positionBiasDetected = false;

            if (checkSwapOrder && useBlinded) {
              const reverseBundle = buildBlindedArenaPrompt({
                taskPrompt: input.prompt,
                outcomes: viable,
                rubric,
                reverseOrder: true,
              });
              const { task: reverseTask } = await this.dispatchAndAwaitMember({
                roleId: judgeTarget.roleId,
                agentId: judgeTarget.agentId ?? null,
                prompt: reverseBundle.prompt,
                workspace: input.workspace,
                traceId,
                tenantId: input.tenantId ?? null,
              });
              const reverseParsed =
                reverseTask.status === 'succeeded'
                  ? parseBlindedJudgeResult(
                      reverseTask.result,
                      extractSummaryFromTask(reverseTask),
                      reverseBundle.labelToTeamId,
                      outcomes,
                    )
                  : null;
              if (reverseParsed && reverseParsed.winnerTeamId) {
                for (const o of outcomes) {
                  const s1 = forwardParsed.scoresByTeamId[o.teamId] ?? 0;
                  const s2 = reverseParsed.scoresByTeamId[o.teamId] ?? 0;
                  finalScores[o.teamId] = Math.round((s1 + s2) / 2);
                }
                if (reverseParsed.winnerTeamId !== forwardParsed.winnerTeamId) {
                  positionBiasDetected = true;
                  finalWinnerTeamId = null;
                  finalRationale = `Position bias detected across swapped A/B judging passes (${forwardParsed.winnerTeamId} vs ${reverseParsed.winnerTeamId}). Treated as tie for operator review. Forward rationale: ${forwardParsed.rationale}`;
                }
              }
            }

            const winnerTeam = finalWinnerTeamId
              ? viable.find((o) => o.teamId === finalWinnerTeamId) ?? null
              : null;

            verdict = {
              winnerTeamId: winnerTeam ? winnerTeam.teamId : null,
              winnerTeamName: winnerTeam ? winnerTeam.teamName : null,
              rationale: finalRationale,
              scoresByTeamId: finalScores,
              judgedBy: 'judge_agent',
              decidedAt: new Date().toISOString(),
              blinded: useBlinded,
              candidateLabels: useBlinded ? forwardBundle.labelToTeamId : undefined,
              crossVendorStatus: crossVendor.status,
              judgeVendor: crossVendor.judgeVendor,
              participantVendors: crossVendor.participantVendors,
              swapOrderChecked: checkSwapOrder && useBlinded,
              positionBiasDetected,
            };
          }
        } catch {
          // fall back to deterministic scoring below
        }
      }

      if (!verdict) {
        // Deterministic comparison fallback (P48.1): zero verbosity/length bias.
        const scored = outcomes.map((o) => ({
          outcome: o,
          score: scoreArenaOutcomeDeterministically(o),
        }));
        scored.sort((a, b) => b.score - a.score || a.outcome.durationMs - b.outcome.durationMs);
        const top = scored[0]!;
        verdict = {
          winnerTeamId: top.outcome.teamId,
          winnerTeamName: top.outcome.teamName,
          rationale: `Deterministic ranking (length-bias free) selected '${top.outcome.teamName}' (score ${top.score}/100, ${top.outcome.durationMs}ms). You can also review all outputs side-by-side and pick a winner manually.`,
          scoresByTeamId: Object.fromEntries(scored.map((s) => [s.outcome.teamId, s.score])),
          judgedBy: 'deterministic',
          decidedAt: new Date().toISOString(),
          blinded: useBlinded,
          crossVendorStatus: crossVendor.status,
          judgeVendor: crossVendor.judgeVendor,
          participantVendors: crossVendor.participantVendors,
        };
      }

      // Optional Pick+Graft synthesis (Arena Phase E, opt-in)
      if (input.graft && verdict.winnerTeamId) {
        const baseOutcome = viable.find((o) => o.teamId === verdict!.winnerTeamId);
        const losingOutcomes = viable.filter((o) => o.teamId !== verdict!.winnerTeamId);
        if (baseOutcome && losingOutcomes.length > 0) {
          const graftTarget = input.graftAgentId
            ? this.deps.resolveAgentTarget(input.graftAgentId)
            : input.graftRoleId
              ? { roleId: input.graftRoleId, agentId: undefined }
              : input.judgeAgentId
                ? this.deps.resolveAgentTarget(input.judgeAgentId)
                : { roleId: input.judgeRoleId ?? 'coding/reviewer', agentId: undefined };
          try {
            const graftPrompt = buildArenaGraftPrompt({
              taskPrompt: input.prompt,
              baseOutcome,
              losingOutcomes,
              judgeRationale: verdict.rationale,
            });
            const { task: graftTask } = await this.dispatchAndAwaitMember({
              roleId: graftTarget.roleId,
              agentId: graftTarget.agentId ?? null,
              prompt: graftPrompt,
              workspace: input.workspace,
              traceId,
              tenantId: input.tenantId ?? null,
            });
            if (graftTask.status === 'succeeded') {
              const summaryFromResult =
                graftTask.result && typeof graftTask.result['summary'] === 'string'
                  ? graftTask.result['summary'].trim()
                  : '';
              verdict = {
                ...verdict,
                graftSummary: summaryFromResult || extractSummaryFromTask(graftTask),
                graftedFromTeamIds: losingOutcomes.map((o) => o.teamId),
              };
            }
          } catch {
            // Best-effort synthesis: preserve base verdict if graft fails
          }
        }
      }
    }

    const overallStatus =
      viable.length === 0
        ? 'failed'
        : viable.length < outcomes.length
          ? 'partial'
          : 'succeeded';

    return this.deps.stateStore.updateTeamRun(
      runRec.teamRunId,
      {
        status: overallStatus,
        results: resultsMap,
        judgeVerdict: verdict,
        finishedAt: new Date().toISOString(),
      },
      input.tenantId,
    )!;
  }

  /**
   * P48.1 — Adversarial Interrogate mode (inspired by pstack /interrogate).
   * Dispatches parallel adversarial reviewers and keeps ONLY findings proven by
   * an actual command + observed output + expected behavior.
   */
  public async runTeamInterrogate(input: {
    teamIds: string[];
    intent: string;
    targetDescription: string;
    rubric?: string[];
    threadId?: string | null;
    workspace?: string;
    targetNode?: string | null;
    tenantId?: string;
  }): Promise<{ teamRun: AgentTeamRunRecord; report: InterrogateReport }> {
    const uniqueTeamIds = Array.from(new Set(input.teamIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueTeamIds.length < 1 || uniqueTeamIds.length > 4) {
      throw new Error('Interrogate requires between 1 and 4 distinct reviewer teams');
    }
    if (!input.intent.trim()) throw new Error('Interrogate intent is required');
    if (!input.targetDescription.trim()) throw new Error('Interrogate targetDescription is required');

    const teams: AgentTeamRecord[] = [];
    for (const id of uniqueTeamIds) {
      const t = this.deps.stateStore.getTeam(id, input.tenantId);
      if (!t) throw new Error(`Team '${id}' not found`);
      teams.push(t);
    }

    const rubric = (input.rubric ?? [])
      .map((r) => String(r).trim())
      .filter(Boolean)
      .slice(0, 10);

    const interrogatePrompt = buildInterrogatePrompt({
      intent: input.intent,
      targetDescription: input.targetDescription,
      rubric,
    });

    const runRec = this.deps.stateStore.createTeamRun({
      mode: 'interrogate',
      threadId: input.threadId ?? null,
      prompt: interrogatePrompt,
      teamIds: uniqueTeamIds,
      rubric,
      tenantId: input.tenantId ?? null,
    });

    const traceId = `tr_interrogate_${randomUUID().slice(0, 12)}`;
    const outcomes = await Promise.all(
      teams.map((team) =>
        this.executeSingleTeam(team, interrogatePrompt, {
          traceId,
          workspace: input.workspace,
          targetNode: input.targetNode,
          tenantId: input.tenantId ?? null,
        }),
      ),
    );

    const resultsMap: Record<string, TeamExecutionOutcome> = {};
    const submissions: Array<{ reviewerId: string; rawFindings: Record<string, unknown>[] }> = [];

    for (const o of outcomes) {
      resultsMap[o.teamId] = o;
      const rawFindings: Record<string, unknown>[] = [];
      const collectFromObj = (obj: Record<string, unknown> | null | undefined) => {
        if (!obj || typeof obj !== 'object') return;
        const arr = obj['findings'];
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (item && typeof item === 'object' && !Array.isArray(item)) {
              rawFindings.push(item as Record<string, unknown>);
            }
          }
        }
      };
      collectFromObj(o.finalOutput);
      if (rawFindings.length === 0) {
        for (const m of o.memberResults) {
          collectFromObj(m.output);
        }
      }
      submissions.push({ reviewerId: o.teamId, rawFindings });
    }

    const report = filterAndMergeInterrogateFindings({
      intent: input.intent,
      submissions,
    });

    const viableCount = outcomes.filter((o) => o.status !== 'failed').length;
    const overallStatus =
      viableCount === 0 ? 'failed' : viableCount < outcomes.length ? 'partial' : 'succeeded';

    const verdict: ArenaJudgeVerdict = {
      winnerTeamId: null,
      winnerTeamName: null,
      rationale:
        report.totalVerifiedFindings === 0
          ? `No verified findings survived evidence filtering (${report.totalDroppedFindings} unverified dropped across ${report.reviewerCount} reviewers).`
          : `${report.totalVerifiedFindings} verified finding(s) survived evidence filtering (${report.totalDroppedFindings} unverified dropped).`,
      scoresByTeamId: Object.fromEntries(
        outcomes.map((o) => [
          o.teamId,
          report.verifiedFindings.filter((f) => f.reportedBy.includes(o.teamId)).length,
        ]),
      ),
      judgedBy: 'deterministic',
      decidedAt: report.decidedAt,
      interrogateReport: report as unknown as Record<string, unknown>,
    };

    const updated = this.deps.stateStore.updateTeamRun(
      runRec.teamRunId,
      {
        status: overallStatus,
        results: resultsMap,
        judgeVerdict: verdict,
        finishedAt: new Date().toISOString(),
      },
      input.tenantId,
    )!;

    return { teamRun: updated, report };
  }

  public pickArenaWinner(
    teamRunId: string,
    winnerTeamId: string,
    note?: string,
    tenantId?: string,
  ): AgentTeamRunRecord | null {
    const existing = this.deps.stateStore.getTeamRun(teamRunId, tenantId);
    if (!existing) return null;
    if (!existing.teamIds.includes(winnerTeamId)) {
      throw new Error(`Team '${winnerTeamId}' did not participate in run '${teamRunId}'`);
    }
    const winnerOutcome = existing.results[winnerTeamId];
    const updatedVerdict: ArenaJudgeVerdict = {
      winnerTeamId,
      winnerTeamName: winnerOutcome?.teamName ?? winnerTeamId,
      rationale:
        note?.trim() ||
        `Operator selected '${winnerOutcome?.teamName ?? winnerTeamId}' as the best team.`,
      scoresByTeamId: existing.judgeVerdict?.scoresByTeamId ?? {},
      judgedBy: 'human_operator',
      decidedAt: new Date().toISOString(),
    };
    return this.deps.stateStore.updateTeamRun(
      teamRunId,
      {
        humanWinnerTeamId: winnerTeamId,
        humanWinnerNote: note?.trim() || null,
        judgeVerdict: updatedVerdict,
      },
      tenantId,
    );
  }

  // ---- Conversational Chat Console ----

  public listChatThreads(
    tenantId?: string,
    limit = 50,
    options?: {
      includeArchived?: boolean;
      archivedOnly?: boolean;
      offset?: number;
      targetKind?: ChatTargetKind;
      targetId?: string;
    },
  ): AgentChatThreadSummary[] {
    return this.deps.stateStore.listChatThreads(tenantId, limit, options);
  }

  public listChatMessages(threadId: string, tenantId?: string, limit = 200, beforeId?: number): AgentChatMessageRecord[] {
    return this.deps.stateStore
      .listChatMessages(threadId, { tenantId, limit, ...(beforeId ? { beforeId } : {}) })
      .map((m) => enrichChatMessageWithFiles(this.deps.stateStore, m));
  }

  public async reconcilePendingChatMessages(threadId?: string, tenantId?: string): Promise<number> {
    if (this.reconcilingPending) return 0;
    this.reconcilingPending = true;
    let updated = 0;
    try {
      const pending = this.deps.stateStore
        .listPendingCompletionChatMessages(100, threadId)
        .filter((msg) => tenantId === undefined || (msg.tenantId ?? null) === tenantId);
      for (const msg of pending) {
        const taskRunId = typeof msg.metadata?.['taskRunId'] === 'string' ? String(msg.metadata['taskRunId']) : '';
        if (!taskRunId) continue;
        let view: ScheduledTaskView | null = null;
        try {
          view = await this.deps.getTaskAsync(taskRunId, msg.tenantId ? { tenantId: msg.tenantId } : undefined);
        } catch { view = null; }
        if (!view) {
          const local = this.deps.stateStore.getTask?.(taskRunId);
          if (local) {
            let parsedResult: unknown = null;
            if (local.resultJson) {
              try { parsedResult = JSON.parse(local.resultJson); } catch { parsedResult = null; }
            }
            view = {
              run_id: local.runId,
              status: local.status,
              summary: local.summary,
              result: parsedResult,
              error: local.errorMessage ? { code: local.errorCode ?? 'error', message: local.errorMessage } : undefined,
            } as unknown as ScheduledTaskView;
          }
        }
        if (!view || !TERMINAL_TASK_STATUSES.has(view.status as never)) continue;
        const finalContent = extractSummaryFromTask(view);
        const saved = this.deps.stateStore.updateChatMessageContent(msg.id, {
          content: finalContent,
          metadata: {
            ...msg.metadata,
            status: view.status,
            result: view.result ?? null,
            pendingTaskCompletion: false,
          },
        });
        if (saved) {
          updated += 1;
          try {
            this.deps.subagentProposalCallbacks?.onParentTurnCompleted(taskRunId, finalContent, msg.id);
          } catch { /* proposal linkage is non-fatal */ }
        }
      }
    } finally {
      this.reconcilingPending = false;
    }
    return updated;
  }

  public deleteChatThread(threadId: string, tenantId?: string): boolean {
    const deleted = this.deps.stateStore.deleteChatThread(threadId, tenantId);
    this.deps.stateStore.deleteSubagentInstancesByThread?.(threadId, tenantId);
    this.deps.stateStore.deleteSubagentProposalsByThread?.(threadId, tenantId);
    return deleted;
  }

  private buildConversationContext(threadId: string, tenantId?: string): string {
    const recent = this.deps.stateStore.listRecentChatMessages(threadId, { tenantId, limit: 40 });
    return buildCompactionAwareConversationContext(recent, MAX_CONVERSATION_CONTEXT_CHARS);
  }

  public getThreadContextStats(
    threadId: string,
    tenantId?: string,
    contextWindowTokens?: number,
  ): ThreadContextStats {
    const all = this.listChatMessages(threadId, tenantId, 500);
    return computeThreadContextStats(all, contextWindowTokens);
  }

  public compactChatThread(input: {
    threadId: string;
    keepRecent?: number;
    tenantId?: string;
    contextWindowTokens?: number;
  }): {
    threadId: string;
    checkpointMessage: AgentChatMessageRecord;
    stats: ThreadContextStats;
    compactedCount: number;
    keptRecentCount: number;
    savedTokens: number;
  } {
    const threadId = input.threadId.trim();
    if (!threadId) throw new Error('threadId is required');
    const thread = this.deps.stateStore.getChatThread(threadId, input.tenantId);
    if (!thread) {
      throw new PolicyViolationError('unknown_chat_thread', `Chat thread '${threadId}' was not found`);
    }
    const all = this.listChatMessages(threadId, input.tenantId, 500);
    const latestIdx = findLatestCompactionIndex(all);
    const previousSummary = latestIdx >= 0 ? all[latestIdx]!.content : null;
    const activeNonCheckpoint = (latestIdx >= 0 ? all.slice(latestIdx + 1) : all).filter(
      (m) => !isCompactionCheckpointMessage(m),
    );
    if (activeNonCheckpoint.length < 4) {
      throw new Error('At least 4 active messages are required before compacting conversation context');
    }
    const requestedKeep = typeof input.keepRecent === 'number' && Number.isFinite(input.keepRecent)
      ? Math.max(0, Math.min(8, Math.floor(input.keepRecent)))
      : 4;
    const keptRecentCount = Math.min(requestedKeep, Math.max(1, activeNonCheckpoint.length - 2));
    const toCompact = activeNonCheckpoint.slice(0, activeNonCheckpoint.length - keptRecentCount);
    const beforeEstTokens =
      (previousSummary ? estimateTextTokens(previousSummary) : 0) +
      toCompact.reduce((sum, m) => sum + estimateTextTokens(m.content || ''), 0);

    const summaryText = buildCompactedSummary(toCompact, previousSummary);
    const afterEstTokens = estimateTextTokens(summaryText);
    const compactedUpToMessageId = toCompact[toCompact.length - 1]?.id ?? 0;
    const compactedAt = new Date().toISOString();

    const checkpointMessage = this.deps.stateStore.appendChatMessage({
      threadId,
      targetKind: thread.targetKind,
      targetId: thread.targetId,
      senderRole: 'assistant',
      senderLabel: 'Context Compaction',
      content: summaryText,
      metadata: {
        contextCompaction: {
          compactedCount: toCompact.length,
          keptRecentCount,
          beforeEstTokens,
          afterEstTokens,
          compactedUpToMessageId,
          compactedAt,
        },
      },
      tenantId: input.tenantId ?? null,
    });

    const updatedMessages = this.listChatMessages(threadId, input.tenantId, 500);
    const stats = computeThreadContextStats(updatedMessages, input.contextWindowTokens);
    return {
      threadId,
      checkpointMessage,
      stats,
      compactedCount: toCompact.length,
      keptRecentCount,
      savedTokens: Math.max(0, beforeEstTokens - afterEstTokens),
    };
  }

  public forkChatThread(input: {
    sourceThreadId: string;
    upToMessageId?: number | null;
    title?: string | null;
    tenantId?: string;
  }): {
    threadId: string;
    title: string;
    copiedCount: number;
    targetKind: ChatTargetKind;
    targetId: string;
  } {
    const sourceId = input.sourceThreadId.trim();
    if (!sourceId) throw new Error('sourceThreadId is required');
    const sourceThread = this.deps.stateStore.getChatThread(sourceId, input.tenantId);
    if (!sourceThread) {
      throw new PolicyViolationError('unknown_chat_thread', `Chat thread '${sourceId}' was not found`);
    }
    const all = this.listChatMessages(sourceId, input.tenantId, 500);
    if (all.length === 0) {
      throw new Error('Cannot fork an empty conversation');
    }
    const slice =
      typeof input.upToMessageId === 'number' && Number.isFinite(input.upToMessageId)
        ? all.filter((m) => m.id <= input.upToMessageId!)
        : all;
    if (slice.length === 0) {
      throw new Error(`Message #${input.upToMessageId} was not found in thread '${sourceId}'`);
    }

    const newThreadId = `chat_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const baseTitle = (input.title?.trim() || sourceThread.title || 'New Chat').replace(/\s*\(分支\)\s*$/, '').slice(0, 48);
    const forkedTitle = `${baseTitle} (分支)`;

    for (let i = 0; i < slice.length; i += 1) {
      const m = slice[i]!;
      this.deps.stateStore.appendChatMessage({
        threadId: newThreadId,
        ...(i === 0 ? { title: forkedTitle } : {}),
        targetKind: m.targetKind,
        targetId: m.targetId,
        senderRole: m.senderRole,
        senderLabel: m.senderLabel,
        content: m.content,
        metadata: {
          ...(m.metadata ?? {}),
          forkedFromThreadId: sourceId,
          forkedFromMessageId: m.id,
        },
        tenantId: input.tenantId ?? null,
      });
    }

    const sourceMeta = this.deps.stateStore.getChatThreadMeta?.(sourceId);
    if (sourceMeta?.projectId || sourceMeta?.lastWorkspace) {
      try {
        this.deps.stateStore.upsertChatThreadMeta?.({
          threadId: newThreadId,
          title: forkedTitle,
          ...(sourceMeta.projectId ? { projectId: sourceMeta.projectId } : {}),
          ...(sourceMeta.lastWorkspace ? { lastWorkspace: sourceMeta.lastWorkspace } : {}),
          tenantId: input.tenantId ?? null,
        });
      } catch { /* non-fatal */ }
    }

    return {
      threadId: newThreadId,
      title: forkedTitle,
      copiedCount: slice.length,
      targetKind: sourceThread.targetKind,
      targetId: sourceThread.targetId,
    };
  }

  public async startChatWorkflow(input: {
    threadId?: string | null;
    workflowId: string;
    workflowName?: string;
    inputs?: Record<string, unknown>;
    version?: string;
    title?: string;
    message?: string;
    tenantId?: string;
  }): Promise<{
    threadId: string;
    run: { runId: string; workflowId: string; status: string };
    userMessage: AgentChatMessageRecord;
    assistantMessage: AgentChatMessageRecord;
  }> {
    const workflowId = String(input.workflowId ?? '').trim();
    if (!workflowId) throw new Error('workflow_id is required');
    if (!this.deps.startWorkflowRunForChat) {
      throw new PolicyViolationError('workflow_start_unavailable', 'Workflow run service is not available');
    }
    const inputs =
      input.inputs && typeof input.inputs === 'object' && !Array.isArray(input.inputs) ? input.inputs : {};
    const requestedThreadId = input.threadId?.trim() ?? '';
    let threadId: string;
    if (requestedThreadId) {
      if (this.deps.stateStore.isChatThreadDeleted?.(requestedThreadId)) {
        throw new PolicyViolationError(
          'chat_thread_deleted',
          'This conversation has been deleted and cannot receive new messages',
        );
      }
      const existing = this.deps.stateStore.getChatThread(requestedThreadId, input.tenantId);
      if (!existing) {
        throw new PolicyViolationError('unknown_chat_thread', `Chat thread '${requestedThreadId}' was not found`);
      }
      threadId = requestedThreadId;
    } else {
      threadId = `chat_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    }
    const wfLabel = input.workflowName?.trim() || workflowId;
    const text = input.message?.trim() || `启动工作流：${wfLabel}`;
    const defaultTitle = text.startsWith('{') ? `工作流：${wfLabel}` : text.slice(0, 60);
    const userMessage = this.deps.stateStore.appendChatMessage({
      threadId,
      title: input.title?.trim() || defaultTitle,
      targetKind: 'agent',
      targetId: workflowId,
      senderRole: 'user',
      senderLabel: 'You',
      content: text,
      metadata: { workflowLaunch: { workflowId, inputs } },
      tenantId: input.tenantId ?? null,
    });
    let run: { runId: string; workflowId: string; status: string };
    try {
      run = await this.deps.startWorkflowRunForChat(workflowId, {
        ...(input.version ? { version: input.version } : {}),
        inputs,
        tenantId: input.tenantId ?? null,
        chatThreadId: threadId,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.deps.stateStore.appendChatMessage({
        threadId,
        targetKind: 'agent',
        targetId: workflowId,
        senderRole: 'assistant',
        senderLabel: wfLabel,
        content: `启动工作流 **${wfLabel}** 失败：${reason}`,
        metadata: { workflowLaunchError: reason },
        tenantId: input.tenantId ?? null,
      });
      const wrapped = err instanceof Error ? err : new Error(reason);
      (wrapped as Error & { chatThreadId?: string }).chatThreadId = threadId;
      throw wrapped;
    }
    const assistantMessage = this.deps.stateStore.appendChatMessage({
      threadId,
      targetKind: 'agent',
      targetId: workflowId,
      senderRole: 'assistant',
      senderLabel: wfLabel,
      content: `已启动工作流 **${wfLabel}**（\`${run.runId}\`），当前状态 \`${run.status}\`。运行进度见下方卡片，可在卡片中直接处理审批门。`,
      metadata: {
        linkedWorkflows: [{ runId: run.runId, workflowId: run.workflowId, status: run.status }],
      },
      tenantId: input.tenantId ?? null,
    });
    return { threadId, run, userMessage, assistantMessage };
  }

  private async collectLinkedWorkflowsForRun(sourceRunId: string, tenantId?: string): Promise<Array<{
    runId: string;
    workflowId: string;
    status: string;
    awaitingApprovalStage?: string | null;
    approvalContext?: Record<string, unknown> | null;
    summary?: string | null;
  }>> {
    const out: Array<{
      runId: string;
      workflowId: string;
      status: string;
      awaitingApprovalStage?: string | null;
      approvalContext?: Record<string, unknown> | null;
      summary?: string | null;
    }> = [];
    const seen = new Set<string>();
    if (!this.deps.getWorkflowRunSummaryForAgent || !sourceRunId) return out;
    try {
      const evs = this.deps.stateStore.getEvents(sourceRunId, 200);
      for (const ev of evs) {
        if (ev.eventType !== 'workflow_invoked') continue;
        const wfRunId = typeof ev.payload['workflowRunId'] === 'string' ? ev.payload['workflowRunId'] : '';
        if (!wfRunId || seen.has(wfRunId)) continue;
        seen.add(wfRunId);
        const live = await this.deps.getWorkflowRunSummaryForAgent({ runId: wfRunId, tenantId });
        if (live.ok && live.run_id) {
          out.push({
            runId: live.run_id,
            workflowId: live.workflow_id ?? String(ev.payload['workflowId'] ?? ''),
            status: live.status ?? String(ev.payload['status'] ?? 'running'),
            awaitingApprovalStage: live.awaiting_approval_stage ?? null,
            approvalContext: live.approval_context ?? null,
          });
        }
      }
    } catch { /* best-effort */ }
    return out;
  }

  public async sendChatMessage(input: {
    threadId?: string | null;
    title?: string | null;
    targetKind: ChatTargetKind;
    targetId?: string;
    teamIds?: string[];
    message: string;
    attachments?: RawChatInputAttachment[];
    rubric?: string[];
    judgeAgentId?: string | null;
    judgeRoleId?: string | null;
    targetNode?: string | null;
    workspace?: string;
    allowRuntimeDelegation?: boolean;
    subagentPolicy?: SubagentPolicy;
    reasoningMode?: ReasoningMode;
    tenantId?: string;
  }): Promise<{
    threadId: string;
    userMessage: AgentChatMessageRecord;
    assistantMessage: AgentChatMessageRecord;
    task?: ScheduledTaskView;
    teamRun?: AgentTeamRunRecord;
    child_runs?: Array<{
      run_id: string;
      role: string;
      agent_id: string | null;
      status: string;
      summary: string | null;
    }>;
  }> {
    const preparedAttachments = await prepareChatInputAttachments(input.attachments);
    const rawMessage = String(input.message ?? '').trim();
    const message = rawMessage || (preparedAttachments.metadataItems.length > 0 ? '请查看并分析我附加的内容。' : '');
    if (!message) throw new Error('Message content is required');
    const threadId =
      input.threadId?.trim() || `chat_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    if (input.threadId && this.deps.stateStore.isChatThreadDeleted?.(threadId)) {
      throw new PolicyViolationError('chat_thread_deleted', 'This conversation has been deleted and cannot receive new messages');
    }

    const targetId =
      input.targetKind === 'arena'
        ? (input.teamIds ?? []).join(',')
        : String(input.targetId ?? '').trim();
    if (!targetId) {
      throw new Error(
        input.targetKind === 'arena'
          ? 'Select at least 2 teams for an Arena competition'
          : 'targetId is required',
      );
    }

    const resolvedAgent = input.targetKind === 'agent' ? this.deps.resolveAgentTarget(targetId) : undefined;
    if (resolvedAgent?.chatExposure === 'subagent') {
      throw new PolicyViolationError(
        'agent_is_subagent_only',
        'This Agent is configured as a subagent and can only be invoked by Teams, Workflows, or delegation',
      );
    }

    const priorContext = this.buildConversationContext(threadId, input.tenantId);

    if (input.workspace) {
      try { this.deps.stateStore.touchChatThreadLastWorkspace?.(threadId, input.workspace, input.tenantId); } catch { /* non-fatal */ }
    }
    const userMessage = this.deps.stateStore.appendChatMessage({
      threadId,
      title: input.title ?? message.slice(0, 60),
      targetKind: input.targetKind,
      targetId,
      senderRole: 'user',
      senderLabel: 'You',
      content: message,
      ...(preparedAttachments.metadataItems.length > 0
        ? { metadata: { inputAttachments: preparedAttachments.metadataItems } }
        : {}),
      tenantId: input.tenantId ?? null,
    });

    const enrichedMessage = preparedAttachments.promptSection
      ? `${message}\n\n${preparedAttachments.promptSection}`
      : message;
    let contextualPrompt = priorContext
      ? `${priorContext}\n\n## Current Request\n${enrichedMessage}`
      : enrichedMessage;

    if (input.targetKind === 'agent') {
      const resolved = resolvedAgent ?? this.deps.resolveAgentTarget(targetId);
      const speaker = this.resolveSpeakerMeta(resolved, targetId);
      const effectivePolicy: SubagentPolicy = input.subagentPolicy ?? resolved.subagentPolicy ?? 'auto_review';
      const reviewIntent = effectivePolicy === 'auto_review' && detectReviewVerificationIntent(message);
      const assistantAllowDelegation =
        resolved.delegationEnabled !== false &&
        (reviewIntent || (resolved.allowedSubagents === undefined || resolved.allowedSubagents.length > 0));
      if (reviewIntent && assistantAllowDelegation) {
        contextualPrompt = `${contextualPrompt}\n\n## Delegation Directive (Auto-Review Mode)\n本请求属于代码检查/方案审查类任务。请优先通过 delegate_subtask 将审查与核查工作拆分给 1–3 个只读子代理并行执行（代码改动与文件审查优先 agent_id="builtin:coding/reviewer"；只读定位与影响面核查可用 agent_id="builtin:coding/scout"；特定方案校验可用 agent_spec 绑定只读 Role 并给出针对性 persona_overlay）。汇总子代理真实发现后再给出最终结论。`;
      }
      const { task } = await this.dispatchAndAwaitMember({
        roleId: resolved.roleId,
        agentId: resolved.agentId ?? null,
        targetNode: input.targetNode,
        prompt: contextualPrompt,
        workspace: input.workspace,
        ...(preparedAttachments.inlineImages.length > 0 ? { inlineImages: preparedAttachments.inlineImages } : {}),
        ...(input.reasoningMode ? { reasoningMode: input.reasoningMode } : {}),
        traceId: `tr_chat_${randomUUID().slice(0, 12)}`,
        tenantId: input.tenantId ?? null,
        chatThreadId: threadId,
        allowRuntimeDelegation:
          resolved.chatExposure === 'assistant'
            ? assistantAllowDelegation
            : input.allowRuntimeDelegation === true,
        ...(resolved.chatExposure === 'assistant' ? { subagentPolicy: effectivePolicy } : {}),
        ...(resolved.chatExposure === 'assistant' ? { delegationTargetMode: 'subagents_only' as const } : {}),
        ...(resolved.allowedSubagents !== undefined && resolved.chatExposure === 'assistant'
          ? { delegationAllowedSubagents: [...resolved.allowedSubagents] }
          : {}),
      });
      if (!TERMINAL_TASK_STATUSES.has(task.status as never)) {
        const pendingAssistantMessage = this.deps.stateStore.appendChatMessage({
          threadId,
          targetKind: 'agent',
          targetId,
          senderRole: 'assistant',
          senderLabel: speaker.senderLabel,
          content: `Task ${task.run_id} is still running in the background; the final result will appear here automatically when it finishes.`,
          metadata: {
            ...speaker.meta,
            taskRunId: task.run_id,
            status: task.status,
            pendingTaskCompletion: true,
          },
          tenantId: input.tenantId ?? null,
        });
        return {
          threadId,
          userMessage,
          assistantMessage: enrichChatMessageWithFiles(this.deps.stateStore, pendingAssistantMessage),
          task,
          child_runs: [],
        };
      }

      let replyText = extractSummaryFromTask(task);
      if (task.status === 'succeeded' && resolved.memoryNamespace) {
        this.consolidateAgentMemory({
          memoryNamespace: resolved.memoryNamespace,
          taskRunId: task.run_id,
          prompt: message,
          replySummary: replyText,
          result: task.result ?? null,
          tenantId: input.tenantId ?? null,
        });
      }

      // P40.2: Collect workflows invoked via local `invoke_workflow` tool OR execute
      // Hub-validated `invoke_workflow_request` returned from a remote federated worker.
      const linkedWorkflows = await this.collectLinkedWorkflowsForRun(task.run_id, input.tenantId);
      const seenWfRunIds = new Set<string>(linkedWorkflows.map((w) => w.runId));
      if (
        task.status === 'succeeded' &&
        resolved.agentId &&
        resolved.allowedWorkflows &&
        resolved.allowedWorkflows.length > 0 &&
        this.deps.invokeWorkflowForAgent &&
        task.result &&
        typeof task.result === 'object'
      ) {
        const rawReq = (task.result as Record<string, unknown>)['invoke_workflow_request'];
        if (rawReq && typeof rawReq === 'object' && !Array.isArray(rawReq)) {
          const reqObj = rawReq as Record<string, unknown>;
          const wfId = typeof reqObj['workflow_id'] === 'string' ? reqObj['workflow_id'].trim() : '';
          if (wfId) {
            const wfInputs =
              reqObj['inputs'] && typeof reqObj['inputs'] === 'object' && !Array.isArray(reqObj['inputs'])
                ? (reqObj['inputs'] as Record<string, unknown>)
                : {};
            const waitSec = typeof reqObj['wait_seconds'] === 'number' ? reqObj['wait_seconds'] : 25;
            const invRes = await this.deps.invokeWorkflowForAgent({
              agentId: resolved.agentId,
              workflowId: wfId,
              inputs: wfInputs,
              waitSeconds: waitSec,
              auditContext: {
                initiator: 'web_api',
                initiatorId: 'dashboard-command-center',
                parentRunId: task.run_id,
                chatThreadId: threadId,
                tenantId: input.tenantId ?? null,
                ...(input.tenantId ? {} : { platformOperator: true }),
              },
            });
            if (invRes.ok && invRes.run_id && !seenWfRunIds.has(invRes.run_id)) {
              seenWfRunIds.add(invRes.run_id);
              linkedWorkflows.push({
                runId: invRes.run_id,
                workflowId: invRes.workflow_id ?? wfId,
                status: invRes.status ?? 'running',
                awaitingApprovalStage: invRes.awaiting_approval_stage ?? null,
                approvalContext: invRes.approval_context ?? null,
                summary: invRes.summary ?? null,
              });
              if (invRes.status === 'awaiting_approval') {
                replyText += `\n\n⏸ Workflow \`${invRes.workflow_id ?? wfId}\` (\`${invRes.run_id}\`) is awaiting approval at stage \`${invRes.awaiting_approval_stage ?? 'approval'}\`.`;
              } else {
                replyText += `\n\n▶ Workflow \`${invRes.workflow_id ?? wfId}\` (\`${invRes.run_id}\`) status: \`${invRes.status}\`.`;
              }
            }
          }
        }
      }

      const childRecords = typeof this.deps.stateStore.listChildTasks === 'function' ? this.deps.stateStore.listChildTasks(task.run_id) : [];
      const childRuns = childRecords.map((c) => {
        let agentId: string | null = null;
        try {
          const parsed = JSON.parse(c.requestJson) as Record<string, unknown>;
          if (typeof parsed['agent_id'] === 'string') agentId = parsed['agent_id'];
        } catch { /* ignore malformed request json */ }
        return {
          run_id: c.runId,
          role: c.role,
          agent_id: agentId,
          status: c.status,
          summary: c.summary ?? null,
        };
      });
      const opsConsultItems: Array<{ childRunId: string; status: string; summary: string; question: string }> = [];
      try {
        let afterId = 0;
        for (let page = 0; page < 20; page++) {
          const batch = this.deps.stateStore.getEvents(task.run_id, 500, afterId);
          for (const ev of batch) {
            if (ev.eventType !== OPS_CONSULT_EVENT) continue;
            const childRunId = typeof ev.payload['childRunId'] === 'string' ? ev.payload['childRunId'] : '';
            const summary = typeof ev.payload['summary'] === 'string' ? ev.payload['summary'] : '';
            if (!childRunId || !summary) continue;
            opsConsultItems.push({
              childRunId,
              status: typeof ev.payload['status'] === 'string' ? ev.payload['status'] : 'succeeded',
              summary,
              question: typeof ev.payload['question'] === 'string' ? ev.payload['question'] : message,
            });
          }
          if (batch.length < 500) break;
          afterId = batch[batch.length - 1]!.id;
        }
      } catch { /* best-effort ops consult lookup */ }
      const generalSummaryBeforeHandoff = replyText;
      if (opsConsultItems.length > 0) {
        replyText = /[\u3400-\u9fff]/.test(input.message)
          ? '已请运维管家协助处理，运维管家的回复如下：'
          : 'I consulted the Ops Specialist. Here is their response:';
      }

      const assistantMessage = this.deps.stateStore.appendChatMessage({
        threadId,
        targetKind: 'agent',
        targetId,
        senderRole: 'assistant',
        senderLabel: speaker.senderLabel,
        content: replyText,
        metadata: {
          ...speaker.meta,
          taskRunId: task.run_id,
          status: task.status,
          result: task.result ?? null,
          ...(input.reasoningMode ? { reasoningMode: input.reasoningMode } : {}),
          ...(linkedWorkflows.length > 0 ? { linkedWorkflows } : {}),
          childRuns,
          ...(opsConsultItems.length > 0 ? { opsConsulted: true } : {}),
          ...(opsConsultItems.length > 0 && generalSummaryBeforeHandoff !== replyText
            ? { generalSummary: generalSummaryBeforeHandoff }
            : {}),
        },
        tenantId: input.tenantId ?? null,
      });
      const opsTargetMeta = this.resolveSpeakerMeta(
        this.deps.resolveAgentTarget(OPS_ASSISTANT_AGENT_ID),
        OPS_ASSISTANT_AGENT_ID,
      );
      for (const item of opsConsultItems) {
        const childWfLinks = await this.collectLinkedWorkflowsForRun(item.childRunId, input.tenantId);
        this.deps.stateStore.appendChatMessage({
          threadId,
          targetKind: 'agent',
          targetId: OPS_ASSISTANT_AGENT_ID,
          senderRole: 'assistant',
          senderLabel: opsTargetMeta.senderLabel,
          content: item.summary,
          metadata: {
            ...opsTargetMeta.meta,
            taskRunId: item.childRunId,
            status: item.status,
            opsConsultedBy: resolved.agentId ?? targetId,
            ...(childWfLinks.length > 0 ? { linkedWorkflows: childWfLinks } : {}),
          },
          tenantId: input.tenantId ?? null,
        });
        try {
          this.consolidateAgentMemory({
            memoryNamespace: 'ops_assistant',
            taskRunId: item.childRunId,
            prompt: item.question,
            replySummary: item.summary,
            tenantId: input.tenantId ?? null,
          });
        } catch { /* memory writeback is best-effort */ }
      }
      try {
        this.deps.subagentProposalCallbacks?.onParentTurnCompleted(task.run_id, replyText, assistantMessage.id);
      } catch { /* proposal card linkage is non-fatal to chat send */ }
      return {
        threadId,
        userMessage,
        assistantMessage: enrichChatMessageWithFiles(this.deps.stateStore, assistantMessage),
        task,
        child_runs: childRuns,
      };
    }

    if (input.targetKind === 'team') {
      const teamRun = await this.runTeamTask(targetId, {
        prompt: contextualPrompt,
        threadId,
        workspace: input.workspace,
        targetNode: input.targetNode,
        tenantId: input.tenantId,
      });
      const outcome = teamRun.results[targetId];
      const assistantMessage = this.deps.stateStore.appendChatMessage({
        threadId,
        targetKind: 'team',
        targetId,
        senderRole: 'assistant',
        senderLabel: outcome?.teamName ?? targetId,
        content: outcome?.finalSummary ?? `Team run ${teamRun.teamRunId} (${teamRun.status})`,
        metadata: {
          teamRunId: teamRun.teamRunId,
          status: teamRun.status,
          teamOutcome: outcome ?? null,
        },
        tenantId: input.tenantId ?? null,
      });
      return { threadId, userMessage, assistantMessage, teamRun };
    }

    // Arena mode
    const teamIds = input.teamIds && input.teamIds.length >= 2
      ? input.teamIds
      : targetId.split(',').map((s) => s.trim()).filter(Boolean);
    const teamRun = await this.runTeamArena({
      teamIds,
      prompt: contextualPrompt,
      rubric: input.rubric,
      judgeAgentId: input.judgeAgentId,
      judgeRoleId: input.judgeRoleId,
      threadId,
      workspace: input.workspace,
      targetNode: input.targetNode,
      tenantId: input.tenantId,
    });
    const verdict = teamRun.judgeVerdict;
    const content = verdict
      ? `🏆 Winner: ${verdict.winnerTeamName ?? verdict.winnerTeamId}\n${verdict.rationale}`
      : `Arena run ${teamRun.teamRunId} completed (${teamRun.status}).`;
    const assistantMessage = this.deps.stateStore.appendChatMessage({
      threadId,
      targetKind: 'arena',
      targetId: teamIds.join(','),
      senderRole: 'assistant',
      senderLabel: 'Multi-Team Arena',
      content,
      metadata: {
        teamRunId: teamRun.teamRunId,
        mode: 'arena',
        status: teamRun.status,
        results: teamRun.results,
        judgeVerdict: teamRun.judgeVerdict,
      },
      tenantId: input.tenantId ?? null,
    });
    return { threadId, userMessage, assistantMessage, teamRun };
  }
}
