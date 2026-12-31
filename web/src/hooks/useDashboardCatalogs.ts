import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  api,
  type AgentSummary,
  type AuthSessionState,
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
  type TaskSummary,
  type TeamSummary,
  type WorkflowCatalogSummary,
  type WorkflowRunSummary,
} from '../lib/api';
import { defaultExpandedTreeKeys } from '../lib/chat-tree-model';
import { mergeStatusSnapshot, normalizeNodesResponse, normalizeStatusSnapshot } from '../lib/dashboard-data';
import { normalizeTeamSummaries, pickDefaultChatAgentId } from '../lib/domain-normalizers';
import { subscribeStatusSnapshots } from '../lib/status-stream';
import { computeModelReadiness, type ModelReadinessState } from '../features/settings/models/backend-form-model';

export interface UseDashboardCatalogsParams {
  showArchivedThreads: boolean;
  setSelectedAgentId: (updater: string | ((prev: string) => string)) => void;
  setExpandedTreeKeys: (updater: Set<string> | ((prev: Set<string>) => Set<string>)) => void;
}

/**
 * Top-level Dashboard session auth, 16-endpoint catalog hydration,
 * live `/api/stream` SSE subscription with reconnect banner, and thread list pagination.
 */
export function useDashboardCatalogs({
  showArchivedThreads,
  setSelectedAgentId,
  setExpandedTreeKeys,
}: UseDashboardCatalogsParams) {
  const treeExpandedInitRef = useRef(false);
  const wasSseConnectedRef = useRef(false);
  const sseDisconnectedRef = useRef(false);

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
  const [archivedThreads, setArchivedThreads] = useState<ChatThreadSummary[]>([]);
  const [loadingMoreThreads, setLoadingMoreThreads] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [sseDisconnectedBanner, setSseDisconnectedBanner] = useState(false);
  sseDisconnectedRef.current = sseDisconnectedBanner;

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
  }, [setExpandedTreeKeys, setSelectedAgentId]);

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
      const recovered = wasSseConnectedRef.current && sseDisconnectedRef.current;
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

  const refreshThreadLists = useCallback(async () => {
    const [act, arch] = await Promise.all([api.getChatThreads('active', { limit: 500 }), api.getChatThreads('archived')]);
    setThreads(act.threads ?? []);
    setArchivedThreads(arch.threads ?? []);
  }, []);

  const loadMoreThreads = useCallback(async () => {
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
  }, [archivedThreads, loadingMoreThreads, showArchivedThreads, threads]);

  return {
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
  };
}
