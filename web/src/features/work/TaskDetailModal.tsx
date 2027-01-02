import { useEffect, useState } from 'preact/hooks';
import { api, artifactDownloadUrl, type TaskSummary, type TaskTraceTimelineView } from '../../lib/api';
import { ColoredDiff } from '../../components/InspectorDrawer';
import { confirmAction } from '../../components/GlobalFeedbackHost';
import {
  buildTaskApproveRejectBody,
  extractTaskDiffPreview,
  isTaskCancellable,
} from './work-models';
import { formatTaskTokenBreakdown } from '../../lib/token-cost';
import { JsonViewer, JsonTextViewer } from '../../components/JsonViewer';

type DetailTab = 'overview' | 'diff' | 'events' | 'log' | 'artifacts';

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown, fallback = '—'): string {
  return typeof v === 'string' && v ? v : v !== undefined && v !== null && typeof v !== 'object' ? String(v) : fallback;
}

function numOrDash(v: unknown): string {
  return typeof v === 'number' && Number.isFinite(v) ? String(Math.round(v)) : '—';
}


export function TaskDetailModal({ zh, runId, onClose, onSelectRun, onRefreshList }: {
  zh: boolean;
  runId: string;
  onClose: () => void;
  onSelectRun: (runId: string) => void;
  onRefreshList: () => void;
}) {
  const [task, setTask] = useState<TaskSummary | null>(null);
  const [events, setEvents] = useState<Array<Record<string, unknown>>>([]);
  const [liveEvents, setLiveEvents] = useState<Array<Record<string, unknown>>>([]);
  const [liveLog, setLiveLog] = useState('');
  const [diffRes, setDiffRes] = useState<Record<string, unknown> | null>(null);
  const [logText, setLogText] = useState('');
  const [logError, setLogError] = useState(false);
  const [serverTimeline, setServerTimeline] = useState<TaskTraceTimelineView | null>(null);
  const [artifactPreview, setArtifactPreview] = useState<{ name: string; text: string } | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>('overview');
  const [note, setNote] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function loadDetail() {
    setError(null);
    const [d, df] = await Promise.allSettled([api.getTaskDetail(runId), api.getTaskDiff(runId)]);
    if (d.status === 'fulfilled') {
      setTask(d.value.task ?? null);
      setEvents(d.value.events ?? []);
    } else {
      setError(d.reason instanceof Error ? d.reason.message : String(d.reason));
    }
    if (df.status === 'fulfilled') setDiffRes(df.value as Record<string, unknown>);
    else setDiffRes(null);
  }

  useEffect(() => {
    setDetailTab('overview');
    setTask(null);
    setLiveEvents([]);
    setLiveLog('');
    setServerTimeline(null);
    setArtifactPreview(null);
    setNotice(null);
    void loadDetail();
  }, [runId]);

  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource(`/api/tasks/${encodeURIComponent(runId)}/stream`);
    es.addEventListener('task_event', (ev: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(ev.data) as Record<string, unknown>;
        setLiveEvents((prev) => [...prev, { ts: parsed['ts'] ?? new Date().toISOString(), eventType: parsed['event'] ?? parsed['eventType'] ?? 'event', payload: parsed }].slice(-200));
      } catch {
        setLiveEvents((prev) => [...prev, { ts: new Date().toISOString(), eventType: 'event', payload: ev.data }].slice(-200));
      }
    });
    es.addEventListener('worker_log', (ev: MessageEvent<string>) => {
      let line = ev.data;
      try {
        const p = JSON.parse(ev.data) as Record<string, unknown>;
        line = String(p['line'] ?? p['text'] ?? ev.data);
      } catch { /* raw line */ }
      setLiveLog((prev) => (prev + line + '\n').slice(-120000));
    });
    return () => es.close();
  }, [runId]);

  useEffect(() => {
    let alive = true;
    if (detailTab === 'log') {
      setLogError(false);
      api.getTaskArtifactText(runId, 'worker.log', 65536)
        .then((res) => { if (alive) setLogText(res.content ?? res.text ?? ''); })
        .catch(() => { if (alive) setLogError(true); });
    } else if (detailTab === 'events') {
      api.getTaskTimeline(runId)
        .then((res) => { if (alive && res.timeline) setServerTimeline(res.timeline); })
        .catch(() => {});
    }
    return () => { alive = false; };
  }, [runId, detailTab]);

  async function doCancel() {
    if (!(await confirmAction({
      title: zh ? '取消任务' : 'Cancel task',
      message: zh ? `确认取消任务 ${runId}？` : `Cancel task ${runId}?`,
      confirmText: zh ? '确认取消' : 'Cancel task',
      cancelText: zh ? '返回' : 'Back',
    }))) return;
    setBusyKey('cancel');
    try {
      await api.cancelTask(runId);
      await loadDetail();
      onRefreshList();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function doReview() {
    setBusyKey('review');
    try {
      const res = await api.requestTaskReview(runId);
      setNotice(`已创建审查任务: ${res.review_task?.run_id ?? '已提交'}`);
      await loadDetail();
      onRefreshList();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function doDecision(kind: 'approve' | 'reject') {
    if (!(await confirmAction({
      title: kind === 'approve' ? (zh ? '批准并合并补丁' : 'Approve & merge patch') : (zh ? '拒绝补丁' : 'Reject patch'),
      message: kind === 'approve'
        ? (zh ? `确认批准并合并补丁 ${runId}？` : `Approve and merge patch for ${runId}?`)
        : (zh ? `确认拒绝并丢弃补丁 ${runId}？` : `Reject and discard patch for ${runId}?`),
      confirmText: kind === 'approve' ? (zh ? '批准合并' : 'Approve') : (zh ? '拒绝丢弃' : 'Reject'),
      cancelText: zh ? '取消' : 'Cancel',
    }))) return;
    setBusyKey(kind);
    try {
      const body = buildTaskApproveRejectBody(note, kind);
      if (kind === 'approve') await api.approveTask(runId, body.note);
      else await api.rejectTask(runId, body.note);
      setNotice(kind === 'approve' ? '已批准合并' : '已拒绝补丁');
      await loadDetail();
      onRefreshList();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  const t: TaskSummary = task ?? { run_id: runId, role: '', status: '' };
  const metrics = rec(t.metrics);
  const audit = rec(t.audit);
  const worker = rec(t.worker);
  const allEvents = [...events, ...liveEvents];
  const routeEv = [...allEvents].reverse().find((e) => e['eventType'] === 'route_worker_selected');
  const routePayload = rec(routeEv?.['payload']);
  const workerRef = str(routePayload['workerRef'] ?? worker['workerRef'] ?? audit['resolvedWorkerRef'], '—');
  const selectionReason = str(routePayload['selectionReason'] ?? worker['selectionReason'] ?? audit['workerSelectionReason'], '');
  const candidates = Array.isArray(routePayload['candidates']) ? (routePayload['candidates'] as unknown[]).slice(0, 5) : [];
  const diff = diffRes ? extractTaskDiffPreview(diffRes) : { approvalStatus: t.approval_status || '', changedFiles: [], patchText: '', reviewRunId: null };
  const approvalStatus = diff.approvalStatus || t.approval_status || '';
  const status = t.status || '';
  const baseModelId = str(audit['baseModelId'], 'none/deterministic');
  const tokenCost = formatTaskTokenBreakdown(metrics, baseModelId === 'none/deterministic' ? null : baseModelId, zh);
  const kvPairs: Array<[string, string]> = [
    ['status', status || '—'],
    ['role', t.role || '—'],
    ['fulfillment', t.fulfillment || '—'],
    ['execution_mode', t.execution_mode || 'primary'],
    ['selected worker', selectionReason ? `${workerRef} (${selectionReason})` : workerRef],
    ['fallback_plan_id', t.fallback_plan_id || '-'],
    ['metrics.totalMs', numOrDash(metrics['totalMs'])],
    ['metrics.modelCalls', numOrDash(metrics['modelCalls'])],
    ...(tokenCost.tokenSummary ? ([['metrics.tokens', tokenCost.tokenSummary] as [string, string]]) : []),
    ...(tokenCost.costSummary ? ([['estimatedCost', tokenCost.costSummary] as [string, string]]) : []),
    ['cacheHitRatio', typeof metrics['cacheHitRatio'] === 'number' ? `${(metrics['cacheHitRatio'] * 100).toFixed(1)}%` : '—'],
    ['sandboxType', str(audit['sandboxType'], '—')],
    ['baseModelId', baseModelId],
    ['l1PrefixHash', str(audit['l1PrefixHash'], '').slice(0, 16) || '—'],
    ...(t.degradation_reason ? ([['degradation_reason', String(t.degradation_reason)] as [string, string]]) : []),
  ];

  return (
    <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="kdk-modal-card" data-task-detail-modal={runId} style={{ maxWidth: '1000px', width: '95vw', maxHeight: '90vh', overflowY: 'auto', background: 'var(--bg-surface)' }}>
        <div class="inline-card-head">
          <div>
            <strong class="mono">{t.role || 'Task'} — {runId}</strong>
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>
              status={status || '…'} · {t.created_at || ''} · 节点 {t.node_id || 'local'}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            {status && isTaskCancellable(status) && (
              <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} data-cancel-task disabled={busyKey !== null} onClick={() => void doCancel()}>
                {busyKey === 'cancel' ? '取消中…' : '取消任务'}
              </button>
            )}
            <button type="button" class="pill-btn" data-close-task-detail onClick={onClose}>✕</button>
          </div>
        </div>

        {error && <div class="status-chip err" style={{ display: 'block', marginTop: '10px' }}>{error}</div>}
        {notice && <div class="status-chip ok" style={{ display: 'block', marginTop: '10px' }}>{notice}</div>}

        <div class="mode-tabs" role="tablist" style={{ marginTop: '12px', flexWrap: 'wrap' }}>
          {([
            ['overview', zh ? '概览与结果' : 'Overview & Result'],
            ['diff', zh ? '差异与审批' : 'Diff & Approval'],
            ['events', zh ? '事件' : 'Events'],
            ['log', zh ? 'Worker 日志' : 'Worker Log'],
            ['artifacts', zh ? '产物' : 'Artifacts'],
          ] as const).map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={detailTab === id} class={`mode-tab ${detailTab === id ? 'active' : ''}`} onClick={() => setDetailTab(id)}>{label}</button>
          ))}
        </div>

        <div style={{ marginTop: '12px' }}>
          {detailTab === 'overview' && (
            <div class="field-stack" style={{ gap: '10px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '8px' }}>
                {kvPairs.map(([k, v]) => (
                  <div key={k} class="inline-card" style={{ padding: '8px 10px' }}>
                    <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{k}</div>
                    <div class="mono" style={{ fontSize: '12px', overflowWrap: 'anywhere' }}>{v}</div>
                  </div>
                ))}
              </div>
              {candidates.length > 0 && (
                <div class="inline-card">
                  <strong style={{ fontSize: '12.5px' }}>路由候选 (前 5 个)</strong>
                  <div class="field-stack" style={{ marginTop: '6px', gap: '4px' }}>
                    {candidates.map((c, i) => {
                      const cr = rec(c);
                      const codes = Array.isArray(cr['reasonCodes']) ? cr['reasonCodes'].join(', ') : '';
                      return (
                        <div key={i} style={{ display: 'flex', gap: '8px', fontSize: '12px', flexWrap: 'wrap', alignItems: 'center' }}>
                          <span class="mono">{str(cr['nodeId'])}</span>
                          <span class={`status-chip ${cr['eligible'] ? 'ok' : 'warn'}`}>{cr['eligible'] ? 'eligible' : 'ineligible'}</span>
                          {codes && <span>{codes}</span>}
                          {cr['evidenceState'] !== undefined && <span class="status-chip">{str(cr['evidenceState'])}</span>}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
              <div class="inline-card"><strong style={{ fontSize: '12px' }}>Error</strong><JsonViewer value={t.error ?? null} zh={zh} /></div>
              <div class="inline-card"><strong style={{ fontSize: '12px' }}>Result</strong><JsonViewer value={t.result ?? null} zh={zh} /></div>
              <div class="inline-card"><strong style={{ fontSize: '12px' }}>Audit</strong><JsonViewer value={audit} zh={zh} /></div>
            </div>
          )}

          {detailTab === 'diff' && (
            <div class="field-stack" style={{ gap: '10px' }} data-task-diff-tab>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                <span class={`status-chip ${approvalStatus === 'approved' ? 'ok' : approvalStatus === 'rejected' ? 'err' : 'warn'}`}>{approvalStatus || 'no approval required'}</span>
                {diff.changedFiles.map((f) => <span key={f} class="status-chip mono">{f}</span>)}
                {diff.reviewRunId && (
                  <button type="button" class="pill-btn" onClick={() => onSelectRun(diff.reviewRunId!)}>打开审查任务 ({diff.reviewRunId})</button>
                )}
              </div>
              {approvalStatus === 'pending_approval' && (
                <div class="inline-card">
                  <label class="field-group">
                    <span class="field-label">审批备注 note（可选，留空用默认说明）</span>
                    <textarea class="field-textarea" rows={2} value={note} onInput={(e) => setNote((e.currentTarget as HTMLTextAreaElement).value)} />
                  </label>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px' }}>
                    <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void doReview()}>运行 Reviewer 检查</button>
                    <button type="button" class="pill-btn primary" disabled={busyKey !== null} onClick={() => void doDecision('approve')}>批准合并 (Approve)</button>
                    <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} disabled={busyKey !== null} onClick={() => void doDecision('reject')}>拒绝补丁 (Reject)</button>
                  </div>
                </div>
              )}
              <ColoredDiff text={diff.patchText || '(Empty diff)'} />
            </div>
          )}

          {detailTab === 'events' && (
            <div class="field-stack" style={{ gap: '8px', maxHeight: '60vh', overflowY: 'auto' }} data-task-events-tab>
              {allEvents.length > 1 && (() => {
                const pts = allEvents
                  .map((e) => ({ tsMs: Date.parse(str(e['ts'], '')), type: str(e['eventType'], 'event') }))
                  .filter((p) => Number.isFinite(p.tsMs))
                  .sort((a, b) => a.tsMs - b.tsMs);
                if (pts.length < 2) return null;
                const minTs = pts[0]!.tsMs;
                const maxTs = Math.max(minTs + 1, pts[pts.length - 1]!.tsMs);
                const totalSpanMs = maxTs - minTs;
                const barColor = (tp: string) => {
                  const l = tp.toLowerCase();
                  if (l.includes('mcp')) return '#a855f7';
                  if (l.includes('tool')) return '#3b82f6';
                  if (l.includes('think') || l.includes('llm') || l.includes('model')) return '#10b981';
                  return 'var(--accent)';
                };
                return (
                  <div class="inline-card" data-task-trace-timeline style={{ padding: '8px 10px', gap: '4px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11.5px', color: 'var(--text-secondary)' }}>
                      <strong>{zh ? '⏱ 执行时间线（Trace Timeline）' : '⏱ Trace Timeline'}</strong>
                      <span class="mono">{Math.round(serverTimeline?.totalMs ?? totalSpanMs)} ms · {pts.length} {zh ? '事件' : 'events'}</span>
                    </div>
                    {serverTimeline && (
                      <div data-task-timeline-categories style={{ display: 'flex', gap: '5px', flexWrap: 'wrap', marginTop: '4px' }}>
                        {(['llm', 'tool', 'mcp', 'remote', 'queue', 'other'] as const)
                          .filter((k) => (serverTimeline.byCategoryMs[k] ?? 0) > 0)
                          .map((k) => (
                            <span key={k} class="status-chip mono" style={{ fontSize: '10.5px' }}>
                              {k}: {serverTimeline.byCategoryMs[k]}ms
                            </span>
                          ))}
                      </div>
                    )}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', marginTop: '4px' }}>
                      {pts.slice(0, 24).map((p, idx) => {
                        const nextTs = idx + 1 < pts.length ? pts[idx + 1]!.tsMs : maxTs;
                        const dur = Math.max(1, nextTs - p.tsMs);
                        const leftPct = Math.min(99, Math.max(0, ((p.tsMs - minTs) / totalSpanMs) * 100));
                        const widthPct = Math.max(1.5, Math.min(100 - leftPct, (dur / totalSpanMs) * 100));
                        return (
                          <div key={idx} style={{ display: 'grid', gridTemplateColumns: '140px 1fr 56px', gap: '6px', alignItems: 'center', fontSize: '11px' }}>
                            <span class="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--text-secondary)' }} title={p.type}>{p.type}</span>
                            <div style={{ position: 'relative', height: '8px', background: 'var(--bg-canvas)', borderRadius: '4px', overflow: 'hidden' }}>
                              <div style={{ position: 'absolute', left: `${leftPct}%`, width: `${widthPct}%`, top: 0, bottom: 0, background: barColor(p.type), borderRadius: '4px' }} />
                            </div>
                            <span class="mono" style={{ textAlign: 'right', color: 'var(--text-muted)' }}>{dur}ms</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}
              {allEvents.length === 0 && <div style={{ color: 'var(--text-muted)', fontSize: '12px' }}>暂无事件记录</div>}
              {allEvents.map((e, i) => (
                <div key={i} style={{ fontSize: '12px', padding: '4px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div class="mono" style={{ fontSize: '11px', color: 'var(--text-secondary)', marginBottom: '2px' }}>
                    {str(e['ts'], '')} [{str(e['eventType'], 'event')}]
                  </div>
                  <JsonViewer value={e['payload'] ?? {}} zh={zh} compact defaultDepth={0} maxHeight={200} />
                </div>
              ))}
            </div>
          )}

          {detailTab === 'log' && (
            <div class="field-stack" style={{ gap: '8px' }}>
              {!logText && !liveLog ? (
                <pre class="mono" data-worker-log-pre style={{ whiteSpace: 'pre-wrap', fontSize: '11.5px' }}>{logError ? '暂无该任务的 Worker 日志' : '加载中…'}</pre>
              ) : (
                <>
                  {logText && (
                    <div>
                      <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginBottom: '4px' }}>日志快照（文件起始最多前 64 KB）</div>
                      <pre class="mono" data-worker-log-pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '11.5px', background: 'var(--bg-canvas)', padding: '10px', borderRadius: '6px', maxHeight: '36vh', overflowY: 'auto' }}>{logText}</pre>
                    </div>
                  )}
                  {liveLog && (
                    <div>
                      <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginBottom: '4px' }}>实时追加输出（本次连接后流式到达，不与上方快照拼接以免遗漏/重复行）</div>
                      <pre class="mono" data-worker-log-live style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '11.5px', background: 'var(--bg-canvas)', padding: '10px', borderRadius: '6px', maxHeight: '28vh', overflowY: 'auto' }}>{liveLog}</pre>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {detailTab === 'artifacts' && (
            <div class="field-stack" style={{ gap: '8px' }}>
              {(t.artifacts ?? []).length === 0 && <div style={{ color: 'var(--text-muted)', fontSize: '12px' }}>该任务暂无产物文件</div>}
              {(t.artifacts ?? []).map((a) => {
                const isImg = /\.(png|jpe?g|webp|gif)$/i.test(a.name);
                return (
                  <div key={a.name} class="inline-card" style={{ gap: '6px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                      <span class="mono" style={{ fontSize: '12px' }}>{a.name}{typeof a.sizeBytes === 'number' ? ` (${a.sizeBytes}B)` : ''}</span>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        {!isImg && (
                          <button
                            type="button"
                            class="pill-btn"
                            onClick={() => {
                              api.getTaskArtifactText(runId, a.name, 65536)
                                .then((r) => setArtifactPreview({ name: a.name, text: r.content ?? r.text ?? '' }))
                                .catch((err) => setArtifactPreview({ name: a.name, text: String(err) }));
                            }}
                          >
                            预览文本
                          </button>
                        )}
                        <a class="pill-btn" href={artifactDownloadUrl(runId, a.name)} download={a.name}>下载</a>
                      </div>
                    </div>
                    {isImg && <img src={artifactDownloadUrl(runId, a.name, true)} alt={a.name} style={{ maxWidth: '100%', borderRadius: '6px' }} />}
                    {artifactPreview && artifactPreview.name === a.name && (
                      <JsonTextViewer text={artifactPreview.text} zh={zh} maxHeight={240} />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
