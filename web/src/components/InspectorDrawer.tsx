import { useEffect, useState } from 'preact/hooks';
import { confirmAction } from './GlobalFeedbackHost';
import { ArtifactPreviewBody } from '../features/artifacts/ArtifactPreviewDrawer';
import type { ArtifactPreviewTarget } from '../features/chat/InlineCards';
import { ApprovalAuditBanner } from '../features/workflows/ApprovalAuditBanner';
import {
  api,
  parseArtifactUri,
  type IncidentSummary,
  type PendingApprovalItem,
  type TaskSummary,
  type WorkflowApprovalContext,
  type WorkflowArtifactRecord,
  type WorkflowRunSummary,
} from '../lib/api';
import { type Lang, t } from '../lib/i18n';
import { resolveWorkflowPinnedVersion } from '../features/workflows/workflow-actions';

export type DrawerPayload =
  | { kind: 'workflow_run'; run: WorkflowRunSummary }
  | {
      kind: 'inbox';
      workflowApprovals: PendingApprovalItem[];
      writerTasks: TaskSummary[];
      openIncidents: IncidentSummary[];
    }
  | { kind: 'writer_diff'; task: TaskSummary }
  | { kind: 'artifact'; artifact: ArtifactPreviewTarget; backPayload?: DrawerPayload }
  | null;

interface InspectorDrawerProps {
  lang: Lang;
  payload: DrawerPayload;
  onClose: () => void;
  onNavigateDrawer: (next: DrawerPayload) => void;
  onOpenFleet: () => void;
  onRefresh: () => void;
  onOpenWorkflowRunDetail?: (runId: string) => void;
}

export function ColoredDiff({ text }: { text: string }) {
  return (
    <pre class="diff-pre">
      {text.split('\n').map((line, i) => {
        const cls = line.startsWith('+') && !line.startsWith('+++')
          ? 'diff-line add'
          : line.startsWith('-') && !line.startsWith('---')
            ? 'diff-line del'
            : line.startsWith('@@')
              ? 'diff-line hunk'
              : 'diff-line';
        return <span key={i} class={cls}>{line}</span>;
      })}
    </pre>
  );
}

export function InspectorDrawer({
  lang,
  payload,
  onClose,
  onNavigateDrawer,
  onOpenFleet,
  onRefresh,
  onOpenWorkflowRunDetail,
}: InspectorDrawerProps) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [redoSelection, setRedoSelection] = useState<Record<string, string[]>>({});
  const [runArtifacts, setRunArtifacts] = useState<WorkflowArtifactRecord[]>([]);
  const [writerDiff, setWriterDiff] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [selectedApprovalKeys, setSelectedApprovalKeys] = useState<Record<string, boolean>>({});
  const [batchBusy, setBatchBusy] = useState(false);

  useEffect(() => {
    setFeedback(null);
    if (payload?.kind === 'workflow_run') {
      api
        .getWorkflowRunArtifacts(payload.run.runId)
        .then((res) => setRunArtifacts(res.artifacts ?? []))
        .catch(() => setRunArtifacts([]));
    } else {
      setRunArtifacts([]);
    }
    if (payload?.kind === 'writer_diff') {
      setDiffLoading(true);
      setWriterDiff(null);
      api
        .getTaskDiff(payload.task.run_id)
        .then((res) => setWriterDiff(res.diff ?? res.patch ?? '(Empty diff)'))
        .catch((err) => setWriterDiff(err instanceof Error ? err.message : 'Failed to load diff'))
        .finally(() => setDiffLoading(false));
    } else {
      setWriterDiff(null);
    }
  }, [
    payload?.kind,
    payload?.kind === 'workflow_run' ? payload.run.runId : '',
    payload?.kind === 'workflow_run' ? payload.run.status : '',
    payload?.kind === 'writer_diff' ? payload.task.run_id : '',
  ]);

  if (!payload) return null;

  function toggleRedoStage(key: string, stageId: string) {
    setRedoSelection((prev) => {
      const curr = prev[key] ?? [];
      return {
        ...prev,
        [key]: curr.includes(stageId) ? curr.filter((s) => s !== stageId) : [...curr, stageId],
      };
    });
  }

  async function decideWorkflow(
    runId: string,
    stageId: string,
    status: 'approved' | 'rejected',
    useRedo = false,
  ) {
    const k = `${runId}:${stageId}`;
    setBusyKey(k);
    setFeedback(null);
    try {
      const redoStages = useRedo ? (redoSelection[k] ?? []) : undefined;
      await api.approveWorkflowStage(
        runId,
        stageId,
        status,
        note.trim() || `Decided in Dashboard v3 (${status})`,
        redoStages?.length ? { redoStages } : undefined,
      );
      setFeedback(`${stageId} → ${redoStages?.length ? `redo(${redoStages.join(',')})` : status}`);
      setNote('');
      onRefresh();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Approval action failed');
    } finally {
      setBusyKey(null);
    }
  }

  async function decideBatchWorkflow(
    items: PendingApprovalItem[],
    status: 'approved' | 'rejected',
  ) {
    if (batchBusy || items.length === 0) return;
    const zh = lang === 'zh';
    const confirmed = await confirmAction({
      title: zh ? '批量工作流审批' : 'Batch workflow approvals',
      message: zh
        ? `确认批量${status === 'approved' ? '批准' : '拒绝'}选中的 ${items.length} 个工作流审批项？`
        : `Confirm ${status} for ${items.length} selected workflow approvals?`,
      confirmText: zh ? (status === 'approved' ? '批量批准' : '批量拒绝') : (status === 'approved' ? 'Approve all' : 'Reject all'),
      cancelText: zh ? '取消' : 'Cancel',
    });
    if (!confirmed) return;
    setBatchBusy(true);
    setFeedback(null);
    let okCount = 0;
    const failed: string[] = [];
    for (const item of items) {
      try {
        await api.approveWorkflowStage(
          item.runId,
          item.stageId,
          status,
          note.trim() || (zh ? `批量处理（${status === 'approved' ? '批准' : '拒绝'}）` : `Batch decision (${status})`),
        );
        okCount += 1;
      } catch (err) {
        failed.push(`${item.stageId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    setSelectedApprovalKeys({});
    setBatchBusy(false);
    setFeedback(
      failed.length === 0
        ? (zh ? `已批量处理 ${okCount} 项` : `Processed ${okCount} approvals`)
        : (zh ? `成功 ${okCount} 项，失败 ${failed.length} 项：${failed.slice(0, 3).join('；')}` : `${okCount} succeeded, ${failed.length} failed: ${failed.slice(0, 3).join('; ')}`),
    );
    onRefresh();
  }

  async function decideWriter(runId: string, decision: 'approve' | 'reject') {
    setBusyKey(runId);
    setFeedback(null);
    try {
      const cleanNote = note.trim() || `Dashboard v3 (${decision})`;
      if (decision === 'approve') await api.approveTask(runId, cleanNote);
      else await api.rejectTask(runId, cleanNote);
      setFeedback(`${runId} → ${decision}`);
      setNote('');
      onRefresh();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Writer approval failed');
    } finally {
      setBusyKey(null);
    }
  }

  const headerTitle =
    payload.kind === 'inbox'
      ? t(lang, 'pendingApprovals')
      : payload.kind === 'artifact'
        ? `${t(lang, 'artifactPreview')} · ${payload.artifact.name}`
        : payload.kind === 'writer_diff'
          ? `${t(lang, 'writerApprovals')} · ${payload.task.run_id}`
          : `${payload.run.workflowId} · ${payload.run.runId}`;

  return (
    <aside class="kdk-drawer" aria-label="Inspector Drawer">
      <div class="drawer-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
          {payload.kind === 'artifact' && payload.backPayload && (
            <button
              type="button"
              class="icon-btn"
              onClick={() => onNavigateDrawer(payload.backPayload ?? null)}
              aria-label="Back"
            >
              ←
            </button>
          )}
          <span class="drawer-title">{headerTitle}</span>
        </div>
        <button type="button" class="icon-btn" onClick={onClose} aria-label="Close drawer">✕</button>
      </div>

      <div class="drawer-body">
        {feedback && <div class="status-chip accent">{feedback}</div>}

        {/* Unified Action Inbox */}
        {payload.kind === 'inbox' && (
          <>
            {payload.workflowApprovals.length === 0 &&
            payload.writerTasks.length === 0 &&
            payload.openIncidents.length === 0 ? (
              <div class="inline-card" style={{ color: 'var(--text-muted)', fontSize: '13px' }}>
                ✓ {t(lang, 'noPending')}
              </div>
            ) : (
              <>
                <input
                  class="thread-filter-input"
                  type="text"
                  value={note}
                  onInput={(e) => setNote((e.currentTarget as HTMLInputElement).value)}
                  placeholder={t(lang, 'approvalNotePlaceholder')}
                />

                {payload.workflowApprovals.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    <div class="rail-section-title" style={{ padding: 0 }}>
                      {t(lang, 'workflowApprovals')} ({payload.workflowApprovals.length})
                    </div>
                    {(() => {
                      const selectedItems = payload.workflowApprovals.filter((it) => selectedApprovalKeys[`${it.runId}:${it.stageId}`]);
                      const allSelected = selectedItems.length === payload.workflowApprovals.length;
                      return (
                        <div data-approval-batch-bar style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', padding: '8px 10px', borderRadius: '8px', background: 'var(--bg-subtle, rgba(148,163,184,0.08))', border: '1px solid var(--border-subtle)' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '12px', cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={allSelected}
                              onChange={(e) => {
                                const on = (e.currentTarget as HTMLInputElement).checked;
                                if (on) {
                                  const next: Record<string, boolean> = {};
                                  for (const it of payload.workflowApprovals) next[`${it.runId}:${it.stageId}`] = true;
                                  setSelectedApprovalKeys(next);
                                } else {
                                  setSelectedApprovalKeys({});
                                }
                              }}
                            />
                            <span>{lang === 'zh' ? (allSelected ? '取消全选' : '全选') : (allSelected ? 'Clear' : 'Select all')}</span>
                          </label>
                          <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{lang === 'zh' ? `已选 ${selectedItems.length} 项` : `${selectedItems.length} selected`}</span>
                          <button type="button" class="pill-btn primary" disabled={batchBusy || selectedItems.length === 0} onClick={() => void decideBatchWorkflow(selectedItems, 'approved')}>
                            {lang === 'zh' ? `批量批准${selectedItems.length ? ` (${selectedItems.length})` : ''}` : 'Batch approve'}
                          </button>
                          <button type="button" class="pill-btn" disabled={batchBusy || selectedItems.length === 0} onClick={() => void decideBatchWorkflow(selectedItems, 'rejected')}>
                            {lang === 'zh' ? '批量拒绝' : 'Batch reject'}
                          </button>
                        </div>
                      );
                    })()}
                    {payload.workflowApprovals.map((item) => {
                      const k = `${item.runId}:${item.stageId}`;
                      const ctx: WorkflowApprovalContext | undefined =
                        item.approvalContext ?? (item as unknown as WorkflowApprovalContext);
                      const redoCandidates = ctx?.availableActions?.redoCandidateStages ?? [];
                      const selectedRedo = redoSelection[k] ?? [];
                      return (
                        <div key={k} class="inline-card warn">
                          <div class="inline-card-head">
                            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, cursor: 'pointer' }}>
                              <input
                                type="checkbox"
                                checked={Boolean(selectedApprovalKeys[k])}
                                onChange={(e) => {
                                  const on = (e.currentTarget as HTMLInputElement).checked;
                                  setSelectedApprovalKeys((prev) => ({ ...prev, [k]: on }));
                                }}
                              />
                              <span class="inline-card-title">{item.workflowId} · {item.stageId}</span>
                            </label>
                            <span class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{item.runId}</span>
                          </div>
                          <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)', whiteSpace: 'pre-wrap' }}>
                            {ctx?.summary || item.summary || ctx?.description || 'Awaiting approval'}
                          </div>

                          <ApprovalAuditBanner
                            zh={lang === 'zh'}
                            attentionFlags={ctx?.attentionFlags}
                            decisionTrail={ctx?.decisionTrail}
                          />

                          {ctx?.reviewInputs?.validation_issues && ctx.reviewInputs.validation_issues.length > 0 && (
                            <div style={{ fontSize: '12px', color: 'var(--err)' }}>
                              ⚠ {ctx.reviewInputs.validation_issues.join(' · ')}
                            </div>
                          )}

                          {ctx?.reviewInputs?.review_sections && ctx.reviewInputs.review_sections.length > 0 && (
                            <details>
                              <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--accent)' }}>
                                {lang === 'zh'
                                  ? `展开审校详情（${ctx.reviewInputs.review_sections.length} 节）`
                                  : `Review sections (${ctx.reviewInputs.review_sections.length})`}
                              </summary>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' }}>
                                {ctx.reviewInputs.review_sections.map((sec, idx) => (
                                  <div key={idx} style={{ fontSize: '12px', borderTop: '1px solid var(--border-subtle)', paddingTop: '6px' }}>
                                    <strong>{sec.title}</strong>
                                    <div style={{ whiteSpace: 'pre-wrap', color: 'var(--text-secondary)', marginTop: '3px' }}>
                                      {sec.content.slice(0, 600)}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </details>
                          )}

                          {ctx?.artifacts && ctx.artifacts.length > 0 && (
                            <div class="artifact-chip-row">
                              {ctx.artifacts.slice(0, 4).map((a) => {
                                const parsed = parseArtifactUri(a.uri);
                                if (!parsed) return null;
                                return (
                                  <button
                                    key={a.artifactId}
                                    type="button"
                                    class="artifact-chip"
                                    onClick={() =>
                                      onNavigateDrawer({
                                        kind: 'artifact',
                                        artifact: { taskRunId: parsed.taskRunId, name: parsed.name, mimeType: a.mimeType, stageId: a.stageId },
                                        backPayload: payload,
                                      })
                                    }
                                  >
                                    📎 {parsed.name}
                                  </button>
                                );
                              })}
                            </div>
                          )}

                          {redoCandidates.length > 0 && (
                            <details>
                              <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--text-muted)' }}>
                                {t(lang, 'redoStages')}
                              </summary>
                              <div class="arena-team-chips" style={{ marginTop: '6px' }}>
                                {redoCandidates.map((stId) => (
                                  <button
                                    key={stId}
                                    type="button"
                                    class={`team-chip ${selectedRedo.includes(stId) ? 'selected' : ''}`}
                                    onClick={() => toggleRedoStage(k, stId)}
                                  >
                                    {selectedRedo.includes(stId) ? '✓' : '+'} {stId}
                                  </button>
                                ))}
                              </div>
                            </details>
                          )}

                          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              class="pill-btn primary"
                              disabled={busyKey === k}
                              onClick={() => void decideWorkflow(item.runId, item.stageId, 'approved', false)}
                            >
                              ✓ {t(lang, 'approve')}
                            </button>
                            {selectedRedo.length > 0 && (
                              <button
                                type="button"
                                class="pill-btn"
                                disabled={busyKey === k}
                                onClick={() => void decideWorkflow(item.runId, item.stageId, 'approved', true)}
                              >
                                ↻ {t(lang, 'redoAndApprove')}
                              </button>
                            )}
                            <button
                              type="button"
                              class="pill-btn"
                              disabled={busyKey === k}
                              onClick={() => void decideWorkflow(item.runId, item.stageId, 'rejected', false)}
                            >
                              ✕ {t(lang, 'reject')}
                            </button>
                            {onOpenWorkflowRunDetail && (
                              <button type="button" class="pill-btn" onClick={() => onOpenWorkflowRunDetail(item.runId)}>
                                {lang === 'zh' ? '详情/控制台' : 'Run Console'}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {payload.writerTasks.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    <div class="rail-section-title" style={{ padding: 0 }}>
                      {t(lang, 'writerApprovals')} ({payload.writerTasks.length})
                    </div>
                    {payload.writerTasks.map((tk) => (
                      <div key={tk.run_id} class="inline-card warn">
                        <div class="inline-card-head">
                          <span class="inline-card-title">{tk.role} · <span class="mono">{tk.run_id}</span></span>
                          <button
                            type="button"
                            class="pill-btn primary"
                            onClick={() => onNavigateDrawer({ kind: 'writer_diff', task: tk })}
                          >
                            Diff →
                          </button>
                        </div>
                        {tk.summary && <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>{tk.summary.slice(0, 180)}</div>}
                      </div>
                    ))}
                  </div>
                )}

                {payload.openIncidents.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    <div class="rail-section-title" style={{ padding: 0 }}>
                      {t(lang, 'openIncidents')} ({payload.openIncidents.length})
                    </div>
                    {payload.openIncidents.slice(0, 5).map((inc) => (
                      <div key={inc.id} class="inline-card">
                        <div class="inline-card-head">
                          <span class={`status-chip ${inc.severity === 'critical' || inc.severity === 'error' ? 'err' : 'warn'}`}>
                            {inc.severity}
                          </span>
                          <button type="button" class="pill-btn" onClick={() => { onClose(); onOpenFleet(); }}>
                            {t(lang, 'wbFleet')} →
                          </button>
                        </div>
                        <div style={{ fontSize: '12.5px' }}>{inc.title || inc.summary || inc.category}</div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </>
        )}

        {/* Writer Diff Approval Drawer */}
        {payload.kind === 'writer_diff' && (
          <>
            <div class="inline-card warn">
              <div class="inline-card-head">
                <strong class="mono">{payload.task.run_id}</strong>
                <span class="status-chip warn">{payload.task.approval_status || 'pending_approval'}</span>
              </div>
              {payload.task.summary && <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>{payload.task.summary}</div>}
              <input
                class="thread-filter-input"
                type="text"
                value={note}
                onInput={(e) => setNote((e.currentTarget as HTMLInputElement).value)}
                placeholder={t(lang, 'approvalNotePlaceholder')}
              />
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  class="pill-btn primary"
                  disabled={busyKey === payload.task.run_id}
                  onClick={() => void decideWriter(payload.task.run_id, 'approve')}
                >
                  ✓ {t(lang, 'approveMerge')}
                </button>
                <button
                  type="button"
                  class="pill-btn"
                  disabled={busyKey === payload.task.run_id}
                  onClick={() => void decideWriter(payload.task.run_id, 'reject')}
                >
                  ✕ {t(lang, 'reject')}
                </button>
              </div>
            </div>
            {diffLoading ? (
              <div style={{ color: 'var(--text-muted)', fontSize: '13px' }}>Loading diff…</div>
            ) : (
              writerDiff !== null && <ColoredDiff text={writerDiff} />
            )}
          </>
        )}

        {/* Multimodal Artifact Preview */}
        {payload.kind === 'artifact' && (
          <ArtifactPreviewBody lang={lang} artifact={payload.artifact} />
        )}

        {/* Workflow Run Inspector */}
        {payload.kind === 'workflow_run' && (
          <>
            <div class="inline-card">
              <div class="inline-card-head">
                <span class="mono" style={{ fontSize: '12px' }}>{payload.run.runId}</span>
                <span class={`status-chip ${payload.run.status === 'succeeded' ? 'ok' : payload.run.status === 'awaiting_approval' ? 'warn' : payload.run.status === 'failed' ? 'err' : 'accent'}`}>
                  {payload.run.status}
                </span>
              </div>
              <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                {payload.run.workflowId}@{resolveWorkflowPinnedVersion(payload.run)}
              </div>
              {onOpenWorkflowRunDetail && (
                <div style={{ marginTop: '8px' }}>
                  <button type="button" class="pill-btn" onClick={() => onOpenWorkflowRunDetail(payload.run.runId)}>
                    {lang === 'zh' ? '在运行控制台打开' : 'Open in Run Console'}
                  </button>
                </div>
              )}
              {runArtifacts.length > 0 && (
                <>
                  <div class="rail-section-title" style={{ padding: '4px 0 0' }}>{t(lang, 'deliverables')}</div>
                  <div class="artifact-chip-row">
                    {runArtifacts
                      .filter((a) => !a.uri.endsWith('rag-context.md'))
                      .slice(0, 12)
                      .map((a) => {
                        const parsed = parseArtifactUri(a.uri);
                        if (!parsed) return null;
                        return (
                          <button
                            key={a.artifactId}
                            type="button"
                            class="artifact-chip"
                            onClick={() =>
                              onNavigateDrawer({
                                kind: 'artifact',
                                artifact: { taskRunId: parsed.taskRunId, name: parsed.name, mimeType: a.mimeType, stageId: a.stageId },
                                backPayload: payload,
                              })
                            }
                          >
                            📎 {parsed.name}
                          </button>
                        );
                      })}
                  </div>
                </>
              )}
            </div>

            {Object.values(payload.run.stages ?? {}).map((st) => {
              const k = `${payload.run.runId}:${st.nodeId}`;
              return (
                <div key={st.nodeId} class={`inline-card ${st.status === 'awaiting_approval' ? 'warn' : ''}`}>
                  <div class="inline-card-head">
                    <span class="inline-card-title" style={{ fontSize: '13px' }}>{st.nodeId}</span>
                    <span class={`status-chip ${st.status === 'succeeded' ? 'ok' : st.status === 'awaiting_approval' ? 'warn' : st.status === 'failed' || st.status === 'timed_out' ? 'err' : ''}`}>
                      {st.status}
                    </span>
                  </div>
                  <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                    {st.kind}{st.assignedNodeId ? ` · ${st.assignedNodeId}` : ''}
                  </div>
                  {(st.summary || st.errorMessage) && (
                    <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)', overflowWrap: 'anywhere' }}>
                      {(st.errorMessage || st.summary || '').slice(0, 260)}
                    </div>
                  )}
                  {st.status === 'awaiting_approval' && (
                    <div style={{ display: 'flex', gap: '8px' }}>
                      <button
                        type="button"
                        class="pill-btn primary"
                        disabled={busyKey === k}
                        onClick={() => void decideWorkflow(payload.run.runId, st.nodeId, 'approved', false)}
                      >
                        ✓ {t(lang, 'approve')}
                      </button>
                      <button
                        type="button"
                        class="pill-btn"
                        disabled={busyKey === k}
                        onClick={() => void decideWorkflow(payload.run.runId, st.nodeId, 'rejected', false)}
                      >
                        ✕ {t(lang, 'reject')}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </>
        )}
      </div>
    </aside>
  );
}
