import { useEffect, useState } from 'preact/hooks';
import { api, type RoleGroupSummary, type StatusSnapshot, type TaskSummary } from '../../lib/api';
import { QuickDispatchModal } from './QuickDispatchModal';
import { TaskDetailModal } from './TaskDetailModal';
import { PaginationControls, usePagination } from '../../components/PaginationBar';
import { formatExecutionFallbackLabel, statusLabel } from '../../lib/labels';
import {
  TASK_STATUS_FILTER_OPTIONS,
  filterTasksClientSide,
  summarizeTaskLine,
} from './work-models';

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function TasksPanel({ zh, initialNodeFilter = '' }: { zh: boolean; initialNodeFilter?: string }) {
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [roleGroups, setRoleGroups] = useState<RoleGroupSummary[]>([]);
  const [status, setStatus] = useState<StatusSnapshot | null>(null);
  const [roleFilter, setRoleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [query, setQuery] = useState('');
  const [timeWindow, setTimeWindow] = useState('');
  const [nodeFilter, setNodeFilter] = useState(initialNodeFilter);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [scaling, setScaling] = useState<Record<string, unknown> | null>(null);
  const [scalingBusy, setScalingBusy] = useState(false);

  async function loadList() {
    setBusy(true);
    setError(null);
    const [tk, st] = await Promise.allSettled([api.listTasks('?limit=100'), api.getStatus()]);
    if (tk.status === 'fulfilled') setTasks(tk.value.tasks ?? []);
    else setError(tk.reason instanceof Error ? tk.reason.message : String(tk.reason));
    if (st.status === 'fulfilled') setStatus(st.value);
    setBusy(false);
  }

  useEffect(() => {
    void loadList();
    void Promise.allSettled([api.getRoleGroups()]).then(([rg]) => {
      if (rg.status === 'fulfilled') setRoleGroups(rg.value.groups ?? []);
    });
  }, []);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => { void loadList(); }, 5000);
    return () => window.clearInterval(id);
  }, [autoRefresh]);

  async function loadScaling() {
    setScalingBusy(true);
    try {
      const res = await api.getScalingRecommendations();
      setScaling(res);
    } catch (err) {
      setScaling({ recommendations: [], error: err instanceof Error ? err.message : String(err) });
    } finally {
      setScalingBusy(false);
    }
  }

  const winMs = timeWindow ? Number(timeWindow) : undefined;
  let filtered = filterTasksClientSide(tasks, { role: roleFilter, status: statusFilter, query, ...(winMs ? { timeWindowMs: winMs } : {}) });
  if (nodeFilter.trim()) filtered = filtered.filter((t) => (t.node_id || '').includes(nodeFilter.trim()));

  const paged = usePagination(filtered, 10, [roleFilter, statusFilter, query, nodeFilter, timeWindow]);

  const scheduler = rec(status?.['scheduler']);
  const roleQueues = Array.isArray(scheduler['roleQueues']) ? (scheduler['roleQueues'] as Array<Record<string, unknown>>) : [];
  const recommendations = Array.isArray(scaling?.['recommendations']) ? (scaling!['recommendations'] as Array<Record<string, unknown>>) : [];

  return (
    <div class="field-stack" data-tasks-panel style={{ gap: '12px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? '筛选与操作' : 'Filter & Actions'}</strong>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', gap: '5px', alignItems: 'center', fontSize: '12px' }}>
              <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh((e.currentTarget as HTMLInputElement).checked)} />
              <span>{zh ? '每 5 秒自动刷新' : 'Auto-refresh (5s)'}</span>
            </label>
            <button type="button" class="pill-btn" data-tasks-refresh disabled={busy} onClick={() => void loadList()}>{busy ? (zh ? '刷新中…' : 'Refreshing…') : (zh ? '刷新' : 'Refresh')}</button>
            <button type="button" class="pill-btn primary" onClick={() => setQuickOpen(true)}>+ {zh ? '快速派发任务' : 'Quick Dispatch'}</button>
          </div>
        </div>
        <div class="agent-form-grid wb-compact-filter-grid" style={{ marginTop: '8px' }}>
          <label class="field-group">
            <span class="field-label">{zh ? '角色' : 'Role'}</span>
            <select class="field-select" data-field="task-filter-role" value={roleFilter} onChange={(e) => setRoleFilter((e.currentTarget as HTMLSelectElement).value)}>
              <option value="">{zh ? '全部角色' : 'All roles'}</option>
              {roleGroups.map((g) => (
                <optgroup key={g.id} label={`${g.id} — ${g.title || ''}`}>
                  {(g.roles ?? []).map((r) => <option key={r.id} value={r.name}>{r.id}</option>)}
                </optgroup>
              ))}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '状态' : 'Status'}</span>
            <select class="field-select" data-field="task-filter-status" value={statusFilter} onChange={(e) => setStatusFilter((e.currentTarget as HTMLSelectElement).value)}>
              {TASK_STATUS_FILTER_OPTIONS.map((s) => <option key={s || 'all'} value={s}>{s ? statusLabel(s, zh) : (zh ? '全部状态' : 'All statuses')}</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '节点' : 'Node'}</span>
            <input class="field-input" value={nodeFilter} placeholder={zh ? '按节点 ID 筛选' : 'Filter by node ID'} onInput={(e) => setNodeFilter((e.currentTarget as HTMLInputElement).value)} />
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '关键词' : 'Search'}</span>
            <input type="search" class="field-input" value={query} placeholder={zh ? '搜索任务 ID 或摘要' : 'Search task ID or summary'} onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)} />
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '创建时间' : 'Created'}</span>
            <select class="field-select" data-field="task-filter-window" value={timeWindow} onChange={(e) => setTimeWindow((e.currentTarget as HTMLSelectElement).value)}>
              <option value="">{zh ? '全部时间' : 'All time'}</option>
              <option value={String(3600000)}>{zh ? '最近 1 小时' : 'Last 1 hour'}</option>
              <option value={String(86400000)}>{zh ? '最近 24 小时' : 'Last 24 hours'}</option>
              <option value={String(604800000)}>{zh ? '最近 7 天' : 'Last 7 days'}</option>
            </select>
          </label>
        </div>
        <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>{zh ? `共筛选出 ${filtered.length} 个任务（最多加载最近 100 个）` : `${filtered.length} tasks matched (up to latest 100 loaded)`}</div>
      </div>

      <details class="inline-card wb-compact-details">
        <summary style={{ cursor: 'pointer', fontSize: '13px', fontWeight: 600 }}>{zh ? '调度队列公平性' : 'Queue Fairness'}</summary>
        {roleQueues.length === 0 ? (
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)', marginTop: '8px' }}>{zh ? `当前调度器未报告按角色队列明细（活动模型槽位 ${String(scheduler['activeModel'] ?? '—')} / ${String(scheduler['effectiveModelLimit'] ?? '—')}）。` : `Scheduler has not reported per-role queue detail (active model slots ${String(scheduler['activeModel'] ?? '—')} / ${String(scheduler['effectiveModelLimit'] ?? '—')}).`}</div>
        ) : (
          <div class="field-stack" style={{ marginTop: '8px', gap: '4px' }}>
            {roleQueues.map((q, i) => (
              <div key={i} class="mono" style={{ fontSize: '11.5px' }}>
                {String(q['roleKey'])} · priority={String(q['priority'])} · active={String(q['active'])}/{String(q['concurrencyLimit'])} · queued={String(q['queued'])} · maxStarvationMs={String(q['maxStarvationMs'] ?? '—')}
              </div>
            ))}
          </div>
        )}
      </details>

      <details class="inline-card wb-compact-details">
        <summary style={{ cursor: 'pointer', fontSize: '13px', fontWeight: 600 }}>{zh ? '执行器扩缩容建议' : 'Worker Scaling Recommendations'}</summary>
        <div style={{ marginTop: '6px' }}>
          <button type="button" class="pill-btn" disabled={scalingBusy} onClick={() => void loadScaling()}>{scalingBusy ? (zh ? '分析中…' : 'Analyzing…') : (zh ? '加载扩缩容建议' : 'Load Scaling Advice')}</button>
        </div>
        {scaling && (
          <div class="field-stack" style={{ marginTop: '8px', gap: '6px' }}>
            {recommendations.length === 0 && <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{String(scaling['error'] ?? '当前窗口样本下无扩缩容建议。')}</div>}
            {recommendations.map((r, i) => (
              <div key={i} style={{ padding: '8px', border: '1px solid var(--border-subtle)', borderRadius: '6px', fontSize: '12px' }}>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  <span class={`status-chip ${r['severity'] === 'critical' || r['severity'] === 'high' ? 'warn' : 'accent'}`}>{String(r['severity'] ?? r['category'] ?? 'info')}</span>
                  <strong>{String(r['title'] || r['id'] || r['category'] || '')}</strong>
                </div>
                {r['summary'] !== undefined && <div style={{ marginTop: '4px' }}>{String(r['summary'])}</div>}
                {r['recommended_action'] !== undefined && <div style={{ color: 'var(--text-muted)' }}>建议：{String(r['recommended_action'])}</div>}
              </div>
            ))}
          </div>
        )}
      </details>

      {error && <div class="status-chip err">{error}</div>}

      <div class="inline-card" style={{ padding: 0, overflow: 'hidden' }} data-tasks-table>
        <div class="wb-scroll-x">
          <table >
            <colgroup><col style={{ width: '17%' }} /><col style={{ width: '15%' }} /><col style={{ width: '8%' }} /><col style={{ width: '10%' }} /><col style={{ width: '9%' }} /><col style={{ width: '8%' }} /><col /><col style={{ width: '72px' }} /></colgroup>
            <thead>
              <tr style={{ textAlign: 'left' }}>
                {(zh ? ['任务 ID', '角色', '状态', '审批 / 履约', '节点', '耗时', '摘要', '操作'] : ['Run ID', 'Role', 'Status', 'Approval', 'Node', 'Duration', 'Summary', 'Actions']).map((h) => (
                  <th key={h} style={{ position: 'sticky', top: 0, background: 'var(--bg-surface-2)', padding: '9px 10px', borderBottom: '1px solid var(--border-default)', whiteSpace: 'nowrap', zIndex: 1 }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {paged.rows.length === 0 && (
                <tr><td colSpan={8} style={{ padding: '18px', textAlign: 'center', color: 'var(--text-muted)' }}>{busy ? (zh ? '加载中…' : 'Loading…') : (zh ? '当前筛选条件下没有匹配的任务' : 'No matching tasks for current filters')}</td></tr>
              )}
              {paged.rows.map((t) => {
                const dur = rec(t.metrics)['totalMs'];
                const line = summarizeTaskLine(t);
                return (
                  <tr
                    key={t.run_id}
                    data-task-card={t.run_id}
                    data-task-row={t.run_id}
                    onClick={() => setSelectedRunId(t.run_id)}
                    style={{ cursor: 'pointer', borderBottom: '1px solid var(--border-subtle)' }}
                    onMouseEnter={(e) => { (e.currentTarget as HTMLTableRowElement).style.background = 'var(--bg-hover)'; }}
                    onMouseLeave={(e) => { (e.currentTarget as HTMLTableRowElement).style.background = ''; }}
                  >
                    <td class="mono" style={{ padding: '8px 10px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--text-muted)', fontSize: '11px' }} title={t.run_id}>{t.run_id}</td>
                    <td class="mono" style={{ padding: '8px 10px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={t.role}>
                      <div>{t.role}</div>
                      {formatExecutionFallbackLabel(
                        typeof rec(t.metrics)['effectiveAdapter'] === 'string' ? String(rec(t.metrics)['effectiveAdapter']) : null,
                        typeof rec(t.metrics)['fallbackReason'] === 'string' ? String(rec(t.metrics)['fallbackReason']) : null,
                        zh,
                      ) && (
                        <span class="status-chip warn" data-adapter-fallback-badge={t.run_id} style={{ marginTop: '3px', fontSize: '10.5px', whiteSpace: 'normal' }} title={formatExecutionFallbackLabel(
                          typeof rec(t.metrics)['effectiveAdapter'] === 'string' ? String(rec(t.metrics)['effectiveAdapter']) : null,
                          typeof rec(t.metrics)['fallbackReason'] === 'string' ? String(rec(t.metrics)['fallbackReason']) : null,
                          zh,
                        )!}>
                          {formatExecutionFallbackLabel(
                            typeof rec(t.metrics)['effectiveAdapter'] === 'string' ? String(rec(t.metrics)['effectiveAdapter']) : null,
                            typeof rec(t.metrics)['fallbackReason'] === 'string' ? String(rec(t.metrics)['fallbackReason']) : null,
                            zh,
                          )}
                        </span>
                      )}
                    </td>
                    <td style={{ padding: '8px 10px' }}>
                      <span class={`status-chip ${t.status === 'succeeded' ? 'ok' : t.status === 'failed' || t.status === 'timed_out' ? 'err' : 'warn'}`}>{statusLabel(t.status, zh)}</span>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {t.approval_status && (
                        <span class={`status-chip ${t.approval_status === 'approved' ? 'ok' : t.approval_status === 'rejected' ? 'err' : 'warn'}`}>{statusLabel(t.approval_status, zh)}</span>
                      )}
                      {t.fulfillment && t.fulfillment !== 'complete' && <span class="status-chip warn" style={{ marginLeft: '4px' }}>{t.fulfillment}</span>}
                      {!t.approval_status && (!t.fulfillment || t.fulfillment === 'complete') && <span style={{ color: 'var(--text-muted)' }}>—</span>}
                    </td>
                    <td class="mono" style={{ padding: '8px 10px', fontSize: '11.5px', whiteSpace: 'nowrap' }}>{t.node_id || 'local'}</td>
                    <td class="mono" style={{ padding: '8px 10px', fontSize: '11.5px', whiteSpace: 'nowrap' }}>{typeof dur === 'number' ? (dur >= 1000 ? `${(dur / 1000).toFixed(1)} s` : `${dur} ms`) : '—'}</td>
                    <td style={{ padding: '8px 10px', maxWidth: '380px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={line}>{line}</td>
                    <td style={{ textAlign: 'right' }}>
                      <button type="button" class="pill-btn" onClick={(e) => { e.stopPropagation(); setSelectedRunId(t.run_id); }}>{zh ? '详情' : 'Details'}</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <PaginationControls p={paged} />
      </div>

      {selectedRunId && (
        <TaskDetailModal
          zh={zh}
          runId={selectedRunId}
          onClose={() => { setSelectedRunId(null); void loadList(); }}
          onSelectRun={(id) => setSelectedRunId(id)}
          onRefreshList={() => void loadList()}
        />
      )}

      {quickOpen && (
        <QuickDispatchModal
          zh={zh}
          onClose={() => setQuickOpen(false)}
          onDispatched={(runId) => {
            void loadList();
            if (runId && !runId.startsWith('node:')) setSelectedRunId(runId);
          }}
        />
      )}
    </div>
  );
}
