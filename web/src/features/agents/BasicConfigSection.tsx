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

function toggleArrayItem(arr: string[], item: string, on: boolean): string[] {
  if (on) return arr.includes(item) ? arr : [...arr, item];
  return arr.filter((x) => x !== item);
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

  return (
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
              patch({ id, ...(!initialId && !v.memory_namespace ? { memory_namespace: `agent:${id}` } : {}) });
            }}
          />
          {!initialId && idInvalid && <span style={{ fontSize: '11.5px', color: 'var(--err)' }}>ID 格式不合法或为空</span>}
        </label>
        <div class="field-group">
          <span class="field-label">{zh ? '版本与归属（只读治理信息）' : 'Version & owner (read-only)'}</span>
          <div class="mono" style={{ fontSize: '12.5px', padding: '8px 0' }}>
            v{v.version || '1.0.0'} · {v.owner || 'local'}
          </div>
          <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
            {zh ? '注册新版本请切换到「版本治理」标签' : 'Register new releases in the Versions tab'}
          </span>
        </div>
      </div>

      <label class="field-group">
        <span class="field-label">{mode === 'subagent' ? (zh ? '绑定 Role 蓝图' : 'Bound Role blueprint') : (zh ? '运行基线 / 权限模板 Role' : 'Baseline Role')}</span>
        <select class="field-select" value={v.role} disabled={Boolean(lockRole) || sysOverlay} onChange={(e) => patch({ role: (e.currentTarget as HTMLSelectElement).value })}>
          {roleOptions.map((r) => <option key={r.id} value={r.id}>{r.id}</option>)}
        </select>
        <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
          {zh ? 'Role 决定可用工具与 MCP 上限、沙箱与默认 Worker 基线' : 'Role defines tool/MCP ceiling, sandbox, and worker baseline'}
        </span>
      </label>

      <fieldset data-permission-profile-card style={{ border: '1px solid var(--border-subtle)', borderRadius: '10px', padding: '12px 14px', margin: 0 }}>
        <legend class="field-label" style={{ padding: '0 6px' }}>{zh ? '权限与边界（团队与会话自动继承）' : 'Permission envelope'}</legend>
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
            ? (zh ? '默认跟随所选 Role 的权限与沙箱基线执行。' : 'Follows the selected Role baseline.')
            : (
              <>
                {permissionProfileSummary(v.permission_profile, zh)}
                {zh ? ` 联动子代理启动策略：${v.subagent_policy}` : ` Linked subagent policy: ${v.subagent_policy}`}
              </>
            )}
        </div>
        <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', marginTop: '8px' }}>
          {!sysOverlay && (
            <label class="field-group" style={{ maxWidth: 320 }}>
              <span class="field-label">{zh ? '会话层级 chat_exposure' : 'Chat exposure layer'}</span>
              <select class="field-select" value={v.chat_exposure} onChange={(e) => patch({ chat_exposure: (e.currentTarget as HTMLSelectElement).value as 'assistant' | 'subagent' })}>
                <option value="assistant">{zh ? '日常助手 assistant（可直接对话）' : 'Daily assistant (direct chat)'}</option>
                <option value="subagent">{zh ? '子 Agent subagent（供上层调用）' : 'Subagent (invoked by others)'}</option>
              </select>
            </label>
          )}
          <label class="field-group" style={{ maxWidth: 280 }}>
            <span class="field-label">network_scope</span>
            <select class="field-select" value={v.network_scope} onChange={(e) => patch({ network_scope: (e.currentTarget as HTMLSelectElement).value as 'local_only' | 'any' | '' })}>
              <option value="">{zh ? '默认（跟随数据策略）' : 'Default (follow data policy)'}</option>
              <option value="local_only">local_only</option>
              <option value="any" disabled={v.data_policy === 'local_only'}>any</option>
            </select>
          </label>
        </div>
      </fieldset>

      <div class="field-group">
        <span class="field-label">{zh ? '持久记忆命名空间' : 'Memory namespace'}</span>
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
        <span style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>{zh ? '记忆绑定属于数据隔离配置；留空建议保持默认 agent:<id>' : 'Memory isolation namespace'}</span>
      </div>

      {v.chat_exposure === 'assistant' && (
        <details class="field-group" style={{ border: '1px solid var(--border-subtle)', borderRadius: '8px', padding: '10px' }} open>
          <summary style={{ cursor: 'pointer', fontSize: '12.5px', fontWeight: 600 }}>{zh ? `子 Agent 委派（当前策略：${v.subagent_policy}）` : `Subagent delegation (${v.subagent_policy})`}</summary>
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
                  <span>{zh ? '指定白名单' : 'Whitelist only'}</span>
                </label>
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
        </details>
      )}

      <details class="field-group" open style={{ border: '1px solid var(--border-subtle)', borderRadius: '8px', padding: '10px' }}>
        <summary style={{ cursor: 'pointer', fontSize: '12.5px', fontWeight: 600 }}>{zh ? '模型与高级执行参数（Worker / 兼容性 / 工作流）' : 'Model & advanced execution'}</summary>
        <div class="field-stack" style={{ marginTop: '8px' }}>
          <label class="field-group">
            <span class="field-label">preferred_worker</span>
            <input class="field-input mono" value={v.preferred_worker} onInput={(e) => patch({ preferred_worker: (e.currentTarget as HTMLInputElement).value })} placeholder="pi_worker / generic_agent / ..." />
          </label>
          <div class="inline-card" data-agent-model-override style={{ gap: '8px', marginBottom: '8px' }}>
            <div class="field-label">{zh ? '独立模型绑定（可选，留空继承 Role 模型槽位）' : 'Optional agent model override'}</div>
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
                <button type="button" class="pill-btn" data-clear-model-override onClick={() => patch({ model_backend: '', model_id: '' })}>{zh ? '清除模型覆盖' : 'Clear override'}</button>
                {Boolean(v.model_backend) !== Boolean(v.model_id.trim()) && (
                  <span style={{ fontSize: '11.5px', color: 'var(--err)' }}>{zh ? 'model_backend 与 model_id 需同时填写' : 'Both required'}</span>
                )}
              </div>
            )}
            <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'center', marginTop: '6px' }}>
              <label class="field-group" style={{ maxWidth: '220px', flex: '1 1 160px' }}>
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
              <label class="field-group" style={{ maxWidth: '220px', flex: '1 1 160px' }}>
                <span class="field-label">model_tier</span>
                <select class="field-select" value={v.model_tier} onChange={(e) => patch({ model_tier: (e.currentTarget as HTMLSelectElement).value })}>
                  <option value="">{zh ? '默认' : 'Default'}</option>
                  <option value="fast">fast</option>
                  <option value="balanced">balanced</option>
                  <option value="deep_reasoning">deep_reasoning</option>
                </select>
              </label>
            </div>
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
        </div>
      </details>
    </div>
  );
}
