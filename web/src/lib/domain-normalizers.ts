import type {
  AgentSummary,
  ChatMessageItem,
  ChatThreadSummary,
  TeamRunMemberResultView,
  TeamRunOutcomeView,
  TeamRunSummary,
  TeamSummary,
  WorkflowDefinitionDoc,
  ProjectSummary,
} from './api';

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function normalizeChatMessages(input: unknown): ChatMessageItem[] {
  if (!Array.isArray(input)) return [];
  return input.map((item) => {
    const source = record(item);
    const rawRole = text(source['role']) ?? text(source['senderRole']) ?? 'assistant';
    const role: ChatMessageItem['role'] = rawRole === 'user' || rawRole === 'system' ? rawRole : 'assistant';
    const senderLabel = text(source['senderLabel']) ?? text(source['targetId']);
    return {
      ...source,
      id: source['id'] as string | number | undefined,
      role,
      senderRole: rawRole,
      ...(senderLabel ? { senderLabel } : {}),
      ...(text(source['targetId']) ? { targetId: text(source['targetId']) } : {}),
      content: typeof source['content'] === 'string' ? source['content'] : String(source['content'] ?? ''),
    } as ChatMessageItem;
  });
}

export function normalizeTeamSummaries(input: unknown): TeamSummary[] {
  if (!Array.isArray(input)) return [];
  return input.map((item) => {
    const source = record(item);
    const rawMembers = Array.isArray(source['members']) ? source['members'] : [];
    const members = rawMembers.map((member) => {
      const m = record(member);
      const agentId = text(m['agentId']) ?? null;
      const roleId = text(m['roleId']);
      const role = text(m['role']) ?? roleId;
      return {
        ...(text(m['memberId']) ? { memberId: text(m['memberId']) } : {}),
        agentId,
        ...(role ? { role } : {}),
        ...(roleId ? { roleId } : {}),
        ...(m['label'] !== undefined ? { label: m['label'] as string | null } : {}),
        ...(m['responsibility'] !== undefined ? { responsibility: m['responsibility'] as string | null } : {}),
        ...(m['personaHint'] !== undefined || m['persona_hint'] !== undefined
          ? { personaHint: ((m['personaHint'] ?? m['persona_hint']) as string | null | undefined) }
          : {}),
        ...(m['workerRef'] !== undefined || m['worker_ref'] !== undefined
          ? { workerRef: ((m['workerRef'] ?? m['worker_ref']) as string | null | undefined) }
          : {}),
      };
    });
    const leadAgentId = source['leadAgentId'] !== undefined ? source['leadAgentId'] : source['lead_agent_id'];
    const leadRoleId = source['leadRoleId'] !== undefined ? source['leadRoleId'] : source['lead_role_id'];
    const sharedInstructions = source['sharedInstructions'] !== undefined ? source['sharedInstructions'] : source['shared_instructions'];
    const rawGroupPolicy = text(source['defaultGroupPolicy']) ?? text(source['default_group_policy']);
    const defaultGroupPolicy: TeamSummary['defaultGroupPolicy'] =
      rawGroupPolicy === 'all_discuss' || rawGroupPolicy === 'coordinator_only' || rawGroupPolicy === 'smart_host'
        ? rawGroupPolicy
        : undefined;
    return {
      id: text(source['id']) ?? text(source['teamId']) ?? '',
      name: text(source['name']) ?? text(source['teamId']) ?? '',
      mode: text(source['mode']) ?? text(source['coordinationMode']) ?? 'collaborative',
      ...(text(source['description']) ? { description: text(source['description']) } : {}),
      ...(leadAgentId !== undefined ? { leadAgentId: (leadAgentId as string | null | undefined) ?? null } : {}),
      ...(leadRoleId !== undefined ? { leadRoleId: (leadRoleId as string | null | undefined) ?? null } : {}),
      ...(sharedInstructions !== undefined ? { sharedInstructions: (sharedInstructions as string | null | undefined) ?? null } : {}),
      ...(defaultGroupPolicy ? { defaultGroupPolicy } : {}),
      members,
    };
  }).filter((team) => team.id.length > 0);
}

export function normalizeTeamRunSummary(input: unknown): TeamRunSummary {
  const source = record(input);
  const runId = text(source['runId']) ?? text(source['teamRunId']) ?? '';
  const jvRaw = source['judgeVerdict'];
  const jv = record(jvRaw);
  const scores = record(jv['scoresByTeamId']);
  const scoresOut: Record<string, number> = {};
  for (const [k, v] of Object.entries(scores)) {
    if (typeof v === 'number' && Number.isFinite(v)) scoresOut[k] = v;
  }
  const candidateLabelsRaw = record(jv['candidateLabels']);
  const candidateLabels: Record<string, string> = {};
  for (const [k, v] of Object.entries(candidateLabelsRaw)) {
    if (typeof v === 'string' && v.trim()) candidateLabels[k] = v.trim();
  }
  const participantVendors = Array.isArray(jv['participantVendors'])
    ? jv['participantVendors'].map((x) => String(x)).filter(Boolean)
    : undefined;
  const graftedFromTeamIds = Array.isArray(jv['graftedFromTeamIds'])
    ? jv['graftedFromTeamIds'].map((x) => String(x)).filter(Boolean)
    : undefined;
  const crossVendorRaw = text(jv['crossVendorStatus']);
  const crossVendorStatus: 'verified' | 'same_vendor_warning' | 'unknown' | undefined =
    crossVendorRaw === 'verified' ||
    crossVendorRaw === 'same_vendor_warning' ||
    crossVendorRaw === 'unknown'
      ? crossVendorRaw
      : undefined;
  const interrogateReport =
    jv['interrogateReport'] && typeof jv['interrogateReport'] === 'object' && !Array.isArray(jv['interrogateReport'])
      ? (jv['interrogateReport'] as TeamRunSummary['judgeVerdict'] extends infer V
          ? V extends { interrogateReport?: infer R }
            ? R
            : never
          : never)
      : undefined;

  const judgeVerdict = jvRaw && typeof jvRaw === 'object' && !Array.isArray(jvRaw)
    ? {
        ...(jv['winnerTeamId'] !== undefined ? { winnerTeamId: (jv['winnerTeamId'] as string | null) } : {}),
        ...(jv['winnerTeamName'] !== undefined ? { winnerTeamName: (jv['winnerTeamName'] as string | null) } : {}),
        ...(text(jv['rationale']) ? { rationale: text(jv['rationale']) } : {}),
        ...(Object.keys(scoresOut).length > 0 ? { scoresByTeamId: scoresOut } : {}),
        ...(text(jv['judgedBy']) ? { judgedBy: text(jv['judgedBy']) } : {}),
        ...(typeof jv['blinded'] === 'boolean' ? { blinded: jv['blinded'] } : {}),
        ...(Object.keys(candidateLabels).length > 0 ? { candidateLabels } : {}),
        ...(crossVendorStatus ? { crossVendorStatus } : {}),
        ...(jv['judgeVendor'] !== undefined ? { judgeVendor: (jv['judgeVendor'] as string | null) } : {}),
        ...(participantVendors ? { participantVendors } : {}),
        ...(typeof jv['swapOrderChecked'] === 'boolean' ? { swapOrderChecked: jv['swapOrderChecked'] } : {}),
        ...(typeof jv['positionBiasDetected'] === 'boolean' ? { positionBiasDetected: jv['positionBiasDetected'] } : {}),
        ...(jv['graftSummary'] !== undefined ? { graftSummary: (jv['graftSummary'] as string | null) } : {}),
        ...(graftedFromTeamIds ? { graftedFromTeamIds } : {}),
        ...(interrogateReport !== undefined ? { interrogateReport } : {}),
      }
    : null;

  const normalizeOutcome = (raw: unknown, fallbackTeamId?: string): TeamRunOutcomeView | null => {
    const r = record(raw);
    const teamId = text(r['teamId']) ?? text(fallbackTeamId) ?? '';
    if (!teamId) return null;
    const scoreFromMap = scoresOut[teamId];
    const score = typeof scoreFromMap === 'number'
      ? scoreFromMap
      : (typeof r['score'] === 'number' && Number.isFinite(r['score']) ? r['score'] as number : undefined);
    const summary = text(r['finalSummary']) ?? text(r['summary']) ?? text(r['output']) ?? '';
    const rawMembers = Array.isArray(r['memberResults']) ? r['memberResults'] : undefined;
    const memberResults: TeamRunMemberResultView[] | undefined = rawMembers?.map((mr) => {
      const m = record(mr);
      return {
        memberId: text(m['memberId']) ?? '',
        ...(m['label'] !== undefined ? { label: m['label'] as string | null } : {}),
        ...(m['agentId'] !== undefined ? { agentId: m['agentId'] as string | null } : {}),
        ...(text(m['roleId']) ? { roleId: text(m['roleId']) } : {}),
        ...(text(m['status']) ? { status: text(m['status']) } : {}),
        ...(text(m['summary']) ? { summary: text(m['summary']) } : {}),
        ...(typeof m['durationMs'] === 'number' ? { durationMs: m['durationMs'] } : {}),
        ...(m['taskRunId'] !== undefined ? { taskRunId: m['taskRunId'] as string | null } : {}),
      };
    });
    return {
      teamId,
      ...(text(r['teamName']) ? { teamName: text(r['teamName']) } : {}),
      ...(text(r['status']) ? { status: text(r['status']) } : {}),
      summary,
      ...(r['finalOutput'] !== undefined ? { finalOutput: r['finalOutput'] as Record<string, unknown> | null } : {}),
      ...(score !== undefined ? { score } : {}),
      ...(typeof r['durationMs'] === 'number' ? { durationMs: r['durationMs'] } : {}),
      ...(memberResults ? { memberResults } : {}),
      ...(text(r['output']) && r['output'] !== summary ? { output: text(r['output']) } : {}),
    };
  };

  const rawResults = source['results'];
  let results: TeamRunOutcomeView[] = [];
  if (rawResults && typeof rawResults === 'object' && !Array.isArray(rawResults)) {
    results = Object.entries(rawResults as Record<string, unknown>)
      .map(([k, v]) => normalizeOutcome(v, k))
      .filter((x): x is TeamRunOutcomeView => x !== null);
  } else if (Array.isArray(rawResults)) {
    results = rawResults
      .map((v) => normalizeOutcome(v))
      .filter((x): x is TeamRunOutcomeView => x !== null);
  }

  const winnerTeamId = text(source['humanWinnerTeamId'])
    ?? text(jv['winnerTeamId'])
    ?? text(source['winnerTeamId'])
    ?? null;
  const mode = text(source['mode']);
  const teamIds = Array.isArray(source['teamIds']) ? source['teamIds'].map(String).filter(Boolean) : undefined;
  const rubric = Array.isArray(source['rubric']) ? source['rubric'].map(String).filter(Boolean) : undefined;

  return {
    runId,
    ...(mode ? { mode, kind: mode } : {}),
    archived: source['archived'] === true || Number(source['archived'] ?? 0) === 1,
    ...(text(source['threadId']) ? { threadId: text(source['threadId']) } : {}),
    status: text(source['status']) ?? 'unknown',
    ...(text(source['prompt']) ? { prompt: text(source['prompt']) } : {}),
    ...(text(source['teamId']) ? { teamId: text(source['teamId']) } : {}),
    ...(teamIds ? { teamIds } : {}),
    ...(rubric ? { rubric } : {}),
    winnerTeamId,
    ...(source['humanWinnerTeamId'] !== undefined ? { humanWinnerTeamId: (source['humanWinnerTeamId'] as string | null) } : {}),
    ...(source['humanWinnerNote'] !== undefined ? { humanWinnerNote: (source['humanWinnerNote'] as string | null) } : {}),
    ...(judgeVerdict ? { judgeVerdict } : {}),
    ...(text(source['createdAt']) ? { createdAt: text(source['createdAt']) } : {}),
    ...(text(source['updatedAt']) ? { updatedAt: text(source['updatedAt']) } : {}),
    results,
  };
}

export function normalizeTeamRunSummaries(input: unknown): TeamRunSummary[] {
  if (!Array.isArray(input)) return [];
  return input.map(normalizeTeamRunSummary).filter((r) => r.runId.length > 0);
}

export function resolveThreadTargetAgent(thread: ChatThreadSummary | undefined): string | null {
  return thread?.targetKind === 'agent' && thread.targetId ? thread.targetId : null;
}

export function resetForAgentChat(): { activeThreadId: null; messages: [] } {
  return { activeThreadId: null, messages: [] };
}

export function agentDisplayName(agent: AgentSummary): string {
  const custom = agent.source === 'local_registry' || (!agent.source && !agent.id.startsWith('builtin:') && !agent.id.startsWith('role:'));
  return (
    text(agent.nickname?.trim()) ??
    text(agent.display_name?.trim()) ??
    (agent.chat_exposure === 'assistant' || custom ? text(agent.description) : undefined) ??
    text(agent.name) ??
    agent.id
  );
}

export function defaultAvatarForAgent(id: string): string {
  if (id === 'general-assistant') return '✦';
  if (id === 'coding-assistant') return '💻';
  if (id === 'office-assistant') return '📄';
  if (id === 'ops-assistant') return '🛡';
  return '🤖';
}

export function resolveAvatarRenderSpec(
  avatar: string | null | undefined,
  agentId: string,
): { kind: 'emoji' | 'image' | 'preset'; value: string; fallbackEmoji: string } {
  const fallbackEmoji = defaultAvatarForAgent(agentId);
  if (avatar && avatar.startsWith('preset:')) {
    return { kind: 'preset', value: avatar.slice(7), fallbackEmoji };
  }
  if (avatar && (avatar.startsWith('https://') || avatar.startsWith('http://'))) {
    return { kind: 'image', value: avatar, fallbackEmoji };
  }
  if (avatar && avatar.trim()) {
    return { kind: 'emoji', value: avatar.trim(), fallbackEmoji };
  }
  return { kind: 'emoji', value: fallbackEmoji, fallbackEmoji };
}

export function resolveBubbleSenderDisplay(
  m: { senderLabel?: string; targetId?: string; metadata?: unknown },
  agents: readonly AgentSummary[],
): { label: string; avatar?: string | null; agentId?: string } {
  const meta = record(m.metadata);
  const isGroup = Boolean(meta['speakerMemberId'] || meta['groupTurnId']);
  const metaAgentId = typeof meta['agentId'] === 'string' && meta['agentId'] ? meta['agentId'] : undefined;
  const agentId = metaAgentId ?? (!isGroup ? m.targetId : undefined);
  const matched = agentId ? agents.find((a) => a.id === agentId) : undefined;
  const senderAvatar = text(meta['senderAvatar']);
  if (isGroup) {
    return {
      label: m.senderLabel || '成员',
      ...(matched?.avatar || senderAvatar ? { avatar: matched?.avatar ?? senderAvatar } : {}),
      ...(agentId ? { agentId } : {}),
    };
  }
  if (matched) {
    return {
      label: agentDisplayName(matched),
      ...(matched.avatar !== undefined ? { avatar: matched.avatar } : senderAvatar ? { avatar: senderAvatar } : {}),
      agentId,
    };
  }
  return {
    label: m.senderLabel || agentId || 'Agent',
    ...(senderAvatar ? { avatar: senderAvatar } : {}),
    ...(agentId ? { agentId } : {}),
  };
}

export function defaultGroupMemberLabel(agent: AgentSummary, zh: boolean): string {
  if (agent.nickname?.trim()) return agent.nickname.trim();
  if (agent.id === 'general-assistant') return zh ? '通用助手' : 'Assistant';
  if (agent.id === 'coding-assistant') return zh ? '编程助手' : 'Coding';
  if (agent.id === 'office-assistant') return zh ? '文档助手' : 'Office';
  if (agent.id === 'ops-assistant') return zh ? '运维管家' : 'Ops';
  return agentDisplayName(agent);
}

export function isAgentOptionAvailable(agent: AgentSummary): boolean {
  return agent.effective_enabled !== false;
}

export function buildNewWorkflowDefinition(workflowId: string, name: string): WorkflowDefinitionDoc {
  return {
    schemaVersion: 1,
    workflowId,
    name,
    owner: 'platform',
    description: 'Created from Dashboard Workbench.',
    tags: [],
    inputSchema: { fields: { brief: { type: 'string', required: true } } },
    outputSchema: { fields: { report: { type: 'string', required: false } } },
    permissionRequirements: { maxTier: 'read', allowedTools: ['read', 'grep', 'find', 'ls'] },
    compatibility: { minKdkVersion: '0.11.0' },
    placement: { scope: 'fleet_portable', strategy: 'per_stage' },
    maxParallel: 1,
    failurePolicy: 'stop',
    nodes: [{
      id: 'execute_brief',
      kind: 'agent',
      dependsOn: [],
      roleId: 'coding/scout',
      taskPrompt: '{{brief}}',
      timeoutSeconds: 300,
    }],
    edges: [],
  } as WorkflowDefinitionDoc;
}

export function buildCreateTeamPayload(name: string, coordinationMode: string, memberAgentIds: string[]) {
  return {
    name,
    coordinationMode,
    members: memberAgentIds.map((agentId) => ({ agentId })),
  };
}

export function shouldOpenStudioAfterCreate(
  pendingStudioId: string,
  activeWorkflowId: string,
  hasDefinition: boolean,
  hasDraft: boolean,
): boolean {
  return pendingStudioId.length > 0 && pendingStudioId === activeWorkflowId && hasDefinition && hasDraft;
}

export function isDailyChatAgent(agent: AgentSummary): boolean {
  return agent.effective_enabled !== false && agent.chat_exposure === 'assistant';
}

export function pickDefaultChatAgentId(currentId: string, agents: AgentSummary[]): string {
  const candidates = agents.filter(isDailyChatAgent);
  if (candidates.some((agent) => agent.id === currentId)) return currentId;
  return candidates.find((agent) => agent.id === 'general-assistant')?.id ?? candidates[0]?.id ?? '';
}

export function chatAgentLabel(agent: AgentSummary): string {
  if (agent.nickname?.trim()) return agent.nickname.trim();
  return agent.id === 'general-assistant' ? '通用助手（日常对话）' : agentDisplayName(agent);
}

export function chatAgentCompactLabel(agent: AgentSummary): string {
  if (agent.nickname?.trim()) {
    const nn = agent.nickname.trim();
    return nn.length > 24 ? `${nn.slice(0, 23)}…` : nn;
  }
  if (agent.id === 'general-assistant') return '通用助手';
  const candidate = agent.display_name?.trim() || agentDisplayName(agent);
  return candidate.length > 24 ? `${candidate.slice(0, 23)}…` : candidate;
}

export function composerStateForThread(
  thread: { targetKind?: string | null; targetId?: string | null } | null | undefined,
): { mode: 'agent' | 'team' | 'arena'; agentId?: string; teamId: string; arenaTeamIds: string[] } {
  if (thread?.targetKind === 'team') {
    return { mode: 'team', teamId: thread.targetId ?? '', arenaTeamIds: [] };
  }
  if (thread?.targetKind === 'arena') {
    return {
      mode: 'arena',
      teamId: '',
      arenaTeamIds: (thread.targetId ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    };
  }
  const agentId = thread?.targetId ? thread.targetId : undefined;
  return { mode: 'agent', ...(agentId ? { agentId } : {}), teamId: '', arenaTeamIds: [] };
}

export function resolveAppendableThreadId(
  activeThreadId: string | null,
  threads: ChatThreadSummary[],
  target: { mode: 'agent' | 'team' | 'arena'; agentId?: string; teamId?: string; arenaTeamIds?: string[] },
): string | undefined {
  if (!activeThreadId) return undefined;
  const thread = threads.find((item) => item.threadId === activeThreadId);
  if (!thread || thread.targetKind !== target.mode) return undefined;
  if (target.mode === 'agent') return thread.targetId === target.agentId ? activeThreadId : undefined;
  if (target.mode === 'team') return thread.targetId === target.teamId ? activeThreadId : undefined;
  return thread.targetId === (target.arenaTeamIds ?? []).join(',') ? activeThreadId : undefined;
}

export function partitionAgentsByExposure(agents: AgentSummary[]): {
  assistants: AgentSummary[];
  subagents: AgentSummary[];
} {
  return {
    assistants: agents.filter((a) => a.chat_exposure === 'assistant'),
    subagents: agents.filter((a) => a.chat_exposure !== 'assistant'),
  };
}

export type SubagentRunBadge = NonNullable<ChatMessageItem['child_runs']>[number];

export function attachChildRunsToLastAssistant(
  messages: ChatMessageItem[],
  childRuns: ChatMessageItem['child_runs'],
): ChatMessageItem[] {
  if (!childRuns || childRuns.length === 0) return messages;
  let lastIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'assistant') {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx < 0) return messages;
  return messages.map((m, i) => (i === lastIdx ? { ...m, child_runs: childRuns } : m));
}

export function canSubmitDailyAgentChat(agentId: string, chatAgents: AgentSummary[]): boolean {
  return chatAgents.some((a) => a.id === agentId);
}

export function extractChatTeamRunId(m: unknown): string | null {
  const meta = record(record(m)['metadata']);
  const id = meta['teamRunId'];
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

function asPlainRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function normalizeOpenIncidentSummaries(payload: unknown): Array<{
  id: number;
  severity: string;
  category: string;
  status: string;
  title: string;
  summary: string;
  updatedAt?: string;
  titleCode?: string;
  nodeId?: string;
  occurrenceCount?: number;
  lastSeenAt?: string;
  resource?: { kind?: string; id?: string };
}> {
  const root = asPlainRecord(payload);
  const rawList = Array.isArray(root['items'])
    ? root['items']
    : Array.isArray(root['incidents']) ? root['incidents'] : [];
  const out: ReturnType<typeof normalizeOpenIncidentSummaries> = [];
  for (const entry of rawList) {
    const outer = asPlainRecord(entry);
    const nested = asPlainRecord(outer['incident']);
    const inc = Object.keys(nested).length > 0 ? nested : outer;
    const resource = asPlainRecord(inc['resource']);
    const id = Number(outer['id'] ?? inc['id'] ?? 0);
    if (!Number.isFinite(id) || id <= 0) continue;
    const category = String(inc['category'] ?? 'system');
    const titleCode = typeof inc['titleCode'] === 'string' && inc['titleCode'] ? inc['titleCode'] : undefined;
    const title = titleCode || (typeof inc['title'] === 'string' ? inc['title'] : '') || category;
    const updatedAt = typeof inc['lastSeenAt'] === 'string' ? inc['lastSeenAt'] : typeof inc['updatedAt'] === 'string' ? inc['updatedAt'] : undefined;
    const summary = typeof inc['summary'] === 'string' && inc['summary']
      ? inc['summary']
      : `${category} · ${String(resource['id'] ?? inc['nodeId'] ?? '')}`;
    const item: {
      id: number; severity: string; category: string; status: string; title: string; summary: string;
      updatedAt?: string; titleCode?: string; nodeId?: string; occurrenceCount?: number; lastSeenAt?: string;
      resource?: { kind?: string; id?: string };
    } = {
      id,
      severity: String(inc['severity'] ?? 'info'),
      category,
      status: String(inc['status'] ?? 'open'),
      title,
      summary,
    };
    if (updatedAt) {
      item.updatedAt = updatedAt;
      item.lastSeenAt = updatedAt;
    }
    if (titleCode) item.titleCode = titleCode;
    if (typeof inc['nodeId'] === 'string') item.nodeId = inc['nodeId'];
    if (typeof inc['occurrenceCount'] === 'number') item.occurrenceCount = inc['occurrenceCount'];
    if (Object.keys(resource).length > 0) {
      item.resource = {
        ...(typeof resource['kind'] === 'string' ? { kind: resource['kind'] } : {}),
        ...(typeof resource['id'] === 'string' ? { id: resource['id'] } : {}),
      };
    }
    out.push(item);
  }
  return out;
}

export function normalizeReleaseCheckPayload(payload: unknown): Record<string, unknown> {
  const root = asPlainRecord(payload);
  const nested = asPlainRecord(root['release']);
  if (Object.keys(nested).length > 0) return { ...nested };
  return { ...root };
}


export function projectWorkspacePath(p: { root_path?: string | null; path?: string | null } | null | undefined): string {
  if (!p || typeof p !== 'object') return '';
  if (typeof p.root_path === 'string' && p.root_path.trim()) return p.root_path.trim();
  if (typeof p.path === 'string' && p.path.trim()) return p.path.trim();
  return '';
}

export function normalizeProjectSummary(raw: Record<string, unknown>): ProjectSummary {
  const rec = raw && typeof raw === 'object' ? raw : {};
  const ws = projectWorkspacePath(rec as { root_path?: string; path?: string });
  const title = typeof rec['title'] === 'string' && rec['title'].trim() ? rec['title'].trim() : '';
  const nameField = typeof rec['name'] === 'string' && rec['name'].trim() ? rec['name'].trim() : '';
  const id = typeof rec['id'] === 'string' ? rec['id'] : '';
  const name = nameField || title || id || ws;
  return {
    ...(rec as unknown as ProjectSummary),
    root_path: ws,
    path: ws,
    name,
  };
}

export function normalizeProjectSummaries(input: unknown): ProjectSummary[] {
  if (!Array.isArray(input)) return [];
  return input
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
    .map((item) => normalizeProjectSummary(item));
}

export interface ComposerProjectOption {
  id: string;
  projectId: string;
  label: string;
  sub: string;
}

export function buildComposerProjectOptions(
  projects: ReadonlyArray<{ id: string; title?: string; name?: string; root_path?: string | null; path?: string | null; archived?: boolean }>,
): ComposerProjectOption[] {
  const out: ComposerProjectOption[] = [];
  for (const p of projects ?? []) {
    if (!p || p.archived) continue;
    const ws = projectWorkspacePath(p);
    if (!ws) continue;
    const label = (typeof p.title === 'string' && p.title.trim())
      || (typeof p.name === 'string' && p.name.trim())
      || String(p.id ?? ws);
    out.push({ id: ws, projectId: String(p.id ?? ''), label, sub: ws });
  }
  return out;
}
