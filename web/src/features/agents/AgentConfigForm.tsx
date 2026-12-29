import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  api,
  type AgentConfigDetail,
  type BackendSummary,
  type McpServerSummary,
  type RoleGroupSummary,
  type SharedSkillSummary,
  type WorkflowCatalogSummary,
} from '../../lib/api';
import {
  agentDetailToFormValues,
  formValuesToUpsertBody,
  isSystemOverlayAgentId,
  type AgentFormSubmitValues,
} from './agent-form-payload';
import { MemoryPanel } from './MemoryPanel';
import {
  defaultSubagentPolicyForProfile,
  PERMISSION_PROFILE_IDS,
  permissionProfileLabel,
  permissionProfileSummary,
  type PermissionProfileId,
} from './permission-profile-model';
import { SkillEditorModal } from './SkillEditorModal';
import { McpServerFormModal } from './McpServerFormModal';
import { AgentVersionPanel } from './AgentVersionPanel';

export { formValuesToUpsertBody };
export type { AgentFormSubmitValues };

interface AgentConfigFormProps {
  mode: 'assistant' | 'subagent';
  initialId?: string;
  initial: Partial<AgentConfigDetail> | null;
  baselineSoulContent?: string;
  lockRole?: boolean;
  roles: RoleGroupSummary[];
  skills: SharedSkillSummary[];
  mcpServers: McpServerSummary[];
  subagentOptions: Array<{ id: string; description?: string }>;
  workflows: WorkflowCatalogSummary[];
  zh: boolean;
  busy?: boolean;
  onCatalogsChanged?: () => void;
  onCancel: () => void;
  onSubmit: (values: AgentFormSubmitValues) => void;
  embedded?: boolean;
}

export function AgentConfigForm({
  mode,
  initialId,
  initial,
  baselineSoulContent,
  lockRole,
  roles,
  skills,
  mcpServers,
  subagentOptions,
  workflows,
  zh,
  busy,
  onCatalogsChanged,
  onCancel,
  onSubmit,
  embedded = false,
}: AgentConfigFormProps) {
  const [v, setV] = useState<AgentFormSubmitValues>(() => agentDetailToFormValues(initial ?? {}, mode));
  const [mcpDraft, setMcpDraft] = useState<Array<{ server: string; allowText: string }>>(() =>
    (initial?.mcp_tools ?? []).map((m) => ({ server: m.server, allowText: m.allow.join(', ') })),
  );
  const [focusText, setFocusText] = useState(() => (initial?.focus_bias ?? []).join(', '));
  const [addMcpId, setAddMcpId] = useState('');
  const [localSkills, setLocalSkills] = useState(skills);
  const [localMcp, setLocalMcp] = useState(mcpServers);
  const [skillModal, setSkillModal] = useState<{ open: boolean; skillId?: string }>({ open: false });
  const [mcpModal, setMcpModal] = useState<{ open: boolean; serverId?: string }>({ open: false });
  const [activeMemNs, setActiveMemNs] = useState(initialId ? (initial?.memory_namespace ?? '') : '');
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [innerTab, setInnerTab] = useState<'basic' | 'versions'>('basic');
  const [versionsEverOpened, setVersionsEverOpened] = useState(false);
  const [modelBackends, setModelBackends] = useState<BackendSummary[]>([]);

  useEffect(() => {
    let alive = true;
    api.getBackends()
      .then((res) => { if (alive) setModelBackends(res.backends ?? []); })
      .catch(() => { if (alive) setModelBackends([]); });
    return () => { alive = false; };
  }, []);

  const roleOptions = useMemo(() => {
    const out: Array<{ id: string; description?: string; soulContent?: string }> = [];
    for (const g of roles) {
      for (const r of g.roles ?? []) out.push({ id: r.id, description: r.description, soulContent: r.soulContent });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }, [roles]);

  const currentRoleSoul = roleOptions.find((r) => r.id === v.role)?.soulContent ?? baselineSoulContent ?? '';
  const localSubagents = useMemo(() => {
    if (subagentOptions.length > 0) return subagentOptions;
    return [];
  }, [subagentOptions]);

  function patch(p: Partial<AgentFormSubmitValues>) {
    setV((prev) => ({ ...prev, ...p }));
  }

  function toggleArrayItem(arr: string[], item: string, on: boolean): string[] {
    if (on) return arr.includes(item) ? arr : [...arr, item];
    return arr.filter((x) => x !== item);
  }

  const boundMcpServers = new Set(mcpDraft.map((m) => m.server));
  const policyWarningServers = mcpDraft.filter((m) => {
    if (v.data_policy !== 'local_only') return false;
    const s = localMcp.find((srv) => srv.id === m.server);
    return s ? (s.network_policy ?? 'local_only') !== 'local_only' : false;
  });

  const idInvalid = !v.id.trim() || !/^[a-z][a-z0-9_-]{0,47}$/.test(v.id.trim());
  const sysOverlay = isSystemOverlayAgentId(initialId ?? v.id);
  const canGovernVersions = Boolean(initialId) && !isSystemOverlayAgentId(initialId ?? '') && initial?.source !== 'builtin_role' && initial?.source !== 'role_alias';

  function buildCurrentFormValues(): AgentFormSubmitValues {
    const mcp_tools = mcpDraft
      .map((m) => ({
        server: m.server,
        allow: Array.from(new Set(m.allowText.split(',').map((x) => x.trim()).filter(Boolean))),
      }))
      .filter((m) => m.allow.length > 0);
    return {
      ...v,
      id: v.id.trim(),
      focus_bias: focusText.split(',').map((x) => x.trim()).filter(Boolean),
      mcp_tools,
      allowed_subagents: v.whitelistMode === 'all' ? undefined : (v.allowed_subagents ?? []),
    };
  }

  return (
    <div class={embedded ? 'agent-config-form' : 'inline-card agent-config-form'} style={embedded ? undefined : { marginBottom: '14px' }}>
      {!embedded && (
        <div class="inline-card-head">
          <strong>
            {initialId
              ? (zh ? `配置 Agent · ${initialId}` : `Edit Agent · ${initialId}`)
              : (v.chat_exposure === 'assistant' ? (zh ? '新建日常助手' : 'New Daily Assistant') : (zh ? '新建子 Agent' : 'New Subagent'))}
          </strong>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <span class={`status-chip${v.chat_exposure === 'assistant' ? ' accent' : ''}`}>
              {v.chat_exposure === 'assistant' ? (zh ? '日常对话助手' : 'Daily assistant') : (zh ? '子 Agent（不可直接对话）' : 'Subagent (no direct chat)')}
            </span>
            <button type="button" class="pill-btn" data-close-agent-form title={zh ? '关闭编辑器' : 'Close editor'} onClick={onCancel}>✕</button>
          </div>
        </div>
      )}

      {(canGovernVersions || !initialId) && (
        <div class="mode-tabs" role="tablist" style={{ marginTop: '10px', alignSelf: 'flex-start' }}>
          <button type="button" role="tab" aria-selected={innerTab === 'basic'} class={`mode-tab ${innerTab === 'basic' ? 'active' : ''}`} data-agent-inner-tab="basic" onClick={() => setInnerTab('basic')}>
            {zh ? '基本配置' : 'Basic Config'}
          </button>
          {canGovernVersions ? (
            <button type="button" role="tab" aria-selected={innerTab === 'versions'} class={`mode-tab ${innerTab === 'versions' ? 'active' : ''}`} data-agent-inner-tab="versions" onClick={() => { setInnerTab('versions'); setVersionsEverOpened(true); }}>
              {zh ? '版本治理' : 'Versions'}
            </button>
          ) : (
            <button type="button" role="tab" aria-selected={false} class="mode-tab" data-agent-inner-tab="versions" disabled title="先保存创建 Agent">
              {zh ? '版本治理（先保存创建 Agent）' : 'Versions (save first)'}
            </button>
          )}
        </div>
      )}

      {innerTab === 'basic' && (<>
      {localNotice && <div class="status-chip ok" style={{ margin: '8px 0' }}>{localNotice}</div>}

      <div class="field-stack" style={{ marginTop: '10px' }}>
        <div class="agent-form-grid">
          <label class="field-group">
            <span class="field-label">ID（{zh ? '小写字母开头，仅限 a-z 0-9 _ -' : 'lowercase slug'}）</span>
            <input
              class="field-input mono"
              value={v.id}
              readOnly={Boolean(initialId)}
              onInput={(e) => {
                const id = (e.currentTarget as HTMLInputElement).value;
                patch({ id });
                if (!initialId && !v.memory_namespace) patch({ id, memory_namespace: `agent:${id}` });
              }}
            />
            {!initialId && idInvalid && <span style={{ fontSize: '11.5px', color: 'var(--err)' }}>ID 格式不合法或为空</span>}
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '显示名称 / 描述' : 'Display name / description'}</span>
            <input class="field-input" value={v.description} onInput={(e) => patch({ description: (e.currentTarget as HTMLInputElement).value })} />
          </label>
        </div>

        {sysOverlay ? (
          <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
            {zh ? '系统内建/覆盖 Agent：版本、owner 与层级由系统管理。' : 'System overlay Agent: version, owner and exposure are system-managed.'}
          </div>
        ) : (
          <div class="field-stack" style={{ gap: '6px' }}>
            <div class="agent-form-grid">
              <label class="field-group">
                <span class="field-label">{zh ? '归属标识' : 'Owner'}</span>
                <input class="field-input mono" value={v.owner} onInput={(e) => patch({ owner: (e.currentTarget as HTMLInputElement).value })} placeholder="local" />
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{zh ? '跨版本注册不可变' : 'Immutable across registered versions'}</span>
              </label>
              <label class="field-group">
                <span class="field-label">{zh ? `版本号（${initialId ? '当前激活版本' : '语义化版本'}）` : (initialId ? 'Active version' : 'SemVer')}</span>
                <input class="field-input mono" value={v.version} disabled={Boolean(initialId)} onInput={(e) => patch({ version: (e.currentTarget as HTMLInputElement).value })} placeholder="1.0.0" />
              </label>
              <label class="field-group">
                <span class="field-label">{zh ? '使用层级' : 'Chat exposure layer'}</span>
                <select class="field-select" value={v.chat_exposure} onChange={(e) => patch({ chat_exposure: (e.currentTarget as HTMLSelectElement).value as 'assistant' | 'subagent' })}>
                  <option value="assistant">{zh ? '日常助手 assistant（可直接对话）' : 'Daily assistant (direct chat)'}</option>
                  <option value="subagent">{zh ? '子 Agent subagent（供上层调用）' : 'Subagent (invoked by others)'}</option>
                </select>
              </label>
            </div>
            {initialId && (
              <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                {zh
                  ? `提示：保存会直接更新并启用版本 ${v.version}，并清空该 Agent 的灰度 rollout 策略；切换使用层级后 Agent 会出现在对应页签。`
                  : 'Saving updates and activates the current version and clears rollout policy.'}
              </div>
            )}
          </div>
        )}

        <label class="field-group">
          <span class="field-label">{mode === 'subagent' ? (zh ? '绑定 Role 蓝图' : 'Bound Role blueprint') : (zh ? '运行基线 / 模板来源 Role' : 'Baseline / template Role')}</span>
          <select class="field-select" value={v.role} disabled={lockRole} onChange={(e) => patch({ role: (e.currentTarget as HTMLSelectElement).value })}>
            {roleOptions.map((r) => <option key={r.id} value={r.id}>{r.id}</option>)}
          </select>
          <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
            {mode === 'assistant'
              ? (zh ? '独立助手使用下方自有 Soul、Skill 与 MCP；此处提供安全沙箱与默认 Worker 基线' : 'Uses independent Soul/Skill/MCP below; Role provides sandbox/worker baseline')
              : (zh ? '子 Agent 执行时绑定该 Role 工具与结果基线' : 'Subagent inherits Role task baseline')}
          </span>
        </label>

        <fieldset data-permission-profile-card style={{ border: '1px solid var(--border-subtle)', borderRadius: '10px', padding: '12px 14px', margin: 0 }}>
          <legend class="field-label" style={{ padding: '0 6px' }}>{zh ? '权限配置（一次配置，团队与会话自动继承）' : 'Permission profile (configured once)'}</legend>
          <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', alignItems: 'flex-start' }}>
            <label class="field-group" style={{ flex: '1 1 240px', margin: 0 }}>
              <span class="field-label">{zh ? '权限档位' : 'Permission tier'}</span>
              <select
                class="field-select"
                data-permission-profile
                value={v.permission_profile}
                onChange={(e) => {
                  const val = (e.currentTarget as HTMLSelectElement).value;
                  if (val === 'inherit') {
                    patch({ permission_profile: 'inherit', subagent_policy: mode === 'assistant' ? 'auto_review' : 'auto_all' });
                    return;
                  }
                  const p = val as PermissionProfileId;
                  patch({ permission_profile: p, subagent_policy: defaultSubagentPolicyForProfile(p) });
                }}
              >
                <option value="inherit">{zh ? '跟随 Role 基线（默认，推荐）' : 'Follow Role baseline (default)'}</option>
                {PERMISSION_PROFILE_IDS.map((id) => (
                  <option key={id} value={id}>{permissionProfileLabel(id, zh)}</option>
                ))}
              </select>
            </label>
            <label class="field-group" style={{ flex: '1 1 240px', margin: 0 }}>
              <span class="field-label">{zh ? '数据与外网策略' : 'Data & network policy'}</span>
              <select
                class="field-select"
                value={v.data_policy}
                onChange={(e) => {
                  const dp = (e.currentTarget as HTMLSelectElement).value as 'local_only' | 'cloud_allowed';
                  patch({ data_policy: dp, ...(dp === 'local_only' && v.network_scope === 'any' ? { network_scope: 'local_only' } : {}) });
                }}
              >
                <option value="cloud_allowed">{zh ? '允许云端模型与外网工具' : 'Cloud models and external tools allowed'}</option>
                <option value="local_only">{zh ? '仅本地模型与本地工具（数据不出网）' : 'Local models and local tools only'}</option>
              </select>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', paddingTop: '28px' }}>
              <input type="checkbox" checked={v.enabled} onChange={(e) => patch({ enabled: (e.currentTarget as HTMLInputElement).checked })} />
              <span>{zh ? '启用该 Agent' : 'Enabled'}</span>
            </label>
          </div>
          <div style={{ marginTop: '8px', fontSize: '12px', color: 'var(--text-secondary)', lineHeight: 1.55 }} data-permission-profile-summary>
            {v.permission_profile === 'inherit'
              ? (zh ? '默认跟随所选 Role 的权限与沙箱基线执行，不会改动角色原有的写模式（如补丁 worktree）或权限等级。' : 'Follows the selected Role baseline; never overrides role write mode or tier.')
              : (
                <>
                  {permissionProfileSummary(v.permission_profile, zh)}
                  {zh ? ` 联动子代理启动策略：${v.subagent_policy}` : ` Linked subagent policy: ${v.subagent_policy}`}
                </>
              )}
          </div>
          <details style={{ marginTop: '6px' }}>
            <summary style={{ cursor: 'pointer', fontSize: '11.5px', color: 'var(--text-muted)' }}>{zh ? '高级网络范围' : 'Advanced network scope'}</summary>
            <label class="field-group" style={{ maxWidth: 280, marginTop: '6px' }}>
              <span class="field-label">network_scope</span>
              <select class="field-select" value={v.network_scope} onChange={(e) => patch({ network_scope: (e.currentTarget as HTMLSelectElement).value as 'local_only' | 'any' | '' })}>
                <option value="">{zh ? '默认（跟随数据策略）' : 'Default (follow data policy)'}</option>
                <option value="local_only">local_only</option>
                <option value="any" disabled={v.data_policy === 'local_only'}>any</option>
              </select>
            </label>
          </details>
        </fieldset>

        <div class="field-group">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
            <span class="field-label">Soul（完整人格指令，{v.soul.length}/12000）</span>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button type="button" class="pill-btn" onClick={() => patch({ soul: currentRoleSoul })}>{zh ? '从当前 Role SOUL 导入' : 'Import Role SOUL'}</button>
              <button type="button" class="pill-btn" onClick={() => patch({ soul: '' })}>{zh ? '清空（回退 Role 默认）' : 'Clear'}</button>
            </div>
          </div>
          <textarea
            class="field-textarea"
            rows={7}
            maxLength={12000}
            value={v.soul}
            placeholder={zh ? '留空则继承所选 Role 的 SOUL.md；填写完整人格指令则替代 Role SOUL。' : 'Leave blank to inherit Role SOUL.md'}
            onInput={(e) => patch({ soul: (e.currentTarget as HTMLTextAreaElement).value })}
          />
        </div>

        <label class="field-group">
          <span class="field-label">{zh ? '附加微调 persona_overlay（可选，≤2000 字）' : 'Optional persona overlay'}</span>
          <textarea class="field-textarea" rows={2} maxLength={2000} value={v.persona_overlay} onInput={(e) => patch({ persona_overlay: (e.currentTarget as HTMLTextAreaElement).value })} />
        </label>

        <div class="field-group">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span class="field-label">Skills（{v.skills.length}/12）</span>
            <button type="button" class="pill-btn" onClick={() => setSkillModal({ open: true })}>+ {zh ? '新建 / 管理 Skill' : 'New / manage Skill'}</button>
          </div>
          <div class="skill-pick-list">
            {localSkills.map((s) => (
              <div key={s.id} class="skill-pick-row">
                <label style={{ display: 'flex', alignItems: 'center', gap: '6px', flex: 1, minWidth: 0 }}>
                  <input
                    type="checkbox"
                    checked={v.skills.includes(s.id)}
                    disabled={!v.skills.includes(s.id) && v.skills.length >= 12}
                    onChange={(e) => patch({ skills: toggleArrayItem(v.skills, s.id, (e.currentTarget as HTMLInputElement).checked) })}
                  />
                  <span class="mono" style={{ fontSize: '12px' }}>{s.id}</span>
                  <span style={{ fontSize: '12px', color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.description ?? ''}</span>
                </label>
                <button type="button" class="pill-btn" style={{ fontSize: '11px' }} onClick={() => setSkillModal({ open: true, skillId: s.id })}>{zh ? '查看/编辑' : 'Edit'}</button>
              </div>
            ))}
          </div>
        </div>

        <div class="field-group">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
            <span class="field-label">MCP Servers（server + 工具 allow 过滤，逗号分隔）</span>
            <button type="button" class="pill-btn" onClick={() => setMcpModal({ open: true })}>+ {zh ? '新增 / 管理 MCP Server' : 'New / manage MCP Server'}</button>
          </div>
          <label class="field-group" style={{ marginBottom: '6px' }}>
            <span class="field-label">MCP 授权方式 (mcp_tools_mode)</span>
            <select class="field-select" data-field="mcp-tools-mode" value={v.mcp_tools_mode ?? 'inherit'} onChange={(e) => patch({ mcp_tools_mode: (e.currentTarget as HTMLSelectElement).value as 'inherit' | 'custom' | 'none' })}>
              <option value="inherit">inherit — 继承 Role 的 MCP 权限（不额外收窄）</option>
              <option value="custom">custom — 自定义 MCP 子集（下方指定 server 与工具）</option>
              <option value="none">none — 禁用所有外部 MCP（显式 mcp_tools: []）</option>
            </select>
          </label>
          {(v.mcp_tools_mode ?? 'inherit') === 'inherit' && (
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginBottom: '6px' }}>
              当前继承 Role 的 MCP 配置；普通保存会发送 mcp_tools=null（后端恢复继承），注册新版本会省略 mcp_tools 键。切到 custom 后下方列表才会生效。
            </div>
          )}
          {(v.mcp_tools_mode ?? 'inherit') !== 'inherit' && (<>
          {mcpDraft.map((m, idx) => (
            <div key={m.server} class="mcp-binding-row">
              <span class="mono" style={{ fontWeight: 600 }}>{m.server}</span>
              <input
                class="field-input mono"
                style={{ flex: '1 1 200px' }}
                value={m.allowText}
                onInput={(e) => {
                  const text = (e.currentTarget as HTMLInputElement).value;
                  setMcpDraft((prev) => prev.map((x, i) => i === idx ? { ...x, allowText: text } : x));
                }}
                placeholder="*"
              />
              <button type="button" class="pill-btn" onClick={() => setMcpModal({ open: true, serverId: m.server })}>{zh ? 'Server配置' : 'Server'}</button>
              <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} onClick={() => setMcpDraft((prev) => prev.filter((_, i) => i !== idx))}>✕</button>
            </div>
          ))}
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <select class="compact-select" value={addMcpId} onChange={(e) => setAddMcpId((e.currentTarget as HTMLSelectElement).value)}>
              <option value="">{zh ? '选择要添加的 MCP Server…' : 'Select MCP server…'}</option>
              {localMcp.filter((s) => !boundMcpServers.has(s.id)).map((s) => (
                <option key={s.id} value={s.id}>{s.id}{s.network_policy && s.network_policy !== 'local_only' ? ' (egress)' : ''}</option>
              ))}
            </select>
            <button
              type="button"
              class="pill-btn"
              disabled={!addMcpId}
              onClick={() => {
                setMcpDraft((prev) => [...prev, { server: addMcpId, allowText: '*' }]);
                patch({ mcp_tools_mode: 'custom' });
                setAddMcpId('');
              }}
            >
              + {zh ? '绑定' : 'Bind'}
            </button>
          </div>
          {policyWarningServers.length > 0 && (
            <div class="status-chip" style={{ color: 'var(--err)' }}>
              {zh ? `当前 data_policy 为 local_only，不能绑定外网 MCP：${policyWarningServers.map((m) => m.server).join(', ')}` : 'local_only policy conflicts with egress MCP servers'}
            </div>
          )}
          </>)}
        </div>

        <div class="field-group">
          <span class="field-label">{zh ? '持久记忆' : 'Memory'}</span>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <input
              class="field-input mono"
              style={{ flex: '1 1 220px' }}
              value={v.memory_namespace}
              placeholder={`agent:${v.id || 'agent_id'}`}
              onInput={(e) => patch({ memory_namespace: (e.currentTarget as HTMLInputElement).value })}
            />
            <button type="button" class="pill-btn" onClick={() => setActiveMemNs(v.memory_namespace.trim() || `agent:${v.id.trim()}`)}>
              {zh ? '查看/管理该空间记忆' : 'Load memory'}
            </button>
          </div>
          <span style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>{zh ? '留空保存时不自动沉淀长期记忆；建议保持默认 agent:<id>' : 'Leave non-empty for automatic chat memory consolidation'}</span>
          {activeMemNs && <MemoryPanel namespace={activeMemNs} zh={zh} onNotice={(_tone, text) => setLocalNotice(text)} />}
        </div>

        {v.chat_exposure === 'assistant' && (
          <details class="field-group" style={{ border: '1px solid var(--border-subtle)', borderRadius: '8px', padding: '10px' }}>
            <summary style={{ cursor: 'pointer', fontSize: '12.5px', fontWeight: 600 }}>{zh ? `高级：子 Agent 委派与白名单（当前子代理策略：${v.subagent_policy}）` : `Advanced: subagent delegation (policy: ${v.subagent_policy})`}</summary>
          <fieldset class="field-group" style={{ border: 'none', margin: 0, padding: '8px 0 0' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <input type="checkbox" checked={v.delegation_enabled} onChange={(e) => patch({ delegation_enabled: (e.currentTarget as HTMLInputElement).checked })} />
              <span>{zh ? '允许在日常对话中自主调用子 Agent' : 'Allow autonomous subagent delegation in chat'}</span>
            </label>
            <div class="field-stack" style={{ marginTop: '8px' }}>
              <span class="field-label">subagent_policy（{zh ? '子代理启动策略' : 'Subagent launch policy'}）</span>
              <select
                class="field-input"
                data-subagent-policy
                value={v.subagent_policy}
                onChange={(e) => patch({ subagent_policy: (e.currentTarget as HTMLSelectElement).value as typeof v.subagent_policy })}
              >
                <option value="auto_review">{zh ? 'auto_review：只读本地审查自动执行，写入/云端等先询问' : 'auto_review: auto-run local read-only reviews, ask for others'}</option>
                <option value="always_ask">{zh ? 'always_ask：每次启动子代理都弹确认卡' : 'always_ask: confirm before every subagent'}</option>
                <option value="auto_all">{zh ? 'auto_all：允许范围内全部自动执行' : 'auto_all: auto-run all allowed delegations'}</option>
              </select>
            </div>
            {v.delegation_enabled && (
              <div class="field-stack" style={{ marginTop: '8px' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <input type="radio" name="wl-mode" checked={v.whitelistMode === 'all'} onChange={() => patch({ whitelistMode: 'all' })} />
                  <span>{zh ? '全部可用子 Agent' : 'All available subagents'}</span>
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <input type="radio" name="wl-mode" checked={v.whitelistMode === 'selected'} onChange={() => patch({ whitelistMode: 'selected' })} />
                  <span>{zh ? '指定白名单（不勾选任何项则实际禁止委派）' : 'Whitelist only'}</span>
                </label>
                {v.whitelistMode === 'selected' && (
                  <div class="skill-pick-list">
                    {localSubagents.map((s) => (
                      <label key={s.id} style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '2px 0' }}>
                        <input
                          type="checkbox"
                          checked={(v.allowed_subagents ?? []).includes(s.id)}
                          onChange={(e) => patch({ allowed_subagents: toggleArrayItem(v.allowed_subagents ?? [], s.id, (e.currentTarget as HTMLInputElement).checked) })}
                        />
                        <span class="mono" style={{ fontSize: '12px' }}>{s.id}</span>
                        <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{s.description ?? ''}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            )}
          </fieldset>
          </details>
        )}

        <details>
          <summary style={{ cursor: 'pointer', fontSize: '12.5px' }}>{zh ? '高级执行参数（Worker / 推理风格 / Workflow）' : 'Advanced execution options'}</summary>
          <div class="field-stack" style={{ marginTop: '8px' }}>
            <label class="field-group">
              <span class="field-label">preferred_worker</span>
              <input class="field-input mono" value={v.preferred_worker} onInput={(e) => patch({ preferred_worker: (e.currentTarget as HTMLInputElement).value })} placeholder="pi_worker / generic_agent / ..." />
            </label>
            <div class="inline-card" data-agent-model-override style={{ gap: '8px', marginBottom: '8px' }}>
              <div class="field-label">独立模型绑定（{zh ? '可选，留空继承 Role 模型槽位；不影响共享槽位' : 'Optional agent model override'}）</div>
              <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{zh ? '仅在本机执行该 Agent 任务时生效；跨节点远端派发会按架构剥离 Agent 绑定（使用远端节点默认模型槽位）。' : 'Applies to local agent execution; remote cross-node dispatch strips agent pins.'}</div>
              <div class="agent-form-grid">
                <label class="field-group">
                  <span class="field-label">model_backend（推理后端）</span>
                  <select
                    class="field-select"
                    data-field="model-backend"
                    value={v.model_backend}
                    onChange={(e) => {
                      const nb = (e.currentTarget as HTMLSelectElement).value;
                      patch({ model_backend: nb, model_id: nb ? v.model_id : '' });
                    }}
                  >
                    <option value="">{zh ? '继承 Role 模型槽位（默认）' : 'Inherit Role capability slot'}</option>
                    {modelBackends.map((b) => <option key={b.name} value={b.name}>{b.name}{b.is_local === false ? ' (cloud)' : ''}</option>)}
                  </select>
                </label>
                <label class="field-group">
                  <span class="field-label">model_id（模型 ID）</span>
                  <input
                    class="field-input mono"
                    list="agent-model-override-list"
                    data-field="model-id"
                    value={v.model_id}
                    placeholder={v.model_backend ? (zh ? '选择或输入该后端下的模型 ID' : 'Model ID') : 'model_id'}
                    onInput={(e) => patch({ model_id: (e.currentTarget as HTMLInputElement).value })}
                  />
                  <datalist id="agent-model-override-list">
                    {(modelBackends.find((b) => b.name === v.model_backend)?.models ?? []).map((m) => <option key={m.id} value={m.id} />)}
                  </datalist>
                </label>
              </div>
              {(v.model_backend || v.model_id) && (
                <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <button type="button" class="pill-btn" data-clear-model-override onClick={() => patch({ model_backend: '', model_id: '' })}>{zh ? '清除模型覆盖（继承 Role 槽位）' : 'Clear override'}</button>
                  {Boolean(v.model_backend) !== Boolean(v.model_id.trim()) && (
                    <span style={{ fontSize: '11.5px', color: 'var(--err)' }}>{zh ? 'model_backend 与 model_id 需同时填写' : 'Both backend and model_id required'}</span>
                  )}
                </div>
              )}
              <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'center' }}>
                <label class="field-group" style={{ maxWidth: '200px', flex: '1 1 160px' }}>
                  <span class="field-label">max_turns（{zh ? '工具循环最大轮数 1–40' : 'max tool-loop turns'}）</span>
                  <input
                    type="number"
                    min={1}
                    max={40}
                    class="field-input mono"
                    data-field="max-turns"
                    value={v.max_turns}
                    placeholder={zh ? '默认' : 'default'}
                    onInput={(e) => {
                      const raw = (e.currentTarget as HTMLInputElement).value;
                      patch({ max_turns: raw === '' ? '' : Number(raw) });
                    }}
                  />
                </label>
                <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', flex: '1 1 260px' }}>
                  {zh ? '留空使用基线默认轮数；助手独立运行时 max_turns 生效，子 Agent 非独立基线仍受 Role 限制。' : 'Blank keeps baseline default.'}
                </div>
              </div>
              <div>
                <div class="field-label" style={{ marginBottom: '4px' }}>{zh ? '附加工作区工具（合并进 Role 基础工具与 Skill 工具）' : 'Extra workspace tools'}</div>
                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                  {([
                    ['office_read', 'office_read'],
                    ['office_create_docx', '生成 Word'],
                    ['office_create_xlsx', '生成 Excel'],
                    ['office_create_pptx', '生成 PPT'],
                    ['write', 'write (需写权限)'],
                    ['edit', 'edit (需写权限)'],
                  ] as const).map(([id, label]) => (
                    <label key={id} style={{ fontSize: '12px', display: 'flex', gap: '4px', alignItems: 'center' }}>
                      <input
                        type="checkbox"
                        data-extra-tool={id}
                        checked={v.extra_tools.includes(id)}
                        onChange={(e) => {
                          const checked = (e.currentTarget as HTMLInputElement).checked;
                          patch({ extra_tools: checked ? [...v.extra_tools, id] : v.extra_tools.filter((x) => x !== id) });
                        }}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <label class="field-group" style={{ flex: 1 }}>
                <span class="field-label">reasoning_style</span>
                <select class="field-select" value={v.reasoning_style} onChange={(e) => patch({ reasoning_style: (e.currentTarget as HTMLSelectElement).value })}>
                  <option value="">默认</option>
                  <option value="balanced">balanced</option>
                  <option value="exploratory">exploratory</option>
                  <option value="conservative">conservative</option>
                  <option value="adversarial">adversarial</option>
                </select>
              </label>
              <label class="field-group" style={{ flex: 1 }}>
                <span class="field-label">model_tier</span>
                <select class="field-select" value={v.model_tier} onChange={(e) => patch({ model_tier: (e.currentTarget as HTMLSelectElement).value })}>
                  <option value="">默认</option>
                  <option value="fast">fast</option>
                  <option value="balanced">balanced</option>
                  <option value="deep_reasoning">deep_reasoning</option>
                </select>
              </label>
            </div>
            {!sysOverlay && (
              <div class="field-group">
                <span class="field-label">compatibility（{zh ? '平台与架构限制，留空不限' : 'platform/arch limits'}）</span>
                <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                  {['linux', 'darwin', 'win32'].map((plat) => (
                    <label key={plat} style={{ fontSize: '12px', display: 'flex', gap: '4px', alignItems: 'center' }}>
                      <input
                        type="checkbox"
                        checked={v.compatibility_platforms.includes(plat)}
                        onChange={(e) => patch({
                          compatibility_platforms: toggleArrayItem(v.compatibility_platforms, plat, (e.currentTarget as HTMLInputElement).checked),
                        })}
                      />
                      <span class="mono">{plat}</span>
                    </label>
                  ))}
                </div>
                <input
                  class="field-input mono"
                  style={{ marginTop: '4px' }}
                  placeholder="architectures: arm64, x64"
                  value={v.compatibility_architectures}
                  onInput={(e) => patch({ compatibility_architectures: (e.currentTarget as HTMLInputElement).value })}
                />
              </div>
            )}
            <label class="field-group">
              <span class="field-label">focus_bias（逗号分隔）</span>
              <input class="field-input" value={focusText} onInput={(e) => setFocusText((e.currentTarget as HTMLInputElement).value)} />
            </label>
            <div class="field-group">
              <span class="field-label">allowed_workflows</span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                {workflows.map((w) => (
                  <label key={w.workflowId} style={{ fontSize: '12px', display: 'flex', gap: '4px', alignItems: 'center' }}>
                    <input
                      type="checkbox"
                      checked={v.allowed_workflows.includes(w.workflowId)}
                      onChange={(e) => patch({ allowed_workflows: toggleArrayItem(v.allowed_workflows, w.workflowId, (e.currentTarget as HTMLInputElement).checked) })}
                    />
                    <span class="mono">{w.workflowId}</span>
                  </label>
                ))}
              </div>
            </div>
          </div>
        </details>

        {initialId && !sysOverlay && (
          <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
            保存会直接写入并覆盖当前版本号 {v.version}（并重置灰度策略）；如需保留历史版本，请到「版本治理」注册新版本。
          </div>
        )}
        <div class="agent-config-form-actions" style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
          <button type="button" class="pill-btn" onClick={onCancel}>{zh ? '取消' : 'Cancel'}</button>
          <button
            type="button"
            class="pill-btn primary"
            disabled={busy || (!initialId && idInvalid) || !v.role.trim()}
            onClick={() => onSubmit(buildCurrentFormValues())}
          >
            {busy ? '…' : (zh ? '保存配置' : 'Save')}
          </button>
        </div>
      </div>
      </>)}

      {canGovernVersions && initialId && versionsEverOpened && (
        <div style={{ display: innerTab === 'versions' ? 'block' : 'none' }} data-version-panel-wrapper>
          <AgentVersionPanel
            zh={zh}
            agentId={initialId}
            activeOwner={initial?.owner || v.owner || 'local'}
            buildFormValues={buildCurrentFormValues}
            onChanged={onCatalogsChanged}
          />
        </div>
      )}

      {skillModal.open && (
        <SkillEditorModal
          zh={zh}
          initialSkillId={skillModal.skillId}
          skills={localSkills}
          onClose={() => setSkillModal({ open: false })}
          onSaved={async (newId) => {
            const res = await api.getSkills();
            setLocalSkills(res.skills ?? []);
            if (newId) setV((prev) => ({ ...prev, skills: Array.from(new Set([...prev.skills, newId])).slice(0, 12) }));
            onCatalogsChanged?.();
          }}
        />
      )}
      {mcpModal.open && (
        <McpServerFormModal
          zh={zh}
          serverId={mcpModal.serverId}
          mcpServers={localMcp}
          onClose={() => setMcpModal({ open: false })}
          onSaved={async () => {
            const res = await api.getMcpServers();
            setLocalMcp(res.servers ?? []);
            onCatalogsChanged?.();
          }}
        />
      )}
    </div>
  );
}
