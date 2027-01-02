import type { AgentSummary, ChatThreadSummary, TeamSummary } from './api';
import { chatAgentCompactLabel, isDailyChatAgent } from './domain-normalizers';

export type ChatTreeSelection =
  | { kind: 'agent'; agentId: string; threadId: string | null }
  | { kind: 'group'; groupId: string; threadId: string | null }
  | { kind: 'arena'; teamIds: string[]; threadId: string | null };

export interface AgentTreeNode {
  key: string;
  id: string;
  agent: AgentSummary;
  label: string;
  isSystem: boolean;
  chatPinned: boolean;
  threads: ChatThreadSummary[];
  totalThreads: number;
  forceExpand: boolean;
}

export interface GroupTreeNode {
  key: string;
  id: string;
  team: TeamSummary;
  label: string;
  memberCount: number;
  threads: ChatThreadSummary[];
  totalThreads: number;
  forceExpand: boolean;
}

export interface ChatTreeModel {
  agentNodes: AgentTreeNode[];
  unpinnedAgentNodes: AgentTreeNode[];
  groupNodes: GroupTreeNode[];
  arenaThreads: ChatThreadSummary[];
  orphanThreads: ChatThreadSummary[];
}

export const BUILTIN_SYSTEM_ASSISTANT_IDS = [
  'general-assistant',
  'coding-assistant',
  'office-assistant',
  'ops-assistant',
] as const;

export function isSystemAssistantId(id: string): boolean {
  return (BUILTIN_SYSTEM_ASSISTANT_IDS as readonly string[]).includes(id);
}

export function agentTreeKey(agentId: string): string {
  return `agent:${agentId}`;
}

export function groupTreeKey(groupId: string): string {
  return `group:${groupId}`;
}

function threadTimeMs(th: ChatThreadSummary | undefined): number {
  if (!th?.lastActivityAt) return 0;
  const ms = Date.parse(th.lastActivityAt);
  return Number.isFinite(ms) ? ms : 0;
}

function matchesThreadQuery(th: ChatThreadSummary, q: string): boolean {
  if (!q) return true;
  return `${th.title ?? ''} ${th.targetId ?? ''} ${th.threadId}`.toLowerCase().includes(q);
}

export function buildChatTree(input: {
  agents: readonly AgentSummary[];
  teams: readonly TeamSummary[];
  threads: readonly ChatThreadSummary[];
  showArchived: boolean;
  query: string;
  uiMode?: 'simple' | 'pro';
  localNodeOnly?: boolean;
}): ChatTreeModel {
  const q = (input.query ?? '').trim().toLowerCase();
  const visibleThreads = input.threads.filter((th) => Boolean(th.archived) === Boolean(input.showArchived));

  const dailyAgents = input.agents.filter(isDailyChatAgent);
  const agentIdSet = new Set(dailyAgents.map((a) => a.id));
  const teamIdSet = new Set(input.teams.map((t) => t.id));

  const threadsByAgent = new Map<string, ChatThreadSummary[]>();
  const threadsByGroup = new Map<string, ChatThreadSummary[]>();
  const arenaThreads: ChatThreadSummary[] = [];
  const orphanThreads: ChatThreadSummary[] = [];

  for (const th of visibleThreads) {
    if (th.targetKind === 'arena') {
      if (!q || matchesThreadQuery(th, q)) arenaThreads.push(th);
      continue;
    }
    if (th.targetKind === 'team') {
      const tid = th.targetId ?? '';
      if (tid && teamIdSet.has(tid)) {
        const bucket = threadsByGroup.get(tid) ?? [];
        bucket.push(th);
        threadsByGroup.set(tid, bucket);
      } else if (!q || matchesThreadQuery(th, q)) {
        orphanThreads.push(th);
      }
      continue;
    }
    const aid = th.targetId ?? '';
    if (aid && agentIdSet.has(aid)) {
      const bucket = threadsByAgent.get(aid) ?? [];
      bucket.push(th);
      threadsByAgent.set(aid, bucket);
    } else if (!q || matchesThreadQuery(th, q)) {
      orphanThreads.push(th);
    }
  }

  const systemRank = (id: string): number => {
    if (id === 'general-assistant') return 0;
    if (id === 'coding-assistant') return 1;
    if (id === 'office-assistant') return 2;
    if (id === 'ops-assistant') return 3;
    return 4;
  };

  const agentNodes: AgentTreeNode[] = [];
  const unpinnedAgentNodes: AgentTreeNode[] = [];
  const sortedAgents = [...dailyAgents].sort((a, b) => {
    const ra = systemRank(a.id);
    const rb = systemRank(b.id);
    if (ra !== rb) return ra - rb;
    const ta = threadTimeMs(threadsByAgent.get(a.id)?.[0]);
    const tb = threadTimeMs(threadsByAgent.get(b.id)?.[0]);
    if (ta !== tb) return tb - ta;
    return chatAgentCompactLabel(a).localeCompare(chatAgentCompactLabel(b));
  });

  for (const agent of sortedAgents) {
    const all = threadsByAgent.get(agent.id) ?? [];
    if (input.showArchived && all.length === 0) continue;
    const label = chatAgentCompactLabel(agent);
    const selfHaystack = `${agent.id} ${agent.nickname ?? ''} ${agent.display_name ?? ''} ${agent.name ?? ''} ${agent.description ?? ''} ${label}`.toLowerCase();
    const selfMatch = !q || selfHaystack.includes(q);
    const matchedThreads = q ? all.filter((th) => matchesThreadQuery(th, q)) : all;
    if (q && !selfMatch && matchedThreads.length === 0) continue;
    const autoFoldOpsInSimpleSingleNode =
      agent.id === 'ops-assistant' &&
      input.uiMode === 'simple' &&
      input.localNodeOnly === true &&
      all.length === 0 &&
      !q &&
      agent.chat_pinned_explicit !== true;
    const chatPinned = autoFoldOpsInSimpleSingleNode ? false : agent.chat_pinned !== false;
    (chatPinned ? agentNodes : unpinnedAgentNodes).push({
      key: agentTreeKey(agent.id),
      id: agent.id,
      agent,
      label,
      isSystem: isSystemAssistantId(agent.id),
      chatPinned,
      threads: q ? (selfMatch && matchedThreads.length === 0 ? all : matchedThreads) : all,
      totalThreads: all.length,
      forceExpand: Boolean(q && matchedThreads.length > 0),
    });
  }

  const groupNodes: GroupTreeNode[] = [];
  const sortedTeams = [...input.teams].sort((a, b) => {
    const ta = threadTimeMs(threadsByGroup.get(a.id)?.[0]);
    const tb = threadTimeMs(threadsByGroup.get(b.id)?.[0]);
    if (ta !== tb) return tb - ta;
    return a.name.localeCompare(b.name);
  });

  for (const team of sortedTeams) {
    const all = threadsByGroup.get(team.id) ?? [];
    if (input.showArchived && all.length === 0) continue;
    const memberNames = (team.members ?? []).map((m) => `${m.label ?? ''} ${m.agentId ?? ''} ${m.roleId ?? ''}`).join(' ');
    const selfHaystack = `${team.id} ${team.name} ${team.description ?? ''} ${memberNames}`.toLowerCase();
    const selfMatch = !q || selfHaystack.includes(q);
    const matchedThreads = q ? all.filter((th) => matchesThreadQuery(th, q)) : all;
    if (q && !selfMatch && matchedThreads.length === 0) continue;
    groupNodes.push({
      key: groupTreeKey(team.id),
      id: team.id,
      team,
      label: team.name || team.id,
      memberCount: team.members?.length ?? 0,
      threads: q ? (selfMatch && matchedThreads.length === 0 ? all : matchedThreads) : all,
      totalThreads: all.length,
      forceExpand: Boolean(q && matchedThreads.length > 0),
    });
  }

  return { agentNodes, unpinnedAgentNodes, groupNodes, arenaThreads, orphanThreads };
}

export function defaultExpandedTreeKeys(agents: readonly AgentSummary[]): Set<string> {
  const daily = agents.filter(isDailyChatAgent);
  const primary = daily.find((a) => a.id === 'general-assistant') ?? daily[0];
  return primary ? new Set([agentTreeKey(primary.id)]) : new Set();
}

export function selectionForThread(thread: ChatThreadSummary): ChatTreeSelection {
  if (thread.targetKind === 'team') {
    return { kind: 'group', groupId: thread.targetId ?? '', threadId: thread.threadId };
  }
  if (thread.targetKind === 'arena') {
    return {
      kind: 'arena',
      teamIds: (thread.targetId ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      threadId: thread.threadId,
    };
  }
  return { kind: 'agent', agentId: thread.targetId ?? '', threadId: thread.threadId };
}

export function parentTreeKeyForSelection(sel: ChatTreeSelection): string | null {
  if (sel.kind === 'agent' && sel.agentId) return agentTreeKey(sel.agentId);
  if (sel.kind === 'group' && sel.groupId) return groupTreeKey(sel.groupId);
  return null;
}
