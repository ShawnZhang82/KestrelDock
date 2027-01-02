import { useCallback } from 'preact/hooks';
import { confirmAction, showToast } from '../components/GlobalFeedbackHost';
import type { NodeMenuAction } from '../features/chat/AgentChatTree';
import type { ComposerMode } from '../features/chat/OmniComposer';
import {
  api,
  type AgentSummary,
  type ChatMessageItem,
  type ChatThreadSummary,
  type TeamSummary,
} from '../lib/api';
import { agentTreeKey, groupTreeKey } from '../lib/chat-tree-model';
import type { ShellWorkbenchId } from '../lib/command-actions';
import { pickDefaultChatAgentId } from '../lib/domain-normalizers';
import type { Lang } from '../lib/i18n';

export interface UseChatTreeActionsParams {
  lang: Lang;
  agents: AgentSummary[];
  teams: TeamSummary[];
  threads: ChatThreadSummary[];
  composerMode: ComposerMode;
  selectedAgentId: string;
  groupChatTeamId: string;
  activeThreadId: string | null;
  activeThreadIdRef: { current: string | null };
  setExpandedTreeKeys: (updater: Set<string> | ((prev: Set<string>) => Set<string>)) => void;
  setWorkbench: (next: ShellWorkbenchId) => void;
  setComposerMode: (next: ComposerMode) => void;
  setSelectedAgentId: (next: string) => void;
  setSelectedTeamId: (next: string) => void;
  setActiveThreadId: (next: string | null) => void;
  setMessages: (next: ChatMessageItem[]) => void;
  setHasEarlierMessages: (next: boolean) => void;
  setNextBeforeId: (next: number | null) => void;
  setSendError: (next: string | null) => void;
  setQuickAgentModal: (next: { mode: 'create' | 'edit' | 'memory'; agentId?: string } | null) => void;
  setOpenGroupMembersNonce: (updater: (prev: number) => number) => void;
  selectThread: (threadId: string) => Promise<void>;
  refreshAll: () => Promise<void>;
}

/**
 * Manages sidebar chat-tree expansion persistence, agent/group node selection,
 * new-thread openers, and agent/group context-menu actions (pin/edit/memory/delete).
 */
export function useChatTreeActions({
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
}: UseChatTreeActionsParams) {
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
  }, [persistExpandedKeys, setExpandedTreeKeys]);

  const ensureTreeExpanded = useCallback((key: string | null) => {
    if (!key) return;
    setExpandedTreeKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      persistExpandedKeys(next);
      return next;
    });
  }, [persistExpandedKeys, setExpandedTreeKeys]);

  const openNewAgentThread = useCallback((agentId: string) => {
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
  }, [activeThreadIdRef, ensureTreeExpanded, setActiveThreadId, setComposerMode, setHasEarlierMessages, setMessages, setNextBeforeId, setSelectedAgentId, setSendError, setWorkbench]);

  const openAgentNode = useCallback((agentId: string) => {
    setWorkbench('chat');
    ensureTreeExpanded(agentTreeKey(agentId));
    if (composerMode === 'agent' && selectedAgentId === agentId && activeThreadId) {
      return;
    }
    openNewAgentThread(agentId);
  }, [activeThreadId, composerMode, ensureTreeExpanded, openNewAgentThread, selectedAgentId, setWorkbench]);

  const openNewGroupThread = useCallback((groupId: string) => {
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
  }, [activeThreadIdRef, ensureTreeExpanded, setActiveThreadId, setComposerMode, setHasEarlierMessages, setMessages, setNextBeforeId, setSelectedTeamId, setSendError, setWorkbench]);

  const openGroupNode = useCallback((groupId: string) => {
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
  }, [activeThreadId, composerMode, ensureTreeExpanded, groupChatTeamId, openNewGroupThread, selectThread, setWorkbench, threads]);

  const handleAgentNodeMenuAction = useCallback(async (agentId: string, action: NodeMenuAction, currentPinned?: boolean) => {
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
      const effectivelyPinned = currentPinned !== undefined ? currentPinned : ag?.chat_pinned !== false;
      const nextPinned = !effectivelyPinned;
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
  }, [agents, lang, openNewAgentThread, refreshAll, selectedAgentId, setQuickAgentModal]);

  const handleGroupNodeMenuAction = useCallback(async (groupId: string, action: NodeMenuAction) => {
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
  }, [agents, composerMode, groupChatTeamId, lang, openGroupNode, openNewAgentThread, openNewGroupThread, refreshAll, setOpenGroupMembersNonce, teams]);

  return {
    toggleTreeExpand,
    ensureTreeExpanded,
    openNewAgentThread,
    openAgentNode,
    openNewGroupThread,
    openGroupNode,
    handleAgentNodeMenuAction,
    handleGroupNodeMenuAction,
  };
}
