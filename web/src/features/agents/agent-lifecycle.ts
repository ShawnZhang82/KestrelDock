import type { AgentSummary } from '../../lib/api';

export interface AgentActionPolicy {
  canEdit: boolean;
  canSave: boolean;
  canDelete: boolean;
  canChat: boolean;
  reason: '' | 'builtin_read_only' | 'agent_disabled' | 'subagent_only';
}

export function getAgentActionPolicy(agent: AgentSummary): AgentActionPolicy {
  const builtIn = agent.source === 'builtin_role'
    || agent.source === 'role_alias'
    || agent.id.startsWith('builtin:')
    || agent.id.startsWith('role:');
  const enabled = agent.effective_enabled !== false;
  const subagentOnly = agent.chat_exposure === 'subagent' || (agent.chat_exposure === undefined && builtIn);
  const canChat = enabled && !subagentOnly;
  return {
    canEdit: !builtIn,
    canSave: !builtIn,
    canDelete: !builtIn,
    canChat,
    reason: !enabled ? 'agent_disabled' : subagentOnly ? (builtIn ? 'builtin_read_only' : 'subagent_only') : '',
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
