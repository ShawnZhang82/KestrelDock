import type { AgentDefinition } from './agent-registry.js';
import type { RoleRegistry } from './registry.js';
import type { RoleDefinition, RoleMcpToolBinding, RoleSkillContent } from './types.js';

export function isSystemOverlayAgentId(id: string): boolean {
  return id === 'general-assistant' || id.startsWith('builtin:') || id.startsWith('role:');
}

export function getEffectiveDelegationConfig(agent: {
  chat_exposure?: 'assistant' | 'subagent';
  delegation_enabled?: boolean;
  allowed_subagents?: string[];
}): { enabled: boolean; allowedSubagents?: string[] } {
  const enabled = agent.delegation_enabled ?? agent.chat_exposure === 'assistant';
  return {
    enabled,
    ...(Array.isArray(agent.allowed_subagents) ? { allowedSubagents: [...agent.allowed_subagents] } : {}),
  };
}

function narrowMcpSubset(
  roleMcpTools: readonly RoleMcpToolBinding[],
  agentMcpTools: readonly RoleMcpToolBinding[] | undefined,
  agentId?: string,
): RoleMcpToolBinding[] {
  if (agentMcpTools === undefined) {
    return roleMcpTools.map((b) => ({ server: b.server, allow: [...b.allow] }));
  }
  if (agentMcpTools.length === 0) return [];
  const roleByServer = new Map<string, Set<string>>();
  for (const binding of roleMcpTools) {
    const existing = roleByServer.get(binding.server) ?? new Set<string>();
    for (const tool of binding.allow) existing.add(tool);
    roleByServer.set(binding.server, existing);
  }
  const narrowed = new Map<string, Set<string>>();
  const label = agentId ? `Agent '${agentId}'` : 'Agent';
  for (const binding of agentMcpTools) {
    const allowedByRole = roleByServer.get(binding.server);
    if (!allowedByRole) {
      throw new Error(`${label} cannot widen mcp_tools: server '${binding.server}' is not authorized by its role`);
    }
    const roleAllowsAll = allowedByRole.has('*');
    const target = narrowed.get(binding.server) ?? new Set<string>();
    for (const tool of binding.allow) {
      if (!roleAllowsAll && !allowedByRole.has(tool)) {
        throw new Error(`${label} cannot widen mcp_tools: tool '${binding.server}/${tool}' is not authorized by its role`);
      }
      target.add(tool);
    }
    narrowed.set(binding.server, target);
  }
  return Array.from(narrowed.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([server, allowSet]) => ({ server, allow: Array.from(allowSet).sort() }));
}

export interface EffectiveAgentRuntimeConfig {
  soulContent: string;
  dataPolicy: 'local_only' | 'cloud_allowed';
  networkScope?: 'local_only' | 'any';
  mcpTools: RoleMcpToolBinding[];
  skills: RoleSkillContent[];
  tools: string[];
  prePipeline: RoleDefinition['pre_pipeline'];
  resultSchema: string | undefined;
}

export function resolveEffectiveAgentRuntime(args: {
  role: RoleDefinition;
  agent: Pick<
    AgentDefinition,
    | 'soul'
    | 'mcp_tools'
    | 'skills'
    | 'persona_overlay'
    | 'reasoning_style'
    | 'model_tier'
    | 'focus_bias'
    | 'memory_namespace'
    | 'data_policy'
    | 'network_scope'
  >;
  chatExposure: 'assistant' | 'subagent';
  independent: boolean;
  subjectId: string;
  roleRegistry: RoleRegistry;
  validateMcpBindings?: (
    subjectId: string,
    dataPolicy: 'local_only' | 'cloud_allowed',
    bindings: RoleMcpToolBinding[],
  ) => void;
}): EffectiveAgentRuntimeConfig {
  const { role, agent, chatExposure, independent, subjectId, roleRegistry, validateMcpBindings } = args;
  const dataPolicy = agent.data_policy ?? role.data_policy;
  if (agent.network_scope === 'any' && dataPolicy === 'local_only') {
    throw new Error(`Agent '${subjectId}' network_scope 'any' violates data_policy 'local_only'`);
  }
  const mcpTools = independent
    ? agent.mcp_tools !== undefined
      ? agent.mcp_tools.map((b) => ({ server: b.server, allow: [...b.allow] }))
      : role.mcp_tools.map((b) => ({ server: b.server, allow: [...b.allow] }))
    : narrowMcpSubset(role.mcp_tools, agent.mcp_tools, subjectId);
  if (validateMcpBindings) {
    validateMcpBindings(subjectId, dataPolicy, mcpTools);
  }

  let skills: RoleSkillContent[];
  let tools: string[];
  if (independent) {
    const resolved = roleRegistry.resolveSkillsIndependent(role.tools, agent.skills ?? []);
    const seen = new Set<string>();
    const merged: RoleSkillContent[] = [];
    for (const sk of [...role.skillContents, ...resolved.skills]) {
      const key = sk.id ?? sk.path;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(sk);
    }
    skills = merged;
    tools = resolved.grantedTools;
  } else {
    skills = agent.skills && agent.skills.length > 0
      ? roleRegistry.resolveSkillsForRole(role, agent.skills)
      : role.skillContents.map((s) => ({ ...s }));
    tools = [...role.tools];
  }

  return {
    soulContent: agent.soul?.trim() ? agent.soul.trim() : role.soulContent,
    dataPolicy,
    ...(agent.network_scope ? { networkScope: agent.network_scope } : {}),
    mcpTools,
    skills,
    tools,
    prePipeline: chatExposure === 'assistant' && independent ? [] : role.pre_pipeline,
    resultSchema: chatExposure === 'assistant' && independent ? undefined : role.result_schema,
  };
}

export function buildPreQueueEffectiveRole(
  role: RoleDefinition,
  selectedAgent: {
    id: string;
    source: string;
    chat_exposure?: 'assistant' | 'subagent';
    has_local_override?: boolean;
    mcp_tools?: RoleMcpToolBinding[];
    soul?: string;
    skills?: string[];
    data_policy?: 'local_only' | 'cloud_allowed';
    network_scope?: 'local_only' | 'any';
    persona_overlay?: string;
    reasoning_style?: string;
    model_tier?: string;
    focus_bias?: string[];
    memory_namespace?: string;
  },
  roleRegistry: RoleRegistry,
): RoleDefinition {
  const indep = selectedAgent.source === 'local_registry' || selectedAgent.chat_exposure === 'assistant' || selectedAgent.has_local_override;
  if (!indep) {
    return selectedAgent.mcp_tools !== undefined
      ? { ...role, mcp_tools: narrowMcpSubset(role.mcp_tools, selectedAgent.mcp_tools, selectedAgent.id) }
      : role;
  }
  const rt = resolveEffectiveAgentRuntime({
    role,
    agent: selectedAgent as never,
    chatExposure: selectedAgent.chat_exposure ?? 'subagent',
    independent: true,
    subjectId: selectedAgent.id,
    roleRegistry,
  });
  return { ...role, data_policy: rt.dataPolicy, mcp_tools: rt.mcpTools };
}
