import { useCallback, useEffect, useState } from 'preact/hooks';
import { api, type TeamRunSummary } from '../lib/api';

interface ArenaRunDetailModalProps {
  zh: boolean;
  runId: string;
  onClose: () => void;
  onChanged?: () => void;
}

export function ArenaRunDetailModal({ zh, runId, onClose, onChanged }: ArenaRunDetailModalProps) {
  const [run, setRun] = useState<TeamRunSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pickNote, setPickNote] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await api.getTeamRun(runId);
      setRun(res.teamRun);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [runId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function pickWinner(winnerTeamId: string) {
    if (!window.confirm(zh ? `确定将 ${winnerTeamId} 设为本次优胜团队？` : `Pick ${winnerTeamId} as winner?`)) return;
    setBusy(true);
    setError(null);
    try {
      await api.pickArenaWinner(runId, winnerTeamId, pickNote);
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const scores = run?.judgeVerdict?.scoresByTeamId ?? {};

  return (
    <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="kdk-modal-card" data-team-run-detail={runId} style={{ maxWidth: '980px', width: '96vw', maxHeight: '90vh', overflowY: 'auto' }}>
        <div class="inline-card-head">
          <strong class="mono">{zh ? '团队 / 擂台运行详情' : 'Team / Arena Run'} · {runId}</strong>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button type="button" class="pill-btn" onClick={() => void load()}>{zh ? '刷新' : 'Refresh'}</button>
            <button type="button" class="pill-btn" onClick={onClose}>✕</button>
          </div>
        </div>
        {loading && <div style={{ marginTop: '10px', color: 'var(--text-muted)' }}>{zh ? '加载中…' : 'Loading…'}</div>}
        {error && <div class="status-chip" style={{ color: 'var(--err)', margin: '8px 0' }}>{error}</div>}
        {run && !loading && (
          <div class="field-stack" style={{ marginTop: '10px' }}>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
              <span class={`status-chip ${run.status === 'succeeded' ? 'ok' : run.status === 'running' ? 'accent' : run.status === 'failed' ? 'err' : 'warn'}`}>{run.status}</span>
              <span class="status-chip">{run.mode === 'arena' ? 'Arena 擂台' : '团队任务'}</span>
              {run.winnerTeamId && <span class="status-chip ok">优胜: {run.winnerTeamId}</span>}
              {run.createdAt && <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{run.createdAt}</span>}
            </div>
            {run.prompt && <div style={{ whiteSpace: 'pre-wrap', fontSize: '12.5px' }}><strong>Prompt: </strong>{run.prompt}</div>}
            {run.rubric && run.rubric.length > 0 && (
              <div style={{ fontSize: '12px' }}>
                <strong>评分维度 (rubric):</strong>
                <ul style={{ margin: '4px 0 0 18px' }}>{run.rubric.map((r, i) => <li key={i}>{r}</li>)}</ul>
              </div>
            )}
            {run.judgeVerdict && (
              <div class="inline-card" style={{ background: 'var(--bg-canvas)' }}>
                <strong>{zh ? '裁判评语 / Verdict' : 'Judge verdict'}</strong>
                <div style={{ fontSize: '12px', marginTop: '4px' }}>
                  {zh ? '裁判优胜：' : 'Winner: '}{run.judgeVerdict.winnerTeamName || run.judgeVerdict.winnerTeamId || '—'}
                  {run.judgeVerdict.judgedBy ? ` · by ${run.judgeVerdict.judgedBy}` : ''}
                </div>
                {Object.keys(scores).length > 0 && (
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '4px' }}>
                    {Object.entries(scores).map(([tid, sc]) => (
                      <span key={tid} class="status-chip mono">{tid}: {sc}</span>
                    ))}
                  </div>
                )}
                {run.judgeVerdict.rationale && <div style={{ fontSize: '12px', whiteSpace: 'pre-wrap', marginTop: '6px' }}>{run.judgeVerdict.rationale}</div>}
              </div>
            )}
            {run.humanWinnerTeamId && (
              <div class="status-chip ok">
                {zh ? `人工选定优胜：${run.humanWinnerTeamId}` : `Human winner: ${run.humanWinnerTeamId}`}{run.humanWinnerNote ? ` — ${run.humanWinnerNote}` : ''}
              </div>
            )}
            <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              <input class="field-input" style={{ flex: 1 }} placeholder={zh ? '人工选优胜备注（可选）' : 'Optional note for picking winner'} value={pickNote} onInput={(e) => setPickNote((e.currentTarget as HTMLInputElement).value)} />
            </div>
            <div class="arena-columns" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))' }}>
              {(run.results ?? []).map((r) => (
                <div key={r.teamId} class="inline-card" data-outcome-team={r.teamId}>
                  <div class="inline-card-head">
                    <strong>{r.teamName || r.teamId}</strong>
                    <span class="status-chip accent">{r.score !== undefined ? `得分 ${r.score}` : (r.status || '-')}</span>
                  </div>
                  <div style={{ fontSize: '12px', whiteSpace: 'pre-wrap', color: 'var(--text-secondary)', maxHeight: '260px', overflowY: 'auto' }}>
                    {r.summary || (zh ? '（暂无摘要）' : '(no summary yet)')}
                  </div>
                  {r.memberResults && r.memberResults.length > 0 && (
                    <details style={{ marginTop: '6px' }}>
                      <summary style={{ cursor: 'pointer', fontSize: '12px' }}>{zh ? `成员执行轨迹 (${r.memberResults.length})` : `Member traces (${r.memberResults.length})`}</summary>
                      <div class="field-stack" style={{ gap: '6px', marginTop: '6px' }}>
                        {r.memberResults.map((m, i) => (
                          <div key={`${m.memberId}_${i}`} class="inline-card" style={{ padding: '6px 8px' }}>
                            <div style={{ fontSize: '11.5px' }}>
                              <strong>{m.label || m.memberId}</strong> · <span class="mono">{m.agentId || m.roleId || ''}</span> · {m.status ?? ''}{typeof m.durationMs === 'number' ? ` · ${m.durationMs}ms` : ''}
                            </div>
                            {m.summary && <div style={{ fontSize: '11.5px', whiteSpace: 'pre-wrap', marginTop: '3px' }}>{m.summary.slice(0, 800)}</div>}
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                  {r.finalOutput && (
                    <details style={{ marginTop: '6px' }}>
                      <summary style={{ cursor: 'pointer', fontSize: '12px' }}>{zh ? '原始输出 JSON' : 'Raw output JSON'}</summary>
                      <pre class="mono" style={{ fontSize: '11px', whiteSpace: 'pre-wrap', maxHeight: '200px', overflowY: 'auto' }}>{JSON.stringify(r.finalOutput, null, 2)}</pre>
                    </details>
                  )}
                  <div style={{ marginTop: '8px' }}>
                    <button type="button" class="pill-btn primary" disabled={busy} onClick={() => void pickWinner(r.teamId)}>
                      🏆 {zh ? '选为优胜' : 'Pick Winner'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
