import type { AgentSummary } from '../../lib/api';

function isBuiltinSystemAssistantIdLocal(id: string): boolean {
  return id === 'general-assistant' || id === 'coding-assistant' || id === 'office-assistant' || id === 'ops-assistant';
}

export interface AgentActionPolicy {
  canEdit: boolean;
  canSave: boolean;
  canDelete: boolean;
  canChat: boolean;
  canResetDefault: boolean;
  reason: '' | 'builtin_read_only' | 'agent_disabled' | 'subagent_only';
}

export function getAgentActionPolicy(agent: AgentSummary): AgentActionPolicy {
  const systemDerived = agent.source === 'builtin_role'
    || agent.source === 'role_alias'
    || agent.id.startsWith('builtin:')
    || agent.id.startsWith('role:');
  const enabled = agent.effective_enabled !== false;
  const isProtectedSystemAssistant = isBuiltinSystemAssistantIdLocal(agent.id);
  const subagentOnly = !isProtectedSystemAssistant && (agent.chat_exposure === 'subagent' || (agent.chat_exposure === undefined && systemDerived));
  const canChat = enabled && !subagentOnly;
  return {
    canEdit: true,
    canSave: true,
    canDelete: !isProtectedSystemAssistant,
    canChat,
    canResetDefault: isProtectedSystemAssistant || systemDerived || Boolean(agent.has_local_override),
    reason: !enabled && !subagentOnly ? 'agent_disabled' : subagentOnly ? 'subagent_only' : '',
  };
}

export async function requestAgentDeletion(
  agent: AgentSummary,
  confirm: (agentId: string) => boolean,
  deleteAgent: (agentId: string) => Promise<unknown>,
): Promise<boolean> {
  if (!getAgentActionPolicy(agent).canDelete) return false;
  if (!confirm(agent.id)) return false;
  await deleteAgent(agent.id);
  return true;
}
