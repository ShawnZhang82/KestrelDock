import { useEffect, useRef, useState } from 'preact/hooks';
import { confirmAction } from '../../components/GlobalFeedbackHost';
import {
  api,
  parseArtifactUri,
  type WorkflowArtifactRecord,
  type WorkflowRunSummary,
} from '../../lib/api';
import type { ArtifactPreviewTarget } from '../chat/InlineCards';
import { JsonField } from './JsonTextField';
import { WorkflowDag } from './WorkflowDag';
import { buildStageApprovalPayload, extractStageStatusMap, stageEntries } from './workflow-model';
import { ApprovalAuditBanner } from './ApprovalAuditBanner';
import { JsonViewer } from '../../components/JsonViewer';

export function StageApprovalForm({
  runId,
  stageId,
  redoCandidates,
  zh,
  onDone,
}: {
  runId: string;
  stageId: string;
  redoCandidates: string[];
  zh: boolean;
  onDone: () => void | Promise<void>;
}) {
  const [ctx, setCtx] = useState<Record<string, unknown> | null>(null);
  const [ctxError, setCtxError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [decText, setDecText] = useState('');
  const [inText, setInText] = useState('');
  const [redo, setRedo] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api.getWorkflowApprovalContext(runId, stageId)
      .then((res) => {
        if (!alive) return;
        if (res.approval && typeof res.approval === 'object') setCtx(res.approval);
      })
      .catch((err) => {
        if (alive) setCtxError(err instanceof Error ? err.message : String(err));
      });
    return () => { alive = false; };
  }, [runId, stageId]);

  async function submit(status: 'approved' | 'rejected') {
    const built = buildStageApprovalPayload({
      status,
      note,
      decisionsText: decText,
      inputOverridesText: inText,
      redoStages: redo,
    });
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.approveWorkflowStage(runId, stageId, built.status, built.note, {
        ...(built.redoStages ? { redoStages: built.redoStages } : {}),
        ...(built.inputOverrides ? { inputOverrides: built.inputOverrides } : {}),
        ...(built.decisions ? { decisions: built.decisions } : {}),
      });
      await onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const summaryText = ctx
    ? (typeof ctx['summary'] === 'string' ? ctx['summary'] : typeof ctx['description'] === 'string' ? ctx['description'] : null)
    : null;
  const attentionFlags = Array.isArray(ctx?.['attentionFlags'])
    ? (ctx['attentionFlags'] as import('../../lib/api').DecisionTrailAttentionFlagView[])
    : undefined;
  const decisionTrail = Array.isArray(ctx?.['decisionTrail'])
    ? (ctx['decisionTrail'] as import('../../lib/api').DecisionTrailEntryView[])
    : undefined;

  return (
    <div class="inline-card" style={{ marginTop: '8px', border: '1px solid rgba(234,88,12,0.35)' }}>
      <div class="field-label" style={{ fontWeight: 700 }}>{zh ? '人工审批' : 'Approval'} · {stageId}</div>
      {summaryText && <div style={{ fontSize: '12.5px', margin: '4px 0' }}>{summaryText}</div>}
      <ApprovalAuditBanner zh={zh} attentionFlags={attentionFlags} decisionTrail={decisionTrail} />
      {ctxError && <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '6px' }}>{zh ? `审批上下文提示（仍可提交决定）：${ctxError}` : ctxError}</div>}
      {ctx && !summaryText && (
        <details style={{ marginBottom: '6px' }}>
          <summary style={{ cursor: 'pointer', fontSize: '12px' }}>{zh ? '查看审批上下文详情' : 'Approval context'}</summary>
          <JsonViewer value={ctx} zh={zh} maxHeight={240} />
        </details>
      )}
      <div class="field-stack">
        <label class="field-group">
          <span class="field-label">note（审批备注）</span>
          <textarea class="field-textarea" rows={2} value={note} onInput={(e) => setNote((e.currentTarget as HTMLTextAreaElement).value)} />
        </label>
        <JsonField label="decisions（JSON 对象，可选）" text={decText} onText={setDecText} rows={2} />
        <div class="field-group">
          <span class="field-label">redo_stages（退回重做的阶段，可选）</span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
            {redoCandidates.map((id) => (
              <label key={id} style={{ fontSize: '12px', display: 'flex', gap: '4px', alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={redo.includes(id)}
                  onChange={(e) => {
                    const on = (e.currentTarget as HTMLInputElement).checked;
                    setRedo((prev) => (on ? [...prev, id] : prev.filter((x) => x !== id)));
                  }}
                />
                <span class="mono">{id}</span>
              </label>
            ))}
          </div>
        </div>
        <JsonField label="input_overrides（JSON 对象，可选）" text={inText} onText={setInText} rows={2} />
        {error && <div style={{ fontSize: '12px', color: 'var(--err)' }}>{error}</div>}
        <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
          <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} disabled={busy} onClick={() => void submit('rejected')}>
            {zh ? '拒绝' : 'Reject'}
          </button>
          <button type="button" class="pill-btn primary" disabled={busy} onClick={() => void submit('approved')}>
            {zh ? '批准' : 'Approve'}
          </button>
        </div>
      </div>
    </div>
  );
}

interface WorkflowRunDetailModalProps {
  runId: string;
  zh: boolean;
  onClose: () => void;
  onChanged?: () => void;
  onPreviewArtifact?: (target: ArtifactPreviewTarget) => void;
}

export function WorkflowRunDetailModal({
  runId,
  zh,
  onClose,
  onChanged,
  onPreviewArtifact,
}: WorkflowRunDetailModalProps) {
  const [run, setRun] = useState<WorkflowRunSummary | null>(null);
  const [artifacts, setArtifacts] = useState<WorkflowArtifactRecord[]>([]);
  const [events, setEvents] = useState<Array<Record<string, unknown>>>([]);
  const [collab, setCollab] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lineageMap, setLineageMap] = useState<Record<string, unknown>>({});
  const aliveRef = useRef(true);

  async function loadAll(quiet = false) {
    if (!quiet) setLoading(true);
    try {
      const r = await api.getWorkflowRun(runId);
      if (!aliveRef.current) return;
      setRun(r.run);
      setError(null);
      const [arts, evs, clb] = await Promise.all([
        api.getWorkflowRunArtifacts(runId).catch(() => ({ artifacts: [] as WorkflowArtifactRecord[] })),
        api.getWorkflowEvents(runId, 100).catch(() => ({ events: [] })),
        api.getWorkflowRunCollaboration(runId).catch(() => null),
      ]);
      if (!aliveRef.current) return;
      setArtifacts(arts.artifacts ?? []);
      setEvents((evs.events ?? []) as Array<Record<string, unknown>>);
      setCollab(clb as Record<string, unknown> | null);
    } catch (err) {
      if (aliveRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }

  useEffect(() => {
    aliveRef.current = true;
    void loadAll(false);
    return () => { aliveRef.current = false; };
  }, [runId]);

  useEffect(() => {
    if (!run || (run.status !== 'queued' && run.status !== 'running')) return;
    const timer = setInterval(() => void loadAll(true), 3000);
    return () => clearInterval(timer);
  }, [run?.status, runId]);

  async function doResume() {
    setBusy(true);
    setError(null);
    try {
      await api.resumeWorkflowRun(runId);
      await loadAll(true);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function doCancel() {
    if (!(await confirmAction({
      title: zh ? '取消工作流运行' : 'Cancel workflow run',
      message: zh ? `确定取消运行 ${runId}？` : `Cancel run ${runId}?`,
      confirmText: zh ? '确认取消' : 'Cancel run',
      cancelText: zh ? '返回' : 'Back',
    }))) return;
    setBusy(true);
    setError(null);
    try {
      await api.cancelWorkflowRun(runId);
      await loadAll(true);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function toggleLineage(artifactId: string) {
    if (lineageMap[artifactId] !== undefined) {
      setLineageMap((prev) => {
        const next = { ...prev };
        delete next[artifactId];
        return next;
      });
      return;
    }
    try {
      const res = await api.getWorkflowArtifactLineage(artifactId);
      setLineageMap((prev) => ({ ...prev, [artifactId]: res.lineage ?? res }));
    } catch (err) {
      setLineageMap((prev) => ({ ...prev, [artifactId]: err instanceof Error ? err.message : String(err) }));
    }
  }

  const def = run?.snapshot?.definition;
  const assignments = run?.snapshot?.placementSnapshot?.stageAssignments ?? {};
  const orderedEntries = stageEntries(run, def?.nodes?.map((n) => n.id));
  const resumable = run ? (run.status === 'partial' || run.status === 'awaiting_approval') : false;
  const cancellable = run ? !['succeeded', 'failed', 'cancelled'].includes(run.status) : false;

  return (
    <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="kdk-modal-card kdk-modal-wide">
        <div class="inline-card-head" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <strong>{zh ? '工作流运行详情' : 'Workflow Run Detail'}</strong>
            {run && <span class="mono" style={{ marginLeft: '10px', fontSize: '12px' }}>{run.workflowId}@{run.pinnedVersion ?? run.workflowVersion ?? ''}</span>}
          </div>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
            {run && <span class={`status-chip ${run.status === 'succeeded' ? 'ok' : run.status === 'failed' ? 'err' : 'accent'}`}>{run.status}</span>}
            <button type="button" class="pill-btn" disabled={busy || !resumable} title={resumable ? '' : '仅 partial / awaiting_approval 状态可恢复'} onClick={() => void doResume()}>
              {zh ? '恢复运行' : 'Resume'}
            </button>
            <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} disabled={busy || !cancellable} onClick={() => void doCancel()}>
              {zh ? '取消运行' : 'Cancel'}
            </button>
            <button type="button" class="pill-btn" onClick={() => void loadAll(false)}>{zh ? '刷新' : 'Refresh'}</button>
            <button type="button" class="pill-btn" onClick={onClose}>✕</button>
          </div>
        </div>

        {loading && !run && <div style={{ padding: '20px', color: 'var(--text-muted)' }}>{zh ? '加载中…' : 'Loading…'}</div>}
        {error && <div class="status-chip" style={{ color: 'var(--err)', display: 'block', margin: '8px 0' }}>{error}</div>}

        {run && (
          <div class="field-stack" style={{ marginTop: '10px', gap: '12px' }}>
            <div class="mono" style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
              runId: {run.runId} · {zh ? '时间' : 'time'}: {run.createdAt || run.startedAt || ''}
            </div>
            {run.errorMessage && <div class="status-chip" style={{ color: 'var(--err)' }}>{run.errorMessage}</div>}

            {def ? (
              <WorkflowDag nodes={def.nodes ?? []} edges={def.edges} statusById={extractStageStatusMap(run.stages)} />
            ) : (
              <div style={{ color: 'var(--text-muted)', fontSize: '12.5px' }}>{zh ? '运行快照定义不可用' : 'Run snapshot definition unavailable'}</div>
            )}

            <div class="field-stack">
              {orderedEntries.map((st) => {
                const data = st.data as Record<string, unknown>;
                const assignment = assignments[st.stageId];
                const assignedText = assignment ? JSON.stringify(assignment).slice(0, 140) : (data['assignedNodeId'] ? String(data['assignedNodeId']) : '');
                return (
                  <div key={st.stageId} class="inline-card" data-stage-id={st.stageId}>
                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                      <strong class="mono">{st.stageId}</strong>
                      <span class="status-chip">{String(data['kind'] ?? '')}</span>
                      <span class={`status-chip ${st.status === 'succeeded' ? 'ok' : st.status === 'awaiting_approval' ? 'warn' : st.status === 'failed' ? 'err' : 'accent'}`}>{st.status}</span>
                      {data['fulfillment'] && <span class="status-chip">{String(data['fulfillment'])}</span>}
                    </div>
                    {assignedText && <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>{zh ? '执行位置' : 'Placement'}: {assignedText}</div>}
                    {data['summary'] ? <div style={{ fontSize: '12.5px', marginTop: '4px', whiteSpace: 'pre-wrap' }}>{String(data['summary'])}</div> : null}
                    {data['errorMessage'] ? <div style={{ fontSize: '12.5px', color: 'var(--err)', marginTop: '4px' }}>{String(data['errorMessage'])}</div> : null}
                    {st.status === 'awaiting_approval' && (
                      <StageApprovalForm
                        runId={runId}
                        stageId={st.stageId}
                        redoCandidates={orderedEntries.map((x) => x.stageId).filter((x) => x !== st.stageId)}
                        zh={zh}
                        onDone={async () => {
                          await loadAll(true);
                          onChanged?.();
                        }}
                      />
                    )}
                  </div>
                );
              })}
            </div>

            <div class="inline-card">
              <strong style={{ fontSize: '13px' }}>{zh ? `产物 Artifacts（${artifacts.length}）` : `Artifacts (${artifacts.length})`}</strong>
              <div class="field-stack" style={{ marginTop: '6px' }}>
                {artifacts.map((a) => {
                  const parsed = parseArtifactUri(a.uri || '');
                  const stTaskRun = orderedEntries.find((x) => x.stageId === a.stageId)?.data['taskRunId'];
                  const taskRunId = parsed?.taskRunId || (typeof stTaskRun === 'string' ? stTaskRun : '');
                  const name = parsed?.name || a.artifactId;
                  return (
                    <div key={a.artifactId}>
                      <div class="node-health-row">
                        <span class="mono" style={{ fontSize: '12px' }}>{a.stageId} · {name}</span>
                        <div style={{ display: 'flex', gap: '6px' }}>
                          {onPreviewArtifact && taskRunId && (
                            <button
                              type="button"
                              class="pill-btn"
                              onClick={() => onPreviewArtifact({ taskRunId, name, ...(a.mimeType ? { mimeType: a.mimeType } : {}), stageId: a.stageId })}
                            >
                              {zh ? '预览' : 'Preview'}
                            </button>
                          )}
                          <button type="button" class="pill-btn" onClick={() => void toggleLineage(a.artifactId)}>{zh ? '血缘' : 'Lineage'}</button>
                        </div>
                      </div>
                      {lineageMap[a.artifactId] !== undefined && (
                        <JsonViewer value={lineageMap[a.artifactId]} zh={zh} maxHeight={220} />
                      )}
                    </div>
                  );
                })}
                {artifacts.length === 0 && <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '暂无产物' : 'No artifacts'}</div>}
              </div>
            </div>

            <details class="inline-card" onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open && events.length === 0) void api.getWorkflowEvents(runId, 100).then((r) => setEvents((r.events ?? []) as Array<Record<string, unknown>>)).catch(() => undefined); }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>{zh ? `事件时间线（${events.length}）` : `Events (${events.length})`}</summary>
              <div class="field-stack" style={{ marginTop: '8px', maxHeight: '280px', overflow: 'auto' }}>
                {events.slice().reverse().slice(0, 50).map((ev, idx) => (
                  <details key={`${String(ev['id'] ?? idx)}`}>
                    <summary style={{ cursor: 'pointer', fontSize: '12px' }}>
                      <span class="mono">#{String(ev['id'] ?? idx)} · {String(ev['eventType'] ?? ev['type'] ?? '')}</span> · <span style={{ color: 'var(--text-muted)' }}>{String(ev['ts'] ?? '')}</span>
                    </summary>
                    <JsonViewer value={ev['payload'] ?? ev} zh={zh} compact defaultDepth={0} maxHeight={220} />
                  </details>
                ))}
                {events.length === 0 && <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '点击展开时若仍为空则无事件或加载中' : 'No events loaded'}</div>}
              </div>
            </details>

            <details class="inline-card">
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>{zh ? '协作与 Blackboard（黑板 / 竞赛 / 委派）' : 'Collaboration & Blackboard'}</summary>
              {collab ? (
                <div class="field-stack" style={{ marginTop: '8px' }}>
                  <div>
                    <div class="field-label">Blackboard</div>
                    <JsonViewer value={collab['blackboard'] ?? null} zh={zh} maxHeight={220} />
                  </div>
                  <div>
                    <div class="field-label">Competitions</div>
                    <JsonViewer value={collab['competitions'] ?? []} zh={zh} maxHeight={220} />
                  </div>
                  <div>
                    <div class="field-label">Delegations</div>
                    <JsonViewer value={collab['delegations'] ?? []} zh={zh} maxHeight={220} />
                  </div>
                </div>
              ) : (
                <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '6px' }}>{zh ? '协作数据不可用或无数据' : 'No collaboration data'}</div>
              )}
            </details>

            <details class="inline-card">
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>{zh ? '输入与输出' : 'Inputs & Outputs'}</summary>
              <JsonViewer value={{ inputs: run.inputs, outputs: run.outputs }} zh={zh} maxHeight={260} />
            </details>
          </div>
        )}
      </div>
    </div>
  );
}
