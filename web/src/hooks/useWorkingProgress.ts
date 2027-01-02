import { useEffect, useMemo, useState } from 'preact/hooks';
import { api, type ChatMessageItem, type ChatThreadSummary } from '../lib/api';
import { extractToolProgressFromEvents, type ToolProgressInfo } from '../lib/chat-workflow-launch';
import { normalizeChatMessages } from '../lib/domain-normalizers';
import type { Lang } from '../lib/i18n';
import type { LiveTokenUsageView } from '../lib/token-cost';

export interface WorkingProgressSnapshot {
  info: ToolProgressInfo;
  actor?: string;
  runId?: string;
  nodeId?: string;
  taskStatus?: string;
  /** P58.1b: Live incremental assistant text streamed over SSE (`event: text_delta`). */
  streamedText?: string;
  /** P58.1b: Live rolling token count & estimated USD cost streamed over SSE. */
  liveUsage?: LiveTokenUsageView;
}

export interface UseWorkingProgressParams {
  sending: boolean;
  lang: Lang;
  activeThreadId: string | null;
  activeThreadIdRef: { current: string | null };
  workingThreadRef: { current: string | null };
  threadsRef: { current: ChatThreadSummary[] };
  messages: ChatMessageItem[];
  setMessages: (next: ChatMessageItem[] | ((prev: ChatMessageItem[]) => ChatMessageItem[])) => void;
  setHasEarlierMessages: (next: boolean) => void;
  setNextBeforeId: (next: number | null) => void;
}

/**
 * Polls live active-task tool events while a chat message is in-flight,
 * and polls pendingTaskCompletion background messages until reconciled.
 */
export function useWorkingProgress({
  sending,
  lang,
  activeThreadId,
  activeThreadIdRef,
  workingThreadRef,
  threadsRef,
  messages,
  setMessages,
  setHasEarlierMessages,
  setNextBeforeId,
}: UseWorkingProgressParams) {
  const [workingProgress, setWorkingProgress] = useState<WorkingProgressSnapshot | null>(null);
  const [streamedText, setStreamedText] = useState<string>('');
  const [liveUsage, setLiveUsage] = useState<LiveTokenUsageView | null>(null);

  const activeStreamRunId = sending ? (workingProgress?.runId ?? null) : null;

  useEffect(() => {
    if (!activeStreamRunId || typeof EventSource === 'undefined') {
      setStreamedText('');
      setLiveUsage(null);
      return;
    }
    setStreamedText('');
    setLiveUsage(null);
    let closed = false;
    const es = new EventSource(`/api/tasks/${encodeURIComponent(activeStreamRunId)}/stream`);
    const onDelta = (ev: MessageEvent) => {
      if (closed) return;
      try {
        const parsed = JSON.parse(String(ev.data ?? '{}')) as {
          text?: string;
          reset?: boolean;
          estimatedOutputTokens?: number;
          usage?: LiveTokenUsageView | null;
        };
        const piece = typeof parsed.text === 'string' ? parsed.text : '';
        if (parsed.reset) {
          setStreamedText(piece);
        } else if (piece) {
          setStreamedText((prev) => (prev.length >= 65536 ? prev : prev + piece));
        }
        if (parsed.usage === null) {
          setLiveUsage(
            typeof parsed.estimatedOutputTokens === 'number' && parsed.estimatedOutputTokens > 0
              ? { estimatedOutputTokens: parsed.estimatedOutputTokens }
              : null,
          );
        } else if (parsed.reset || parsed.usage || typeof parsed.estimatedOutputTokens === 'number') {
          setLiveUsage((prev) => {
            const next: LiveTokenUsageView = {
              ...(prev ?? {}),
              ...(parsed.usage ?? {}),
            };
            if (typeof parsed.estimatedOutputTokens === 'number') {
              next.estimatedOutputTokens = parsed.estimatedOutputTokens;
            } else if (parsed.reset) {
              next.estimatedOutputTokens = 0;
            }
            return next;
          });
        }
      } catch {
        // ignore malformed chunk
      }
    };
    es.addEventListener('text_delta', onDelta as EventListener);
    return () => {
      closed = true;
      es.removeEventListener('text_delta', onDelta as EventListener);
      es.close();
    };
  }, [activeStreamRunId]);

  useEffect(() => {
    if (!sending) {
      setWorkingProgress(null);
      return;
    }
    let cancelled = false;
    const tick = async () => {
      try {
        const nextThreads = threadsRef.current;
        const tid = workingThreadRef.current ?? activeThreadIdRef.current;
        if (!tid) return;
        const boundSession = nextThreads.find((t) => t.threadId === tid)?.sessionId;
        const tkRes = await api.getTasks({ limit: 200 });
        if (cancelled) return;
        const activeTasks = (tkRes.tasks ?? []).filter((tk) => {
          if (tk.status !== 'running' && tk.status !== 'preparing' && tk.status !== 'queued') return false;
          const ac = (tk.audit_context ?? {}) as Record<string, unknown>;
          const taskSession = (tk as unknown as Record<string, unknown>)['session_id'];
          return ac['chatThreadId'] === tid || (Boolean(boundSession) && taskSession === boundSession);
        });
        if (activeTasks.length === 0) return;
        const opsChild = activeTasks.find((t) => t.agent_id === 'ops-assistant');
        const targetTask = opsChild ?? activeTasks.find((t) => t.status === 'running') ?? activeTasks[activeTasks.length - 1]!;
        const evRes = await api.getTaskEvents(targetTask.run_id, 300);
        if (cancelled) return;
        setWorkingProgress({
          info: extractToolProgressFromEvents(evRes.events ?? []),
          runId: targetTask.run_id,
          ...(targetTask.node_id ? { nodeId: targetTask.node_id } : {}),
          ...(targetTask.status ? { taskStatus: targetTask.status } : {}),
          ...(opsChild ? { actor: lang === 'zh' ? '运维管家' : 'Ops Specialist' } : {}),
        });
      } catch { /* best-effort live progress */ }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 2500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [sending, lang, activeThreadIdRef, threadsRef, workingThreadRef]);

  const hasPendingTaskCompletion = useMemo(
    () => messages.some((m) => m.metadata?.pendingTaskCompletion === true),
    [messages],
  );

  useEffect(() => {
    if (!activeThreadId || !hasPendingTaskCompletion) return;
    let cancelled = false;
    const tid = activeThreadId;
    const timer = window.setInterval(async () => {
      try {
        const res = await api.getChatMessages(tid, { limit: 200 });
        if (cancelled || activeThreadIdRef.current !== tid) return;
        if (res.messages) {
          setMessages(normalizeChatMessages(res.messages));
          if (res.hasMore !== undefined) {
            setHasEarlierMessages(Boolean(res.hasMore));
            setNextBeforeId(res.nextBeforeId ?? null);
          }
        }
      } catch { /* best-effort poll */ }
    }, 3000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [activeThreadId, activeThreadIdRef, hasPendingTaskCompletion, setHasEarlierMessages, setMessages, setNextBeforeId]);

  const mergedWorkingProgress = useMemo<WorkingProgressSnapshot | null>(() => {
    if (!workingProgress) return null;
    if (!streamedText && !liveUsage) return workingProgress;
    return {
      ...workingProgress,
      ...(streamedText ? { streamedText } : {}),
      ...(liveUsage ? { liveUsage } : {}),
    };
  }, [workingProgress, streamedText, liveUsage]);

  return {
    workingProgress: mergedWorkingProgress,
    setWorkingProgress,
  };
}
