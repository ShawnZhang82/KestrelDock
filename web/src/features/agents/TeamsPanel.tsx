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
}

export function TeamsPanel({ zh, agents, roleGroups, teams, onRefresh }: TeamsPanelProps) {
  const [teamForm, setTeamForm] = useState<{ edit: boolean; state: TeamFormState } | null>(null);
  const [arenaSelectedTeams, setArenaSelectedTeams] = useState<string[]>([]);
  const [arenaPrompt, setArenaPrompt] = useState('');
  const [arenaRubricText, setArenaRubricText] = useState('');
  const [judgeKind, setJudgeKind] = useState<'none' | 'agent' | 'role'>('none');
  const [judgeRefId, setJudgeRefId] = useState('');
  const [teamRuns, setTeamRuns] = useState<TeamRunSummary[]>([]);
  const [detailRunId, setDetailRunId] = useState<string | null>(null);
  const [runPromptFor, setRunPromptFor] = useState<{ team: TeamSummary; prompt: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);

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

  function loadRuns() {
    api.getTeamRuns().then((res) => setTeamRuns(res.runs ?? [])).catch(() => setTeamRuns([]));
  }

  useEffect(() => {
    loadRuns();
  }, [teams.length]);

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
    setTeamForm({ edit: false, state: emptyTeamFormState() });
  }

  async function handleSaveTeam() {
    if (!teamForm) return;
    const s = teamForm.state;
    const validationErr = validateTeamForm(s);
    if (validationErr) {
      setNotice({ tone: 'err', text: validationErr });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const body = buildTeamSaveBody(s);
      if (teamForm.edit) await api.updateTeam(s.teamId, body);
      else await api.createTeam(body);
      setTeamForm(null);
      setNotice({ tone: 'ok', text: zh ? `已保存团队 ${s.name}` : `Saved team ${s.name}` });
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Save team failed' });
    } finally {
      setBusy(false);
    }
  }

  async function handleRunArena() {
    if (arenaSelectedTeams.length < 2 || !arenaPrompt.trim()) return;
    setBusy(true);
    setNotice({ tone: 'accent', text: zh ? '擂台赛进行中（多团队执行与裁判评分可能需要数分钟）…' : 'Arena running (may take several minutes)…' });
    try {
      const rubric = arenaRubricText.split('\n').map((x) => x.trim()).filter(Boolean);
      const res = await api.runArena(arenaSelectedTeams, arenaPrompt.trim(), {
        ...(rubric.length ? { rubric } : {}),
        ...(judgeKind === 'agent' && judgeRefId ? { judge_agent_id: judgeRefId } : {}),
        ...(judgeKind === 'role' && judgeRefId ? { judge_role_id: judgeRefId } : {}),
      });
      setArenaPrompt('');
      setNotice({ tone: 'ok', text: zh ? '多团队擂台赛已完成一轮，可查看详情' : 'Arena run finished round' });
      loadRuns();
      onRefresh();
      if (res.teamRun?.teamRunId) setDetailRunId(res.teamRun.teamRunId);
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Arena launch failed' });
      loadRuns();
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
        <div class="inline-card field-stack" data-team-form="1">
          <div class="inline-card-head">
            <strong>{teamForm.edit ? `${zh ? '编辑团队' : 'Edit Team'} · ${teamForm.state.teamId}` : (zh ? '新建团队' : 'New Team')}</strong>
            <button type="button" class="pill-btn" onClick={() => setTeamForm(null)}>✕</button>
          </div>
          <div class="agent-form-grid">
            <label class="field-group">
              <span class="field-label">{zh ? '团队名称' : 'Team name'}</span>
              <input class="field-input" value={teamForm.state.name} onInput={(e) => setTeamForm((p) => p ? { ...p, state: { ...p.state, name: (e.currentTarget as HTMLInputElement).value } } : p)} />
            </label>
            <label class="field-group">
              <span class="field-label">{zh ? '协作模式 coordinationMode' : 'Coordination mode'}</span>
              <select class="field-select" value={teamForm.state.coordinationMode} onChange={(e) => setTeamForm((p) => p ? { ...p, state: { ...p.state, coordinationMode: (e.currentTarget as HTMLSelectElement).value as TeamFormState['coordinationMode'] } } : p)}>
                <option value="collaborative">collaborative</option>
                <option value="pipeline">pipeline</option>
                <option value="debate">debate</option>
                <option value="supervisor">supervisor</option>
              </select>
            </label>
            {!teamForm.edit && (
              <label class="field-group">
                <span class="field-label">team_id（{zh ? '可选，留空自动生成' : 'optional'}）</span>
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
              <span class="field-label">{zh ? '组长类型 lead' : 'Lead kind'}</span>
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
            <span class="field-label">{zh ? '共享纪律 sharedInstructions（可选）' : 'Shared instructions'}</span>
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
                    <input class="field-input" style={{ flex: '1 1 140px', fontSize: '12px' }} placeholder={zh ? '标签 label（可选）' : 'Label'} value={m.label} onInput={(e) => patchMember(idx, { label: (e.currentTarget as HTMLInputElement).value })} />
                    <input class="field-input" style={{ flex: '2 1 200px', fontSize: '12px' }} placeholder={zh ? '职责 responsibility（可选）' : 'Responsibility'} value={m.responsibility} onInput={(e) => patchMember(idx, { responsibility: (e.currentTarget as HTMLInputElement).value })} />
                    <input class="field-input" style={{ flex: '2 1 200px', fontSize: '12px' }} placeholder={zh ? '人格提示 personaHint（可选）' : 'personaHint'} value={m.personaHint} onInput={(e) => patchMember(idx, { personaHint: (e.currentTarget as HTMLInputElement).value })} />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
            <button type="button" class="pill-btn" onClick={() => setTeamForm(null)}>{zh ? '取消' : 'Cancel'}</button>
            <button type="button" class="pill-btn primary" disabled={busy} onClick={() => void handleSaveTeam()}>{busy ? '…' : (zh ? '保存团队' : 'Save Team')}</button>
          </div>
        </div>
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
              <button type="button" class="pill-btn" onClick={() => setTeamForm({ edit: true, state: teamSummaryToFormState(tm) })}>{zh ? '编辑' : 'Edit'}</button>
              <button type="button" class="pill-btn" onClick={() => setRunPromptFor((prev) => prev?.team.id === tm.id ? null : { team: tm, prompt: '' })}>{zh ? '运行任务' : 'Run'}</button>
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
                  if (!window.confirm(zh ? `确定删除团队 ${tm.name}？` : `Delete team ${tm.name}?`)) return;
                  try {
                    await api.deleteTeam(tm.id);
                    onRefresh();
                  } catch (err) {
                    setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Delete failed' });
                  }
                }}
              >
                {zh ? '删除' : 'Delete'}
              </button>
            </div>
            {runPromptFor?.team.id === tm.id && (
              <div style={{ display: 'flex', gap: '6px', marginTop: '6px' }}>
                <input class="field-input" style={{ fontSize: '12px' }} placeholder={zh ? '输入要团队执行的任务…' : 'Task prompt for team…'} value={runPromptFor.prompt} onInput={(e) => setRunPromptFor({ team: tm, prompt: (e.currentTarget as HTMLInputElement).value })} />
                <button
                  type="button"
                  class="pill-btn primary"
                  disabled={busy || !runPromptFor.prompt.trim()}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const res = await api.runTeam(tm.id, runPromptFor.prompt.trim());
                      setRunPromptFor(null);
                      setNotice({ tone: 'ok', text: zh ? '团队任务已执行完成' : 'Team task finished' });
                      loadRuns();
                      onRefresh();
                      if (res.teamRun?.teamRunId) setDetailRunId(res.teamRun.teamRunId);
                    } catch (err) {
                      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Run failed' });
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {busy ? '…' : (zh ? '发送' : 'Send')}
                </button>
              </div>
            )}
          </div>
        )} />
      </div>

      <div class="inline-card">
        <div class="inline-card-head">
          <strong>⚔ {zh ? '多团队擂台赛 (Compete Arena)' : 'Multi-Team Compete Arena'}</strong>
          <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
            {zh ? `已选 ${arenaSelectedTeams.length} 个团队（需 ≥ 2）` : `${arenaSelectedTeams.length} selected (min 2)`}
          </span>
        </div>
        <div class="field-stack" style={{ gap: '8px' }}>
          <textarea class="field-textarea" rows={2} value={arenaPrompt} onInput={(e) => setArenaPrompt((e.currentTarget as HTMLTextAreaElement).value)} placeholder={zh ? '输入同题竞赛目标，对比各团队方案质量…' : 'Shared challenge prompt…'} />
          <textarea class="field-textarea" rows={2} value={arenaRubricText} onInput={(e) => setArenaRubricText((e.currentTarget as HTMLTextAreaElement).value)} placeholder={zh ? '评分维度 rubric（每行一条，可选）' : 'Rubric criteria (one per line, optional)'} />
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <select class="compact-select" value={judgeKind} onChange={(e) => {
              const k = (e.currentTarget as HTMLSelectElement).value as 'none' | 'agent' | 'role';
              setJudgeKind(k);
              setJudgeRefId(k === 'none' ? '' : (optionsForKind(k as 'agent' | 'role')[0]?.id ?? ''));
            }}>
              <option value="none">{zh ? '默认裁判' : 'Default judge'}</option>
              <option value="agent">Agent {zh ? '裁判' : 'judge'}</option>
              <option value="role">Role {zh ? '裁判' : 'judge'}</option>
            </select>
            {judgeKind !== 'none' && (
              <select class="field-select" style={{ flex: 1, maxWidth: '360px' }} value={judgeRefId} onChange={(e) => setJudgeRefId((e.currentTarget as HTMLSelectElement).value)}>
                {optionsForKind(judgeKind as 'agent' | 'role', judgeRefId).map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
              </select>
            )}
            <button type="button" class="pill-btn primary" disabled={busy || arenaSelectedTeams.length < 2 || !arenaPrompt.trim()} onClick={() => void handleRunArena()}>
              {busy ? (zh ? '进行中…' : 'Running…') : `▶ ${zh ? '发起擂台对比' : 'Launch Arena'}`}
            </button>
            <button type="button" class="pill-btn" onClick={() => loadRuns()}>{zh ? '刷新运行列表' : 'Refresh runs'}</button>
          </div>
        </div>

        <PaginatedItems items={teamRuns} renderItem={(tr) => (
          <div key={tr.runId} class="inline-card" style={{ background: 'var(--bg-canvas)', marginTop: '8px' }} data-team-run-id={tr.runId}>
            <div class="inline-card-head">
              <span class="mono" style={{ fontSize: '12px' }}>{tr.runId} · {tr.status}</span>
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                {tr.winnerTeamId && <span class="status-chip ok">优胜: {tr.winnerTeamId}</span>}
                <button type="button" class="pill-btn" onClick={() => setDetailRunId(tr.runId)}>{zh ? '查看详情' : 'Details'}</button>
              </div>
            </div>
            {tr.prompt && <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>{tr.prompt}</div>}
            {tr.results && tr.results.length > 0 && (
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
                {tr.results.map((r) => (
                  <span key={r.teamId} class="status-chip">{r.teamName || r.teamId}{r.score !== undefined ? ` · ${r.score}` : ''}</span>
                ))}
              </div>
            )}
          </div>
        )} />
      </div>

      {detailRunId && (
        <ArenaRunDetailModal
          zh={zh}
          runId={detailRunId}
          onClose={() => setDetailRunId(null)}
          onChanged={() => { loadRuns(); onRefresh(); }}
        />
      )}
    </div>
  );
}
