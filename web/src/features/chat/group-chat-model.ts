export type GroupResponsePolicyValue = 'smart_host' | 'all_discuss' | 'coordinator_only';

export interface GroupMemberView {
  threadId?: string;
  memberKey: string;
  agentId: string | null;
  roleId: string;
  label: string;
  responsibility: string | null;
  workerRef: string | null;
  nodeId?: string | null;
  remoteAgentId?: string | null;
  isCoordinator: boolean;
  sortOrder?: number;
}

export interface GroupTurnView {
  turnId: string;
  status: string;
  mode?: string;
  stage?: string;
  error?: string | null;
}

export interface GroupTurnBudgetSetting {
  maxWallClockMs?: number;
  maxTotalTokens?: number;
  earlyStopOnConvergence?: boolean;
}

export interface GroupConfigView {
  members: GroupMemberView[];
  policy: GroupResponsePolicyValue;
  discussionRounds?: number;
  budget?: GroupTurnBudgetSetting | null;
  activeArtifact?: { path: string; version: number; stage: string } | null;
  activeTurn?: GroupTurnView | null;
  latestTurn?: GroupTurnView | null;
}

const PALETTE = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#14b8a6', '#f97316'];

export function groupPolicyLabel(policy: string | undefined, zh: boolean): string {
  const p = policy ?? 'smart_host';
  if (!zh) {
    if (p === 'all_discuss') return 'All members discuss, then summarize';
    if (p === 'coordinator_only') return 'Coordinator answers only';
    return 'Smart host (auto routing)';
  }
  if (p === 'all_discuss') return '全员讨论后总结';
  if (p === 'coordinator_only') return '仅调度员回答';
  return '智能主持（调度自动分流）';
}

export function groupStageBadgeLabel(stage: string | undefined, speakerKind: string | undefined, zh: boolean, discussRound?: unknown): string | null {
  const s = stage ?? '';
  if ((s === 'reply' || s === 'discuss') && speakerKind === 'member') {
    const r = typeof discussRound === 'number' && Number.isFinite(discussRound) ? discussRound : undefined;
    if (s === 'discuss' || (r !== undefined && r >= 1)) {
      const roundNum = r !== undefined && r >= 1 ? r : 2;
      if (zh) return roundNum === 1 ? '第 1 轮提案' : `第 ${roundNum} 轮互评`;
      return roundNum === 1 ? 'Round 1 proposal' : `Round ${roundNum} review`;
    }
  }
  if (s === 'plan') return zh ? '调度分派' : 'Dispatch';
  if (s === 'review') return zh ? '验收结果' : 'Review';
  if (s === 'rework') return zh ? '返工修订' : 'Rework';
  if (s === 'summary') return zh ? '调度总结' : 'Summary';
  if (speakerKind === 'coordinator' && s === 'reply') return zh ? '调度员回复' : 'Coordinator';
  return null;
}

export function groupTurnStageLabel(stage: string | undefined | null, zh: boolean): string {
  const s = String(stage ?? '');
  if (zh) {
    if (s === 'planning') return '规划分工中';
    if (s === 'discussing') return '多轮讨论中';
    if (s === 'consensus_checking') return '共识确认中';
    if (s === 'executing') return '成员执行中';
    if (s === 'reviewing') return '调度验收中';
    if (s === 'rework') return '返工修订中';
    if (s === 'summarizing') return '汇总交付中';
    if (s === 'done') return '已完成';
    if (s === 'failed') return '执行失败';
    return '执行中';
  }
  if (s === 'planning') return 'Planning';
  if (s === 'discussing') return 'Discussing';
  if (s === 'consensus_checking') return 'Checking consensus';
  if (s === 'executing') return 'Executing';
  if (s === 'reviewing') return 'Reviewing';
  if (s === 'rework') return 'Reworking';
  if (s === 'summarizing') return 'Summarizing';
  if (s === 'done') return 'Done';
  if (s === 'failed') return 'Failed';
  return 'Running';
}

export function groupMemberColor(memberKey: string): string {
  let sum = 0;
  for (let i = 0; i < memberKey.length; i++) sum = (sum + memberKey.charCodeAt(i) * (i + 1)) >>> 0;
  return PALETTE[sum % PALETTE.length]!;
}

export function collectGroupMentionIds(
  draft: string,
  members: Array<{ memberKey: string; label: string }>,
): string[] {
  const found = new Set<string>();
  const sorted = [...members].sort((a, b) => b.label.length - a.label.length);
  for (const m of sorted) {
    const label = m.label.trim();
    if (!label) continue;
    const needle = `@${label}`;
    let idx = 0;
    while ((idx = draft.indexOf(needle, idx)) !== -1) {
      const after = draft[idx + needle.length] ?? '';
      if (!after || !/[\w\u4e00-\u9fa5]/.test(after)) {
        found.add(m.memberKey);
        break;
      }
      idx += needle.length;
    }
  }
  return Array.from(found);
}

export function previewGroupMembersFromTeam(team: {
  members?: Array<{ memberId?: string; roleId?: string; agentId?: string | null; label?: string | null; responsibility?: string | null; workerRef?: string | null }>;
  leadAgentId?: string | null;
  leadRoleId?: string | null;
} | null | undefined, resolveRoleIdForAgent?: (agentId: string) => string | undefined): GroupMemberView[] {
  if (!team?.members) return [];
  const list: GroupMemberView[] = team.members.map((m, i) => ({
    memberKey: m.memberId || `preview_${i}`,
    agentId: m.agentId ?? null,
    roleId: m.roleId || 'general/researcher',
    label: m.label || m.agentId || m.roleId || `成员${i + 1}`,
    responsibility: m.responsibility ?? null,
    workerRef: m.workerRef ?? null,
    isCoordinator: false,
    sortOrder: i,
  }));
  if (team.leadAgentId) {
    const coordIdx = list.findIndex((m) => m.agentId === team.leadAgentId);
    if (coordIdx >= 0) list[coordIdx]!.isCoordinator = true;
    else if (list.length < 8) {
      list.push({
        memberKey: `lead_${team.leadAgentId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 56)}`,
        agentId: team.leadAgentId,
        roleId: resolveRoleIdForAgent?.(team.leadAgentId) || 'general/researcher',
        label: team.leadAgentId,
        responsibility: null,
        workerRef: null,
        isCoordinator: true,
        sortOrder: list.length,
      });
    } else if (list[0]) list[0]!.isCoordinator = true;
    return list;
  }
  if (team.leadRoleId) {
    const coordIdx = list.findIndex((m) => m.roleId === team.leadRoleId);
    if (coordIdx >= 0) list[coordIdx]!.isCoordinator = true;
    else if (list.length < 8) {
      list.push({
        memberKey: `lead_${team.leadRoleId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 56)}`,
        agentId: null,
        roleId: team.leadRoleId,
        label: team.leadRoleId,
        responsibility: null,
        workerRef: null,
        isCoordinator: true,
        sortOrder: list.length,
      });
    } else if (list[0]) list[0]!.isCoordinator = true;
    return list;
  }
  if (list[0]) list[0]!.isCoordinator = true;
  return list;
}

export function membersHasCoordinator(members: GroupMemberView[]): boolean {
  return members.some((m) => m.isCoordinator);
}

export function groupTurnIsRunning(group: GroupConfigView | null | undefined): boolean {
  return group?.activeTurn?.status === 'running';
}

export function formatGroupFailureMessage(raw: string | null | undefined, zh: boolean): string {
  const text = String(raw ?? '').replace(/^本轮群聊执行失败：/, '').trim();
  if (!text) return zh ? '本轮群聊执行失败，请重试或检查群成员配置。' : 'This group turn failed. Please retry or check the group member settings.';
  let hint: string | null = null;
  if (text.includes('The supplied role does not match the selected Agent canonical Role') || text.includes('agent_role_conflict')) {
    hint = zh
      ? '成员绑定的 Agent 与成员角色配置不一致，已被权限保护拒绝执行。系统现已自动按 Agent 绑定角色对齐，可直接重发试试。'
      : 'A member role conflicts with its bound Agent canonical role, so execution was rejected. The role is now aligned to the Agent automatically; you can resend directly.';
  } else if (text.includes('already running')) {
    hint = zh ? '当前群聊已有正在执行的一轮任务，请先停止或等待完成后再发送。' : 'A group turn is already running in this conversation. Stop it or wait before sending again.';
  } else if (/timed?\s*out|timeout/i.test(text)) {
    hint = zh ? '部分成员执行超时，请稍后重试，或减少单轮分派的任务量。' : 'A member execution timed out. Please retry or reduce the scope of a single turn.';
  } else if (/ECONNREFUSED|fetch failed|network|offline|不可达|离线/i.test(text)) {
    hint = zh ? '无法连接执行节点或 Worker，请检查目标节点与外部 Worker 是否在线。' : 'Could not reach the execution node or Worker. Check that the target node and external Worker are online.';
  }
  if (hint) return `${hint}\n\n${zh ? '原始错误' : 'Original error'}：${text}`;
  return zh ? `本轮群聊执行失败：${text}` : `Group turn failed: ${text}`;
}

export function groupTurnSignature(group: GroupConfigView | null | undefined): string {
  if (!group) return '';
  const active = group.activeTurn ? `${group.activeTurn.turnId}:${group.activeTurn.status}:${group.activeTurn.stage ?? ''}` : '';
  const latest = group.latestTurn ? `${group.latestTurn.turnId}:${group.latestTurn.status}:${group.latestTurn.stage ?? ''}` : '';
  return `${active}|${latest}`;
}

export function shouldSyncSettledGroupTurn(
  group: GroupConfigView | null | undefined,
  lastSyncedTurnKey: string | null,
): string | null {
  if (!group || groupTurnIsRunning(group) || !group.latestTurn) return null;
  const lt = group.latestTurn;
  const key = `${lt.turnId}:${lt.status}:${lt.stage ?? ''}`;
  return key === lastSyncedTurnKey ? null : key;
}
