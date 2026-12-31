import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { redactSensitiveJson, redactSensitiveText } from '../secret-hygiene.js';
import { normalizeLimit, normalizeOffset } from './sqlite-helpers.js';

export type TeamCoordinationMode = 'collaborative' | 'pipeline' | 'debate' | 'supervisor';
export type TeamRunMode = 'single_team' | 'arena' | 'interrogate';
export type TeamRunStatus = 'running' | 'succeeded' | 'partial' | 'failed';
export type ChatTargetKind = 'agent' | 'team' | 'arena';
export type ChatSenderRole = 'user' | 'assistant' | 'system';

const TEAM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/;

export interface AgentTeamMember {
  memberId: string;
  agentId?: string | null;
  roleId: string;
  label?: string | null;
  responsibility?: string | null;
  personaHint?: string | null;
  workerRef?: string | null;
}

export interface AgentTeamRecord {
  teamId: string;
  name: string;
  description: string | null;
  coordinationMode: TeamCoordinationMode;
  leadAgentId: string | null;
  leadRoleId: string | null;
  members: AgentTeamMember[];
  sharedInstructions: string | null;
  defaultGroupPolicy: GroupResponsePolicy;
  tenantId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type GroupResponsePolicy = 'smart_host' | 'all_discuss' | 'coordinator_only';
export type GroupTurnStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';
export type GroupTurnMode = 'direct_mentions' | 'host_plan' | 'coordinator_loop' | 'all_discuss' | 'coordinator_only';

export function normalizeGroupMemberNodeId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (!v) return null;
  if (v === 'auto' || v === 'local') return v;
  return /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,62}$/.test(v) ? v : null;
}

export function normalizeRemoteTargetAgentId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  return /^[a-zA-Z][a-zA-Z0-9_.:-]{0,127}$/.test(v) ? v : null;
}

export interface GroupChatMemberRecord {
  threadId: string;
  memberKey: string;
  agentId: string | null;
  roleId: string;
  label: string;
  responsibility: string | null;
  workerRef: string | null;
  nodeId: string | null;
  remoteAgentId: string | null;
  isCoordinator: boolean;
  sortOrder: number;
}

export interface GroupChatTurnRecord {
  turnId: string;
  threadId: string;
  tenantId: string | null;
  prompt: string;
  mentionMemberIds: string[];
  status: GroupTurnStatus;
  mode: GroupTurnMode;
  stage: string;
  plan: Record<string, unknown> | null;
  error: string | null;
  ownerPid: number | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface TeamMemberExecutionResult {
  memberId: string;
  label: string;
  agentId: string | null;
  roleId: string;
  responsibility: string | null;
  taskRunId: string | null;
  status: string;
  summary: string;
  output: Record<string, unknown> | null;
  durationMs: number;
}

export interface TeamExecutionOutcome {
  teamId: string;
  teamName: string;
  coordinationMode: TeamCoordinationMode;
  status: 'succeeded' | 'partial' | 'failed';
  finalSummary: string;
  finalOutput: Record<string, unknown> | null;
  durationMs: number;
  memberResults: TeamMemberExecutionResult[];
}

export interface ArenaJudgeVerdict {
  winnerTeamId: string | null;
  winnerTeamName: string | null;
  rationale: string;
  scoresByTeamId: Record<string, number>;
  judgedBy: 'judge_agent' | 'deterministic' | 'human_operator';
  decidedAt: string;
  blinded?: boolean;
  candidateLabels?: Record<string, string>;
  crossVendorStatus?: 'verified' | 'same_vendor_warning' | 'unknown';
  judgeVendor?: string | null;
  participantVendors?: string[];
  swapOrderChecked?: boolean;
  positionBiasDetected?: boolean;
  graftSummary?: string | null;
  graftedFromTeamIds?: string[];
  interrogateReport?: Record<string, unknown> | null;
}

export interface AgentTeamRunRecord {
  teamRunId: string;
  mode: TeamRunMode;
  threadId: string | null;
  prompt: string;
  teamIds: string[];
  judgeAgentId: string | null;
  judgeRoleId: string | null;
  rubric: string[];
  status: TeamRunStatus;
  results: Record<string, TeamExecutionOutcome>;
  judgeVerdict: ArenaJudgeVerdict | null;
  humanWinnerTeamId: string | null;
  humanWinnerNote: string | null;
  tenantId: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  archived?: boolean;
}

export interface AgentChatMessageRecord {
  id: number;
  threadId: string;
  title: string | null;
  targetKind: ChatTargetKind;
  targetId: string;
  senderRole: ChatSenderRole;
  senderLabel: string | null;
  content: string;
  metadata: Record<string, unknown>;
  tenantId: string | null;
  createdAt: string;
}

export interface AgentChatThreadSummary {
  threadId: string;
  title: string;
  targetKind: ChatTargetKind;
  targetId: string;
  messageCount: number;
  lastMessagePreview: string;
  lastActivityAt: string;
  archived?: boolean;
  projectId?: string | null;
  lastWorkspace?: string | null;
  sessionId?: string | null;
}

export interface ChatThreadMetaView {
  threadId: string;
  tenantId: string | null;
  titleOverride: string | null;
  archived: boolean;
  projectId: string | null;
  lastWorkspace: string | null;
  sessionId: string | null;
  deletedAt: string | null;
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeCoordinationMode(val: unknown): TeamCoordinationMode {
  if (val === 'pipeline' || val === 'debate' || val === 'supervisor') return val;
  return 'collaborative';
}

export function assertValidDiscussionRounds(value: unknown): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 3) {
    throw new Error('discussion_rounds must be an integer between 1 and 3');
  }
}

function normalizeGroupPolicy(val: unknown): GroupResponsePolicy {
  return val === 'all_discuss' || val === 'coordinator_only' ? val : 'smart_host';
}

function normalizeMembers(raw: unknown): AgentTeamMember[] {
  if (!Array.isArray(raw)) return [];
  const out: AgentTeamMember[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length && out.length < 12; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const roleId = typeof rec['roleId'] === 'string'
      ? rec['roleId'].trim()
      : typeof rec['role_id'] === 'string'
        ? rec['role_id'].trim()
        : '';
    const agentId = typeof rec['agentId'] === 'string'
      ? rec['agentId'].trim() || null
      : typeof rec['agent_id'] === 'string'
        ? rec['agent_id'].trim() || null
        : null;
    if (!roleId && !agentId) continue;
    let memberId =
      typeof rec['memberId'] === 'string' && rec['memberId'].trim()
        ? rec['memberId'].trim()
        : typeof rec['member_id'] === 'string' && rec['member_id'].trim()
          ? rec['member_id'].trim()
          : `m${i + 1}`;
    if (seen.has(memberId)) memberId = `${memberId}_${i + 1}`;
    seen.add(memberId);
    out.push({
      memberId,
      agentId,
      roleId: roleId || 'general/researcher',
      label:
        typeof rec['label'] === 'string' && rec['label'].trim()
          ? redactSensitiveText(rec['label'].trim()).slice(0, 80)
          : null,
      responsibility:
        typeof rec['responsibility'] === 'string' && rec['responsibility'].trim()
          ? redactSensitiveText(rec['responsibility'].trim()).slice(0, 400)
          : null,
      personaHint:
        typeof rec['personaHint'] === 'string' && rec['personaHint'].trim()
          ? redactSensitiveText(rec['personaHint'].trim()).slice(0, 600)
          : typeof rec['persona_hint'] === 'string' && rec['persona_hint'].trim()
            ? redactSensitiveText(rec['persona_hint'].trim()).slice(0, 600)
            : null,
      workerRef:
        typeof rec['workerRef'] === 'string' && rec['workerRef'].trim()
          ? rec['workerRef'].trim()
          : typeof rec['worker_ref'] === 'string' && rec['worker_ref'].trim()
            ? rec['worker_ref'].trim()
            : null,
    });
  }
  return out;
}

export class TeamRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private mapTeamRow(row: Record<string, unknown>): AgentTeamRecord {
    return {
      teamId: String(row['team_id']),
      name: String(row['name']),
      description: typeof row['description'] === 'string' && row['description'] ? row['description'] : null,
      coordinationMode: normalizeCoordinationMode(row['coordination_mode']),
      leadAgentId:
        typeof row['lead_agent_id'] === 'string' && row['lead_agent_id'] ? row['lead_agent_id'] : null,
      leadRoleId:
        typeof row['lead_role_id'] === 'string' && row['lead_role_id'] ? row['lead_role_id'] : null,
      members: normalizeMembers(safeParseJson<unknown[]>(row['members_json'], [])),
      sharedInstructions:
        typeof row['shared_instructions'] === 'string' && row['shared_instructions']
          ? row['shared_instructions']
          : null,
      defaultGroupPolicy: normalizeGroupPolicy(row['default_group_policy']),
      tenantId: typeof row['tenant_id'] === 'string' && row['tenant_id'] ? row['tenant_id'] : null,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    };
  }

  private mapTeamRunRow(row: Record<string, unknown>): AgentTeamRunRecord {
    const mode: TeamRunMode =
      row['mode'] === 'arena'
        ? 'arena'
        : row['mode'] === 'interrogate'
          ? 'interrogate'
          : 'single_team';
    const statusRaw = String(row['status'] ?? 'running');
    const status: TeamRunStatus =
      statusRaw === 'succeeded' || statusRaw === 'partial' || statusRaw === 'failed'
        ? statusRaw
        : 'running';
    return {
      teamRunId: String(row['team_run_id']),
      mode,
      threadId: typeof row['thread_id'] === 'string' && row['thread_id'] ? row['thread_id'] : null,
      prompt: String(row['prompt']),
      teamIds: safeParseJson<string[]>(row['team_ids_json'], []),
      judgeAgentId:
        typeof row['judge_agent_id'] === 'string' && row['judge_agent_id']
          ? row['judge_agent_id']
          : null,
      judgeRoleId:
        typeof row['judge_role_id'] === 'string' && row['judge_role_id']
          ? row['judge_role_id']
          : null,
      rubric: safeParseJson<string[]>(row['rubric_json'], []),
      status,
      results: safeParseJson<Record<string, TeamExecutionOutcome>>(row['results_json'], {}),
      judgeVerdict: safeParseJson<ArenaJudgeVerdict | null>(row['judge_verdict_json'], null),
      humanWinnerTeamId:
        typeof row['human_winner_team_id'] === 'string' && row['human_winner_team_id']
          ? row['human_winner_team_id']
          : null,
      humanWinnerNote:
        typeof row['human_winner_note'] === 'string' && row['human_winner_note']
          ? row['human_winner_note']
          : null,
      tenantId: typeof row['tenant_id'] === 'string' && row['tenant_id'] ? row['tenant_id'] : null,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
      finishedAt:
        typeof row['finished_at'] === 'string' && row['finished_at'] ? row['finished_at'] : null,
      archived: Number(row['archived'] ?? 0) === 1 || row['archived'] === true,
    };
  }

  private mapChatRow(row: Record<string, unknown>): AgentChatMessageRecord {
    const tk = String(row['target_kind'] ?? 'agent');
    const targetKind: ChatTargetKind = tk === 'team' ? 'team' : tk === 'arena' ? 'arena' : 'agent';
    const sr = String(row['sender_role'] ?? 'user');
    const senderRole: ChatSenderRole =
      sr === 'assistant' ? 'assistant' : sr === 'system' ? 'system' : 'user';
    return {
      id: Number(row['id']),
      threadId: String(row['thread_id']),
      title: typeof row['title'] === 'string' && row['title'] ? row['title'] : null,
      targetKind,
      targetId: String(row['target_id']),
      senderRole,
      senderLabel:
        typeof row['sender_label'] === 'string' && row['sender_label'] ? row['sender_label'] : null,
      content: String(row['content']),
      metadata: safeParseJson<Record<string, unknown>>(row['metadata_json'], {}),
      tenantId: typeof row['tenant_id'] === 'string' && row['tenant_id'] ? row['tenant_id'] : null,
      createdAt: String(row['created_at']),
    };
  }

  // ---- Teams CRUD ----

  public createTeam(input: {
    teamId?: string;
    name: string;
    description?: string | null;
    coordinationMode?: TeamCoordinationMode;
    leadAgentId?: string | null;
    leadRoleId?: string | null;
    members: AgentTeamMember[];
    sharedInstructions?: string | null;
    defaultGroupPolicy?: GroupResponsePolicy;
    tenantId?: string | null;
  }): AgentTeamRecord {
    const name = redactSensitiveText(String(input.name ?? '').trim()).slice(0, 120);
    if (!name) throw new Error('Team name is required');
    const members = normalizeMembers(input.members);
    if (members.length === 0) {
      throw new Error('Team must include at least 1 member');
    }
    const teamId =
      input.teamId && TEAM_ID_RE.test(input.teamId.trim())
        ? input.teamId.trim()
        : `team_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO agent_teams (
          team_id, name, description, coordination_mode, lead_agent_id, lead_role_id,
          members_json, shared_instructions, default_group_policy, tenant_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        teamId,
        name,
        input.description ? redactSensitiveText(input.description.trim()).slice(0, 1000) : null,
        normalizeCoordinationMode(input.coordinationMode),
        input.leadAgentId?.trim() || null,
        input.leadRoleId?.trim() || null,
        redactSensitiveJson(JSON.stringify(members)),
        input.sharedInstructions
          ? redactSensitiveText(input.sharedInstructions.trim()).slice(0, 4000)
          : null,
        normalizeGroupPolicy(input.defaultGroupPolicy),
        input.tenantId?.trim() || null,
        now,
        now,
      );
    return this.getTeam(teamId, input.tenantId ?? undefined)!;
  }

  public getTeam(teamId: string, tenantId?: string): AgentTeamRecord | null {
    const row =
      tenantId !== undefined
        ? (this.db
            .prepare('SELECT * FROM agent_teams WHERE team_id = ? AND tenant_id = ?')
            .get(teamId, tenantId) as Record<string, unknown> | undefined)
        : (this.db
            .prepare('SELECT * FROM agent_teams WHERE team_id = ?')
            .get(teamId) as Record<string, unknown> | undefined);
    return row ? this.mapTeamRow(row) : null;
  }

  public listTeams(tenantId?: string, limit = 100): AgentTeamRecord[] {
    const safeLimit = normalizeLimit(limit, 50, 200);
    const rows =
      tenantId !== undefined
        ? (this.db
            .prepare(
              'SELECT * FROM agent_teams WHERE tenant_id = ? ORDER BY updated_at DESC, team_id ASC LIMIT ?',
            )
            .all(tenantId, safeLimit) as Array<Record<string, unknown>>)
        : (this.db
            .prepare('SELECT * FROM agent_teams ORDER BY updated_at DESC, team_id ASC LIMIT ?')
            .all(safeLimit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapTeamRow(r));
  }

  public updateTeam(
    teamId: string,
    patch: {
      name?: string;
      description?: string | null;
      coordinationMode?: TeamCoordinationMode;
      leadAgentId?: string | null;
      leadRoleId?: string | null;
      members?: AgentTeamMember[];
      sharedInstructions?: string | null;
      defaultGroupPolicy?: GroupResponsePolicy;
    },
    tenantId?: string,
  ): AgentTeamRecord | null {
    const existing = this.getTeam(teamId, tenantId);
    if (!existing) return null;
    const sets: string[] = [];
    const params: Array<string | null> = [];
    if (patch.name !== undefined) {
      const clean = redactSensitiveText(patch.name.trim()).slice(0, 120);
      if (!clean) throw new Error('Team name must be non-empty');
      sets.push('name = ?');
      params.push(clean);
    }
    if (patch.description !== undefined) {
      sets.push('description = ?');
      params.push(
        patch.description ? redactSensitiveText(patch.description.trim()).slice(0, 1000) : null,
      );
    }
    if (patch.coordinationMode !== undefined) {
      sets.push('coordination_mode = ?');
      params.push(normalizeCoordinationMode(patch.coordinationMode));
    }
    if (patch.leadAgentId !== undefined) {
      sets.push('lead_agent_id = ?');
      params.push(patch.leadAgentId?.trim() || null);
    }
    if (patch.leadRoleId !== undefined) {
      sets.push('lead_role_id = ?');
      params.push(patch.leadRoleId?.trim() || null);
    }
    if (patch.members !== undefined) {
      const members = normalizeMembers(patch.members);
      if (members.length === 0) throw new Error('Team must include at least 1 member');
      sets.push('members_json = ?');
      params.push(redactSensitiveJson(JSON.stringify(members)));
    }
    if (patch.sharedInstructions !== undefined) {
      sets.push('shared_instructions = ?');
      params.push(
        patch.sharedInstructions
          ? redactSensitiveText(patch.sharedInstructions.trim()).slice(0, 4000)
          : null,
      );
    }
    if (patch.defaultGroupPolicy !== undefined) {
      sets.push('default_group_policy = ?');
      params.push(normalizeGroupPolicy(patch.defaultGroupPolicy));
    }
    if (sets.length === 0) return existing;
    sets.push('updated_at = ?');
    params.push(new Date().toISOString());
    params.push(teamId);
    const whereTenant = tenantId !== undefined ? ' AND tenant_id = ?' : '';
    if (tenantId !== undefined) params.push(tenantId);
    this.db.prepare(`UPDATE agent_teams SET ${sets.join(', ')} WHERE team_id = ?${whereTenant}`).run(...params);
    return this.getTeam(teamId, tenantId);
  }

  public deleteTeam(teamId: string, tenantId?: string): boolean {
    const res =
      tenantId !== undefined
        ? this.db
            .prepare('DELETE FROM agent_teams WHERE team_id = ? AND tenant_id = ?')
            .run(teamId, tenantId)
        : this.db.prepare('DELETE FROM agent_teams WHERE team_id = ?').run(teamId);
    return Number(res.changes ?? 0) > 0;
  }

  // ---- Team Runs & Arena ----

  public createTeamRun(input: {
    teamRunId?: string;
    mode: TeamRunMode;
    threadId?: string | null;
    prompt: string;
    teamIds: string[];
    judgeAgentId?: string | null;
    judgeRoleId?: string | null;
    rubric?: string[];
    tenantId?: string | null;
  }): AgentTeamRunRecord {
    const teamRunId =
      input.teamRunId ?? `trun_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO agent_team_runs (
          team_run_id, mode, thread_id, prompt, team_ids_json,
          judge_agent_id, judge_role_id, rubric_json, status,
          results_json, judge_verdict_json, human_winner_team_id, human_winner_note,
          tenant_id, created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', '{}', NULL, NULL, NULL, ?, ?, ?, NULL)`,
      )
      .run(
        teamRunId,
        input.mode,
        input.threadId ?? null,
        redactSensitiveText(input.prompt).slice(0, 12_000),
        JSON.stringify(input.teamIds),
        input.judgeAgentId ?? null,
        input.judgeRoleId ?? null,
        JSON.stringify(input.rubric ?? []),
        input.tenantId ?? null,
        now,
        now,
      );
    return this.getTeamRun(teamRunId, input.tenantId ?? undefined)!;
  }

  public updateTeamRun(
    teamRunId: string,
    patch: {
      status?: TeamRunStatus;
      results?: Record<string, TeamExecutionOutcome>;
      judgeVerdict?: ArenaJudgeVerdict | null;
      humanWinnerTeamId?: string | null;
      humanWinnerNote?: string | null;
      finishedAt?: string | null;
      archived?: boolean;
    },
    tenantId?: string,
  ): AgentTeamRunRecord | null {
    const existing = this.getTeamRun(teamRunId, tenantId);
    if (!existing) return null;
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.results !== undefined) {
      sets.push('results_json = ?');
      params.push(redactSensitiveJson(JSON.stringify(patch.results)));
    }
    if (patch.judgeVerdict !== undefined) {
      sets.push('judge_verdict_json = ?');
      params.push(patch.judgeVerdict ? redactSensitiveJson(JSON.stringify(patch.judgeVerdict)) : null);
    }
    if (patch.humanWinnerTeamId !== undefined) {
      sets.push('human_winner_team_id = ?');
      params.push(patch.humanWinnerTeamId);
    }
    if (patch.humanWinnerNote !== undefined) {
      sets.push('human_winner_note = ?');
      params.push(
        patch.humanWinnerNote ? redactSensitiveText(patch.humanWinnerNote).slice(0, 1000) : null,
      );
    }
    if (patch.finishedAt !== undefined) {
      sets.push('finished_at = ?');
      params.push(patch.finishedAt);
    }
    if (patch.archived !== undefined) {
      sets.push('archived = ?');
      params.push(patch.archived ? 1 : 0);
    }
    if (sets.length === 0) return existing;
    sets.push('updated_at = ?');
    params.push(new Date().toISOString());
    params.push(teamRunId);
    const whereTenant = tenantId !== undefined ? ' AND tenant_id = ?' : '';
    if (tenantId !== undefined) params.push(tenantId);
    this.db
      .prepare(`UPDATE agent_team_runs SET ${sets.join(', ')} WHERE team_run_id = ?${whereTenant}`)
      .run(...params);
    return this.getTeamRun(teamRunId, tenantId);
  }

  public getTeamRun(teamRunId: string, tenantId?: string): AgentTeamRunRecord | null {
    const row =
      tenantId !== undefined
        ? (this.db
            .prepare('SELECT * FROM agent_team_runs WHERE team_run_id = ? AND tenant_id = ?')
            .get(teamRunId, tenantId) as Record<string, unknown> | undefined)
        : (this.db
            .prepare('SELECT * FROM agent_team_runs WHERE team_run_id = ?')
            .get(teamRunId) as Record<string, unknown> | undefined);
    return row ? this.mapTeamRunRow(row) : null;
  }

  public listTeamRuns(
    filter: { mode?: TeamRunMode; tenantId?: string; limit?: number; archived?: boolean } = {},
  ): AgentTeamRunRecord[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filter.mode) {
      conditions.push('mode = ?');
      params.push(filter.mode);
    }
    if (filter.archived !== undefined) {
      conditions.push('COALESCE(archived, 0) = ?');
      params.push(filter.archived ? 1 : 0);
    }
    if (filter.tenantId !== undefined) {
      conditions.push('tenant_id = ?');
      params.push(filter.tenantId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(normalizeLimit(filter.limit, 40, 100));
    const rows = this.db
      .prepare(`SELECT * FROM agent_team_runs ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTeamRunRow(r));
  }

  public deleteTeamRun(teamRunId: string, tenantId?: string): boolean {
    const whereTenant = tenantId !== undefined ? ' AND tenant_id = ?' : '';
    const params: string[] = tenantId !== undefined ? [teamRunId, tenantId] : [teamRunId];
    const res = this.db.prepare(`DELETE FROM agent_team_runs WHERE team_run_id = ?${whereTenant}`).run(...params);
    return Number(res.changes ?? 0) > 0;
  }

  // ---- Group Chat Members & Turns ----

  public getGroupConfig(threadId: string): {
    members: GroupChatMemberRecord[];
    policy: GroupResponsePolicy;
    discussionRounds: number;
    budget: { maxWallClockMs?: number; maxTotalTokens?: number; earlyStopOnConvergence?: boolean } | null;
    activeArtifact: { path: string; version: number; stage: 'discussion' | 'delivery' } | null;
  } {
    const art = this.getThreadArtifact(threadId);
    return {
      members: this.listGroupMembers(threadId),
      policy: this.getGroupPolicy(threadId),
      discussionRounds: this.getDiscussionRounds(threadId),
      budget: this.getGroupBudget(threadId),
      activeArtifact: art ? { path: art.path, version: art.version, stage: art.stage } : null,
    };
  }

  public getGroupBudget(threadId: string): {
    maxWallClockMs?: number;
    maxTotalTokens?: number;
    earlyStopOnConvergence?: boolean;
  } | null {
    const meta = this.readThreadMetaRow(threadId);
    const raw = typeof meta?.['budget_json'] === 'string' ? meta['budget_json'] : '';
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const out: { maxWallClockMs?: number; maxTotalTokens?: number; earlyStopOnConvergence?: boolean } = {};
      if (typeof parsed['maxWallClockMs'] === 'number' && Number.isFinite(parsed['maxWallClockMs']) && parsed['maxWallClockMs'] > 0) {
        out.maxWallClockMs = Math.round(parsed['maxWallClockMs']);
      }
      if (typeof parsed['maxTotalTokens'] === 'number' && Number.isFinite(parsed['maxTotalTokens']) && parsed['maxTotalTokens'] > 0) {
        out.maxTotalTokens = Math.round(parsed['maxTotalTokens']);
      }
      if (typeof parsed['earlyStopOnConvergence'] === 'boolean') {
        out.earlyStopOnConvergence = parsed['earlyStopOnConvergence'];
      }
      return Object.keys(out).length > 0 ? out : null;
    } catch {
      return null;
    }
  }

  public setGroupBudget(
    threadId: string,
    budget: { maxWallClockMs?: number; maxTotalTokens?: number; earlyStopOnConvergence?: boolean } | null,
    tenantId?: string | null,
  ): void {
    const now = new Date().toISOString();
    const meta = this.readThreadMetaRow(threadId);
    const tenant = tenantId !== undefined ? tenantId : (typeof meta?.['tenant_id'] === 'string' ? meta['tenant_id'] : null);
    const clean: Record<string, unknown> = {};
    if (budget) {
      if (typeof budget.maxWallClockMs === 'number' && Number.isFinite(budget.maxWallClockMs) && budget.maxWallClockMs >= 10_000) {
        clean['maxWallClockMs'] = Math.min(2 * 60 * 60_000, Math.round(budget.maxWallClockMs));
      }
      if (typeof budget.maxTotalTokens === 'number' && Number.isFinite(budget.maxTotalTokens) && budget.maxTotalTokens >= 2_000) {
        clean['maxTotalTokens'] = Math.min(2_000_000, Math.round(budget.maxTotalTokens));
      }
      if (typeof budget.earlyStopOnConvergence === 'boolean') {
        clean['earlyStopOnConvergence'] = budget.earlyStopOnConvergence;
      }
    }
    const serialized = Object.keys(clean).length > 0 ? JSON.stringify(clean) : null;
    this.db
      .prepare(
        `INSERT INTO agent_chat_thread_meta (thread_id, tenant_id, budget_json, updated_at, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET budget_json = excluded.budget_json, updated_at = excluded.updated_at`,
      )
      .run(threadId, tenant, serialized, now, now);
  }

  public getThreadArtifact(threadId: string): {
    path: string;
    version: number;
    stage: 'discussion' | 'delivery';
    workspaceDir: string;
  } | null {
    const meta = this.readThreadMetaRow(threadId);
    if (!meta) return null;
    const p = typeof meta['active_artifact_path'] === 'string' ? meta['active_artifact_path'].trim() : '';
    const ws = typeof meta['active_artifact_workspace'] === 'string' ? meta['active_artifact_workspace'].trim() : '';
    if (!p || !ws) return null;
    const rawVer = meta['active_artifact_version'];
    const version = typeof rawVer === 'number' && Number.isInteger(rawVer) && rawVer >= 1 ? rawVer : 1;
    const stage: 'discussion' | 'delivery' = meta['artifact_stage'] === 'delivery' ? 'delivery' : 'discussion';
    return { path: p, version, stage, workspaceDir: ws };
  }

  public setThreadArtifact(
    threadId: string,
    info: { path: string; version: number; stage: 'discussion' | 'delivery'; workspaceDir: string } | null,
    tenantId?: string | null,
  ): void {
    const now = new Date().toISOString();
    if (!info) {
      this.db
        .prepare(
          `UPDATE agent_chat_thread_meta
           SET active_artifact_path = NULL, active_artifact_version = NULL, artifact_stage = NULL, active_artifact_workspace = NULL, updated_at = ?
           WHERE thread_id = ?`,
        )
        .run(now, threadId);
      return;
    }
    if (!info.path || !info.workspaceDir || !Number.isInteger(info.version) || info.version < 1) {
      throw new Error('Invalid thread artifact metadata');
    }
    const meta = this.readThreadMetaRow(threadId);
    const tenant = tenantId !== undefined ? tenantId : (typeof meta?.['tenant_id'] === 'string' ? meta['tenant_id'] : null);
    this.db
      .prepare(
        `INSERT INTO agent_chat_thread_meta
           (thread_id, tenant_id, active_artifact_path, active_artifact_version, artifact_stage, active_artifact_workspace, updated_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           active_artifact_path = excluded.active_artifact_path,
           active_artifact_version = excluded.active_artifact_version,
           artifact_stage = excluded.artifact_stage,
           active_artifact_workspace = excluded.active_artifact_workspace,
           updated_at = excluded.updated_at`,
      )
      .run(threadId, tenant, info.path, info.version, info.stage, info.workspaceDir, now, now);
  }

  public getDiscussionRounds(threadId: string): number {
    const row = this.db.prepare('SELECT discussion_rounds FROM agent_chat_thread_meta WHERE thread_id = ?').get(threadId) as { discussion_rounds?: unknown } | undefined;
    const raw = row?.discussion_rounds;
    return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 3 ? raw : 2;
  }

  public setDiscussionRounds(threadId: string, rounds: number, tenantId?: string | null): number {
    assertValidDiscussionRounds(rounds);
    const now = new Date().toISOString();
    const meta = this.readThreadMetaRow(threadId);
    const tenant = tenantId !== undefined ? tenantId : (typeof meta?.['tenant_id'] === 'string' ? meta['tenant_id'] : null);
    this.db
      .prepare(
        `INSERT INTO agent_chat_thread_meta (thread_id, tenant_id, discussion_rounds, updated_at, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET discussion_rounds = excluded.discussion_rounds, updated_at = excluded.updated_at`,
      )
      .run(threadId, tenant, rounds, now, now);
    return rounds;
  }

  public getGroupPolicy(threadId: string): GroupResponsePolicy {
    const row = this.db.prepare('SELECT group_policy FROM agent_chat_thread_meta WHERE thread_id = ?').get(threadId) as { group_policy?: string } | undefined;
    const raw = row?.group_policy;
    return raw === 'all_discuss' || raw === 'coordinator_only' ? raw : 'smart_host';
  }

  public setGroupPolicy(threadId: string, policy: GroupResponsePolicy, tenantId?: string | null): GroupResponsePolicy {
    if (policy !== 'smart_host' && policy !== 'all_discuss' && policy !== 'coordinator_only') {
      throw new Error(`Invalid group response policy '${String(policy)}'`);
    }
    const now = new Date().toISOString();
    const meta = this.readThreadMetaRow(threadId);
    const tenant = tenantId !== undefined ? tenantId : (typeof meta?.['tenant_id'] === 'string' ? meta['tenant_id'] : null);
    this.db
      .prepare(
        `INSERT INTO agent_chat_thread_meta (thread_id, tenant_id, group_policy, updated_at, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET group_policy = excluded.group_policy, updated_at = excluded.updated_at`,
      )
      .run(threadId, tenant, policy, now, now);
    return policy;
  }

  private mapGroupMemberRow(row: Record<string, unknown>): GroupChatMemberRecord {
    return {
      threadId: String(row['thread_id']),
      memberKey: String(row['member_key']),
      agentId: typeof row['agent_id'] === 'string' ? row['agent_id'] : null,
      roleId: String(row['role_id']),
      label: String(row['label']),
      responsibility: typeof row['responsibility'] === 'string' ? row['responsibility'] : null,
      workerRef: typeof row['worker_ref'] === 'string' ? row['worker_ref'] : null,
      nodeId: typeof row['node_id'] === 'string' && row['node_id'] ? row['node_id'] : null,
      remoteAgentId: typeof row['remote_agent_id'] === 'string' && row['remote_agent_id'] ? row['remote_agent_id'] : null,
      isCoordinator: Number(row['is_coordinator'] ?? 0) === 1,
      sortOrder: Number(row['sort_order'] ?? 0),
    };
  }

  public listGroupMembers(threadId: string): GroupChatMemberRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_chat_group_members WHERE thread_id = ? ORDER BY sort_order ASC, created_at ASC')
      .all(threadId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapGroupMemberRow(r));
  }

  public replaceGroupMembers(
    threadId: string,
    input: {
      members: Array<{
        memberKey?: string;
        agentId?: string | null;
        roleId: string;
        label: string;
        responsibility?: string | null;
        workerRef?: string | null;
        nodeId?: string | null;
        remoteAgentId?: string | null;
        isCoordinator?: boolean;
      }>;
      policy?: GroupResponsePolicy;
      discussionRounds?: number;
      tenantId?: string | null;
    },
  ): ReturnType<TeamRepository['getGroupConfig']> {
    if (input.discussionRounds !== undefined) assertValidDiscussionRounds(input.discussionRounds);
    if (!Array.isArray(input.members) || input.members.length < 1) {
      throw new Error('Group chat requires at least 1 member');
    }
    if (input.members.length > 8) {
      throw new Error('Group chat supports at most 8 members');
    }
    const firstCoordIdx = input.members.findIndex((m) => m.isCoordinator === true);
    const coordIdx = firstCoordIdx >= 0 ? firstCoordIdx : 0;
    const keys = new Set<string>();
    const now = new Date().toISOString();
    const clean = input.members.map((m, i) => {
      let key = (m.memberKey && m.memberKey.trim()) || `m_${randomUUID().slice(0, 8)}`;
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key)) key = `m_${randomUUID().slice(0, 8)}`;
      while (keys.has(key)) key = `m_${randomUUID().slice(0, 8)}`;
      keys.add(key);
      const label = String(m.label ?? '').trim().slice(0, 60) || String(m.roleId).trim();
      if (!String(m.roleId ?? '').trim()) throw new Error('Group member roleId is required');
      return {
        threadId,
        memberKey: key,
        agentId: m.agentId?.trim() || null,
        roleId: m.roleId.trim(),
        label,
        responsibility: m.responsibility ? m.responsibility.trim().slice(0, 300) : null,
        workerRef: m.workerRef ? m.workerRef.trim() : null,
        nodeId: normalizeGroupMemberNodeId(m.nodeId),
        remoteAgentId: normalizeRemoteTargetAgentId(m.remoteAgentId),
        isCoordinator: i === coordIdx,
        sortOrder: i,
      };
    });

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM agent_chat_group_members WHERE thread_id = ?').run(threadId);
      const stmt = this.db.prepare(
        `INSERT INTO agent_chat_group_members
         (thread_id, member_key, agent_id, role_id, label, responsibility, worker_ref, node_id, remote_agent_id, is_coordinator, sort_order, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const m of clean) {
        stmt.run(m.threadId, m.memberKey, m.agentId, m.roleId, m.label, m.responsibility, m.workerRef, m.nodeId, m.remoteAgentId, m.isCoordinator ? 1 : 0, m.sortOrder, now);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    if (input.policy) this.setGroupPolicy(threadId, input.policy, input.tenantId ?? null);
    if (input.discussionRounds !== undefined) this.setDiscussionRounds(threadId, input.discussionRounds, input.tenantId ?? null);
    return this.getGroupConfig(threadId);
  }

  private mapGroupTurnRow(row: Record<string, unknown>): GroupChatTurnRecord {
    const rawStatus = String(row['status'] ?? 'running');
    const status: GroupTurnStatus =
      rawStatus === 'succeeded' || rawStatus === 'failed' || rawStatus === 'cancelled' ? rawStatus : 'running';
    const rawMode = String(row['mode'] ?? 'host_plan');
    const mode: GroupTurnMode =
      rawMode === 'direct_mentions' || rawMode === 'coordinator_loop' || rawMode === 'all_discuss' || rawMode === 'coordinator_only'
        ? rawMode
        : 'host_plan';
    return {
      turnId: String(row['turn_id']),
      threadId: String(row['thread_id']),
      tenantId: typeof row['tenant_id'] === 'string' ? row['tenant_id'] : null,
      prompt: String(row['prompt']),
      mentionMemberIds: safeParseJson<string[]>(row['mention_ids_json'], []),
      status,
      mode,
      stage: String(row['stage'] ?? 'planning'),
      plan: safeParseJson<Record<string, unknown> | null>(row['plan_json'], null),
      error: typeof row['error'] === 'string' ? row['error'] : null,
      ownerPid: typeof row['owner_pid'] === 'number' ? row['owner_pid'] : null,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
      finishedAt: typeof row['finished_at'] === 'string' ? row['finished_at'] : null,
    };
  }

  public createGroupTurn(input: {
    turnId?: string;
    threadId: string;
    prompt: string;
    mentionMemberIds?: string[];
    mode: GroupTurnMode;
    tenantId?: string | null;
  }): GroupChatTurnRecord {
    const turnId = input.turnId ?? `gturn_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO agent_chat_group_turns
         (turn_id, thread_id, tenant_id, prompt, mention_ids_json, status, mode, stage, plan_json, error, owner_pid, created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, 'running', ?, 'planning', NULL, NULL, ?, ?, ?, NULL)`,
      )
      .run(
        turnId,
        input.threadId,
        input.tenantId ?? null,
        redactSensitiveText(input.prompt).slice(0, 12_000),
        JSON.stringify(input.mentionMemberIds ?? []),
        input.mode,
        process.pid,
        now,
        now,
      );
    return this.getGroupTurn(turnId)!;
  }

  public updateGroupTurn(
    turnId: string,
    patch: {
      status?: GroupTurnStatus;
      mode?: GroupTurnMode;
      stage?: string;
      plan?: Record<string, unknown> | null;
      error?: string | null;
      finishedAt?: string | null;
    },
  ): GroupChatTurnRecord | null {
    const existing = this.getGroupTurn(turnId);
    if (!existing) return null;
    const sets: string[] = [];
    const params: Array<string | null> = [];
    if (patch.status !== undefined) { sets.push('status = ?'); params.push(patch.status); }
    if (patch.mode !== undefined) { sets.push('mode = ?'); params.push(patch.mode); }
    if (patch.stage !== undefined) { sets.push('stage = ?'); params.push(patch.stage); }
    if (patch.plan !== undefined) { sets.push('plan_json = ?'); params.push(patch.plan ? redactSensitiveJson(JSON.stringify(patch.plan)) : null); }
    if (patch.error !== undefined) { sets.push('error = ?'); params.push(patch.error ? redactSensitiveText(patch.error).slice(0, 500) : null); }
    if (patch.finishedAt !== undefined) { sets.push('finished_at = ?'); params.push(patch.finishedAt); }
    if (sets.length === 0) return existing;
    sets.push('updated_at = ?');
    params.push(new Date().toISOString());
    params.push(turnId);
    this.db.prepare(`UPDATE agent_chat_group_turns SET ${sets.join(', ')} WHERE turn_id = ?`).run(...params);
    return this.getGroupTurn(turnId);
  }

  public getGroupTurn(turnId: string): GroupChatTurnRecord | null {
    const row = this.db.prepare('SELECT * FROM agent_chat_group_turns WHERE turn_id = ?').get(turnId) as Record<string, unknown> | undefined;
    return row ? this.mapGroupTurnRow(row) : null;
  }

  public getActiveGroupTurnForThread(threadId: string): GroupChatTurnRecord | null {
    const row = this.db
      .prepare("SELECT * FROM agent_chat_group_turns WHERE thread_id = ? AND status = 'running' ORDER BY created_at DESC LIMIT 1")
      .get(threadId) as Record<string, unknown> | undefined;
    return row ? this.mapGroupTurnRow(row) : null;
  }

  public getLatestGroupTurnForThread(threadId: string): GroupChatTurnRecord | null {
    const row = this.db
      .prepare('SELECT * FROM agent_chat_group_turns WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(threadId) as Record<string, unknown> | undefined;
    return row ? this.mapGroupTurnRow(row) : null;
  }

  public failStaleGroupTurns(isPidAlive: (pid: number) => boolean): number {
    const rows = this.db
      .prepare("SELECT turn_id, owner_pid FROM agent_chat_group_turns WHERE status = 'running'")
      .all() as Array<{ turn_id: string; owner_pid: number | null }>;
    const now = new Date().toISOString();
    let count = 0;
    const stmt = this.db.prepare(
      "UPDATE agent_chat_group_turns SET status = 'failed', stage = 'interrupted', error = ?, finished_at = ?, updated_at = ? WHERE turn_id = ? AND status = 'running'",
    );
    for (const r of rows) {
      if (r.owner_pid && isPidAlive(r.owner_pid)) continue;
      stmt.run('Group orchestration process exited before turn completion', now, now, r.turn_id);
      count++;
    }
    return count;
  }

  // ---- Chat Messages & Threads ----

  public appendChatMessage(input: {
    threadId: string;
    title?: string | null;
    targetKind: ChatTargetKind;
    targetId: string;
    senderRole: ChatSenderRole;
    senderLabel?: string | null;
    content: string;
    metadata?: Record<string, unknown>;
    tenantId?: string | null;
  }): AgentChatMessageRecord {
    const threadId = input.threadId.trim();
    if (!/^[a-zA-Z0-9._:-]{1,96}$/.test(threadId)) {
      throw new Error(`Invalid chat thread_id '${threadId}'`);
    }
    const normalizedTenant = input.tenantId ?? null;
    const tombstone = this.db.prepare('SELECT deleted_at FROM agent_chat_thread_meta WHERE thread_id = ?').get(threadId) as { deleted_at?: string | null } | undefined;
    if (tombstone && tombstone.deleted_at) {
      return {
        id: 0,
        threadId,
        title: input.title ?? null,
        targetKind: input.targetKind,
        targetId: input.targetId.trim(),
        senderRole: input.senderRole,
        senderLabel: input.senderLabel ? redactSensitiveText(input.senderLabel.trim()).slice(0, 80) : null,
        content: redactSensitiveText(input.content).slice(0, 24_000),
        metadata: input.metadata ?? {},
        tenantId: normalizedTenant,
        createdAt: new Date().toISOString(),
      };
    }
    // BUG-013: Prevent cross-tenant thread_id collision/pollution fail-closed
    const existingOwner = this.db
      .prepare('SELECT tenant_id FROM agent_chat_messages WHERE thread_id = ? LIMIT 1')
      .get(threadId) as { tenant_id?: string | null } | undefined;
    if (existingOwner && (existingOwner.tenant_id ?? null) !== normalizedTenant) {
      throw new Error(`Chat thread '${threadId}' belongs to another tenant scope`);
    }

    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO agent_chat_messages (
          thread_id, title, target_kind, target_id, sender_role, sender_label,
          content, metadata_json, tenant_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        threadId,
        input.title ? redactSensitiveText(input.title.trim()).slice(0, 120) : null,
        input.targetKind,
        input.targetId.trim(),
        input.senderRole,
        input.senderLabel ? redactSensitiveText(input.senderLabel.trim()).slice(0, 80) : null,
        redactSensitiveText(input.content).slice(0, 24_000),
        redactSensitiveJson(JSON.stringify(input.metadata ?? {})),
        normalizedTenant,
        now,
      );
    const id = Number(res.lastInsertRowid);
    const row = this.db
      .prepare('SELECT * FROM agent_chat_messages WHERE id = ?')
      .get(id) as Record<string, unknown>;
    return this.mapChatRow(row);
  }

  public listChatMessages(
    threadId: string,
    options: { tenantId?: string; limit?: number; beforeId?: number } = {},
  ): AgentChatMessageRecord[] {
    const limit = normalizeLimit(options.limit, 100, 1001);
    const clauses = ['thread_id = ?'];
    const params: Array<string | number> = [threadId];
    if (options.tenantId !== undefined) {
      clauses.push('tenant_id = ?');
      params.push(options.tenantId);
    }
    if (typeof options.beforeId === 'number' && Number.isFinite(options.beforeId) && options.beforeId > 0) {
      clauses.push('id < ?');
      params.push(Math.floor(options.beforeId));
    }
    const where = clauses.join(' AND ');
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM agent_chat_messages WHERE ${where} ORDER BY id DESC LIMIT ?
         ) ORDER BY id ASC`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapChatRow(r));
  }

  public updateChatMessageContent(
    messageId: number,
    patch: { content: string; metadata?: Record<string, unknown> },
  ): AgentChatMessageRecord | null {
    const id = Number(messageId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const content = redactSensitiveText(patch.content).slice(0, 24_000);
    const metadataJson = patch.metadata !== undefined
      ? redactSensitiveJson(JSON.stringify(patch.metadata))
      : null;
    const res = metadataJson !== null
      ? this.db.prepare('UPDATE agent_chat_messages SET content = ?, metadata_json = ? WHERE id = ?').run(content, metadataJson, id)
      : this.db.prepare('UPDATE agent_chat_messages SET content = ? WHERE id = ?').run(content, id);
    if (Number(res.changes) === 0) return null;
    const row = this.db.prepare('SELECT * FROM agent_chat_messages WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapChatRow(row) : null;
  }

  public listPendingCompletionChatMessages(limit = 100, threadId?: string): AgentChatMessageRecord[] {
    const safeLimit = normalizeLimit(limit, 100, 200);
    const rows = threadId !== undefined
      ? this.db
          .prepare(
            `SELECT * FROM agent_chat_messages
             WHERE json_extract(metadata_json, '$.pendingTaskCompletion') = 1 AND thread_id = ?
             ORDER BY id ASC LIMIT ?`,
          )
          .all(threadId, safeLimit)
      : this.db
          .prepare(
            `SELECT * FROM agent_chat_messages
             WHERE json_extract(metadata_json, '$.pendingTaskCompletion') = 1
             ORDER BY id ASC LIMIT ?`,
          )
          .all(safeLimit);
    return (rows as Array<Record<string, unknown>>).map((r) => this.mapChatRow(r));
  }

  /**
   * BUG-014: Fetch the true most recent N messages in chronological order so long
   * threads (>20 messages) never lose recent conversation context.
   */
  public listRecentChatMessages(
    threadId: string,
    options: { tenantId?: string; limit?: number } = {},
  ): AgentChatMessageRecord[] {
    const limit = normalizeLimit(options.limit, 20, 200);
    const rows =
      options.tenantId !== undefined
        ? (this.db
            .prepare(
              `SELECT * FROM (
                 SELECT * FROM agent_chat_messages
                 WHERE thread_id = ? AND tenant_id = ?
                 ORDER BY id DESC LIMIT ?
               ) ORDER BY id ASC`,
            )
            .all(threadId, options.tenantId, limit) as Array<Record<string, unknown>>)
        : (this.db
            .prepare(
              `SELECT * FROM (
                 SELECT * FROM agent_chat_messages
                 WHERE thread_id = ?
                 ORDER BY id DESC LIMIT ?
               ) ORDER BY id ASC`,
            )
            .all(threadId, limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapChatRow(r));
  }

  private mapThreadMeta(row: Record<string, unknown> | undefined): ChatThreadMetaView | null {
    if (!row) return null;
    return {
      threadId: String(row['thread_id']),
      tenantId: typeof row['tenant_id'] === 'string' && row['tenant_id'] ? row['tenant_id'] : null,
      titleOverride: typeof row['title_override'] === 'string' && row['title_override'] ? row['title_override'] : null,
      archived: Number(row['archived'] ?? 0) === 1,
      projectId: typeof row['project_id'] === 'string' && row['project_id'] ? row['project_id'] : null,
      lastWorkspace: typeof row['last_workspace'] === 'string' && row['last_workspace'] ? row['last_workspace'] : null,
      sessionId: typeof row['session_id'] === 'string' && row['session_id'] ? row['session_id'] : null,
      deletedAt: typeof row['deleted_at'] === 'string' && row['deleted_at'] ? row['deleted_at'] : null,
    };
  }

  private readThreadMetaRow(threadId: string): Record<string, unknown> | undefined {
    return this.db.prepare('SELECT * FROM agent_chat_thread_meta WHERE thread_id = ?').get(threadId) as
      | Record<string, unknown>
      | undefined;
  }

  private mapThreadRow(r: Record<string, unknown>, meta: Omit<ChatThreadMetaView, 'threadId' | 'tenantId'>): AgentChatThreadSummary {
    let lastContent: string | undefined = r['last_content'] !== undefined ? String(r['last_content'] ?? '') : undefined;
    let lastTargetKind: string | undefined = r['last_target_kind'] !== undefined ? String(r['last_target_kind'] ?? '') : undefined;
    let lastTargetId: string | undefined = r['last_target_id'] !== undefined ? String(r['last_target_id'] ?? '') : undefined;
    let firstUserTargetKind: string | undefined = r['first_user_target_kind'] !== undefined ? String(r['first_user_target_kind'] ?? '') : undefined;
    let firstUserTargetId: string | undefined = r['first_user_target_id'] !== undefined ? String(r['first_user_target_id'] ?? '') : undefined;
    if (lastContent === undefined) {
      const lastMsg = this.db
        .prepare('SELECT content, target_kind, target_id FROM agent_chat_messages WHERE id = ?')
        .get(Number(r['last_id'])) as { content?: string; target_kind?: string; target_id?: string } | undefined;
      lastContent = lastMsg?.content ?? '';
      lastTargetKind = lastMsg?.target_kind;
      lastTargetId = lastMsg?.target_id;
    }
    if (firstUserTargetKind === undefined) {
      const firstUser = this.db
        .prepare("SELECT target_kind, target_id FROM agent_chat_messages WHERE thread_id = ? AND sender_role = 'user' ORDER BY id ASC LIMIT 1")
        .get(String(r['thread_id'])) as { target_kind?: string; target_id?: string } | undefined;
      firstUserTargetKind = firstUser?.target_kind;
      firstUserTargetId = firstUser?.target_id;
    }
    const preview = (lastContent ?? '').slice(0, 120);
    const rawTitle = (meta.titleOverride ?? String(r['title'] ?? '')).trim();
    const tk = String(firstUserTargetKind || lastTargetKind || r['target_kind'] || 'agent');
    return {
      threadId: String(r['thread_id']),
      title: rawTitle || preview.slice(0, 48) || String(r['thread_id']),
      targetKind: (tk === 'team' ? 'team' : tk === 'arena' ? 'arena' : 'agent') as ChatTargetKind,
      targetId: String(firstUserTargetId || lastTargetId || r['target_id'] || ''),
      messageCount: Number(r['cnt'] ?? 0),
      lastMessagePreview: preview,
      lastActivityAt: String(r['last_at'] ?? ''),
      archived: meta.archived,
      projectId: meta.projectId,
      lastWorkspace: meta.lastWorkspace,
      sessionId: meta.sessionId,
    };
  }

  public listChatThreads(
    tenantId?: string,
    limit = 50,
    options: {
      includeArchived?: boolean;
      archivedOnly?: boolean;
      offset?: number;
      targetKind?: ChatTargetKind;
      targetId?: string;
    } = {},
  ): AgentChatThreadSummary[] {
    const safeLimit = normalizeLimit(limit, 50, 500);
    const safeOffset = normalizeOffset(options.offset ?? 0, 0);
    const innerWhere = tenantId !== undefined ? 'WHERE tenant_id = ?' : '';
    const innerParams: Array<string | number> = tenantId !== undefined ? [tenantId] : [];
    const outerClauses: string[] = [];
    const outerParams: Array<string | number> = [];
    if (options.archivedOnly) outerClauses.push('COALESCE(m.archived, 0) = 1');
    else if (!options.includeArchived) outerClauses.push('COALESCE(m.archived, 0) = 0');
    if (options.targetKind) {
      outerClauses.push("COALESCE(fm.target_kind, lm.target_kind, 'agent') = ?");
      outerParams.push(options.targetKind);
    }
    if (options.targetId && options.targetId.trim()) {
      outerClauses.push("COALESCE(fm.target_id, lm.target_id, '') = ?");
      outerParams.push(options.targetId.trim());
    }
    const outerWhere = outerClauses.length > 0 ? `WHERE ${outerClauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT t.thread_id, t.title, t.cnt, t.last_at, m.title_override, m.archived, m.project_id, m.last_workspace, m.session_id,
                lm.content AS last_content, lm.target_kind AS last_target_kind, lm.target_id AS last_target_id,
                fm.target_kind AS first_user_target_kind, fm.target_id AS first_user_target_id
         FROM (
           SELECT
             thread_id,
             MAX(COALESCE(title, '')) AS title,
             COUNT(*) AS cnt,
             MAX(id) AS last_id,
             MAX(created_at) AS last_at,
             MIN(CASE WHEN sender_role = 'user' THEN id END) AS first_user_id
           FROM agent_chat_messages
           ${innerWhere}
           GROUP BY thread_id
         ) t
         LEFT JOIN agent_chat_messages lm ON lm.id = t.last_id
         LEFT JOIN agent_chat_messages fm ON fm.id = t.first_user_id
         LEFT JOIN agent_chat_thread_meta m ON m.thread_id = t.thread_id
         ${outerWhere}
         ORDER BY t.last_id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...innerParams, ...outerParams, safeLimit, safeOffset) as Array<Record<string, unknown>>;

    return rows.map((r) =>
      this.mapThreadRow(r, {
        titleOverride: typeof r['title_override'] === 'string' && r['title_override'] ? r['title_override'] : null,
        archived: Number(r['archived'] ?? 0) === 1,
        projectId: typeof r['project_id'] === 'string' && r['project_id'] ? r['project_id'] : null,
        lastWorkspace: typeof r['last_workspace'] === 'string' && r['last_workspace'] ? r['last_workspace'] : null,
        sessionId: typeof r['session_id'] === 'string' && r['session_id'] ? r['session_id'] : null,
        deletedAt: null,
      }),
    );
  }

  public getChatThread(threadId: string, tenantId?: string): AgentChatThreadSummary | null {
    const row = this.db
      .prepare(
        `SELECT thread_id, MAX(COALESCE(title, '')) AS title, MAX(target_kind) AS target_kind,
                MAX(target_id) AS target_id, COUNT(*) AS cnt, MAX(id) AS last_id, MAX(created_at) AS last_at
         FROM agent_chat_messages WHERE thread_id = ? ${tenantId !== undefined ? 'AND tenant_id = ?' : ''}
         GROUP BY thread_id`,
      )
      .get(...(tenantId !== undefined ? [threadId, tenantId] : [threadId])) as Record<string, unknown> | undefined;
    if (!row || Number(row['cnt'] ?? 0) === 0) return null;
    const meta = this.mapThreadMeta(this.readThreadMetaRow(threadId)) ?? { titleOverride: null, archived: false, projectId: null, lastWorkspace: null, sessionId: null, deletedAt: null };
    return this.mapThreadRow(row, meta);
  }

  public upsertChatThreadMeta(input: {
    threadId: string;
    tenantId?: string | null;
    title?: string;
    archived?: boolean;
    projectId?: string | null;
    sessionId?: string | null;
  }): AgentChatThreadSummary | null {
    const threadId = input.threadId.trim();
    const msgRow = this.db
      .prepare('SELECT tenant_id FROM agent_chat_messages WHERE thread_id = ? LIMIT 1')
      .get(threadId) as { tenant_id?: string | null } | undefined;
    if (!msgRow || (input.tenantId !== undefined && (msgRow.tenant_id ?? null) !== input.tenantId)) {
      return null;
    }
    const existing = this.readThreadMetaRow(threadId);
    const now = new Date().toISOString();

    let titleOverride = existing && typeof existing['title_override'] === 'string' ? existing['title_override'] : null;
    if (input.title !== undefined) {
      const clean = redactSensitiveText(input.title.trim()).slice(0, 120);
      if (!clean) throw new Error('Conversation title cannot be empty');
      titleOverride = clean;
    }

    const archived = input.archived !== undefined ? input.archived : Number(existing?.['archived'] ?? 0) === 1;
    const prevArchivedAt = existing && typeof existing['archived_at'] === 'string' ? existing['archived_at'] : null;
    const archivedAt = archived ? (prevArchivedAt ?? now) : null;

    let projectId = existing && typeof existing['project_id'] === 'string' ? existing['project_id'] : null;
    if (input.projectId !== undefined) {
      projectId = input.projectId && input.projectId.trim() ? input.projectId.trim() : null;
      if (projectId && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(projectId)) {
        throw new Error(`Invalid project_id '${projectId}'`);
      }
    }
    const lastWorkspace = existing && typeof existing['last_workspace'] === 'string' ? existing['last_workspace'] : null;
    const sessionId = input.sessionId !== undefined
      ? (input.sessionId && input.sessionId.trim() ? input.sessionId.trim() : null)
      : (existing && typeof existing['session_id'] === 'string' ? existing['session_id'] : null);
    const tenantId = msgRow.tenant_id ?? null;

    this.db
      .prepare(
        `INSERT INTO agent_chat_thread_meta (
          thread_id, tenant_id, title_override, archived, project_id, last_workspace, session_id, updated_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET
          tenant_id = excluded.tenant_id,
          title_override = excluded.title_override,
          archived = excluded.archived,
          project_id = excluded.project_id,
          last_workspace = excluded.last_workspace,
          session_id = excluded.session_id,
          updated_at = excluded.updated_at`,
      )
      .run(threadId, tenantId, titleOverride, archived ? 1 : 0, projectId, lastWorkspace, sessionId, now, now);

    return this.getChatThread(threadId, input.tenantId ?? undefined);
  }

  public touchChatThreadLastWorkspace(threadId: string, workspace: string, tenantId?: string | null): void {
    const clean = String(workspace ?? '').trim();
    if (!clean) return;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO agent_chat_thread_meta (
          thread_id, tenant_id, archived, last_workspace, updated_at, created_at
        ) VALUES (?, ?, 0, ?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET
          last_workspace = excluded.last_workspace,
          updated_at = excluded.updated_at`,
      )
      .run(threadId, tenantId ?? null, clean.slice(0, 1024), now, now);
  }

  public getChatThreadMeta(threadId: string): ChatThreadMetaView | null {
    return this.mapThreadMeta(this.readThreadMetaRow(threadId));
  }

  public getChatThreadMetaBySessionId(sessionId: string): ChatThreadMetaView | null {
    const row = this.db
      .prepare('SELECT * FROM agent_chat_thread_meta WHERE session_id = ? AND deleted_at IS NULL LIMIT 1')
      .get(sessionId) as Record<string, unknown> | undefined;
    return this.mapThreadMeta(row);
  }

  public isChatThreadDeleted(threadId: string): boolean {
    return Boolean(this.mapThreadMeta(this.readThreadMetaRow(threadId))?.deletedAt);
  }

  public markChatThreadDeleted(threadId: string, clearSessionId = false): void {
    const now = new Date().toISOString();
    const existing = this.readThreadMetaRow(threadId);
    if (existing) {
      if (clearSessionId) {
        this.db.prepare('UPDATE agent_chat_thread_meta SET deleted_at = ?, archived = 1, session_id = NULL, updated_at = ? WHERE thread_id = ?').run(now, now, threadId);
      } else {
        this.db.prepare('UPDATE agent_chat_thread_meta SET deleted_at = ?, archived = 1, updated_at = ? WHERE thread_id = ?').run(now, now, threadId);
      }
    } else {
      this.db
        .prepare('INSERT INTO agent_chat_thread_meta (thread_id, archived, session_id, deleted_at, updated_at, created_at) VALUES (?, 1, ?, ?, ?, ?)')
        .run(threadId, null, now, now, now);
    }
  }

  public setChatThreadSessionId(threadId: string, sessionId: string | null, tenantId?: string | null): void {
    const now = new Date().toISOString();
    const clean = sessionId && sessionId.trim() ? sessionId.trim() : null;
    this.db
      .prepare(
        `INSERT INTO agent_chat_thread_meta (thread_id, tenant_id, archived, session_id, updated_at, created_at)
         VALUES (?, ?, 0, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`,
      )
      .run(threadId, tenantId ?? null, clean, now, now);
  }

  public deleteChatThread(threadId: string, tenantId?: string): boolean {
    const res =
      tenantId !== undefined
        ? this.db
            .prepare('DELETE FROM agent_chat_messages WHERE thread_id = ? AND tenant_id = ?')
            .run(threadId, tenantId)
        : this.db.prepare('DELETE FROM agent_chat_messages WHERE thread_id = ?').run(threadId);
    const msgOwner = this.db.prepare('SELECT tenant_id FROM agent_chat_thread_meta WHERE thread_id = ?').get(threadId) as { tenant_id?: string | null } | undefined;
    const remainingOther =
      tenantId !== undefined
        ? (this.db.prepare('SELECT 1 AS ok FROM agent_chat_messages WHERE thread_id = ? LIMIT 1').get(threadId) as { ok?: number } | undefined)
        : undefined;
    const ownerMatches =
      tenantId === undefined ||
      (!remainingOther && (msgOwner === undefined || msgOwner.tenant_id === null || msgOwner.tenant_id === tenantId));
    if (ownerMatches) {
      this.db.prepare('DELETE FROM agent_chat_group_members WHERE thread_id = ?').run(threadId);
      if (tenantId !== undefined) {
        this.db.prepare('DELETE FROM agent_chat_group_turns WHERE thread_id = ? AND (tenant_id = ? OR tenant_id IS NULL)').run(threadId, tenantId);
      } else {
        this.db.prepare('DELETE FROM agent_chat_group_turns WHERE thread_id = ?').run(threadId);
      }
      const metaTenant = msgOwner?.tenant_id ?? tenantId ?? null;
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO agent_chat_thread_meta (thread_id, tenant_id, archived, deleted_at, updated_at, created_at)
           VALUES (?, ?, 1, ?, ?, ?)
           ON CONFLICT(thread_id) DO UPDATE SET deleted_at = excluded.deleted_at, archived = 1, updated_at = excluded.updated_at`,
        )
        .run(threadId, metaTenant, now, now, now);
    }
    return Number(res.changes ?? 0) > 0;
  }

  /**
   * BUG-018: Bound `agent_team_runs` table growth by pruning finished runs older than `maxAgeDays`.
   */
  public pruneOldTeamRuns(options: { nowMs?: number; maxAgeDays?: number } = {}): number {
    const nowMs = options.nowMs ?? Date.now();
    const maxAgeDays = Math.max(1, Math.round(options.maxAgeDays ?? 30));
    const cutoffIso = new Date(nowMs - maxAgeDays * 86_400_000).toISOString();
    const res = this.db
      .prepare("DELETE FROM agent_team_runs WHERE status <> 'running' AND created_at < ?")
      .run(cutoffIso);
    return Number(res.changes ?? 0);
  }
}
