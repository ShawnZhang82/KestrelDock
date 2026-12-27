import { useEffect, useMemo, useState } from 'preact/hooks';
import { api, type MetricDefinitionView, type MetricSampleView } from '../../../lib/api';
import {
  buildMetricsQuery,
  buildSparklinePoints,
  formatMetricValue,
  groupMetricSeries,
  metricFreshness,
  unwrapMetricSample,
} from '../fleet-models';
import { PaginationControls, usePagination } from '../../../components/PaginationBar';

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function MetricsSection({ zh }: { zh: boolean }) {
  const [definitions, setDefinitions] = useState<MetricDefinitionView[]>([]);
  const [rows, setRows] = useState<unknown[]>([]);
  const [scopeLabel, setScopeLabel] = useState('LOCAL NODE ONLY');
  const [useFederated, setUseFederated] = useState(false);
  const [selectedName, setSelectedName] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<{ samples: MetricSampleView[]; meta: Record<string, unknown> } | null>(null);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyErr, setHistoryErr] = useState<string | null>(null);
  const [scaling, setScaling] = useState<Record<string, unknown> | null>(null);

  async function loadMetrics(fed = useFederated) {
    setBusy(true);
    setError(null);
    try {
      if (fed) {
        const res = await api.getFederatedMetrics('?limit=500');
        setRows(res.samples ?? []);
        setScopeLabel(`FEDERATED (${res['node_id'] ?? 'multi-node'})`);
      } else {
        const res = await api.getLatestMetrics('?limit=500');
        setRows(res.samples ?? []);
        setScopeLabel(`LOCAL NODE (${res.node_id || 'local'})`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void api.getMetricDefinitions().then((r) => setDefinitions(r.definitions ?? [])).catch(() => {});
    void loadMetrics(false);
  }, []);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => { void loadMetrics(useFederated); }, 10000);
    return () => window.clearInterval(id);
  }, [autoRefresh, useFederated]);

  const nowMs = Date.now();
  const unwrapped = useMemo(() => rows.map((r) => unwrapMetricSample(r as never)).filter((s): s is MetricSampleView => Boolean(s)), [rows]);
  const stats = useMemo(() => {
    const series = new Set(unwrapped.map((s) => `${s.name}|${s.subject?.kind}|${s.subject?.id}`));
    let fresh = 0, stale = 0, unknown = 0;
    for (const s of unwrapped) {
      const f = metricFreshness(s, nowMs);
      if (f === 'fresh') fresh++; else if (f === 'stale') stale++; else unknown++;
    }
    return { count: unwrapped.length, seriesCount: series.size, fresh, stale, unknown };
  }, [unwrapped, nowMs]);

  const groups = useMemo(() => groupMetricSeries(rows, selectedName).slice(0, 8), [rows, selectedName]);

  async function runHistory() {
    const built = buildMetricsQuery({ name: selectedName, limit: 500 });
    if (!built.ok) {
      setHistoryErr(built.error);
      return;
    }
    setHistoryBusy(true);
    setHistoryErr(null);
    try {
      const res = await api.getMetricSamples(built.query || '?limit=500');
      const items = (res.samples ?? []).map((r) => unwrapMetricSample(r)).filter((s): s is MetricSampleView => Boolean(s));
      setHistory({ samples: items, meta: { next_after_id: res.next_after_id, has_more: res.has_more } });
    } catch (err) {
      setHistoryErr(err instanceof Error ? err.message : String(err));
    } finally {
      setHistoryBusy(false);
    }
  }

  async function loadScaling() {
    try {
      setScaling(await api.getScalingRecommendations());
    } catch (err) {
      setScaling({ error: err instanceof Error ? err.message : String(err), recommendations: [] });
    }
  }

  const recentPg = usePagination(unwrapped, 10, [selectedName, useFederated]);
  const recommendations = Array.isArray(scaling?.['recommendations']) ? (scaling!['recommendations'] as Array<Record<string, unknown>>) : [];

  return (
    <div class="field-stack" data-metrics-section style={{ gap: '12px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <strong>指标监控 (Metrics)</strong>
            <span class="status-chip accent">{scopeLabel}</span>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <label style={{ fontSize: '12px', display: 'flex', gap: '4px', alignItems: 'center' }}>
              <input type="checkbox" checked={useFederated} onChange={(e) => { const v = (e.currentTarget as HTMLInputElement).checked; setUseFederated(v); void loadMetrics(v); }} />
              <span>联邦聚合 (/api/metrics/federated)</span>
            </label>
            <label style={{ fontSize: '12px', display: 'flex', gap: '4px', alignItems: 'center' }}>
              <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh((e.currentTarget as HTMLInputElement).checked)} />
              <span>自动刷新 (10s)</span>
            </label>
            <button type="button" class="pill-btn" disabled={busy} onClick={() => void loadMetrics(useFederated)}>{busy ? '刷新中…' : '刷新指标'}</button>
          </div>
        </div>
      </div>

      {error && <div class="status-chip err">{error}</div>}

      <div class="grid-cards">
        <div class="inline-card"><div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>样本数 (limit 500)</div><strong style={{ fontSize: '20px' }}>{stats.count}</strong></div>
        <div class="inline-card"><div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>独立序列数</div><strong style={{ fontSize: '20px' }}>{stats.seriesCount}</strong></div>
        <div class="inline-card"><div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>新鲜 / 过期 / 未知 TTL</div><strong style={{ fontSize: '18px' }}>{stats.fresh} / {stats.stale} / {stats.unknown}</strong></div>
        <div class="inline-card">
          <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>指标名过滤</div>
          <select class="field-select" style={{ marginTop: '6px' }} data-field="metric-name-filter" value={selectedName} onChange={(e) => setSelectedName((e.currentTarget as HTMLSelectElement).value)}>
            <option value="">全部指标 (All)</option>
            {definitions.map((d) => <option key={d.name} value={d.name}>{d.name} · {d.unit || ''}</option>)}
          </select>
        </div>
      </div>

      <div class="grid-cards" data-metric-charts>
        {groups.map((g) => (
          <div key={g.subjectKey} class="inline-card" data-metric-series={g.subjectKey} style={{ gap: '6px' }}>
            <div style={{ fontSize: '12px', fontWeight: 600 }} class="mono">{selectedName || '多指标'} · {g.subjectKey}</div>
            <svg viewBox="0 0 720 190" style={{ width: '100%', height: '150px', background: 'var(--bg-canvas)', borderRadius: '6px' }}>
              <polyline
                fill="none"
                stroke="var(--accent)"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                data-metric-polyline
                points={buildSparklinePoints(g.samples.map((s) => Number(s.value)))}
              />
            </svg>
            <div class="mono" style={{ fontSize: '10.5px', color: 'var(--text-muted)' }}>
              {g.samples.length} 点 · {g.samples[0]?.sampledAt || ''} → {g.samples[g.samples.length - 1]?.sampledAt || ''}
            </div>
          </div>
        ))}
      </div>

      <div class="inline-card">
        <strong style={{ fontSize: '13px' }}>最近样本表（分页显示已加载的 {unwrapped.length} 条样本）</strong>
        <div style={{ overflowX: 'auto', marginTop: '8px' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' }}>
            <thead>
              <tr style={{ textAlign: 'left', background: 'var(--bg-surface-2)' }}>
                {['Metric', 'Subject', '数值', '采样时间', '来源', '置信度 · 归因', '新鲜度'].map((h) => <th key={h} style={{ padding: '6px' }}>{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {recentPg.rows.map((s, i) => {
                const f = metricFreshness(s, nowMs);
                return (
                  <tr key={i} style={{ borderTop: '1px solid var(--border-subtle)' }}>
                    <td class="mono" style={{ padding: '5px 6px' }}>{s.name}</td>
                    <td class="mono" style={{ padding: '5px 6px' }}>{s.subject?.kind}:{s.subject?.id}</td>
                    <td style={{ padding: '5px 6px' }}>{formatMetricValue(s)}</td>
                    <td class="mono" style={{ padding: '5px 6px' }}>{s.sampledAt}</td>
                    <td style={{ padding: '5px 6px' }}>{s.source || '—'}</td>
                    <td style={{ padding: '5px 6px' }}>{s.confidence ?? '—'} · {s.attribution || '—'}</td>
                    <td><span class={`status-chip ${f === 'fresh' ? 'ok' : f === 'stale' ? 'warn' : ''}`}>{f}</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <PaginationControls p={recentPg} standalone />
      </div>

      <details class="inline-card">
        <summary style={{ cursor: 'pointer', fontSize: '13px', fontWeight: 600 }}>历史时序查询 (/api/metrics，支持 after_id 游标)</summary>
        <div style={{ marginTop: '8px', display: 'flex', gap: '8px', alignItems: 'center' }}>
          <span style={{ fontSize: '12px' }}>使用上方选中的指标名：{selectedName || '（全部）'}</span>
          <button type="button" class="pill-btn" disabled={historyBusy} onClick={() => void runHistory()}>查询历史样本</button>
        </div>
        {historyErr && <div class="status-chip err" style={{ marginTop: '6px' }}>{historyErr}</div>}
        {history && (
          <div style={{ marginTop: '8px', fontSize: '12px' }}>
            返回 {history.samples.length} 条 · next_after_id={String(history.meta['next_after_id'])} · has_more={String(history.meta['has_more'])}
            <pre class="mono" style={{ whiteSpace: 'pre-wrap', fontSize: '11px', maxHeight: '260px', overflowY: 'auto' }}>{JSON.stringify(history.samples.slice(0, 30), null, 2)}</pre>
          </div>
        )}
      </details>

      <details class="inline-card">
        <summary style={{ cursor: 'pointer', fontSize: '13px', fontWeight: 600 }}>集群扩缩容建议 (/api/scaling/recommendations)</summary>
        <div style={{ marginTop: '6px' }}><button type="button" class="pill-btn" onClick={() => void loadScaling()}>加载 / 刷新扩缩容建议</button></div>
        {scaling && (
          <div class="field-stack" style={{ marginTop: '8px', gap: '6px' }}>
            {recommendations.length === 0 && <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{String(scaling['error'] ?? '当前观测窗口下无扩缩容建议（可能样本窗口尚未积累足够数据）。')}</div>}
            {recommendations.map((r, i) => (
              <div key={i} style={{ border: '1px solid var(--border-subtle)', borderRadius: '6px', padding: '8px', fontSize: '12px' }}>
                <strong>{String(r['title'] || r['id'] || r['category'] || '')}</strong>
                <span class="status-chip warn" style={{ marginLeft: '6px' }}>{String(r['severity'] ?? '')}</span>
                {r['summary'] !== undefined && <div style={{ marginTop: '4px' }}>{String(r['summary'])}</div>}
                {r['recommended_action'] !== undefined && <div style={{ color: 'var(--text-muted)' }}>建议：{String(r['recommended_action'])}</div>}
              </div>
            ))}
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>生成受控建议提案数：{Array.isArray(scaling['proposals']) ? scaling['proposals'].length : 0}（只读查看不会自动执行变更）</div>
          </div>
        )}
      </details>
    </div>
  );
}
