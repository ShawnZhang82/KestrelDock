import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  api,
  type AgentSummary,
  type McpServerSummary,
  type RoleGroupSummary,
  type RoleSummaryInGroup,
  type SharedSkillSummary,
} from '../../lib/api';

interface RolesPanelProps {
  zh: boolean;
  roleGroups: RoleGroupSummary[];
  agents: AgentSummary[];
  skills: SharedSkillSummary[];
  mcpServers: McpServerSummary[];
  onSpawnSubagent: (roleId: string) => void;
  onCreateAssistantFromRole: (roleId: string) => void;
  onRefresh: () => void;
}

interface RoleFormState {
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
  skills: string;
  mcp_servers: string;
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

function roleToForm(groupId: string, name: string, r: Partial<RoleSummaryInGroup>): RoleFormState {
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
    skills: (r.skills ?? []).join(', '),
    mcp_servers: (r.mcp_tools ?? []).map((m) => m.server).join(', '),
    sandbox_profile: r.sandbox_profile ?? 'readonly_local_only',
    write_access: r.write_access ?? 'artifacts_only',
    permission_tier: r.permission_tier ?? 'read',
    timeout_seconds: r.timeout_seconds ?? 240,
    max_turns: r.max_turns ?? 4,
    allow_nested_subagents: r.allow_nested_subagents ?? false,
    enabled: r.enabled ?? true,
    soulContent: r.soulContent ?? '',
  };
}

export function RolesPanel({
  zh,
  roleGroups,
  agents,
  onSpawnSubagent,
  onCreateAssistantFromRole,
  onRefresh,
}: RolesPanelProps) {
  const [groups, setGroups] = useState<RoleGroupSummary[]>(roleGroups);
  const [tombRoles, setTombRoles] = useState<string[]>([]);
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

  async function reloadGroups() {
    const res = await api.getRoleGroups();
    if (res.groups) setGroups(res.groups);
    setTombRoles(res.tombstoned_role_ids ?? []);
    setTombGroups(res.tombstoned_group_ids ?? []);
  }

  useEffect(() => {
    reloadGroups().catch(() => undefined);
  }, []);

  const totalRoles = useMemo(() => groups.reduce((n, g) => n + (g.roles?.length ?? 0), 0), [groups]);

  async function saveRoleForm() {
    if (!roleForm) return;
    const s = roleForm.state;
    if (!s.soulContent.trim()) {
      setNotice({ tone: 'err', text: zh ? 'SOUL.md 内容不能为空' : 'SOUL.md content cannot be empty' });
      return;
    }
    setBusy(true);
    setNotice(null);
    const body: Record<string, unknown> = {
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
      mcp_tools: csv(s.mcp_servers).map((server) => ({ server, allow: ['*'] })),
      skills: csv(s.skills),
      sandbox_profile: s.sandbox_profile,
      write_access: s.write_access,
      permission_tier: s.permission_tier,
      timeout_seconds: Number(s.timeout_seconds) || 240,
      max_turns: Number(s.max_turns) || 4,
      allow_nested_subagents: s.allow_nested_subagents,
      soulContent: s.soulContent.trim(),
    };
    try {
      if (roleForm.edit) await api.saveRole(s.group, s.name, body);
      else await api.createRole(body);
      await reloadGroups();
      setRoleForm(null);
      setNotice({ tone: 'ok', text: zh ? `已保存 Role 蓝图：${s.group}/${s.name}` : `Saved role ${s.group}/${s.name}` });
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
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

  async function deleteRole(r: RoleSummaryInGroup) {
    const [group, name] = r.id.includes('/') ? r.id.split('/', 2) : [r.id, r.name];
    const isUserOnly = r.source === 'user';
    const hint = isUserOnly
      ? (zh ? `确定永久删除用户蓝图 ${r.id}？` : `Delete user role ${r.id}?`)
      : (zh ? `确定移除内置蓝图 ${r.id}？移除后可在下方恢复，但引用它的团队/工作流会受影响。` : `Remove built-in blueprint ${r.id}? Restorable below.`);
    if (!window.confirm(hint)) return;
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
          <button type="button" class="pill-btn" onClick={() => setNewGroup((p) => ({ ...p, open: !p.open }))}>＋ {zh ? '新建分组' : 'New Group'}</button>
          <button
            type="button"
            class="pill-btn primary"
            onClick={() => setRoleForm({ edit: false, state: roleToForm(groups[0]?.id ?? 'custom', '', {}) })}
          >
            ＋ {zh ? '新建蓝图' : 'New Blueprint'}
          </button>
        </div>
      </div>

      {newGroup.open && (
        <div class="inline-card field-stack">
          <strong>{zh ? '新建 Role 分组' : 'Create Group'}</strong>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <input class="field-input mono" value={newGroup.id} onInput={(e) => setNewGroup((p) => ({ ...p, id: (e.currentTarget as HTMLInputElement).value }))} placeholder="group_id" />
            <input class="field-input" value={newGroup.title} onInput={(e) => setNewGroup((p) => ({ ...p, title: (e.currentTarget as HTMLInputElement).value }))} placeholder={zh ? '分组标题' : 'Group title'} />
            <input class="field-input" value={newGroup.description} onInput={(e) => setNewGroup((p) => ({ ...p, description: (e.currentTarget as HTMLInputElement).value }))} placeholder={zh ? '描述' : 'Description'} />
            <button
              type="button"
              class="pill-btn primary"
              disabled={busy || !newGroup.id.trim() || !newGroup.title.trim()}
              onClick={async () => {
                setBusy(true);
                try {
                  await api.createGroup({ id: newGroup.id.trim(), title: newGroup.title.trim(), description: newGroup.description.trim() });
                  setNewGroup({ open: false, id: '', title: '', description: '' });
                  await reloadGroups();
                  onRefresh();
                } catch (err) {
                  setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
                } finally {
                  setBusy(false);
                }
              }}
            >
              {zh ? '创建' : 'Create'}
            </button>
          </div>
        </div>
      )}

      {roleForm && (
        <div class="inline-card field-stack" data-role-form="1">
          <div class="inline-card-head">
            <strong>{roleForm.edit ? (zh ? `编辑蓝图 ${roleForm.state.group}/${roleForm.state.name}` : `Edit ${roleForm.state.group}/${roleForm.state.name}`) : (zh ? '新建 Role 蓝图' : 'New Role Blueprint')}</strong>
          </div>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">Group</span>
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
              <span class="field-label">adapter</span>
              <select class="field-select" value={roleForm.state.adapter} onChange={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, adapter: (e.currentTarget as HTMLSelectElement).value } } : p)}>
                {['generic_agent', 'pi_worker', 'cli_worker', 'tool_worker', 'hybrid_two_stage'].map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">capability</span>
              <input class="field-input mono" value={roleForm.state.capability} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, capability: (e.currentTarget as HTMLInputElement).value } } : p)} />
            </label>
            <label class="field-group">
              <span class="field-label">data_policy</span>
              <select class="field-select" value={roleForm.state.data_policy} onChange={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, data_policy: (e.currentTarget as HTMLSelectElement).value } } : p)}>
                <option value="local_only">local_only</option>
                <option value="cloud_allowed">cloud_allowed</option>
              </select>
            </label>
          </div>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">worker_id</span>
              <input class="field-input mono" value={roleForm.state.worker_id} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, worker_id: (e.currentTarget as HTMLInputElement).value } } : p)} />
            </label>
            <label class="field-group">
              <span class="field-label">allowed_workers</span>
              <input class="field-input mono" value={roleForm.state.allowed_workers} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, allowed_workers: (e.currentTarget as HTMLInputElement).value } } : p)} />
            </label>
            <label class="field-group">
              <span class="field-label">default_worker</span>
              <input class="field-input mono" value={roleForm.state.default_worker} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, default_worker: (e.currentTarget as HTMLInputElement).value } } : p)} />
            </label>
          </div>
          <div class="field-group">
            <span class="field-label">tools（逗号分隔）</span>
            <input class="field-input mono" value={roleForm.state.tools} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, tools: (e.currentTarget as HTMLInputElement).value } } : p)} />
          </div>
          <div class="field-group">
            <span class="field-label">skills（canonical ID，逗号分隔）</span>
            <input class="field-input mono" value={roleForm.state.skills} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, skills: (e.currentTarget as HTMLInputElement).value } } : p)} />
          </div>
          <div class="field-group">
            <span class="field-label">MCP servers（server ID 逗号分隔，allow 默认全部工具）</span>
            <input class="field-input mono" value={roleForm.state.mcp_servers} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, mcp_servers: (e.currentTarget as HTMLInputElement).value } } : p)} />
          </div>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">sandbox_profile</span>
              <select class="field-select" value={roleForm.state.sandbox_profile} onChange={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, sandbox_profile: (e.currentTarget as HTMLSelectElement).value } } : p)}>
                {['readonly_local_only', 'workspace_test_no_net', 'worktree_rw_no_net'].map((x) => <option key={x} value={x}>{x}</option>)}
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">write_access</span>
              <select class="field-select" value={roleForm.state.write_access} onChange={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, write_access: (e.currentTarget as HTMLSelectElement).value } } : p)}>
                {['none', 'artifacts_only', 'workspace_direct', 'isolated_worktree'].map((x) => <option key={x} value={x}>{x}</option>)}
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">permission_tier</span>
              <select class="field-select" value={roleForm.state.permission_tier} onChange={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, permission_tier: (e.currentTarget as HTMLSelectElement).value } } : p)}>
                {['read', 'write', 'execute', 'deploy', 'admin'].map((x) => <option key={x} value={x}>{x}</option>)}
              </select>
            </label>
          </div>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">timeout_seconds</span>
              <input type="number" class="field-input mono" value={roleForm.state.timeout_seconds} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, timeout_seconds: Number((e.currentTarget as HTMLInputElement).value) } } : p)} />
            </label>
            <label class="field-group">
              <span class="field-label">max_turns</span>
              <input type="number" class="field-input mono" value={roleForm.state.max_turns} onInput={(e) => setRoleForm((p) => p ? { ...p, state: { ...p.state, max_turns: Number((e.currentTarget as HTMLInputElement).value) } } : p)} />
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
          <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
            <button type="button" class="pill-btn" onClick={() => setRoleForm(null)}>{zh ? '取消' : 'Cancel'}</button>
            <button type="button" class="pill-btn primary" disabled={busy || !roleForm.state.name.trim() || !roleForm.state.soulContent.trim()} onClick={() => void saveRoleForm()}>
              {busy ? '…' : (zh ? '保存蓝图' : 'Save Blueprint')}
            </button>
          </div>
        </div>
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
                onClick={() => setRoleForm({ edit: false, state: roleToForm(g.id, '', {}) })}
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
                onClick={async () => {
                  if (!window.confirm(zh ? `确定删除/移除分组 ${g.id}？（内置分组可恢复）` : `Remove group ${g.id}?`)) return;
                  try {
                    await api.deleteGroup(g.id);
                    await reloadGroups();
                    onRefresh();
                  } catch (err) {
                    setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
                  }
                }}
              >
                {zh ? '删除' : 'Delete'}
              </button>
            </div>
          </div>
          <div class="grid-cards" style={{ marginTop: '10px' }}>
            {(g.roles ?? []).map((r) => (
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
                  <button type="button" class="pill-btn" onClick={() => { const [grp, nm] = r.id.split('/', 2); setRoleForm({ edit: true, state: roleToForm(grp!, nm!, r) }); }}>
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
            ))}
          </div>
        </div>
      ))}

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
