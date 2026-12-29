import type { AgentConfigDetail } from '../../lib/api';
import type { PermissionProfileId } from './permission-profile-model';

function parseProfileIdLocal(raw: unknown): PermissionProfileId | null {
  return raw === 'read_only' || raw === 'daily_collab' || raw === 'trusted_auto' ? raw : null;
}

function inferProfileFromLegacyLocal(input: { write_access?: string | null; permission_tier?: string | null }): PermissionProfileId {
  const tier = input.permission_tier ?? 'read';
  if (tier === 'admin' || tier === 'deploy' || tier === 'execute') return 'trusted_auto';
  if ((input.write_access ?? 'none') === 'none' && tier === 'read') return 'read_only';
  return 'daily_collab';
}

export interface AgentFormSubmitValues {
  permission_profile: PermissionProfileId;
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
  skills: string[];
  mcp_tools: Array<{ server: string; allow: string[] }>;
  mcp_tools_mode?: 'inherit' | 'custom' | 'none';
  memory_namespace: string;
  reasoning_style: string;
  model_tier: string;
  focus_bias: string[];
  preferred_worker: string;
  network_scope: 'local_only' | 'any' | '';
  data_policy: 'local_only' | 'cloud_allowed';
  model_backend: string;
  model_id: string;
  extra_tools: string[];
  max_turns: number | '';
  subagent_policy: 'auto_review' | 'always_ask' | 'auto_all';
  allowed_workflows: string[];
  delegation_enabled: boolean;
  whitelistMode: 'all' | 'selected';
  allowed_subagents?: string[];
}

export function isSystemOverlayAgentId(id: string): boolean {
  return id === 'general-assistant' || id === 'ops-assistant' || id.startsWith('builtin:') || id.startsWith('role:');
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
    permission_profile:
      parseProfileIdLocal(detail.permission_profile) ??
      parseProfileIdLocal(detail.effective_permission_profile) ??
      (detail.id || detail.write_access !== undefined || detail.permission_tier !== undefined
        ? inferProfileFromLegacyLocal(detail)
        : 'daily_collab'),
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
    soul: detail.soul ?? (detail.id === 'general-assistant' || detail.id === 'ops-assistant' ? (detail.effective_soul ?? '') : ''),
    persona_overlay: detail.persona_overlay ?? '',
    skills: Array.isArray(detail.skills) ? [...detail.skills] : [],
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
    whitelistMode: allowedSub !== undefined ? 'selected' : 'all',
    allowed_subagents: allowedSub ?? [],
  };
}

export function formValuesToUpsertBody(v: AgentFormSubmitValues, isEdit: boolean): Record<string, unknown> {
  const architectures = Array.from(
    new Set(v.compatibility_architectures.split(',').map((s) => s.trim()).filter(Boolean)),
  );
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
  const body: Record<string, unknown> = {
    role: v.role,
    description: v.description,
    enabled: v.enabled,
    chat_exposure: v.chat_exposure,
    version: v.version.trim() || '1.0.0',
    owner: v.owner.trim() || 'local',
    compatibility: {
      ...(v.compatibility_platforms.length ? { platforms: v.compatibility_platforms } : {}),
      ...(architectures.length ? { architectures } : {}),
    },
    mcp_tools: v.mcp_tools,
    skills: v.skills,
    memory_namespace: v.memory_namespace.trim(),
    data_policy: v.data_policy,
    permission_profile: v.permission_profile,
    extra_tools: Array.isArray(v.extra_tools) ? [...v.extra_tools] : [],
    max_turns: v.max_turns !== '' && v.max_turns !== undefined ? v.max_turns : null,
    subagent_policy: v.subagent_policy,
    delegation_enabled: v.delegation_enabled,
    allowed_workflows: v.allowed_workflows,
    focus_bias: v.focus_bias,
  };
  const soul = v.soul.trim();
  if (soul) body['soul'] = soul;
  else if (isEdit) body['soul'] = null;
  if (v.persona_overlay.trim()) body['persona_overlay'] = v.persona_overlay.trim();
  else if (isEdit) body['persona_overlay'] = '';
  if (v.preferred_worker.trim()) body['preferred_worker'] = v.preferred_worker.trim();
  else if (isEdit) body['preferred_worker'] = '';
  if (v.network_scope) body['network_scope'] = v.network_scope;
  else if (isEdit) body['network_scope'] = null;
  if (v.reasoning_style) body['reasoning_style'] = v.reasoning_style;
  else if (isEdit) body['reasoning_style'] = null;
  if (v.model_tier) body['model_tier'] = v.model_tier;
  else if (isEdit) body['model_tier'] = null;
  if (Array.isArray(v.allowed_subagents)) body['allowed_subagents'] = v.allowed_subagents;
  else if (isEdit) body['allowed_subagents'] = null;
  if (mb && mi) {
    body['model_backend'] = mb;
    body['model_id'] = mi;
  } else if (isEdit) {
    body['model_backend'] = null;
    body['model_id'] = null;
  }
  if (v.mcp_tools_mode === 'inherit') body['mcp_tools'] = null;
  else if (v.mcp_tools_mode === 'none') body['mcp_tools'] = [];
  return body;
}
