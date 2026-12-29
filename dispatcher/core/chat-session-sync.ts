import { createHash } from 'node:crypto';
import type { StateStore } from './state-store.js';
import type { SessionDeletionService, SessionDeletionMode } from './session-deletion-service.js';
import { TERMINAL_TASK_STATUSES } from './types.js';
import { redactSensitiveText } from './secret-hygiene.js';

export type ChatThreadDeleteMode = 'chat_only' | SessionDeletionMode;

export type ChatSyncErrorCode =
  | 'chat_thread_not_found'
  | 'session_has_blockers'
  | 'session_not_found';

export class ChatSyncError extends Error {
  constructor(
    public readonly code: ChatSyncErrorCode,
    message: string,
    public readonly status: number,
    public readonly preview?: unknown,
  ) {
    super(redactSensitiveText(message));
    this.name = 'ChatSyncError';
  }
}

export function deriveChatBoundSessionId(threadId: string): string {
  return 'cht_' + createHash('sha256').update(threadId).digest('hex').slice(0, 24);
}

export interface ChatSessionSyncDeps {
  stateStore: StateStore;
  createDeletionService: () => SessionDeletionService;
  cancelTask?: (runId: string) => Promise<unknown> | unknown;
  cancelWorkflowRun?: (runId: string) => Promise<unknown> | unknown;
  cancelGroupTurnByThread?: (threadId: string, tenantId?: string) => boolean;
  localNodeId: string;
}

export class ChatSessionSyncService {
  constructor(private readonly deps: ChatSessionSyncDeps) {}

  private get store(): StateStore {
    return this.deps.stateStore;
  }

  public getLinkedThreadIdForSession(sessionId: string): string | null {
    return this.store.getChatThreadMetaBySessionId(sessionId)?.threadId ?? null;
  }

  public ensureBoundSession(threadId: string, tenantId?: string): string | null {
    const meta = this.store.getChatThreadMeta(threadId);
    if (meta?.deletedAt) return null;
    const thread = this.store.getChatThread(threadId, tenantId);
    if (!thread) return null;

    const sessionId = meta?.sessionId || deriveChatBoundSessionId(threadId);
    const effectiveTenant = meta?.tenantId ?? tenantId ?? null;
    const projectId = thread.projectId ?? null;
    const workMode: 'session' | 'project' = projectId ? 'project' : 'session';
    const title = (thread.title || threadId).slice(0, 160);
    const archived = Boolean(thread.archived);

    const existing = this.store.getSession(sessionId);
    if (!existing) {
      this.store.createSession({
        sessionId,
        title,
        workMode,
        projectId,
        clientId: 'web_chat',
        tenantId: effectiveTenant,
        defaultNodeId: this.deps.localNodeId,
        tags: ['chat_thread'],
      });
      if (archived) this.store.updateSession(sessionId, { archived: true }, effectiveTenant ?? undefined);
    } else {
      this.store.updateSession(
        sessionId,
        { title, archived, projectId, workMode },
        effectiveTenant ?? undefined,
      );
    }

    this.store.setChatThreadSessionId(threadId, sessionId, effectiveTenant);
    this.store.rebindChatThreadTasks(threadId, sessionId);
    this.store.pruneEmptyAutoSessions();
    return sessionId;
  }

  public updateThread(
    input: { threadId: string; title?: string; archived?: boolean; projectId?: string | null },
    tenantId?: string,
  ) {
    const updated = this.store.upsertChatThreadMeta({
      threadId: input.threadId,
      ...(tenantId !== undefined ? { tenantId } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.archived !== undefined ? { archived: input.archived } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    });
    if (!updated) {
      throw new ChatSyncError('chat_thread_not_found', `Conversation '${input.threadId}' not found`, 404);
    }
    const meta = this.store.getChatThreadMeta(input.threadId);
    if (meta?.sessionId && !meta.deletedAt) {
      this.syncThreadToSession(input.threadId, tenantId);
    }
    return this.store.getChatThread(input.threadId, tenantId)!;
  }

  public syncThreadToSession(threadId: string, tenantId?: string): void {
    const meta = this.store.getChatThreadMeta(threadId);
    if (!meta || meta.deletedAt || !meta.sessionId) return;
    const thread = this.store.getChatThread(threadId, tenantId);
    if (!thread) return;
    const session = this.store.getSession(meta.sessionId);
    if (!session) {
      this.store.setChatThreadSessionId(threadId, null, meta.tenantId);
      return;
    }
    this.store.updateSession(
      meta.sessionId,
      {
        title: (thread.title || threadId).slice(0, 160),
        archived: Boolean(thread.archived),
        projectId: thread.projectId ?? null,
        workMode: thread.projectId ? 'project' : 'session',
      },
      meta.tenantId ?? undefined,
    );
  }

  public onSessionUpdated(sessionId: string, _tenantId?: string): void {
    const meta = this.store.getChatThreadMetaBySessionId(sessionId);
    if (!meta || meta.deletedAt) return;
    const session = this.store.getSession(sessionId);
    if (!session) return;
    const thread = this.store.getChatThread(meta.threadId);
    if (!thread) return;

    const patch: { title?: string; archived?: boolean; projectId?: string | null } = {};
    if (session.title && session.title !== thread.title) patch.title = session.title;
    if (Boolean(session.archived) !== Boolean(thread.archived)) patch.archived = Boolean(session.archived);
    const sessProject = session.projectId ?? null;
    if (sessProject !== (thread.projectId ?? null)) patch.projectId = sessProject;
    if (Object.keys(patch).length === 0) return;

    // Write thread meta directly via repository (NOT updateThread) to prevent recursion
    this.store.upsertChatThreadMeta({
      threadId: meta.threadId,
      ...(meta.tenantId !== null ? { tenantId: meta.tenantId } : {}),
      ...patch,
    });
  }

  public previewThreadDelete(threadId: string, tenantId?: string, mode: ChatThreadDeleteMode = 'cleanup') {
    const thread = this.store.getChatThread(threadId, tenantId);
    if (!thread) return null;
    const meta = this.store.getChatThreadMeta(threadId);
    const tasks = mode === 'chat_only' ? [] : this.store.listTasksByChatThreadId(threadId);
    const blockers: Array<{ code: string; runId?: string }> = [];
    if (mode !== 'chat_only') {
      for (const t of tasks) {
        if (!TERMINAL_TASK_STATUSES.has(t.status as never)) blockers.push({ code: 'active_task', runId: t.runId });
        if (t.approvalStatus === 'pending_approval') blockers.push({ code: 'pending_approval', runId: t.runId });
      }
      const activeWfRunIds = this.store.listWorkflowRunIdsByStatus(
        { chatThreadId: threadId },
        ['queued', 'running', 'awaiting_approval'],
      );
      for (const runId of new Set(activeWfRunIds)) {
        blockers.push({ code: 'active_workflow', runId });
      }
      const activeGroupTurn = this.store.getActiveGroupTurnForThread(threadId);
      if (activeGroupTurn && (tenantId === undefined || (activeGroupTurn.tenantId ?? null) === tenantId)) {
        blockers.push({ code: 'active_group_turn', runId: activeGroupTurn.turnId });
      }
    }
    return {
      threadId: thread.threadId,
      title: thread.title,
      mode,
      bound: Boolean(meta?.sessionId && !meta.deletedAt),
      bound_session_id: meta?.deletedAt ? null : (meta?.sessionId ?? null),
      attributable_task_count: this.store.listTasksByChatThreadId(threadId).length,
      pending_blockers_count: blockers.length,
      blockers,
      note: 'Only tasks carrying this chatThreadId are cleaned; unattributed legacy tasks without chatThreadId are never touched.',
    };
  }

  public async cancelThreadTasks(threadId: string, tenantId?: string): Promise<{ cancelled: number }> {
    const thread = this.store.getChatThread(threadId, tenantId);
    if (!thread && !this.store.isChatThreadDeleted(threadId)) {
      throw new ChatSyncError('chat_thread_not_found', `Conversation '${threadId}' not found`, 404);
    }
    const count = await this.cancelThreadTasksInternal(threadId, tenantId);
    return { cancelled: count };
  }

  private async cancelThreadTasksInternal(threadId: string, tenantId?: string): Promise<number> {
    // Cancel active group chat turn first so orchestrator stops spawning new member waves
    try {
      this.deps.cancelGroupTurnByThread?.(threadId, tenantId);
    } catch { /* best-effort group turn cancellation */ }

    // Mark running proposals failed first so in-flight orchestration does not spawn synthesis afterwards
    const runningProposals = this.store.listSubagentProposals({ threadId }).filter((p) => p.status === 'running');
    for (const p of runningProposals) {
      this.store.finishSubagentProposal(p.proposalId, 'failed', 'Cancelled by operator');
    }

    const nonTerminalWfRunIds = this.store.listWorkflowRunIdsByStatus(
      { chatThreadId: threadId },
      ['queued', 'running', 'awaiting_approval'],
    );
    for (const runId of nonTerminalWfRunIds) {
      try {
        await this.deps.cancelWorkflowRun?.(runId);
      } catch { /* best-effort workflow cancellation */ }
    }

    const tasks = this.store.listTasksByChatThreadId(threadId);
    let cancelled = 0;
    for (const t of tasks) {
      if (!TERMINAL_TASK_STATUSES.has(t.status as never)) {
        try {
          await this.deps.cancelTask?.(t.runId);
          cancelled += 1;
        } catch { /* best-effort cancellation */ }
      }
    }
    // Brief settle window so task transitions flush before preview re-check
    if (cancelled > 0) await new Promise((r) => setTimeout(r, 200));
    return cancelled;
  }

  private purgeRecords(threadId: string, tenantId: string | undefined, clearSession: boolean): void {
    this.store.deleteChatThread(threadId, tenantId);
    this.store.markChatThreadDeleted(threadId, clearSession);
    this.store.deleteSubagentProposalsByThread(threadId, tenantId);
    this.store.deleteSubagentInstancesByThread(threadId, tenantId);
  }

  public async deleteThread(input: {
    threadId: string;
    tenantId?: string;
    mode?: ChatThreadDeleteMode;
  }) {
    const mode: ChatThreadDeleteMode = input.mode ?? 'chat_only';
    const thread = this.store.getChatThread(input.threadId, input.tenantId);
    if (!thread) {
      throw new ChatSyncError('chat_thread_not_found', `Conversation '${input.threadId}' not found`, 404);
    }

    if (mode === 'chat_only') {
      await this.cancelThreadTasksInternal(input.threadId, input.tenantId);
      this.purgeRecords(input.threadId, input.tenantId, false);
      return { deleted: true, threadId: input.threadId, mode, taskCount: 0, quarantinedFileCount: 0 };
    }

    const prePreview = this.previewThreadDelete(input.threadId, input.tenantId, mode);
    if (prePreview && prePreview.blockers.length > 0) {
      throw new ChatSyncError('session_has_blockers', 'Conversation still has active or pending-approval tasks; cancel them before cleanup deletion.', 409, prePreview);
    }

    const sessionId = this.ensureBoundSession(input.threadId, input.tenantId);
    if (!sessionId) {
      throw new ChatSyncError('session_not_found', 'Could not bind execution session for cleanup', 404);
    }

    const deletionService = this.deps.createDeletionService();
    const result = await deletionService.delete(sessionId, mode, input.tenantId);
    this.purgeRecords(input.threadId, input.tenantId, true);
    return {
      deleted: true,
      threadId: input.threadId,
      mode,
      session_id: sessionId,
      taskCount: result.taskCount,
      quarantineJobId: result.quarantineJobId,
      quarantinedFileCount: result.quarantinedFileCount,
      quarantinedBytes: result.quarantinedBytes,
    };
  }

  public purgeChatRecordsOnly(threadId: string, tenantId?: string): { deleted: boolean; threadId: string } {
    const thread = this.store.getChatThread(threadId, tenantId);
    if (!thread) return { deleted: false, threadId };
    this.purgeRecords(threadId, tenantId, true);
    return { deleted: true, threadId };
  }

}
