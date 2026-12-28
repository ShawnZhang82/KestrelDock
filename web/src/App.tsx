import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { AuthGate } from './components/AuthGate';
import { CommandPalette, type CommandPaletteAction } from './components/CommandPalette';
import { ConversationStage } from './components/ConversationStage';
import { FleetHealthPopover } from './components/FleetHealthPopover';
import { type DrawerPayload, InspectorDrawer } from './components/InspectorDrawer';
import { AgentsWorkbench } from './features/agents/AgentsWorkbench';
import { getAgentActionPolicy } from './features/agents/agent-lifecycle';
import { isDailyChatAgent, normalizeChatMessages, normalizeTeamSummaries, pickDefaultChatAgentId, resetForAgentChat, resolveAppendableThreadId, resolveThreadTargetAgent, attachChildRunsToLastAssistant, canSubmitDailyAgentChat } from './lib/domain-normalizers';
import type { OmniSubmitPayload } from './features/chat/OmniComposer';
import { FleetWorkbench } from './features/fleet/FleetWorkbench';
import { WorkWorkbench } from './features/work/WorkWorkbench';
import { SettingsWorkbench, type SettingsTab } from './features/settings/SettingsWorkbench';
import { WorkflowsWorkbench } from './features/workflows/WorkflowsWorkbench';
import { WorkflowRunDetailModal } from './features/workflows/WorkflowRunDetailModal';
import { ArenaRunDetailModal } from './components/ArenaRunDetailModal';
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
  type TaskSummary,
  type TeamSummary,
  type WorkflowCatalogSummary,
  type WorkflowRunSummary,
} from './lib/api';
import { mergeStatusSnapshot, normalizeNodesResponse, normalizeStatusSnapshot } from './lib/dashboard-data';
import { subscribeStatusSnapshots } from './lib/status-stream';
import { shouldPollSubagentProposals, subagentProposalSignature } from './lib/subagent-cards';
import { detectLang, type Lang, t } from './lib/i18n';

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
  const [lang, setLang] = useState<Lang>(detectLang);
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [workbench, setWorkbench] = useState<WorkbenchId>('chat');
  const [hubContextNode, setHubContextNode] = useState<{ nodeId: string | null; nonce: number }>({ nodeId: null, nonce: 0 });
  const [settingsTabRequest, setSettingsTabRequest] = useState<{ tab: SettingsTab; nonce: number; highlightCapability?: string } | undefined>(undefined);
  const [activeTeamRunId, setActiveTeamRunId] = useState<string | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [fleetPopoverOpen, setFleetPopoverOpen] = useState(false);
  const [drawer, setDrawer] = useState<DrawerPayload>(null);
  const [activeWorkflowRunDetailId, setActiveWorkflowRunDetailId] = useState<string | null>(null);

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
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowCatalogSummary[]>([]);
  const [runs, setRuns] = useState<WorkflowRunSummary[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<PendingApprovalItem[]>([]);
  const [openIncidents, setOpenIncidents] = useState<IncidentSummary[]>([]);
  const [threads, setThreads] = useState<ChatThreadSummary[]>([]);
  const [threadQuery, setThreadQuery] = useState('');
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [subagentProposals, setSubagentProposals] = useState<SubagentProposalView[]>([]);
  const [subagentBusyId, setSubagentBusyId] = useState<string | null>(null);
  const subagentSigRef = useRef<string>('');
  const activeThreadIdRef = useRef<string | null>(activeThreadId);
  activeThreadIdRef.current = activeThreadId;
  const [selectedAgentId, setSelectedAgentId] = useState<string>('');
  const [selectedNodeId, setSelectedNodeId] = useState<string>('auto');
  const [sending, setSending] = useState(false);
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
      const [st, nd, ag, tm, rg, sk, mc, sc, pr, tk, wf, wr, pa, inc, th] = await Promise.allSettled([
        api.getStatus(),
        api.getNodes(),
        api.getAgentsCatalog(),
        api.getTeams(),
        api.getRoleGroups(),
        api.getSkills(),
        api.getMcpServers(),
        api.getSchedules(),
        api.getProjects(),
        api.getTasks(),
        api.getWorkflows(),
        api.getWorkflowRuns(),
        api.getPendingWorkflowApprovals(),
        api.getOpenIncidents(),
        api.getChatThreads(),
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
      }
      if (tm.status === 'fulfilled') setTeams(normalizeTeamSummaries(tm.value.teams));
      if (rg.status === 'fulfilled') setRoleGroups(rg.value.groups ?? []);
      if (sk.status === 'fulfilled') setSkills(sk.value.skills ?? []);
      if (mc.status === 'fulfilled') setMcpServers(mc.value.servers ?? []);
      if (sc.status === 'fulfilled') setSchedules(sc.value.schedules ?? []);
      if (pr.status === 'fulfilled') setProjects(pr.value.projects ?? []);
      if (tk.status === 'fulfilled') setTasks(tk.value.tasks ?? []);
      if (wf.status === 'fulfilled') setWorkflows(wf.value.workflows ?? []);
      if (wr.status === 'fulfilled') setRuns(wr.value.runs ?? []);
      if (pa.status === 'fulfilled') setPendingApprovals(pa.value.approvals ?? []);
      if (inc.status === 'fulfilled') setOpenIncidents(inc.value.incidents ?? []);
      if (th.status === 'fulfilled') setThreads(th.value.threads ?? []);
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
    let lastRefreshAt = 0;
    try {
      es = new EventSource('/api/stream');
      es.onopen = () => setSseConnected(true);
      es.onerror = () => setSseConnected(false);
      unsubscribeSnapshots = subscribeStatusSnapshots(es, (data) => {
        setSseConnected(true);
        if (data.status) setStatus((current) => mergeStatusSnapshot(current, data.status!));
          if (Array.isArray(data.tasks)) setTasks(data.tasks);
          const now = Date.now();
          if (now - lastRefreshAt > 8000) {
            lastRefreshAt = now;
            void Promise.allSettled([api.getWorkflowRuns(), api.getPendingWorkflowApprovals()]).then(([wr, pa]) => {
              if (wr.status === 'fulfilled') setRuns(wr.value.runs ?? []);
              if (pa.status === 'fulfilled') setPendingApprovals(pa.value.approvals ?? []);
            });
          }
      });
    } catch {
      setSseConnected(false);
    }
    const timer = window.setInterval(() => void refreshAll(), 20000);
    return () => {
      unsubscribeSnapshots?.();
      es?.close();
      window.clearInterval(timer);
    };
  }, [auth?.authenticated, refreshAll]);

  const pendingWriterTasks = useMemo(
    () => tasks.filter((tk) => tk.approval_status === 'pending_approval'),
    [tasks],
  );

  const inboxCount = pendingApprovals.length + pendingWriterTasks.length;

  const onlineNodesCount = useMemo(
    () => nodes.filter((n) => n.online !== false).length,
    [nodes],
  );

  const chatAgents = useMemo(() => agents.filter(isDailyChatAgent), [agents]);

  const filteredThreads = useMemo(() => {
    const q = threadQuery.trim().toLowerCase();
    if (!q) return threads;
    return threads.filter((th) =>
      `${th.title ?? ''} ${th.targetId ?? ''} ${th.threadId}`.toLowerCase().includes(q),
    );
  }, [threads, threadQuery]);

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
  useEffect(() => {
    if (!activeThreadId) {
      subagentSigRef.current = '';
      setSubagentProposals([]);
    }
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

  async function handleSubagentProposalDecision(proposalId: string, decision: 'approve' | 'inline' | 'cancel', selectedItemIds?: string[]) {
    setSubagentBusyId(proposalId);
    setSendError(null);
    try {
      await api.decideSubagentProposal(proposalId, {
        decision,
        ...(selectedItemIds !== undefined ? { selected_item_ids: selectedItemIds } : {}),
      });
      const tid = activeThreadId;
      await refreshSubagentProposals(tid);
      if (tid && activeThreadIdRef.current === tid) {
        const reloaded = await api.getChatMessages(tid);
        if (reloaded.messages && activeThreadIdRef.current === tid) setMessages(normalizeChatMessages(reloaded.messages));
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
    void refreshSubagentProposals(threadId);
    const targetAgent = resolveThreadTargetAgent(threads.find((thread) => thread.threadId === threadId));
    if (targetAgent && chatAgents.some((agent) => agent.id === targetAgent)) setSelectedAgentId(targetAgent);
    setSendError(null);
    try {
      const res = await api.getChatMessages(threadId);
      if (activeThreadIdRef.current === threadId) setMessages(normalizeChatMessages(res.messages));
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to load messages');
    }
  }

  async function handleDeleteThread(threadId: string, ev: Event) {
    ev.stopPropagation();
    try {
      await api.deleteChatThread(threadId);
      if (activeThreadId === threadId) {
        setActiveThreadId(null);
        setMessages([]);
      }
      void refreshAll();
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to delete thread');
    }
  }

  async function inspectRunById(runId: string) {
    const cached = runs.find((r) => r.runId === runId);
    if (cached) {
      setDrawer({ kind: 'workflow_run', run: cached });
      return;
    }
    try {
      const res = await api.getWorkflowRun(runId);
      if (res.run) setDrawer({ kind: 'workflow_run', run: res.run });
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to load workflow run');
    }
  }

  async function handleOmniSubmit(payload: OmniSubmitPayload) {
    if (payload.mode === 'agent' && !canSubmitDailyAgentChat(payload.agentId, chatAgents)) {
      setSendError(lang === 'zh' ? '当前选择的日常助手不可用，请重新选择或新建助手' : 'Selected daily assistant is unavailable; choose or create an assistant first');
      return;
    }
    setSending(true);
    setSendError(null);
    try {
      if (payload.mode === 'workflow') {
        let parsedInputs: Record<string, unknown> = { topic: payload.text };
        if (payload.text.trim().startsWith('{')) {
          try {
            parsedInputs = JSON.parse(payload.text) as Record<string, unknown>;
          } catch {
            parsedInputs = { topic: payload.text };
          }
        }
        const started = await api.startWorkflowRun(payload.workflowId, parsedInputs);
        if (started.run) {
          setDrawer({ kind: 'workflow_run', run: started.run });
        }
        void refreshAll();
        return;
      }

      setMessages((prev) => [...prev, { role: 'user', senderLabel: 'You', content: payload.text, createdAt: new Date().toISOString() }]);
      const appendThreadId = resolveAppendableThreadId(activeThreadId, threads, {
        ...payload,
        mode: payload.mode === 'team' ? 'team' : payload.mode === 'arena' ? 'arena' : 'agent',
      });
      const res = await api.sendChatMessage({
        ...(appendThreadId ? { thread_id: appendThreadId } : {}),
        target_kind: payload.mode,
        ...(payload.mode === 'agent' ? { target_id: payload.agentId } : {}),
        ...(payload.mode === 'team' ? { target_id: payload.teamId } : {}),
        ...(payload.mode === 'arena' ? { team_ids: payload.arenaTeamIds } : {}),
        message: payload.text,
        ...(payload.nodeId && payload.nodeId !== 'auto' ? { target_node: payload.nodeId } : {}),
        ...(payload.workspace ? { workspace: payload.workspace } : {}),
        ...(payload.allowRuntimeDelegation ? { allow_runtime_delegation: true } : {}),
      });
      const tid = res.thread_id ?? res.threadId ?? res.thread?.threadId ?? activeThreadId;
      if (tid) {
        setActiveThreadId(tid);
        const reloaded = await api.getChatMessages(tid);
        if (reloaded.messages) setMessages(attachChildRunsToLastAssistant(normalizeChatMessages(reloaded.messages), res.child_runs));
        await refreshSubagentProposals(tid);
      } else if (res.reply) {
        setMessages((prev) => attachChildRunsToLastAssistant([...prev, res.reply!], res.child_runs));
      }
      void refreshAll();
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setSending(false);
    }
  }

  async function handleChatStageDecision(runId: string, stageId: string, decision: 'approved' | 'rejected', note: string) {
    await api.approveWorkflowStage(runId, stageId, decision, note);
    if (activeThreadId) {
      const reloaded = await api.getChatMessages(activeThreadId);
      if (reloaded.messages) setMessages(normalizeChatMessages(reloaded.messages));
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
        label: t(lang, 'newChat'),
        group: 'Action',
        onSelect: () => {
          setWorkbench('chat');
          setActiveThreadId(null);
          setMessages([]);
        },
      },
      {
        id: 'act-inbox',
        label: `${t(lang, 'inbox')} (${inboxCount})`,
        group: 'Action',
        onSelect: openInboxDrawer,
      },
      { id: 'nav-work', label: t(lang, 'wbWork'), group: 'Workbench', onSelect: () => setWorkbench('work') },
      { id: 'nav-wf', label: t(lang, 'wbWorkflows'), group: 'Workbench', onSelect: () => setWorkbench('workflows') },
      { id: 'nav-ag', label: t(lang, 'wbAgents'), group: 'Workbench', onSelect: () => setWorkbench('agents') },
      { id: 'nav-fl', label: t(lang, 'wbFleet'), group: 'Workbench', onSelect: () => setWorkbench('fleet') },
      { id: 'nav-st', label: t(lang, 'wbSettings'), group: 'Workbench', onSelect: () => setWorkbench('settings') },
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
    for (const ag of agents.slice(0, 6)) {
      base.push({
        id: `ag-${ag.id}`,
        label: ag.name || ag.id,
        sub: `Agent · ${ag.role ?? ''}`,
        group: 'Agent',
        onSelect: () => {
          setSelectedAgentId(ag.id);
          setWorkbench('chat');
        },
      });
    }
    return base;
  }, [agents, inboxCount, lang, openInboxDrawer, theme, workflows]);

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

  return (
    <div class={`kdk-shell ${railCollapsed ? 'rail-collapsed' : ''}`}>
      <aside class="kdk-rail" aria-label="Primary Navigation">
        <div class="rail-header">
          <div class="brand-mark" aria-hidden="true">K</div>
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

        <div class="rail-primary-actions">
          <button
            type="button"
            class="new-chat-btn"
            onClick={() => {
              setWorkbench('chat');
              setActiveThreadId(null);
              setMessages([]);
            }}
          >
            <span>＋</span>
            <span class="rail-label">{t(lang, 'newChat')}</span>
          </button>
        </div>

        <button
          type="button"
          class={`rail-nav-item ${drawer?.kind === 'inbox' ? 'active' : ''}`}
          onClick={openInboxDrawer}
        >
          <span>📥</span>
          <span class="rail-label">{t(lang, 'inbox')}</span>
          <span class={`rail-badge ${inboxCount > 0 ? 'alert' : ''}`}>{inboxCount}</span>
        </button>

        <div class="rail-section-title">{t(lang, 'conversations')}</div>
        {!railCollapsed && threads.length > 3 && (
          <input
            class="thread-filter-input"
            type="search"
            value={threadQuery}
            onInput={(e) => setThreadQuery((e.currentTarget as HTMLInputElement).value)}
            placeholder={t(lang, 'filterThreads')}
          />
        )}
        <div class="rail-threads">
          {filteredThreads.length === 0 ? (
            <div style={{ padding: '6px 9px', fontSize: '12px', color: 'var(--text-muted)' }}>
              {t(lang, 'noThreads')}
            </div>
          ) : (
            filteredThreads.slice(0, 24).map((th) => (
              <div key={th.threadId} class="thread-row-wrap">
                <button
                  type="button"
                  class={`thread-item ${workbench === 'chat' && activeThreadId === th.threadId ? 'active' : ''}`}
                  onClick={() => void selectThread(th.threadId)}
                >
                  <span class="thread-title">{th.title || th.targetId || th.threadId}</span>
                </button>
                <button
                  type="button"
                  class="thread-del-btn"
                  title={t(lang, 'deleteThread')}
                  aria-label={t(lang, 'deleteThread')}
                  onClick={(ev) => void handleDeleteThread(th.threadId, ev)}
                >
                  ✕
                </button>
              </div>
            ))
          )}
        </div>

        <div class="rail-workbenches">
          <div class="rail-section-title" style={{ paddingTop: '2px' }}>{t(lang, 'workbenches')}</div>
          <button type="button" class={`rail-nav-item ${workbench === 'work' ? 'active' : ''}`} onClick={() => setWorkbench('work')}>
            <span>🗂</span>
            <span class="rail-label">{t(lang, 'wbWork')}</span>
          </button>
          <button type="button" class={`rail-nav-item ${workbench === 'workflows' ? 'active' : ''}`} onClick={() => setWorkbench('workflows')}>
            <span>⚡</span>
            <span class="rail-label">{t(lang, 'wbWorkflows')}</span>
            <span class="rail-badge">{workflows.length}</span>
          </button>
          <button type="button" class={`rail-nav-item ${workbench === 'agents' ? 'active' : ''}`} onClick={() => setWorkbench('agents')}>
            <span>🤖</span>
            <span class="rail-label">{t(lang, 'wbAgents')}</span>
            <span class="rail-badge">{agents.length}</span>
          </button>
          <button type="button" class={`rail-nav-item ${workbench === 'fleet' ? 'active' : ''}`} onClick={() => setWorkbench('fleet')}>
            <span>🖥</span>
            <span class="rail-label">{t(lang, 'wbFleet')}</span>
            <span class="rail-badge">{onlineNodesCount}/{nodes.length || 1}</span>
          </button>
          <button type="button" class={`rail-nav-item ${workbench === 'settings' ? 'active' : ''}`} onClick={() => setWorkbench('settings')}>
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
            <button
              type="button"
              class="pill-btn"
              onClick={() => setFleetPopoverOpen((v) => !v)}
              aria-expanded={fleetPopoverOpen}
            >
              <span class={`dot ${sseConnected ? 'ok' : 'warn'}`} />
              <span class="tabular">{onlineNodesCount}/{nodes.length || 1} {t(lang, 'fleetReady')}</span>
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
          onOpenFleet={() => setWorkbench('fleet')}
          onClose={() => setFleetPopoverOpen(false)}
        />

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
              sending={sending}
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
              activeThreadId={activeThreadId}
              subagentProposals={subagentProposals}
              subagentBusyId={subagentBusyId}
              onSubagentProposalDecision={handleSubagentProposalDecision}
            />
          )}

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
                setActiveThreadId(reset.activeThreadId);
                setMessages(reset.messages);
                setSelectedAgentId(agentId);
                setWorkbench('chat');
              }}
              onRefresh={() => void refreshAll()}
              onOpenCapabilityBinding={(capability) => {
                setSettingsTabRequest((prev) => ({ tab: 'models', nonce: (prev?.nonce ?? 0) + 1, highlightCapability: capability }));
                setWorkbench('settings');
              }}
              externalNodeId={hubContextNode.nodeId}
              nodeContextNonce={hubContextNode.nonce}
            />
          )}

          {hubContextNode.nodeId && (
            <div class="status-chip accent" data-hub-context-banner style={{ marginBottom: '10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
              <span>节点上下文过滤已激活：{hubContextNode.nodeId === 'all' ? '全部节点' : hubContextNode.nodeId}（会话管理与 Agent Runs 自动按此过滤）</span>
              <span style={{ display: 'flex', gap: '6px' }}>
                <button type="button" class="pill-btn" onClick={() => setWorkbench('work')}>去会话管理</button>
                <button type="button" class="pill-btn" onClick={() => setWorkbench('agents')}>去 Agent Runs</button>
                <button type="button" class="pill-btn" data-clear-hub-context onClick={() => setHubContextNode({ nodeId: null, nonce: Date.now() })}>清除过滤</button>
              </span>
            </div>
          )}

          {workbench === 'work' && (
            <WorkWorkbench lang={lang} externalNodeId={hubContextNode.nodeId} nodeContextNonce={hubContextNode.nonce} />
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
            />
          )}

          {workbench === 'settings' && (
            <SettingsWorkbench
              lang={lang}
              mcpServers={mcpServers}
              onRefresh={() => void refreshAll()}
              requestedTab={settingsTabRequest}
            />
          )}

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

      {activeWorkflowRunDetailId && (
        <WorkflowRunDetailModal
          runId={activeWorkflowRunDetailId}
          zh={lang === 'zh'}
          onClose={() => setActiveWorkflowRunDetailId(null)}
          onChanged={() => void refreshAll()}
          onPreviewArtifact={(art) => { setActiveWorkflowRunDetailId(null); setDrawer({ kind: 'artifact', artifact: art }); }}
        />
      )}

      {activeTeamRunId && (
        <ArenaRunDetailModal
          zh={lang === 'zh'}
          runId={activeTeamRunId}
          onClose={() => setActiveTeamRunId(null)}
          onChanged={() => void refreshAll()}
        />
      )}

      <CommandPalette
        open={cmdOpen}
        lang={lang}
        actions={commandActions}
        onClose={() => setCmdOpen(false)}
      />
    </div>
  );
}
