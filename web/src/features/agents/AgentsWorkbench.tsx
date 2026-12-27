import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  api,
  type AgentMemoryEntry,
  type AgentSummary,
  type McpServerSummary,
  type RoleGroupSummary,
  type ScheduleSummary,
  type SharedSkillSummary,
  type TeamRunSummary,
  type TeamSummary,
  type WorkflowCatalogSummary,
} from '../../lib/api';
import { getAgentActionPolicy, requestAgentDeletion } from './agent-lifecycle';
import { agentDisplayName, buildCreateTeamPayload, isAgentOptionAvailable } from '../../lib/domain-normalizers';
import type { Lang } from '../../lib/i18n';

interface AgentsWorkbenchProps {
  lang: Lang;
  agents: AgentSummary[];
  teams: TeamSummary[];
  workflows: WorkflowCatalogSummary[];
  roleGroups: RoleGroupSummary[];
  skills: SharedSkillSummary[];
  mcpServers: McpServerSummary[];
  schedules: ScheduleSummary[];
  onChatWithAgent: (agentId: string) => void;
  onRefresh: () => void;
}

type AgentsSubTab = 'agents' | 'teams' | 'schedules' | 'roles';

const CRON_PRESETS: Array<{ labelZh: string; labelEn: string; expr: string }> = [
  { labelZh: '每 15 分钟', labelEn: 'Every 15m', expr: '*/15 * * * *' },
  { labelZh: '每小时整点', labelEn: 'Hourly', expr: '0 * * * *' },
  { labelZh: '每天 09:00', labelEn: 'Daily 09:00', expr: '0 9 * * *' },
  { labelZh: '工作日 09:00', labelEn: 'Weekdays 09:00', expr: '0 9 * * 1-5' },
  { labelZh: '每周一 08:00', labelEn: 'Mon 08:00', expr: '0 8 * * 1' },
];

export function AgentsWorkbench({
  lang,
  agents,
  teams,
  workflows,
  roleGroups,
  skills,
  mcpServers,
  schedules,
  onChatWithAgent,
  onRefresh,
}: AgentsWorkbenchProps) {
  const zh = lang === 'zh';
  const [subTab, setSubTab] = useState<AgentsSubTab>('agents');
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // ---- Agent Editor State ----
  const [selectedAgentId, setSelectedAgentId] = useState<string>('');
  const [editId, setEditId] = useState('');
  const [editName, setEditName] = useState('');
  const [editChatExposure, setEditChatExposure] = useState<'assistant' | 'subagent'>('assistant');
  const [editRole, setEditRole] = useState('coding/reviewer');
  const [editSoul, setEditSoul] = useState('');
  const [editReasoning, setEditReasoning] = useState('');
  const [editTier, setEditTier] = useState('');
  const [editMemNs, setEditMemNs] = useState('');
  const [editSkills, setEditSkills] = useState<string[]>([]);
  const [editMcpServers, setEditMcpServers] = useState<string[]>([]);
  const [editAllowedWfs, setEditAllowedWfs] = useState<string[]>([]);
  const [memoryEntries, setMemoryEntries] = useState<AgentMemoryEntry[]>([]);
  const [newMemKey, setNewMemKey] = useState('');
  const [newMemKind, setNewMemKind] = useState<'semantic' | 'episodic' | 'cursor'>('semantic');
  const [newMemSummary, setNewMemSummary] = useState('');

  // ---- Teams & Arena State ----
  const [newTeamName, setNewTeamName] = useState('');
  const [newTeamMode, setNewTeamMode] = useState('collaborative');
  const [newTeamMembers, setNewTeamMembers] = useState<string[]>([]);
  const [arenaSelectedTeams, setArenaSelectedTeams] = useState<string[]>([]);
  const [arenaPrompt, setArenaPrompt] = useState('');
  const [teamRuns, setTeamRuns] = useState<TeamRunSummary[]>([]);

  // ---- Schedules State ----
  const [schedName, setSchedName] = useState('');
  const [schedTargetKind, setSchedTargetKind] = useState<'agent' | 'workflow'>('agent');
  const [schedTargetId, setSchedTargetId] = useState('');
  const [schedCron, setSchedCron] = useState('0 9 * * *');
  const [schedPrompt, setSchedPrompt] = useState('');

  const allRoles = useMemo(() => {
    const out: Array<{ id: string; desc?: string; writeAccess?: string; group: string }> = [];
    for (const g of roleGroups) {
      for (const r of g.roles ?? []) {
        const rid = r.id.includes('/') ? r.id : `${g.id}/${r.name}`;
        out.push({ id: rid, desc: r.description, writeAccess: r.write_access, group: g.id });
      }
    }
    return out;
  }, [roleGroups]);

  const activeAgent = useMemo(
    () => agents.find((a) => a.id === selectedAgentId) ?? agents[0] ?? null,
    [agents, selectedAgentId],
  );
  const activePolicy = useMemo(
    () => selectedAgentId === '__new__' || !activeAgent ? null : getAgentActionPolicy(activeAgent),
    [activeAgent, selectedAgentId],
  );
  const readOnly = activePolicy?.canEdit === false;

  function loadAgentIntoForm(ag: AgentSummary) {
    setSelectedAgentId(ag.id);
    setEditId(ag.id);
    setEditName(agentDisplayName(ag) === ag.id ? '' : agentDisplayName(ag));
    setEditChatExposure(ag.chat_exposure ?? (ag.source === 'local_registry' ? 'assistant' : 'subagent'));
    setEditRole(ag.role ?? allRoles[0]?.id ?? 'coding/reviewer');
    setEditSoul(ag.persona_overlay ?? '');
    setEditReasoning(ag.reasoning_style ?? '');
    setEditTier(ag.model_tier ?? '');
    setEditMemNs(ag.memory_namespace ?? '');
    setEditSkills(ag.skills ?? []);
    setEditMcpServers((ag.mcp_tools ?? []).map((m) => m.server));
    setEditAllowedWfs(ag.allowed_workflows ?? []);
  }

  useEffect(() => {
    if (activeAgent && editId === '') {
      loadAgentIntoForm(activeAgent);
    }
  }, [activeAgent]);

  useEffect(() => {
    const ns = editMemNs.trim();
    if (!ns) {
      setMemoryEntries([]);
      return;
    }
    let alive = true;
    api
      .getAgentMemory(ns)
      .then((res) => {
        if (alive) setMemoryEntries(res.entries ?? []);
      })
      .catch(() => {
        if (alive) setMemoryEntries([]);
      });
    return () => {
      alive = false;
    };
  }, [editMemNs]);

  useEffect(() => {
    if (subTab !== 'teams') return;
    api
      .getTeamRuns()
      .then((res) => setTeamRuns(res.runs ?? []))
      .catch(() => setTeamRuns([]));
  }, [subTab, teams.length]);

  function startNewAgent(fromRoleId?: string) {
    const baseRole = fromRoleId ?? allRoles[0]?.id ?? 'coding/reviewer';
    const slug = baseRole.replace(/[^a-z0-9]+/gi, '_').toLowerCase();
    setSelectedAgentId('__new__');
    setEditId(`custom_${slug}`);
    setEditName(`Custom ${baseRole.split('/').pop() ?? 'Agent'}`);
    setEditChatExposure('assistant');
    setEditRole(baseRole);
    setEditSoul('');
    setEditReasoning('balanced');
    setEditTier('balanced');
    setEditMemNs(`agent:custom_${slug}`);
    setEditSkills([]);
    setEditMcpServers([]);
    setEditAllowedWfs([]);
    setSubTab('agents');
  }

  async function handleSaveAgent() {
    const cleanId = editId.trim();
    if (!cleanId || activePolicy?.canSave === false) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.upsertAgent(cleanId, {
        description: editName.trim(),
        chat_exposure: editChatExposure,
        role: editRole,
        persona_overlay: editSoul.trim() || null,
        reasoning_style: editReasoning || null,
        model_tier: editTier || null,
        memory_namespace: editMemNs.trim() || null,
        skills: editSkills,
        mcp_tools: editMcpServers.length > 0 ? editMcpServers.map((s) => ({ server: s, allow: ['*'] })) : [],
        allowed_workflows: editAllowedWfs.length > 0 ? editAllowedWfs : null,
      });
      setSelectedAgentId(cleanId);
      setNotice({ tone: 'ok', text: zh ? `已保存 Agent: ${cleanId}` : `Saved Agent: ${cleanId}` });
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Save Agent failed' });
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteAgent(id: string) {
    const agent = agents.find((candidate) => candidate.id === id);
    if (!agent) return;
    setBusy(true);
    setNotice(null);
    try {
      const deleted = await requestAgentDeletion(
        agent,
        (agentId) => window.confirm(zh ? `确定永久删除 Agent「${agentId}」吗？` : `Permanently delete Agent "${agentId}"?`),
        api.deleteAgent,
      );
      if (!deleted) return;
      setEditId('');
      setSelectedAgentId('');
      setNotice({ tone: 'ok', text: zh ? `已删除 Agent: ${id}` : `Deleted Agent: ${id}` });
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Delete failed' });
    } finally {
      setBusy(false);
    }
  }

  async function handleAddMemory() {
    const ns = editMemNs.trim();
    const key = newMemKey.trim();
    if (!ns || !key) return;
    setBusy(true);
    try {
      await api.putAgentMemory(ns, key, {
        kind: newMemKind,
        value: newMemSummary.trim(),
        summary: newMemSummary.trim(),
      });
      setNewMemKey('');
      setNewMemSummary('');
      const refreshed = await api.getAgentMemory(ns);
      setMemoryEntries(refreshed.entries ?? []);
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Failed to save memory' });
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteMemory(entryKey: string) {
    const ns = editMemNs.trim();
    if (!ns) return;
    try {
      await api.deleteAgentMemory(ns, entryKey);
      setMemoryEntries((prev) => prev.filter((m) => m.entryKey !== entryKey));
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Failed to delete memory' });
    }
  }

  async function handleCreateTeam() {
    const validMembers = newTeamMembers.filter((agentId) => {
      const agent = agents.find((candidate) => candidate.id === agentId);
      return agent ? isAgentOptionAvailable(agent) : false;
    });
    if (!newTeamName.trim() || validMembers.length === 0) {
      setNotice({ tone: 'err', text: zh ? '请至少选择一个可用的 Agent' : 'Select at least one available Agent' });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      await api.createTeam(buildCreateTeamPayload(newTeamName.trim(), newTeamMode, validMembers));
      setNewTeamName('');
      setNewTeamMembers([]);
      setNotice({ tone: 'ok', text: zh ? '已创建协作团队' : 'Created team' });
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Create team failed' });
    } finally {
      setBusy(false);
    }
  }

  async function handleRunArena() {
    if (arenaSelectedTeams.length < 2 || !arenaPrompt.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.runArena(arenaSelectedTeams, arenaPrompt.trim());
      setArenaPrompt('');
      setNotice({ tone: 'ok', text: zh ? '已发起多团队擂台赛' : 'Launched Compete Arena run' });
      const refreshed = await api.getTeamRuns();
      setTeamRuns(refreshed.runs ?? []);
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Arena launch failed' });
    } finally {
      setBusy(false);
    }
  }

  async function handlePickWinner(runId: string, winnerTeamId: string) {
    setBusy(true);
    try {
      await api.pickArenaWinner(runId, winnerTeamId);
      setNotice({ tone: 'ok', text: zh ? `已采纳优胜团队：${winnerTeamId}` : `Picked winner: ${winnerTeamId}` });
      const refreshed = await api.getTeamRuns();
      setTeamRuns(refreshed.runs ?? []);
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Pick winner failed' });
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateSchedule() {
    const requestedAgent = agents.find((agent) => agent.id === schedTargetId && isAgentOptionAvailable(agent));
    const tid = schedTargetKind === 'agent'
      ? (requestedAgent?.id ?? agents.find(isAgentOptionAvailable)?.id ?? '')
      : (workflows.some((wf) => wf.workflowId === schedTargetId) ? schedTargetId : workflows[0]?.workflowId ?? '');
    if (!schedName.trim() || !tid) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.createSchedule({
        name: schedName.trim(),
        enabled: true,
        target_kind: schedTargetKind,
        target_id: tid,
        trigger_kind: 'cron',
        cron_expr: schedCron.trim() || '0 9 * * *',
        task_prompt: schedPrompt.trim() || null,
      });
      setSchedName('');
      setSchedPrompt('');
      setNotice({ tone: 'ok', text: zh ? '已创建常驻定时任务' : 'Created resident schedule' });
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Create schedule failed' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="workbench-frame">
      <div class="inline-card-head">
        <div>
          <strong style={{ fontSize: '16px' }}>{zh ? '智能体、团队与定时工作台' : 'Agents, Teams & Schedules'}</strong>
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
            {zh ? 'Role 蓝图 → 定制 Agent（Soul / Skills / MCP / Memory / Workflow）→ 多团队擂台 → 常驻定时任务' : 'Unified lifecycle: Role Blueprints → Custom Agents → Teams & Compete Arena → Resident Schedules'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
          <div class="mode-tabs" role="tablist">
            {([
              ['agents', zh ? `智能体 (${agents.length})` : `Agents (${agents.length})`],
              ['teams', zh ? `团队与擂台 (${teams.length})` : `Teams & Arena (${teams.length})`],
              ['schedules', zh ? `常驻定时 (${schedules.length})` : `Schedules (${schedules.length})`],
              ['roles', zh ? `角色蓝图 (${allRoles.length})` : `Role Blueprints (${allRoles.length})`],
            ] as const).map(([id, lbl]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={subTab === id}
                class={`mode-tab ${subTab === id ? 'active' : ''}`}
                onClick={() => setSubTab(id)}
              >
                {lbl}
              </button>
            ))}
          </div>
          <button type="button" class="pill-btn primary" onClick={() => startNewAgent()}>
            ＋ {zh ? '新建智能体' : 'New Agent'}
          </button>
        </div>
      </div>

      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}

      {/* ---- Sub-tab 1: My Agents + Full-Stack Editor ---- */}
      {subTab === 'agents' && (
        <div class="wb-split">
          <div class="inline-card">
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              {agents.map((ag) => (
                <button
                  key={ag.id}
                  type="button"
                  class={`thread-item ${selectedAgentId === ag.id ? 'active' : ''}`}
                  style={{ flexDirection: 'column', alignItems: 'flex-start', gap: '2px' }}
                  onClick={() => loadAgentIntoForm(ag)}
                >
                  <strong style={{ fontSize: '13px' }}>{agentDisplayName(ag)}</strong>
                  <span class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                    {ag.role || ag.id} · {(ag.chat_exposure === 'assistant' || (ag.source === 'local_registry' && ag.chat_exposure !== 'subagent')) ? (zh ? '日常助手' : 'chat') : (zh ? '子 Agent' : 'subagent')}{ag.effective_enabled === false ? (zh ? ' · 已禁用' : ' · disabled') : ''}
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div class="inline-card">
            <div class="inline-card-head">
              <strong>{selectedAgentId === '__new__' ? (zh ? '新建自定义 Agent' : 'New Custom Agent') : (activeAgent ? agentDisplayName(activeAgent) : editId || 'Agent')}</strong>
              <div style={{ display: 'flex', gap: '6px' }}>
                {editId && selectedAgentId !== '__new__' && activePolicy?.canChat && (
                  <button type="button" class="pill-btn" onClick={() => onChatWithAgent(editId)}>
                    💬 {zh ? '发起对话' : 'Chat'}
                  </button>
                )}
                {editId && selectedAgentId !== '__new__' && activePolicy?.canDelete && (
                  <button
                    type="button"
                    class="pill-btn"
                    style={{ color: 'var(--err)' }}
                    disabled={busy}
                    onClick={() => void handleDeleteAgent(editId)}
                  >
                    {zh ? '删除' : 'Delete'}
                  </button>
                )}
                {activePolicy?.canSave !== false && (
                  <button type="button" class="pill-btn primary" disabled={busy || !editId.trim()} onClick={() => void handleSaveAgent()}>
                    {zh ? '保存配置' : 'Save Agent'}
                  </button>
                )}
              </div>
            </div>

            {activePolicy?.reason && (
              <div class="status-chip">
                {activePolicy.reason === 'agent_disabled'
                  ? (zh ? '该 Agent 当前已禁用，无法发起对话。' : 'This Agent is disabled and cannot start a chat.')
                  : activePolicy.reason === 'subagent_only'
                    ? (zh ? '该 Agent 仅作为子 Agent 被团队、Workflow 或委派调用。' : 'This Agent is a subagent for Teams, Workflows, or delegation.')
                    : (zh ? '内建 Agent 为只读配置，可查看但不能编辑或删除。' : 'Built-in Agents are read-only and cannot be edited or deleted.')}
              </div>
            )}
            <fieldset class="field-stack" disabled={readOnly} style={{ border: 0, padding: 0, margin: 0, minInlineSize: 0 }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px' }}>
                <div class="field-group">
                  <label class="field-label">Agent ID</label>
                  <input class="field-input mono" value={editId} onInput={(e) => setEditId((e.currentTarget as HTMLInputElement).value)} />
                </div>
                <div class="field-group">
                  <label class="field-label">{zh ? '显示名称' : 'Display Name'}</label>
                  <input class="field-input" value={editName} onInput={(e) => setEditName((e.currentTarget as HTMLInputElement).value)} />
                </div>
                <div class="field-group">
                  <label class="field-label">{zh ? '日常对话类型' : 'Chat Exposure'}</label>
                  <select class="field-select" value={editChatExposure} onChange={(e) => setEditChatExposure((e.currentTarget as HTMLSelectElement).value as 'assistant' | 'subagent')}>
                    <option value="assistant">{zh ? '日常对话助手' : 'Daily Assistant'}</option>
                    <option value="subagent">{zh ? '子 Agent（团队/工作流）' : 'Subagent (Teams/Workflows)'}</option>
                  </select>
                </div>
                <div class="field-group">
                  <label class="field-label">{zh ? '底座角色 (Role)' : 'Base Role'}</label>
                  <select class="field-select" value={editRole} onChange={(e) => setEditRole((e.currentTarget as HTMLSelectElement).value)}>
                    {allRoles.map((r) => (
                      <option key={r.id} value={r.id}>{r.id}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div class="field-group">
                <label class="field-label">{zh ? '定制 Soul 覆盖指令 (persona_overlay)' : 'Custom Soul Overlay (persona_overlay)'}</label>
                <textarea
                  class="field-textarea"
                  value={editSoul}
                  onInput={(e) => setEditSoul((e.currentTarget as HTMLTextAreaElement).value)}
                  placeholder={zh ? '补充该 Agent 的专属风格、审查偏好与领域规则…' : 'Additional persona, domain rules, or review constraints…'}
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '10px' }}>
                <div class="field-group">
                  <label class="field-label">{zh ? '推理风格' : 'Reasoning Style'}</label>
                  <select class="field-select" value={editReasoning} onChange={(e) => setEditReasoning((e.currentTarget as HTMLSelectElement).value)}>
                    <option value="">(default)</option>
                    <option value="balanced">balanced</option>
                    <option value="exploratory">exploratory</option>
                    <option value="conservative">conservative</option>
                    <option value="adversarial">adversarial</option>
                  </select>
                </div>
                <div class="field-group">
                  <label class="field-label">{zh ? '模型档位' : 'Model Tier'}</label>
                  <select class="field-select" value={editTier} onChange={(e) => setEditTier((e.currentTarget as HTMLSelectElement).value)}>
                    <option value="">(default)</option>
                    <option value="fast">fast</option>
                    <option value="balanced">balanced</option>
                    <option value="deep_reasoning">deep_reasoning</option>
                  </select>
                </div>
                <div class="field-group">
                  <label class="field-label">{zh ? '记忆命名空间 (memory_namespace)' : 'Memory Namespace'}</label>
                  <input class="field-input mono" value={editMemNs} onInput={(e) => setEditMemNs((e.currentTarget as HTMLInputElement).value)} placeholder="agent:my_agent" />
                </div>
              </div>

              {skills.length > 0 && (
                <div class="field-group">
                  <label class="field-label">{zh ? '挂载共享技能 (roles/_skills/)' : 'Shared Skills'}</label>
                  <div class="arena-team-chips">
                    {skills.map((sk) => {
                      const on = editSkills.includes(sk.id);
                      return (
                        <button
                          key={sk.id}
                          type="button"
                          class={`team-chip ${on ? 'selected' : ''}`}
                          onClick={() => setEditSkills((prev) => (on ? prev.filter((x) => x !== sk.id) : [...prev, sk.id]))}
                        >
                          {on ? '✓' : '+'} {sk.id}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {mcpServers.length > 0 && (
                <div class="field-group">
                  <label class="field-label">{zh ? 'Agent 级 MCP 绑定（带预算保护）' : 'Agent-Level MCP Servers'}</label>
                  <div class="arena-team-chips">
                    {mcpServers.map((srv) => {
                      const on = editMcpServers.includes(srv.id);
                      return (
                        <button
                          key={srv.id}
                          type="button"
                          class={`team-chip ${on ? 'selected' : ''}`}
                          onClick={() => setEditMcpServers((prev) => (on ? prev.filter((x) => x !== srv.id) : [...prev, srv.id]))}
                        >
                          {on ? '✓' : '+'} {srv.name || srv.id}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {workflows.length > 0 && (
                <div class="field-group">
                  <label class="field-label">{zh ? '允许触发的工作流白名单 (allowed_workflows)' : 'Allowed Workflows'}</label>
                  <div class="arena-team-chips">
                    {workflows.map((wf) => {
                      const on = editAllowedWfs.includes(wf.workflowId);
                      return (
                        <button
                          key={wf.workflowId}
                          type="button"
                          class={`team-chip ${on ? 'selected' : ''}`}
                          onClick={() => setEditAllowedWfs((prev) => (on ? prev.filter((x) => x !== wf.workflowId) : [...prev, wf.workflowId]))}
                        >
                          {on ? '✓' : '+'} {wf.workflowId}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {editMemNs.trim() && (
                <details>
                  <summary style={{ cursor: 'pointer', fontSize: '12.5px', color: 'var(--accent)', fontWeight: 600 }}>
                    🧠 {zh ? `持久化记忆管理（${memoryEntries.length} 条）` : `Persistent Memory (${memoryEntries.length})`}
                  </summary>
                  <div class="field-stack" style={{ marginTop: '10px' }}>
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                      <input class="field-input mono" style={{ flex: '1 1 120px' }} value={newMemKey} onInput={(e) => setNewMemKey((e.currentTarget as HTMLInputElement).value)} placeholder="entry_key" />
                      <select class="compact-select" value={newMemKind} onChange={(e) => setNewMemKind((e.currentTarget as HTMLSelectElement).value as 'semantic' | 'episodic' | 'cursor')}>
                        <option value="semantic">semantic</option>
                        <option value="episodic">episodic</option>
                        <option value="cursor">cursor</option>
                      </select>
                      <input class="field-input" style={{ flex: '2 1 180px' }} value={newMemSummary} onInput={(e) => setNewMemSummary((e.currentTarget as HTMLInputElement).value)} placeholder={zh ? '记忆内容摘要…' : 'Memory summary…'} />
                      <button type="button" class="pill-btn primary" disabled={busy || !newMemKey.trim()} onClick={() => void handleAddMemory()}>
                        + {zh ? '写入' : 'Put'}
                      </button>
                    </div>
                    {memoryEntries.map((m) => (
                      <div key={m.entryKey} class="node-health-row">
                        <div style={{ minWidth: 0 }}>
                          <span class="mono" style={{ fontWeight: 600 }}>{m.entryKey}</span>
                          <span class="status-chip" style={{ marginLeft: '6px' }}>{m.kind}</span>
                          <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '2px' }}>
                            {m.summary || JSON.stringify(m.value).slice(0, 140)}
                          </div>
                        </div>
                        <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} onClick={() => void handleDeleteMemory(m.entryKey)}>✕</button>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </fieldset>
          </div>
        </div>
      )}

      {/* ---- Sub-tab 2: Teams & Side-by-Side Compete Arena ---- */}
      {subTab === 'teams' && (
        <div class="field-stack" style={{ gap: '14px' }}>
          <div class="inline-card">
            <div class="inline-card-head">
              <strong>{zh ? '创建多 Agent 协作团队' : 'Create Multi-Agent Team'}</strong>
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <input class="field-input" style={{ flex: '1 1 180px' }} value={newTeamName} onInput={(e) => setNewTeamName((e.currentTarget as HTMLInputElement).value)} placeholder={zh ? '团队名称（例如：红队审查组）' : 'Team name'} />
              <select class="compact-select" value={newTeamMode} onChange={(e) => setNewTeamMode((e.currentTarget as HTMLSelectElement).value)}>
                <option value="collaborative">collaborative</option>
                <option value="pipeline">pipeline</option>
                <option value="debate">debate</option>
                <option value="supervisor">supervisor</option>
              </select>
              <button type="button" class="pill-btn primary" disabled={busy || !newTeamName.trim() || newTeamMembers.length === 0} onClick={() => void handleCreateTeam()}>
                + {zh ? '创建团队' : 'Create'}
              </button>
            </div>
            <div class="arena-team-chips">
              {agents.map((ag) => {
                const on = newTeamMembers.includes(ag.id);
                return (
                  <button
                    key={ag.id}
                    type="button"
                    class={`team-chip ${on ? 'selected' : ''}`}
                    disabled={!isAgentOptionAvailable(ag)}
                    onClick={() => setNewTeamMembers((prev) => (on ? prev.filter((x) => x !== ag.id) : [...prev, ag.id]))}
                  >
                    {on ? '✓' : '+'} {agentDisplayName(ag)}{!isAgentOptionAvailable(ag) ? (zh ? ' · 已禁用' : ' · disabled') : ''}
                  </button>
                );
              })}
            </div>
          </div>

          <div class="grid-cards">
            {teams.map((tm) => (
              <div key={tm.id} class="entity-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                  <strong>{tm.name}</strong>
                  <span class="status-chip accent">{tm.mode}</span>
                </div>
                <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                  {(tm.members ?? []).map((m) => m.agentId).join(', ') || '—'}
                </div>
                <div style={{ display: 'flex', gap: '6px', marginTop: '4px' }}>
                  <button
                    type="button"
                    class={`team-chip ${arenaSelectedTeams.includes(tm.id) ? 'selected' : ''}`}
                    onClick={() => setArenaSelectedTeams((prev) => (prev.includes(tm.id) ? prev.filter((x) => x !== tm.id) : [...prev, tm.id]))}
                  >
                    {arenaSelectedTeams.includes(tm.id) ? '✓ Arena' : '+ Arena'}
                  </button>
                  <button
                    type="button"
                    class="pill-btn"
                    style={{ color: 'var(--err)' }}
                    onClick={async () => {
                      await api.deleteTeam(tm.id);
                      onRefresh();
                    }}
                  >
                    {zh ? '删除' : 'Delete'}
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div class="inline-card">
            <div class="inline-card-head">
              <strong>⚔ {zh ? '多团队擂台赛 (Compete Arena)' : 'Multi-Team Compete Arena'}</strong>
              <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                {zh ? `已选 ${arenaSelectedTeams.length} 个团队（需 ≥ 2）` : `${arenaSelectedTeams.length} selected (min 2)`}
              </span>
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <input
                class="field-input"
                style={{ flex: '1 1 260px' }}
                value={arenaPrompt}
                onInput={(e) => setArenaPrompt((e.currentTarget as HTMLInputElement).value)}
                placeholder={zh ? '输入同题竞赛目标，对比各团队方案质量…' : 'Enter shared challenge prompt for competing teams…'}
              />
              <button
                type="button"
                class="pill-btn primary"
                disabled={busy || arenaSelectedTeams.length < 2 || !arenaPrompt.trim()}
                onClick={() => void handleRunArena()}
              >
                ▶ {zh ? '发起擂台对比' : 'Launch Arena'}
              </button>
            </div>

            {teamRuns.slice(0, 4).map((tr) => (
              <div key={tr.runId} class="inline-card" style={{ background: 'var(--bg-canvas)' }}>
                <div class="inline-card-head">
                  <span class="mono" style={{ fontSize: '12px' }}>{tr.runId} · {tr.status}</span>
                  {tr.winnerTeamId && <span class="status-chip ok">🏆 {tr.winnerTeamId}</span>}
                </div>
                {tr.prompt && <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>{tr.prompt}</div>}
                {tr.results && tr.results.length > 0 && (
                  <div class="arena-columns">
                    {tr.results.map((r) => (
                      <div key={r.teamId} class="inline-card">
                        <div class="inline-card-head">
                          <strong>{r.teamName || r.teamId}</strong>
                          <button type="button" class="pill-btn" onClick={() => void handlePickWinner(tr.runId, r.teamId)}>
                            🏆 {zh ? '选为优胜' : 'Pick Winner'}
                          </button>
                        </div>
                        <div style={{ fontSize: '12px', whiteSpace: 'pre-wrap', color: 'var(--text-secondary)' }}>
                          {(r.summary || r.output || '').slice(0, 320)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ---- Sub-tab 3: Resident Schedules with Visual Cron Builder ---- */}
      {subTab === 'schedules' && (
        <div class="field-stack" style={{ gap: '14px' }}>
          <div class="inline-card">
            <div class="inline-card-head">
              <strong>⏰ {zh ? '新建常驻定时任务（可视化 Cron）' : 'New Resident Schedule (Visual Cron)'}</strong>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '8px' }}>
              <input class="field-input" value={schedName} onInput={(e) => setSchedName((e.currentTarget as HTMLInputElement).value)} placeholder={zh ? '任务名称（如：每日早报巡检）' : 'Schedule name'} />
              <select class="field-select" value={schedTargetKind} onChange={(e) => setSchedTargetKind((e.currentTarget as HTMLSelectElement).value as 'agent' | 'workflow')}>
                <option value="agent">Agent</option>
                <option value="workflow">Workflow</option>
              </select>
              <select class="field-select" value={schedTargetId} onChange={(e) => setSchedTargetId((e.currentTarget as HTMLSelectElement).value)}>
                {schedTargetKind === 'agent'
                  ? agents.map((agent) => (
                    <option key={agent.id} value={agent.id} disabled={!isAgentOptionAvailable(agent)}>
                      {agentDisplayName(agent)}{!isAgentOptionAvailable(agent) ? (zh ? '（已禁用）' : ' (disabled)') : ''}
                    </option>
                  ))
                  : workflows.map((wf) => <option key={wf.workflowId} value={wf.workflowId}>{wf.workflowId}</option>)}
              </select>
              <input class="field-input mono" value={schedCron} onInput={(e) => setSchedCron((e.currentTarget as HTMLInputElement).value)} placeholder="0 9 * * *" />
            </div>
            <div class="arena-team-chips">
              {CRON_PRESETS.map((p) => (
                <button
                  key={p.expr}
                  type="button"
                  class={`team-chip ${schedCron === p.expr ? 'selected' : ''}`}
                  onClick={() => setSchedCron(p.expr)}
                >
                  {zh ? p.labelZh : p.labelEn} ({p.expr})
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <input class="field-input" value={schedPrompt} onInput={(e) => setSchedPrompt((e.currentTarget as HTMLInputElement).value)} placeholder={zh ? '定时触发时发送的指令…' : 'Prompt sent on each trigger…'} />
              <button type="button" class="pill-btn primary" disabled={busy || !schedName.trim()} onClick={() => void handleCreateSchedule()}>
                + {zh ? '创建定时' : 'Create'}
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {schedules.map((sc) => (
              <div key={sc.scheduleId} class="node-health-row" style={{ padding: '12px 14px' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span class={`dot ${sc.enabled ? 'ok' : ''}`} />
                    <strong>{sc.name}</strong>
                    <span class="status-chip">{sc.targetKind}:{sc.targetId}</span>
                    <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                      {sc.cronExpr || `${sc.intervalSeconds}s`} · {sc.enabled ? (zh ? '启用' : 'enabled') : (zh ? '暂停' : 'paused')} · {zh ? '下次' : 'next'}: {sc.nextRunAt || '-'} · {zh ? '最近' : 'last'}: {sc.lastStatus || '-'}
                    </span>
                  </div>
                  {sc.taskPrompt && <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '3px' }}>{sc.taskPrompt}</div>}
                </div>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button
                    type="button"
                    class="pill-btn"
                    onClick={async () => {
                      await api.triggerSchedule(sc.scheduleId);
                      setNotice({ tone: 'ok', text: zh ? `已手动触发 ${sc.name}` : `Triggered ${sc.name}` });
                      onRefresh();
                    }}
                  >
                    ▶ {zh ? '立即执行' : 'Run Now'}
                  </button>
                  <button
                    type="button"
                    class="pill-btn"
                    onClick={async () => {
                      await api.updateSchedule(sc.scheduleId, { enabled: !sc.enabled });
                      onRefresh();
                    }}
                  >
                    {sc.enabled ? (zh ? '暂停' : 'Pause') : (zh ? '启用' : 'Enable')}
                  </button>
                  <button
                    type="button"
                    class="pill-btn"
                    style={{ color: 'var(--err)' }}
                    onClick={async () => {
                      await api.deleteSchedule(sc.scheduleId);
                      onRefresh();
                    }}
                  >
                    ✕
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ---- Sub-tab 4: Role Blueprints (18 Built-in Roles) ---- */}
      {subTab === 'roles' && (
        <div class="grid-cards">
          {allRoles.map((r) => (
            <div key={r.id} class="entity-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                <strong class="mono" style={{ fontSize: '12.5px' }}>{r.id}</strong>
                {r.writeAccess && <span class="status-chip">{r.writeAccess}</span>}
              </div>
              {r.desc && <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>{r.desc}</div>}
              <div>
                <button type="button" class="pill-btn" onClick={() => startNewAgent(r.id)}>
                  ＋ {zh ? '派生为自定义 Agent' : 'Promote to Agent'}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
