export type GroupResponsePolicyValue = 'smart_host' | 'all_discuss' | 'coordinator_only';

export interface GroupMemberView {
  threadId?: string;
  memberKey: string;
  agentId: string | null;
  roleId: string;
  label: string;
  responsibility: string | null;
  workerRef: string | null;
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

export interface GroupConfigView {
  members: GroupMemberView[];
  policy: GroupResponsePolicyValue;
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

export function groupStageBadgeLabel(stage: string | undefined, speakerKind: string | undefined, zh: boolean): string | null {
  const s = stage ?? '';
  if (s === 'plan') return zh ? '调度分派' : 'Dispatch';
  if (s === 'review') return zh ? '验收结果' : 'Review';
  if (s === 'rework') return zh ? '返工修订' : 'Rework';
  if (s === 'summary') return zh ? '调度总结' : 'Summary';
  if (speakerKind === 'coordinator' && s === 'reply') return zh ? '调度员回复' : 'Coordinator';
  return null;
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
} | null | undefined): GroupMemberView[] {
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
  if (list.length === 0) return list;
  let coordIdx = team.leadAgentId ? list.findIndex((m) => m.agentId === team.leadAgentId) : -1;
  if (coordIdx < 0 && team.leadRoleId) coordIdx = list.findIndex((m) => m.roleId === team.leadRoleId);
  list[coordIdx >= 0 ? coordIdx : 0]!.isCoordinator = true;
  return list;
}

export function membersHasCoordinator(members: GroupMemberView[]): boolean {
  return members.some((m) => m.isCoordinator);
}

export function groupTurnIsRunning(group: GroupConfigView | null | undefined): boolean {
  return group?.activeTurn?.status === 'running';
}
