import type { AgentConfigDetail } from '../../lib/api';
import type { PermissionProfileId } from './permission-profile-model';

function isBuiltinSystemAssistantIdLocal(id: string): boolean {
  return id === 'general-assistant' || id === 'coding-assistant' || id === 'office-assistant' || id === 'ops-assistant';
}

function parseProfileIdLocal(raw: unknown): PermissionProfileId | null {
  return raw === 'read_only' || raw === 'daily_collab' || raw === 'trusted_auto' ? raw : null;
}

export interface AgentFormSubmitValues {
  permission_profile: PermissionProfileId | 'inherit';
  id: string;
  role: string;
  description: string;
  enabled: boolean;
  chat_exposure: 'assistant' | 'subagent';
  version: string;
  owner: string;
  compatibility_platforms: string[];
  compatibility_architectures: string;
  soul: string;
  persona_overlay: string;
  nickname: string;
  avatar: string;
  chat_pinned: boolean;
  skills: string[];
  tools: string[];
  tools_mode: 'inherit' | 'custom';
  mcp_tools: Array<{ server: string; allow: string[] }>;
  mcp_tools_mode?: 'inherit' | 'custom' | 'none';
  memory_namespace: string;
  reasoning_style: string;
  model_tier: string;
  focus_bias: string[];
  preferred_worker: string;
  network_scope: 'local_only' | 'any' | '';
  data_policy: 'local_only' | 'cloud_allowed';
  persona_data_policy_override?: 'local_only' | 'cloud_allowed';
  model_backend: string;
  model_id: string;
  extra_tools: string[];
  max_turns: number | '';
  subagent_policy: 'auto_review' | 'always_ask' | 'auto_all';
  allowed_workflows: string[];
  delegation_enabled: boolean;
  federation_exposure?: 'off' | 'metadata_only' | 'callable';
  federation_max_concurrent?: number | '';
  whitelistMode: 'all' | 'selected';
  allowed_subagents?: string[];
}

export function isSystemOverlayAgentId(id: string): boolean {
  return isBuiltinSystemAssistantIdLocal(id) || id.startsWith('builtin:') || id.startsWith('role:');
}

export function agentDetailToFormValues(
  detail: Partial<AgentConfigDetail>,
  mode: 'assistant' | 'subagent',
): AgentFormSubmitValues {
  const dp = detail.data_policy
    ?? (detail.id
      ? (detail.effective_data_policy ?? (mode === 'assistant' ? 'cloud_allowed' : 'local_only'))
      : (mode === 'assistant' ? 'cloud_allowed' : 'local_only'));
  const allowedSub = Array.isArray(detail.allowed_subagents)
    ? [...detail.allowed_subagents]
    : undefined;
  return {
    permission_profile: parseProfileIdLocal(detail.permission_profile) ?? 'inherit',
    id: detail.id ?? '',
    role: detail.role || 'general/researcher',
    description: detail.description ?? '',
    enabled: detail.enabled ?? true,
    chat_exposure: detail.chat_exposure ?? mode,
    version: detail.version || '1.0.0',
    owner: detail.owner || 'local',
    compatibility_platforms: Array.isArray(detail.compatibility?.platforms)
      ? [...detail.compatibility!.platforms!]
      : [],
    compatibility_architectures: (detail.compatibility?.architectures ?? []).join(', '),
    soul: detail.soul ?? (detail.id && isBuiltinSystemAssistantIdLocal(detail.id) ? (detail.effective_soul ?? '') : ''),
    persona_overlay: detail.persona_overlay ?? '',
    nickname: detail.nickname ?? '',
    avatar: detail.avatar ?? '',
    chat_pinned: detail.chat_pinned !== false,
    skills: Array.isArray(detail.skills) ? [...detail.skills] : [],
    tools: Array.isArray(detail.tools) ? [...detail.tools] : [],
    tools_mode: Array.isArray(detail.tools) ? 'custom' : 'inherit',
    mcp_tools: Array.isArray(detail.mcp_tools)
      ? detail.mcp_tools.map((m) => ({ server: m.server, allow: [...m.allow] }))
      : [],
    mcp_tools_mode: !Array.isArray(detail.mcp_tools) ? 'inherit' : detail.mcp_tools.length === 0 ? 'none' : 'custom',
    memory_namespace: detail.memory_namespace ?? '',
    reasoning_style: detail.reasoning_style ?? '',
    model_tier: detail.model_tier ?? '',
    focus_bias: Array.isArray(detail.focus_bias) ? [...detail.focus_bias] : [],
    preferred_worker: detail.preferred_worker ?? '',
    network_scope: detail.network_scope ?? '',
    data_policy: dp,
    model_backend: detail.model_backend ?? '',
    model_id: detail.model_id ?? '',
    extra_tools: Array.isArray(detail.extra_tools) ? [...detail.extra_tools] : [],
    max_turns: typeof detail.max_turns === 'number' ? detail.max_turns : '',
    subagent_policy: detail.subagent_policy === 'always_ask' || detail.subagent_policy === 'auto_all' ? detail.subagent_policy : 'auto_review',
    allowed_workflows: Array.isArray(detail.allowed_workflows) ? [...detail.allowed_workflows] : [],
    delegation_enabled: detail.delegation_enabled ?? mode === 'assistant',
    federation_exposure: detail.federation_exposure ?? 'off',
    federation_max_concurrent: typeof detail.federation_max_concurrent === 'number' ? detail.federation_max_concurrent : '',
    whitelistMode: allowedSub !== undefined ? 'selected' : 'all',
    allowed_subagents: allowedSub ?? [],
  };
}

function validateBasicModelAndTurns(v: AgentFormSubmitValues): { mb: string; mi: string } {
  const mb = (v.model_backend ?? '').trim();
  const mi = (v.model_id ?? '').trim();
  if (Boolean(mb) !== Boolean(mi)) {
    throw new Error('model_backend 与 model_id 需同时填写（或同时留空继承 Role 模型槽位）');
  }
  if (v.max_turns !== '' && v.max_turns !== undefined) {
    if (typeof v.max_turns !== 'number' || !Number.isInteger(v.max_turns) || v.max_turns < 1 || v.max_turns > 40) {
      throw new Error('max_turns 必须为 1–40 的整数');
    }
  }
  return { mb, mi };
}

export function basicValuesToUpsertBody(v: AgentFormSubmitValues, isEdit: boolean): Record<string, unknown> {
  const architectures = Array.from(
    new Set(v.compatibility_architectures.split(',').map((s) => s.trim()).filter(Boolean)),
  );
  const { mb, mi } = validateBasicModelAndTurns(v);
  const body: Record<string, unknown> = {
    role: v.role,
    enabled: v.enabled,
    chat_exposure: v.chat_exposure,
    version: v.version.trim() || '1.0.0',
    owner: v.owner.trim() || 'local',
    compatibility: {
      ...(v.compatibility_platforms.length ? { platforms: v.compatibility_platforms } : {}),
      ...(architectures.length ? { architectures } : {}),
    },
    memory_namespace: v.memory_namespace.trim(),
    data_policy: v.data_policy,
    permission_profile: v.permission_profile === 'inherit' ? null : v.permission_profile,
    max_turns: v.max_turns !== '' && v.max_turns !== undefined ? v.max_turns : null,
    subagent_policy: v.subagent_policy,
    delegation_enabled: v.delegation_enabled,
    allowed_workflows: v.allowed_workflows,
    model_tier: v.model_tier || null,
    federation_exposure: v.federation_exposure ?? 'off',
    federation_max_concurrent: v.federation_max_concurrent !== '' && v.federation_max_concurrent !== undefined ? v.federation_max_concurrent : null,
    chat_pinned: v.chat_pinned,
  };
  if (v.preferred_worker.trim()) body['preferred_worker'] = v.preferred_worker.trim();
  else if (isEdit) body['preferred_worker'] = '';
  if (v.network_scope) body['network_scope'] = v.network_scope;
  else if (isEdit) body['network_scope'] = null;
  if (Array.isArray(v.allowed_subagents)) body['allowed_subagents'] = v.allowed_subagents;
  else if (isEdit) body['allowed_subagents'] = null;
  if (mb && mi) {
    body['model_backend'] = mb;
    body['model_id'] = mi;
  } else if (isEdit) {
    body['model_backend'] = null;
    body['model_id'] = null;
  }
  return body;
}

export function personaValuesToPatchBody(v: AgentFormSubmitValues): Record<string, unknown> {
  const mcpTools = v.mcp_tools
    .map((m) => ({
      server: m.server.trim(),
      allow: Array.from(new Set(m.allow.map((a) => a.trim()).filter(Boolean))),
    }))
    .filter((m) => m.server && m.allow.length > 0);
  if (v.mcp_tools_mode === 'custom' && mcpTools.length === 0) {
    throw new Error('自定义 MCP 模式下至少配置一个有效 Server；如需禁用全部请选择 none，如需跟随 Role 请选择 inherit');
  }
  const body: Record<string, unknown> = {
    nickname: v.nickname.trim() || null,
    avatar: v.avatar.trim() || null,
    chat_pinned: v.chat_pinned,
    description: v.description.trim(),
    soul: v.soul.trim() ? v.soul.trim() : null,
    persona_overlay: v.persona_overlay.trim() ? v.persona_overlay.trim() : null,
    skills: Array.from(new Set(v.skills.map((s) => s.trim()).filter(Boolean))),
    tools: v.tools_mode === 'inherit' ? null : Array.from(new Set(v.tools)),
    mcp_tools: v.mcp_tools_mode === 'inherit' ? null : v.mcp_tools_mode === 'none' ? [] : mcpTools,
    reasoning_style: v.reasoning_style || null,
    focus_bias: Array.from(new Set(v.focus_bias.map((s) => s.trim()).filter(Boolean))),
  };
  if (v.persona_data_policy_override) {
    body['data_policy'] = v.persona_data_policy_override;
  }
  if (v.tools_mode === 'custom') {
    body['extra_tools'] = [];
  }
  return body;
}

export function formValuesToUpsertBody(v: AgentFormSubmitValues, isEdit: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ...basicValuesToUpsertBody(v, isEdit),
    description: v.description,
    mcp_tools: v.mcp_tools,
    skills: v.skills,
    extra_tools: Array.isArray(v.extra_tools) ? [...v.extra_tools] : [],
    focus_bias: v.focus_bias,
  };
  const soul = v.soul.trim();
  if (soul) body['soul'] = soul;
  else if (isEdit) body['soul'] = null;
  if (v.persona_overlay.trim()) body['persona_overlay'] = v.persona_overlay.trim();
  else if (isEdit) body['persona_overlay'] = '';
  if (v.reasoning_style) body['reasoning_style'] = v.reasoning_style;
  else if (isEdit) body['reasoning_style'] = null;
  body['nickname'] = v.nickname.trim() || null;
  body['avatar'] = v.avatar.trim() || null;
  if (v.tools_mode === 'custom') body['tools'] = Array.from(new Set(v.tools));
  else if (isEdit) body['tools'] = null;
  if (v.mcp_tools_mode === 'inherit') body['mcp_tools'] = null;
  else if (v.mcp_tools_mode === 'none') body['mcp_tools'] = [];
  return body;
}

export function buildAgentSaveRequest(
  values: AgentFormSubmitValues,
  scope: 'basic' | 'persona' | 'all',
  isEdit: boolean,
): { method: 'PUT' | 'PATCH'; body: Record<string, unknown> } {
  if (scope === 'persona' && isEdit) {
    return { method: 'PATCH', body: personaValuesToPatchBody(values) };
  }
  if (scope === 'basic' && isEdit) {
    const body = basicValuesToUpsertBody(values, true);
    if (!values.memory_namespace.trim()) body['memory_namespace'] = `agent:${values.id}`;
    return { method: 'PUT', body };
  }
  const body = formValuesToUpsertBody(values, isEdit);
  if (!values.memory_namespace.trim()) body['memory_namespace'] = `agent:${values.id}`;
  return { method: 'PUT', body };
}
