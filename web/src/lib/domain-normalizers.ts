import type {
  AgentSummary,
  ChatMessageItem,
  ChatThreadSummary,
  TeamSummary,
  WorkflowDefinitionDoc,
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
      const agentId = text(m['agentId']) ?? '';
      const role = text(m['role']) ?? text(m['roleId']);
      return { agentId, ...(role ? { role } : {}) };
    });
    return {
      id: text(source['id']) ?? text(source['teamId']) ?? '',
      name: text(source['name']) ?? text(source['teamId']) ?? '',
      mode: text(source['mode']) ?? text(source['coordinationMode']) ?? 'collaborative',
      ...(text(source['description']) ? { description: text(source['description']) } : {}),
      members,
    };
  }).filter((team) => team.id.length > 0);
}

export function resolveThreadTargetAgent(thread: ChatThreadSummary | undefined): string | null {
  return thread?.targetKind === 'agent' && thread.targetId ? thread.targetId : null;
}

export function resetForAgentChat(): { activeThreadId: null; messages: [] } {
  return { activeThreadId: null, messages: [] };
}

export function agentDisplayName(agent: AgentSummary): string {
  const custom = agent.source === 'local_registry' || (!agent.source && !agent.id.startsWith('builtin:') && !agent.id.startsWith('role:'));
  return (agent.chat_exposure === 'assistant' || custom ? text(agent.description) : undefined) ?? text(agent.name) ?? agent.id;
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
  return agent.id === 'general-assistant' ? '通用助手（日常对话）' : agentDisplayName(agent);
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
