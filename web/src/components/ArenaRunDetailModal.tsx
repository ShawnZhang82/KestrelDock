import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, type TeamRunSummary } from '../lib/api';
import { JsonViewer } from './JsonViewer';
import { ModalDialog } from './ModalDialog';
import { confirmAction, showToast } from './GlobalFeedbackHost';

interface ArenaRunDetailModalProps {
  zh: boolean;
  runId: string;
  onClose: () => void;
  onChanged?: () => void;
  onOpenThread?: (threadId: string) => void;
}

export function ArenaRunDetailModal({ zh, runId, onClose, onChanged, onOpenThread }: ArenaRunDetailModalProps) {
  const [run, setRun] = useState<TeamRunSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pickNote, setPickNote] = useState('');
  const [busy, setBusy] = useState(false);
  const reqSeqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.getTeamRun(runId);
      if (seq !== reqSeqRef.current) return;
      setRun(res.teamRun);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [runId]);

  useEffect(() => {
    setRun(null);
    void load();
    return () => { reqSeqRef.current += 1; };
  }, [load]);

  async function pickWinner(winnerTeamId: string) {
    if (!(await confirmAction({
      title: zh ? '确认优胜团队' : 'Pick winner',
      message: zh ? `确定将 ${winnerTeamId} 设为本次优胜团队？` : `Pick ${winnerTeamId} as winner?`,
      confirmText: zh ? '确认' : 'Confirm',
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setBusy(true);
    setError(null);
    try {
      await api.pickArenaWinner(runId, winnerTeamId, pickNote);
      showToast('ok', zh ? `已选定优胜团队：${winnerTeamId}` : `Selected winner: ${winnerTeamId}`);
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function toggleArchive() {
    if (!run) return;
    const nextArchived = !run.archived;
    setBusy(true);
    setError(null);
    try {
      await api.updateTeamRunArchived(runId, nextArchived);
      showToast('ok', nextArchived ? (zh ? '已归档运行记录' : 'Run archived') : (zh ? '已取消归档' : 'Run unarchived'));
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function removeRun() {
    if (!(await confirmAction({
      title: zh ? '删除团队运行记录' : 'Delete team run',
      message: zh ? '确认删除此条团队运行明细记录？此操作不可恢复。' : 'Delete this team run record permanently? This cannot be undone.',
      confirmText: zh ? '确认删除' : 'Delete',
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteTeamRun(runId);
      showToast('ok', zh ? '已删除团队运行记录' : 'Deleted team run');
      onChanged?.();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const scores = run?.judgeVerdict?.scoresByTeamId ?? {};

  return (
    <ModalDialog
      size="xl"
      testId="arena-run-detail-modal"
      title={`${zh ? '团队 / 擂台运行详情' : 'Team / Arena Run'} · ${runId}`}
      error={error}
      onClose={onClose}
      headerRight={(
        <>
          {run && <button type="button" class="pill-btn" disabled={busy} onClick={() => void toggleArchive()}>{run.archived ? (zh ? '取消归档' : 'Unarchive') : (zh ? '归档' : 'Archive')}</button>}
          {run && <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} disabled={busy || run.status === 'running'} onClick={() => void removeRun()}>{zh ? '删除' : 'Delete'}</button>}
          {run?.threadId && onOpenThread && <button type="button" class="pill-btn" onClick={() => onOpenThread(run.threadId!)}>{zh ? '查看所属会话' : 'Open thread'}</button>}
          <button type="button" class="pill-btn" onClick={() => void load()}>{zh ? '刷新' : 'Refresh'}</button>
        </>
      )}
    >
      <div data-team-run-detail={runId}>
        {loading && <div style={{ marginTop: '10px', color: 'var(--text-muted)' }}>{zh ? '加载中…' : 'Loading…'}</div>}
        {run && !loading && (
          <div class="field-stack" style={{ marginTop: '10px' }}>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
              <span class={`status-chip ${run.status === 'succeeded' ? 'ok' : run.status === 'running' ? 'accent' : run.status === 'failed' ? 'err' : 'warn'}`}>{run.status}</span>
              <span class="status-chip">
                {run.mode === 'arena'
                  ? (zh ? 'Arena 擂台' : 'Arena')
                  : run.mode === 'interrogate'
                    ? (zh ? 'Interrogate 实证对抗' : 'Interrogate')
                    : (zh ? '团队任务' : 'Team')}
              </span>
              {run.judgeVerdict?.blinded && <span class="status-chip accent">{zh ? '已脱盲' : 'Blinded'}</span>}
              {run.judgeVerdict?.crossVendorStatus === 'verified' && (
                <span class="status-chip ok">{zh ? `跨厂商裁判 ✓ (${run.judgeVerdict.judgeVendor || 'verified'})` : `Cross-vendor ✓ (${run.judgeVerdict.judgeVendor || 'verified'})`}</span>
              )}
              {run.judgeVerdict?.crossVendorStatus === 'same_vendor_warning' && (
                <span class="status-chip warn">{zh ? `同厂商裁判提醒 (${run.judgeVerdict.judgeVendor || ''})` : `Same-vendor judge (${run.judgeVerdict.judgeVendor || ''})`}</span>
              )}
              {run.judgeVerdict?.swapOrderChecked && (
                <span class={`status-chip ${run.judgeVerdict.positionBiasDetected ? 'warn' : 'ok'}`}>
                  {run.judgeVerdict.positionBiasDetected
                    ? (zh ? 'A/B 换序检测到位置偏置 ⚠' : 'Position bias detected ⚠')
                    : (zh ? 'A/B 换序一致 ✓' : 'Swap-order consistent ✓')}
                </span>
              )}
              {run.winnerTeamId && <span class="status-chip ok">{zh ? `优胜: ${run.winnerTeamId}` : `Winner: ${run.winnerTeamId}`}</span>}
              {run.createdAt && <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{run.createdAt}</span>}
            </div>
            {run.prompt && <div style={{ whiteSpace: 'pre-wrap', fontSize: '12.5px' }}><strong>Prompt: </strong>{run.prompt}</div>}
            {run.rubric && run.rubric.length > 0 && (
              <div style={{ fontSize: '12px' }}>
                <strong>{zh ? '评分维度 (rubric):' : 'Rubric:'}</strong>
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
                {run.judgeVerdict.graftSummary && (
                  <div class="inline-card" data-arena-graft-summary style={{ marginTop: '8px', borderColor: 'var(--accent)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                      <strong>{zh ? '🧬 Pick + Graft 融合方案' : '🧬 Pick + Graft Synthesized Solution'}</strong>
                      {run.judgeVerdict.graftedFromTeamIds && run.judgeVerdict.graftedFromTeamIds.length > 0 && (
                        <span class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                          {zh ? '融合来源：' : 'Grafted from: '}{run.judgeVerdict.graftedFromTeamIds.join(', ')}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: '12px', whiteSpace: 'pre-wrap', marginTop: '4px' }}>{run.judgeVerdict.graftSummary}</div>
                  </div>
                )}
              </div>
            )}
            {run.judgeVerdict?.interrogateReport && (
              <div class="inline-card" data-interrogate-report style={{ background: 'var(--bg-canvas)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                  <strong>{zh ? '🛡️ 实证对抗审查报告（Interrogate）' : '🛡️ Adversarial Interrogate Report'}</strong>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                    <span class={`status-chip ${run.judgeVerdict.interrogateReport.totalVerifiedFindings > 0 ? 'err' : 'ok'}`}>
                      {zh
                        ? `已实证缺陷 ${run.judgeVerdict.interrogateReport.totalVerifiedFindings}`
                        : `Verified findings: ${run.judgeVerdict.interrogateReport.totalVerifiedFindings}`}
                    </span>
                    <span class="status-chip">
                      {zh
                        ? `已过滤无证据项 ${run.judgeVerdict.interrogateReport.totalDroppedFindings}`
                        : `Dropped unverified: ${run.judgeVerdict.interrogateReport.totalDroppedFindings}`}
                    </span>
                  </div>
                </div>
                {run.judgeVerdict.interrogateReport.verifiedFindings.length === 0 ? (
                  <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '6px' }}>
                    {zh ? '无通过运行实证检验的缺陷。' : 'No verified findings survived evidence filtering.'}
                  </div>
                ) : (
                  <div class="field-stack" style={{ gap: '8px', marginTop: '8px' }}>
                    {run.judgeVerdict.interrogateReport.verifiedFindings.map((f, idx) => (
                      <div key={idx} class="inline-card" style={{ padding: '8px 10px' }}>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                          <span class={`status-chip ${f.severity === 'critical' || f.severity === 'high' ? 'err' : 'warn'}`}>{f.severity}</span>
                          <strong>{f.title}</strong>
                          {f.location && <span class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{f.location}</span>}
                          <span class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>by {f.reportedBy.join(', ')}</span>
                        </div>
                        <div style={{ fontSize: '12px', marginTop: '4px' }}>
                          <div><strong>{zh ? '复现命令：' : 'Command: '}</strong><code class="mono">{f.command}</code></div>
                          <div style={{ marginTop: '2px' }}><strong>{zh ? '实测输出：' : 'Observed: '}</strong><span class="mono">{f.observedOutput}</span></div>
                          <div style={{ marginTop: '2px' }}><strong>{zh ? '预期行为：' : 'Expected: '}</strong>{f.expectedBehavior}</div>
                          {f.rootCause && <div style={{ marginTop: '2px', color: 'var(--text-secondary)' }}><strong>{zh ? '根因：' : 'Root cause: '}</strong>{f.rootCause}</div>}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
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
                      <JsonViewer value={r.finalOutput} zh={zh} maxHeight={220} />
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
    </ModalDialog>
  );
}
