import { lazy, Suspense } from 'preact/compat';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import kestreldockIconUrl from '../../assets/kestreldock-icon.svg';
import { AuthGate } from './components/AuthGate';
import { CommandPalette } from './components/CommandPalette';
import { ConversationStage } from './components/ConversationStage';
import { FleetHealthPopover } from './components/FleetHealthPopover';
import { HelpGuideMenu, OnboardingModalsHost } from './components/HelpGuideMenu';
import { type DrawerPayload, InspectorDrawer } from './components/InspectorDrawer';
import { DeleteThreadModal, ThreadProjectDialog } from './components/ThreadDialogs';
import { useOnboarding } from './hooks/useOnboarding';
import { AgentChatTree } from './features/chat/AgentChatTree';
import { AgentChatHeader } from './features/chat/AgentChatHeader';
import {
  agentTreeKey,
  buildChatTree,
  isSystemAssistantId,
  parentTreeKeyForSelection,
  selectionForThread,
  type ChatTreeSelection,
} from './lib/chat-tree-model';
import { getAgentActionPolicy } from './features/agents/agent-lifecycle';
import { isDailyChatAgent, normalizeChatMessages, resetForAgentChat, resolveAppendableThreadId, resolveThreadTargetAgent, attachChildRunsToLastAssistant, canSubmitDailyAgentChat, composerStateForThread } from './lib/domain-normalizers';
import type { ComposerMode, OmniSubmitPayload } from './features/chat/OmniComposer';
import { previewGroupMembersFromTeam } from './features/chat/group-chat-model';
import { GroupChatBar } from './features/chat/GroupChatBar';
import { useGroupChatController } from './features/chat/use-group-chat-controller';
import type { SettingsTab } from './features/settings/SettingsWorkbench';

const AgentsWorkbench = lazy(() =>
  import('./features/agents/AgentsWorkbench').then((m) => ({ default: m.AgentsWorkbench })),
);
const FleetWorkbench = lazy(() =>
  import('./features/fleet/FleetWorkbench').then((m) => ({ default: m.FleetWorkbench })),
);
const WorkWorkbench = lazy(() =>
  import('./features/work/WorkWorkbench').then((m) => ({ default: m.WorkWorkbench })),
);
const SettingsWorkbench = lazy(() =>
  import('./features/settings/SettingsWorkbench').then((m) => ({ default: m.SettingsWorkbench })),
);
const WorkflowsWorkbench = lazy(() =>
  import('./features/workflows/WorkflowsWorkbench').then((m) => ({ default: m.WorkflowsWorkbench })),
);
const CreateGroupModal = lazy(() =>
  import('./features/chat/CreateGroupModal').then((m) => ({ default: m.CreateGroupModal })),
);
const QuickAgentModal = lazy(() =>
  import('./features/chat/QuickAgentModal').then((m) => ({ default: m.QuickAgentModal })),
);
const TaskDetailModal = lazy(() =>
  import('./features/work/TaskDetailModal').then((m) => ({ default: m.TaskDetailModal })),
);
const WorkflowRunDetailModal = lazy(() =>
  import('./features/workflows/WorkflowRunDetailModal').then((m) => ({ default: m.WorkflowRunDetailModal })),
);
const ArenaRunDetailModal = lazy(() =>
  import('./components/ArenaRunDetailModal').then((m) => ({ default: m.ArenaRunDetailModal })),
);
import {
  api,
  type ChatMessageItem,
  type ChatThreadSummary,
} from './lib/api';
import {
  formatWorkingProgressDetail,
  parseWorkflowInputs,
} from './lib/chat-workflow-launch';
import { buildCommandPaletteActions, type ShellThemeMode, type ShellWorkbenchId } from './lib/command-actions';
import { detectLang, type Lang, t } from './lib/i18n';
import { parseHashRoute } from './lib/hash-route';
import {
  isProOnlyAgentsTab,
  isProOnlySettingsTab,
  isProOnlyWorkbench,
  persistUiMode,
  readInitialUiMode,
  type DashboardUiMode,
} from './lib/ui-mode';
import { WorkbenchErrorBoundary } from './components/WorkbenchErrorBoundary';
import { GlobalFeedbackHost, showToast } from './components/GlobalFeedbackHost';
import { useChatTreeActions } from './hooks/useChatTreeActions';
import { useDashboardCatalogs } from './hooks/useDashboardCatalogs';
import { useHashRouteSync } from './hooks/useHashRouteSync';
import { useSubagentProposals } from './hooks/useSubagentProposals';
import { useThreadDialogs } from './hooks/useThreadDialogs';
import { useWorkingProgress } from './hooks/useWorkingProgress';

type ThemeMode = ShellThemeMode;
type WorkbenchId = ShellWorkbenchId;

function readInitialTheme(): ThemeMode {
  try {
    const v = localStorage.getItem('kestreldock_theme');
    if (v === 'light' || v === 'dark') return v;
  } catch {
    // ignore
  }
  return 'system';
}

export function App() {
  const initialHash = useMemo(() => (typeof window !== 'undefined' ? parseHashRoute(window.location.hash) : null), []);
  const [lang, setLang] = useState<Lang>(detectLang);
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [uiMode, setUiMode] = useState<DashboardUiMode>(() => readInitialUiMode(initialHash));
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [workbench, setWorkbench] = useState<WorkbenchId>(initialHash?.workbench ?? 'chat');
  const [subTabs, setSubTabs] = useState<Partial<Record<Exclude<WorkbenchId, 'chat'>, string>>>(() =>
    initialHash && initialHash.workbench !== 'chat' && initialHash.subTab
      ? { [initialHash.workbench]: initialHash.subTab }
      : {},
  );
  const pendingHashThreadRef = useRef<string | null>(initialHash?.workbench === 'chat' ? initialHash.threadId : null);
  const pendingHashChatTargetRef = useRef<{ kind: 'agent' | 'group'; id: string } | null>(
    initialHash?.workbench === 'chat' && !initialHash.threadId && initialHash.chatTarget
      ? initialHash.chatTarget
      : null,
  );
  const [expandedTreeKeys, setExpandedTreeKeys] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('kestreldock_chat_tree_expanded');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return new Set(parsed.filter((x): x is string => typeof x === 'string'));
      }
    } catch { /* ignore */ }
    return new Set([agentTreeKey('general-assistant')]);
  });
  const [quickAgentModal, setQuickAgentModal] = useState<{ mode: 'create' | 'edit' | 'memory'; agentId?: string } | null>(null);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [openGroupMembersNonce, setOpenGroupMembersNonce] = useState(0);
  const changeUiMode = useCallback((next: DashboardUiMode, opts?: { silent?: boolean }) => {
    setUiMode(next);
    persistUiMode(next);
    if (next === 'simple') {
      setWorkbench((cur) => (isProOnlyWorkbench(cur) ? 'chat' : cur));
      setSubTabs((prev) => ({
        ...prev,
        ...(isProOnlyAgentsTab(prev.agents) ? { agents: 'assistants' } : {}),
        ...(isProOnlySettingsTab(prev.settings) ? { settings: 'models' } : {}),
      }));
      if (!opts?.silent) {
        showToast('accent', lang === 'zh' ? '已切换到简洁模式：聚焦对话、工作流与基础设置' : 'Switched to Simple Mode');
      }
    } else if (!opts?.silent) {
      showToast('accent', lang === 'zh' ? '已切换到专业模式：已展开节点运维、任务项目与系统高级设置' : 'Switched to Pro Mode');
    }
  }, [lang]);
  const navigateTo = useCallback((wb: WorkbenchId, subTab?: string | null) => {
    if (
      isProOnlyWorkbench(wb)
      || (wb === 'agents' && isProOnlyAgentsTab(subTab))
      || (wb === 'settings' && isProOnlySettingsTab(subTab))
    ) {
      setUiMode((cur) => {
        if (cur !== 'pro') persistUiMode('pro');
        return 'pro';
      });
    }
    setWorkbench(wb);
    if (wb !== 'chat' && subTab) {
      setSubTabs((prev) => (prev[wb] === subTab ? prev : { ...prev, [wb]: subTab }));
    }
  }, []);
  const [hubContextNode, setHubContextNode] = useState<{ nodeId: string | null; nonce: number }>({ nodeId: null, nonce: 0 });
  const [settingsTabRequest, setSettingsTabRequest] = useState<{ tab: SettingsTab; nonce: number; highlightCapability?: string } | undefined>(undefined);
  const [activeTeamRunId, setActiveTeamRunId] = useState<string | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [fleetPopoverOpen, setFleetPopoverOpen] = useState(false);
  const [drawer, setDrawer] = useState<DrawerPayload>(null);
  const [activeWorkflowRunDetailId, setActiveWorkflowRunDetailId] = useState<string | null>(null);
  const [activeTaskRunDetailId, setActiveTaskRunDetailId] = useState<string | null>(null);

  const [threadQuery, setThreadQuery] = useState('');
  const [showArchivedThreads, setShowArchivedThreads] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string>('');
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [hasEarlierMessages, setHasEarlierMessages] = useState(false);
  const [nextBeforeId, setNextBeforeId] = useState<number | null>(null);
  const [loadingEarlierMessages, setLoadingEarlierMessages] = useState(false);
  const activeThreadIdRef = useRef<string | null>(activeThreadId);
  activeThreadIdRef.current = activeThreadId;
  const [composerMode, setComposerMode] = useState<ComposerMode>('agent');
  const [selectedTeamId, setSelectedTeamId] = useState<string>('');
  const [arenaTeamIds, setArenaTeamIds] = useState<string[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string>('auto');
  const [sending, setSending] = useState(false);
  const workingThreadRef = useRef<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);

  const {
    auth,
    authError,
    status,
    nodes,
    agents,
    teams,
    roleGroups,
    skills,
    mcpServers,
    schedules,
    projects,
    setProjects,
    pendingWriterTasks,
    workflows,
    runs,
    pendingApprovals,
    openIncidents,
    modelReadiness,
    threads,
    setThreads,
    threadsRef,
    archivedThreads,
    loadingMoreThreads,
    sseConnected,
    sseDisconnectedBanner,
    refreshAll,
    checkSession,
    refreshThreadLists,
    loadMoreThreads,
  } = useDashboardCatalogs({
    showArchivedThreads,
    setSelectedAgentId,
    setExpandedTreeKeys,
  });

  const ob = useOnboarding(Boolean(auth?.authenticated));

  const {
    subagentProposals,
    setSubagentProposals,
    subagentBusyId,
    subagentSessionGrants,
    refreshSubagentProposals,
    refreshSubagentGrants,
    handleSubagentProposalDecision,
  } = useSubagentProposals({
    activeThreadId,
    activeThreadIdRef,
    setMessages,
    setSendError,
  });

  const { workingProgress, setWorkingProgress } = useWorkingProgress({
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
  });

  const {
    deleteThreadTarget,
    setDeleteThreadTarget,
    deleteMode,
    setDeleteMode,
    deletePreview,
    deletePreviewLoading,
    deleteError,
    setDeleteError,
    threadActionBusy,
    projectDialog,
    setProjectDialog,
    projDlgSelectedId,
    setProjDlgSelectedId,
    projDlgName,
    setProjDlgName,
    projDlgPath,
    setProjDlgPath,
    projDlgError,
    handleThreadMenuAction,
    cancelBackgroundForDelete,
    executeDeleteThread,
    submitProjectDialog,
  } = useThreadDialogs({
    lang,
    projects,
    setProjects,
    activeThreadId,
    setActiveThreadId,
    setMessages,
    setHasEarlierMessages,
    setNextBeforeId,
    setSubagentProposals,
    setSendError,
    refreshThreadLists,
  });

  const activeChatThreadSummary = [...threads, ...archivedThreads].find((t) => t.threadId === activeThreadId);
  const isGroupChatView = composerMode === 'team' || activeChatThreadSummary?.targetKind === 'team';
  const groupChatTeamId =
    (activeChatThreadSummary?.targetKind === 'team' ? activeChatThreadSummary.targetId ?? '' : '') ||
    selectedTeamId ||
    teams[0]?.id ||
    '';
  const groupChatTeamObj = teams.find((t) => t.id === groupChatTeamId) ?? null;
  const groupFallbackMembers = useMemo(
    () => previewGroupMembersFromTeam(groupChatTeamObj, (aid) => agents.find((a) => a.id === aid)?.role),
    [groupChatTeamObj, agents],
  );
  const groupChat = useGroupChatController({
    enabled: isGroupChatView && Boolean(groupChatTeamId),
    threadId: activeThreadId,
    teamId: groupChatTeamId,
    fallbackMembers: groupFallbackMembers,
    fallbackPolicy: groupChatTeamObj?.defaultGroupPolicy ?? 'smart_host',
    onLoadMessages: async (tid) => {
      const res = await api.getChatMessages(tid, { limit: 200 });
      if (activeThreadIdRef.current === tid && res.messages) {
        setMessages(normalizeChatMessages(res.messages));
        setHasEarlierMessages(Boolean(res.hasMore));
      }
    },
    onTurnSettled: async () => {
      await refreshThreadLists();
      void refreshAll();
    },
    onTeamUpdated: async () => {
      await refreshAll();
    },
  });

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme);
    try {
      if (theme === 'system') localStorage.removeItem('kestreldock_theme');
      else localStorage.setItem('kestreldock_theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    try {
      localStorage.setItem('kestreldock_lang', lang);
    } catch {
      // ignore
    }
  }, [lang]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        setCmdOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  async function loadEarlierMessages() {
    if (!activeThreadId || !nextBeforeId || loadingEarlierMessages) return;
    const tid = activeThreadId;
    setLoadingEarlierMessages(true);
    try {
      const res = await api.getChatMessages(tid, { limit: 200, beforeId: nextBeforeId });
      if (activeThreadIdRef.current !== tid) return;
      const older = normalizeChatMessages(res.messages);
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        const fresh = older.filter((m) => m.id === undefined || !seen.has(m.id));
        return [...fresh, ...prev];
      });
      setHasEarlierMessages(Boolean(res.hasMore));
      setNextBeforeId(res.nextBeforeId ?? null);
    } catch { /* keep current messages */ } finally {
      setLoadingEarlierMessages(false);
    }
  }

  const inboxCount = pendingApprovals.length + pendingWriterTasks.length;

  const onlineNodesCount = useMemo(
    () => nodes.filter((n) => n.online !== false).length,
    [nodes],
  );

  const chatAgents = useMemo(() => agents.filter(isDailyChatAgent), [agents]);

  const chatSelection = useMemo<ChatTreeSelection>(() => {
    if (composerMode === 'team' || activeChatThreadSummary?.targetKind === 'team') {
      return { kind: 'group', groupId: groupChatTeamId, threadId: activeThreadId };
    }
    if (composerMode === 'arena' || activeChatThreadSummary?.targetKind === 'arena') {
      return { kind: 'arena', teamIds: arenaTeamIds, threadId: activeThreadId };
    }
    return {
      kind: 'agent',
      agentId: (activeChatThreadSummary?.targetKind === 'agent' ? activeChatThreadSummary.targetId : '') || selectedAgentId,
      threadId: activeThreadId,
    };
  }, [composerMode, activeChatThreadSummary, groupChatTeamId, activeThreadId, arenaTeamIds, selectedAgentId]);

  const chatTree = useMemo(
    () => buildChatTree({
      agents,
      teams,
      threads: showArchivedThreads ? archivedThreads : threads,
      showArchived: showArchivedThreads,
      query: threadQuery,
      uiMode,
      localNodeOnly: nodes.length <= 1,
    }),
    [agents, teams, threads, archivedThreads, showArchivedThreads, threadQuery, uiMode, nodes.length],
  );

  const {
    toggleTreeExpand,
    ensureTreeExpanded,
    openNewAgentThread,
    openAgentNode,
    openNewGroupThread,
    openGroupNode,
    handleAgentNodeMenuAction,
    handleGroupNodeMenuAction,
  } = useChatTreeActions({
    lang,
    agents,
    teams,
    threads,
    composerMode,
    selectedAgentId,
    groupChatTeamId,
    activeThreadId,
    activeThreadIdRef,
    setExpandedTreeKeys,
    setWorkbench,
    setComposerMode,
    setSelectedAgentId,
    setSelectedTeamId,
    setActiveThreadId,
    setMessages,
    setHasEarlierMessages,
    setNextBeforeId,
    setSendError,
    setQuickAgentModal,
    setOpenGroupMembersNonce,
    selectThread,
    refreshAll,
  });

  useHashRouteSync({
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
  });

  const handleDistillActiveThread = useCallback(async () => {
    if (!activeThreadId || messages.length === 0) return;
    const res = await api.distillThreadToWorkflow(activeThreadId, { save_draft: true });
    if (res.savedDraft?.saved) {
      showToast(
        'ok',
        lang === 'zh'
          ? `已提炼并保存工作流草稿：${res.workflowId}@${res.savedDraft.version}（${res.extractedStepCount} 阶段）`
          : `Distilled workflow draft: ${res.workflowId}@${res.savedDraft.version} (${res.extractedStepCount} stages)`,
      );
    } else {
      const errDetail = res.savedDraft?.error ? `：${res.savedDraft.error}` : '';
      showToast(
        'err',
        lang === 'zh'
          ? `工作流草稿保存失败（${res.workflowId}）${errDetail}`
          : `Failed to save distilled workflow (${res.workflowId})${errDetail}`,
      );
    }
    void refreshAll();
  }, [activeThreadId, lang, messages.length, refreshAll]);

  const handleCaptureActiveEvalCase = useCallback(async () => {
    if (!activeThreadId || messages.length === 0) return;
    const res = await api.captureThreadToEval('golden-default', {
      thread_id: activeThreadId,
      suite_name: 'Default Golden Suite',
      title: activeChatThreadSummary?.title || undefined,
    });
    const caseId = String(res.capturedCase?.['caseId'] ?? '');
    showToast(
      'ok',
      lang === 'zh'
        ? `已录制 Golden Eval 用例：${caseId || activeThreadId}（套件 golden-default）`
        : `Captured Golden Eval case: ${caseId || activeThreadId} (suite golden-default)`,
    );
  }, [activeChatThreadSummary?.title, activeThreadId, lang, messages.length]);

  async function selectThread(threadId: string) {
    setWorkbench('chat');
    setActiveThreadId(threadId);
    activeThreadIdRef.current = threadId;
    void refreshSubagentProposals(threadId);
    const foundThread = [...threads, ...archivedThreads].find((thread) => thread.threadId === threadId);
    const composerTarget = composerStateForThread(foundThread);
    setComposerMode(composerTarget.mode);
    setSelectedTeamId(composerTarget.teamId);
    setArenaTeamIds(composerTarget.arenaTeamIds);
    const targetAgent = resolveThreadTargetAgent(foundThread);
    if (composerTarget.mode === 'agent' && targetAgent && chatAgents.some((agent) => agent.id === targetAgent)) setSelectedAgentId(targetAgent);
    if (foundThread) {
      ensureTreeExpanded(parentTreeKeyForSelection(selectionForThread(foundThread)));
    }
    setSendError(null);
    try {
      const res = await api.getChatMessages(threadId, { limit: 200 });
      if (activeThreadIdRef.current === threadId) {
        setMessages(normalizeChatMessages(res.messages));
        setHasEarlierMessages(Boolean(res.hasMore));
        setNextBeforeId(res.nextBeforeId ?? null);
      }
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to load messages');
    }
  }

  async function handleCancelSending() {
    if (groupChat.isRunning) {
      await groupChat.cancelActiveTurn();
      showToast('accent', lang === 'zh' ? '已请求停止当前群聊轮次' : 'Group turn cancellation requested');
      return;
    }
    const tid = workingThreadRef.current ?? activeThreadIdRef.current;
    setSending(false);
    setWorkingProgress(null);
    if (!tid) return;
    try {
      const res = await api.cancelChatThreadTasks(tid);
      showToast(
        'accent',
        lang === 'zh'
          ? `已请求停止当前对话任务（已取消 ${res.cancelled ?? 0} 个运行中任务）`
          : `Stop requested (${res.cancelled ?? 0} active tasks cancelled)`,
      );
      const reloaded = await api.getChatMessages(tid, { limit: 200 }).catch(() => null);
      if (activeThreadIdRef.current === tid && reloaded?.messages) {
        setMessages(normalizeChatMessages(reloaded.messages));
      }
      void refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : String(err));
    }
  }

  async function inspectRunById(runId: string) {
    const cached = runs.find((r) => r.runId === runId);
    if (cached) {
      setDrawer({ kind: 'workflow_run', run: cached });
      return;
    }
    if (!runId.startsWith('run_')) {
      try {
        const res = await api.getWorkflowRun(runId);
        if (res.run) {
          setDrawer({ kind: 'workflow_run', run: res.run });
          return;
        }
      } catch {
        // fall through to task run lookup
      }
    }
    try {
      const t = await api.getTaskDetail(runId);
      if (t.task) {
        setActiveTaskRunDetailId(runId);
        return;
      }
    } catch {
      // fall through to workflow run fallback
    }
    try {
      const res = await api.getWorkflowRun(runId);
      if (res.run) {
        setDrawer({ kind: 'workflow_run', run: res.run });
        return;
      }
    } catch {
      // fall through to not found notice
    }
    setSendError(lang === 'zh' ? `未找到对应的运行记录：${runId}` : `Run record not found: ${runId}`);
  }

  async function handleOmniSubmit(payload: OmniSubmitPayload) {
    if (payload.mode === 'team') {
      const teamId = (payload.teamId || groupChatTeamId || '').trim();
      if (!teamId) {
        setSendError(lang === 'zh' ? '请先选择一个团队模板作为群聊基础' : 'Select a team template first');
        return;
      }
      const appendableTid = resolveAppendableThreadId(activeThreadId, [...threads, ...archivedThreads], { mode: 'team', teamId });
      setSending(true);
      setSendError(null);
      try {
        const sendBody: Parameters<typeof api.sendGroupMessage>[0] = {
          team_id: teamId,
          message: payload.text,
          ...(payload.attachments?.length ? { attachments: payload.attachments } : {}),
          ...(appendableTid ? { thread_id: appendableTid } : (groupChat.customDraft ? {
            policy: groupChat.group.policy,
            members: groupChat.group.members.map((m) => ({
              memberKey: m.memberKey,
              agentId: m.agentId,
              roleId: m.roleId,
              label: m.label,
              responsibility: m.responsibility,
              workerRef: m.workerRef,
              nodeId: m.nodeId ?? null,
              remoteAgentId: m.remoteAgentId ?? null,
              isCoordinator: m.isCoordinator,
            })),
          } : {})),
          ...(payload.mentionMemberIds?.length ? { mention_member_ids: payload.mentionMemberIds } : {}),
          ...(payload.nodeId && payload.nodeId !== 'auto' ? { target_node: payload.nodeId } : {}),
          ...(payload.workspace ? { workspace: payload.workspace } : {}),
        };
        const res = await api.sendGroupMessage(sendBody);
        setActiveThreadId(res.threadId);
        activeThreadIdRef.current = res.threadId;
        setComposerMode('team');
        setSelectedTeamId(teamId);
        const loaded = await api.getChatMessages(res.threadId, { limit: 200 });
        if (activeThreadIdRef.current === res.threadId && loaded.messages) {
          setMessages(normalizeChatMessages(loaded.messages));
          setHasEarlierMessages(Boolean(loaded.hasMore));
        }
        void refreshThreadLists();
        await groupChat.refreshGroup(res.threadId);
      } catch (err) {
        setSendError(err instanceof Error ? err.message : String(err));
      } finally {
        setSending(false);
      }
      return;
    }
    if (payload.mode === 'agent' && !canSubmitDailyAgentChat(payload.agentId, chatAgents)) {
      setSendError(lang === 'zh' ? '当前选择的日常助手不可用，请重新选择或新建助手' : 'Selected daily assistant is unavailable; choose or create an assistant first');
      return;
    }
    setSending(true);
    setSendError(null);
    let optimisticId: string | null = null;
    let optimisticTid: string | null = null;
    try {
      if (payload.mode === 'workflow') {
        const parsed = parseWorkflowInputs(payload.text, lang === 'zh' ? 'zh' : 'en');
        if (!parsed.ok) {
          setSendError(parsed.error);
          return;
        }
        const workflowName = workflows.find((w) => w.workflowId === payload.workflowId)?.name;
        const preferredThread =
          activeThreadId && threads.some((t) => t.threadId === activeThreadId) ? activeThreadId : undefined;
        try {
          const res = await api.startChatWorkflowRun({
            workflow_id: payload.workflowId,
            ...(workflowName ? { workflow_name: workflowName } : {}),
            inputs: parsed.inputs,
            ...(preferredThread ? { thread_id: preferredThread } : {}),
            message: payload.text.trim(),
          });
          workingThreadRef.current = null;
          setActiveThreadId(res.threadId);
          activeThreadIdRef.current = res.threadId;
          const reloaded = await api.getChatMessages(res.threadId);
          if (activeThreadIdRef.current === res.threadId && reloaded.messages) {
            setMessages(normalizeChatMessages(reloaded.messages));
            setHasEarlierMessages(Boolean(reloaded.hasMore));
            setNextBeforeId(reloaded.nextBeforeId ?? null);
          }
        } catch (innerErr) {
          const failedTid = (innerErr as Error & { chatThreadId?: string } | null)?.chatThreadId;
          if (failedTid) {
            workingThreadRef.current = null;
            setActiveThreadId(failedTid);
            activeThreadIdRef.current = failedTid;
            const reloaded = await api.getChatMessages(failedTid).catch(() => null);
            if (activeThreadIdRef.current === failedTid && reloaded?.messages) setMessages(normalizeChatMessages(reloaded.messages));
          }
          const th = await api.getChatThreads().catch(() => null);
          if (th?.threads) setThreads(th.threads);
          throw innerErr;
        }
        const th = await api.getChatThreads().catch(() => null);
        if (th?.threads) setThreads(th.threads);
        void refreshAll();
        return;
      }

      const appendThreadId = resolveAppendableThreadId(activeThreadId, [...threads, ...archivedThreads], {
        ...payload,
        mode: payload.mode === 'arena' ? 'arena' : 'agent',
      });
      const targetTid = appendThreadId ?? `chat_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      workingThreadRef.current = targetTid;
      optimisticId = `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      optimisticTid = targetTid;
      const optimisticUser: ChatMessageItem = { id: optimisticId, role: 'user', senderLabel: 'You', content: payload.text, createdAt: new Date().toISOString() };
      if (appendThreadId) {
        setMessages((prev) => [...prev, optimisticUser]);
      } else {
        setMessages([optimisticUser]);
        setHasEarlierMessages(false);
        setNextBeforeId(null);
        setActiveThreadId(targetTid);
        activeThreadIdRef.current = targetTid;
        setThreads((prev) =>
          prev.some((t) => t.threadId === targetTid)
            ? prev
            : [{
                threadId: targetTid,
                title: payload.text.slice(0, 60),
                targetKind: payload.mode === 'arena' ? 'arena' : 'agent',
                targetId: payload.agentId,
                lastActivityAt: new Date().toISOString(),
              } as ChatThreadSummary, ...prev],
        );
      }
      const res = await api.sendChatMessage({
        thread_id: targetTid,
        target_kind: payload.mode,
        ...(payload.mode === 'agent' ? { target_id: payload.agentId } : {}),
        ...(payload.mode === 'arena' ? { team_ids: payload.arenaTeamIds } : {}),
        message: payload.text,
        ...(payload.attachments?.length ? { attachments: payload.attachments } : {}),
        ...(payload.nodeId && payload.nodeId !== 'auto' ? { target_node: payload.nodeId } : {}),
        ...(payload.workspace
          ? { workspace: payload.workspace }
          : (() => {
              const curThread = [...threads, ...archivedThreads].find((t) => t.threadId === appendThreadId);
              const linkedProj = curThread?.projectId ? projects.find((p) => p.id === curThread.projectId) : undefined;
              return linkedProj?.root_path ? { workspace: linkedProj.root_path } : {};
            })()),
        ...(payload.allowRuntimeDelegation ? { allow_runtime_delegation: true } : {}),
        ...(payload.reasoningMode ? { reasoning_mode: payload.reasoningMode } : {}),
      });
      const tid = res.thread_id ?? res.threadId ?? res.thread?.threadId ?? targetTid;
      if (tid && activeThreadIdRef.current === tid) {
        setActiveThreadId(tid);
        const reloaded = await api.getChatMessages(tid);
        if (reloaded.messages && activeThreadIdRef.current === tid) {
          setMessages(attachChildRunsToLastAssistant(normalizeChatMessages(reloaded.messages), res.child_runs));
          setHasEarlierMessages(Boolean(reloaded.hasMore));
          setNextBeforeId(reloaded.nextBeforeId ?? null);
        }
        await refreshSubagentProposals(tid);
      } else if (res.reply && !tid) {
        setMessages((prev) => attachChildRunsToLastAssistant([...prev, res.reply!], res.child_runs));
      }
      void refreshAll();
    } catch (err) {
      if (optimisticId) {
        const oid = optimisticId;
        setMessages((prev) => prev.filter((m) => m.id !== oid));
        const reloadTid = optimisticTid;
        if (reloadTid && activeThreadIdRef.current === reloadTid) {
          void api.getChatMessages(reloadTid).then((r) => {
            if (activeThreadIdRef.current === reloadTid && r.messages) {
              setMessages(normalizeChatMessages(r.messages));
            }
          }).catch(() => {});
        }
      }
      setSendError(err instanceof Error ? err.message : 'Request failed');
      void refreshAll();
    } finally {
      setSending(false);
    }
  }

  async function handleChatStageDecision(runId: string, stageId: string, decision: 'approved' | 'rejected', note: string) {
    const tid = activeThreadId;
    await api.approveWorkflowStage(runId, stageId, decision, note);
    if (tid) {
      const reloaded = await api.getChatMessages(tid);
      if (activeThreadIdRef.current === tid && reloaded.messages) setMessages(normalizeChatMessages(reloaded.messages));
    }
    void refreshAll();
  }

  const openInboxDrawer = useCallback(() => {
    setDrawer({
      kind: 'inbox',
      workflowApprovals: pendingApprovals,
      writerTasks: pendingWriterTasks,
      openIncidents,
    });
  }, [openIncidents, pendingApprovals, pendingWriterTasks]);

  const commandActions = useMemo(
    () => buildCommandPaletteActions({
      lang,
      theme,
      uiMode,
      inboxCount,
      composerMode,
      groupChatTeamId,
      selectedAgentId,
      workflows,
      chatAgents,
      teams,
      openNewGroupThread,
      openNewAgentThread,
      openCreateAgent: () => setQuickAgentModal({ mode: 'create' }),
      openCreateGroup: () => setCreateGroupOpen(true),
      openInboxDrawer,
      navigateTo,
      setWorkbench,
      changeUiMode,
      toggleTheme: () => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark')),
      toggleLang: () => setLang((prev) => (prev === 'zh' ? 'en' : 'zh')),
      openAgentNode,
      openGroupNode,
    }),
    [chatAgents, teams, inboxCount, lang, openInboxDrawer, theme, uiMode, changeUiMode, navigateTo, workflows, composerMode, groupChatTeamId, selectedAgentId],
  );

  if (auth && !auth.authenticated) {
    return (
      <AuthGate
        lang={lang}
        initialError={authError}
        onAuthenticated={() => {
          void checkSession();
        }}
      />
    );
  }

  const workflowsRailButton = (
    <button type="button" class={`rail-nav-item ${workbench === 'workflows' ? 'active' : ''}`} data-rail-wb="workflows" onClick={() => setWorkbench('workflows')}>
      <span>⚡</span>
      <span class="rail-label">{t(lang, 'wbWorkflows')}</span>
      <span class="rail-badge">{workflows.length}</span>
    </button>
  );
  const agentsRailButton = (
    <button type="button" class={`rail-nav-item ${workbench === 'agents' ? 'active' : ''}`} data-rail-wb="agents" onClick={() => setWorkbench('agents')}>
      <span>🤖</span>
      <span class="rail-label">{t(lang, 'wbAgents')}</span>
      <span class="rail-badge">{uiMode === 'simple' ? chatAgents.length : agents.length}</span>
    </button>
  );

  return (
    <div class={`kdk-shell ${railCollapsed ? 'rail-collapsed' : ''}`}>
      <aside class="kdk-rail" aria-label="Primary Navigation">
        <div class="rail-header">
          <div class="brand-mark" aria-hidden="true">
            <img class="brand-logo-img" src={kestreldockIconUrl} alt="" width={28} height={28} />
          </div>
          <div class="brand-info">
            <span class="brand-title">KestrelDock</span>
            <span class="brand-tag">{status?.version ? `v${status.version}` : t(lang, 'brandSub')}</span>
          </div>
          <button
            type="button"
            class="icon-btn"
            onClick={() => setRailCollapsed((c) => !c)}
            aria-label="Toggle sidebar"
            title="Toggle sidebar"
          >
            ☰
          </button>
        </div>

        <div class="thread-header-row" style={{ marginTop: '2px' }}>
          <div class="rail-section-title" style={{ paddingTop: '2px' }}>
            {showArchivedThreads ? (lang === 'zh' ? '已归档会话' : 'Archived') : (lang === 'zh' ? '对话目录' : 'Channels')}
          </div>
          {!railCollapsed && (
            <button
              type="button"
              class="thread-archive-link"
              data-archived-toggle={showArchivedThreads ? 'back' : 'view'}
              onClick={() => {
                setThreadQuery('');
                setShowArchivedThreads((v) => !v);
              }}
            >
              {showArchivedThreads
                ? (lang === 'zh' ? '← 返回目录' : '← Back')
                : `${lang === 'zh' ? '已归档' : 'Archived'}${archivedThreads.length > 0 ? ` (${archivedThreads.length})` : ''}`}
            </button>
          )}
        </div>
        {!railCollapsed && (
          <input
            class="thread-filter-input"
            type="search"
            value={threadQuery}
            onInput={(e) => setThreadQuery((e.currentTarget as HTMLInputElement).value)}
            placeholder={lang === 'zh' ? '搜索 Agent、群聊或会话…' : 'Filter agents, groups, chats…'}
          />
        )}
        <div class="rail-threads" data-tour="agent-tree">
          <AgentChatTree
            zh={lang === 'zh'}
            tree={chatTree}
            selection={chatSelection}
            isChatWorkbench={workbench === 'chat'}
            showArchived={showArchivedThreads}
            expandedKeys={expandedTreeKeys}
            projects={projects}
            activeGroupRunningId={groupChat.isRunning ? groupChatTeamId : null}
            onToggleExpand={toggleTreeExpand}
            onSelectAgent={openAgentNode}
            onNewAgentThread={openNewAgentThread}
            onSelectGroup={openGroupNode}
            onNewGroupThread={openNewGroupThread}
            onSelectThread={(tid) => void selectThread(tid)}
            onThreadAction={(th, action, title) => void handleThreadMenuAction(th, action, title)}
            onCreateAgent={() => setQuickAgentModal({ mode: 'create' })}
            onCreateGroup={() => setCreateGroupOpen(true)}
            onAgentMenuAction={(aid, act, pinned) => void handleAgentNodeMenuAction(aid, act, pinned)}
            onGroupMenuAction={(gid, act) => void handleGroupNodeMenuAction(gid, act)}
          />
          {!threadQuery.trim() && (showArchivedThreads ? archivedThreads.length : threads.length) > 0
            && (showArchivedThreads ? archivedThreads.length : threads.length) % (showArchivedThreads ? 200 : 500) === 0 && (
            <div style={{ display: 'flex', justifyContent: 'center', padding: '4px 0 6px' }}>
              <button type="button" class="pill-btn" disabled={loadingMoreThreads} onClick={() => void loadMoreThreads()}>
                {loadingMoreThreads
                  ? (lang === 'zh' ? '加载中…' : 'Loading…')
                  : (lang === 'zh' ? '加载更多会话' : 'Load more')}
              </button>
            </div>
          )}
        </div>

        <div class="rail-workbenches" data-tour="workbenches">
          <div class="rail-section-title" style={{ paddingTop: '2px' }}>{t(lang, 'workbenches')}</div>
          {uiMode === 'pro' && (
            <button type="button" class={`rail-nav-item ${workbench === 'work' ? 'active' : ''}`} data-rail-wb="work" onClick={() => setWorkbench('work')}>
              <span>🗂</span>
              <span class="rail-label">{t(lang, 'wbWork')}</span>
            </button>
          )}
          {uiMode === 'simple' ? (
            <>
              {agentsRailButton}
              {workflowsRailButton}
            </>
          ) : (
            <>
              {workflowsRailButton}
              {agentsRailButton}
            </>
          )}
          {uiMode === 'pro' && (
            <button type="button" class={`rail-nav-item ${workbench === 'fleet' ? 'active' : ''}`} data-rail-wb="fleet" onClick={() => setWorkbench('fleet')}>
              <span>🖥</span>
              <span class="rail-label">{t(lang, 'wbFleet')}</span>
              <span class="rail-badge">{onlineNodesCount}/{nodes.length || 1}</span>
            </button>
          )}
          <button type="button" class={`rail-nav-item ${workbench === 'settings' ? 'active' : ''}`} data-rail-wb="settings" onClick={() => setWorkbench('settings')}>
            <span>⚙</span>
            <span class="rail-label">{t(lang, 'wbSettings')}</span>
          </button>
        </div>

        <div class="rail-footer">
          <div class="rail-foot-controls">
            <div class="seg-group" role="group" aria-label="Theme">
              {(['system', 'light', 'dark'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  class={`seg-btn ${theme === m ? 'active' : ''}`}
                  onClick={() => setTheme(m)}
                >
                  {m === 'system' ? t(lang, 'themeAuto') : m === 'light' ? t(lang, 'themeLight') : t(lang, 'themeDark')}
                </button>
              ))}
            </div>
            <div class="seg-group" role="group" aria-label="Language">
              <button type="button" class={`seg-btn ${lang === 'zh' ? 'active' : ''}`} onClick={() => setLang('zh')}>中</button>
              <button type="button" class={`seg-btn ${lang === 'en' ? 'active' : ''}`} onClick={() => setLang('en')}>EN</button>
            </div>
          </div>
        </div>
      </aside>

      <div class="kdk-main-col">
        <header class="kdk-topbar">
          <div class="topbar-left">
            <span class="topbar-crumb">
              {workbench === 'chat'
                ? t(lang, 'wbChat')
                : workbench === 'work'
                  ? t(lang, 'wbWork')
                  : workbench === 'workflows'
                  ? t(lang, 'wbWorkflows')
                  : workbench === 'agents'
                    ? t(lang, 'wbAgents')
                    : workbench === 'fleet'
                      ? t(lang, 'wbFleet')
                      : t(lang, 'wbSettings')}
            </span>
          </div>

          <button type="button" class="cmd-trigger" onClick={() => setCmdOpen(true)}>
            <span>{t(lang, 'cmdTrigger')}</span>
            <span class="kbd">⌘K</span>
          </button>

          <div class="topbar-right">
            {(uiMode === 'pro' || nodes.length > 1 || !sseConnected) && (
              <button
                type="button"
                class="pill-btn"
                onClick={() => setFleetPopoverOpen((v) => !v)}
                aria-expanded={fleetPopoverOpen}
              >
                <span class={`dot ${sseConnected ? 'ok' : 'warn'}`} />
                <span class="tabular">{onlineNodesCount}/{nodes.length || 1} {t(lang, 'fleetReady')}</span>
              </button>
            )}
            <div class="seg-group" role="group" aria-label={lang === 'zh' ? '界面模式' : 'UI Mode'} data-ui-mode-switcher data-tour="ui-mode">
              <button
                type="button"
                class={`seg-btn ${uiMode === 'simple' ? 'active' : ''}`}
                data-ui-mode="simple"
                data-topbar-ui-mode={uiMode === 'simple' ? 'simple' : undefined}
                title={lang === 'zh' ? '简洁模式：聚焦日常助手、群聊、工作流与基础设置' : 'Simple Mode: everyday chat, workflows, and basic settings'}
                onClick={() => changeUiMode('simple')}
              >
                {lang === 'zh' ? '简洁' : 'Simple'}
              </button>
              <button
                type="button"
                class={`seg-btn ${uiMode === 'pro' ? 'active' : ''}`}
                data-ui-mode="pro"
                data-topbar-ui-mode={uiMode === 'pro' ? 'pro' : undefined}
                title={lang === 'zh' ? '专业模式：展开多节点运维、任务审计、外部执行器与角色蓝图' : 'Pro Mode: full fleet ops, tasks, workers, and role blueprints'}
                onClick={() => changeUiMode('pro')}
              >
                {lang === 'zh' ? '专业' : 'Pro'}
              </button>
            </div>
            <HelpGuideMenu
              zh={lang === 'zh'}
              onOpenWizard={ob.openWizard}
              onStartTour={() => { setWorkbench('chat'); ob.setTourOpen(true); }}
              onOpenConcepts={() => ob.setConceptsOpen(true)}
              onOpenCommandPalette={() => setCmdOpen(true)}
            />
            {auth?.mode === 'remote' && (
              <button
                id="dashboardSignOutBtn"
                type="button"
                class="pill-btn"
                onClick={async () => {
                  await api.signOut();
                  window.location.reload();
                }}
              >
                {t(lang, 'signOut')}
              </button>
            )}
          </div>
        </header>

        <FleetHealthPopover
          open={fleetPopoverOpen}
          lang={lang}
          status={status}
          nodes={nodes}
          sseConnected={sseConnected}
          onOpenFleet={() => navigateTo('fleet')}
          onClose={() => setFleetPopoverOpen(false)}
        />

        {sseDisconnectedBanner && (
          <div
            data-sse-reconnect-banner
            role="status"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              padding: '7px 16px',
              fontSize: '12.5px',
              background: 'rgba(245, 158, 11, 0.14)',
              borderBottom: '1px solid rgba(245, 158, 11, 0.35)',
              color: 'var(--text-primary)',
            }}
          >
            <span>⚠ {lang === 'zh' ? '与服务端的实时连接已中断，正在自动重连…' : 'Live connection to server interrupted; reconnecting automatically…'}</span>
            <button type="button" class="pill-btn" style={{ fontSize: '11.5px' }} onClick={() => void refreshAll()}>
              {lang === 'zh' ? '立即刷新' : 'Refresh now'}
            </button>
          </div>
        )}

        <div class={`kdk-stage-wrap ${drawer ? 'drawer-open' : ''}`}>
          {workbench === 'chat' && (
            <ConversationStage
              lang={lang}
              agents={chatAgents}
              teams={teams}
              workflows={workflows}
              projects={projects}
              nodes={nodes}
              messages={messages}
              pendingApprovals={pendingApprovals}
              pendingWriterTasks={pendingWriterTasks}
              recentRuns={runs}
              selectedAgentId={selectedAgentId}
              selectedNodeId={selectedNodeId}
              sending={sending || groupChat.isRunning}
              onCancelSending={() => void handleCancelSending()}
              workingProgressDetail={workingProgress ? formatWorkingProgressDetail(lang === 'zh' ? 'zh' : 'en', workingProgress.info, '', workingProgress.actor) : null}
              workingProgress={workingProgress}
              sendError={sendError}
              onSelectAgent={setSelectedAgentId}
              onSelectNode={setSelectedNodeId}
              onSubmitOmni={(p) => void handleOmniSubmit(p)}
              onInspectRun={(run) => setDrawer({ kind: 'workflow_run', run })}
              onInspectRunById={(runId) => void inspectRunById(runId)}
              onInspectWriter={(task) => setDrawer({ kind: 'writer_diff', task })}
              onPreviewArtifact={(artifact) => setDrawer({ kind: 'artifact', artifact })}
              onOpenInbox={openInboxDrawer}
              onSwitchWorkbench={(wb) => setWorkbench(wb)}
              onWorkflowStageDecision={handleChatStageDecision}
              onOpenTeamRun={(id) => setActiveTeamRunId(id)}
              composerMode={composerMode}
              onComposerModeChange={setComposerMode}
              selectedTeamId={selectedTeamId}
              onSelectTeam={setSelectedTeamId}
              arenaTeamIds={arenaTeamIds}
              onArenaTeamIdsChange={setArenaTeamIds}
              groupMembers={groupChat.group.members.map((m) => ({ memberKey: m.memberKey, label: m.label }))}
              onCreateAgent={() => setQuickAgentModal({ mode: 'create' })}
              onCreateGroup={() => setCreateGroupOpen(true)}
              modelReadiness={modelReadiness}
              onboarding={ob.onboarding}
              uiMode={uiMode}
              hasThreads={threads.length > 0}
              hasToolsOrCustomAgents={mcpServers.some((s) => s.enabled !== false) || agents.some((a) => a.chat_exposure === 'assistant' && !isSystemAssistantId(a.id))}
              checklistDismissed={ob.checklistDismissed}
              checklistCollapsed={ob.checklistCollapsed}
              onToggleChecklistCollapse={ob.toggleChecklistCollapsed}
              onDismissChecklist={ob.dismissChecklist}
              onOpenSetupWizard={ob.openWizard}
              onStartTour={() => ob.setTourOpen(true)}
              onOpenAttachProject={() => {
                if (activeChatThreadSummary) void handleThreadMenuAction(activeChatThreadSummary, 'link_project');
                else {
                  changeUiMode('pro', { silent: true });
                  navigateTo('work', 'projects');
                  showToast('accent', lang === 'zh' ? '已进入项目管理（专业模式），可随时在右上角切回简洁模式' : 'Opened Projects in Pro Mode — toggle Simple Mode anytime in the top bar');
                }
              }}
              onOpenMcpSetup={() => navigateTo('settings', 'mcp')}
              onOpenModelSetup={() => navigateTo('settings', 'models')}
              onWebSearchEnabled={() => { void ob.refreshOnboarding({ scanLocal: false, probe: false }); void refreshAll(); }}
              topSlot={isGroupChatView && groupChatTeamId ? (
                <GroupChatBar
                  zh={lang === 'zh'}
                  teamName={groupChatTeamObj?.name || groupChatTeamId}
                  activeThreadId={activeThreadId}
                  activeThreadTitle={activeChatThreadSummary?.title ?? null}
                  group={groupChat.group}
                  isRunning={groupChat.isRunning}
                  roleGroups={roleGroups}
                  agents={agents}
                  openMembersNonce={openGroupMembersNonce}
                  onNewTopic={() => openNewGroupThread(groupChatTeamId)}
                  onApplyConfig={groupChat.applyConfig}
                  onCancelTurn={groupChat.cancelActiveTurn}
                  onSteerTurn={activeThreadId ? async (instruction: string) => {
                    await api.steerGroupTurn(activeThreadId, instruction);
                    showToast('ok', lang === 'zh' ? '已注入中途纠偏指令（将在下一阶段生效）' : 'Steering instruction injected for next stage');
                    const reloaded = await api.getChatMessages(activeThreadId).catch(() => null);
                    if (reloaded?.messages && activeThreadIdRef.current === activeThreadId) {
                      setMessages(normalizeChatMessages(reloaded.messages));
                    }
                  } : undefined}
                  onDistillWorkflow={activeThreadId && messages.length > 0 ? handleDistillActiveThread : undefined}
                  onCaptureEvalCase={activeThreadId && messages.length > 0 ? handleCaptureActiveEvalCase : undefined}
                  onNotify={(tone, text) => { if (tone === 'err') setSendError(text); else showToast(tone, text); }}
                />
              ) : composerMode !== 'arena' ? (() => {
                const targetAgentId = (activeChatThreadSummary?.targetKind === 'agent' ? activeChatThreadSummary.targetId : '') || selectedAgentId;
                const activeAgentObj = chatAgents.find((a) => a.id === targetAgentId) ?? null;
                const activeProjLabel = activeChatThreadSummary?.projectId
                  ? (projects.find((p) => p.id === activeChatThreadSummary.projectId)?.title ?? activeChatThreadSummary.projectId)
                  : null;
                return (
                  <AgentChatHeader
                    zh={lang === 'zh'}
                    agent={activeAgentObj}
                    fallbackAgentId={targetAgentId}
                    activeThread={activeChatThreadSummary ?? null}
                    hasMessages={messages.length > 0}
                    projectLabel={activeProjLabel}
                    onNewThread={() => openNewAgentThread(activeAgentObj?.id || selectedAgentId || 'general-assistant')}
                    onEditAgent={activeAgentObj ? () => setQuickAgentModal({ mode: 'edit', agentId: activeAgentObj.id }) : undefined}
                    onOpenMemory={activeAgentObj ? () => setQuickAgentModal({ mode: 'memory', agentId: activeAgentObj.id }) : undefined}
                    onDistillWorkflow={activeThreadId && messages.length > 0 ? handleDistillActiveThread : undefined}
                    onCompacted={() => { if (activeThreadId) void selectThread(activeThreadId); void refreshThreadLists(); }}
                    onCaptureEvalCase={activeThreadId && messages.length > 0 ? handleCaptureActiveEvalCase : undefined}
                    onNotify={(tone, text) => { if (tone === 'err') setSendError(text); else showToast(tone, text); }}
                  />
                );
              })() : undefined}
              activeThreadId={activeThreadId}
              subagentProposals={subagentProposals}
              subagentBusyId={subagentBusyId}
              onSubagentProposalDecision={handleSubagentProposalDecision}
              subagentSessionGrants={subagentSessionGrants}
              onRevokeSubagentGrants={async () => {
                if (!activeThreadId) return;
                await api.clearThreadSubagentGrants(activeThreadId);
                await refreshSubagentGrants(activeThreadId);
              }}
              hasEarlierMessages={hasEarlierMessages}
              loadingEarlierMessages={loadingEarlierMessages}
              onLoadEarlierMessages={() => void loadEarlierMessages()}
              onForkedThread={(newTid) => { void refreshThreadLists(); void selectThread(newTid); }}
            />
          )}

          <WorkbenchErrorBoundary zh={lang === 'zh'} resetKey={workbench}>
          <Suspense fallback={<div class="empty-state" style={{ padding: '24px' }}>{lang === 'zh' ? '正在加载工作台…' : 'Loading workbench…'}</div>}>
          {workbench === 'workflows' && (
            <WorkflowsWorkbench
              lang={lang}
              workflows={workflows}
              runs={runs}
              teams={teams}
              roleGroups={roleGroups}
              agents={agents}
              onInspectRun={(run) => setDrawer({ kind: 'workflow_run', run })}
              onPreviewArtifact={(artifact) => setDrawer({ kind: 'artifact', artifact })}
              onOpenRunDetail={(runId) => { setDrawer(null); setActiveWorkflowRunDetailId(runId); }}
              onRefresh={() => void refreshAll()}
              uiMode={uiMode}
              onEnableProMode={() => changeUiMode('pro')}
              initialSubTab={(subTabs.workflows as 'catalog' | 'runs' | 'templates' | 'fleet' | undefined) ?? null}
              onSubTabChange={(next) => setSubTabs((prev) => ({ ...prev, workflows: next }))}
            />
          )}

          {workbench === 'agents' && (
            <AgentsWorkbench
              lang={lang}
              agents={agents}
              teams={teams}
              workflows={workflows}
              roleGroups={roleGroups}
              skills={skills}
              mcpServers={mcpServers}
              schedules={schedules}
              onChatWithAgent={(agentId) => {
                const agent = agents.find((candidate) => candidate.id === agentId);
                if (agent && !getAgentActionPolicy(agent).canChat) return;
                const reset = resetForAgentChat();
                setComposerMode('agent');
                setActiveThreadId(reset.activeThreadId);
                setMessages(reset.messages);
                setSelectedAgentId(agentId);
                ensureTreeExpanded(agentTreeKey(agentId));
                setWorkbench('chat');
              }}
              onChatWithTeam={(teamId) => {
                openGroupNode(teamId);
              }}
              onStartArena={(teamIds) => {
                setComposerMode('arena');
                setArenaTeamIds(teamIds);
                setActiveThreadId(null);
                activeThreadIdRef.current = null;
                setMessages([]);
                setHasEarlierMessages(false);
                setSendError(null);
                setWorkbench('chat');
              }}
              onOpenChatThread={(threadId) => {
                void selectThread(threadId);
                setWorkbench('chat');
              }}
              onRefresh={() => void refreshAll()}
              onOpenCapabilityBinding={(capability) => {
                setSettingsTabRequest((prev) => ({ tab: 'routing', nonce: (prev?.nonce ?? 0) + 1, highlightCapability: capability }));
                navigateTo('settings', 'routing');
              }}
              onOpenRoleBlueprints={() => navigateTo('settings', 'roles')}
              uiMode={uiMode}
              onEnableProMode={() => changeUiMode('pro')}
              externalNodeId={hubContextNode.nodeId}
              nodeContextNonce={hubContextNode.nonce}
              initialSubTab={(subTabs.agents as 'assistants' | 'subagents' | 'roles' | 'teams' | 'schedules' | 'ops' | undefined) ?? null}
              onSubTabChange={(next) => setSubTabs((prev) => ({ ...prev, agents: next }))}
              onOpenWorkflowRunDetail={(runId) => setActiveWorkflowRunDetailId(runId)}
            />
          )}

          {hubContextNode.nodeId && (
            <div class="status-chip accent" data-hub-context-banner style={{ marginBottom: '10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
              <span>
                {lang === 'zh'
                  ? `节点上下文过滤已激活：${hubContextNode.nodeId === 'all' ? '全部节点' : hubContextNode.nodeId}（会话管理与 Agent Runs 自动按此过滤）`
                  : `Node filter active: ${hubContextNode.nodeId === 'all' ? 'All nodes' : hubContextNode.nodeId} (applied to Sessions & Agent Runs)`}
              </span>
              <span style={{ display: 'flex', gap: '6px' }}>
                <button type="button" class="pill-btn" onClick={() => navigateTo('work', 'sessions')}>{lang === 'zh' ? '去会话管理' : 'Sessions'}</button>
                <button type="button" class="pill-btn" onClick={() => navigateTo('agents', 'ops')}>{lang === 'zh' ? '去运行记录' : 'Agent Runs'}</button>
                <button type="button" class="pill-btn" data-clear-hub-context onClick={() => setHubContextNode({ nodeId: null, nonce: Date.now() })}>{lang === 'zh' ? '清除过滤' : 'Clear filter'}</button>
              </span>
            </div>
          )}

          {workbench === 'work' && (
            <WorkWorkbench
              lang={lang}
              externalNodeId={hubContextNode.nodeId}
              nodeContextNonce={hubContextNode.nonce}
              initialSubTab={(subTabs.work as 'tasks' | 'sessions' | 'projects' | undefined) ?? null}
              onSubTabChange={(next) => setSubTabs((prev) => ({ ...prev, work: next }))}
            />
          )}

          {workbench === 'fleet' && (
            <FleetWorkbench
              lang={lang}
              status={status}
              nodes={nodes}
              openIncidents={openIncidents}
              onRefresh={() => void refreshAll()}
              activeHubContextNodeId={hubContextNode.nodeId}
              onSetHubContextNode={(nodeId) => setHubContextNode({ nodeId, nonce: Date.now() })}
              initialSubTab={(subTabs.fleet as 'nodes' | 'upgrade' | 'incidents' | 'storage' | 'ops_automation' | undefined) ?? null}
              onSubTabChange={(next) => setSubTabs((prev) => ({ ...prev, fleet: next }))}
              onOpenSchedules={() => navigateTo('agents', 'schedules')}
            />
          )}

          {workbench === 'settings' && (
            <SettingsWorkbench
              lang={lang}
              mcpServers={mcpServers}
              agents={agents}
              roleGroups={roleGroups}
              skills={skills}
              uiMode={uiMode}
              onEnableProMode={(targetTab) => {
                changeUiMode('pro', { silent: true });
                if (targetTab) navigateTo('settings', targetTab);
                showToast('accent', lang === 'zh' ? '已开启专业模式并展开系统高级设置' : 'Pro Mode enabled');
              }}
              onOpenSetupWizard={ob.openWizard}
              onRefresh={() => void refreshAll()}
              onCreateAgentFromRole={(_roleId, exposure) => {
                if (exposure === 'assistant') setQuickAgentModal({ mode: 'create' });
                else navigateTo('agents', 'subagents');
              }}
              requestedTab={settingsTabRequest}
              initialSubTab={(subTabs.settings as SettingsTab | undefined) ?? null}
              onSubTabChange={(next) => setSubTabs((prev) => ({ ...prev, settings: next }))}
            />
          )}
          </Suspense>
          </WorkbenchErrorBoundary>

          <InspectorDrawer
            lang={lang}
            payload={drawer?.kind === 'inbox' ? {
              kind: 'inbox',
              workflowApprovals: pendingApprovals,
              writerTasks: pendingWriterTasks,
              openIncidents,
            } : drawer}
            onClose={() => setDrawer(null)}
            onNavigateDrawer={(next) => setDrawer(next)}
            onOpenFleet={() => setWorkbench('fleet')}
            onRefresh={() => void refreshAll()}
            onOpenWorkflowRunDetail={(runId) => { setDrawer(null); setActiveWorkflowRunDetailId(runId); }}
          />
        </div>
      </div>

      {activeTaskRunDetailId && (
        <Suspense fallback={null}>
          <TaskDetailModal
            zh={lang === 'zh'}
            runId={activeTaskRunDetailId}
            onClose={() => setActiveTaskRunDetailId(null)}
            onSelectRun={(id) => setActiveTaskRunDetailId(id)}
            onRefreshList={() => void refreshAll()}
          />
        </Suspense>
      )}

      {activeWorkflowRunDetailId && (
        <Suspense fallback={null}>
          <WorkflowRunDetailModal
            runId={activeWorkflowRunDetailId}
            zh={lang === 'zh'}
            onClose={() => setActiveWorkflowRunDetailId(null)}
            onChanged={() => void refreshAll()}
            onPreviewArtifact={(art) => { setActiveWorkflowRunDetailId(null); setDrawer({ kind: 'artifact', artifact: art }); }}
          />
        </Suspense>
      )}

      {activeTeamRunId && (
        <Suspense fallback={null}>
          <ArenaRunDetailModal
            zh={lang === 'zh'}
            runId={activeTeamRunId}
            onClose={() => setActiveTeamRunId(null)}
            onChanged={() => void refreshAll()}
          />
        </Suspense>
      )}

      {deleteThreadTarget && (
        <DeleteThreadModal
          lang={lang}
          target={deleteThreadTarget}
          deleteMode={deleteMode}
          deletePreview={deletePreview}
          deletePreviewLoading={deletePreviewLoading}
          deleteError={deleteError}
          busy={threadActionBusy}
          onSelectMode={(mode) => { setDeleteMode(mode); setDeleteError(null); }}
          onCancelBackground={() => void cancelBackgroundForDelete()}
          onConfirm={() => void executeDeleteThread()}
          onClose={() => setDeleteThreadTarget(null)}
        />
      )}

      {projectDialog && (
        <ThreadProjectDialog
          lang={lang}
          mode={projectDialog.mode}
          projects={projects}
          selectedId={projDlgSelectedId}
          name={projDlgName}
          path={projDlgPath}
          error={projDlgError}
          busy={threadActionBusy}
          onChangeSelectedId={setProjDlgSelectedId}
          onChangeName={setProjDlgName}
          onChangePath={setProjDlgPath}
          onConfirm={() => void submitProjectDialog()}
          onClose={() => setProjectDialog(null)}
        />
      )}

      {quickAgentModal && (
        <Suspense fallback={null}>
          <QuickAgentModal
            zh={lang === 'zh'}
            mode={quickAgentModal.mode}
            agentId={quickAgentModal.agentId}
            uiMode={uiMode}
            agents={agents}
            roleGroups={roleGroups}
            skills={skills}
            mcpServers={mcpServers}
            workflows={workflows}
            onClose={() => setQuickAgentModal(null)}
            onCatalogsChanged={() => void refreshAll()}
            onSaved={async (savedId, isNew) => {
              await refreshAll();
              showToast('ok', lang === 'zh' ? (isNew ? `已创建自定义 Agent：${savedId}` : `已保存 Agent 配置：${savedId}`) : (isNew ? `Created agent: ${savedId}` : `Saved agent: ${savedId}`));
              if (isNew) openNewAgentThread(savedId);
            }}
          />
        </Suspense>
      )}

      {createGroupOpen && (
        <Suspense fallback={null}>
          <CreateGroupModal
            zh={lang === 'zh'}
            agents={agents}
            onClose={() => setCreateGroupOpen(false)}
            onCreated={async (createdGroupId) => {
              await refreshAll();
              showToast('ok', lang === 'zh' ? '已创建 Agent 群聊' : 'Agent group created');
              if (createdGroupId) openNewGroupThread(createdGroupId);
            }}
          />
        </Suspense>
      )}

      <CommandPalette
        open={cmdOpen}
        lang={lang}
        actions={commandActions}
        onClose={() => setCmdOpen(false)}
      />

      <OnboardingModalsHost
        zh={lang === 'zh'}
        onboarding={ob.onboarding}
        onboardingLoading={ob.onboardingLoading}
        wizardOpen={ob.wizardOpen}
        tourOpen={ob.tourOpen}
        conceptsOpen={ob.conceptsOpen}
        onCloseWizard={ob.closeWizard}
        onOpenWizard={ob.openWizard}
        onRescan={() => ob.refreshOnboarding({ scanLocal: true, probe: true })}
        onWizardCompleted={async (res) => {
          await Promise.allSettled([refreshAll(), ob.refreshOnboarding({ scanLocal: false, probe: true })]);
          showToast('ok', lang === 'zh' ? `已接通默认模型 ${res.backendName} :: ${res.modelId}` : `Connected ${res.backendName} :: ${res.modelId}`);
        }}
        onEnableProMode={() => changeUiMode('pro', { silent: true })}
        onStartTour={() => { setWorkbench('chat'); ob.setTourOpen(true); }}
        onCloseTour={() => ob.setTourOpen(false)}
        onCloseConcepts={() => ob.setConceptsOpen(false)}
        onAttachProject={() => { changeUiMode('pro', { silent: true }); navigateTo('work', 'projects'); }}
        onOpenAdvancedModels={() => navigateTo('settings', 'models')}
      />

      <GlobalFeedbackHost zh={lang === 'zh'} />
    </div>
  );
}
