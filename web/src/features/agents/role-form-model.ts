import type { RoleSummaryInGroup } from '../../lib/api';

export interface RoleMcpDraft {
  server: string;
  allow: string[];
}

export interface RoleFormState {
  group: string;
  name: string;
  description: string;
  adapter: string;
  capability: string;
  data_policy: string;
  worker_id: string;
  allowed_workers: string;
  default_worker: string;
  tools: string;
  skills: string[];
  mcp_tools: RoleMcpDraft[];
  queue_priority: number;
  max_concurrent_tasks: string;
  sandbox_profile: string;
  write_access: string;
  permission_tier: string;
  timeout_seconds: number;
  max_turns: number;
  allow_nested_subagents: boolean;
  enabled: boolean;
  soulContent: string;
}

function csv(s: string): string[] {
  return Array.from(new Set(s.split(',').map((x) => x.trim()).filter(Boolean)));
}

const DEFAULT_NEW_ROLE_SOUL = `# 角色职责\n你是该领域的专业执行助手，专注完成用户分派给你的具体任务。\n\n## 行为准则\n1. 先确认目标与边界，再给出结构化、可验证的结果。\n2. 只基于事实与工具返回作答，不编造来源或执行结果。\n`;

export function roleToFormState(
  groupId: string,
  name: string,
  r: Partial<RoleSummaryInGroup>,
): RoleFormState {
  return {
    group: groupId,
    name,
    description: r.description ?? '',
    adapter: r.adapter ?? 'generic_agent',
    capability: r.capability ?? '',
    data_policy: r.data_policy ?? 'local_only',
    worker_id: r.worker_id ?? '',
    allowed_workers: (r.allowed_workers ?? []).join(', '),
    default_worker: r.default_worker ?? '',
    tools: (r.tools ?? ['read']).join(', '),
    skills: Array.isArray(r.skills) ? [...r.skills] : [],
    mcp_tools: Array.isArray(r.mcp_tools)
      ? r.mcp_tools.map((m) => ({ server: m.server, allow: Array.isArray(m.allow) ? [...m.allow] : [] }))
      : [],
    queue_priority: typeof r.queue_priority === 'number' ? r.queue_priority : 0,
    max_concurrent_tasks: r.max_concurrent_tasks != null ? String(r.max_concurrent_tasks) : '',
    sandbox_profile: r.sandbox_profile ?? 'readonly_local_only',
    write_access: r.write_access ?? 'artifacts_only',
    permission_tier: r.permission_tier ?? 'read',
    timeout_seconds: r.timeout_seconds ?? 240,
    max_turns: r.max_turns ?? 4,
    allow_nested_subagents: r.allow_nested_subagents ?? false,
    enabled: r.enabled ?? true,
    soulContent: r.soulContent !== undefined ? r.soulContent : (name ? '' : DEFAULT_NEW_ROLE_SOUL),
  };
}

export function buildRoleSaveBody(s: RoleFormState): Record<string, unknown> {
  const qpRaw = Number(s.queue_priority);
  const mctTrim = s.max_concurrent_tasks.trim();
  const mctRaw = Number(mctTrim);
  return {
    group: s.group.trim(),
    name: s.name.trim(),
    description: s.description.trim(),
    enabled: s.enabled,
    adapter: s.adapter,
    worker_id: s.worker_id.trim() || undefined,
    allowed_workers: csv(s.allowed_workers),
    default_worker: s.default_worker.trim() || undefined,
    capability: s.capability.trim() || null,
    data_policy: s.data_policy,
    tools: csv(s.tools),
    mcp_tools: s.mcp_tools
      .map((m) => ({
        server: m.server.trim(),
        allow: Array.from(new Set(m.allow.map((a) => a.trim()).filter(Boolean))),
      }))
      .filter((m) => m.server && m.allow.length > 0),
    skills: Array.from(new Set(s.skills.map((x) => x.trim()).filter(Boolean))),
    queue_priority: Math.max(-10, Math.min(10, Math.round(Number.isFinite(qpRaw) ? qpRaw : 0))),
    max_concurrent_tasks: mctTrim === ''
      ? null
      : (Number.isFinite(mctRaw) && mctRaw > 0 ? Math.max(1, Math.round(mctRaw)) : null),
    sandbox_profile: s.sandbox_profile,
    write_access: s.write_access,
    permission_tier: s.permission_tier,
    timeout_seconds: Number(s.timeout_seconds) || 240,
    max_turns: Number(s.max_turns) || 4,
    allow_nested_subagents: s.allow_nested_subagents,
    soulContent: s.soulContent.trim(),
  };
}

export function formatCapabilityBindingLabel(binding: unknown): string {
  if (!binding || typeof binding !== 'object') return '';
  const b = binding as Record<string, unknown>;
  const backend = typeof b['backend'] === 'string' ? b['backend'].trim() : '';
  const modelRaw = typeof b['model_id'] === 'string' && b['model_id'].trim()
    ? b['model_id'].trim()
    : (typeof b['model'] === 'string' ? b['model'].trim() : '');
  if (!backend && !modelRaw) return '';
  const base = modelRaw ? `${backend} :: ${modelRaw}` : backend;
  const rm = typeof b['reasoning_mode'] === 'string' && b['reasoning_mode'].trim() ? b['reasoning_mode'].trim() : '';
  return rm ? `${base} (${rm})` : base;
}
