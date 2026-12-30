import { useMemo, useState, useEffect } from 'preact/hooks';
import {
  api,
  type AgentSummary,
  type RoleGroupSummary,
  type TeamRunSummary,
  type TeamSummary,
} from '../../lib/api';
import { agentDisplayName, isAgentOptionAvailable } from '../../lib/domain-normalizers';
import { ArenaRunDetailModal } from '../../components/ArenaRunDetailModal';
import { PaginatedItems } from '../../components/PaginationBar';
import { ModalDialog } from '../../components/ModalDialog';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import {
  buildTeamSaveBody,
  emptyTeamFormState,
  teamSummaryToFormState,
  validateTeamForm,
  type TeamFormState,
  type TeamMemberDraft,
} from './team-form-model';

interface TeamsPanelProps {
  zh: boolean;
  agents: AgentSummary[];
  roleGroups: RoleGroupSummary[];
  teams: TeamSummary[];
  onRefresh: () => void;
  onChatWithTeam: (teamId: string) => void;
  onStartArena: (teamIds: string[]) => void;
  onOpenChatThread?: (threadId: string) => void;
}

export function TeamsPanel({ zh, agents, roleGroups, teams, onRefresh, onChatWithTeam, onStartArena, onOpenChatThread }: TeamsPanelProps) {
  const [teamForm, setTeamForm] = useState<{ edit: boolean; state: TeamFormState } | null>(null);
  const [arenaSelectedTeams, setArenaSelectedTeams] = useState<string[]>([]);
  const [p48LauncherMode, setP48LauncherMode] = useState<'arena' | 'interrogate' | null>(null);
  const [launcherPrompt, setLauncherPrompt] = useState('');
  const [launcherTarget, setLauncherTarget] = useState('');
  const [launcherRubricText, setLauncherRubricText] = useState('');
  const [launcherJudgeRole, setLauncherJudgeRole] = useState('coding/reviewer');
  const [launcherJudgeVendor, setLauncherJudgeVendor] = useState('');
  const [launcherBlinded, setLauncherBlinded] = useState(true);
  const [launcherSwapOrder, setLauncherSwapOrder] = useState(false);
  const [launcherGraft, setLauncherGraft] = useState(false);
  const [launcherError, setLauncherError] = useState<string | null>(null);
  const [teamRuns, setTeamRuns] = useState<TeamRunSummary[]>([]);
  const [archivedView, setArchivedView] = useState(false);
  const [detailRunId, setDetailRunId] = useState<string | null>(null);
  const [deleteRunTarget, setDeleteRunTarget] = useState<TeamRunSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDlg, setConfirmDlg] = useState<{ title: string; message: string; onConfirm: () => Promise<void> | void } | null>(null);

  const availableAgents = useMemo(() => agents.filter(isAgentOptionAvailable), [agents]);
  const roleOptions = useMemo(() => {
    const out: Array<{ id: string; description?: string }> = [];
    for (const g of roleGroups) {
      if (g.enabled === false) continue;
      for (const r of g.roles ?? []) {
        if ((r.enabled ?? true) && (r.groupEnabled ?? true)) out.push({ id: r.id, description: r.description });
      }
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }, [roleGroups]);

  function loadRuns(archived = archivedView) {
    api.getTeamRuns(archived).then((res) => setTeamRuns(res.runs ?? [])).catch(() => setTeamRuns([]));
  }

  useEffect(() => {
    loadRuns(archivedView);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [archivedView, teams.length]);

  useEffect(() => {
    const hasRunning = teamRuns.some((r) => r.status === 'running');
    if (!hasRunning) return;
    const t = window.setTimeout(() => loadRuns(), 5000);
    return () => window.clearTimeout(t);
  }, [teamRuns]);

  function optionsForKind(kind: 'agent' | 'role', currentRef?: string): Array<{ id: string; label: string }> {
    if (kind === 'agent') {
      const opts = availableAgents.map((a) => ({ id: a.id, label: `${agentDisplayName(a)} (${a.id})` }));
      if (currentRef && !opts.some((o) => o.id === currentRef)) opts.unshift({ id: currentRef, label: currentRef });
      return opts;
    }
    const opts = roleOptions.map((r) => ({ id: r.id, label: r.id }));
    if (currentRef && !opts.some((o) => o.id === currentRef)) opts.unshift({ id: currentRef, label: currentRef });
    return opts;
  }

  function openNewTeam() {
    setFormError(null);
    setNotice(null);
    setTeamForm({ edit: false, state: emptyTeamFormState() });
  }

  async function handleSaveTeam() {
    if (!teamForm) return;
    const s = teamForm.state;
    const validationErr = validateTeamForm(s);
    if (validationErr) {
      setFormError(validationErr);
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      const body = buildTeamSaveBody(s);
      if (teamForm.edit) await api.updateTeam(s.teamId, body);
      else await api.createTeam(body);
      setTeamForm(null);
      setFormError(null);
      setNotice({ tone: 'ok', text: zh ? `已保存团队 ${s.name}` : `Saved team ${s.name}` });
      onRefresh();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Save team failed');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleArchiveRun(tr: TeamRunSummary) {
    setBusy(true);
    setNotice(null);
    try {
      await api.updateTeamRunArchived(tr.runId, !archivedView);
      await loadRuns(archivedView);
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Archive failed' });
    } finally {
      setBusy(false);
    }
  }

  async function confirmDeleteRun() {
    if (!deleteRunTarget) return;
    setBusy(true);
    try {
      await api.deleteTeamRun(deleteRunTarget.runId);
      setDeleteRunTarget(null);
      if (detailRunId === deleteRunTarget.runId) setDetailRunId(null);
      await loadRuns(archivedView);
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Delete failed' });
    } finally {
      setBusy(false);
    }
  }

  async function handleLaunchP48Run() {
    if (!p48LauncherMode) return;
    const minTeams = p48LauncherMode === 'arena' ? 2 : 1;
    if (arenaSelectedTeams.length < minTeams || arenaSelectedTeams.length > 4) {
      setLauncherError(
        p48LauncherMode === 'arena'
          ? (zh ? '多队擂台需先在上方勾选 2–4 个团队' : 'Select 2–4 teams above for Arena')
          : (zh ? '实证对抗审查需先在上方勾选 1–4 个团队' : 'Select 1–4 teams above for Interrogate'),
      );
      return;
    }
    const rubric = launcherRubricText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    setBusy(true);
    setLauncherError(null);
    try {
      if (p48LauncherMode === 'arena') {
        if (!launcherPrompt.trim()) {
          setLauncherError(zh ? '请填写任务提示词' : 'Task prompt is required');
          return;
        }
        const res = await api.runArena(arenaSelectedTeams, launcherPrompt.trim(), {
          rubric,
          ...(launcherJudgeRole.trim() ? { judge_role_id: launcherJudgeRole.trim() } : {}),
          ...(launcherJudgeVendor.trim() ? { judge_vendor_hint: launcherJudgeVendor.trim() } : {}),
          blinded: launcherBlinded,
          swap_order: launcherSwapOrder,
          graft: launcherGraft,
        });
        const runId = String(res.teamRun?.teamRunId ?? res.teamRun?.['runId'] ?? '');
        setP48LauncherMode(null);
        await loadRuns(archivedView);
        if (runId) setDetailRunId(runId);
      } else {
        if (!launcherPrompt.trim() || !launcherTarget.trim()) {
          setLauncherError(zh ? '请填写目标意图（Intent）与待审查范围' : 'Intent and target scope are required');
          return;
        }
        const res = await api.runInterrogate(arenaSelectedTeams, launcherPrompt.trim(), launcherTarget.trim(), {
          rubric,
        });
        const runId = String(res.teamRun?.teamRunId ?? res.teamRun?.['runId'] ?? '');
        setP48LauncherMode(null);
        await loadRuns(archivedView);
        if (runId) setDetailRunId(runId);
      }
    } catch (err) {
      setLauncherError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function patchMember(idx: number, patch: Partial<TeamMemberDraft>) {
    setTeamForm((prev) => prev ? {
      ...prev,
      state: { ...prev.state, members: prev.state.members.map((m, i) => (i === idx ? { ...m, ...patch } : m)) },
    } : prev);
  }

  function moveMember(idx: number, delta: number) {
    setTeamForm((prev) => {
      if (!prev) return prev;
      const nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= prev.state.members.length) return prev;
      const arr = [...prev.state.members];
      const tmp = arr[idx]!;
      arr[idx] = arr[nextIdx]!;
      arr[nextIdx] = tmp;
      return { ...prev, state: { ...prev.state, members: arr } };
    });
  }

  return (
    <div class="field-stack" style={{ gap: '14px' }}>
      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}

      <div class="inline-card-head">
        <span style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>
          {zh ? `共 ${teams.length} 个团队。支持 Agent 或 Role 成员、组长、共享纪律与成员职责配置。` : `${teams.length} teams.`}
        </span>
        <button type="button" class="pill-btn primary" onClick={openNewTeam}>+ {zh ? '新建团队' : 'New Team'}</button>
      </div>

      {teamForm && (
        <ModalDialog
          size="lg"
          testId="team-form-modal"
          title={teamForm.edit ? `${zh ? '编辑团队' : 'Edit Team'} · ${teamForm.state.teamId}` : (zh ? '新建团队' : 'New Team')}
          error={formError}
          onClose={() => { setFormError(null); setTeamForm(null); }}
          footer={(
            <>
              <button type="button" class="pill-btn" onClick={() => { setFormError(null); setTeamForm(null); }}>{zh ? '取消' : 'Cancel'}</button>
              <button type="button" class="pill-btn primary" disabled={busy} onClick={() => void handleSaveTeam()}>{busy ? '…' : (zh ? '保存团队' : 'Save Team')}</button>
            </>
          )}
        >
          <div class="field-stack" data-team-form="1">
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">{zh ? '团队名称' : 'Team name'}</span>
              <input class="field-input" value={teamForm.state.name} onInput={(e) => setTeamForm((p) => p ? { ...p, state: { ...p.state, name: (e.currentTarget as HTMLInputElement).value } } : p)} />
            </label>
            <label class="field-group">
              <span class="field-label">{zh ? '协作模式' : 'Coordination mode'}</span>
              <select class="field-select" value={teamForm.state.coordinationMode} onChange={(e) => setTeamForm((p) => p ? { ...p, state: { ...p.state, coordinationMode: (e.currentTarget as HTMLSelectElement).value as TeamFormState['coordinationMode'] } } : p)}>
                <option value="collaborative">collaborative</option>
                <option value="pipeline">pipeline</option>
                <option value="debate">debate</option>
                <option value="supervisor">supervisor</option>
              </select>
            </label>
            {!teamForm.edit && (
              <label class="field-group">
                <span class="field-label">{zh ? '团队 ID（可选，留空自动生成）' : 'Team ID (optional)'}</span>
                <input class="field-input mono" placeholder="team_my_custom_id" value={teamForm.state.teamId} onInput={(e) => setTeamForm((p) => p ? { ...p, state: { ...p.state, teamId: (e.currentTarget as HTMLInputElement).value } } : p)} />
              </label>
            )}
          </div>
          <label class="field-group">
            <span class="field-label">{zh ? '描述' : 'Description'}</span>
            <input class="field-input" value={teamForm.state.description} onInput={(e) => setTeamForm((p) => p ? { ...p, state: { ...p.state, description: (e.currentTarget as HTMLInputElement).value } } : p)} />
          </label>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">{zh ? '组长类型' : 'Lead kind'}</span>
              <select class="field-select" value={teamForm.state.leadKind} onChange={(e) => {
                const k = (e.currentTarget as HTMLSelectElement).value as TeamFormState['leadKind'];
                const opts = k === 'none' ? [] : optionsForKind(k);
                setTeamForm((p) => p ? { ...p, state: { ...p.state, leadKind: k, leadRefId: k === 'none' ? '' : (opts[0]?.id ?? '') } } : p);
              }}>
                <option value="none">{zh ? '无指定组长' : 'None'}</option>
                <option value="agent">Agent</option>
                <option value="role">Role</option>
              </select>
            </label>
            {teamForm.state.leadKind !== 'none' && (
              <label class="field-group">
                <span class="field-label">{zh ? '组长目标' : 'Lead target'}</span>
                <select class="field-select" value={teamForm.state.leadRefId} onChange={(e) => setTeamForm((p) => p ? { ...p, state: { ...p.state, leadRefId: (e.currentTarget as HTMLSelectElement).value } } : p)}>
                  {optionsForKind(teamForm.state.leadKind as 'agent' | 'role', teamForm.state.leadRefId).map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                </select>
              </label>
            )}
          </div>
          <label class="field-group">
            <span class="field-label">{zh ? '共享规则（可选）' : 'Shared rules'}</span>
            <textarea class="field-textarea" rows={2} value={teamForm.state.sharedInstructions} onInput={(e) => setTeamForm((p) => p ? { ...p, state: { ...p.state, sharedInstructions: (e.currentTarget as HTMLTextAreaElement).value } } : p)} />
          </label>

          <div class="field-group">
            <div class="inline-card-head">
              <span class="field-label">{zh ? `成员列表（${teamForm.state.members.length}）` : `Members (${teamForm.state.members.length})`}</span>
              <div style={{ display: 'flex', gap: '6px' }}>
                <button type="button" class="pill-btn" onClick={() => setTeamForm((p) => p ? { ...p, state: { ...p.state, members: [...p.state.members, { kind: 'agent', refId: optionsForKind('agent')[0]?.id ?? '', label: '', responsibility: '', personaHint: '' }] } } : p)}>+ Agent {zh ? '成员' : 'member'}</button>
                <button type="button" class="pill-btn" onClick={() => setTeamForm((p) => p ? { ...p, state: { ...p.state, members: [...p.state.members, { kind: 'role', refId: optionsForKind('role')[0]?.id ?? '', label: '', responsibility: '', personaHint: '' }] } } : p)}>+ Role {zh ? '成员' : 'member'}</button>
              </div>
            </div>
            <div class="field-stack" style={{ gap: '8px' }}>
              {teamForm.state.members.map((m, idx) => (
                <div key={idx} class="inline-card" data-team-member-idx={idx} style={{ padding: '8px 10px' }}>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                    <select class="compact-select" value={m.kind} onChange={(e) => {
                      const k = (e.currentTarget as HTMLSelectElement).value as 'agent' | 'role';
                      patchMember(idx, { kind: k, refId: optionsForKind(k)[0]?.id ?? '' });
                    }}>
                      <option value="agent">Agent</option>
                      <option value="role">Role</option>
                    </select>
                    <select class="field-select" style={{ flex: '1 1 220px' }} value={m.refId} onChange={(e) => patchMember(idx, { refId: (e.currentTarget as HTMLSelectElement).value })}>
                      {optionsForKind(m.kind, m.refId).map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                    </select>
                    <button type="button" class="pill-btn" disabled={idx === 0} onClick={() => moveMember(idx, -1)}>↑</button>
                    <button type="button" class="pill-btn" disabled={idx === teamForm.state.members.length - 1} onClick={() => moveMember(idx, 1)}>↓</button>
                    <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} onClick={() => setTeamForm((p) => p ? { ...p, state: { ...p.state, members: p.state.members.filter((_, i) => i !== idx) } } : p)}>✕</button>
                  </div>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '6px' }}>
                    <input class="field-input" style={{ flex: '1 1 140px', fontSize: '12px' }} placeholder={zh ? '成员昵称（可选）' : 'Label'} value={m.label} onInput={(e) => patchMember(idx, { label: (e.currentTarget as HTMLInputElement).value })} />
                    <input class="field-input" style={{ flex: '2 1 200px', fontSize: '12px' }} placeholder={zh ? '分工职责（可选）' : 'Responsibility'} value={m.responsibility} onInput={(e) => patchMember(idx, { responsibility: (e.currentTarget as HTMLInputElement).value })} />
                    <input class="field-input" style={{ flex: '2 1 200px', fontSize: '12px' }} placeholder={zh ? '人设补充（可选）' : 'personaHint'} value={m.personaHint} onInput={(e) => patchMember(idx, { personaHint: (e.currentTarget as HTMLInputElement).value })} />
                  </div>
                </div>
              ))}
            </div>
          </div>

          </div>
        </ModalDialog>
      )}

      <div class="grid-cards">
        <PaginatedItems items={teams} renderItem={(tm) => (
          <div key={tm.id} class="entity-card" data-team-id={tm.id}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
              <strong>{tm.name}</strong>
              <span class="status-chip accent">{tm.mode}</span>
            </div>
            {tm.description && <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{tm.description}</div>}
            {(tm.leadAgentId || tm.leadRoleId) && (
              <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{zh ? '组长：' : 'Lead: '}{tm.leadAgentId || tm.leadRoleId}</div>
            )}
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
              {(tm.members ?? []).map((m) => m.label || m.agentId || m.roleId || m.role).filter(Boolean).join(', ') || '—'}
            </div>
            <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap', marginTop: '4px' }}>
              <button type="button" class="pill-btn primary" data-team-chat-open={tm.id} onClick={() => onChatWithTeam(tm.id)}>{zh ? '在对话页对话' : 'Chat in Chat Page'}</button>
              <button type="button" class="pill-btn" onClick={() => { setFormError(null); setNotice(null); setTeamForm({ edit: true, state: teamSummaryToFormState(tm) }); }}>{zh ? '编辑' : 'Edit'}</button>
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
                onClick={() => {
                  setConfirmDlg({
                    title: zh ? '删除团队' : 'Delete team',
                    message: zh ? `确定删除团队「${tm.name}」？已有对话记录不会受影响。` : `Delete team ${tm.name}? Existing conversations are kept.`,
                    onConfirm: async () => {
                      try {
                        await api.deleteTeam(tm.id);
                        onRefresh();
                      } catch (err) {
                        setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Delete failed' });
                      }
                    },
                  });
                }}
              >
                {zh ? '删除' : 'Delete'}
              </button>
            </div>
          </div>
        )} />
      </div>

      <div class="inline-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
        <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
          {zh ? '团队对话统一在对话页进行，不在配置页发起。可在上方勾选团队后一键前往对话页的「多队擂台」模式。' : 'Team conversations are started in the Chat page.'}
        </div>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          <button type="button" class="pill-btn primary" data-arena-go-chat onClick={() => onStartArena(arenaSelectedTeams)}>
            {zh ? `在对话页发起擂台${arenaSelectedTeams.length > 0 ? `（已选 ${arenaSelectedTeams.length} 队）` : ''}` : 'Start Arena in Chat'}
          </button>
          <button
            type="button"
            class="pill-btn"
            data-open-p48-arena
            onClick={() => { setLauncherError(null); setP48LauncherMode('arena'); }}
          >
            {zh ? '⚖️ 脱盲擂台 / Graft' : '⚖️ Blinded Arena / Graft'}
          </button>
          <button
            type="button"
            class="pill-btn"
            data-open-p48-interrogate
            onClick={() => { setLauncherError(null); setP48LauncherMode('interrogate'); }}
          >
            {zh ? '🛡️ 实证对抗审查' : '🛡️ Interrogate'}
          </button>
          {arenaSelectedTeams.length > 0 && (
            <button type="button" class="pill-btn" onClick={() => setArenaSelectedTeams([])}>{zh ? '清空已选团队' : 'Clear selected'}</button>
          )}
        </div>
      </div>

      <div class="inline-card" data-team-runs-card>
        <div class="inline-card-head" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <strong>{zh ? '团队对话明细（运行记录）' : 'Team conversation details'}</strong>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
            <button type="button" class={`pill-btn ${!archivedView ? 'primary' : ''}`} data-team-runs-view="active" onClick={() => setArchivedView(false)}>{zh ? '未归档' : 'Active'}</button>
            <button type="button" class={`pill-btn ${archivedView ? 'primary' : ''}`} data-team-runs-view="archived" onClick={() => setArchivedView(true)}>{zh ? '已归档' : 'Archived'}</button>
            <button type="button" class="pill-btn" onClick={() => loadRuns(archivedView)}>{zh ? '刷新' : 'Refresh'}</button>
          </div>
        </div>
        {teamRuns.length === 0 && (
          <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '8px' }}>
            {archivedView ? (zh ? '暂无已归档的团队运行明细' : 'No archived runs') : (zh ? '暂无团队运行明细；去对话页发起团队协作后会在这里同步记录。' : 'No team runs yet')}
          </div>
        )}
        <PaginatedItems items={teamRuns} resetKey={archivedView ? 'archived' : 'active'} renderItem={(tr) => (
          <div key={tr.runId} class="inline-card" style={{ background: 'var(--bg-canvas)', marginTop: '8px' }} data-team-run-id={tr.runId}>
            <div class="inline-card-head" style={{ flexWrap: 'wrap', gap: '6px' }}>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                <span class="mono" style={{ fontSize: '11.5px' }}>{tr.runId}</span>
                <span class={`status-chip ${tr.status === 'succeeded' ? 'ok' : tr.status === 'failed' ? 'err' : 'accent'}`}>{tr.status}</span>
                <span class="status-chip">
                  {tr.mode === 'arena'
                    ? (zh ? '多队擂台' : 'Arena')
                    : tr.mode === 'interrogate'
                      ? (zh ? '实证对抗' : 'Interrogate')
                      : (zh ? '团队协作' : 'Team')}
                </span>
              </div>
              <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{tr.createdAt ? new Date(tr.createdAt).toLocaleString(zh ? 'zh-CN' : 'en-US') : ''}</span>
            </div>
            {tr.prompt && <div style={{ fontSize: '12.5px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{tr.prompt.slice(0, 240)}{tr.prompt.length > 240 ? '…' : ''}</div>}
            {tr.results && tr.results.length > 0 && (
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
                {tr.results.map((r) => <span key={r.teamId} class="status-chip">{r.teamName || r.teamId}{r.score !== undefined ? ` · ${r.score}` : ''}</span>)}
              </div>
            )}
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '6px' }}>
              <button type="button" class="pill-btn" data-team-run-detail={tr.runId} onClick={() => setDetailRunId(tr.runId)}>{zh ? '查看详情' : 'Details'}</button>
              {tr.threadId && onOpenChatThread && (
                <button type="button" class="pill-btn" data-team-run-open-chat={tr.runId} onClick={() => onOpenChatThread(tr.threadId!)}>{zh ? '去对话页查看会话' : 'Open chat thread'}</button>
              )}
              <button type="button" class="pill-btn" data-team-run-archive={tr.runId} disabled={busy} onClick={() => void handleToggleArchiveRun(tr)}>
                {archivedView ? (zh ? '恢复归档' : 'Unarchive') : (zh ? '归档' : 'Archive')}
              </button>
              <button
                type="button"
                class="pill-btn"
                data-team-run-delete={tr.runId}
                disabled={busy || tr.status === 'running'}
                title={tr.status === 'running' ? (zh ? '运行中的团队任务不可删除' : 'Running team task cannot be deleted') : undefined}
                style={{ color: 'var(--err)' }}
                onClick={() => setDeleteRunTarget(tr)}
              >
                {zh ? '删除' : 'Delete'}
              </button>
            </div>
          </div>
        )} />
      </div>

      {deleteRunTarget && (
        <ModalDialog
          size="sm"
          testId="team-run-delete-modal"
          title={zh ? '删除团队运行明细？' : 'Delete team run record?'}
          onClose={() => { if (!busy) setDeleteRunTarget(null); }}
          footer={(
            <>
              <button type="button" class="pill-btn" disabled={busy} onClick={() => setDeleteRunTarget(null)}>{zh ? '取消' : 'Cancel'}</button>
              <button type="button" class="pill-btn primary" data-confirm-delete-team-run disabled={busy} onClick={() => void confirmDeleteRun()}>
                {busy ? '…' : (zh ? '确认删除' : 'Confirm delete')}
              </button>
            </>
          )}
        >
          <div style={{ fontSize: '13px', whiteSpace: 'normal' }}>
            {zh
              ? `将删除运行明细记录 ${deleteRunTarget.runId}（不影响团队本身配置）。若它关联了对话会话，需同时清理会话请在对话页左侧会话菜单中删除该会话。`
              : `This deletes run record ${deleteRunTarget.runId}. Associated chat threads are managed from the Chat page.`}
          </div>
        </ModalDialog>
      )}

      {confirmDlg && (
        <ConfirmDialog
          title={confirmDlg.title}
          message={confirmDlg.message}
          confirmText={zh ? '确认删除' : 'Confirm'}
          cancelText={zh ? '取消' : 'Cancel'}
          onConfirm={confirmDlg.onConfirm}
          onCancel={() => setConfirmDlg(null)}
        />
      )}

      {p48LauncherMode && (
        <ModalDialog
          size="lg"
          testId="p48-arena-interrogate-modal"
          title={
            p48LauncherMode === 'arena'
              ? (zh ? '⚖️ 脱盲跨厂商擂台 / Pick+Graft（P48）' : '⚖️ Blinded Arena & Pick+Graft')
              : (zh ? '🛡️ 实证对抗审查（Interrogate · P48）' : '🛡️ Adversarial Interrogate Review')
          }
          error={launcherError}
          onClose={() => { if (!busy) setP48LauncherMode(null); }}
          footer={(
            <>
              <button type="button" class="pill-btn" disabled={busy} onClick={() => setP48LauncherMode(null)}>{zh ? '取消' : 'Cancel'}</button>
              <button type="button" class="pill-btn primary" data-submit-p48-run disabled={busy} onClick={() => void handleLaunchP48Run()}>
                {busy
                  ? (zh ? '执行中…' : 'Running…')
                  : p48LauncherMode === 'arena'
                    ? (zh ? '发起脱盲擂台' : 'Run Blinded Arena')
                    : (zh ? '发起实证对抗审查' : 'Run Interrogate')}
              </button>
            </>
          )}
        >
          <div class="field-stack" style={{ gap: '10px' }}>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
              <span class="field-label">{zh ? '已选团队：' : 'Selected teams:'}</span>
              {arenaSelectedTeams.length === 0 ? (
                <span class="status-chip warn">{zh ? '请先在团队卡片上点击「+ Arena」勾选团队' : 'Select teams on the cards above first'}</span>
              ) : (
                arenaSelectedTeams.map((tid) => <span key={tid} class="status-chip accent mono">{tid}</span>)
              )}
            </div>
            <label class="field-group">
              <span class="field-label">
                {p48LauncherMode === 'arena'
                  ? (zh ? '竞赛任务目标（Prompt）' : 'Arena Task Prompt')
                  : (zh ? '预期意图（Stated Intent）' : 'Stated Intent')}
              </span>
              <textarea
                class="field-textarea"
                rows={3}
                value={launcherPrompt}
                placeholder={p48LauncherMode === 'arena' ? (zh ? '描述需要多队并行竞优的任务…' : 'Describe the task for competing teams…') : (zh ? '说明本次改动或设计必须满足的行为意图…' : 'State the behavior this change must preserve…')}
                onInput={(e) => setLauncherPrompt((e.currentTarget as HTMLTextAreaElement).value)}
              />
            </label>
            {p48LauncherMode === 'interrogate' && (
              <label class="field-group">
                <span class="field-label">{zh ? '待审查范围 / Diff / 目标说明' : 'Target Scope / Diff Description'}</span>
                <textarea
                  class="field-textarea"
                  rows={3}
                  value={launcherTarget}
                  placeholder={zh ? '例如：分支 diff 涉及 workflow-coordinator.ts 取消与审批状态机…' : 'Describe target files, diff, or design to stress-test…'}
                  onInput={(e) => setLauncherTarget((e.currentTarget as HTMLTextAreaElement).value)}
                />
              </label>
            )}
            <label class="field-group">
              <span class="field-label">{zh ? '评分 / 审查维度（每行一条，可选）' : 'Rubric / Focus Areas (one per line, optional)'}</span>
              <textarea
                class="field-textarea"
                rows={2}
                value={launcherRubricText}
                placeholder={zh ? '正确性与边界安全\n实现简洁度与可维护性' : 'Correctness & edge cases\nSimplicity & maintainability'}
                onInput={(e) => setLauncherRubricText((e.currentTarget as HTMLTextAreaElement).value)}
              />
            </label>
            {p48LauncherMode === 'arena' && (
              <>
                <div class="agent-form-grid">
                  <label class="field-group">
                    <span class="field-label">{zh ? '裁判角色（可选）' : 'Judge Role (optional)'}</span>
                    <input class="field-input mono" value={launcherJudgeRole} onInput={(e) => setLauncherJudgeRole((e.currentTarget as HTMLInputElement).value)} />
                  </label>
                  <label class="field-group">
                    <span class="field-label">{zh ? '裁判模型厂商提示（用于跨厂商校验）' : 'Judge Vendor Hint (cross-vendor check)'}</span>
                    <input class="field-input mono" placeholder="e.g. gemini-4-neon / gpt-5 / deepseek" value={launcherJudgeVendor} onInput={(e) => setLauncherJudgeVendor((e.currentTarget as HTMLInputElement).value)} />
                  </label>
                </div>
                <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', fontSize: '12.5px' }}>
                  <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                    <input type="checkbox" checked={launcherBlinded} onChange={(e) => setLauncherBlinded((e.currentTarget as HTMLInputElement).checked)} />
                    <span>{zh ? '匿名脱盲裁判（隐藏队名与耗时）' : 'Blinded judge (hide identities)'}</span>
                  </label>
                  <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                    <input type="checkbox" checked={launcherSwapOrder} onChange={(e) => setLauncherSwapOrder((e.currentTarget as HTMLInputElement).checked)} />
                    <span>{zh ? 'A/B 换序双判（防位置偏置）' : 'Swap-order pass (position bias check)'}</span>
                  </label>
                  <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                    <input type="checkbox" checked={launcherGraft} onChange={(e) => setLauncherGraft((e.currentTarget as HTMLInputElement).checked)} />
                    <span>{zh ? '启用 Pick + Graft 择优嫁接' : 'Enable Pick + Graft synthesis'}</span>
                  </label>
                </div>
              </>
            )}
          </div>
        </ModalDialog>
      )}

      {detailRunId && (
        <ArenaRunDetailModal
          zh={zh}
          runId={detailRunId}
          onClose={() => setDetailRunId(null)}
          onChanged={() => { loadRuns(archivedView); onRefresh(); }}
          {...(onOpenChatThread ? { onOpenThread: (tid: string) => { setDetailRunId(null); onOpenChatThread(tid); } } : {})}
        />
      )}
    </div>
  );
}
