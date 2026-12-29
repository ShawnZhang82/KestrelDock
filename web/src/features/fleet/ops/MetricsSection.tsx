import { useEffect, useMemo, useState } from 'preact/hooks';
import { api, type MetricDefinitionView, type MetricSampleView, type NodeSummary } from '../../../lib/api';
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

type PresetId = 'cpu_mem' | 'disk' | 'queue_task' | 'model';
type WindowId = '1h' | '6h' | '24h' | '7d';

const METRIC_LABELS: Record<string, { zh: string; en: string }> = {
  'node.cpu.load_average_1m_per_core': { zh: '每核 CPU 负载 (1m)', en: 'CPU Load / Core (1m)' },
  'node.cpu.load_average_1m': { zh: 'CPU 1 分钟负载', en: 'CPU Load (1m)' },
  'node.memory.used_percent': { zh: '内存占用率', en: 'Memory Usage' },
  'node.process.rss_bytes': { zh: 'KDK 进程内存 (RSS)', en: 'KDK Process RSS' },
  'node.disk.used_percent': { zh: '磁盘占用率', en: 'Disk Usage' },
  'node.disk.available_bytes': { zh: '可用磁盘空间', en: 'Disk Available' },
  'queue.depth': { zh: '队列排队任务数', en: 'Queue Depth' },
  'task.total_ms': { zh: '任务总耗时', en: 'Task Duration' },
  'task.queue_wait_ms': { zh: '队列等待耗时', en: 'Queue Wait' },
  'task.ttft_ms': { zh: '首字延迟 (TTFT)', en: 'TTFT Latency' },
  'task.tokens_per_second': { zh: '生成吞吐 (tok/s)', en: 'Throughput (tok/s)' },
  'backend.latency_ms': { zh: '模型后端延迟', en: 'Backend Latency' },
};

const PRESETS: ReadonlyArray<{ id: PresetId; zh: string; en: string; metrics: readonly string[] }> = [
  {
    id: 'cpu_mem',
    zh: 'CPU 与内存',
    en: 'CPU & Memory',
    metrics: ['node.cpu.load_average_1m_per_core', 'node.memory.used_percent', 'node.process.rss_bytes'],
  },
  {
    id: 'disk',
    zh: '磁盘水位',
    en: 'Disk Usage',
    metrics: ['node.disk.used_percent', 'node.disk.available_bytes'],
  },
  {
    id: 'queue_task',
    zh: '队列与任务耗时',
    en: 'Queue & Task Latency',
    metrics: ['queue.depth', 'task.total_ms', 'task.queue_wait_ms'],
  },
  {
    id: 'model',
    zh: '模型吞吐与延迟',
    en: 'Model Performance',
    metrics: ['backend.latency_ms', 'task.ttft_ms', 'task.tokens_per_second'],
  },
];

const WINDOW_MS: Record<WindowId, number> = {
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
};

function fmtTs(iso?: string): string {
  if (!iso) return '—';
  return iso.replace('T', ' ').slice(0, 19);
}

function fmtBytes(bytes?: number | null): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function metricDisplayName(name: string, zh: boolean): string {
  const m = METRIC_LABELS[name];
  return m ? (zh ? m.zh : m.en) : name;
}

interface NodeResourceRow {
  nodeId: string;
  cpuPerCore: number | null;
  memPct: number | null;
  diskPct: number | null;
  diskAvailBytes: number | null;
  rssBytes: number | null;
  lastSampledAt: string | null;
  online?: boolean;
}

export function MetricsSection({ zh, nodes = [] }: { zh: boolean; nodes?: NodeSummary[] }) {
  const [latestRows, setLatestRows] = useState<unknown[]>([]);
  const [trendSamples, setTrendSamples] = useState<MetricSampleView[]>([]);
  const [scopeNodeId, setScopeNodeId] = useState('local');
  const [useFederated, setUseFederated] = useState(nodes.length > 0);
  const [preset, setPreset] = useState<PresetId>('cpu_mem');
  const [windowId, setWindowId] = useState<WindowId>('24h');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [busy, setBusy] = useState(false);
  const [trendBusy, setTrendBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Advanced diagnostics (lazy-loaded only when expanded)
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [definitions, setDefinitions] = useState<MetricDefinitionView[]>([]);
  const [selectedName, setSelectedName] = useState('');
  const [history, setHistory] = useState<{ samples: MetricSampleView[]; meta: Record<string, unknown> } | null>(null);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyErr, setHistoryErr] = useState<string | null>(null);
  const [scaling, setScaling] = useState<Record<string, unknown> | null>(null);
  const [scalingBusy, setScalingBusy] = useState(false);

  async function loadLatest(fed = useFederated) {
    setBusy(true);
    setError(null);
    try {
      if (fed) {
        const res = await api.getFederatedMetrics('?limit=500');
        setLatestRows(res.samples ?? []);
        setScopeNodeId(String(res['node_id'] ?? 'fleet'));
      } else {
        const res = await api.getLatestMetrics('?limit=500');
        setLatestRows(res.samples ?? []);
        setScopeNodeId(res.node_id || 'local');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function loadTrends(targetPreset = preset, targetWin = windowId) {
    const def = PRESETS.find((p) => p.id === targetPreset) ?? PRESETS[0]!;
    const sinceIso = new Date(Date.now() - WINDOW_MS[targetWin]).toISOString();
    setTrendBusy(true);
    try {
      const results = await Promise.all(
        def.metrics.map((name) =>
          api
            .getMetricSamples(`?name=${encodeURIComponent(name)}&since=${encodeURIComponent(sinceIso)}&limit=300`)
            .then((res) => (res.samples ?? []).map((r) => unwrapMetricSample(r)).filter((s): s is MetricSampleView => Boolean(s)))
            .catch(() => [] as MetricSampleView[]),
        ),
      );
      setTrendSamples(results.flat());
    } finally {
      setTrendBusy(false);
    }
  }

  useEffect(() => {
    void loadLatest(useFederated);
    void loadTrends(preset, windowId);
    // Quietly fetch scaling advice so active recommendations surface automatically without clutter
    void api.getScalingRecommendations().then(setScaling).catch(() => {});
  }, []);

  useEffect(() => {
    void loadTrends(preset, windowId);
  }, [preset, windowId]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => {
      void loadLatest(useFederated);
      void loadTrends(preset, windowId);
    }, 15_000);
    return () => window.clearInterval(id);
  }, [autoRefresh, useFederated, preset, windowId]);

  useEffect(() => {
    if (!advancedOpen || definitions.length > 0) return;
    void api.getMetricDefinitions().then((r) => setDefinitions(r.definitions ?? [])).catch(() => {});
  }, [advancedOpen, definitions.length]);

  const nowMs = Date.now();
  const unwrappedLatest = useMemo(
    () => latestRows.map((r) => unwrapMetricSample(r as never)).filter((s): s is MetricSampleView => Boolean(s)),
    [latestRows],
  );

  // Build per-node resource matrix from latest samples + known fleet nodes
  const nodeRows = useMemo<NodeResourceRow[]>(() => {
    const map = new Map<string, NodeResourceRow>();
    const ensure = (nodeId: string): NodeResourceRow => {
      let row = map.get(nodeId);
      if (!row) {
        row = { nodeId, cpuPerCore: null, memPct: null, diskPct: null, diskAvailBytes: null, rssBytes: null, lastSampledAt: null };
        map.set(nodeId, row);
      }
      return row;
    };
    for (const n of nodes) {
      const r = ensure(n.id);
      r.online = n.online;
    }
    for (const s of unwrappedLatest) {
      if (s.subject?.kind !== 'node') continue;
      const nid = String(s.subject.id || scopeNodeId || 'local');
      const r = ensure(nid);
      const val = Number(s.value);
      if (!Number.isFinite(val)) continue;
      if (!r.lastSampledAt || String(s.sampledAt) > r.lastSampledAt) r.lastSampledAt = s.sampledAt;
      if (s.name === 'node.cpu.load_average_1m_per_core') r.cpuPerCore = val;
      else if (s.name === 'node.memory.used_percent') r.memPct = val;
      else if (s.name === 'node.disk.used_percent') r.diskPct = val;
      else if (s.name === 'node.disk.available_bytes') r.diskAvailBytes = val;
      else if (s.name === 'node.process.rss_bytes') r.rssBytes = val;
    }
    return Array.from(map.values()).sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  }, [unwrappedLatest, nodes, scopeNodeId]);

  const kpis = useMemo(() => {
    let maxCpu: { val: number; node: string } | null = null;
    let maxMem: { val: number; node: string } | null = null;
    let maxDisk: { val: number; node: string } | null = null;
    for (const r of nodeRows) {
      if (r.cpuPerCore !== null && (!maxCpu || r.cpuPerCore > maxCpu.val)) maxCpu = { val: r.cpuPerCore, node: r.nodeId };
      if (r.memPct !== null && (!maxMem || r.memPct > maxMem.val)) maxMem = { val: r.memPct, node: r.nodeId };
      if (r.diskPct !== null && (!maxDisk || r.diskPct > maxDisk.val)) maxDisk = { val: r.diskPct, node: r.nodeId };
    }
    let queueDepth: number | null = null;
    let latestLatencyMs: number | null = null;
    for (const s of unwrappedLatest) {
      const val = Number(s.value);
      if (!Number.isFinite(val)) continue;
      if (s.name === 'queue.depth') queueDepth = Math.max(queueDepth ?? 0, val);
      if ((s.name === 'backend.latency_ms' || s.name === 'task.total_ms') && latestLatencyMs === null) {
        latestLatencyMs = val;
      }
    }
    return { maxCpu, maxMem, maxDisk, queueDepth, latestLatencyMs };
  }, [nodeRows, unwrappedLatest]);

  // Combine real historical time-series samples with latest samples (fallback if no history yet)
  const trendGroups = useMemo(() => {
    const def = PRESETS.find((p) => p.id === preset) ?? PRESETS[0]!;
    const allowed = new Set<string>(def.metrics);
    const source = trendSamples.length > 0 ? trendSamples : unwrappedLatest.filter((s) => allowed.has(s.name));
    const byKey = new Map<string, { subjectKey: string; name: string; samples: MetricSampleView[] }>();
    for (const s of source) {
      if (!allowed.has(s.name)) continue;
      if (selectedNodeId && s.subject?.kind === 'node' && s.subject.id !== selectedNodeId) continue;
      const subj = `${s.subject?.kind ?? 'item'}:${s.subject?.id ?? 'local'}`;
      const key = `${s.name}|${subj}`;
      let g = byKey.get(key);
      if (!g) {
        g = { subjectKey: subj, name: s.name, samples: [] };
        byKey.set(key, g);
      }
      g.samples.push(s);
    }
    return Array.from(byKey.values())
      .map((g) => ({
        subjectKey: g.subjectKey,
        name: g.name,
        samples: [...g.samples].sort((a, b) => String(a.sampledAt).localeCompare(String(b.sampledAt))),
      }))
      .slice(0, 6);
  }, [trendSamples, unwrappedLatest, preset, selectedNodeId]);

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

  const recommendations = Array.isArray(scaling?.['recommendations'])
    ? (scaling!['recommendations'] as Array<Record<string, unknown>>)
    : [];
  const recentPg = usePagination(
    selectedName ? unwrappedLatest.filter((s) => s.name === selectedName) : unwrappedLatest,
    10,
    [selectedName, useFederated],
  );

  return (
    <div class="field-stack" data-metrics-section style={{ gap: '16px' }}>
      <WorkbenchSection
        title={zh ? '集群运行健康概览' : 'Cluster Resource Overview'}
        subtitle={zh ? '一眼查看节点 CPU、内存、磁盘水位与任务队列压力' : 'At-a-glance CPU, memory, disk pressure, and queue status across nodes'}
        actions={(
          <>
            <select
              class="compact-select"
              aria-label={zh ? '监控范围' : 'Scope'}
              value={useFederated ? 'fed' : 'local'}
              onChange={(e) => {
                const fed = (e.currentTarget as HTMLSelectElement).value === 'fed';
                setUseFederated(fed);
                void loadLatest(fed);
              }}
            >
              <option value="fed">{zh ? '联邦全网节点' : 'Federated fleet'}</option>
              <option value="local">{zh ? '仅当前节点' : 'Local node only'}</option>
            </select>
            <label style={{ fontSize: '12.5px', display: 'flex', gap: '5px', alignItems: 'center' }}>
              <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh((e.currentTarget as HTMLInputElement).checked)} />
              <span>{zh ? '每 15 秒刷新' : 'Auto (15s)'}</span>
            </label>
            <button
              type="button"
              class="pill-btn"
              disabled={busy || trendBusy}
              onClick={() => { void loadLatest(useFederated); void loadTrends(preset, windowId); }}
            >
              {busy ? (zh ? '刷新中…' : 'Refreshing…') : (zh ? '刷新' : 'Refresh')}
            </button>
          </>
        )}
      >
        <div class="wb-kpi-grid">
          <div class="wb-kpi wb-kpi-sub">
            <span class="wb-kpi-label">{zh ? '最高 CPU 负载（每核）' : 'Peak CPU Load / Core'}</span>
            <strong class={`wb-kpi-value ${kpis.maxCpu && kpis.maxCpu.val >= 1.2 ? 'err' : kpis.maxCpu && kpis.maxCpu.val >= 0.8 ? 'warn' : 'ok'}`}>
              {kpis.maxCpu ? kpis.maxCpu.val.toFixed(2) : '—'}
            </strong>
            <span class="wb-kpi-hint mono">{kpis.maxCpu ? kpis.maxCpu.node : (zh ? '等待节点采样' : 'Awaiting samples')}</span>
          </div>
          <div class="wb-kpi wb-kpi-sub">
            <span class="wb-kpi-label">{zh ? '最高内存水位' : 'Peak Memory Used'}</span>
            <strong class={`wb-kpi-value ${kpis.maxMem && kpis.maxMem.val >= 90 ? 'err' : kpis.maxMem && kpis.maxMem.val >= 80 ? 'warn' : ''}`}>
              {kpis.maxMem ? `${kpis.maxMem.val.toFixed(1)}%` : '—'}
            </strong>
            {kpis.maxMem && (
              <div class={`wb-progress ${kpis.maxMem.val >= 80 ? 'warn' : 'ok'}`}>
                <div style={{ width: `${Math.min(100, Math.max(0, kpis.maxMem.val))}%` }} />
              </div>
            )}
            <span class="wb-kpi-hint mono">{kpis.maxMem ? kpis.maxMem.node : '—'}</span>
          </div>
          <div class="wb-kpi wb-kpi-sub">
            <span class="wb-kpi-label">{zh ? '最高磁盘水位' : 'Peak Disk Used'}</span>
            <strong class={`wb-kpi-value ${kpis.maxDisk && kpis.maxDisk.val >= 90 ? 'err' : kpis.maxDisk && kpis.maxDisk.val >= 80 ? 'warn' : ''}`}>
              {kpis.maxDisk ? `${kpis.maxDisk.val.toFixed(1)}%` : '—'}
            </strong>
            {kpis.maxDisk && (
              <div class={`wb-progress ${kpis.maxDisk.val >= 80 ? 'warn' : 'ok'}`}>
                <div style={{ width: `${Math.min(100, Math.max(0, kpis.maxDisk.val))}%` }} />
              </div>
            )}
            <span class="wb-kpi-hint mono">{kpis.maxDisk ? kpis.maxDisk.node : '—'}</span>
          </div>
          <div class="wb-kpi wb-kpi-sub">
            <span class="wb-kpi-label">{zh ? '队列排队 / 最近延迟' : 'Queue / Latency'}</span>
            <strong class={`wb-kpi-value ${(kpis.queueDepth ?? 0) > 5 ? 'warn' : 'ok'}`}>
              {kpis.queueDepth !== null ? `${kpis.queueDepth} ${zh ? '排队' : 'queued'}` : (zh ? '空闲' : 'Idle')}
            </strong>
            <span class="wb-kpi-hint">
              {kpis.latestLatencyMs !== null
                ? `${zh ? '最近响应' : 'Recent'}: ${kpis.latestLatencyMs >= 1000 ? `${(kpis.latestLatencyMs / 1000).toFixed(1)}s` : `${Math.round(kpis.latestLatencyMs)}ms`}`
                : (zh ? '暂无延迟样本' : 'No latency samples')}
            </span>
          </div>
        </div>

        {recommendations.length > 0 && (
          <div class="field-stack" style={{ gap: '8px', marginTop: '4px' }}>
            {recommendations.map((r, i) => {
              const sev = String(r['severity'] ?? 'info');
              return (
                <div key={i} class="wb-info-note" style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <span class={`status-chip ${sev === 'critical' || sev === 'high' ? 'warn' : 'accent'}`}>{zh ? '容量建议' : 'Advice'}</span>
                  <strong>{String(r['title'] || r['category'] || '')}</strong>
                  <span>{String(r['summary'] || r['recommended_action'] || '')}</span>
                </div>
              );
            })}
          </div>
        )}
      </WorkbenchSection>

      {error && <div class="status-chip err" style={{ whiteSpace: 'normal' }}>{error}</div>}

      <WorkbenchSection
        title={zh ? '节点资源对比' : 'Node Resource Matrix'}
        subtitle={zh ? '点击任意节点行可筛选下方趋势图；再次点击恢复全部节点' : 'Click any node row to filter trend charts below'}
      >
        <div class="wb-scroll-x">
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ textAlign: 'left' }}>
                <th>{zh ? '节点' : 'Node'}</th>
                <th>{zh ? 'CPU 负载/核' : 'CPU / Core'}</th>
                <th style={{ minWidth: '150px' }}>{zh ? '内存占用' : 'Memory'}</th>
                <th style={{ minWidth: '150px' }}>{zh ? '磁盘占用' : 'Disk'}</th>
                <th>{zh ? '进程 RSS' : 'Process RSS'}</th>
                <th>{zh ? '最近采样' : 'Sampled at'}</th>
              </tr>
            </thead>
            <tbody>
              {nodeRows.length === 0 && (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', color: 'var(--text-muted)' }}>
                    {zh ? '暂无节点资源采样，请稍候或点击刷新。' : 'No node resource samples yet.'}
                  </td>
                </tr>
              )}
              {nodeRows.map((r) => {
                const selected = selectedNodeId === r.nodeId;
                return (
                  <tr
                    key={r.nodeId}
                    onClick={() => setSelectedNodeId((prev) => (prev === r.nodeId ? null : r.nodeId))}
                    style={{ cursor: 'pointer', background: selected ? 'var(--bg-subtle)' : undefined }}
                  >
                    <td class="mono">
                      <strong>{r.nodeId}</strong>
                      {selected && <span class="status-chip accent" style={{ marginLeft: '6px' }}>{zh ? '已选' : 'Filtered'}</span>}
                    </td>
                    <td class="mono">
                      {r.cpuPerCore !== null ? (
                        <span class={r.cpuPerCore >= 1.2 ? 'status-chip err' : r.cpuPerCore >= 0.8 ? 'status-chip warn' : ''}>
                          {r.cpuPerCore.toFixed(2)}
                        </span>
                      ) : '—'}
                    </td>
                    <td>
                      {r.memPct !== null ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                          <span class="mono" style={{ fontSize: '12px' }}>{r.memPct.toFixed(1)}%</span>
                          <div class={`wb-progress ${r.memPct >= 80 ? 'warn' : 'ok'}`}>
                            <div style={{ width: `${Math.min(100, Math.max(0, r.memPct))}%` }} />
                          </div>
                        </div>
                      ) : '—'}
                    </td>
                    <td>
                      {r.diskPct !== null ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                          <span class="mono" style={{ fontSize: '12px' }}>
                            {r.diskPct.toFixed(1)}% {r.diskAvailBytes !== null ? `(${zh ? '余' : 'free'} ${fmtBytes(r.diskAvailBytes)})` : ''}
                          </span>
                          <div class={`wb-progress ${r.diskPct >= 85 ? 'warn' : 'ok'}`}>
                            <div style={{ width: `${Math.min(100, Math.max(0, r.diskPct))}%` }} />
                          </div>
                        </div>
                      ) : '—'}
                    </td>
                    <td class="mono">{fmtBytes(r.rssBytes)}</td>
                    <td class="mono" style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{fmtTs(r.lastSampledAt ?? undefined)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </WorkbenchSection>

      <WorkbenchSection
        title={zh ? '核心指标时序趋势' : 'Key Metric Trends'}
        subtitle={
          selectedNodeId
            ? (zh ? `已按节点 ${selectedNodeId} 过滤 · 真实历史采样曲线` : `Filtered to node ${selectedNodeId} · historical series`)
            : (zh ? '按业务维度查看真实历史采样趋势（支持切换时间窗口）' : 'Historical metric trends by operational dimension')
        }
        actions={(
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
            {(['1h', '6h', '24h', '7d'] as WindowId[]).map((w) => (
              <button
                key={w}
                type="button"
                class={`pill-btn ${windowId === w ? 'primary' : ''}`}
                onClick={() => setWindowId(w)}
              >
                {w === '1h' ? (zh ? '近 1 小时' : '1h') : w === '6h' ? (zh ? '近 6 小时' : '6h') : w === '24h' ? (zh ? '近 24 小时' : '24h') : (zh ? '近 7 天' : '7d')}
              </button>
            ))}
          </div>
        )}
      >
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          {PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              class={`pill-btn ${preset === p.id ? 'primary' : ''}`}
              onClick={() => setPreset(p.id)}
            >
              {zh ? p.zh : p.en}
            </button>
          ))}
          {selectedNodeId && (
            <button type="button" class="pill-btn" onClick={() => setSelectedNodeId(null)}>
              ✕ {zh ? `清除节点过滤 (${selectedNodeId})` : `Clear node (${selectedNodeId})`}
            </button>
          )}
        </div>

        <div class="wb-chart-grid" data-metric-charts>
          {trendGroups.map((g) => {
            const last = g.samples[g.samples.length - 1];
            const values = g.samples.map((s) => Number(s.value)).filter((n) => Number.isFinite(n));
            const minV = values.length ? Math.min(...values) : null;
            const maxV = values.length ? Math.max(...values) : null;
            return (
              <div key={`${g.name}|${g.subjectKey}`} class="wb-kpi wb-kpi-sub" data-metric-series={g.subjectKey} style={{ gap: '10px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', flexWrap: 'wrap' }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: '13px', fontWeight: 600 }}>{metricDisplayName(g.name, zh)}</div>
                    <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>{g.subjectKey}</div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: '18px', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{last ? formatMetricValue(last) : '—'}</div>
                    <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{zh ? '最新值' : 'Latest'}</div>
                  </div>
                </div>
                <svg viewBox="0 0 720 170" style={{ width: '100%', height: '140px', background: 'var(--bg-canvas)', borderRadius: '8px' }} preserveAspectRatio="none">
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
                  <span>
                    {g.samples.length <= 1
                      ? (zh ? '仅 1 个采样点，随系统运行自动积累曲线' : '1 sample so far; trend builds automatically')
                      : `${zh ? '区间' : 'Range'}: ${minV !== null ? minV.toFixed(2) : '—'} ~ ${maxV !== null ? maxV.toFixed(2) : '—'}`}
                  </span>
                  <span>{g.samples.length} {zh ? '点' : 'pts'}</span>
                </div>
                <div class="mono" style={{ fontSize: '10.5px', color: 'var(--text-muted)' }}>
                  {fmtTs(g.samples[0]?.sampledAt)} → {fmtTs(g.samples[g.samples.length - 1]?.sampledAt)}
                </div>
              </div>
            );
          })}
          {trendGroups.length === 0 && (
            <div class="wb-info-note" style={{ gridColumn: '1 / -1' }}>
              {trendBusy
                ? (zh ? '正在加载历史采样…' : 'Loading historical series…')
                : (zh ? '当前时间窗口与维度暂无采样数据（任务运行或节点心跳采样后会自动出现）。' : 'No samples in this time window yet.')}
            </div>
          )}
        </div>
      </WorkbenchSection>

      <details
        class="inline-card"
        style={{ padding: '12px 14px' }}
        onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}
      >
        <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: '13px' }}>
          {zh ? '高级排障：原始指标查询、样本明细与扩缩容建议' : 'Advanced Diagnostics: Raw Metrics, Samples & Scaling Advice'}
        </summary>
        <div class="field-stack" style={{ gap: '14px', marginTop: '14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span class="field-label" style={{ flexShrink: 0 }}>{zh ? '原始指标键名' : 'Metric key'}</span>
            <select
              class="field-select"
              style={{ width: 'auto', flex: '1 1 260px', maxWidth: '420px' }}
              data-field="metric-name-filter"
              value={selectedName}
              onChange={(e) => setSelectedName((e.currentTarget as HTMLSelectElement).value)}
            >
              <option value="">{zh ? '全部指标' : 'All metrics'}</option>
              {definitions.map((d) => (
                <option key={d.name} value={d.name}>{d.name}{d.unit ? ` (${d.unit})` : ''}</option>
              ))}
            </select>
            <button type="button" class="pill-btn primary" disabled={historyBusy} onClick={() => void runHistory()}>
              {historyBusy ? (zh ? '查询中…' : 'Querying…') : (zh ? '查询历史 JSON' : 'Query raw history')}
            </button>
            <button type="button" class="pill-btn" disabled={scalingBusy} onClick={() => void loadScaling()}>
              {scalingBusy ? (zh ? '刷新中…' : 'Loading…') : (zh ? '刷新扩缩容建议' : 'Refresh scaling advice')}
            </button>
          </div>

          {historyErr && <div class="status-chip err" style={{ whiteSpace: 'normal' }}>{historyErr}</div>}
          {history && (
            <div class="field-stack" style={{ fontSize: '12.5px' }}>
              <div>
                {zh ? '返回' : 'Returned'} <strong>{history.samples.length}</strong> {zh ? '条' : 'items'}
                {' · '}{zh ? '游标' : 'Cursor'} <span class="mono">{String(history.meta['next_after_id'] ?? '—')}</span>
              </div>
              <JsonViewer value={history.samples.slice(0, 30)} zh={zh} title={zh ? '指标样本 JSON' : 'Metric samples JSON'} maxHeight={260} />
            </div>
          )}

          <div class="wb-scroll-x">
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ textAlign: 'left' }}>
                  {(zh
                    ? ['指标', '对象', '数值', '采样时间', '来源', '新鲜度']
                    : ['Metric', 'Subject', 'Value', 'Sampled at', 'Source', 'Freshness']
                  ).map((h) => <th key={h}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {recentPg.rows.length === 0 && (
                  <tr><td colSpan={6} style={{ textAlign: 'center', color: 'var(--text-muted)' }}>{zh ? '暂无样本' : 'No samples'}</td></tr>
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
                      <td><span class={`status-chip ${statusTone(f) || (f === 'fresh' ? 'ok' : f === 'stale' ? 'warn' : '')}`}>{statusLabel(f, zh)}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <PaginationControls p={recentPg} />
        </div>
      </details>
    </div>
  );
}
