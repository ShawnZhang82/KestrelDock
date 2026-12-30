import type { BackendSummary } from '../../lib/api';
import type { AgentFormSubmitValues } from './agent-form-payload';
import {
  defaultSubagentPolicyForProfile,
  PERMISSION_PROFILE_IDS,
  permissionProfileLabel,
  permissionProfileSummary,
  type PermissionProfileId,
} from './permission-profile-model';

interface BasicConfigSectionProps {
  v: AgentFormSubmitValues;
  patch: (p: Partial<AgentFormSubmitValues>) => void;
  initialId?: string;
  mode: 'assistant' | 'subagent';
  sysOverlay: boolean;
  lockRole?: boolean;
  roleOptions: Array<{ id: string; description?: string; soulContent?: string }>;
  modelBackends: BackendSummary[];
  subagentOptions: Array<{ id: string; description?: string }>;
  workflows: Array<{ workflowId: string }>;
  zh: boolean;
  onOpenMemory: (ns: string) => void;
}

interface AgentSceneTemplate {
  key: string;
  icon: string;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
  role: string;
  profile: PermissionProfileId | 'inherit';
  dataPolicy: 'cloud_allowed' | 'local_only';
}

const AGENT_SCENE_TEMPLATES: AgentSceneTemplate[] = [
  {
    key: 'general',
    icon: '✦',
    labelZh: '通用助理',
    labelEn: 'General Assistant',
    descZh: '日常问答、资料整理、办公文档生成',
    descEn: 'Everyday Q&A, research & office docs',
    role: 'general/researcher',
    profile: 'daily_collab',
    dataPolicy: 'cloud_allowed',
  },
  {
    key: 'coding',
    icon: '💻',
    labelZh: '代码研发',
    labelEn: 'Coding Engineer',
    descZh: '代码阅读、修改与工作区协作',
    descEn: 'Code reading, editing & workspace tasks',
    role: 'coding/writer',
    profile: 'daily_collab',
    dataPolicy: 'cloud_allowed',
  },
  {
    key: 'review',
    icon: '🔍',
    labelZh: '审查分析',
    labelEn: 'Code Reviewer',
    descZh: '只读审计代码、架构评审、不改动文件',
    descEn: 'Read-only audits & architecture review',
    role: 'coding/reviewer',
    profile: 'read_only',
    dataPolicy: 'cloud_allowed',
  },
  {
    key: 'ops',
    icon: '🛡',
    labelZh: '运维排查',
    labelEn: 'Ops Diagnostics',
    descZh: '本地优先、日志巡检与受控排障',
    descEn: 'Local-first logs & fleet diagnostics',
    role: 'ops/operator',
    profile: 'read_only',
    dataPolicy: 'local_only',
  },
];

function toggleArrayItem(arr: string[], item: string, on: boolean): string[] {
  if (on) return arr.includes(item) ? arr : [...arr, item];
  return arr.filter((x) => x !== item);
}

function profileBadgeIcon(id: PermissionProfileId | 'inherit'): string {
  if (id === 'read_only') return '🟢';
  if (id === 'daily_collab') return '🔵';
  if (id === 'trusted_auto') return '🟠';
  return '⚪';
}

export function BasicConfigSection({
  v,
  patch,
  initialId,
  mode,
  sysOverlay,
  lockRole,
  roleOptions,
  modelBackends,
  subagentOptions,
  workflows,
  zh,
  onOpenMemory,
}: BasicConfigSectionProps) {
  const idInvalid = !v.id.trim() || !/^[a-z][a-z0-9_-]{0,47}$/.test(v.id.trim());

  const advancedCustomCount = [
    Boolean(v.preferred_worker.trim()),
    v.max_turns !== '' && v.max_turns !== undefined,
    Boolean(v.model_tier),
    Boolean(v.network_scope && !(v.data_policy === 'local_only' && v.network_scope === 'local_only')),
    v.whitelistMode === 'selected',
    v.allowed_workflows.length > 0,
    v.compatibility_platforms.length > 0 || Boolean(v.compatibility_architectures.trim()),
  ].filter(Boolean).length;

  function selectProfile(val: PermissionProfileId | 'inherit') {
    if (val === 'inherit') {
      patch({ permission_profile: 'inherit', subagent_policy: mode === 'assistant' ? 'auto_review' : 'auto_all' });
      return;
    }
    const p = val;
    patch({ permission_profile: p, subagent_policy: defaultSubagentPolicyForProfile(p) });
  }

  function applySceneTemplate(tpl: AgentSceneTemplate) {
    const matchedRole = roleOptions.some((r) => r.id === tpl.role) ? tpl.role : (roleOptions[0]?.id ?? v.role);
    const subPolicy = tpl.profile === 'inherit'
      ? (mode === 'assistant' ? 'auto_review' : 'auto_all')
      : defaultSubagentPolicyForProfile(tpl.profile);
    patch({
      role: matchedRole,
      permission_profile: tpl.profile,
      subagent_policy: subPolicy,
      data_policy: tpl.dataPolicy,
      network_scope: tpl.dataPolicy === 'local_only' ? 'local_only' : '',
    });
  }

  const profileOptions: Array<{ id: PermissionProfileId | 'inherit'; label: string; desc: string }> = [
    {
      id: 'inherit',
      label: zh ? '跟随默认基线（推荐）' : 'Follow baseline (default)',
      desc: zh
        ? `自动继承所选角色（${v.role || 'general/researcher'}）的安全与工具基线，无需手工调参。`
        : `Inherits safety & tool baseline from ${v.role || 'general/researcher'}.`,
    },
    ...PERMISSION_PROFILE_IDS.map((id) => ({
      id,
      label: permissionProfileLabel(id, zh),
      desc: permissionProfileSummary(id, zh),
    })),
  ];

  return (
    <div class="field-stack" style={{ marginTop: '10px', gap: '12px' }}>
      {/* Layer 1: Quick Scene Templates when creating a new daily assistant */}
      {!initialId && mode === 'assistant' && (
        <div class="field-group" data-agent-scene-templates>
          <span class="field-label">{zh ? '快速选择场景模板（自动配好底层角色与安全权限）' : 'Quick scenario preset (auto-sets baseline role & permissions)'}</span>
          <div class="scene-template-grid">
            {AGENT_SCENE_TEMPLATES.map((tpl) => {
              const active = v.role === tpl.role && v.permission_profile === tpl.profile && v.data_policy === tpl.dataPolicy;
              return (
                <button
                  key={tpl.key}
                  type="button"
                  class={`scene-template-card ${active ? 'active' : ''}`}
                  data-scene-template={tpl.key}
                  onClick={() => applySceneTemplate(tpl)}
                >
                  <div class="scene-template-head">
                    <span aria-hidden="true">{tpl.icon}</span>
                    <strong>{zh ? tpl.labelZh : tpl.labelEn}</strong>
                  </div>
                  <span class="scene-template-desc">{zh ? tpl.descZh : tpl.descEn}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Layer 1: Core Identity Slug & Enable Toggle */}
      <div class="agent-form-grid" style={{ alignItems: 'end' }}>
        <label class="field-group">
          <span class="field-label">Agent ID（{zh ? '唯一标识，小写字母开头' : 'unique lowercase slug'}）</span>
          <input
            class="field-input mono"
            value={v.id}
            readOnly={Boolean(initialId)}
            placeholder="my_assistant"
            onInput={(e) => {
              const id = (e.currentTarget as HTMLInputElement).value;
              patch({ id, ...(!initialId && !v.memory_namespace ? { memory_namespace: `agent:${id}` } : {}) });
            }}
          />
          {!initialId && idInvalid && <span style={{ fontSize: '11.5px', color: 'var(--err)' }}>{zh ? 'ID 格式不合法或为空（需小写字母开头，仅含 a-z 0-9 _ -）' : 'Invalid ID format'}</span>}
        </label>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', paddingBottom: '6px', flexWrap: 'wrap' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '7px', cursor: 'pointer', fontSize: '13px', fontWeight: 550 }}>
            <input type="checkbox" checked={v.enabled} onChange={(e) => patch({ enabled: (e.currentTarget as HTMLInputElement).checked })} />
            <span>{zh ? '启用该 Agent' : 'Agent enabled'}</span>
          </label>
          {initialId && (
            <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
              v{v.version || '1.0.0'} · {v.role}
            </span>
          )}
        </div>
      </div>

      {/* Layer 1: Visual 3-Tier Permission Cards + Local-Only Switch */}
      <fieldset data-permission-profile-card class="tier-permission-fieldset">
        <legend class="field-label" style={{ padding: '0 6px' }}>{zh ? '安全与权限档位（常用）' : 'Safety & Permission Tier'}</legend>
        <div class="permission-tier-grid" role="radiogroup" aria-label={zh ? '权限档位' : 'Permission tier'} data-permission-profile>
          {profileOptions.map((opt) => {
            const selected = v.permission_profile === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={selected}
                data-permission-profile-option={opt.id}
                class={`permission-tier-card ${selected ? 'active' : ''}`}
                onClick={() => selectProfile(opt.id)}
              >
                <div class="permission-tier-title">
                  <span aria-hidden="true">{profileBadgeIcon(opt.id)}</span>
                  <strong>{opt.label}</strong>
                </div>
                <div class="permission-tier-desc">{opt.desc}</div>
              </button>
            );
          })}
        </div>

        <div class="local-only-toggle-row">
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '12.5px', fontWeight: 550 }}>
            <input
              type="checkbox"
              data-local-only-toggle
              checked={v.data_policy === 'local_only'}
              onChange={(e) => {
                const localOnly = (e.currentTarget as HTMLInputElement).checked;
                patch({
                  data_policy: localOnly ? 'local_only' : 'cloud_allowed',
                  network_scope: localOnly ? 'local_only' : (v.network_scope === 'local_only' ? '' : v.network_scope),
                });
              }}
            />
            <span>🔒 {zh ? '仅本地运行（数据不出网，仅调用本地模型与本地工具）' : 'Local-only privacy mode (no cloud models or external egress)'}</span>
          </label>
          <span class="status-chip" style={{ fontSize: '11px' }} data-permission-profile-summary>
            {v.data_policy === 'local_only' ? (zh ? '仅本地' : 'Local only') : (zh ? '允许云端' : 'Cloud allowed')}
            {' · '}
            {zh ? `委派: ${v.subagent_policy}` : `Subagent: ${v.subagent_policy}`}
          </span>
        </div>
      </fieldset>

      {/* Layer 1: Everyday Model Choice */}
      <div class="inline-card" data-agent-model-override style={{ gap: '8px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <div class="field-label" style={{ margin: 0 }}>{zh ? '对话模型（留空自动跟随系统默认模型）' : 'Model preference (blank follows system default)'}</div>
          {(v.model_backend || v.model_id) && (
            <button type="button" class="pill-btn" style={{ fontSize: '11.5px' }} data-clear-model-override onClick={() => patch({ model_backend: '', model_id: '' })}>
              {zh ? '恢复跟随系统默认' : 'Reset to system default'}
            </button>
          )}
        </div>
        <div class="agent-form-grid">
          <label class="field-group">
            <span class="field-label">{zh ? '模型后端' : 'Model backend'}</span>
            <select
              class="field-select"
              data-field="model-backend"
              value={v.model_backend}
              onChange={(e) => {
                const nb = (e.currentTarget as HTMLSelectElement).value;
                patch({ model_backend: nb, model_id: nb ? v.model_id : '' });
              }}
            >
              <option value="">{zh ? '跟随系统默认模型（推荐）' : 'Follow system default (recommended)'}</option>
              {modelBackends.map((b) => <option key={b.name} value={b.name}>{b.name}{b.is_local === false ? ' (cloud)' : ' (local)'}</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '模型名称 (model_id)' : 'Model ID'}</span>
            <input
              class="field-input mono"
              list="agent-model-override-list"
              data-field="model-id"
              value={v.model_id}
              disabled={!v.model_backend}
              placeholder={v.model_backend ? (zh ? '选择或输入该后端下的模型 ID' : 'Select or type model ID') : (zh ? '先在左侧选择模型后端' : 'Select a backend first')}
              onInput={(e) => patch({ model_id: (e.currentTarget as HTMLInputElement).value })}
            />
            <datalist id="agent-model-override-list">
              {(modelBackends.find((b) => b.name === v.model_backend)?.models ?? []).map((m) => <option key={m.id} value={m.id} />)}
            </datalist>
          </label>
        </div>
        {Boolean(v.model_backend) !== Boolean(v.model_id.trim()) && (
          <span style={{ fontSize: '11.5px', color: 'var(--err)' }}>{zh ? '模型后端与模型 ID 需同时填写' : 'Both backend and model_id are required'}</span>
        )}
      </div>

      {/* Layer 2: System & Advanced Config (collapsed by default) */}
      <details class="advanced-config-disclosure" data-agent-basic-advanced>
        <summary class="advanced-config-summary">
          <span>⚙ {zh ? '系统与高级设置（底层 Role / 子代理委派 / 执行器 / 兼容性 / 工作流）' : 'System & Advanced Settings (Role, Delegation, Worker, Compatibility, Workflows)'}</span>
          {advancedCustomCount > 0 && (
            <span class="status-chip accent" style={{ fontSize: '10.5px' }}>
              {zh ? `${advancedCustomCount} 项已自定义` : `${advancedCustomCount} customized`}
            </span>
          )}
        </summary>
        <div class="field-stack" style={{ marginTop: '12px', gap: '12px' }}>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">{zh ? '联邦发现与跨节点调用' : 'Federation discovery & remote invoke'}</span>
              <select class="field-select" data-agent-federation-exposure value={v.federation_exposure ?? 'off'} onChange={(e) => patch({ federation_exposure: (e.currentTarget as HTMLSelectElement).value as 'off' | 'metadata_only' | 'callable' })}>
                <option value="off">{zh ? '不暴露给其他节点（默认，最严格）' : 'Off (default, private)'}</option>
                <option value="metadata_only">{zh ? '仅可被其他节点发现（展示能力，不可远程调用）' : 'Discoverable only (no remote invoke)'}</option>
                <option value="callable">{zh ? '允许被发现并可被远程调用' : 'Discoverable & callable remotely'}</option>
              </select>
              <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{zh ? '开启后其他编排节点可发现并拉入群聊；执行时仍强制本机角色权限与审批规则' : 'Controls visibility and remote invocation in federated groups'}</span>
            </label>
            <label class="field-group">
              <span class="field-label">{zh ? '跨节点调用并发上限' : 'Max concurrent cross-node calls'}</span>
              <input class="field-input mono" type="number" min={1} max={32} disabled={(v.federation_exposure ?? 'off') !== 'callable'} value={v.federation_max_concurrent === '' || v.federation_max_concurrent === undefined ? '' : v.federation_max_concurrent} placeholder={zh ? '默认（跟随角色并发）' : 'Default (role limit)'} onInput={(e) => { const raw = (e.currentTarget as HTMLInputElement).value; patch({ federation_max_concurrent: raw === '' ? '' : Number(raw) }); }} />
            </label>
            <label class="field-group">
              <span class="field-label">{mode === 'subagent' ? (zh ? '绑定 Role 蓝图' : 'Bound Role blueprint') : (zh ? '底层运行基线 Role' : 'Baseline Role')}</span>
              <select class="field-select" value={v.role} disabled={Boolean(lockRole) || sysOverlay} onChange={(e) => patch({ role: (e.currentTarget as HTMLSelectElement).value })}>
                {roleOptions.map((r) => <option key={r.id} value={r.id}>{r.id}</option>)}
              </select>
              <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                {zh ? '决定工具与 MCP 上限、沙箱与默认 Worker 基线' : 'Defines tool/MCP ceiling, sandbox, and worker baseline'}
              </span>
            </label>
            <div class="field-group">
              <span class="field-label">{zh ? '版本与归属（只读）' : 'Version & owner (read-only)'}</span>
              <div class="mono" style={{ fontSize: '12.5px', padding: '7px 0' }}>
                v{v.version || '1.0.0'} · {v.owner || 'local'}
              </div>
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                {zh ? '注册新版本与灰度策略请切换到「版本治理」标签' : 'Manage releases in the Versions tab'}
              </span>
            </div>
          </div>

          <div class="agent-form-grid">
            {!sysOverlay && (
              <label class="field-group">
                <span class="field-label">{zh ? '会话层级 (chat_exposure)' : 'Chat exposure layer'}</span>
                <select class="field-select" value={v.chat_exposure} onChange={(e) => patch({ chat_exposure: (e.currentTarget as HTMLSelectElement).value as 'assistant' | 'subagent' })}>
                  <option value="assistant">{zh ? '日常助手 assistant（左侧树可见，可直接对话）' : 'Daily assistant (direct chat)'}</option>
                  <option value="subagent">{zh ? '子 Agent subagent（供群聊/上层委派调用）' : 'Subagent (invoked by others)'}</option>
                </select>
              </label>
            )}
            <label class="field-group">
              <span class="field-label">{zh ? '网络范围覆写 (network_scope)' : 'Network scope override'}</span>
              <select class="field-select" value={v.network_scope} onChange={(e) => patch({ network_scope: (e.currentTarget as HTMLSelectElement).value as 'local_only' | 'any' | '' })}>
                <option value="">{zh ? '默认（跟随数据策略）' : 'Default (follow data policy)'}</option>
                <option value="local_only">local_only</option>
                <option value="any" disabled={v.data_policy === 'local_only'}>any</option>
              </select>
            </label>
          </div>

          <div class="field-group">
            <span class="field-label">{zh ? '持久记忆命名空间 (memory_namespace)' : 'Memory namespace'}</span>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              <input
                class="field-input mono"
                style={{ flex: '1 1 220px' }}
                value={v.memory_namespace}
                placeholder={`agent:${v.id || 'agent_id'}`}
                onInput={(e) => patch({ memory_namespace: (e.currentTarget as HTMLInputElement).value })}
              />
              <button
                type="button"
                class="pill-btn"
                onClick={() => onOpenMemory(v.memory_namespace.trim() || `agent:${v.id.trim() || 'agent'}`)}
              >
                {zh ? '查看 / 管理记忆' : 'View memory'}
              </button>
            </div>
          </div>

          {v.chat_exposure === 'assistant' && (
            <fieldset class="field-group" style={{ border: '1px solid var(--border-subtle)', borderRadius: '8px', padding: '10px 12px', margin: 0 }}>
              <legend class="field-label" style={{ padding: '0 4px' }}>{zh ? '子 Agent 委派与白名单' : 'Subagent delegation & whitelist'}</legend>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px' }}>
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
                  <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px' }}>
                      <input type="radio" name="wl-mode" checked={v.whitelistMode === 'all'} onChange={() => patch({ whitelistMode: 'all' })} />
                      <span>{zh ? '全部可用子 Agent' : 'All available subagents'}</span>
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px' }}>
                      <input type="radio" name="wl-mode" checked={v.whitelistMode === 'selected'} onChange={() => patch({ whitelistMode: 'selected' })} />
                      <span>{zh ? '指定白名单' : 'Whitelist only'}</span>
                    </label>
                  </div>
                  {v.whitelistMode === 'selected' && (
                    <div class="skill-pick-list">
                      {subagentOptions.map((s) => (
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
          )}

          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">preferred_worker</span>
              <input class="field-input mono" value={v.preferred_worker} onInput={(e) => patch({ preferred_worker: (e.currentTarget as HTMLInputElement).value })} placeholder="pi_worker / generic_agent / ..." />
            </label>
            <label class="field-group">
              <span class="field-label">model_tier</span>
              <select class="field-select" value={v.model_tier} onChange={(e) => patch({ model_tier: (e.currentTarget as HTMLSelectElement).value })}>
                <option value="">{zh ? '默认' : 'Default'}</option>
                <option value="fast">fast</option>
                <option value="balanced">balanced</option>
                <option value="deep_reasoning">deep_reasoning</option>
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">max_turns（1–40）</span>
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
                      onChange={(e) => patch({ compatibility_platforms: toggleArrayItem(v.compatibility_platforms, plat, (e.currentTarget as HTMLInputElement).checked) })}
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

          {workflows.length > 0 && (
            <div class="field-group">
              <span class="field-label">allowed_workflows（{zh ? '允许触发的已发布工作流' : 'Allowed published workflows'}）</span>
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
          )}
        </div>
      </details>
    </div>
  );
}
