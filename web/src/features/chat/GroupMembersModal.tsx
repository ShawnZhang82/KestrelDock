import { useEffect, useMemo, useState } from 'preact/hooks';
import { api, type AgentSummary, type FederatedAgentCardView, type FederatedPeerAgentsSummaryView, type NodeSummary, type RoleGroupSummary, type WorkerSummary } from '../../lib/api';
import { ModalDialog } from '../../components/ModalDialog';
import { defaultGroupMemberLabel } from '../../lib/domain-normalizers';
import { groupPolicyLabel, type GroupMemberView, type GroupResponsePolicyValue, type GroupTurnBudgetSetting } from './group-chat-model';

interface GroupMembersModalProps {
  zh: boolean;
  initialMembers: GroupMemberView[];
  initialPolicy: GroupResponsePolicyValue;
  initialDiscussionRounds?: number;
  initialBudget?: GroupTurnBudgetSetting | null;
  roleGroups: RoleGroupSummary[];
  agents: AgentSummary[];
  onClose: () => void;
  onSave: (
    members: GroupMemberView[],
    policy: GroupResponsePolicyValue,
    opts?: { syncToTeam?: boolean; discussionRounds?: number; budget?: GroupTurnBudgetSetting | null },
  ) => Promise<void>;
  onNotify: (tone: 'ok' | 'err' | 'accent', text: string) => void;
}

export function GroupMembersModal({ zh, initialMembers, initialPolicy, initialDiscussionRounds = 2, initialBudget = null, roleGroups, agents, onClose, onSave, onNotify }: GroupMembersModalProps) {
  const [members, setMembers] = useState<GroupMemberView[]>(() => initialMembers.map((m, i) => ({ ...m, sortOrder: i })));
  const [policy, setPolicy] = useState<GroupResponsePolicyValue>(initialPolicy);
  const [discussionRounds, setDiscussionRounds] = useState<number>(initialDiscussionRounds);
  const [maxMinutes, setMaxMinutes] = useState<string>(() => initialBudget?.maxWallClockMs ? String(Math.round(initialBudget.maxWallClockMs / 60_000)) : '20');
  const [maxTokens, setMaxTokens] = useState<string>(() => initialBudget?.maxTotalTokens ? String(initialBudget.maxTotalTokens) : '180000');
  const [earlyStop, setEarlyStop] = useState<boolean>(initialBudget?.earlyStopOnConvergence !== false);
  const [syncToTeam, setSyncToTeam] = useState(true);
  const availableAgents = useMemo(() => agents.filter((a) => a.effective_enabled !== false), [agents]);
  const [selectedAgentId, setSelectedAgentId] = useState<string>(() => availableAgents[0]?.id ?? '');
  const [workers, setWorkers] = useState<WorkerSummary[]>([]);
  const [nodeOptions, setNodeOptions] = useState<Array<{ value: string; label: string }>>([]);
  const [peerAgents, setPeerAgents] = useState<FederatedPeerAgentsSummaryView[]>([]);
  const [dirLoading, setDirLoading] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);
  const [dirTick, setDirTick] = useState(0);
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
    api.getNodes().then((res) => {
      if (!alive) return;
      const local = res.local as (NodeSummary & { node_id?: string }) | undefined;
      const localId = local?.id || local?.node_id || 'local';
      const opts: Array<{ value: string; label: string }> = [
        { value: '', label: zh ? '默认（跟随本轮或本机）' : 'Default (turn or local)' },
        { value: 'auto', label: zh ? '联邦自动选路（auto）' : 'Federation auto (auto)' },
        { value: localId, label: `${zh ? '本机' : 'Local'}（${localId}）` },
      ];
      for (const n of res.nodes ?? []) {
        const nn = n as NodeSummary & { node_id?: string };
        const id = nn.id || nn.node_id || '';
        if (!id || id === localId || nn.enabled === false) continue;
        opts.push({ value: id, label: `${nn.title && nn.title !== id ? `${nn.title}（${id}）` : id}${nn.online === false ? (zh ? ' · 离线' : ' · offline') : ''}` });
      }
      setNodeOptions(opts);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    let alive = true;
    setDirLoading(true);
    setDirError(null);
    api.getFederationAgentDirectory(dirTick > 0)
      .then((res) => { if (alive) { setPeerAgents(res.items ?? []); setDirLoading(false); } })
      .catch((err) => { if (alive) { setDirError(err instanceof Error ? err.message : String(err)); setDirLoading(false); } });
    return () => { alive = false; };
  }, [dirTick]);

  function addRemoteAgentToGroup(card: FederatedAgentCardView, nodeId: string) {
    if (card.federationExposure !== 'callable') {
      setError(zh ? `Agent '${card.agentId}' 仅允许被发现，未开启远程调用` : `Agent '${card.agentId}' is metadata-only`);
      return;
    }
    if (members.length >= 8) {
      setError(zh ? '群成员最多 8 个' : 'At most 8 members');
      return;
    }
    const baseLabel = `${card.displayName || card.agentId}@${nodeId}`.slice(0, 40);
    let label = baseLabel;
    let n = 2;
    while (members.some((m) => m.label === label)) label = `${baseLabel}${n++}`;
    const next: GroupMemberView = {
      memberKey: `gm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      agentId: null,
      remoteAgentId: card.agentId,
      nodeId,
      roleId: card.roleId,
      label,
      responsibility: card.description ? card.description.slice(0, 120) : (card.focusTags.join(' / ') || null),
      workerRef: null,
      isCoordinator: members.length === 0,
      sortOrder: members.length,
    };
    setMembers((prev) => [...prev, next]);
    setError(null);
  }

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
      remoteAgentId: null,
      roleId: a.role || 'general/researcher',
      label,
      responsibility: '',
      workerRef: null,
      nodeId: null,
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
      const parsedMins = Number.parseInt(maxMinutes, 10);
      const parsedToks = Number.parseInt(maxTokens, 10);
      const budget: GroupTurnBudgetSetting = {
        ...(Number.isFinite(parsedMins) && parsedMins >= 1 ? { maxWallClockMs: Math.min(120, parsedMins) * 60_000 } : {}),
        ...(Number.isFinite(parsedToks) && parsedToks >= 2000 ? { maxTotalTokens: Math.min(2_000_000, parsedToks) } : {}),
        earlyStopOnConvergence: earlyStop,
      };
      await onSave(members.map((m, i) => ({ ...m, sortOrder: i })), policy, { syncToTeam, discussionRounds, budget });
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
      const hasRemoteNodes = members.some((m) => Boolean(m.nodeId || m.remoteAgentId));
      await api.createTeam(body as Parameters<typeof api.createTeam>[0]);
      onNotify(
        'ok',
        hasRemoteNodes
          ? (zh
              ? `已另存为新团队模板：${templateName.trim()}（跨节点绑定仅对群聊生效，模板按本地角色/Agent 保存）`
              : `Saved team template: ${templateName.trim()} (cross-node bindings apply to group chat only; template stores local roles/agents)`)
          : (zh ? `已另存为新团队模板：${templateName.trim()}` : `Saved team template: ${templateName.trim()}`),
      );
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
      error={error}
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
        {policy === 'all_discuss' && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '12.5px' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span>{zh ? '讨论轮数' : 'Discussion rounds'}</span>
              <select
                className="compact-select"
                data-group-discussion-rounds
                value={discussionRounds}
                onChange={(e) => setDiscussionRounds(Number((e.currentTarget as HTMLSelectElement).value))}
              >
                {[1, 2, 3].map((n) => <option key={n} value={n}>{n} {zh ? '轮' : 'rounds'}</option>)}
              </select>
            </label>
            <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
              {zh ? '先讨论方案不做交付物，达成共识或满轮后按需产出交付' : 'Discuss plan first, deliver after consensus or final round'}
            </span>
          </div>
        )}
        <div class="inline-card" data-group-budget-section style={{ padding: '8px 10px', gap: '8px' }}>
          <strong style={{ fontSize: '12px' }}>{zh ? '⏱ 本轮预算与收敛早停（P52.3）' : '⏱ Turn Budget & Early-Stop (P52.3)'}</strong>
          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center', fontSize: '12px' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
              <span>{zh ? '耗时上限(分)' : 'Max min'}</span>
              <input type="number" min={1} max={120} class="field-input mono" data-group-budget-minutes style={{ width: '74px', padding: '3px 6px' }} value={maxMinutes} onInput={(e) => setMaxMinutes((e.currentTarget as HTMLInputElement).value)} />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
              <span>{zh ? 'Token 上限' : 'Max tokens'}</span>
              <input type="number" min={2000} max={2000000} step={10000} class="field-input mono" data-group-budget-tokens style={{ width: '105px', padding: '3px 6px' }} value={maxTokens} onInput={(e) => setMaxTokens((e.currentTarget as HTMLInputElement).value)} />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
              <input type="checkbox" data-group-budget-early-stop checked={earlyStop} onChange={(e) => setEarlyStop((e.currentTarget as HTMLInputElement).checked)} />
              <span>{zh ? '讨论收敛时自动早停' : 'Early-stop on convergence'}</span>
            </label>
          </div>
        </div>
        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
          {zh
            ? '提示：智能主持会在无人被点名时自动判断直接回答还是分派成员；「执行节点」可将不同成员放到不同在线节点并行协作（仅当前群会话生效，远端仍按本机角色权限与策略执行）。'
            : 'Smart host auto-routes unaddressed messages; coordinator decomposes, assigns and reviews tasks.'}
        </div>

        <details class="inline-card" data-federation-agent-directory style={{ background: 'var(--bg-canvas)', border: '1px solid var(--border-subtle)', borderRadius: '8px', padding: '10px 12px' }} open={peerAgents.some((p) => p.agents.length > 0)}>
          <summary style={{ cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
            <strong style={{ fontSize: '13px' }}>{zh ? '🌐 从在线节点拉取远端 Agent 入群' : '🌐 Pull Remote Agent from Nodes'}</strong>
            <span style={{ display: 'inline-flex', gap: '8px', alignItems: 'center' }}>
              {dirLoading && <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{zh ? '读取中…' : 'Loading…'}</span>}
              <button type="button" class="pill-btn" data-refresh-federation-agents onClick={(e) => { e.preventDefault(); setDirTick((t) => t + 1); }}>{zh ? '刷新节点目录' : 'Refresh directory'}</button>
            </span>
          </summary>
          <div class="field-stack" style={{ gap: '8px', marginTop: '8px' }}>
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
              {zh
                ? '目录来自各节点共享缓存（TTL 内秒级读取）。只有对方 Agent 设置了「允许被发现并可被远程调用」才会出现在可拉取列表中；执行时仍用对方 Agent 自己的模型与权限配置。'
                : 'Directory is served from node cache; remote execution always uses the peer Agent canonical config.'}
            </div>
            {dirError && !dirLoading && (
              <div class="status-chip err" style={{ whiteSpace: 'normal', fontSize: '12px' }}>
                {zh ? `读取联邦节点目录失败：${dirError}` : `Failed to load federation directory: ${dirError}`}
              </div>
            )}
            {peerAgents.length === 0 && !dirLoading && !dirError && (
              <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '当前未登记其他联邦节点（本机 nodes.yaml 暂无远端节点，或无可发现 Agent）。可在已配置集群的 Hub 界面操作。' : 'No peer agents available.'}</div>
            )}
            {peerAgents.map((p) => (
              <div key={p.nodeId} class="inline-card" data-peer-agent-group={p.nodeId} style={{ padding: '8px 10px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  <strong class="mono" style={{ fontSize: '12px' }}>节点 {p.nodeId}</strong>
                  <span class={`status-chip ${p.online ? 'ok' : 'warn'}`}>
                    {p.online ? (zh ? '在线' : 'online') : (zh ? '离线' : 'offline')}{p.stale ? (zh ? ' · 缓存快照' : ' · cached') : ''}{p.cacheAgeMs !== null ? ` · ${Math.round(p.cacheAgeMs / 1000)}s` : ''}
                  </span>
                </div>
                {p.agents.length === 0 && <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>{p.error ? (zh ? '目录暂不可用：' : 'Unavailable: ') + p.error.slice(0, 80) : (zh ? '无公开可发现的 Agent' : 'No discoverable agents')}</div>}
                {p.agents.map((a) => (
                  <div key={a.agentId} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '6px', borderTop: '1px solid var(--border-subtle)', paddingTop: '6px' }}>
                    <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                      <div style={{ fontSize: '12.5px' }}><strong>{a.displayName}</strong> <span class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{a.agentId}</span> <span class="status-chip accent" style={{ fontSize: '10.5px' }}>{a.federationExposure === 'callable' ? (zh ? '可调用' : 'callable') : (zh ? '仅可见' : 'view only')}</span></div>
                      <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{a.roleId}{a.model.modelId ? ` · ${a.model.modelId}` : ''}{a.focusTags.length ? ` · ${a.focusTags.join(', ')}` : ''}</div>
                    </div>
                    <button type="button" class="pill-btn" disabled={a.federationExposure !== 'callable' || members.length >= 8} data-add-remote-agent={`${p.nodeId}:${a.agentId}`} onClick={() => addRemoteAgentToGroup(a, p.nodeId)}>
                      + {zh ? '拉入群' : 'Add'}
                    </button>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </details>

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
                  {m.remoteAgentId ? (
                    <div style={{ fontSize: '12px', paddingTop: '8px' }}>
                      <span class="status-chip accent">节点 {m.nodeId || '?'}</span>{' '}
                      <span class="mono">{m.remoteAgentId}</span>{' '}
                      <button type="button" class="pill-btn" style={{ fontSize: '11px' }} onClick={() => patchMember(idx, { remoteAgentId: null })}>{zh ? '解除远端绑定' : 'Unbind'}</button>
                    </div>
                  ) : m.agentId ? (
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
                  <span class="field-label">{zh ? '执行节点（跨节点协作）' : 'Execution node (cross-node)'}</span>
                  <select class="field-select" data-member-node-select={m.memberKey} value={m.nodeId ?? ''} onChange={(e) => patchMember(idx, { nodeId: (e.currentTarget as HTMLSelectElement).value || null })}>
                    {nodeOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    {m.nodeId && !nodeOptions.some((o) => o.value === m.nodeId) && <option value={m.nodeId}>{m.nodeId}</option>}
                  </select>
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
