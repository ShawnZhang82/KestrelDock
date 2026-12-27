import type { TeamSummary } from '../../lib/api';

export interface TeamMemberDraft {
  memberId?: string;
  kind: 'agent' | 'role';
  refId: string;
  label: string;
  responsibility: string;
  personaHint: string;
}

export type TeamCoordMode = 'collaborative' | 'pipeline' | 'debate' | 'supervisor';

export interface TeamFormState {
  teamId: string;
  name: string;
  description: string;
  coordinationMode: TeamCoordMode;
  leadKind: 'none' | 'agent' | 'role';
  leadRefId: string;
  sharedInstructions: string;
  members: TeamMemberDraft[];
}

export function emptyTeamFormState(): TeamFormState {
  return {
    teamId: '',
    name: '',
    description: '',
    coordinationMode: 'collaborative',
    leadKind: 'none',
    leadRefId: '',
    sharedInstructions: '',
    members: [],
  };
}

function asCoordMode(m: string | undefined): TeamCoordMode {
  return m === 'pipeline' || m === 'debate' || m === 'supervisor' ? m : 'collaborative';
}

export function teamSummaryToFormState(t: TeamSummary): TeamFormState {
  const leadKind: 'none' | 'agent' | 'role' = t.leadAgentId ? 'agent' : t.leadRoleId ? 'role' : 'none';
  return {
    teamId: t.id,
    name: t.name,
    description: t.description ?? '',
    coordinationMode: asCoordMode(t.mode),
    leadKind,
    leadRefId: t.leadAgentId || t.leadRoleId || '',
    sharedInstructions: t.sharedInstructions ?? '',
    members: (t.members ?? []).map((m) => ({
      ...(m.memberId ? { memberId: m.memberId } : {}),
      kind: m.agentId ? 'agent' : 'role',
      refId: m.agentId || m.roleId || m.role || '',
      label: m.label ?? '',
      responsibility: m.responsibility ?? '',
      personaHint: m.personaHint ?? '',
    })),
  };
}

export function validateTeamForm(s: TeamFormState): string | null {
  if (!s.name.trim()) return '请填写团队名称';
  if (s.members.some((m) => !m.refId.trim())) return '成员列表中存在未选择目标的空行，请补全或删除';
  if (s.members.length === 0) return '请至少添加 1 名成员（Agent 或 Role）';
  if (s.leadKind !== 'none' && !s.leadRefId.trim()) return '已选择组长类型但未选择组长目标';
  return null;
}

export function buildTeamSaveBody(s: TeamFormState): Record<string, unknown> {
  return {
    ...(s.teamId.trim() ? { team_id: s.teamId.trim() } : {}),
    name: s.name.trim(),
    description: s.description.trim() || null,
    coordination_mode: s.coordinationMode,
    lead_agent_id: s.leadKind === 'agent' && s.leadRefId.trim() ? s.leadRefId.trim() : null,
    lead_role_id: s.leadKind === 'role' && s.leadRefId.trim() ? s.leadRefId.trim() : null,
    shared_instructions: s.sharedInstructions.trim() || null,
    members: s.members
      .filter((m) => m.refId.trim())
      .map((m, i) => ({
        memberId: m.memberId?.trim() || `m${i + 1}`,
        ...(m.kind === 'agent' ? { agentId: m.refId.trim() } : { roleId: m.refId.trim() }),
        label: m.label.trim() || null,
        responsibility: m.responsibility.trim() || null,
        personaHint: m.personaHint.trim() || null,
      })),
  };
}
