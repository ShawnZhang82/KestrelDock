import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  api,
  type AgentSummary,
  type McpServerSummary,
  type RoleGroupSummary,
  type RoleSummaryInGroup,
  type SharedSkillSummary,
} from '../../lib/api';
import { buildRoleSaveBody, roleToFormState, type RoleFormState } from './role-form-model';
import { RoleMcpBindingsEditor } from './RoleMcpBindingsEditor';
import { formatCapabilityBindingLabel } from './role-form-model';
import { SkillPreviewModal } from '../../components/SkillPreviewModal';
import { PaginatedItems } from '../../components/PaginationBar';
import { ModalDialog } from '../../components/ModalDialog';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { inferPermissionProfileFromLegacy, permissionProfileLabel } from './permission-profile-model';

interface RolesPanelProps {
  zh: boolean;
  roleGroups: RoleGroupSummary[];
  agents: AgentSummary[];
  skills: SharedSkillSummary[];
  mcpServers: McpServerSummary[];
  onSpawnSubagent: (roleId: string) => void;
  onCreateAssistantFromRole: (roleId: string) => void;
  onRefresh: () => void;
  onOpenCapabilityBinding?: (capability: string) => void;
}

function csv(s: string): string[] {
  return Array.from(new Set(s.split(',').map((x) => x.trim()).filter(Boolean)));
}

export function RolesPanel({
  zh,
  roleGroups,
  agents,
  skills,
  mcpServers,
  onOpenCapabilityBinding,
  onSpawnSubagent,
  onCreateAssistantFromRole,
  onRefresh,
}: RolesPanelProps) {
  const [groups, setGroups] = useState<RoleGroupSummary[]>(roleGroups);
  const [tombRoles, setTombRoles] = useState<string[]>([]);
  const [workers, setWorkers] = useState<Array<{ id: string; title?: string; name?: string }>>([]);
  const [capBindings, setCapBindings] = useState<Record<string, unknown>>({});
  const [previewSkillId, setPreviewSkillId] = useState<string | null>(null);
  const [manualSkill, setManualSkill] = useState('');
  const [tombGroups, setTombGroups] = useState<string[]>([]);
  const [roleForm, setRoleForm] = useState<{ edit: boolean; state: RoleFormState } | null>(null);
  const [newGroup, setNewGroup] = useState<{ open: boolean; id: string; title: string; description: string }>({
    open: false,
    id: '',
    title: '',
    description: '',
  });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDlg, setConfirmDlg] = useState<{ title: string; message: string; onConfirm: () => Promise<void> | void } | null>(null);

  async function reloadGroups() {
    const res = await api.getRoleGroups();
    if (res.groups) setGroups(res.groups);
    setTombRoles(res.tombstoned_role_ids ?? []);
    setTombGroups(res.tombstoned_group_ids ?? []);
  }

  useEffect(() => {
    reloadGroups().catch(() => undefined);
    api.getWorkers()
      .then((res) => setWorkers((res.workers ?? []) as Array<{ id: string; title?: string; name?: string }>))
      .catch(() => setWorkers([]));
    api.getBackends()
      .then((res) => setCapBindings(res.capability_bindings ?? {}))
      .catch(() => setCapBindings({}));
  }, []);

  const totalRoles = useMemo(() => groups.reduce((n, g) => n + (g.roles?.length ?? 0), 0), [groups]);

  async function saveRoleForm() {
    if (!roleForm) return;
    const s = roleForm.state;
    if (!s.name.trim() || !s.soulContent.trim()) {
      setFormError(zh ? '请填写 Role 名称与 SOUL.md 内容' : 'Role name and SOUL.md content are required');
      return;
    }
    setBusy(true);
    setFormError(null);
    const body = buildRoleSaveBody(s);
    try {
      if (roleForm.edit) await api.saveRole(s.group, s.name, body);
      else await api.createRole(body);
      await reloadGroups();
      setRoleForm(null);
      setFormError(null);
      setNotice({ tone: 'ok', text: zh ? `已保存 Role 蓝图：${s.group}/${s.name}` : `Saved role ${s.group}/${s.name}` });
      onRefresh();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function toggleRole(r: RoleSummaryInGroup) {
    const [group, name] = r.id.includes('/') ? r.id.split('/', 2) : [r.id, r.name];
    try {
      await api.patchRoleEnabled(group!, name!, !(r.enabled ?? true));
      await reloadGroups();
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  function deleteRole(r: RoleSummaryInGroup) {
    const [group, name] = r.id.includes('/') ? r.id.split('/', 2) : [r.id, r.name];
    const isUserOnly = r.source === 'user';
    const hint = isUserOnly
      ? (zh ? `确定永久删除用户蓝图 ${r.id}？` : `Delete user role ${r.id}?`)
      : (zh ? `确定移除内置蓝图 ${r.id}？移除后可在下方恢复，但引用它的团队/工作流会受影响。` : `Remove built-in blueprint ${r.id}? Restorable below.`);
    setConfirmDlg({
      title: zh ? (isUserOnly ? '永久删除用户蓝图' : '移除内置蓝图') : 'Remove blueprint',
      message: hint,
      onConfirm: async () => {
        setNotice(null);
        try {
          await api.deleteRole(group!, name!);
          await reloadGroups();
          onRefresh();
        } catch (err) {
          const e = err as Error & { code?: string; references?: string[] };
          if (e.code === 'role_in_use' || Array.isArray(e.references)) {
            setNotice({ tone: 'err', text: `${zh ? '无法删除，Role 正被以下 Agent 引用' : 'Role in use'}：${(e.references ?? []).join(', ') || e.message}` });
          } else {
            setNotice({ tone: 'err', text: e.message });
          }
        }
      },
    });
  }

  async function restoreRoleById(id: string) {
    const idx = id.indexOf('/');
    if (idx <= 0) return;
    try {
      await api.restoreRole(id.slice(0, idx), id.slice(idx + 1));
      await reloadGroups();
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  return (
    <div class="field-stack" style={{ gap: '14px' }}>
      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}
      <div class="inline-card-head">
        <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>
          {zh ? `Role 蓝图定义 SOUL、工具、技能与安全边界。当前共 ${groups.length} 个分组、${totalRoles} 个蓝图；内置项修改保存为用户覆盖，删除为可恢复移除。` : 'Role blueprints define SOUL, tools, skills and safety envelopes.'}
        </div>
        <div style={{ display: 'flex', gap: '6px' }}>
          <button type="button" class="pill-btn" onClick={() => { setFormError(null); setNewGroup((p) => ({ ...p, open: !p.open })); }}>＋ {zh ? '新建分组' : 'New Group'}</button>
          <button
            type="button"
            class="pill-btn primary"
            onClick={() => { setFormError(null); setNotice(null); setRoleForm({ edit: false, state: roleToFormState(groups[0]?.id ?? 'custom', '', {}) }); }}
          >
            ＋ {zh ? '新建蓝图' : 'New Blueprint'}
          </button>
        </div>
      </div>

      {newGroup.open && (
        <ModalDialog
          size="sm"
          testId="role-group-create-modal"
          title={zh ? '新建 Role 分组' : 'Create Group'}
          error={formError}
          onClose={() => { setFormError(null); setNewGroup({ open: false, id: '', title: '', description: '' }); }}
          footer={(
            <>
              <button type="button" class="pill-btn" onClick={() => { setFormError(null); setNewGroup({ open: false, id: '', title: '', description: '' }); }}>{zh ? '取消' : 'Cancel'}</button>
              <button
                type="button"
                class="pill-btn primary"
                disabled={busy || !newGroup.id.trim() || !newGroup.title.trim()}
                onClick={async () => {
                  setBusy(true);
                  setFormError(null);
                  try {
                    await api.createGroup({ id: newGroup.id.trim(), title: newGroup.title.trim(), description: newGroup.description.trim() });
                    setNewGroup({ open: false, id: '', title: '', description: '' });
                    setFormError(null);
                    await reloadGroups();
                    onRefresh();
                  } catch (err) {
                    setFormError(err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {zh ? '创建' : 'Create'}
              </button>
            </>
          )}
        >
          <div class="field-stack">
            <label class="field-group">
              <span class="field-label">group_id</span>
              <input class="field-input mono" value={newGroup.id} onInput={(e) => setNewGroup((p) => ({ ...p, id: (e.currentTarget as HTMLInputElement).value }))} placeholder="group_id" />
            </label>
            <label class="field-group">
              <span class="field-label">{zh ? '分组标题' : 'Group title'}</span>
              <input class="field-input" value={newGroup.title} onInput={(e) => setNewGroup((p) => ({ ...p, title: (e.currentTarget as HTMLInputElement).value }))} placeholder={zh ? '分组标题' : 'Group title'} />
            </label>
            <label class="field-group">
              <span class="field-label">{zh ? '描述' : 'Description'}</span>
              <input class="field-input" value={newGroup.description} onInput={(e) => setNewGroup((p) => ({ ...p, description: (e.currentTarget as HTMLInputElement).value }))} placeholder={zh ? '描述' : 'Description'} />
            </label>
          </div>
        </ModalDialog>
      )}

      {roleForm && (
        <ModalDialog
          size="xl"
          testId="role-form-modal"
          title={roleForm.edit ? (zh ? `编辑蓝图 ${roleForm.state.group}/${roleForm.state.name}` : `Edit ${roleForm.state.group}/${roleForm.state.name}`) : (zh ? '新建 Role 蓝图' : 'New Role Blueprint')}
          error={formError}
          onClose={() => { setFormError(null); setRoleForm(null); }}
          footer={(
            <>
              {(!roleForm.state.name.trim() || !roleForm.state.soulContent.trim()) && (
                <span data-role-save-hint style={{ marginRight: 'auto', fontSize: '12px', color: 'var(--text-muted)' }}>
                  {zh ? '填写必填项后可保存：' : 'Required before saving: '}
                  {[!roleForm.state.name.trim() ? (zh ? '角色名称' : 'name') : null, !roleForm.state.soulContent.trim() ? 'SOUL.md' : null].filter(Boolean).join('、')}
                </span>
              )}
              <button type="button" class="pill-btn" onClick={() => { setFormError(null); setRoleForm(null); }}>{zh ? '取消' : 'Cancel'}</button>
              <button
                type="button"
                class="pill-btn primary"
                title={(!roleForm.state.name.trim() || !roleForm.state.soulContent.trim()) ? (zh ? '请先填写角色名称与 SOUL.md' : 'Please fill role name and SOUL.md') : undefined}
                disabled={busy || !roleForm.state.name.trim() || !roleForm.state.soulContent.trim()}
                onClick={() => void saveRoleForm()}
              >
                {busy ? '…' : (zh ? '保存蓝图' : 'Save Blueprint')}
              </button>
            </>
          )}
        >
          <div class="field-stack" data-role-form="1">
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">{zh ? '角色分组' : 'Group'}</span>
              <select class="field-select" value={roleForm.state.group} disabled={roleForm.edit} onChange={(e) => { const g = (e.currentTarget as HTMLSelectElement).value; setRoleForm((p) => p ? { ...p, state: { ...p.state, group: g } } : p); }}>
                {Array.from(new Set([roleForm.state.group, ...groups.map((g) => g.id)])).map((g) => <option key={g} value={g}>{g}</option>)}
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">Role Name（{zh ? '小写 slug' : 'slug'}）</span>
              <input class="field-input mono" value={roleForm.state.name} readOnly={roleForm.edit} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, name: (e.currentTarget as HTMLInputElement).value } } : p)} />
            </label>
          </div>
          <label class="field-group">
            <span class="field-label">{zh ? '描述' : 'Description'}</span>
            <input class="field-input" value={roleForm.state.description} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, description: (e.currentTarget as HTMLInputElement).value } } : p)} />
          </label>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">{zh ? '执行适配器' : 'Adapter'}</span>
              <select class="field-select" value={roleForm.state.adapter} onChange={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, adapter: (e.currentTarget as HTMLSelectElement).value } } : p)}>
                {['generic_agent', 'pi_worker', 'cli_worker', 'tool_worker', 'hybrid_two_stage'].map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">{zh ? '模型能力' : 'Capability'}</span>
              <input class="field-input mono" list="role-capability-options" value={roleForm.state.capability} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, capability: (e.currentTarget as HTMLInputElement).value } } : p)} />
              <datalist id="role-capability-options">
                {Object.keys(capBindings).map((cap) => <option key={cap} value={cap} />)}
              </datalist>
              <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                {zh ? '当前绑定：' : 'Binding: '}
                {formatCapabilityBindingLabel(capBindings[roleForm.state.capability.trim()]) || (zh ? '未绑定' : 'unbound')}
                {onOpenCapabilityBinding && (
                  <button
                    type="button"
                    class="pill-btn"
                    style={{ marginLeft: '6px', fontSize: '11px', padding: '1px 8px' }}
                    onClick={() => onOpenCapabilityBinding(roleForm.state.capability.trim())}
                  >
                    {zh ? '前往模型设置配置' : 'Configure in Settings'}
                  </button>
                )}
              </span>
            </label>
          </div>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">{zh ? 'Worker 标识' : 'Worker ID'}</span>
              {roleForm.state.adapter === 'cli_worker' ? (
                <select class="field-select" value={roleForm.state.worker_id} onChange={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, worker_id: (e.currentTarget as HTMLSelectElement).value } } : p)}>
                  <option value="">{zh ? '默认' : 'default'}</option>
                  {Array.from(new Set([...(roleForm.state.worker_id ? [roleForm.state.worker_id] : []), ...workers.map((w) => w.id)])).map((wid) => (
                    <option key={wid} value={wid}>{wid}</option>
                  ))}
                </select>
              ) : (
                <input class="field-input mono" value={roleForm.state.worker_id} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, worker_id: (e.currentTarget as HTMLInputElement).value } } : p)} />
              )}
            </label>
            <label class="field-group">
              <span class="field-label">{zh ? '允许的 Worker 列表' : 'Allowed workers'}</span>
              <input class="field-input mono" value={roleForm.state.allowed_workers} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, allowed_workers: (e.currentTarget as HTMLInputElement).value } } : p)} />
            </label>
            <label class="field-group">
              <span class="field-label">{zh ? '默认 Worker' : 'Default worker'}</span>
              <input class="field-input mono" value={roleForm.state.default_worker} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, default_worker: (e.currentTarget as HTMLInputElement).value } } : p)} />
            </label>
          </div>
          <div class="field-group">
            <span class="field-label">{zh ? '工具白名单（逗号分隔）' : 'Allowed tools (comma separated)'}</span>
            <input class="field-input mono" value={roleForm.state.tools} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, tools: (e.currentTarget as HTMLInputElement).value } } : p)} />
          </div>
          <div class="field-group">
            <span class="field-label">Skills（{zh ? '勾选并支持预览 SKILL.md' : 'select with SKILL.md preview'}）</span>
            <div class="skill-pick-list" style={{ maxHeight: '240px', overflowY: 'auto' }}>
              {skills.map((sk) => {
                const checked = roleForm.state.skills.includes(sk.id);
                return (
                  <div key={sk.id} class="skill-pick-row">
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', flex: 1, minWidth: 0 }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => setRoleForm((p) => p ? {
                          ...p,
                          state: {
                            ...p.state,
                            skills: checked ? p.state.skills.filter((x) => x !== sk.id) : [...p.state.skills, sk.id],
                          },
                        } : p)}
                      />
                      <span class="mono" style={{ fontSize: '12px' }}>{sk.id}</span>
                      <span style={{ fontSize: '12px', color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{sk.description ?? ''}</span>
                    </label>
                    <button type="button" class="pill-btn" style={{ fontSize: '11px' }} onClick={() => setPreviewSkillId(sk.id)}>{zh ? '预览' : 'Preview'}</button>
                  </div>
                );
              })}
              {roleForm.state.skills.filter((id) => !skills.some((sk) => sk.id === id)).map((id) => (
                <div key={`extra_${id}`} class="node-health-row" style={{ fontSize: '12px' }}>
                  <span class="mono">{id}（{zh ? '外部引用' : 'custom ref'}）</span>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <button type="button" class="pill-btn" style={{ fontSize: '11px' }} onClick={() => setPreviewSkillId(id)}>{zh ? '预览' : 'Preview'}</button>
                    <button type="button" class="pill-btn" style={{ fontSize: '11px' }} onClick={() => setRoleForm((p) => p ? { ...p, state: { ...p.state, skills: p.state.skills.filter((x) => x !== id) } } : p)}>✕</button>
                  </div>
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', gap: '6px', marginTop: '4px' }}>
              <input class="field-input mono" style={{ fontSize: '12px' }} placeholder={zh ? '手动添加 skill ID（可选）' : 'Manual skill ID'} value={manualSkill} onInput={(e) => setManualSkill((e.currentTarget as HTMLInputElement).value)} />
              <button
                type="button"
                class="pill-btn"
                disabled={!manualSkill.trim()}
                onClick={() => {
                  const id = manualSkill.trim();
                  setRoleForm((p) => p ? { ...p, state: { ...p.state, skills: Array.from(new Set([...p.state.skills, id])) } } : p);
                  setManualSkill('');
                }}
              >
                + {zh ? '添加' : 'Add'}
              </button>
            </div>
          </div>
          <RoleMcpBindingsEditor
            zh={zh}
            bindings={roleForm.state.mcp_tools}
            mcpServers={mcpServers}
            dataPolicy={roleForm.state.data_policy}
            onChange={(mcp_tools) => setRoleForm((p) => p ? { ...p, state: { ...p.state, mcp_tools } } : p)}
          />
          <details class="inline-card" data-role-permission-baseline style={{ gap: '8px' }}>
            <summary style={{ cursor: 'pointer', fontSize: '12.5px', fontWeight: 600 }}>
              {zh
                ? `高级：权限与沙箱基线（推荐档位：${permissionProfileLabel(inferPermissionProfileFromLegacy(roleForm.state), true)}）`
                : `Advanced: permission and sandbox baseline (${permissionProfileLabel(inferPermissionProfileFromLegacy(roleForm.state), false)})`}
            </summary>
            <div style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>
              {zh
                ? '日常无需在此逐项配置权限：Agent 表单上的「权限档位」统一决定执行权限，此处数值仅作为 Role 底层基线。修改数值会自动更新上方推荐档位推断。'
                : 'Permissions are normally managed once via the Agent permission profile; these values are the underlying Role baseline.'}
            </div>
            <div class="agent-form-grid">
              <label class="field-group">
                <span class="field-label">data_policy</span>
                <select class="field-select" value={roleForm.state.data_policy} onChange={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, data_policy: (e.currentTarget as HTMLSelectElement).value } } : p)}>
                  <option value="local_only">local_only</option>
                  <option value="cloud_allowed">cloud_allowed</option>
                </select>
              </label>
              <label class="field-group">
                <span class="field-label">{zh ? '沙箱基线' : 'Sandbox profile'}</span>
                <select class="field-select" value={roleForm.state.sandbox_profile} onChange={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, sandbox_profile: (e.currentTarget as HTMLSelectElement).value } } : p)}>
                  {['readonly_local_only', 'workspace_test_no_net', 'worktree_rw_no_net'].map((x) => <option key={x} value={x}>{x}</option>)}
                </select>
              </label>
              <label class="field-group">
                <span class="field-label">{zh ? '写入模式' : 'Write access'}</span>
                <select class="field-select" value={roleForm.state.write_access} onChange={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, write_access: (e.currentTarget as HTMLSelectElement).value } } : p)}>
                  {['none', 'artifacts_only', 'workspace_direct', 'isolated_worktree'].map((x) => <option key={x} value={x}>{x}</option>)}
                </select>
              </label>
              <label class="field-group">
                <span class="field-label">{zh ? '工具权限等级' : 'Permission tier'}</span>
                <select class="field-select" value={roleForm.state.permission_tier} onChange={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, permission_tier: (e.currentTarget as HTMLSelectElement).value } } : p)}>
                  {['read', 'write', 'execute', 'deploy', 'admin'].map((x) => <option key={x} value={x}>{x}</option>)}
                </select>
              </label>
            </div>
          </details>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">{zh ? '超时时间（秒）' : 'Timeout (seconds)'}</span>
              <input type="number" class="field-input mono" value={roleForm.state.timeout_seconds} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, timeout_seconds: Number((e.currentTarget as HTMLInputElement).value) } } : p)} />
            </label>
            <label class="field-group">
              <span class="field-label">{zh ? '最大推理轮次' : 'Max turns'}</span>
              <input type="number" class="field-input mono" value={roleForm.state.max_turns} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, max_turns: Number((e.currentTarget as HTMLInputElement).value) } } : p)} />
            </label>
            <label class="field-group">
              <span class="field-label">queue_priority（-10..10）</span>
              <input type="number" min={-10} max={10} class="field-input mono" value={roleForm.state.queue_priority} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, queue_priority: Number((e.currentTarget as HTMLInputElement).value) } } : p)} />
            </label>
            <label class="field-group">
              <span class="field-label">{zh ? 'max_concurrent_tasks（留空不限）' : 'max_concurrent_tasks (blank=default)'}</span>
              <input class="field-input mono" placeholder={zh ? '留空 = 不限/默认' : 'blank = default'} value={roleForm.state.max_concurrent_tasks} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, max_concurrent_tasks: (e.currentTarget as HTMLInputElement).value } } : p)} />
            </label>
          </div>
          <div style={{ display: 'flex', gap: '16px' }}>
            <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              <input type="checkbox" checked={roleForm.state.allow_nested_subagents} onChange={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, allow_nested_subagents: (e.currentTarget as HTMLInputElement).checked } } : p)} />
              <span>allow_nested_subagents</span>
            </label>
            <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              <input type="checkbox" checked={roleForm.state.enabled} onChange={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, enabled: (e.currentTarget as HTMLInputElement).checked } } : p)} />
              <span>enabled</span>
            </label>
          </div>
          <label class="field-group">
            <span class="field-label">SOUL.md（灵魂文件全文）</span>
            <textarea class="field-textarea mono" rows={9} value={roleForm.state.soulContent} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, soulContent: (e.currentTarget as HTMLTextAreaElement).value } } : p)} />
          </label>
          </div>
        </ModalDialog>
      )}

      {groups.map((g) => (
        <div key={g.id} class="inline-card">
          <div class="inline-card-head">
            <div>
              <strong>{g.title || g.name || g.id}</strong>
              <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginLeft: '8px' }}>{g.id}</span>
              {!g.enabled && <span class="status-chip" style={{ marginLeft: '6px' }}>{zh ? '已停用' : 'disabled'}</span>}
              <span class="status-chip" style={{ marginLeft: '6px' }}>{g.roles?.length ?? 0} roles</span>
            </div>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                type="button"
                class="pill-btn"
                onClick={() => { setFormError(null); setNotice(null); setRoleForm({ edit: false, state: roleToFormState(g.id, '', {}) }); }}
              >
                ＋ {zh ? '在此分组新建蓝图' : 'Add role'}
              </button>
              <button
                type="button"
                class="pill-btn"
                onClick={async () => {
                  try {
                    await api.patchGroupEnabled(g.id, !(g.enabled ?? true));
                    await reloadGroups();
                    onRefresh();
                  } catch (err) {
                    setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
                  }
                }}
              >
                {g.enabled ? (zh ? '停用分组' : 'Disable') : (zh ? '启用分组' : 'Enable')}
              </button>
              <button
                type="button"
                class="pill-btn"
                style={{ color: 'var(--err)' }}
                onClick={() => {
                  setConfirmDlg({
                    title: zh ? '删除/移除分组' : 'Remove group',
                    message: zh ? `确定删除/移除分组 ${g.id}？（内置分组可恢复）` : `Remove group ${g.id}?`,
                    onConfirm: async () => {
                      try {
                        await api.deleteGroup(g.id);
                        await reloadGroups();
                        onRefresh();
                      } catch (err) {
                        setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
                      }
                    },
                  });
                }}
              >
                {zh ? '删除' : 'Delete'}
              </button>
            </div>
          </div>
          <div class="grid-cards" style={{ marginTop: '10px' }}>
            <PaginatedItems items={g.roles ?? []} resetKey={g.id} renderItem={(r) => (
              <div key={r.id} class="entity-card" data-role-id={r.id}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' }}>
                  <strong class="mono" style={{ fontSize: '12.5px' }}>{r.id}</strong>
                  <span class={`status-chip${(r.enabled ?? true) && (g.enabled ?? true) ? ' ok' : ''}`}>
                    {(r.enabled ?? true) && (g.enabled ?? true) ? (zh ? '启用' : 'enabled') : (zh ? '停用' : 'off')}
                  </span>
                </div>
                <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{r.description}</div>
                <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                  {r.adapter} · {r.data_policy} · {r.write_access} · tools {(r.tools ?? []).length} · skills {(r.skills ?? []).length}
                  {r.source === 'user_override' ? ` · ${zh ? '已覆盖内置' : 'overridden'}` : ''}
                </div>
                <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap', marginTop: '4px' }}>
                  <button type="button" class="pill-btn" onClick={() => { setFormError(null); setNotice(null); const [grp, nm] = r.id.split('/', 2); setRoleForm({ edit: true, state: roleToFormState(grp!, nm!, r) }); }}>
                    {zh ? '编辑' : 'Edit'}
                  </button>
                  <button type="button" class="pill-btn" onClick={() => void toggleRole(r)}>{r.enabled ? (zh ? '停用' : 'Disable') : (zh ? '启用' : 'Enable')}</button>
                  <button type="button" class="pill-btn" onClick={() => onSpawnSubagent(r.id)}>{zh ? '派生子 Agent' : 'Spawn Subagent'}</button>
                  <button type="button" class="pill-btn" onClick={() => onCreateAssistantFromRole(r.id)}>{zh ? '作为模板新建助手' : 'Template → Assistant'}</button>
                  {r.source !== 'user' && (
                    <button type="button" class="pill-btn" onClick={() => void restoreRoleById(r.id)}>{zh ? '恢复默认' : 'Reset'}</button>
                  )}
                  <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} onClick={() => void deleteRole(r)}>{zh ? '删除' : 'Delete'}</button>
                </div>
              </div>
            )} />
          </div>
        </div>
      ))}

      {confirmDlg && (
        <ConfirmDialog
          title={confirmDlg.title}
          message={confirmDlg.message}
          confirmText={zh ? '确认' : 'Confirm'}
          cancelText={zh ? '取消' : 'Cancel'}
          onConfirm={confirmDlg.onConfirm}
          onCancel={() => setConfirmDlg(null)}
        />
      )}

      {previewSkillId && (
        <SkillPreviewModal zh={zh} skillId={previewSkillId} onClose={() => setPreviewSkillId(null)} />
      )}

      {(tombGroups.length > 0 || tombRoles.length > 0) && (
        <details class="inline-card">
          <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
            {zh ? `已移除的内置 Role / 分组（可恢复：分组 ${tombGroups.length} · Role ${tombRoles.length}）` : `Tombstoned built-ins (${tombGroups.length} groups, ${tombRoles.length} roles)`}
          </summary>
          <div class="field-stack" style={{ marginTop: '8px' }}>
            {tombGroups.map((gid) => (
              <div key={`g_${gid}`} class="node-health-row">
                <span>分组 · <span class="mono">{gid}</span></span>
                <button type="button" class="pill-btn" onClick={async () => { await api.restoreGroup(gid); await reloadGroups(); onRefresh(); }}>{zh ? '恢复' : 'Restore'}</button>
              </div>
            ))}
            {tombRoles.map((rid) => (
              <div key={`r_${rid}`} class="node-health-row">
                <span>Role · <span class="mono">{rid}</span></span>
                <button type="button" class="pill-btn" onClick={() => void restoreRoleById(rid)}>{zh ? '恢复' : 'Restore'}</button>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
