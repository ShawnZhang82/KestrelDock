import { useEffect, useState } from 'preact/hooks';
import {
  api,
  type AgentSummary,
  type WorkflowCatalogSummary,
  type WorkflowDefinitionDoc,
  type WorkflowRunSummary,
} from '../../lib/api';
import { canDeleteWorkflowRunRecord, resolveWorkflowRunVersion } from './workflow-actions';
import { statusLabel, statusTone } from '../../lib/labels';
import { buildRunInputsFromForm, workflowDefinitionFromVersionRes } from './workflow-model';
import { PaginationControls, usePagination } from '../../components/PaginationBar';

interface WorkflowRunConsoleProps {
  zh: boolean;
  workflows: WorkflowCatalogSummary[];
  runs: WorkflowRunSummary[];
  initialWorkflowId?: string;
  agents?: AgentSummary[];
  onOpenRunDetail: (runId: string) => void;
  onRefresh: () => void;
}

export function WorkflowRunConsole({
  zh,
  workflows,
  runs,
  initialWorkflowId,
  agents,
  onOpenRunDetail,
  onRefresh,
}: WorkflowRunConsoleProps) {
  const [launchWfId, setLaunchWfId] = useState(initialWorkflowId || workflows[0]?.workflowId || '');
  const [wfVersions, setWfVersions] = useState<Array<{ version?: string; state?: string }>>([]);
  const [launchVer, setLaunchVer] = useState('');
  const [launchDef, setLaunchDef] = useState<WorkflowDefinitionDoc | null>(null);
  const [inputValues, setInputValues] = useState<Record<string, unknown>>({});
  const [inputMode, setInputMode] = useState<'form' | 'json'>('form');
  const [rawInputs, setRawInputs] = useState('{}');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);

  const [runsData, setRunsData] = useState<WorkflowRunSummary[]>(runs);
  const [statusFilter, setStatusFilter] = useState('all');
  const [wfFilter, setWfFilter] = useState('');
  const [limit, setLimit] = useState(25);
  const runsPg = usePagination(runsData, 10, [statusFilter, wfFilter, limit]);
  const [deleteTarget, setDeleteTarget] = useState<WorkflowRunSummary | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const subagentIds = new Set((agents ?? []).filter((a) => a.chat_exposure === 'subagent').map((a) => a.id));
  const legacyAgentBinding = Boolean(agents && agents.length > 0) && (launchDef?.nodes ?? []).some(
    (n) => n.kind === 'agent' && Boolean(n.agentId) && !subagentIds.has(n.agentId!),
  );

  useEffect(() => {
    const wf = workflows.find((w) => w.workflowId === launchWfId) ?? workflows[0];
    if (!wf) return;
    if (!launchWfId) setLaunchWfId(wf.workflowId);
    let alive = true;
    api.getWorkflowVersions(wf.workflowId)
      .then((res) => {
        if (!alive) return;
        const list = res.versions ?? [];
        setWfVersions(list);
        const preferred = resolveWorkflowRunVersion(wf);
        const ver = preferred && list.some((v) => v.version === preferred) ? preferred : (list[0]?.version ?? '');
        setLaunchVer((prev) => (prev && list.some((v) => v.version === prev) ? prev : ver));
      })
      .catch(() => { if (alive) setWfVersions([]); });
    return () => { alive = false; };
  }, [launchWfId, workflows.length]);

  useEffect(() => {
    if (!launchWfId || !launchVer) {
      setLaunchDef(null);
      return;
    }
    let alive = true;
    api.getWorkflowVersion(launchWfId, launchVer)
      .then((res) => {
        if (!alive) return;
        const d = workflowDefinitionFromVersionRes(res);
        setLaunchDef(d);
        const init: Record<string, unknown> = {};
        for (const [k, spec] of Object.entries(d?.inputSchema?.fields ?? {})) {
          init[k] = spec.default !== undefined ? spec.default : (spec.type === 'boolean' ? false : '');
        }
        setInputValues(init);
      })
      .catch(() => { if (alive) setLaunchDef(null); });
    return () => { alive = false; };
  }, [launchWfId, launchVer]);

  async function loadRuns() {
    try {
      const res = await api.getWorkflowRuns(limit, statusFilter === 'all' ? undefined : statusFilter, wfFilter || undefined);
      setRunsData(res.runs ?? []);
    } catch {
      setRunsData([]);
    }
  }

  useEffect(() => {
    void loadRuns();
  }, [statusFilter, wfFilter, limit]);

  useEffect(() => {
    const hasActive = runsData.some((r) => r.status === 'running' || r.status === 'queued');
    if (!hasActive) return;
    const timer = setInterval(() => void loadRuns(), 4000);
    return () => clearInterval(timer);
  }, [runsData]);

  async function handleStart() {
    if (!launchWfId) return;
    let inputs: Record<string, unknown> = {};
    if (inputMode === 'json') {
      try {
        inputs = JSON.parse(rawInputs || '{}') as Record<string, unknown>;
      } catch (err) {
        setNotice({ tone: 'err', text: `输入 JSON 错误: ${err instanceof Error ? err.message : String(err)}` });
        return;
      }
    } else {
      const built = buildRunInputsFromForm(inputValues, launchDef?.inputSchema?.fields);
      if (!built.ok) {
        setNotice({ tone: 'err', text: built.error ?? '参数不合法' });
        return;
      }
      inputs = built.inputs;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.startWorkflowRun(launchWfId, inputs, launchVer || undefined);
      setNotice({ tone: 'ok', text: zh ? `已启动运行：${res.run.runId}` : `Started run: ${res.run.runId}` });
      void loadRuns();
      onRefresh();
      onOpenRunDetail(res.run.runId);
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  const fields = Object.entries(launchDef?.inputSchema?.fields ?? {});

  return (
    <div class="field-stack" style={{ gap: '14px' }}>
      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}

      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? '启动工作流运行' : 'Launch Workflow Run'}</strong>
          <div class="mode-tabs">
            <button type="button" class={`mode-tab ${inputMode === 'form' ? 'active' : ''}`} onClick={() => setInputMode('form')}>{zh ? '表单' : 'Form'}</button>
            <button type="button" class={`mode-tab ${inputMode === 'json' ? 'active' : ''}`} onClick={() => setInputMode('json')}>JSON</button>
          </div>
        </div>
        <div class="agent-form-grid" style={{ marginTop: '8px' }}>
          <label class="field-group">
            <span class="field-label">Workflow</span>
            <select class="field-select" value={launchWfId} onChange={(e) => { setLaunchWfId((e.currentTarget as HTMLSelectElement).value); setLaunchVer(''); }}>
              {workflows.map((w) => <option key={w.workflowId} value={w.workflowId}>{w.name || w.workflowId} ({w.workflowId})</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">版本（默认 active/published，可显式选草稿）</span>
            <select class="field-select" value={launchVer} onChange={(e) => setLaunchVer((e.currentTarget as HTMLSelectElement).value)}>
              {launchVer && !wfVersions.some((v) => v.version === launchVer) && <option value={launchVer}>{launchVer}</option>}
              {wfVersions.map((v) => <option key={v.version} value={v.version}>{v.version} ({v.state})</option>)}
            </select>
          </label>
        </div>

        {legacyAgentBinding && (
          <div class="status-chip" style={{ display: 'block', marginTop: '8px' }}>
            {zh ? '提示：该版本绑定了非子 Agent 的兼容 agentId（仍可运行）；重新编辑发布时请改用子 Agent 或 Role。' : 'This version binds a non-subagent legacy agentId.'}
          </div>
        )}

        {inputMode === 'form' ? (
          fields.length > 0 ? (
            <div class="field-stack" style={{ marginTop: '10px' }}>
              {fields.map(([key, spec]) => (
                <label key={key} class="field-group">
                  <span class="field-label">{key} ({spec.type ?? 'string'}){spec.required ? ' *' : ''}</span>
                  {spec.type === 'boolean' ? (
                    <input type="checkbox" checked={inputValues[key] === true || inputValues[key] === 'true'} onChange={(e) => setInputValues((prev) => ({ ...prev, [key]: (e.currentTarget as HTMLInputElement).checked }))} />
                  ) : (
                    <input class="field-input" value={String(inputValues[key] ?? '')} placeholder={spec.type === 'object' || spec.type === 'array' ? '{}' : ''} onInput={(e) => setInputValues((prev) => ({ ...prev, [key]: (e.currentTarget as HTMLInputElement).value }))} />
                  )}
                </label>
              ))}
            </div>
          ) : (
            <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '8px' }}>{zh ? '无输入字段定义（可在 JSON 模式补充参数）' : 'No input schema fields; use JSON mode if needed.'}</div>
          )
        ) : (
          <textarea class="field-textarea mono" rows={5} style={{ marginTop: '10px' }} value={rawInputs} onInput={(e) => setRawInputs((e.currentTarget as HTMLTextAreaElement).value)} />
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '10px' }}>
          <button type="button" class="pill-btn primary" disabled={busy || !launchWfId} onClick={() => void handleStart()}>
            ▶ {zh ? '启动运行' : 'Launch Run'}
          </button>
        </div>
      </div>

      <div class="inline-card">
        <div class="inline-card-head" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <strong>{zh ? `运行记录（${runsData.length}）` : `Runs (${runsData.length})`}</strong>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
            <select class="field-select" style={{ width: 'auto' }} value={statusFilter} onChange={(e) => setStatusFilter((e.currentTarget as HTMLSelectElement).value)}>
              {['all', 'queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'partial', 'cancelled'].map((s) => <option key={s} value={s}>{s === 'all' ? (zh ? '全部状态' : 'All status') : s}</option>)}
            </select>
            <select class="field-select" style={{ width: 'auto' }} value={wfFilter} onChange={(e) => setWfFilter((e.currentTarget as HTMLSelectElement).value)}>
              <option value="">{zh ? '全部工作流' : 'All workflows'}</option>
              {workflows.map((w) => <option key={w.workflowId} value={w.workflowId}>{w.workflowId}</option>)}
            </select>
            <select class="field-select" style={{ width: 'auto' }} value={limit} onChange={(e) => setLimit(Number((e.currentTarget as HTMLSelectElement).value))}>
              {[25, 50, 100].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
            <button type="button" class="pill-btn" onClick={() => void loadRuns()}>{zh ? '刷新列表' : 'Refresh'}</button>
          </div>
        </div>
        <div class="field-stack" style={{ marginTop: '8px' }}>
          {runsPg.rows.map((r) => (
            <div key={r.runId} class="node-health-row" data-run-id={r.runId}>
              <div style={{ minWidth: 0 }}>
                <strong>{r.workflowId}</strong>
                <span class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginLeft: '8px' }}>@{r.pinnedVersion ?? r.workflowVersion ?? ''}</span>
                <span class={`status-chip ${statusTone(r.status)}`} style={{ marginLeft: '8px' }}>{statusLabel(r.status, zh)}</span>
                <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '2px' }}>{r.runId} · {r.startedAt || r.createdAt || ''}</div>
              </div>
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexShrink: 0, flexWrap: 'wrap' }}>
                <button type="button" class="pill-btn primary" onClick={() => onOpenRunDetail(r.runId)}>{zh ? '查看详情' : 'Details'}</button>
                <button
                  type="button"
                  class="pill-btn"
                  data-delete-wf-run={r.runId}
                  style={{ color: 'var(--err)' }}
                  disabled={!canDeleteWorkflowRunRecord(r.status) || deleteBusy}
                  title={canDeleteWorkflowRunRecord(r.status)
                    ? (zh ? '删除该运行记录' : 'Delete this run record')
                    : (zh ? '运行未结束，请先取消后再删除' : 'Run is still active; cancel it before deleting')}
                  onClick={() => { setDeleteError(null); setDeleteTarget(r); }}
                >
                  {zh ? '删除' : 'Delete'}
                </button>
              </div>
            </div>
          ))}
          {runsData.length === 0 && <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>{zh ? '无匹配的运行记录' : 'No matching runs'}</div>}
        </div>
        <PaginationControls p={runsPg} standalone />
      </div>
      {deleteTarget && (
        <div
          class="kdk-modal-backdrop"
          onClick={(e) => { if (!deleteBusy && e.target === e.currentTarget) setDeleteTarget(null); }}
        >
          <div
            class="kdk-modal-card"
            role="dialog"
            aria-modal="true"
            data-wf-run-delete-dialog={deleteTarget.runId}
            style={{ maxWidth: '480px', width: '92vw' }}
          >
            <div class="inline-card-head" style={{ marginBottom: '8px' }}>
              <strong>{zh ? '删除运行记录' : 'Delete Run Record'}</strong>
              <button type="button" class="pill-btn" disabled={deleteBusy} onClick={() => setDeleteTarget(null)}>✕</button>
            </div>
            <div style={{ fontSize: '13px', lineHeight: 1.7 }}>
              <div><strong>{deleteTarget.workflowId}</strong> <span class="mono" style={{ color: 'var(--text-muted)' }}>@{deleteTarget.pinnedVersion ?? ''}</span></div>
              <div class="mono" style={{ fontSize: '12px', color: 'var(--text-secondary)', wordBreak: 'break-all' }}>{deleteTarget.runId}</div>
              <p style={{ margin: '10px 0 6px', color: 'var(--text-secondary)', fontSize: '12.5px' }}>
                {zh
                  ? '确认删除这条运行记录？将同时清除其运行事件、登记的工作流产物记录与运行目录缓存文件。工作流定义/版本不会被删除；若需重新运行可随时发起。'
                  : 'Delete this run record? Its run events, registered workflow artifact records and run-directory cache files will also be removed. Workflow definitions/versions are kept and you can start new runs anytime.'}
              </p>
              {deleteError && <div class="status-chip err" style={{ display: 'block', whiteSpace: 'pre-wrap' }}>{deleteError}</div>}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '14px' }}>
              <button type="button" class="pill-btn" disabled={deleteBusy} onClick={() => setDeleteTarget(null)}>
                {zh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                class="pill-btn primary"
                data-wf-run-delete-confirm
                disabled={deleteBusy}
                style={{ background: 'var(--err)', borderColor: 'var(--err)' }}
                onClick={() => void (async () => {
                  if (!deleteTarget || deleteBusy) return;
                  const target = deleteTarget;
                  setDeleteBusy(true);
                  setDeleteError(null);
                  try {
                    await api.deleteWorkflowRun(target.runId);
                    setRunsData((prev) => prev.filter((r) => r.runId !== target.runId));
                    setDeleteTarget(null);
                    setNotice({ tone: 'ok', text: zh ? `已删除运行记录：${target.runId}` : `Deleted run record: ${target.runId}` });
                    onRefresh();
                  } catch (err) {
                    setDeleteError(err instanceof Error ? err.message : String(err));
                  } finally {
                    setDeleteBusy(false);
                  }
                })()}
              >
                {deleteBusy ? (zh ? '删除中…' : 'Deleting…') : (zh ? '确认删除' : 'Confirm Delete')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
