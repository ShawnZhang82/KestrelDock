import { useEffect, useState } from 'preact/hooks';
import { api } from '../../../lib/api';
import { ASSET_KINDS, buildAssetsQuery, buildDuplicatesQuery, buildStorageGrowthQuery } from '../fleet-models';
import { PaginatedItems } from '../../../components/PaginationBar';
import { statusLabel } from '../../../lib/labels';
import { WorkbenchSection } from '../../../components/WorkbenchLayout';

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function arr(v: unknown): Array<Record<string, unknown>> {
  return Array.isArray(v) ? (v as Array<Record<string, unknown>>) : [];
}

function fmtBytes(bytes?: unknown): string {
  const b = typeof bytes === 'number' ? bytes : Number(bytes);
  if (!Number.isFinite(b)) return '—';
  if (Math.abs(b) >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} GB`;
  if (Math.abs(b) >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  if (Math.abs(b) >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

function JsonDetails({ label, value }: { label: string; value: unknown }) {
  if (value === null || value === undefined) return null;
  return (
    <details style={{ marginTop: '4px' }}>
      <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--accent)' }}>{label}</summary>
      <pre class="mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '11px', maxHeight: '260px', overflowY: 'auto' }}>{JSON.stringify(value, null, 2)}</pre>
    </details>
  );
}

function growthDelta(g: Record<string, unknown> | null, zh: boolean): { text: string; pct: string; hint: string } {
  if (!g) return { text: zh ? '未加载' : 'Not loaded', pct: '', hint: '' };
  if (g['status'] === 'empty') {
    return { text: zh ? '暂无历史快照' : 'No snapshots yet', pct: '', hint: zh ? '点击「记录今日快照」开始积累历史数据' : 'Capture a snapshot to start tracking history' };
  }
  const pts = arr(g['points']);
  if (pts.length < 2) return { text: `${zh ? '快照点' : 'Snapshots'} ${pts.length}`, pct: '', hint: zh ? '不足计算区间变化（至少需 2 个快照）' : 'Need at least 2 snapshots to compute delta' };
  const firstPt = pts[0] ?? {};
  const lastPt = pts[pts.length - 1] ?? {};
  const first = Number(firstPt['totalBytes']);
  const last = Number(lastPt['totalBytes']);
  if (!Number.isFinite(first) || !Number.isFinite(last)) return { text: zh ? '字段缺失' : 'Missing bytes', pct: '', hint: '' };
  const delta = last - first;
  const pct = first > 0 ? ` (${delta >= 0 ? '+' : ''}${((delta / first) * 100).toFixed(1)}%)` : '';
  return {
    text: `${delta >= 0 ? '+' : '-'}${fmtBytes(Math.abs(delta))}`,
    pct,
    hint: `${firstPt['sampledAt'] ? String(firstPt['sampledAt']).slice(0, 10) : ''} → ${lastPt['sampledAt'] ? String(lastPt['sampledAt']).slice(0, 10) : ''}`,
  };
}

const ASSET_KIND_LABELS: Record<string, { zh: string; en: string }> = {
  request_file: { zh: '请求文件', en: 'Request file' },
  result_file: { zh: '结果文件', en: 'Result file' },
  event_log: { zh: '事件日志', en: 'Event log' },
  worker_log: { zh: '执行日志', en: 'Worker log' },
  artifact: { zh: '交付产物', en: 'Artifact' },
  output_mirror: { zh: '输出镜像', en: 'Output mirror' },
  conversation: { zh: '对话记录', en: 'Conversation' },
};

type StorageView = 'storage' | 'growth' | 'assets';

export function StorageSection({ zh, activeView = 'storage' }: { zh: boolean; activeView?: StorageView | null }) {
  const [fleetStatus, setFleetStatus] = useState<Record<string, unknown> | null>(null);
  const [fleetPlan, setFleetPlan] = useState<Record<string, unknown> | null>(null);
  const [assetSummary, setAssetSummary] = useState<Record<string, unknown> | null>(null);
  const [alerts, setAlerts] = useState<Record<string, unknown> | null>(null);
  const [growth7, setGrowth7] = useState<Record<string, unknown> | null>(null);
  const [growth30, setGrowth30] = useState<Record<string, unknown> | null>(null);
  const [fleetGrowth, setFleetGrowth] = useState<Record<string, unknown> | null>(null);
  const [localStatus, setLocalStatus] = useState<Record<string, unknown> | null>(null);
  const [customGrowth, setCustomGrowth] = useState<Record<string, unknown> | null>(null);
  const [dupAudit, setDupAudit] = useState<Record<string, unknown> | null>(null);
  const [assetsResult, setAssetsResult] = useState<Record<string, unknown> | null>(null);
  const [verifyResult, setVerifyResult] = useState<Record<string, unknown> | null>(null);

  const [customDays, setCustomDays] = useState<number | ''>(30);
  const [customHorizon, setCustomHorizon] = useState<number | ''>(30);
  const [assetKind, setAssetKind] = useState('');
  const [assetRunId, setAssetRunId] = useState('');
  const [assetLimit, setAssetLimit] = useState<number | ''>(100);

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);

  function loadAll() {
    const tasks: Array<Promise<unknown>> = [
      api.getFleetStorageStatus().then((v) => setFleetStatus(v)),
      api.getFleetStoragePlan().then((v) => setFleetPlan(v)),
      api.getAssets('?limit=1').then((v) => setAssetSummary(rec(v['summary']))),
      api.getStorageGrowth('?days=7').then((v) => setGrowth7(v)),
      api.getStorageGrowth('?days=30').then((v) => setGrowth30(v)),
      api.getFleetStorageGrowth('?days=365&horizonDays=30').then((v) => setFleetGrowth(v)),
      api.evaluateFleetStorageAlerts().then((v) => setAlerts(v)),
    ];
    for (const t of tasks) {
      t.catch((err) => setNotice({ tone: 'err', text: `${zh ? '存储数据加载失败：' : 'Storage data failed: '}${err instanceof Error ? err.message : String(err)}` }));
    }
  }

  useEffect(() => {
    void loadAll();
  }, []);

  async function captureSnapshot() {
    if (!window.confirm(zh ? '记录一条今日存储用量快照？（只追加存储度量快照，不执行任何文件清理）' : 'Capture a storage usage snapshot? (No files will be deleted)')) return;
    setBusyKey('snapshot');
    try {
      const res = await api.createStorageSnapshot();
      setNotice({ tone: 'ok', text: res.written ? (zh ? '已新建今日快照' : 'Snapshot captured') : (zh ? '今日快照已存在，已复用现有快照' : 'Snapshot already exists, reused') });
      await loadAll();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  async function runDupAudit() {
    setBusyKey('dup');
    const built = buildDuplicatesQuery({ limit: 20 });
    if (!built.ok) return;
    try {
      setDupAudit(await api.getAssetDuplicates(built.query));
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  async function queryAssets(mode: 'list' | 'verify') {
    const built = buildAssetsQuery({ kind: assetKind, runId: assetRunId, limit: assetLimit, offset: 0 });
    if (!built.ok) {
      setNotice({ tone: 'err', text: built.error });
      return;
    }
    setBusyKey(mode === 'list' ? 'assets' : 'verify');
    try {
      if (mode === 'list') setAssetsResult(await api.getAssets(built.query));
      else setVerifyResult(await api.verifyAssets(built.query));
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  const activeAlerts = arr(alerts?.['activeAlerts']);
  const fleetNodes = arr(fleetStatus?.['nodes']);
  const localCap = rec(fleetStatus?.['localStorageCapacity']);
  const localMeta = rec(fleetStatus?.['local']);
  const localPlan = rec(fleetPlan?.['local']);
  const localPlanCandidates = arr(localPlan['candidates']);
  const quarantineDays = String(localMeta['quarantineDays'] ?? fleetStatus?.['quarantineDays'] ?? 7);
  const localUsedPct = typeof localCap['used_percent'] === 'number' ? localCap['used_percent'] : null;

  const kpiLabels: Array<{ key: string; zh: string; en: string }> = [
    { key: 'assetCount', zh: '资产文件数', en: 'Asset files' },
    { key: 'runCount', zh: '关联任务数', en: 'Runs with assets' },
    { key: 'totalBytes', zh: '总存储占用', en: 'Total size' },
    { key: 'missingCount', zh: '缺失文件数', en: 'Missing files' },
    { key: 'blockedCount', zh: '受阻文件数', en: 'Blocked files' },
  ];

  if (activeView === null) return <div data-storage-section style={{ display: 'none' }} />;

  const d7 = growthDelta(growth7, zh);
  const d30 = growthDelta(growth30, zh);
  const dCustom = growthDelta(customGrowth, zh);

  return (
    <div data-storage-section style={{ display: 'contents' }}>
      {notice && <div class={`status-chip ${notice.tone}`} style={{ whiteSpace: 'normal' }}>{notice.text}</div>}

      {activeView === 'storage' && (
        <>
          <WorkbenchSection
            title={zh ? '存储与清理概览' : 'Storage & Cleanup Overview'}
            subtitle={zh ? '本机磁盘水位、隔离保留窗口与清理计划预览（只读，不会删除文件）' : 'Disk pressure, quarantine retention window, and cleanup plan preview (read-only)'}
            actions={(
              <>
                <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void loadAll()}>{zh ? '刷新全部' : 'Refresh all'}</button>
                <button type="button" class="pill-btn primary" data-capture-snapshot disabled={busyKey !== null} onClick={() => void captureSnapshot()}>
                  {busyKey === 'snapshot' ? (zh ? '记录中…' : 'Capturing…') : (zh ? '记录今日快照' : 'Capture snapshot')}
                </button>
              </>
            )}
          >
            <div class="wb-kpi-grid">
              <div class="wb-kpi wb-kpi-sub">
                <span class="wb-kpi-label">{zh ? '本机磁盘占用' : 'Local disk used'}</span>
                <strong class={`wb-kpi-value ${localUsedPct !== null && localUsedPct >= 85 ? 'warn' : ''}`}>{localUsedPct !== null ? `${localUsedPct}%` : '—'}</strong>
                {localUsedPct !== null && (
                  <div class={`wb-progress ${localUsedPct >= 85 ? 'warn' : 'ok'}`}><div style={{ width: `${Math.min(100, Math.max(0, localUsedPct))}%` }} /></div>
                )}
              </div>
              <div class="wb-kpi wb-kpi-sub">
                <span class="wb-kpi-label">{zh ? '可用磁盘空间' : 'Available space'}</span>
                <strong class="wb-kpi-value">{fmtBytes(localCap['available_bytes'])}</strong>
                <span class="wb-kpi-hint">{zh ? '总容量' : 'Total'} {fmtBytes(localCap['total_bytes'])}</span>
              </div>
              <div class="wb-kpi wb-kpi-sub">
                <span class="wb-kpi-label">{zh ? '隔离保留窗口' : 'Quarantine window'}</span>
                <strong class="wb-kpi-value">{quarantineDays} {zh ? '天' : 'd'}</strong>
                <span class="wb-kpi-hint">{zh ? '到期后进入生命周期候选' : 'Eligible after retention'}</span>
              </div>
              <div class="wb-kpi wb-kpi-sub">
                <span class="wb-kpi-label">{zh ? '活跃容量告警' : 'Active capacity alerts'}</span>
                <strong class={`wb-kpi-value ${activeAlerts.length > 0 ? 'warn' : 'ok'}`}>{activeAlerts.length}</strong>
                <span class="wb-kpi-hint">{statusLabel(String(alerts?.['status'] ?? 'loading'), zh)}</span>
              </div>
            </div>
          </WorkbenchSection>

          <WorkbenchSection
            title={zh ? '容量与增长异常告警' : 'Capacity & Growth Alerts'}
            subtitle={zh ? `当前 ${activeAlerts.length} 条活跃告警` : `${activeAlerts.length} active alerts`}
            actions={<span class={`status-chip ${alerts?.['status'] === 'ok' ? 'ok' : alerts?.['status'] === 'critical' ? 'err' : 'warn'}`}>{statusLabel(String(alerts?.['status'] ?? 'loading'), zh)}</span>}
          >
            <div data-storage-alerts class="field-stack" style={{ gap: '8px' }}>
              {activeAlerts.length === 0 && alerts && (
                <div style={{ fontSize: '12.5px', color: 'var(--ok)' }}>{zh ? '当前无活跃容量告警，磁盘与增长指标正常。' : 'No active capacity alerts; storage metrics look healthy.'}</div>
              )}
              {activeAlerts.length === 0 && !alerts && <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>{zh ? '正在评估容量告警…' : 'Evaluating storage alerts…'}</div>}
              {activeAlerts.length > 0 && <PaginatedItems items={activeAlerts} renderItem={(a, i) => (
                <div key={i} class="wb-kpi wb-kpi-sub" style={{ padding: '10px 12px', gap: '6px' }}>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                    <span class={`status-chip ${a['severity'] === 'critical' ? 'err' : 'warn'}`}>{statusLabel(String(a['severity'] ?? 'warning'), zh)}</span>
                    <strong style={{ fontSize: '13px' }}>{String(a['title'] ?? a['type'] ?? (zh ? '容量告警' : 'Capacity alert'))}</strong>
                    {a['nodeId'] ? <span class="wb-key-code">{String(a['nodeId'])}</span> : null}
                  </div>
                  {a['message'] && <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>{String(a['message'])}</div>}
                </div>
              )} />}
            </div>
          </WorkbenchSection>

          <WorkbenchSection
            title={zh ? '各节点磁盘容量' : 'Fleet Node Capacity'}
            subtitle={zh ? '本机与远端节点的磁盘占用、可用空间与健康状态' : 'Disk usage, available space, and health for local and remote nodes'}
          >
            <div class="wb-card-grid" data-fleet-storage-nodes>
              <div class="wb-kpi wb-kpi-sub">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                  <strong class="mono" style={{ fontSize: '13.5px' }}>{String(fleetStatus?.['localNodeId'] ?? 'local')}</strong>
                  <span class="status-chip accent">{zh ? '本机节点' : 'Local node'}</span>
                </div>
                {localUsedPct !== null ? (
                  <>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12.5px' }}>
                      <span>{zh ? '占用' : 'Used'} {localUsedPct}%</span>
                      <span>{zh ? '可用' : 'Free'} {fmtBytes(localCap['available_bytes'])}</span>
                    </div>
                    <div class={`wb-progress ${localUsedPct >= 85 ? 'warn' : 'ok'}`}><div style={{ width: `${Math.min(100, Math.max(0, localUsedPct))}%` }} /></div>
                  </>
                ) : <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '容量采样中…' : 'Sampling capacity…'}</div>}
                <JsonDetails label={zh ? '查看本机容量原始数据' : 'Raw local capacity'} value={fleetStatus?.['localStorageCapacity'] ?? fleetStatus?.['local']} />
              </div>

              <PaginatedItems items={fleetNodes} renderItem={(n, i) => {
                const cap = rec(n['storageCapacity']);
                const sched = rec(n['scheduling']);
                const h = rec(n['health']);
                const pct = typeof cap['used_percent'] === 'number' ? cap['used_percent'] as number : null;
                return (
                  <div key={i} data-storage-node={String(n['nodeId'])} class="wb-kpi wb-kpi-sub">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      <strong class="mono" style={{ fontSize: '13px' }}>{String(n['nodeId'])}</strong>
                      <div style={{ display: 'flex', gap: '4px' }}>
                        <span class={`status-chip ${n['online'] ? 'ok' : 'warn'}`}>{n['online'] ? statusLabel('online', zh) : statusLabel('offline', zh)}</span>
                        {sched['state'] && <span class="status-chip">{zh ? '调度' : 'Sched'}: {String(sched['state'])}</span>}
                      </div>
                    </div>
                    {pct !== null ? (
                      <>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12.5px' }}>
                          <span>{zh ? '占用' : 'Used'} {pct}%</span>
                          <span>{zh ? '可用' : 'Free'} {fmtBytes(cap['available_bytes'])}</span>
                        </div>
                        <div class={`wb-progress ${pct >= 85 ? 'warn' : 'ok'}`}><div style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} /></div>
                      </>
                    ) : (
                      <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '暂未获取磁盘占用数据' : 'Capacity unavailable'}</div>
                    )}
                    <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{zh ? '健康' : 'Health'}: {String(h['state'] ?? '—')}</div>
                    {n['error'] ? <div style={{ color: 'var(--warn)', fontSize: '12px' }}>{String(n['error'])}</div> : null}
                    <JsonDetails label={zh ? '查看该节点完整存储详情' : 'Node details'} value={n} />
                  </div>
                );
              }} />
            </div>
          </WorkbenchSection>

          <WorkbenchSection
            title={zh ? '生命周期清理计划预览' : 'Cleanup Plan Preview'}
            subtitle={zh ? '仅生成候选预览，不会执行实际删除' : 'Candidate preview only; nothing is deleted'}
          >
            <div data-fleet-storage-plan class="field-stack">
              {localPlan ? (
                <div class="wb-kpi-grid">
                  <div class="wb-kpi wb-kpi-sub">
                    <span class="wb-kpi-label">{zh ? '候选条目' : 'Candidates'}</span>
                    <strong class="wb-kpi-value">{String(localPlan['candidateCount'] ?? 0)}</strong>
                  </div>
                  <div class="wb-kpi wb-kpi-sub">
                    <span class="wb-kpi-label">{zh ? '预计可释放空间' : 'Reclaimable'}</span>
                    <strong class="wb-kpi-value">{fmtBytes(localPlan['candidateBytes'])}</strong>
                  </div>
                  <div class="wb-kpi wb-kpi-sub">
                    <span class="wb-kpi-label">{zh ? '保护 / 跳过' : 'Protected / skipped'}</span>
                    <strong class="wb-kpi-value">{String(localPlan['protectedCount'] ?? 0)} / {String(localPlan['skippedCount'] ?? 0)}</strong>
                  </div>
                </div>
              ) : (
                <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>{zh ? '正在加载清理计划…' : 'Loading cleanup plan…'}</div>
              )}
              {localPlanCandidates.length > 0 && (
                <div class="wb-scroll-x">
                  <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                    <thead>
                      <tr style={{ textAlign: 'left' }}>
                        <th>{zh ? '类别' : 'Kind'}</th>
                        <th>{zh ? '相对路径' : 'Relative path'}</th>
                        <th style={{ textAlign: 'right' }}>{zh ? '大小' : 'Size'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {localPlanCandidates.slice(0, 10).map((c, i) => (
                        <tr key={i}>
                          <td><span class="status-chip accent">{String(c['kind'])}</span></td>
                          <td class="mono" style={{ maxWidth: '420px' }} title={String(c['relativePath'] ?? '')}>{String(c['relativePath'] ?? '')}</td>
                          <td style={{ textAlign: 'right' }}>{fmtBytes(c['sizeBytes'])}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <JsonDetails label={zh ? '查看完整清理计划数据' : 'Full plan data'} value={fleetPlan} />
            </div>
          </WorkbenchSection>

          <div class="wb-info-note">
            {zh
              ? <>此页面只展示概览与生成计划，不会直接删除文件。如需执行保留策略清理，请按运维流程在 CLI 运行 <code class="mono">kdk retention run --apply</code> 或 <code class="mono">kdk retention purge --apply</code>。</>
              : <>This view is read-only and never deletes files. To run retention cleanup via CLI, use <code class="mono">kdk retention run --apply</code> or <code class="mono">kdk retention purge --apply</code>.</>}
          </div>
        </>
      )}

      {activeView === 'growth' && (
        <>
          <WorkbenchSection title={zh ? '存储增长趋势' : 'Storage Growth Trends'} subtitle={zh ? '基于周期性存储快照计算的区间增量与全网预测' : 'Interval deltas computed from snapshots plus fleet forecast'}>
            <div class="wb-kpi-grid" data-storage-growth>
              <div class="wb-kpi wb-kpi-sub">
                <span class="wb-kpi-label">{zh ? '近 7 天本地增长' : '7-day local growth'}</span>
                <strong class="wb-kpi-value">{d7.text}{d7.pct}</strong>
                <span class="wb-kpi-hint">{d7.hint || (zh ? '基于本地快照点计算' : 'From local snapshots')}</span>
                <JsonDetails label={zh ? '快照点明细' : 'Points data'} value={growth7} />
              </div>
              <div class="wb-kpi wb-kpi-sub">
                <span class="wb-kpi-label">{zh ? '近 30 天本地增长' : '30-day local growth'}</span>
                <strong class="wb-kpi-value">{d30.text}{d30.pct}</strong>
                <span class="wb-kpi-hint">{d30.hint || (zh ? '基于本地快照点计算' : 'From local snapshots')}</span>
                <JsonDetails label={zh ? '快照点明细' : 'Points data'} value={growth30} />
              </div>
              <div class="wb-kpi wb-kpi-sub">
                <span class="wb-kpi-label">{zh ? '全网容量预测' : 'Fleet forecast'}</span>
                <strong class="wb-kpi-value" style={{ fontSize: '18px' }}>
                  {fleetGrowth ? `${String(fleetGrowth['reportedNodeCount'] ?? '—')} / ${String(fleetGrowth['expectedNodeCount'] ?? '—')} ${zh ? '节点已上报' : 'nodes reported'}` : (zh ? '加载中…' : 'Loading…')}
                </strong>
                <span class="wb-kpi-hint">{zh ? '回看 365 天 · 预测未来 30 天' : '365d window · 30d horizon'}</span>
                <JsonDetails label={zh ? '预测详情' : 'Forecast details'} value={fleetGrowth} />
              </div>
            </div>
          </WorkbenchSection>

          <WorkbenchSection title={zh ? '自定义窗口增长与本机明细' : 'Custom Window & Local Breakdown'} subtitle={zh ? '按自定义天数窗口查询本地增长，或查看本机各存储根目录的文件分布' : 'Query growth for a custom day window, or inspect local storage root breakdown'}>
            <div style={{ display: 'flex', alignItems: 'flex-end', gap: '12px', flexWrap: 'wrap' }}>
              <label class="field-group" style={{ width: '150px' }}>
                <span class="field-label">{zh ? '统计窗口（天）' : 'Window days'}</span>
                <input type="number" min={1} max={365} class="field-input" value={customDays} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; setCustomDays(v === '' ? '' : Number(v)); }} />
              </label>
              <label class="field-group" style={{ width: '150px' }}>
                <span class="field-label">{zh ? '预测窗口（天）' : 'Horizon days'}</span>
                <input type="number" min={1} max={365} class="field-input" value={customHorizon} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; setCustomHorizon(v === '' ? '' : Number(v)); }} />
              </label>
              <button
                type="button"
                class="pill-btn primary"
                onClick={() => {
                  const built = buildStorageGrowthQuery(customDays, customHorizon);
                  if (!built.ok) { setNotice({ tone: 'err', text: built.error }); return; }
                  void api.getStorageGrowth(built.query).then(setCustomGrowth).catch((e) => setNotice({ tone: 'err', text: String(e) }));
                }}
              >
                {zh ? '查询增长' : 'Query growth'}
              </button>
              <button type="button" class="pill-btn" onClick={() => void api.getStorageStatus().then((v) => setLocalStatus({ ...v })).catch((e) => setNotice({ tone: 'err', text: String(e) }))}>
                {zh ? '加载本机目录明细' : 'Load local roots detail'}
              </button>
            </div>
            {customGrowth && (
              <div class="wb-kpi wb-kpi-sub" style={{ gap: '4px' }}>
                <span class="wb-kpi-label">{zh ? '自定义窗口区间变化' : 'Custom window delta'}</span>
                <strong class="wb-kpi-value" style={{ fontSize: '18px' }}>{dCustom.text}{dCustom.pct}</strong>
                <JsonDetails label={zh ? '查看完整查询结果' : 'Full query result'} value={customGrowth} />
              </div>
            )}
            {localStatus && <JsonDetails label={zh ? '查看各目录文件数与字节分布' : 'Local roots breakdown'} value={localStatus} />}
          </WorkbenchSection>
        </>
      )}

      {activeView === 'assets' && (
        <>
          <WorkbenchSection title={zh ? '数据资产总览' : 'Data Assets Overview'} subtitle={zh ? '运行产生的文件资产总量、占用空间与完整性概况' : 'Total file assets produced by runs, storage footprint, and integrity'}>
            {assetSummary ? (
              <div class="wb-kpi-grid">
                {kpiLabels.map(({ key, zh: lz, en }) => (
                  <div key={key} class="wb-kpi wb-kpi-sub">
                    <span class="wb-kpi-label">{zh ? lz : en}</span>
                    <strong class={`wb-kpi-value ${key === 'missingCount' || key === 'blockedCount' ? (Number(assetSummary[key] ?? 0) > 0 ? 'warn' : 'ok') : ''}`}>
                      {key === 'totalBytes' ? fmtBytes(assetSummary[key]) : String(assetSummary[key] ?? 0)}
                    </strong>
                  </div>
                ))}
              </div>
            ) : <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>{zh ? '加载资产概览…' : 'Loading asset summary…'}</div>}
          </WorkbenchSection>

          <WorkbenchSection
            title={zh ? '资产查询与审计' : 'Asset Query & Audit'}
            subtitle={zh ? '按类型或任务筛选资产，执行只读完整性校验或重复资产分析' : 'Filter assets by kind or run, and run read-only integrity and duplicate audits'}
          >
            <div data-storage-assets class="field-stack">
              <div class="agent-form-grid">
                <label class="field-group">
                  <span class="field-label">{zh ? '资产类型' : 'Asset kind'}</span>
                  <select class="field-select" value={assetKind} onChange={(e) => setAssetKind((e.currentTarget as HTMLSelectElement).value)}>
                    <option value="">{zh ? '全部类型' : 'All kinds'}</option>
                    {ASSET_KINDS.map((k) => (
                      <option key={k} value={k}>{ASSET_KIND_LABELS[k] ? (zh ? ASSET_KIND_LABELS[k].zh : ASSET_KIND_LABELS[k].en) : k}</option>
                    ))}
                  </select>
                </label>
                <label class="field-group">
                  <span class="field-label">{zh ? '任务 ID（可选）' : 'Run ID (optional)'}</span>
                  <input class="field-input mono" value={assetRunId} placeholder={zh ? '精确匹配任务 ID' : 'Exact run ID'} onInput={(e) => setAssetRunId((e.currentTarget as HTMLInputElement).value)} />
                </label>
                <label class="field-group">
                  <span class="field-label">{zh ? '返回数量上限' : 'Result limit'}</span>
                  <input type="number" min={1} max={1000} class="field-input" value={assetLimit} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; setAssetLimit(v === '' ? '' : Number(v)); }} />
                </label>
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <button type="button" class="pill-btn primary" disabled={busyKey !== null} onClick={() => void queryAssets('list')}>
                  {busyKey === 'assets' ? (zh ? '查询中…' : 'Querying…') : (zh ? '查询资产列表' : 'Query assets')}
                </button>
                <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void queryAssets('verify')}>
                  {busyKey === 'verify' ? (zh ? '校验中…' : 'Verifying…') : (zh ? '运行完整性校验' : 'Verify integrity')}
                </button>
                <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void runDupAudit()}>
                  {busyKey === 'dup' ? (zh ? '分析中…' : 'Auditing…') : (zh ? '重复资产审计' : 'Duplicate audit')}
                </button>
              </div>

              {(assetsResult || verifyResult) && (
                <div class="wb-card-grid">
                  {assetsResult && (
                    <div class="wb-kpi wb-kpi-sub" style={{ gap: '4px' }}>
                      <span class="wb-kpi-label">{zh ? '资产查询结果' : 'Query result'}</span>
                      <JsonDetails label={zh ? '展开资产列表数据' : 'Expand asset list'} value={assetsResult} />
                    </div>
                  )}
                  {verifyResult && (
                    <div class="wb-kpi wb-kpi-sub" style={{ gap: '4px' }}>
                      <span class="wb-kpi-label">{zh ? '完整性校验结果' : 'Integrity result'}</span>
                      {typeof verifyResult['ok'] === 'boolean' && (
                        <strong class={`wb-kpi-value ${verifyResult['ok'] ? 'ok' : 'warn'}`} style={{ fontSize: '16px' }}>
                          {verifyResult['ok'] ? (zh ? '校验通过' : 'Passed') : (zh ? '存在异常' : 'Issues found')}
                        </strong>
                      )}
                      <JsonDetails label={zh ? '展开校验详情' : 'Expand details'} value={verifyResult} />
                    </div>
                  )}
                </div>
              )}

              {dupAudit && (
                <div class="field-stack" data-dup-audit>
                  <div class="wb-kpi-grid">
                    <div class="wb-kpi wb-kpi-sub">
                      <span class="wb-kpi-label">{zh ? '重复组数' : 'Duplicate groups'}</span>
                      <strong class="wb-kpi-value">{String(dupAudit['duplicateGroupsTotal'] ?? 0)}</strong>
                    </div>
                    <div class="wb-kpi wb-kpi-sub">
                      <span class="wb-kpi-label">{zh ? '重复文件数' : 'Duplicate files'}</span>
                      <strong class="wb-kpi-value">{String(dupAudit['duplicateFileCount'] ?? 0)}</strong>
                    </div>
                    <div class="wb-kpi wb-kpi-sub">
                      <span class="wb-kpi-label">{zh ? '可去重空间' : 'Reclaimable via dedupe'}</span>
                      <strong class="wb-kpi-value">{fmtBytes(dupAudit['independentDuplicateBytes'])}</strong>
                    </div>
                  </div>
                  <JsonDetails label={zh ? '查看完整重复审计数据' : 'Full duplicate audit'} value={dupAudit} />
                </div>
              )}
            </div>
          </WorkbenchSection>
        </>
      )}
    </div>
  );
}
