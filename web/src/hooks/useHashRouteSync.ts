import { useEffect } from 'preact/hooks';
import type { DrawerPayload } from '../components/InspectorDrawer';
import { api, type AuthSessionState, type ChatThreadSummary } from '../lib/api';
import type { ShellWorkbenchId } from '../lib/command-actions';
import { formatHashRoute, parseHashRoute } from '../lib/hash-route';
import { persistUiMode, shouldAutoElevateUiModeForHash, type DashboardUiMode } from '../lib/ui-mode';

export interface UseHashRouteSyncParams {
  auth: AuthSessionState | null;
  workbench: ShellWorkbenchId;
  subTabs: Partial<Record<Exclude<ShellWorkbenchId, 'chat'>, string>>;
  activeThreadId: string | null;
  activeThreadIdRef: { current: string | null };
  composerMode: string;
  groupChatTeamId: string;
  selectedAgentId: string;
  threads: ChatThreadSummary[];
  archivedThreads: ChatThreadSummary[];
  pendingHashThreadRef: { current: string | null };
  pendingHashChatTargetRef: { current: { kind: 'agent' | 'group'; id: string } | null };
  drawer: DrawerPayload;
  setDrawer: (updater: DrawerPayload | ((prev: DrawerPayload) => DrawerPayload)) => void;
  setUiMode: (next: DashboardUiMode) => void;
  setWorkbench: (next: ShellWorkbenchId) => void;
  setSubTabs: (updater: (prev: Partial<Record<Exclude<ShellWorkbenchId, 'chat'>, string>>) => Partial<Record<Exclude<ShellWorkbenchId, 'chat'>, string>>) => void;
  selectThread: (threadId: string) => Promise<void>;
  openNewAgentThread: (agentId: string) => void;
  openNewGroupThread: (groupId: string) => void;
}

/**
 * Keeps URL hash synchronized with workbench/subTab/chat selection, handles
 * browser hashchange navigation & initial hash restore, and polls live
 * workflow_run snapshots while the inspector drawer is open.
 */
export function useHashRouteSync({
  auth,
  workbench,
  subTabs,
  activeThreadId,
  activeThreadIdRef,
  composerMode,
  groupChatTeamId,
  selectedAgentId,
  threads,
  archivedThreads,
  pendingHashThreadRef,
  pendingHashChatTargetRef,
  drawer,
  setDrawer,
  setUiMode,
  setWorkbench,
  setSubTabs,
  selectThread,
  openNewAgentThread,
  openNewGroupThread,
}: UseHashRouteSyncParams): void {
  // Sync workbench / subTab / activeThreadId / chatTarget with URL Hash so refresh & browser Back/Forward preserve location
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const chatTarget = workbench === 'chat' && !activeThreadId
      ? (composerMode === 'team' && groupChatTeamId
        ? { kind: 'group' as const, id: groupChatTeamId }
        : selectedAgentId
          ? { kind: 'agent' as const, id: selectedAgentId }
          : null)
      : null;
    const desired = formatHashRoute({
      workbench,
      subTab: workbench === 'chat' ? null : (subTabs[workbench] ?? null),
      threadId: workbench === 'chat' ? activeThreadId : null,
      chatTarget,
    });
    if (window.location.hash !== desired) {
      window.history.replaceState(null, '', desired);
    }
  }, [workbench, subTabs, activeThreadId, composerMode, groupChatTeamId, selectedAgentId]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onHash = () => {
      const parsed = parseHashRoute(window.location.hash);
      if (!parsed) return;
      if (shouldAutoElevateUiModeForHash(parsed)) {
        setUiMode('pro');
        persistUiMode('pro');
      }
      setWorkbench(parsed.workbench);
      if (parsed.workbench !== 'chat' && parsed.subTab) {
        setSubTabs((prev) => ({ ...prev, [parsed.workbench]: parsed.subTab! }));
      } else if (parsed.workbench === 'chat' && parsed.threadId && parsed.threadId !== activeThreadIdRef.current) {
        void selectThread(parsed.threadId);
      } else if (parsed.workbench === 'chat' && parsed.chatTarget) {
        if (parsed.chatTarget.kind === 'agent') openNewAgentThread(parsed.chatTarget.id);
        else openNewGroupThread(parsed.chatTarget.id);
      }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [threads, archivedThreads]);

  // Restore initial #/chat/<threadId> or #/chat/agent|group/<id> once authenticated
  useEffect(() => {
    if (!auth?.authenticated) return;
    const tid = pendingHashThreadRef.current;
    if (tid) {
      pendingHashThreadRef.current = null;
      void selectThread(tid);
      return;
    }
    const ct = pendingHashChatTargetRef.current;
    if (ct) {
      pendingHashChatTargetRef.current = null;
      if (ct.kind === 'agent') openNewAgentThread(ct.id);
      else openNewGroupThread(ct.id);
    }
  }, [auth?.authenticated]);

  const openWorkflowRunId = drawer?.kind === 'workflow_run' ? drawer.run.runId : null;
  useEffect(() => {
    if (!openWorkflowRunId) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const res = await api.getWorkflowRun(openWorkflowRunId);
        if (cancelled || !res.run) return;
        const nextRun = res.run;
        setDrawer((prev) =>
          prev?.kind === 'workflow_run' && prev.run.runId === openWorkflowRunId ? { ...prev, run: nextRun } : prev,
        );
      } catch { /* keep last snapshot on transient error */ }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 2000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [openWorkflowRunId, setDrawer]);
}
