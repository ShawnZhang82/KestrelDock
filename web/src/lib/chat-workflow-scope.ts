export interface ChatScopedWorkflowRunLike {
  chatThreadId?: string | null;
}

/**
 * Scope workflow cards on the chat stage strictly to the active conversation thread.
 * A new or empty chat (no activeThreadId) never renders global recent workflow runs.
 */
export function filterWorkflowRunsForChatStage<T extends ChatScopedWorkflowRunLike>(
  runs: readonly T[] | null | undefined,
  activeThreadId: string | null | undefined,
): T[] {
  if (!Array.isArray(runs)) return [];
  if (typeof activeThreadId !== 'string' || !activeThreadId.trim()) return [];
  return runs.filter((run) => run && run.chatThreadId === activeThreadId);
}
