import { useEffect, useMemo, useState } from 'preact/hooks';
import { api, type MetricDefinitionView, type MetricSampleView } from '../../../lib/api';
import {
  buildMetricsQuery,
  buildSparklinePoints,
  formatMetricValue,
  metricFreshness,
  unwrapMetricSample,
} from '../fleet-models';
import { PaginationControls, usePagination } from '../../../components/PaginationBar';
import { statusLabel, statusTone } from '../../../lib/labels';
import { WorkbenchSection } from '../../../components/WorkbenchLayout';
import { JsonViewer } from '../../../components/JsonViewer';

function fmtTs(iso?: string): string {
  if (!iso) return '—';
  return iso.replace('T', ' ').slice(0, 19);
}

export function MetricsSection({ zh }: { zh: boolean }) {
  const [definitions, setDefinitions] = useState<MetricDefinitionView[]>([]);
  const [rows, setRows] = useState<unknown[]>([]);
  const [scopeNodeId, setScopeNodeId] = useState('local');
  const [useFederated, setUseFederated] = useState(false);
  const [selectedName, setSelectedName] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<{ samples: MetricSampleView[]; meta: Record<string, unknown> } | null>(null);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyErr, setHistoryErr] = useState<string | null>(null);
  const [scaling, setScaling] = useState<Record<string, unknown> | null>(null);
  const [scalingBusy, setScalingBusy] = useState(false);

  async function loadMetrics(fed = useFederated) {
    setBusy(true);
    setError(null);
    try {
      if (fed) {
        const res = await api.getFederatedMetrics('?limit=500');
        setRows(res.samples ?? []);
        setScopeNodeId(String(res['node_id'] ?? 'fleet'));
      } else {
        const res = await api.getLatestMetrics('?limit=500');
        setRows(res.samples ?? []);
        setScopeNodeId(res.node_id || 'local');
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
  const unwrapped = useMemo(
    () => rows.map((r) => unwrapMetricSample(r as never)).filter((s): s is MetricSampleView => Boolean(s)),
    [rows],
  );
  const stats = useMemo(() => {
    const series = new Set(unwrapped.map((s) => `${s.name}|${s.subject?.kind}|${s.subject?.id}`));
    let fresh = 0, stale = 0, unknown = 0;
    for (const s of unwrapped) {
      const f = metricFreshness(s, nowMs);
      if (f === 'fresh') fresh++; else if (f === 'stale') stale++; else unknown++;
    }
    return { count: unwrapped.length, seriesCount: series.size, fresh, stale, unknown };
  }, [unwrapped, nowMs]);

  const groups = useMemo(() => {
    const byKey = new Map<string, { subjectKey: string; name: string; samples: MetricSampleView[] }>();
    for (const s of unwrapped) {
      if (selectedName && s.name !== selectedName) continue;
      const subj = `${s.subject?.kind ?? 'item'}:${s.subject?.id ?? 'local'}`;
      const key = `${s.name}|${subj}`;
      let g = byKey.get(key);
      if (!g) { g = { subjectKey: subj, name: s.name, samples: [] }; byKey.set(key, g); }
      g.samples.push(s);
    }
    const list = Array.from(byKey.values()).map((g) => ({
      subjectKey: g.subjectKey,
      name: g.name,
      samples: [...g.samples].sort((a, b) => String(a.sampledAt).localeCompare(String(b.sampledAt))),
    }));
    return (selectedName ? list : list.slice(0, 6));
  }, [unwrapped, selectedName]);
  const selectedUnit = definitions.find((d) => d.name === selectedName)?.unit || '';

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
    setScalingBusy(true);
    try {
      setScaling(await api.getScalingRecommendations());
    } catch (err) {
      setScaling({ error: err instanceof Error ? err.message : String(err), recommendations: [] });
    } finally {
      setScalingBusy(false);
    }
  }

  const recentPg = usePagination(unwrapped, 10, [selectedName, useFederated]);
  const recommendations = Array.isArray(scaling?.['recommendations']) ? (scaling!['recommendations'] as Array<Record<string, unknown>>) : [];

  return (
    <div class="field-stack" data-metrics-section style={{ gap: '16px' }}>
      <WorkbenchSection
        title={zh ? '指标监控概览' : 'Metrics Overview'}
        subtitle={zh ? '查看本机或联邦节点的指标时序趋势与最新样本' : 'Inspect metric trends and latest samples for the local node or the whole fleet'}
        actions={(
          <>
            <select
              class="compact-select"
              aria-label={zh ? '指标范围' : 'Metric scope'}
              value={useFederated ? 'fed' : 'local'}
              onChange={(e) => {
                const fed = (e.currentTarget as HTMLSelectElement).value === 'fed';
                setUseFederated(fed);
                void loadMetrics(fed);
              }}
            >
              <option value="local">{zh ? '本机指标' : 'Local node'}</option>
              <option value="fed">{zh ? '联邦全网指标' : 'Federated fleet'}</option>
            </select>
            <label style={{ fontSize: '12.5px', display: 'flex', gap: '5px', alignItems: 'center' }}>
              <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh((e.currentTarget as HTMLInputElement).checked)} />
              <span>{zh ? '每 10 秒自动刷新' : 'Auto-refresh (10s)'}</span>
            </label>
            <button type="button" class="pill-btn" disabled={busy} onClick={() => void loadMetrics(useFederated)}>
              {busy ? (zh ? '刷新中…' : 'Refreshing…') : (zh ? '刷新指标' : 'Refresh')}
            </button>
          </>
        )}
      >
        <div class="wb-info-note" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
          <span>{zh ? '数据范围' : 'Scope'}：<strong class="mono">{useFederated ? (zh ? `联邦全网（${scopeNodeId}）` : `Fleet (${scopeNodeId})`) : (zh ? `本机（${scopeNodeId}）` : `Local (${scopeNodeId})`)}</strong></span>
          <span>{zh ? '最多加载最近 500 条样本' : 'Up to latest 500 samples loaded'}</span>
        </div>

        <div class="wb-kpi-grid">
          <div class="wb-kpi wb-kpi-sub">
            <span class="wb-kpi-label">{zh ? '样本数量' : 'Samples'}</span>
            <strong class="wb-kpi-value">{stats.count}</strong>
          </div>
          <div class="wb-kpi wb-kpi-sub">
            <span class="wb-kpi-label">{zh ? '独立序列' : 'Series'}</span>
            <strong class="wb-kpi-value">{stats.seriesCount}</strong>
          </div>
          <div class="wb-kpi wb-kpi-sub">
            <span class="wb-kpi-label">{zh ? '新鲜样本' : 'Fresh samples'}</span>
            <strong class="wb-kpi-value ok">{stats.fresh}</strong>
          </div>
          <div class="wb-kpi wb-kpi-sub">
            <span class="wb-kpi-label">{zh ? '过期 / 未知样本' : 'Stale / unknown'}</span>
            <strong class={`wb-kpi-value ${stats.stale > 0 ? 'warn' : ''}`}>{stats.stale} / {stats.unknown}</strong>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <span class="field-label" style={{ flexShrink: 0 }}>{zh ? '指标筛选' : 'Metric'}</span>
          <select
            class="field-select"
            style={{ width: 'auto', flex: '1 1 260px', maxWidth: '440px' }}
            data-field="metric-name-filter"
            value={selectedName}
            onChange={(e) => setSelectedName((e.currentTarget as HTMLSelectElement).value)}
          >
            <option value="">{zh ? '全部指标' : 'All metrics'}</option>
            {definitions.map((d) => (
              <option key={d.name} value={d.name}>{d.name}{d.unit ? `（${d.unit}）` : ''}</option>
            ))}
          </select>
          {selectedUnit && <span class="status-chip accent">{selectedUnit}</span>}
        </div>
      </WorkbenchSection>

      {error && <div class="status-chip err" style={{ whiteSpace: 'normal' }}>{error}</div>}

      <WorkbenchSection
        title={zh ? '时序趋势图' : 'Trend Charts'}
        subtitle={zh ? `当前展示前 ${groups.length} 组匹配序列` : `Showing up to ${groups.length} matched series`}
      >
        <div class="wb-chart-grid" data-metric-charts>
          {groups.map((g) => {
            const last = g.samples[g.samples.length - 1];
            const values = g.samples.map((s) => Number(s.value)).filter((n) => Number.isFinite(n));
            const minV = values.length ? Math.min(...values) : null;
            const maxV = values.length ? Math.max(...values) : null;
            return (
              <div key={g.subjectKey} class="wb-kpi wb-kpi-sub" data-metric-series={g.subjectKey} style={{ gap: '10px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', flexWrap: 'wrap' }}>
                  <div style={{ minWidth: 0 }}>
                    <div class="mono" style={{ fontSize: '12.5px', fontWeight: 600 }}>{g.name}</div>
                    <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>{g.subjectKey}</div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: '18px', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{last ? formatMetricValue(last) : '—'}</div>
                    <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{zh ? '最新值' : 'Latest'}</div>
                  </div>
                </div>
                <svg viewBox="0 0 720 170" style={{ width: '100%', height: '160px', background: 'var(--bg-canvas)', borderRadius: '8px' }} preserveAspectRatio="none">
                  <line x1="0" y1="30" x2="720" y2="30" stroke="var(--border-subtle)" strokeWidth="1" strokeDasharray="4 4" />
                  <line x1="0" y1="85" x2="720" y2="85" stroke="var(--border-subtle)" strokeWidth="1" strokeDasharray="4 4" />
                  <line x1="0" y1="140" x2="720" y2="140" stroke="var(--border-subtle)" strokeWidth="1" strokeDasharray="4 4" />
                  <polyline
                    fill="none"
                    stroke="var(--accent)"
                    strokeWidth="3"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vector-effect="non-scaling-stroke"
                    data-metric-polyline
                    points={buildSparklinePoints(g.samples.map((s) => Number(s.value)))}
                  />
                </svg>
                <div class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                  <span>{zh ? '区间' : 'Range'}: {minV !== null ? minV.toFixed(2) : '—'} ~ {maxV !== null ? maxV.toFixed(2) : '—'}</span>
                  <span>{g.samples.length} {zh ? '点' : 'pts'}</span>
                </div>
                <div class="mono" style={{ fontSize: '10.5px', color: 'var(--text-muted)' }}>
                  {fmtTs(g.samples[0]?.sampledAt)} → {fmtTs(g.samples[g.samples.length - 1]?.sampledAt)}
                </div>
              </div>
            );
          })}
          {groups.length === 0 && (
            <div class="wb-info-note" style={{ gridColumn: '1 / -1' }}>
              {zh ? '当前筛选条件下没有可绘制的指标序列样本。' : 'No metric series available for the current filter.'}
            </div>
          )}
        </div>
      </WorkbenchSection>

      <WorkbenchSection
        title={zh ? '最近样本' : 'Latest Samples'}
        subtitle={zh ? `已加载 ${unwrapped.length} 条样本` : `${unwrapped.length} samples loaded`}
        className=""
      >
        <div class="wb-scroll-x">
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ textAlign: 'left' }}>
                {(zh
                  ? ['指标', '对象', '数值', '采样时间', '来源', '置信度', '新鲜度']
                  : ['Metric', 'Subject', 'Value', 'Sampled at', 'Source', 'Confidence', 'Freshness']
                ).map((h) => <th key={h}>{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {recentPg.rows.length === 0 && (
                <tr><td colSpan={7} style={{ textAlign: 'center', color: 'var(--text-muted)' }}>{zh ? '暂无样本' : 'No samples'}</td></tr>
              )}
              {recentPg.rows.map((s, i) => {
                const f = metricFreshness(s, nowMs);
                return (
                  <tr key={i}>
                    <td class="mono">{s.name}</td>
                    <td class="mono" style={{ maxWidth: '240px' }} title={`${s.subject?.kind}:${s.subject?.id}`}>{s.subject?.kind}:{s.subject?.id}</td>
                    <td>{formatMetricValue(s)}</td>
                    <td class="mono">{fmtTs(s.sampledAt)}</td>
                    <td>{s.source || '—'}</td>
                    <td class="mono">{s.confidence ?? '—'}</td>
                    <td><span class={`status-chip ${statusTone(f) || (f === 'fresh' ? 'ok' : f === 'stale' ? 'warn' : '')}`}>{statusLabel(f, zh)}</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <PaginationControls p={recentPg} />
      </WorkbenchSection>

      <div class="wb-card-grid">
        <WorkbenchSection title={zh ? '历史样本查询' : 'Historical Query'} subtitle={zh ? '按上方选中的指标查询历史时序样本' : 'Query historical samples for the selected metric'}>
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
            {zh ? '当前指标：' : 'Metric: '}<span class="mono">{selectedName || (zh ? '全部指标' : 'All metrics')}</span>
          </div>
          <div>
            <button type="button" class="pill-btn primary" disabled={historyBusy} onClick={() => void runHistory()}>
              {historyBusy ? (zh ? '查询中…' : 'Querying…') : (zh ? '查询历史样本' : 'Query samples')}
            </button>
          </div>
          {historyErr && <div class="status-chip err" style={{ whiteSpace: 'normal' }}>{historyErr}</div>}
          {history && (
            <div class="field-stack" style={{ fontSize: '12.5px' }}>
              <div>
                {zh ? '返回' : 'Returned'} <strong>{history.samples.length}</strong> {zh ? '条' : 'items'}
                {' · '}{zh ? '游标' : 'Cursor'} <span class="mono">{String(history.meta['next_after_id'] ?? '—')}</span>
              </div>
              <details>
                <summary style={{ cursor: 'pointer', color: 'var(--accent)', fontSize: '12px' }}>{zh ? '查看样本数据明细' : 'View sample payload'}</summary>
                <JsonViewer value={history.samples.slice(0, 30)} zh={zh} title={zh ? '指标样本 JSON' : 'Metric samples JSON'} maxHeight={280} />
              </details>
            </div>
          )}
        </WorkbenchSection>

        <WorkbenchSection title={zh ? '扩缩容建议' : 'Scaling Advice'} subtitle={zh ? '基于指标窗口生成的只读容量建议（不会自动执行）' : 'Read-only capacity recommendations (never auto-executed)'}>
          <div>
            <button type="button" class="pill-btn" disabled={scalingBusy} onClick={() => void loadScaling()}>
              {scalingBusy ? (zh ? '加载中…' : 'Loading…') : (zh ? '加载扩缩容建议' : 'Load recommendations')}
            </button>
          </div>
          {scaling && (
            <div class="field-stack" style={{ gap: '8px' }}>
              {recommendations.length === 0 && (
                <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
                  {String(scaling['error'] ?? (zh ? '当前观测窗口暂无扩缩容建议（样本积累不足或负载平稳）。' : 'No scaling recommendations in the current window.'))}
                </div>
              )}
              {recommendations.map((r, i) => {
                const sev = String(r['severity'] ?? 'info');
                return (
                  <div key={i} class="wb-kpi wb-kpi-sub" style={{ padding: '10px 12px', gap: '6px' }}>
                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                      <span class={`status-chip ${sev === 'critical' || sev === 'high' ? 'warn' : 'accent'}`}>{statusLabel(sev, zh)}</span>
                      <strong style={{ fontSize: '13px' }}>{String(r['title'] || r['id'] || r['category'] || '')}</strong>
                    </div>
                    {r['summary'] !== undefined && <div style={{ fontSize: '12px' }}>{String(r['summary'])}</div>}
                    {r['recommended_action'] !== undefined && (
                      <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '建议：' : 'Advice: '}{String(r['recommended_action'])}</div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </WorkbenchSection>
      </div>
    </div>
  );
}
