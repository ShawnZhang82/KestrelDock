import { useEffect, useMemo, useState } from 'preact/hooks';
import { api, type AgentSummary, type RoleGroupSummary, type WorkerSummary } from '../../lib/api';
import { ModalDialog } from '../../components/ModalDialog';
import { defaultGroupMemberLabel } from '../../lib/domain-normalizers';
import { groupPolicyLabel, type GroupMemberView, type GroupResponsePolicyValue } from './group-chat-model';

interface GroupMembersModalProps {
  zh: boolean;
  initialMembers: GroupMemberView[];
  initialPolicy: GroupResponsePolicyValue;
  roleGroups: RoleGroupSummary[];
  agents: AgentSummary[];
  onClose: () => void;
  onSave: (members: GroupMemberView[], policy: GroupResponsePolicyValue, opts?: { syncToTeam?: boolean }) => Promise<void>;
  onNotify: (tone: 'ok' | 'err' | 'accent', text: string) => void;
}

export function GroupMembersModal({ zh, initialMembers, initialPolicy, roleGroups, agents, onClose, onSave, onNotify }: GroupMembersModalProps) {
  const [members, setMembers] = useState<GroupMemberView[]>(() => initialMembers.map((m, i) => ({ ...m, sortOrder: i })));
  const [policy, setPolicy] = useState<GroupResponsePolicyValue>(initialPolicy);
  const [syncToTeam, setSyncToTeam] = useState(true);
  const availableAgents = useMemo(() => agents.filter((a) => a.effective_enabled !== false), [agents]);
  const [selectedAgentId, setSelectedAgentId] = useState<string>(() => availableAgents[0]?.id ?? '');
  const [workers, setWorkers] = useState<WorkerSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [templateName, setTemplateName] = useState('');

  const roleOptions = useMemo(() => {
    const out: string[] = [];
    for (const g of roleGroups) {
      for (const r of g.roles ?? []) out.push(r.id);
    }
    return out;
  }, [roleGroups]);

  useEffect(() => {
    let alive = true;
    api.getWorkers().then((res) => { if (alive) setWorkers((res.workers ?? []).filter((w) => w.enabled !== false)); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  function addAgentToGroup() {
    if (members.length >= 8) {
      setError(zh ? '群成员最多 8 个' : 'At most 8 members');
      return;
    }
    const a = availableAgents.find((x) => x.id === selectedAgentId) ?? availableAgents[0];
    if (!a) {
      setError(zh ? '暂无可添加的 Agent，请先在智能体页创建。' : 'No agents available.');
      return;
    }
    const baseLabel = defaultGroupMemberLabel(a, zh);
    let label = baseLabel;
    let n = 2;
    while (members.some((m) => m.label === label)) label = `${baseLabel}${n++}`;
    const next: GroupMemberView = {
      memberKey: `gm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      agentId: a.id,
      roleId: a.role || 'general/researcher',
      label,
      responsibility: '',
      workerRef: null,
      isCoordinator: members.length === 0,
      sortOrder: members.length,
    };
    setMembers((prev) => [...prev, next]);
    setError(null);
  }

  function patchMember(idx: number, patch: Partial<GroupMemberView>) {
    setMembers((prev) => prev.map((m, i) => (i === idx ? { ...m, ...patch } : m)));
  }

  function setCoordinator(idx: number) {
    setMembers((prev) => prev.map((m, i) => ({ ...m, isCoordinator: i === idx })));
  }

  function removeMember(idx: number) {
    if (members.length <= 1) return;
    const target = members[idx];
    let next = members.filter((_, i) => i !== idx).map((m, i) => ({ ...m, sortOrder: i }));
    if (target?.isCoordinator && next.length > 0) next = next.map((m, i) => ({ ...m, isCoordinator: i === 0 }));
    setMembers(next);
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await onSave(members.map((m, i) => ({ ...m, sortOrder: i })), policy, { syncToTeam });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  async function saveAsTemplate() {
    if (!templateName.trim()) {
      setError(zh ? '请填写要保存的团队模板名称' : 'Enter template name');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const coord = members.find((m) => m.isCoordinator) ?? members[0]!;
      const body: Record<string, unknown> = {
        name: templateName.trim(),
        coordination_mode: 'supervisor',
        members: members.map((m) => ({
          memberId: m.memberKey,
          agentId: m.agentId,
          roleId: m.roleId,
          label: m.label,
          responsibility: m.responsibility,
          workerRef: m.workerRef,
        })),
        shared_instructions: null,
      };
      if (coord.agentId) body['lead_agent_id'] = coord.agentId;
      else body['lead_role_id'] = coord.roleId;
      await api.createTeam(body as Parameters<typeof api.createTeam>[0]);
      onNotify('ok', zh ? `已另存为新团队模板：${templateName.trim()}` : `Saved team template: ${templateName.trim()}`);
      setTemplateName('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const roleSelectOptions = (current: string) => (roleOptions.includes(current) || !current ? roleOptions : [current, ...roleOptions]);

  return (
    <ModalDialog
      size="lg"
      testId="group-members-modal"
      title={zh ? '群成员与调度设置' : 'Group Members & Coordinator'}
      subtitle={zh ? `当前 ${members.length}/8 位成员 · 可同步为本群默认配置或仅对当前话题生效` : `${members.length}/8 members`}
      onClose={() => { if (!busy) onClose(); }}
      footer={(
        <>
          <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', marginRight: 'auto', cursor: 'pointer', color: 'var(--text-secondary)' }}>
            <input type="checkbox" checked={syncToTeam} onChange={(e) => setSyncToTeam((e.currentTarget as HTMLInputElement).checked)} />
            <span>{zh ? '同步更新本群默认成员与策略' : 'Save as group defaults'}</span>
          </label>
          <button type="button" class="pill-btn" disabled={busy} onClick={onClose}>{zh ? '取消' : 'Cancel'}</button>
          <button type="button" class="pill-btn primary" data-save-group-members disabled={busy} onClick={() => void save()}>
            {busy ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存群成员' : 'Save Members')}
          </button>
        </>
      )}
    >
      <div class="field-stack" data-group-members-modal style={{ gap: '12px' }}>
        {error && <div class="status-chip err" style={{ whiteSpace: 'normal' }}>{error}</div>}

        <div class="agent-form-grid">
          <label class="field-group">
            <span class="field-label">{zh ? '群回应策略（消息未 @ 成员时）' : 'Response policy (no @ mention)'}</span>
            <select class="field-select" data-group-policy value={policy} onChange={(e) => setPolicy((e.currentTarget as HTMLSelectElement).value as GroupResponsePolicyValue)}>
              {(['smart_host', 'all_discuss', 'coordinator_only'] as const).map((p) => (
                <option key={p} value={p}>{groupPolicyLabel(p, zh)}</option>
              ))}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '从 Agent 添加新成员进群' : 'Add an Agent to group'}</span>
            <div style={{ display: 'flex', gap: '6px' }}>
              <select class="field-select" style={{ flex: 1, minWidth: 0 }} value={selectedAgentId} onChange={(e) => setSelectedAgentId((e.currentTarget as HTMLSelectElement).value)}>
                {availableAgents.map((a) => (
                  <option key={a.id} value={a.id}>{a.id}{a.description ? ` · ${a.description.slice(0, 18)}` : ''}</option>
                ))}
              </select>
              <button type="button" class="pill-btn primary" style={{ whiteSpace: 'nowrap' }} data-add-group-member onClick={addAgentToGroup}>
                + {zh ? '拉进群' : 'Add'}
              </button>
            </div>
          </label>
        </div>
        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
          {zh
            ? '提示：智能主持会在无人被点名时自动判断直接回答还是分派成员；指定一名成员为「调度」负责拆解、分派与验收。'
            : 'Smart host auto-routes unaddressed messages; coordinator decomposes, assigns and reviews tasks.'}
        </div>

        <div class="field-stack" style={{ gap: '8px' }}>
          {members.map((m, idx) => (
            <div key={m.memberKey} class="inline-card" data-group-member-row={m.memberKey} style={{ gap: '8px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                <label style={{ display: 'flex', gap: '6px', alignItems: 'center', fontSize: '12.5px', cursor: 'pointer' }}>
                  <input type="radio" name="group-coordinator-radio" checked={m.isCoordinator} onChange={() => setCoordinator(idx)} />
                  <strong>{m.isCoordinator ? (zh ? '群调度员' : 'Coordinator') : (zh ? '普通成员' : 'Member')}</strong>
                </label>
                <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} disabled={members.length <= 1} onClick={() => removeMember(idx)}>
                  {zh ? '移出群聊' : 'Remove'}
                </button>
              </div>
              <div class="agent-form-grid">
                <label class="field-group">
                  <span class="field-label">{zh ? '群内昵称（@ 时使用）' : 'Display name (@mention)'}</span>
                  <input class="field-input" value={m.label} onInput={(e) => patchMember(idx, { label: (e.currentTarget as HTMLInputElement).value })} />
                </label>
                <label class="field-group">
                  <span class="field-label">{zh ? '绑定 Agent / 角色 ID' : 'Role / Agent binding'}</span>
                  {m.agentId ? (
                    <div style={{ fontSize: '12px', paddingTop: '8px' }}>
                      <span class="mono">{m.agentId}</span>{' '}
                      <button type="button" class="pill-btn" style={{ fontSize: '11px' }} onClick={() => patchMember(idx, { agentId: null })}>{zh ? '改为仅角色' : 'Role only'}</button>
                    </div>
                  ) : (
                    <select class="field-select" value={m.roleId} onChange={(e) => patchMember(idx, { roleId: (e.currentTarget as HTMLSelectElement).value, agentId: null })}>
                      {roleSelectOptions(m.roleId).map((r) => <option key={r} value={r}>{r}</option>)}
                    </select>
                  )}
                </label>
                <label class="field-group">
                  <span class="field-label">{zh ? '分工职责（可选）' : 'Responsibility'}</span>
                  <input class="field-input" value={m.responsibility ?? ''} placeholder={zh ? '例如：代码审查、方案撰写、测试验证' : 'e.g. code review'} onInput={(e) => patchMember(idx, { responsibility: (e.currentTarget as HTMLInputElement).value || null })} />
                </label>
                <label class="field-group">
                  <span class="field-label">{zh ? '指定执行 Worker（可选）' : 'Preferred worker'}</span>
                  <select class="field-select" value={m.workerRef ?? ''} onChange={(e) => patchMember(idx, { workerRef: (e.currentTarget as HTMLSelectElement).value || null })}>
                    <option value="">{zh ? '默认（跟随 Agent / 角色）' : 'Default (agent/role)'}</option>
                    {workers.map((w) => <option key={w.id} value={w.id}>{w.title || w.id} ({w.id})</option>)}
                    {m.workerRef && !workers.some((w) => w.id === m.workerRef) && <option value={m.workerRef}>{m.workerRef}</option>}
                  </select>
                </label>
              </div>
            </div>
          ))}
        </div>

        <details class="inline-card" style={{ background: 'var(--bg-canvas)' }}>
          <summary style={{ cursor: 'pointer', fontSize: '12.5px' }}>{zh ? '另存为新团队模板（可选）' : 'Save group as a team template'}</summary>
          <div style={{ display: 'flex', gap: '6px', marginTop: '8px' }}>
            <input class="field-input" value={templateName} placeholder={zh ? '新团队模板名称' : 'Team template name'} onInput={(e) => setTemplateName((e.currentTarget as HTMLInputElement).value)} />
            <button type="button" class="pill-btn" disabled={busy} onClick={() => void saveAsTemplate()}>{zh ? '保存模板' : 'Save template'}</button>
          </div>
        </details>
      </div>
    </ModalDialog>
  );
}
