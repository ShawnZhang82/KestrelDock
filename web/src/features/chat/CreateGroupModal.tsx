import { useMemo, useState } from 'preact/hooks';
import { api, type AgentSummary } from '../../lib/api';
import { ModalDialog } from '../../components/ModalDialog';
import { agentDisplayName, defaultGroupMemberLabel, isAgentOptionAvailable } from '../../lib/domain-normalizers';
import { groupMemberColor, groupPolicyLabel, type GroupResponsePolicyValue } from './group-chat-model';
import {
  GROUP_STARTER_TEMPLATES,
  resolveStarterGroupMembers,
  type GroupStarterTemplate,
} from './group-starter-templates';

interface DraftGroupMember {
  memberKey: string;
  agentId: string;
  roleId: string;
  label: string;
  responsibility: string;
  isCoordinator: boolean;
}

interface CreateGroupModalProps {
  zh: boolean;
  agents: AgentSummary[];
  onClose: () => void;
  onCreated: (groupId: string) => Promise<void> | void;
}

export function CreateGroupModal({ zh, agents, onClose, onCreated }: CreateGroupModalProps) {
  const availableAgents = useMemo(() => {
    return agents
      .filter(isAgentOptionAvailable)
      .sort((a, b) => {
        const ea = a.chat_exposure === 'assistant' ? 0 : 1;
        const eb = b.chat_exposure === 'assistant' ? 0 : 1;
        if (ea !== eb) return ea - eb;
        return agentDisplayName(a).localeCompare(agentDisplayName(b));
      });
  }, [agents]);

  const [name, setName] = useState('');
  const [policy, setPolicy] = useState<GroupResponsePolicyValue>('smart_host');
  const [sharedInstructions, setSharedInstructions] = useState('');
  const [agentFilter, setAgentFilter] = useState('');
  const [activeTemplateId, setActiveTemplateId] = useState<string | null>(null);
  const [members, setMembers] = useState<DraftGroupMember[]>(() => {
    const def = availableAgents.find((a) => a.id === 'general-assistant') ?? availableAgents[0];
    if (!def) return [];
    return [{
      memberKey: `gm_${Date.now().toString(36)}_0`,
      agentId: def.id,
      roleId: def.role || 'general/researcher',
      label: defaultGroupMemberLabel(def, zh),
      responsibility: zh ? '需求拆解与汇总' : 'Coordination & synthesis',
      isCoordinator: true,
    }];
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const filteredAgents = useMemo(() => {
    const q = agentFilter.trim().toLowerCase();
    if (!q) return availableAgents;
    return availableAgents.filter((a) =>
      `${a.id} ${a.nickname ?? ''} ${a.display_name ?? ''} ${a.name ?? ''} ${a.description ?? ''} ${a.role ?? ''}`.toLowerCase().includes(q),
    );
  }, [availableAgents, agentFilter]);

  function applyStarterTemplate(tpl: GroupStarterTemplate) {
    const resolved = resolveStarterGroupMembers(tpl, availableAgents, zh);
    setActiveTemplateId(tpl.id);
    setName(zh ? tpl.groupNameZh : tpl.groupNameEn);
    setPolicy(tpl.policy);
    setSharedInstructions(zh ? tpl.sharedInstructionsZh : tpl.sharedInstructionsEn);
    if (resolved.length > 0) {
      setMembers(resolved);
    }
    setError(null);
  }

  function addAgent(agent: AgentSummary) {
    if (members.length >= 8) {
      setError(zh ? '群聊最多支持 8 位成员' : 'Up to 8 members per group');
      return;
    }
    const baseLabel = defaultGroupMemberLabel(agent, zh);
    let label = baseLabel;
    let n = 2;
    while (members.some((m) => m.label === label)) label = `${baseLabel}${n++}`;
    setMembers((prev) => [
      ...prev,
      {
        memberKey: `gm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        agentId: agent.id,
        roleId: agent.role || 'general/researcher',
        label,
        responsibility: '',
        isCoordinator: prev.length === 0,
      },
    ]);
    setError(null);
  }

  function removeMember(idx: number) {
    setMembers((prev) => {
      const target = prev[idx];
      const next = prev.filter((_, i) => i !== idx);
      if (target?.isCoordinator && next.length > 0) {
        next[0] = { ...next[0]!, isCoordinator: true };
      }
      return next;
    });
  }

  function setCoordinator(idx: number) {
    setMembers((prev) => prev.map((m, i) => ({ ...m, isCoordinator: i === idx })));
  }

  function patchMember(idx: number, patch: Partial<DraftGroupMember>) {
    setMembers((prev) => prev.map((m, i) => (i === idx ? { ...m, ...patch } : m)));
  }

  async function submit() {
    const cleanName = name.trim();
    if (!cleanName) {
      setError(zh ? '请填写群聊名称' : 'Group name is required');
      return;
    }
    if (members.length < 2) {
      setError(zh ? '群聊至少需要选择 2 位成员（可选择日常助手或专业子 Agent）' : 'Select at least 2 members for a group chat');
      return;
    }
    const labels = new Set<string>();
    for (const m of members) {
      const l = m.label.trim();
      if (!l) {
        setError(zh ? '每位群成员都需要群内昵称（用于 @ 点名）' : 'Each member needs a display name for @mentions');
        return;
      }
      if (labels.has(l)) {
        setError(zh ? `群内昵称「${l}」重复，请区分` : `Duplicate member name: ${l}`);
        return;
      }
      labels.add(l);
    }
    setBusy(true);
    setError(null);
    try {
      const coord = members.find((m) => m.isCoordinator) ?? members[0]!;
      const res = await api.createTeam({
        name: cleanName,
        coordination_mode: 'supervisor',
        default_group_policy: policy,
        lead_agent_id: coord.agentId,
        shared_instructions: sharedInstructions.trim() || null,
        members: members.map((m) => ({
          memberId: m.memberKey,
          agentId: m.agentId,
          roleId: m.roleId,
          label: m.label.trim(),
          responsibility: m.responsibility.trim() || null,
        })),
      }) as { team?: { teamId?: string; id?: string } };
      const createdId = res.team?.teamId ?? res.team?.id ?? '';
      await onCreated(createdId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <ModalDialog
      size="lg"
      testId="create-group-modal"
      title={zh ? '创建 Agent 群聊' : 'Create Agent Group Chat'}
      subtitle={zh ? '挑选 2–8 位 Agent 组建群聊；群内支持 @点名、智能主持分派与多话题独立上下文' : 'Combine 2–8 agents into a persistent group chat with @mentions and coordinator routing'}
      error={error}
      onClose={() => { if (!busy) onClose(); }}
      footer={(
        <>
          <button type="button" class="pill-btn" disabled={busy} onClick={onClose}>{zh ? '取消' : 'Cancel'}</button>
          <button type="button" class="pill-btn primary" data-submit-create-group disabled={busy} onClick={() => void submit()}>
            {busy ? (zh ? '创建中…' : 'Creating…') : (zh ? '创建并进入群聊' : 'Create & Open Group')}
          </button>
        </>
      )}
    >
      <div class="field-stack" style={{ gap: '12px' }}>
        <div class="field-group" data-group-starter-templates>
          <span class="field-label">{zh ? '开箱场景模板（一键填入名称、策略与推荐成员，可再微调）' : 'Starter group templates (1-click preset, editable below)'}</span>
          <div class="group-picker-pool">
            {GROUP_STARTER_TEMPLATES.map((tpl) => {
              const selected = activeTemplateId === tpl.id;
              return (
                <button
                  key={tpl.id}
                  type="button"
                  class={`group-picker-chip ${selected ? 'is-added' : ''}`}
                  data-group-starter-template={tpl.id}
                  aria-pressed={selected}
                  onClick={() => applyStarterTemplate(tpl)}
                  title={zh ? tpl.summaryZh : tpl.summaryEn}
                >
                  <span aria-hidden="true">{tpl.icon}</span>
                  <span>{zh ? tpl.titleZh : tpl.titleEn}</span>
                  <span class="group-picker-tag">{zh ? '一键填入' : 'Apply'}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div class="agent-form-grid">
          <label class="field-group">
            <span class="field-label">{zh ? '群聊名称 *' : 'Group name *'}</span>
            <input
              class="field-input"
              data-create-group-name
              value={name}
              autoFocus
              placeholder={zh ? '例如：研发架构评审群、跨节点排障群' : 'e.g. Architecture Review Group'}
              onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
            />
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '默认群回应策略（未 @ 成员时）' : 'Default response policy'}</span>
            <select
              class="field-select"
              data-create-group-policy
              value={policy}
              onChange={(e) => setPolicy((e.currentTarget as HTMLSelectElement).value as GroupResponsePolicyValue)}
            >
              {(['smart_host', 'all_discuss', 'coordinator_only'] as const).map((p) => (
                <option key={p} value={p}>{groupPolicyLabel(p, zh)}</option>
              ))}
            </select>
          </label>
        </div>

        <label class="field-group">
          <span class="field-label">{zh ? '群协作说明（可选）' : 'Shared instructions (optional)'}</span>
          <input
            class="field-input"
            value={sharedInstructions}
            placeholder={zh ? '例如：优先关注安全性与边界条件，最后由调度员给出行动清单' : 'e.g. Focus on edge cases and conclude with action items'}
            onInput={(e) => setSharedInstructions((e.currentTarget as HTMLInputElement).value)}
          />
        </label>

        <div class="field-group">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
            <span class="field-label">{zh ? `添加群成员（已选 ${members.length}/8，至少 2 人）` : `Add members (${members.length}/8, min 2)`}</span>
            <input
              class="field-input"
              type="search"
              style={{ maxWidth: '220px', padding: '4px 8px', fontSize: '12px' }}
              value={agentFilter}
              placeholder={zh ? '筛选助手或子 Agent…' : 'Filter agents…'}
              onInput={(e) => setAgentFilter((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
          <div class="group-picker-pool">
            {filteredAgents.map((a) => {
              const countInGroup = members.filter((m) => m.agentId === a.id).length;
              return (
                <button
                  key={a.id}
                  type="button"
                  class={`group-picker-chip ${countInGroup > 0 ? 'is-added' : ''}`}
                  data-pick-group-agent={a.id}
                  onClick={() => addAgent(a)}
                  title={`${a.id} (${a.role})`}
                >
                  <span>{a.chat_exposure === 'assistant' ? '✦' : '⚙'} {agentDisplayName(a)}</span>
                  <span class="group-picker-tag">
                    {a.chat_exposure === 'assistant' ? (zh ? '助手' : 'Asst') : (zh ? '子代理' : 'Sub')}
                    {countInGroup > 0 ? ` ×${countInGroup}` : ' +'}
                  </span>
                </button>
              );
            })}
            {filteredAgents.length === 0 && (
              <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                {zh ? '没有匹配的可用 Agent' : 'No matching enabled agents'}
              </span>
            )}
          </div>
        </div>

        <div class="field-stack" style={{ gap: '8px' }}>
          {members.map((m, idx) => (
            <div key={m.memberKey} class="inline-card" style={{ gap: '8px', padding: '9px 11px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', cursor: 'pointer' }}>
                  <input type="radio" name="create-group-coord" checked={m.isCoordinator} onChange={() => setCoordinator(idx)} />
                  <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: groupMemberColor(m.memberKey) }} />
                  <strong>{m.isCoordinator ? (zh ? '★ 群调度员' : '★ Coordinator') : (zh ? '群成员' : 'Member')}</strong>
                  <span class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{m.agentId}</span>
                </label>
                <button type="button" class="pill-btn" style={{ color: 'var(--err)', fontSize: '11.5px' }} onClick={() => removeMember(idx)}>
                  {zh ? '移除' : 'Remove'}
                </button>
              </div>
              <div class="agent-form-grid">
                <label class="field-group">
                  <span class="field-label">{zh ? '群内昵称（@ 时使用）' : 'Display name (@mention)'}</span>
                  <input class="field-input" value={m.label} onInput={(e) => patchMember(idx, { label: (e.currentTarget as HTMLInputElement).value })} />
                </label>
                <label class="field-group">
                  <span class="field-label">{zh ? '分工职责（可选）' : 'Responsibility (optional)'}</span>
                  <input class="field-input" value={m.responsibility} placeholder={zh ? '例如：安全审查、架构建议' : 'e.g. Security review'} onInput={(e) => patchMember(idx, { responsibility: (e.currentTarget as HTMLInputElement).value })} />
                </label>
              </div>
            </div>
          ))}
        </div>
      </div>
    </ModalDialog>
  );
}
