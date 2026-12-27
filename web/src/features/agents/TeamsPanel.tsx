import { useEffect, useState } from 'preact/hooks';
import {
  api,
  type AgentSummary,
  type TeamRunSummary,
  type TeamSummary,
} from '../../lib/api';
import { agentDisplayName, buildCreateTeamPayload, isAgentOptionAvailable } from '../../lib/domain-normalizers';

interface TeamsPanelProps {
  zh: boolean;
  agents: AgentSummary[];
  teams: TeamSummary[];
  onRefresh: () => void;
}

export function TeamsPanel({ zh, agents, teams, onRefresh }: TeamsPanelProps) {
  const [newTeamName, setNewTeamName] = useState('');
  const [newTeamMode, setNewTeamMode] = useState('collaborative');
  const [newTeamMembers, setNewTeamMembers] = useState<string[]>([]);
  const [arenaSelectedTeams, setArenaSelectedTeams] = useState<string[]>([]);
  const [arenaPrompt, setArenaPrompt] = useState('');
  const [teamRuns, setTeamRuns] = useState<TeamRunSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);

  useEffect(() => {
    api.getTeamRuns().then((res) => setTeamRuns(res.runs ?? [])).catch(() => setTeamRuns([]));
  }, [teams.length]);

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

  return (
    <div class="field-stack" style={{ gap: '14px' }}>
      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}
      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? '创建多 Agent 协作团队（可包含子 Agent）' : 'Create Multi-Agent Team (subagents allowed)'}</strong>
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
          <button type="button" class="pill-btn primary" disabled={busy || arenaSelectedTeams.length < 2 || !arenaPrompt.trim()} onClick={() => void handleRunArena()}>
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
  );
}
