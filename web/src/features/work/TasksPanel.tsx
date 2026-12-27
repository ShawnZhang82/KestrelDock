import { useEffect, useState } from 'preact/hooks';
import { api, type RoleGroupSummary, type StatusSnapshot, type TaskSummary } from '../../lib/api';
import { QuickDispatchModal } from './QuickDispatchModal';
import { TaskDetailModal } from './TaskDetailModal';
import { PaginationBar } from '../../components/PaginationBar';
import {
  TASK_STATUS_FILTER_OPTIONS,
  filterTasksClientSide,
  paginateItems,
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
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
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
    setPage(1);
  }, [roleFilter, statusFilter, query, nodeFilter, timeWindow]);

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

  const paged = paginateItems(filtered, page, pageSize);

  const scheduler = rec(status?.['scheduler']);
  const roleQueues = Array.isArray(scheduler['roleQueues']) ? (scheduler['roleQueues'] as Array<Record<string, unknown>>) : [];
  const recommendations = Array.isArray(scaling?.['recommendations']) ? (scaling!['recommendations'] as Array<Record<string, unknown>>) : [];

  return (
    <div class="field-stack" data-tasks-panel style={{ gap: '12px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <strong>{zh ? '任务监控' : 'Tasks Monitor'}</strong>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', gap: '5px', alignItems: 'center', fontSize: '12px' }}>
              <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh((e.currentTarget as HTMLInputElement).checked)} />
              <span>自动刷新 (5s)</span>
            </label>
            <button type="button" class="pill-btn" data-tasks-refresh disabled={busy} onClick={() => void loadList()}>{busy ? '刷新中…' : '刷新'}</button>
            <button type="button" class="pill-btn primary" onClick={() => setQuickOpen(true)}>+ {zh ? '快速派发任务' : 'Quick Dispatch'}</button>
          </div>
        </div>
        <div class="agent-form-grid" style={{ marginTop: '8px' }}>
          <label class="field-group">
            <span class="field-label">角色过滤 (Role)</span>
            <select class="field-select" data-field="task-filter-role" value={roleFilter} onChange={(e) => setRoleFilter((e.currentTarget as HTMLSelectElement).value)}>
              <option value="">全部角色 (All Roles)</option>
              {roleGroups.map((g) => (
                <optgroup key={g.id} label={`${g.id} — ${g.title || ''}`}>
                  {(g.roles ?? []).map((r) => <option key={r.id} value={r.name}>{r.id}</option>)}
                </optgroup>
              ))}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">状态过滤 (Status)</span>
            <select class="field-select" data-field="task-filter-status" value={statusFilter} onChange={(e) => setStatusFilter((e.currentTarget as HTMLSelectElement).value)}>
              {TASK_STATUS_FILTER_OPTIONS.map((s) => <option key={s || 'all'} value={s}>{s || '全部状态 (All Status)'}</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">节点过滤 (Node)</span>
            <input class="field-input mono" value={nodeFilter} placeholder="节点 ID 包含…" onInput={(e) => setNodeFilter((e.currentTarget as HTMLInputElement).value)} />
          </label>
          <label class="field-group">
            <span class="field-label">搜索 (Run ID / 摘要)</span>
            <input type="search" class="field-input" value={query} placeholder="输入关键词过滤" onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)} />
          </label>
          <label class="field-group">
            <span class="field-label">时间窗 (created_at)</span>
            <select class="field-select" data-field="task-filter-window" value={timeWindow} onChange={(e) => setTimeWindow((e.currentTarget as HTMLSelectElement).value)}>
              <option value="">全部时间窗</option>
              <option value={String(3600000)}>最近 1 小时</option>
              <option value={String(86400000)}>最近 24 小时</option>
              <option value={String(604800000)}>最近 7 天</option>
            </select>
          </label>
        </div>
        <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '6px' }}>显示 {filtered.length} / {tasks.length} 个任务（拉取最近 limit=100）</div>
      </div>

      <details class="inline-card">
        <summary style={{ cursor: 'pointer', fontSize: '13px', fontWeight: 600 }}>队列公平性 (Queue fairness — priority_then_role_round_robin)</summary>
        {roleQueues.length === 0 ? (
          <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '6px' }}>当前调度器未报告按角色队列明细（活动模型槽位 {String(scheduler['activeModel'] ?? '—')} / {String(scheduler['effectiveModelLimit'] ?? '—')}）。</div>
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

      <details class="inline-card">
        <summary style={{ cursor: 'pointer', fontSize: '13px', fontWeight: 600 }}>Worker 扩缩容建议 (Scaling recommendations)</summary>
        <div style={{ marginTop: '6px' }}>
          <button type="button" class="pill-btn" disabled={scalingBusy} onClick={() => void loadScaling()}>{scalingBusy ? '分析中…' : '加载扩缩容建议'}</button>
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
        <div>
          <table style={{ width: '100%', tableLayout: 'fixed', borderCollapse: 'collapse', fontSize: '12px' }}>
            <colgroup><col style={{ width: '14%' }} /><col style={{ width: '10%' }} /><col style={{ width: '9%' }} /><col style={{ width: '11%' }} /><col style={{ width: '8%' }} /><col style={{ width: '8%' }} /><col /><col style={{ width: '76px' }} /></colgroup>
            <thead>
              <tr style={{ textAlign: 'left' }}>
                {['Run ID', '角色 / 角色组', '状态', '审批 / 履约', '节点', '耗时', '摘要', ''].map((h) => (
                  <th key={h} style={{ position: 'sticky', top: 0, background: 'var(--bg-surface-2)', padding: '9px 10px', borderBottom: '1px solid var(--border-default)', whiteSpace: 'nowrap', zIndex: 1 }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {paged.rows.length === 0 && (
                <tr><td colSpan={8} style={{ padding: '18px', textAlign: 'center', color: 'var(--text-muted)' }}>{busy ? '加载中…' : '当前筛选条件下没有匹配的任务'}</td></tr>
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
                    <td class="mono" style={{ padding: '8px 10px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={t.role}>{t.role}</td>
                    <td style={{ padding: '8px 10px' }}>
                      <span class={`status-chip ${t.status === 'succeeded' ? 'ok' : t.status === 'failed' || t.status === 'timed_out' ? 'err' : 'warn'}`}>{t.status}</span>
                    </td>
                    <td style={{ padding: '8px 10px', whiteSpace: 'nowrap' }}>
                      {t.approval_status && (
                        <span class={`status-chip ${t.approval_status === 'approved' ? 'ok' : t.approval_status === 'rejected' ? 'err' : 'warn'}`}>{t.approval_status}</span>
                      )}
                      {t.fulfillment && t.fulfillment !== 'complete' && <span class="status-chip warn" style={{ marginLeft: '4px' }}>{t.fulfillment}</span>}
                      {!t.approval_status && (!t.fulfillment || t.fulfillment === 'complete') && <span style={{ color: 'var(--text-muted)' }}>—</span>}
                    </td>
                    <td class="mono" style={{ padding: '8px 10px', fontSize: '11.5px', whiteSpace: 'nowrap' }}>{t.node_id || 'local'}</td>
                    <td class="mono" style={{ padding: '8px 10px', fontSize: '11.5px', whiteSpace: 'nowrap' }}>{typeof dur === 'number' ? `${dur}ms` : '—'}</td>
                    <td style={{ padding: '8px 10px', maxWidth: '380px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={line}>{line}</td>
                    <td style={{ padding: '8px 10px', textAlign: 'right' }}>
                      <button type="button" class="pill-btn" onClick={(e) => { e.stopPropagation(); setSelectedRunId(t.run_id); }}>详情</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <PaginationBar
          total={paged.total}
          page={paged.page}
          pageSize={paged.pageSize}
          totalPages={paged.totalPages}
          onPageChange={setPage}
          onPageSizeChange={(sz) => { setPageSize(sz); setPage(1); }}
        />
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
