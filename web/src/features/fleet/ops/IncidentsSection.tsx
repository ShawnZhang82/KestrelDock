import { useEffect, useState } from 'preact/hooks';
import { api, type IncidentDetailView, type IncidentSummary } from '../../../lib/api';
import { INCIDENT_CATEGORIES, INCIDENT_SEVERITIES, INCIDENT_STATUSES, buildIncidentsQuery, normalizeIncidentsPage } from '../fleet-models';
import { PaginationControls, usePagination } from '../../../components/PaginationBar';
import { JsonViewer } from '../../../components/JsonViewer';

function sevTone(s?: string): string {
  if (s === 'critical' || s === 'error') return 'err';
  if (s === 'warning') return 'warn';
  return '';
}

export function IncidentsSection({ zh, initialOpenIncidents: _initialOpen }: { zh: boolean; initialOpenIncidents?: IncidentSummary[] }) {
  const [status, setStatus] = useState('open');
  const [category, setCategory] = useState('');
  const [severity, setSeverity] = useState('');
  const [resourceId, setResourceId] = useState('');
  const [items, setItems] = useState<IncidentDetailView[]>([]);
  const [pageInfo, setPageInfo] = useState({ nextAfterId: 0, hasMore: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastFetched, setLastFetched] = useState('');
  const [detail, setDetail] = useState<IncidentDetailView | null>(null);
  const [hygiene, setHygiene] = useState<Record<string, unknown> | null>(null);

  async function load(reset: boolean) {
    const built = buildIncidentsQuery({
      status, category, severity, resourceId, limit: 100,
      afterId: reset ? '' : pageInfo.nextAfterId,
    });
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.getIncidents(built.query);
      const page = normalizeIncidentsPage(res);
      setPageInfo({ nextAfterId: page.nextAfterId, hasMore: page.hasMore });
      setItems((prev) => {
        if (reset) return page.items;
        const ids = new Set(prev.map((i) => i.id));
        return [...prev, ...page.items.filter((i) => !ids.has(i.id))];
      });
      setLastFetched(new Date().toLocaleString());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void load(true);
  }, []);

  const itemsPg = usePagination(items, 10);

  async function openDetail(id: number) {
    setError(null);
    try {
      const res = await api.getIncidentDetail(id);
      setDetail(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function loadHygiene() {
    try {
      setHygiene(await api.getHygiene());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div class="field-stack" data-incidents-section style={{ gap: '12px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <div>
            <strong>{zh ? '告警事件中心（只读审计视图）' : 'Incidents (Read-only)'}</strong>
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>后端仅提供只读查询接口（与 v2 一致）；状态确认与解决由受控 Ops 策略与审批流处理。</div>
          </div>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            {lastFetched && <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>更新于 {lastFetched}</span>}
            <button type="button" class="pill-btn" disabled={busy} onClick={() => void load(true)}>{busy ? '加载中…' : '刷新'}</button>
          </div>
        </div>
        <div class="agent-form-grid" style={{ marginTop: '8px' }}>
          <label class="field-group">
            <span class="field-label">status</span>
            <select class="field-select" data-field="inc-status" value={status} onChange={(e) => setStatus((e.currentTarget as HTMLSelectElement).value)}>
              <option value="all">全部状态 (all)</option>
              {INCIDENT_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">category</span>
            <select class="field-select" data-field="inc-category" value={category} onChange={(e) => setCategory((e.currentTarget as HTMLSelectElement).value)}>
              <option value="">全部类别 (all)</option>
              {INCIDENT_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">severity</span>
            <select class="field-select" data-field="inc-severity" value={severity} onChange={(e) => setSeverity((e.currentTarget as HTMLSelectElement).value)}>
              <option value="">全部严重度 (all)</option>
              {INCIDENT_SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">resource_id</span>
            <div style={{ display: 'flex', gap: '6px' }}>
              <input class="field-input mono" value={resourceId} onInput={(e) => setResourceId((e.currentTarget as HTMLInputElement).value)} placeholder="可选资源 ID" />
              <button type="button" class="pill-btn primary" data-inc-apply disabled={busy} onClick={() => void load(true)}>应用筛选</button>
            </div>
          </label>
        </div>
      </div>

      {error && <div class="status-chip err" style={{ whiteSpace: 'normal' }}>{error}</div>}

      <div class="inline-card" style={{ padding: 0, overflow: 'hidden' }}>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', fontSize: '12px', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ textAlign: 'left', background: 'var(--bg-surface-2)' }}>
                {['标题 (titleCode)', '状态', '严重度', '类别', '资源 / 节点', '次数', '最近发生', ''].map((h) => (
                  <th key={h} style={{ padding: '8px', borderBottom: '1px solid var(--border-subtle)' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {itemsPg.total === 0 && (
                <tr><td colSpan={8} style={{ padding: '14px', textAlign: 'center', color: 'var(--text-muted)' }}>{busy ? '加载中…' : '当前筛选下无告警事件'}</td></tr>
              )}
              {itemsPg.rows.map((it) => (
                <tr key={it.id} data-incident-row={it.id} style={{ borderTop: '1px solid var(--border-subtle)' }}>
                  <td style={{ padding: '7px 8px' }}>
                    <button type="button" class="pill-btn" data-incident-open={it.id} onClick={() => void openDetail(it.id)}>{it.titleCode}</button>
                  </td>
                  <td><span class={`status-chip ${it.status === 'open' ? 'warn' : 'ok'}`}>{it.status}</span></td>
                  <td><span class={`status-chip ${sevTone(it.severity)}`}>{it.severity}</span></td>
                  <td>{it.category}</td>
                  <td class="mono" style={{ fontSize: '11px' }}>{it.resource?.id || it.nodeId || '—'}</td>
                  <td>{it.occurrenceCount ?? '—'}</td>
                  <td class="mono" style={{ fontSize: '11px' }}>{it.lastSeenAt || '—'}</td>
                  <td><button type="button" class="pill-btn" onClick={() => void openDetail(it.id)}>详情</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <PaginationControls p={itemsPg} />
        {pageInfo.hasMore && (
          <div style={{ padding: '8px', textAlign: 'center', borderTop: '1px solid var(--border-subtle)' }}>
            <button type="button" class="pill-btn" disabled={busy} onClick={() => void load(false)}>加载更多 (after_id)</button>
          </div>
        )}
      </div>

      <details class="inline-card" onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open && !hygiene) void loadHygiene(); }}>
        <summary style={{ cursor: 'pointer', fontSize: '13px', fontWeight: 600 }}>Hygiene 运行时卫生报告 (GET /api/hygiene)</summary>
        {hygiene
          ? <JsonViewer value={hygiene} zh={zh} maxHeight={320} />
          : <div style={{ fontSize: '12px', color: 'var(--text-secondary)', padding: '8px 0' }}>{zh ? '点击展开加载…' : 'Click to load…'}</div>}
      </details>

      {detail && (
        <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setDetail(null); }}>
          <div class="kdk-modal-card" data-incident-detail={detail.id} style={{ maxWidth: '860px', width: '95vw', maxHeight: '88vh', overflowY: 'auto', background: 'var(--bg-surface)' }}>
            <div class="inline-card-head">
              <strong>{detail.titleCode}</strong>
              <button type="button" class="pill-btn" data-close-incident-detail onClick={() => setDetail(null)}>✕</button>
            </div>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }}>
              <span class={`status-chip ${detail.status === 'open' ? 'warn' : 'ok'}`}>{detail.status}</span>
              <span class={`status-chip ${sevTone(detail.severity)}`}>{detail.severity}</span>
              <span class="status-chip">{detail.category}</span>
              <span class="status-chip">resource: {detail.resource?.kind ?? '?'}:{detail.resource?.id ?? '?'}</span>
              <span class="status-chip">出现 {detail.occurrenceCount ?? 1} 次</span>
            </div>
            <div class="field-stack mono" style={{ marginTop: '10px', gap: '3px', fontSize: '11.5px', color: 'var(--text-muted)' }}>
              <div>firstSeenAt: {detail.firstSeenAt} · lastSeenAt: {detail.lastSeenAt}</div>
              {detail.nodeId && <div>nodeId: {detail.nodeId}</div>}
              {detail.runId && <div>runId: {detail.runId}</div>}
              {detail.traceId && <div>traceId: {detail.traceId}</div>}
              {detail.acknowledgedAt && <div>acknowledgedAt: {detail.acknowledgedAt}</div>}
              {detail.resolvedAt && <div>resolvedAt: {detail.resolvedAt} by {detail.resolvedBy} ({detail.resolutionCode})</div>}
            </div>
            <strong style={{ display: 'block', marginTop: '12px', fontSize: '13px' }}>证据链 ({detail.evidence?.length ?? 0})</strong>
            <div class="field-stack" style={{ marginTop: '6px', gap: '6px' }}>
              {(detail.evidence ?? []).map((ev, i) => (
                <div key={i} style={{ border: '1px solid var(--border-subtle)', borderRadius: '6px', padding: '8px', fontSize: '11.5px' }}>
                  <div>{ev.occurredAt} · {ev.severity} · <span class="mono">{ev.summaryCode || ev.eventType}</span></div>
                  {ev.details && <JsonViewer value={ev.details} zh={zh} compact defaultDepth={0} maxHeight={220} />}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
