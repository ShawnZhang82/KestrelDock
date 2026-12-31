import { lazy, Suspense } from 'preact/compat';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import kestreldockIconUrl from '../../assets/kestreldock-icon.svg';
import { AuthGate } from './components/AuthGate';
import { CommandPalette, type CommandPaletteAction } from './components/CommandPalette';
import { ConversationStage } from './components/ConversationStage';
import { FleetHealthPopover } from './components/FleetHealthPopover';
import { type DrawerPayload, InspectorDrawer } from './components/InspectorDrawer';
import { AgentChatTree, type NodeMenuAction } from './features/chat/AgentChatTree';
import { AgentChatHeader } from './features/chat/AgentChatHeader';
import { canConfirmChatThreadDeletion, type ThreadMenuAction, type ChatThreadDeleteMode } from './lib/chat-thread-menu';
import {
  agentTreeKey,
  buildChatTree,
  defaultExpandedTreeKeys,
  groupTreeKey,
  parentTreeKeyForSelection,
  selectionForThread,
  type ChatTreeSelection,
} from './lib/chat-tree-model';
import { getAgentActionPolicy } from './features/agents/agent-lifecycle';
import { isDailyChatAgent, normalizeChatMessages, normalizeTeamSummaries, pickDefaultChatAgentId, resetForAgentChat, resolveAppendableThreadId, resolveThreadTargetAgent, attachChildRunsToLastAssistant, canSubmitDailyAgentChat, composerStateForThread } from './lib/domain-normalizers';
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
  type AgentSummary,
  type AuthSessionState,
  type ChatMessageItem,
  type ChatThreadSummary,
  type IncidentSummary,
  type McpServerSummary,
  type NodeSummary,
  type PendingApprovalItem,
  type ProjectSummary,
  type RoleGroupSummary,
  type ScheduleSummary,
  type SharedSkillSummary,
  type StatusSnapshot,
  type SubagentProposalView,
  type ChatThreadDeletionPreviewView,
  type TaskSummary,
  type TeamSummary,
  type WorkflowCatalogSummary,
  type WorkflowRunSummary,
} from './lib/api';
import { mergeStatusSnapshot, normalizeNodesResponse, normalizeStatusSnapshot } from './lib/dashboard-data';
import { subscribeStatusSnapshots } from './lib/status-stream';
import { hasProposalCompletionMessage, shouldPollSubagentProposals, subagentProposalSignature } from './lib/subagent-cards';
import {
  extractToolProgressFromEvents,
  formatWorkingProgressDetail,
  parseWorkflowInputs,
  type ToolProgressInfo,
} from './lib/chat-workflow-launch';
import { detectLang, type Lang, t } from './lib/i18n';
import { formatHashRoute, parseHashRoute } from './lib/hash-route';
import {
  isProOnlyAgentsTab,
  isProOnlySettingsTab,
  isProOnlyWorkbench,
  persistUiMode,
  readInitialUiMode,
  shouldAutoElevateUiModeForHash,
  type DashboardUiMode,
} from './lib/ui-mode';
import { WorkbenchErrorBoundary } from './components/WorkbenchErrorBoundary';
import { confirmAction, GlobalFeedbackHost, showToast } from './components/GlobalFeedbackHost';
import { computeModelReadiness, type ModelReadinessState } from './features/settings/models/backend-form-model';

type ThemeMode = 'system' | 'light' | 'dark';
type WorkbenchId = 'chat' | 'work' | 'workflows' | 'agents' | 'fleet' | 'settings';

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
  const treeExpandedInitRef = useRef(false);
  const [quickAgentModal, setQuickAgentModal] = useState<{ mode: 'create' | 'edit' | 'memory'; agentId?: string } | null>(null);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [openGroupMembersNonce, setOpenGroupMembersNonce] = useState(0);
  const [sseDisconnectedBanner, setSseDisconnectedBanner] = useState(false);
  const wasSseConnectedRef = useRef(false);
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

  const [auth, setAuth] = useState<AuthSessionState | null>(null);
  const [authError, setAuthError] = useState('');
  const [status, setStatus] = useState<StatusSnapshot | null>(null);
  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [teams, setTeams] = useState<TeamSummary[]>([]);
  const [roleGroups, setRoleGroups] = useState<RoleGroupSummary[]>([]);
  const [skills, setSkills] = useState<SharedSkillSummary[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([]);
  const [schedules, setSchedules] = useState<ScheduleSummary[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [pendingWriterTasks, setPendingWriterTasks] = useState<TaskSummary[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowCatalogSummary[]>([]);
  const [runs, setRuns] = useState<WorkflowRunSummary[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<PendingApprovalItem[]>([]);
  const [openIncidents, setOpenIncidents] = useState<IncidentSummary[]>([]);
  const [modelReadiness, setModelReadiness] = useState<ModelReadinessState | null>(null);
  const [threads, setThreads] = useState<ChatThreadSummary[]>([]);
  const threadsRef = useRef<ChatThreadSummary[]>([]);
  threadsRef.current = threads;
  const [threadQuery, setThreadQuery] = useState('');
  const [archivedThreads, setArchivedThreads] = useState<ChatThreadSummary[]>([]);
  const [showArchivedThreads, setShowArchivedThreads] = useState(false);
  const [deleteThreadTarget, setDeleteThreadTarget] = useState<ChatThreadSummary | null>(null);
  const [deleteMode, setDeleteMode] = useState<ChatThreadDeleteMode>('chat_only');
  const [deletePreview, setDeletePreview] = useState<ChatThreadDeletionPreviewView | null>(null);
  const [deletePreviewLoading, setDeletePreviewLoading] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [threadActionBusy, setThreadActionBusy] = useState(false);
  const [projectDialog, setProjectDialog] = useState<{ mode: 'link' | 'convert'; thread: ChatThreadSummary } | null>(null);
  const [projDlgSelectedId, setProjDlgSelectedId] = useState('');
  const [projDlgName, setProjDlgName] = useState('');
  const [projDlgPath, setProjDlgPath] = useState('');
  const [projDlgError, setProjDlgError] = useState<string | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [hasEarlierMessages, setHasEarlierMessages] = useState(false);
  const [nextBeforeId, setNextBeforeId] = useState<number | null>(null);
  const [loadingEarlierMessages, setLoadingEarlierMessages] = useState(false);
  const [loadingMoreThreads, setLoadingMoreThreads] = useState(false);
  const [subagentProposals, setSubagentProposals] = useState<SubagentProposalView[]>([]);
  const [subagentBusyId, setSubagentBusyId] = useState<string | null>(null);
  const [subagentSessionGrants, setSubagentSessionGrants] = useState<Array<{ category: string }>>([]);
  const subagentSigRef = useRef<string>('');
  const activeThreadIdRef = useRef<string | null>(activeThreadId);
  activeThreadIdRef.current = activeThreadId;
  const [selectedAgentId, setSelectedAgentId] = useState<string>('');
  const [composerMode, setComposerMode] = useState<ComposerMode>('agent');
  const [selectedTeamId, setSelectedTeamId] = useState<string>('');
  const [arenaTeamIds, setArenaTeamIds] = useState<string[]>([]);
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
  const [selectedNodeId, setSelectedNodeId] = useState<string>('auto');
  const [sending, setSending] = useState(false);
  const [workingProgress, setWorkingProgress] = useState<{ info: ToolProgressInfo; actor?: string } | null>(null);
  const workingThreadRef = useRef<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sseConnected, setSseConnected] = useState(false);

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

  const refreshAll = useCallback(async () => {
    try {
      const [st, nd, ag, tm, rg, sk, mc, sc, pr, tk, wf, wr, pa, inc, th, bk] = await Promise.allSettled([
        api.getStatus(),
        api.getNodes(),
        api.getAgentsCatalog(),
        api.getTeams(),
        api.getRoleGroups(),
        api.getSkills(),
        api.getMcpServers(),
        api.getSchedules(),
        api.getProjects(),
        api.getTasks({ limit: 200, approvalStatus: 'pending_approval' }),
        api.getWorkflows(),
        api.getWorkflowRuns(),
        api.getPendingWorkflowApprovals(),
        api.getOpenIncidents(),
        api.getChatThreads('active', { limit: 500 }),
        api.getBackends(false),
      ]);
      const nextStatus = st.status === 'fulfilled' ? normalizeStatusSnapshot(st.value) : null;
      if (nextStatus) setStatus(nextStatus);
      if (nd.status === 'fulfilled') {
        setNodes(normalizeNodesResponse(nd.value, nextStatus ?? undefined));
      }
      if (ag.status === 'fulfilled') {
        const list = ag.value.agents ?? [];
        setAgents(list);
        setSelectedAgentId((current) => pickDefaultChatAgentId(current, list));
        if (!treeExpandedInitRef.current) {
          treeExpandedInitRef.current = true;
          setExpandedTreeKeys((prev) => (prev.size > 0 ? prev : defaultExpandedTreeKeys(list)));
        }
      }
      if (tm.status === 'fulfilled') setTeams(normalizeTeamSummaries(tm.value.teams));
      if (rg.status === 'fulfilled') setRoleGroups(rg.value.groups ?? []);
      if (sk.status === 'fulfilled') setSkills(sk.value.skills ?? []);
      if (mc.status === 'fulfilled') setMcpServers(mc.value.servers ?? []);
      if (sc.status === 'fulfilled') setSchedules(sc.value.schedules ?? []);
      if (pr.status === 'fulfilled') setProjects(pr.value.projects ?? []);
      if (tk.status === 'fulfilled') setPendingWriterTasks(tk.value.tasks ?? []);
      if (wf.status === 'fulfilled') setWorkflows(wf.value.workflows ?? []);
      if (wr.status === 'fulfilled') setRuns(wr.value.runs ?? []);
      if (pa.status === 'fulfilled') setPendingApprovals(pa.value.approvals ?? []);
      if (inc.status === 'fulfilled') setOpenIncidents(inc.value.incidents ?? []);
      if (th.status === 'fulfilled') setThreads(th.value.threads ?? []);
      if (bk.status === 'fulfilled') {
        setModelReadiness(computeModelReadiness(bk.value.backends, bk.value.capability_bindings));
      }
    } catch {
      // non-fatal poll refresh
    }
  }, [selectedAgentId]);

  const checkSession = useCallback(async () => {
    try {
      const s = await api.getSession();
      setAuth(s);
      if (s.authenticated) void refreshAll();
    } catch (err) {
      setAuth({ authenticated: false, mode: 'remote' });
      setAuthError(err instanceof Error ? err.message : 'Unable to verify session');
    }
  }, [refreshAll]);

  useEffect(() => {
    void checkSession();
  }, [checkSession]);

  // Real SSE live stream (/api/stream) with fine-grained status & workflow updates
  useEffect(() => {
    if (!auth?.authenticated) return;
    let es: EventSource | null = null;
    let unsubscribeSnapshots: (() => void) | null = null;
    let disconnectTimer: number | null = null;
    let lastRefreshAt = 0;
    const markConnected = () => {
      if (disconnectTimer !== null) {
        window.clearTimeout(disconnectTimer);
        disconnectTimer = null;
      }
      const recovered = wasSseConnectedRef.current && sseDisconnectedBanner;
      wasSseConnectedRef.current = true;
      setSseConnected(true);
      setSseDisconnectedBanner(false);
      if (recovered) void refreshAll();
    };
    const markDisconnected = () => {
      setSseConnected(false);
      if (disconnectTimer === null) {
        disconnectTimer = window.setTimeout(() => {
          setSseDisconnectedBanner(true);
        }, 3500);
      }
    };
    try {
      es = new EventSource('/api/stream');
      es.onopen = markConnected;
      es.onerror = markDisconnected;
      unsubscribeSnapshots = subscribeStatusSnapshots(es, (data) => {
        markConnected();
        if (data.status) setStatus((current) => mergeStatusSnapshot(current, data.status!));

          const now = Date.now();
          if (now - lastRefreshAt > 8000) {
            lastRefreshAt = now;
            void Promise.allSettled([
              api.getWorkflowRuns(),
              api.getPendingWorkflowApprovals(),
              api.getTasks({ limit: 200, approvalStatus: 'pending_approval' }),
            ]).then(([wr, pa, wt]) => {
              if (wr.status === 'fulfilled') setRuns(wr.value.runs ?? []);
              if (pa.status === 'fulfilled') setPendingApprovals(pa.value.approvals ?? []);
              if (wt.status === 'fulfilled') setPendingWriterTasks(wt.value.tasks ?? []);
            });
          }
      });
    } catch {
      markDisconnected();
    }
    const timer = window.setInterval(() => void refreshAll(), 20000);
    return () => {
      if (disconnectTimer !== null) window.clearTimeout(disconnectTimer);
      unsubscribeSnapshots?.();
      es?.close();
      window.clearInterval(timer);
    };
  }, [auth?.authenticated, refreshAll]);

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
  }, [openWorkflowRunId]);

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
          ...(opsChild ? { actor: lang === 'zh' ? '运维管家' : 'Ops Specialist' } : {}),
        });
      } catch { /* best-effort live progress */ }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 2500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [sending, lang]);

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
  }, [activeThreadId, hasPendingTaskCompletion]);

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

  async function loadMoreThreads() {
    const list = showArchivedThreads ? archivedThreads : threads;
    const pageSize = showArchivedThreads ? 200 : 500;
    if (loadingMoreThreads || list.length === 0 || list.length % pageSize !== 0) return;
    setLoadingMoreThreads(true);
    try {
      const res = await api.getChatThreads(showArchivedThreads ? 'archived' : 'active', {
        limit: pageSize,
        offset: list.length,
      });
      const incoming = res.threads ?? [];
      const apply = (prev: ChatThreadSummary[]) => {
        const seen = new Set(prev.map((t) => t.threadId));
        return [...prev, ...incoming.filter((t) => !seen.has(t.threadId))];
      };
      if (showArchivedThreads) setArchivedThreads(apply);
      else setThreads(apply);
    } catch { /* keep current threads */ } finally {
      setLoadingMoreThreads(false);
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
    }),
    [agents, teams, threads, archivedThreads, showArchivedThreads, threadQuery],
  );

  const persistExpandedKeys = useCallback((next: Set<string>) => {
    try {
      localStorage.setItem('kestreldock_chat_tree_expanded', JSON.stringify(Array.from(next)));
    } catch { /* ignore */ }
  }, []);

  const toggleTreeExpand = useCallback((key: string) => {
    setExpandedTreeKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      persistExpandedKeys(next);
      return next;
    });
  }, [persistExpandedKeys]);

  const ensureTreeExpanded = useCallback((key: string | null) => {
    if (!key) return;
    setExpandedTreeKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      persistExpandedKeys(next);
      return next;
    });
  }, [persistExpandedKeys]);

  function openNewAgentThread(agentId: string) {
    setWorkbench('chat');
    setComposerMode('agent');
    setSelectedAgentId(agentId);
    setActiveThreadId(null);
    activeThreadIdRef.current = null;
    setMessages([]);
    setHasEarlierMessages(false);
    setNextBeforeId(null);
    setSendError(null);
    ensureTreeExpanded(agentTreeKey(agentId));
  }

  function openAgentNode(agentId: string) {
    setWorkbench('chat');
    ensureTreeExpanded(agentTreeKey(agentId));
    if (composerMode === 'agent' && selectedAgentId === agentId && activeThreadId) {
      return;
    }
    openNewAgentThread(agentId);
  }

  function openNewGroupThread(groupId: string) {
    setWorkbench('chat');
    setComposerMode('team');
    setSelectedTeamId(groupId);
    setActiveThreadId(null);
    activeThreadIdRef.current = null;
    setMessages([]);
    setHasEarlierMessages(false);
    setNextBeforeId(null);
    setSendError(null);
    ensureTreeExpanded(groupTreeKey(groupId));
  }

  function openGroupNode(groupId: string) {
    setWorkbench('chat');
    ensureTreeExpanded(groupTreeKey(groupId));
    const groupThreads = threads.filter((t) => !t.archived && t.targetKind === 'team' && t.targetId === groupId);
    if (groupThreads.length === 1) {
      void selectThread(groupThreads[0]!.threadId);
      return;
    }
    if (composerMode === 'team' && groupChatTeamId === groupId && activeThreadId) {
      return;
    }
    openNewGroupThread(groupId);
  }

  async function handleAgentNodeMenuAction(agentId: string, action: NodeMenuAction) {
    if (action === 'new_thread') {
      openNewAgentThread(agentId);
      return;
    }
    if (action === 'edit') {
      setQuickAgentModal({ mode: 'edit', agentId });
      return;
    }
    if (action === 'memory') {
      setQuickAgentModal({ mode: 'memory', agentId });
      return;
    }
    if (action === 'toggle_pin') {
      const ag = agents.find((a) => a.id === agentId);
      const label = ag?.nickname || ag?.name || ag?.description || agentId;
      const nextPinned = ag?.chat_pinned === false;
      try {
        await api.updateAgentPersona(agentId, { chat_pinned: nextPinned });
        showToast(
          'ok',
          nextPinned
            ? (lang === 'zh' ? `已恢复常驻到助手列表：${label}` : `Pinned to sidebar: ${label}`)
            : (lang === 'zh' ? `已隐藏助手：${label}（可在底部「已隐藏/非常驻助手」中恢复）` : `Hidden from sidebar: ${label}`),
        );
        await refreshAll();
      } catch (err) {
        showToast('err', err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (action === 'delete') {
      const ag = agents.find((a) => a.id === agentId);
      const label = ag?.name || ag?.description || agentId;
      const ok = await confirmAction({
        title: lang === 'zh' ? '删除自定义 Agent' : 'Delete Custom Agent',
        message: lang === 'zh'
          ? `确定删除自定义 Agent「${label}」？该 Agent 的历史聊天记录将保留在「竞技场与历史记录」中。`
          : `Delete custom agent "${label}"? Historical chats will remain accessible under legacy history.`,
        danger: true,
        confirmLabel: lang === 'zh' ? '删除' : 'Delete',
      });
      if (!ok) return;
      try {
        await api.deleteAgent(agentId);
        showToast('ok', lang === 'zh' ? `已删除 Agent：${label}` : `Deleted agent: ${label}`);
        if (selectedAgentId === agentId) {
          const fallback = pickDefaultChatAgentId('', agents.filter((a) => a.id !== agentId));
          if (fallback) openNewAgentThread(fallback);
        }
        await refreshAll();
      } catch (err) {
        showToast('err', err instanceof Error ? err.message : String(err));
      }
    }
  }

  async function handleGroupNodeMenuAction(groupId: string, action: NodeMenuAction) {
    if (action === 'new_thread') {
      openNewGroupThread(groupId);
      return;
    }
    if (action === 'edit') {
      openGroupNode(groupId);
      setOpenGroupMembersNonce((n) => n + 1);
      return;
    }
    if (action === 'delete') {
      const tm = teams.find((x) => x.id === groupId);
      const label = tm?.name || groupId;
      const ok = await confirmAction({
        title: lang === 'zh' ? '删除 Agent 群聊' : 'Delete Agent Group',
        message: lang === 'zh'
          ? `确定删除群聊「${label}」？群内历史聊天记录仍会保留在底部历史记录中。`
          : `Delete group "${label}"? Past conversation logs will remain in legacy history.`,
        danger: true,
        confirmLabel: lang === 'zh' ? '删除群聊' : 'Delete group',
      });
      if (!ok) return;
      try {
        await api.deleteTeam(groupId);
        showToast('ok', lang === 'zh' ? `已删除群聊：${label}` : `Deleted group: ${label}`);
        if (composerMode === 'team' && groupChatTeamId === groupId) {
          const fallback = pickDefaultChatAgentId('', agents);
          if (fallback) openNewAgentThread(fallback);
        }
        await refreshAll();
      } catch (err) {
        showToast('err', err instanceof Error ? err.message : String(err));
      }
    }
  }

  useEffect(() => {
    void api.getChatThreads('archived')
      .then((r) => setArchivedThreads(r.threads ?? []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!showArchivedThreads) return;
    void api.getChatThreads('archived')
      .then((r) => setArchivedThreads(r.threads ?? []))
      .catch(() => {});
  }, [showArchivedThreads]);

  async function refreshSubagentProposals(threadId: string | null) {
    if (!threadId) {
      setSubagentProposals([]);
      subagentSigRef.current = '';
      return;
    }
    try {
      const res = await api.getSubagentProposals(threadId);
      if (activeThreadIdRef.current !== threadId) return;
      const next = res.proposals ?? [];
      subagentSigRef.current = subagentProposalSignature(next);
      setSubagentProposals(next);
    } catch { /* proposal polling is best-effort */ }
  }

  const hasRunningSubagentProposal = shouldPollSubagentProposals(subagentProposals);
  async function refreshSubagentGrants(threadId: string | null) {
    if (!threadId) {
      setSubagentSessionGrants([]);
      return;
    }
    try {
      const res = await api.getThreadSubagentGrants(threadId);
      if (activeThreadIdRef.current !== threadId) return;
      setSubagentSessionGrants(res.grants ?? []);
    } catch { /* best-effort */ }
  }

  useEffect(() => {
    if (!activeThreadId) {
      subagentSigRef.current = '';
      setSubagentProposals([]);
      setSubagentSessionGrants([]);
      return;
    }
    void refreshSubagentGrants(activeThreadId);
  }, [activeThreadId]);

  useEffect(() => {
    if (!activeThreadId || !hasRunningSubagentProposal) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void (async () => {
        try {
          const res = await api.getSubagentProposals(activeThreadId);
          if (cancelled || activeThreadIdRef.current !== activeThreadId) return;
          const next = res.proposals ?? [];
          const nextSig = subagentProposalSignature(next);
          const changed = subagentSigRef.current !== nextSig;
          subagentSigRef.current = nextSig;
          setSubagentProposals(next);
          if (changed) {
            const mres = await api.getChatMessages(activeThreadId);
            if (!cancelled && activeThreadIdRef.current === activeThreadId && mres.messages) setMessages(normalizeChatMessages(mres.messages));
          }
        } catch { /* keep polling while proposal is running */ }
      })();
    }, 2000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [activeThreadId, hasRunningSubagentProposal]);

  async function handleSubagentProposalDecision(proposalId: string, decision: 'approve' | 'inline' | 'cancel', selectedItemIds?: string[], rememberSession?: boolean) {
    setSubagentBusyId(proposalId);
    setSendError(null);
    try {
      const res = await api.decideSubagentProposal(proposalId, {
        decision,
        ...(selectedItemIds !== undefined ? { selected_item_ids: selectedItemIds } : {}),
        ...(rememberSession ? { remember_session: true } : {}),
      });
      const tid = activeThreadId;
      if (tid && decision !== 'cancel' && res.started !== false) {
        const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        for (let i = 0; i < 80; i += 1) {
          const [pres, mres] = await Promise.all([
            api.getSubagentProposals(tid).catch(() => null),
            api.getChatMessages(tid).catch(() => null),
          ]);
          if (activeThreadIdRef.current !== tid) return;
          const list = pres?.proposals ?? [];
          if (pres) {
            subagentSigRef.current = subagentProposalSignature(list);
            setSubagentProposals(list);
          }
          const msgs = mres?.messages;
          if (msgs) setMessages(normalizeChatMessages(msgs));
          const p = list.find((x) => x.proposalId === proposalId);
          const terminal = Boolean(p && p.status !== 'pending' && p.status !== 'running');
          if (terminal && (!msgs || hasProposalCompletionMessage(proposalId, msgs))) break;
          await sleep(700);
        }
        await refreshSubagentGrants(tid);
      } else {
        await Promise.all([refreshSubagentProposals(tid), refreshSubagentGrants(tid)]);
        if (tid && activeThreadIdRef.current === tid) {
          const reloaded = await api.getChatMessages(tid);
          if (reloaded.messages && activeThreadIdRef.current === tid) setMessages(normalizeChatMessages(reloaded.messages));
        }
      }
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Subagent decision failed');
    } finally {
      setSubagentBusyId(null);
    }
  }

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

  async function refreshThreadLists() {
    const [act, arch] = await Promise.all([api.getChatThreads('active', { limit: 500 }), api.getChatThreads('archived')]);
    setThreads(act.threads ?? []);
    setArchivedThreads(arch.threads ?? []);
  }

  async function handleThreadMenuAction(th: ChatThreadSummary, action: ThreadMenuAction, title?: string) {
    try {
      if (action === 'rename') {
        if (!title?.trim()) return;
        await api.updateChatThread(th.threadId, { title: title.trim() });
        await refreshThreadLists();
        return;
      }
      if (action === 'archive' || action === 'unarchive') {
        await api.updateChatThread(th.threadId, { archived: action === 'archive' });
        await refreshThreadLists();
        return;
      }
      if (action === 'unlink_project') {
        await api.updateChatThread(th.threadId, { project_id: null });
        await refreshThreadLists();
        return;
      }
      if (action === 'link_project' || action === 'convert_project') {
        const nonArchivedProjects = projects.filter((p) => !(p as { archived?: boolean }).archived);
        const linked = th.projectId ? nonArchivedProjects.find((p) => p.id === th.projectId) : undefined;
        setProjDlgSelectedId(linked?.id ?? th.projectId ?? nonArchivedProjects[0]?.id ?? '');
        setProjDlgName((th.title ?? '').slice(0, 60));
        setProjDlgPath(th.lastWorkspace || linked?.root_path || nonArchivedProjects[0]?.root_path || '');
        setProjDlgError(null);
        setProjectDialog({ mode: action === 'link_project' ? 'link' : 'convert', thread: th });
        return;
      }
      if (action === 'delete') {
        openDeleteDialog(th);
      }
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to update conversation');
    }
  }

  async function loadDeletePreview(threadId: string) {
    setDeletePreviewLoading(true);
    try {
      const p = await api.getChatThreadDeletionPreview(threadId, 'cleanup');
      setDeletePreview(p);
      setDeleteError(null);
    } catch (err) {
      setDeletePreview(null);
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletePreviewLoading(false);
    }
  }

  function openDeleteDialog(th: ChatThreadSummary) {
    setDeleteMode('chat_only');
    setDeleteError(null);
    setDeletePreview(null);
    setDeleteThreadTarget(th);
    void loadDeletePreview(th.threadId);
  }

  async function cancelBackgroundForDelete() {
    if (!deleteThreadTarget || threadActionBusy) return;
    setThreadActionBusy(true);
    try {
      await api.cancelChatThreadTasks(deleteThreadTarget.threadId);
      await loadDeletePreview(deleteThreadTarget.threadId);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setThreadActionBusy(false);
    }
  }

  async function executeDeleteThread() {
    if (!deleteThreadTarget || threadActionBusy) return;
    setThreadActionBusy(true);
    setDeleteError(null);
    try {
      await api.deleteChatThread(deleteThreadTarget.threadId, {
        mode: deleteMode,
      });
      if (activeThreadId === deleteThreadTarget.threadId) {
        setActiveThreadId(null);
        setMessages([]);
        setHasEarlierMessages(false);
        setNextBeforeId(null);
        setSubagentProposals([]);
      }
      setDeleteThreadTarget(null);
      await refreshThreadLists();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : '删除失败');
      await loadDeletePreview(deleteThreadTarget.threadId);
    } finally {
      setThreadActionBusy(false);
    }
  }

  async function submitProjectDialog() {
    if (!projectDialog || threadActionBusy) return;
    setProjDlgError(null);
    setThreadActionBusy(true);
    try {
      if (projectDialog.mode === 'link') {
        if (!projDlgSelectedId) {
          setProjDlgError(lang === 'zh' ? '请选择要关联的项目' : 'Choose a project');
          return;
        }
        await api.updateChatThread(projectDialog.thread.threadId, { project_id: projDlgSelectedId });
      } else {
        const name = projDlgName.trim();
        const path = projDlgPath.trim();
        if (!name || !path) {
          setProjDlgError(lang === 'zh' ? '项目名称与目录路径均不能为空' : 'Project name and path are required');
          return;
        }
        const baseSlug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || 'project';
        const newId = `${baseSlug}-${Date.now().toString(36).slice(-5)}`;
        const created = (await api.createProject({
          id: newId,
          title: name,
          path,
          action: 'attach',
        })) as { project?: { id?: string } };
        const createdId = created.project?.id ?? newId;
        await api.updateChatThread(projectDialog.thread.threadId, { project_id: createdId });
        const pres = await api.getProjects();
        setProjects(pres.projects ?? []);
      }
      setProjectDialog(null);
      await refreshThreadLists();
    } catch (err) {
      setProjDlgError(err instanceof Error ? err.message : String(err));
    } finally {
      setThreadActionBusy(false);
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

  const commandActions = useMemo<CommandPaletteAction[]>(() => {
    const base: CommandPaletteAction[] = [
      {
        id: 'act-new-chat',
        label: lang === 'zh' ? '在当前 Agent/群聊下新建会话' : 'New chat under current Agent/Group',
        group: 'Action',
        onSelect: () => {
          if (composerMode === 'team' && groupChatTeamId) openNewGroupThread(groupChatTeamId);
          else openNewAgentThread(selectedAgentId || 'general-assistant');
        },
      },
      {
        id: 'act-create-agent',
        label: lang === 'zh' ? '添加自定义 Agent 助手' : 'Add Custom Agent',
        group: 'Action',
        onSelect: () => setQuickAgentModal({ mode: 'create' }),
      },
      {
        id: 'act-create-group',
        label: lang === 'zh' ? '创建 Agent 群聊' : 'Create Agent Group',
        group: 'Action',
        onSelect: () => setCreateGroupOpen(true),
      },
      {
        id: 'act-inbox',
        label: `${t(lang, 'inbox')} (${inboxCount})`,
        group: 'Action',
        onSelect: openInboxDrawer,
      },
      { id: 'nav-work', label: t(lang, 'wbWork'), group: 'Workbench', onSelect: () => navigateTo('work') },
      { id: 'nav-wf', label: t(lang, 'wbWorkflows'), group: 'Workbench', onSelect: () => navigateTo('workflows') },
      { id: 'nav-ag', label: t(lang, 'wbAgents'), group: 'Workbench', onSelect: () => navigateTo('agents') },
      { id: 'nav-fl', label: t(lang, 'wbFleet'), group: 'Workbench', onSelect: () => navigateTo('fleet') },
      { id: 'nav-st', label: t(lang, 'wbSettings'), group: 'Workbench', onSelect: () => navigateTo('settings') },
      { id: 'sub-upgrade', label: lang === 'zh' ? '节点升级与同步' : 'Node Upgrades & Sync', sub: 'Fleet', group: 'Quick Jump', onSelect: () => navigateTo('fleet', 'upgrade') },
      { id: 'sub-storage', label: lang === 'zh' ? '资源监控与磁盘清理' : 'Resource Monitor & Disk Cleanup', sub: 'Fleet', group: 'Quick Jump', onSelect: () => navigateTo('fleet', 'storage') },
      { id: 'sub-ops', label: lang === 'zh' ? '运维自动化与白名单' : 'Ops Automation & Whitelist', sub: 'Fleet', group: 'Quick Jump', onSelect: () => navigateTo('fleet', 'ops_automation') },
      { id: 'sub-sched', label: lang === 'zh' ? '定时任务管理' : 'Schedules', sub: 'Agents', group: 'Quick Jump', onSelect: () => navigateTo('agents', 'schedules') },
      { id: 'sub-teams', label: lang === 'zh' ? '团队与群聊配置' : 'Teams & Group Chat', sub: 'Agents', group: 'Quick Jump', onSelect: () => navigateTo('agents', 'teams') },
      { id: 'sub-models', label: lang === 'zh' ? '默认模型与后端（基础设置）' : 'Default Model & Backends', sub: 'Settings', group: 'Quick Jump', onSelect: () => navigateTo('settings', 'models') },
      { id: 'sub-routing', label: lang === 'zh' ? '能力槽位路由与探活（高级）' : 'Capability Routing & Probing', sub: 'Settings', group: 'Quick Jump', onSelect: () => navigateTo('settings', 'routing') },
      { id: 'sub-roles', label: lang === 'zh' ? '角色权限蓝图（高级）' : 'Role Blueprints', sub: 'Settings', group: 'Quick Jump', onSelect: () => navigateTo('settings', 'roles') },
      { id: 'sub-workers', label: lang === 'zh' ? '外部执行器 (Workers)' : 'External Workers', sub: 'Settings', group: 'Quick Jump', onSelect: () => navigateTo('settings', 'workers') },
      { id: 'sub-mcp', label: lang === 'zh' ? 'MCP 服务管理' : 'MCP Servers', sub: 'Settings', group: 'Quick Jump', onSelect: () => navigateTo('settings', 'mcp') },
      { id: 'sub-sessions', label: lang === 'zh' ? '会话管理' : 'Sessions', sub: 'Work', group: 'Quick Jump', onSelect: () => navigateTo('work', 'sessions') },
      { id: 'sub-projects', label: lang === 'zh' ? '项目工作区管理' : 'Projects', sub: 'Work', group: 'Quick Jump', onSelect: () => navigateTo('work', 'projects') },
      {
        id: 'act-ui-mode',
        label: uiMode === 'simple'
          ? (lang === 'zh' ? '界面模式：切换到专业模式（展开全部工作台与高级设置）' : 'UI Mode: Switch to Pro Mode')
          : (lang === 'zh' ? '界面模式：切换到简洁模式（聚焦日常对话与基础设置）' : 'UI Mode: Switch to Simple Mode'),
        group: 'Preference',
        onSelect: () => changeUiMode(uiMode === 'simple' ? 'pro' : 'simple'),
      },
      {
        id: 'act-theme',
        label: `Theme: ${theme === 'dark' ? 'Light' : 'Dark'}`,
        group: 'Preference',
        onSelect: () => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark')),
      },
      {
        id: 'act-lang',
        label: `Language: ${lang === 'zh' ? 'English' : '简体中文'}`,
        group: 'Preference',
        onSelect: () => setLang((prev) => (prev === 'zh' ? 'en' : 'zh')),
      },
    ];
    for (const wf of workflows.slice(0, 6)) {
      base.push({
        id: `wf-${wf.workflowId}`,
        label: wf.name || wf.workflowId,
        sub: `Workflow · v${wf.latestPublishedVersion ?? wf.latestVersion ?? '-'}`,
        group: 'Workflow',
        onSelect: () => setWorkbench('workflows'),
      });
    }
    for (const ag of chatAgents.slice(0, 8)) {
      base.push({
        id: `ag-${ag.id}`,
        label: ag.name || ag.id,
        sub: `Agent · ${ag.role ?? ''}`,
        group: 'Agent',
        onSelect: () => openAgentNode(ag.id),
      });
    }
    for (const tm of teams.slice(0, 8)) {
      base.push({
        id: `grp-${tm.id}`,
        label: tm.name || tm.id,
        sub: `${lang === 'zh' ? '群聊' : 'Group'} · ${tm.members?.length ?? 0}`,
        group: lang === 'zh' ? '群聊' : 'Group',
        onSelect: () => openGroupNode(tm.id),
      });
    }
    return base;
  }, [chatAgents, teams, inboxCount, lang, openInboxDrawer, theme, uiMode, changeUiMode, workflows, composerMode, groupChatTeamId, selectedAgentId]);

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
        <div class="rail-threads">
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
            onAgentMenuAction={(aid, act) => void handleAgentNodeMenuAction(aid, act)}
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

        <div class="rail-workbenches">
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
          <div class="rail-foot-mode" data-ui-mode-switcher>
            <div class="seg-group" role="group" aria-label={lang === 'zh' ? '界面模式' : 'UI Mode'} style={{ width: '100%' }}>
              <button
                type="button"
                class={`seg-btn ${uiMode === 'simple' ? 'active' : ''}`}
                data-ui-mode="simple"
                style={{ flex: 1 }}
                title={lang === 'zh' ? '简洁模式：聚焦日常助手、群聊、工作流与基础设置' : 'Simple Mode: everyday chat, workflows, and basic settings'}
                onClick={() => changeUiMode('simple')}
              >
                {lang === 'zh' ? '简洁模式' : 'Simple'}
              </button>
              <button
                type="button"
                class={`seg-btn ${uiMode === 'pro' ? 'active' : ''}`}
                data-ui-mode="pro"
                style={{ flex: 1 }}
                title={lang === 'zh' ? '专业模式：展开多节点运维、任务审计、外部执行器与角色蓝图' : 'Pro Mode: full fleet ops, tasks, workers, and role blueprints'}
                onClick={() => changeUiMode('pro')}
              >
                {lang === 'zh' ? '专业模式' : 'Pro'}
              </button>
            </div>
          </div>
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
            <button
              type="button"
              class="pill-btn"
              data-topbar-ui-mode
              onClick={() => changeUiMode(uiMode === 'simple' ? 'pro' : 'simple')}
              title={uiMode === 'simple'
                ? (lang === 'zh' ? '当前为简洁模式，点击切换到专业模式' : 'Simple mode active; click for Pro mode')
                : (lang === 'zh' ? '当前为专业模式，点击切回简洁模式' : 'Pro mode active; click for Simple mode')}
            >
              {uiMode === 'simple' ? (lang === 'zh' ? '简洁' : 'Simple') : (lang === 'zh' ? '专业' : 'Pro')}
            </button>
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
              onOpenModelSetup={() => navigateTo('settings', 'models')}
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
                  onDistillWorkflow={activeThreadId && messages.length > 0 ? async () => {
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
                  } : undefined}
                  onCaptureEvalCase={activeThreadId && messages.length > 0 ? async () => {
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
                  } : undefined}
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
                    onDistillWorkflow={activeThreadId && messages.length > 0 ? async () => {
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
                    } : undefined}
                    onCaptureEvalCase={activeThreadId && messages.length > 0 ? async () => {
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
                    } : undefined}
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
        <div
          class="kdk-modal-backdrop"
          data-delete-thread-modal={deleteThreadTarget.threadId}
          onClick={(e) => { if (e.target === e.currentTarget && !threadActionBusy) setDeleteThreadTarget(null); }}
        >
          <div class="kdk-modal-card" role="dialog" aria-modal="true" style={{ inlineSize: 'min(500px, 94vw)' }}>
            <h3 style={{ margin: '0 0 10px', fontSize: '15px' }}>{lang === 'zh' ? '删除对话与数据' : 'Delete conversation & data'}</h3>
            <p style={{ margin: '0 0 10px', fontSize: '13px', color: 'var(--text-secondary)' }}>
              {deleteThreadTarget.title ?? deleteThreadTarget.threadId}
            </p>

            {deletePreview && (
              <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '8px' }}>
                {lang === 'zh' ? '可归属本对话的执行任务数' : 'Attributable tasks'}：{deletePreview.attributable_task_count}
                {deletePreview.bound ? (lang === 'zh' ? ' · 已绑定专属执行会话' : ' · Bound session') : ''}
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '12.5px' }}>
              <label style={{ display: 'flex', gap: '8px', alignItems: 'flex-start', cursor: 'pointer' }}>
                <input type="radio" name="chat-del-mode" data-delete-mode-option="chat_only" checked={deleteMode === 'chat_only'} onChange={() => { setDeleteMode('chat_only'); setDeleteError(null); }} />
                <span>
                  <strong>{lang === 'zh' ? '仅删除聊天记录（默认）' : 'Delete chat messages only (default)'}</strong>
                  <div style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>{lang === 'zh' ? '保留执行会话、任务审计记录和本地文件；会自动停止仍在运行的子代理任务并防止后台回复重新写入。' : 'Keeps task runs and files; stops running subagents and prevents late replies.'}</div>
                </span>
              </label>

              <label style={{ display: 'flex', gap: '8px', alignItems: 'flex-start', cursor: 'pointer' }}>
                <input type="radio" name="chat-del-mode" data-delete-mode-option="cleanup" disabled={(deletePreview?.blockers?.length ?? 0) > 0} checked={deleteMode === 'cleanup'} onChange={() => { setDeleteMode('cleanup'); setDeleteError(null); }} />
                <span>
                  <strong>{lang === 'zh' ? '删除聊天并清理运行产物（安全隔离）' : 'Delete chat & quarantine run files'}</strong>
                  <div style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>{lang === 'zh' ? '运行文件移入隔离区（可恢复），删除绑定会话并保留任务审计记录；绝不触碰其它聊天的任务。' : 'Run files quarantined (recoverable); task audit rows kept.'}</div>
                </span>
              </label>

              <label style={{ display: 'flex', gap: '8px', alignItems: 'flex-start', cursor: 'pointer' }}>
                <input type="radio" name="chat-del-mode" data-delete-mode-option="all" disabled={(deletePreview?.blockers?.length ?? 0) > 0} checked={deleteMode === 'all'} onChange={() => { setDeleteMode('all'); setDeleteError(null); }} />
                <span>
                  <strong style={{ color: 'var(--err)' }}>{lang === 'zh' ? '永久删除聊天与全部运行数据（不可恢复）' : 'Permanently delete all data'}</strong>
                  <div style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>{lang === 'zh' ? '在清理文件同时物理删除关联任务记录、指标与上下文数据。' : 'Permanently removes task rows, metrics, and context data.'}</div>
                </span>
              </label>
            </div>

            {deletePreviewLoading && <div style={{ marginTop: '8px', fontSize: '12px', color: 'var(--text-muted)' }}>{lang === 'zh' ? '正在读取删除预览…' : 'Loading preview…'}</div>}

            {(deletePreview?.blockers?.length ?? 0) > 0 && (
              <div data-chat-delete-blockers class="status-chip warn" style={{ display: 'block', marginTop: '10px', whiteSpace: 'normal' }}>
                <div>{lang === 'zh' ? `检测到 ${deletePreview!.blockers.length} 个运行中/待审批任务，清理产物前需先处理（仍可直接选「仅删除聊天记录」）：` : 'Active tasks block file cleanup (chat-only delete is still available).'}</div>
                <button type="button" class="pill-btn" data-cancel-bg-tasks style={{ marginTop: '6px' }} disabled={threadActionBusy} onClick={() => void cancelBackgroundForDelete()}>
                  {lang === 'zh' ? '先取消后台任务并刷新预览' : 'Cancel background tasks & refresh'}
                </button>
              </div>
            )}

            {deleteMode === 'all' && (
              <div data-chat-all-warning class="status-chip err" style={{ display: 'block', marginTop: '10px', whiteSpace: 'normal' }}>
                {lang === 'zh' ? '此操作不可恢复：将永久删除关联任务记录、指标与上下文数据并移除聊天记录（文件移入隔离区）。' : 'Irreversible: removes task rows, metrics, context and chat records.'}
              </div>
            )}

            {deleteError && <div data-chat-delete-error class="status-chip err" style={{ display: 'block', marginTop: '10px', whiteSpace: 'normal' }}>{deleteError}</div>}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px' }}>
              <button type="button" class="pill-btn" disabled={threadActionBusy} onClick={() => setDeleteThreadTarget(null)}>
                {lang === 'zh' ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                class="pill-btn"
                data-delete-thread-confirm
                disabled={!canConfirmChatThreadDeletion({ mode: deleteMode, preview: deletePreview, previewLoading: deletePreviewLoading, busy: threadActionBusy })}
                style={{ background: '#dc2626', color: '#fff', borderColor: '#dc2626' }}
                onClick={() => void executeDeleteThread()}
              >
                {threadActionBusy ? (lang === 'zh' ? '处理中…' : 'Working…') : (deleteMode === 'chat_only' ? (lang === 'zh' ? '删除聊天记录' : 'Delete chat') : (deleteMode === 'cleanup' ? (lang === 'zh' ? '清理并删除' : 'Clean & delete') : (lang === 'zh' ? '永久删除' : 'Delete permanently')))}
              </button>
            </div>
          </div>
        </div>
      )}

      {projectDialog && (
        <div
          class="kdk-modal-backdrop"
          onClick={(e) => { if (e.target === e.currentTarget && !threadActionBusy) setProjectDialog(null); }}
        >
          <div class="kdk-modal-card" role="dialog" aria-modal="true" data-project-modal={projectDialog.mode} style={{ inlineSize: 'min(460px, 94vw)' }}>
            <h3 style={{ margin: '0 0 12px', fontSize: '15px' }}>
              {projectDialog.mode === 'link'
                ? (lang === 'zh' ? '关联到已有项目' : 'Move to project')
                : (lang === 'zh' ? '将会话转为新项目' : 'Convert to new project')}
            </h3>

            {projectDialog.mode === 'link' ? (
              projects.filter((p) => !(p as { archived?: boolean }).archived).length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <label class="field-label">{lang === 'zh' ? '选择项目' : 'Select project'}</label>
                  <select
                    class="field-input"
                    data-project-link-select
                    value={projDlgSelectedId}
                    onChange={(e) => setProjDlgSelectedId((e.currentTarget as HTMLSelectElement).value)}
                  >
                    {projects.filter((p) => !(p as { archived?: boolean }).archived).map((p) => (
                      <option key={p.id} value={p.id}>{p.title || p.name || p.id}</option>
                    ))}
                  </select>
                  <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>
                    {lang === 'zh' ? '关联后在该会话发送消息且未手动指定工作区时，会默认使用项目目录。' : 'New messages in this thread default to the project workspace unless overridden.'}
                  </div>
                </div>
              ) : (
                <div style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>{lang === 'zh' ? '暂无可用项目，请先选择「转为新项目」。' : 'No projects yet; convert to a new project instead.'}</div>
              )
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label class="field-label">{lang === 'zh' ? '项目名称' : 'Project name'}</label>
                  <input class="field-input" data-convert-name type="text" value={projDlgName} onInput={(e) => setProjDlgName((e.currentTarget as HTMLInputElement).value)} />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label class="field-label">{lang === 'zh' ? '项目目录（须已存在且在允许工作区范围内）' : 'Project directory'}</label>
                  <input class="field-input mono" data-convert-path type="text" value={projDlgPath} onInput={(e) => setProjDlgPath((e.currentTarget as HTMLInputElement).value)} placeholder="/path/to/project" />
                </div>
                <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                  {lang === 'zh' ? '将挂载该目录为一个新的 KestrelDock 项目，并把当前会话关联到该项目。' : 'Attaches this directory as a KestrelDock project and links the conversation to it.'}
                </div>
              </div>
            )}

            {projDlgError && (
              <div data-project-error style={{ marginTop: '10px', fontSize: '12px', color: 'var(--err)' }}>{projDlgError}</div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px' }}>
              <button type="button" class="pill-btn" disabled={threadActionBusy} onClick={() => setProjectDialog(null)}>
                {lang === 'zh' ? '取消' : 'Cancel'}
              </button>
              <button type="button" class="pill-btn primary" data-project-confirm disabled={threadActionBusy} onClick={() => void submitProjectDialog()}>
                {threadActionBusy ? (lang === 'zh' ? '处理中…' : 'Working…') : (lang === 'zh' ? '确定' : 'Confirm')}
              </button>
            </div>
          </div>
        </div>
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

      <GlobalFeedbackHost zh={lang === 'zh'} />
    </div>
  );
}
