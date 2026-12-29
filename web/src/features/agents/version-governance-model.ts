import type { AgentFormSubmitValues } from './agent-form-payload';
import type { AgentRolloutPolicyInfo, AgentVersionItem } from '../../lib/api';

export const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
export const REASON_MIN = 3;
export const REASON_MAX = 512;
export const INITIATOR_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

const ROLE_ID_RE = /^[a-z][a-z0-9_-]{0,47}\/[a-z][a-z0-9_-]{0,47}$/;
const WORKER_REF_RE = /^(?:builtin:(?:pi|pi_worker|generic_agent|tool_worker|hybrid_two_stage)|[a-z][a-z0-9_-]{0,47})$/;
const MEMORY_NS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,95}$/;
const MCP_SERVER_RE = /^[a-z][a-z0-9_-]{0,47}$/;

type Result<T> = { ok: true } & T | { ok: false; error: string };

export function validateVersionReason(text: string): string | null {
  if (text.trim().length < REASON_MIN || text.length > REASON_MAX) {
    return `说明长度需为 ${REASON_MIN}–${REASON_MAX} 个字符（当前 ${text.trim().length}）`;
  }
  return null;
}

export function buildVersionActionBody(
  action: 'activate' | 'rollback' | 'deprecate',
  version: string,
  reasonText: string,
  allowDeprecated = false,
): Result<{ body: Record<string, unknown> }> {
  const v = version.trim();
  if (!v) return { ok: false, error: '版本号不能为空' };
  const msg = validateVersionReason(reasonText);
  if (msg) return { ok: false, error: msg };
  if (action === 'deprecate') return { ok: true, body: { version: v, note: reasonText.trim() } };
  return {
    ok: true,
    body: {
      version: v,
      reason: reasonText.trim(),
      ...(allowDeprecated ? { allow_deprecated: true } : {}),
    },
  };
}

export function buildRegisterVersionPayload(
  v: AgentFormSubmitValues,
  activeOwner: string,
  targetVersion: string,
): Result<{ body: Record<string, unknown> }> {
  const ver = targetVersion.trim();
  if (!SEMVER_RE.test(ver)) return { ok: false, error: '版本号需符合 SemVer，例如 1.2.0 或 2.0.0-beta.1' };
  const role = v.role.trim();
  if (!ROLE_ID_RE.test(role)) return { ok: false, error: `Role '${role}' 无效，需为 group/name 格式` };
  if (v.description.trim().length > 512) return { ok: false, error: '描述长度不能超过 512 个字符' };

  const owner = activeOwner.trim() || v.owner.trim() || 'local';
  const architectures = Array.from(new Set(v.compatibility_architectures.split(',').map((s) => s.trim()).filter(Boolean)));
  for (const arch of architectures) {
    if (!/^[a-z0-9_]{1,16}$/.test(arch)) return { ok: false, error: `架构 '${arch}' 无效（需小写字母/数字/下划线，1–16 字符，如 arm64 / x64）` };
  }
  const platforms = v.compatibility_platforms.filter((p) => p === 'linux' || p === 'darwin' || p === 'win32');
  const body: Record<string, unknown> = {
    id: v.id.trim(),
    version: ver,
    owner,
    role,
    enabled: Boolean(v.enabled),
    description: v.description.trim(),
    compatibility: { platforms, architectures },
    chat_exposure: v.chat_exposure,
    delegation_enabled: Boolean(v.delegation_enabled),
    data_policy: v.data_policy,
  };

  if (v.mcp_tools_mode === 'inherit') {
    // Omit mcp_tools key: AgentDefinitionSchema optional omission means inherit Role MCP ([] would disable all).
  } else if (v.mcp_tools_mode === 'none') {
    body['mcp_tools'] = [];
  } else {
    const mcpTools: Array<{ server: string; allow: string[] }> = [];
    for (const row of v.mcp_tools) {
      const server = row.server.trim();
      const allow = Array.from(new Set(row.allow.map((a) => a.trim()).filter(Boolean)));
      if (!server || allow.length === 0) continue;
      if (!MCP_SERVER_RE.test(server)) return { ok: false, error: `MCP Server 名称 '${server}' 不合法` };
      mcpTools.push({ server, allow });
    }
    if (v.mcp_tools_mode === 'custom' && mcpTools.length === 0) {
      return { ok: false, error: '自定义 MCP 子集模式下未添加有效 Server；如需继承 Role MCP 请切到 inherit，如需禁用请选 none' };
    }
    body['mcp_tools'] = mcpTools;
  }

  if (v.persona_overlay.trim().length > 2000) return { ok: false, error: 'persona_overlay 不能超过 2000 字符' };
  if (v.soul.trim().length > 12000) return { ok: false, error: 'soul 不能超过 12000 字符' };

  const pw = v.preferred_worker.trim();
  if (pw) {
    if (!WORKER_REF_RE.test(pw)) return { ok: false, error: `preferred_worker '${pw}' 格式无效` };
    body['preferred_worker'] = pw;
  }
  if (v.network_scope === 'local_only' || v.network_scope === 'any') body['network_scope'] = v.network_scope;
  const skills = Array.from(new Set(v.skills.map((s) => s.trim()).filter(Boolean)));
  if (skills.length > 12) return { ok: false, error: 'skills 最多绑定 12 个' };
  if (skills.length > 0) body['skills'] = skills;
  if (v.tools_mode === 'custom') body['tools'] = Array.from(new Set(v.tools));
  if (v.persona_overlay.trim()) body['persona_overlay'] = v.persona_overlay.trim();
  if (v.reasoning_style.trim()) body['reasoning_style'] = v.reasoning_style.trim();
  if (v.model_tier.trim()) body['model_tier'] = v.model_tier.trim();
  const focus = Array.from(new Set(v.focus_bias.map((s) => s.trim()).filter(Boolean)));
  if (focus.length > 8) return { ok: false, error: 'focus_bias 最多 8 个标签' };
  if (focus.some((f) => f.length > 48)) return { ok: false, error: 'focus_bias 单个标签不能超过 48 个字符' };
  if (focus.length > 0) body['focus_bias'] = focus;
  if (v.memory_namespace.trim()) {
    if (!MEMORY_NS_RE.test(v.memory_namespace.trim())) return { ok: false, error: 'memory_namespace 格式不合法' };
    body['memory_namespace'] = v.memory_namespace.trim();
  }
  const workflows = Array.from(new Set(v.allowed_workflows.map((s) => s.trim()).filter(Boolean)));
  if (workflows.length > 16) return { ok: false, error: 'allowed_workflows 最多 16 个' };
  for (const wf of workflows) {
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(wf)) return { ok: false, error: `allowed_workflows 中的 '${wf}' ID 格式无效` };
  }
  if (workflows.length > 0) body['allowed_workflows'] = workflows;
  if (v.soul.trim()) body['soul'] = v.soul.trim();
  if (v.whitelistMode === 'selected') {
    body['allowed_subagents'] = (v.allowed_subagents ?? []).map((s) => s.trim()).filter(Boolean);
  }

  return { ok: true, body };
}

export interface RolloutFormState {
  strategy: 'none' | 'percentage' | 'allowlist';
  candidate_version: string;
  percentage: number | '';
  initiatorIdsText: string;
}

export function rolloutPolicyToFormState(
  policy?: AgentRolloutPolicyInfo | null,
  fallbackCandidate = '',
): RolloutFormState {
  if (!policy) {
    return { strategy: 'none', candidate_version: fallbackCandidate, percentage: '', initiatorIdsText: '' };
  }
  if (policy.strategy === 'percentage') {
    return { strategy: 'percentage', candidate_version: policy.candidate_version, percentage: policy.percentage, initiatorIdsText: '' };
  }
  return {
    strategy: 'allowlist',
    candidate_version: policy.candidate_version,
    percentage: '',
    initiatorIdsText: (policy.initiator_ids ?? []).join('\n'),
  };
}

export function shouldReloadRolloutFormOnRefresh(
  reason: 'mount' | 'refresh' | 'register' | 'version-action' | 'rollout-saved',
): boolean {
  return reason !== 'refresh' && reason !== 'register';
}

export function candidateRolloutVersions(
  versions?: Array<Pick<AgentVersionItem, 'version' | 'active' | 'enabled' | 'deprecated'> & { compatible?: boolean }>,
  currentCandidate?: string,
): string[] {
  const list = (versions ?? [])
    .filter((v) => !v.active && v.enabled && !v.deprecated && v.compatible !== false)
    .map((v) => v.version)
    .sort((a, b) => a.localeCompare(b));
  if (currentCandidate && !list.includes(currentCandidate) && (versions ?? []).some((v) => v.version === currentCandidate)) {
    list.push(currentCandidate);
  }
  return list;
}

export function buildRolloutPolicyBody(form: RolloutFormState): Result<{ body: { policy: Record<string, unknown> | null } }> {
  if (form.strategy === 'none') return { ok: true, body: { policy: null } };
  const cv = form.candidate_version.trim();
  if (!SEMVER_RE.test(cv)) return { ok: false, error: '请选择有效的灰度候选版本 (candidate_version)' };

  if (form.strategy === 'percentage') {
    if (form.percentage === '' || !Number.isInteger(Number(form.percentage)) || Number(form.percentage) < 0 || Number(form.percentage) > 100) {
      return { ok: false, error: '灰度百分比必须为 0–100 的整数' };
    }
    return {
      ok: true,
      body: { policy: { strategy: 'percentage', candidate_version: cv, percentage: Number(form.percentage) } },
    };
  }

  const ids = Array.from(new Set(form.initiatorIdsText.split(/[\n,]/).map((s) => s.trim()).filter(Boolean)));
  if (ids.length === 0 || ids.length > 500) return { ok: false, error: 'allowlist 需要 1–500 个发起者 ID（每行一个）' };
  for (const id of ids) {
    if (!INITIATOR_ID_RE.test(id)) return { ok: false, error: `发起者 ID '${id}' 格式无效（仅字母数字开头，可含 . _ : @ / -）` };
  }
  return { ok: true, body: { policy: { strategy: 'allowlist', candidate_version: cv, initiator_ids: ids } } };
}
