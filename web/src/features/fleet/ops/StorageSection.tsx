import { useEffect, useState } from 'preact/hooks';
import { api } from '../../../lib/api';
import { ASSET_KINDS, buildAssetsQuery, buildDuplicatesQuery, buildStorageGrowthQuery } from '../fleet-models';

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
    <details style={{ marginTop: '6px' }}>
      <summary style={{ cursor: 'pointer', fontSize: '11.5px', color: 'var(--accent)' }}>{label}</summary>
      <pre class="mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '11px', maxHeight: '260px', overflowY: 'auto' }}>{JSON.stringify(value, null, 2)}</pre>
    </details>
  );
}

function growthDelta(g: Record<string, unknown> | null): { text: string; pct: string } {
  if (!g) return { text: '未加载', pct: '' };
  if (g['status'] === 'empty') return { text: '暂无历史快照（点击“记录今日存储快照”开始积累）', pct: '' };
  const pts = arr(g['points']);
  if (pts.length < 2) return { text: `快照点 ${pts.length} 个，不足计算区间变化`, pct: '' };
  const first = Number(pts[0]!['totalBytes']);
  const last = Number(pts[pts.length - 1]!['totalBytes']);
  if (!Number.isFinite(first) || !Number.isFinite(last)) return { text: '快照字节字段缺失', pct: '' };
  const delta = last - first;
  const pct = first > 0 ? ` (${delta >= 0 ? '+' : ''}${((delta / first) * 100).toFixed(1)}%)` : '';
  return { text: `区间变化: ${delta >= 0 ? '+' : '-'}${fmtBytes(Math.abs(delta))}`, pct };
}

export function StorageSection({ zh }: { zh: boolean }) {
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

  async function loadAll() {
    setBusyKey('load-all');
    setNotice(null);
    const [fs, fp, a1, g7, g30, fg] = await Promise.allSettled([
      api.getFleetStorageStatus(),
      api.getFleetStoragePlan(),
      api.getAssets('?limit=1'),
      api.getStorageGrowth('?days=7'),
      api.getStorageGrowth('?days=30'),
      api.getFleetStorageGrowth('?days=365&horizonDays=30'),
    ]);
    if (fs.status === 'fulfilled') setFleetStatus(fs.value);
    if (fp.status === 'fulfilled') setFleetPlan(fp.value);
    if (a1.status === 'fulfilled') setAssetSummary(rec(a1.value['summary']));
    if (g7.status === 'fulfilled') setGrowth7(g7.value);
    if (g30.status === 'fulfilled') setGrowth30(g30.value);
    if (fg.status === 'fulfilled') setFleetGrowth(fg.value);
    setBusyKey(null);
    try {
      const al = await api.evaluateFleetStorageAlerts();
      setAlerts(al);
    } catch (err) {
      setNotice({ tone: 'err', text: `读取容量告警失败: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  useEffect(() => {
    void loadAll();
  }, []);

  async function captureSnapshot() {
    if (!window.confirm('记录一条今日存储用量快照？（只追加存储度量快照，不执行任何文件清理）')) return;
    setBusyKey('snapshot');
    try {
      const res = await api.createStorageSnapshot();
      setNotice({ tone: 'ok', text: res.written ? '已新建今日快照' : '今日快照已存在，已复用现有快照' });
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
  const localPlan = rec(fleetPlan?.['local']);
  const localPlanCandidates = arr(localPlan['candidates']);
  const assetScalarKeys = ['assetCount', 'runCount', 'totalBytes', 'missingCount', 'blockedCount'];
  const d7 = growthDelta(growth7);
  const d30 = growthDelta(growth30);

  return (
    <div class="field-stack" data-storage-section style={{ gap: '14px' }}>
      <div class="inline-card">
        <div class="inline-card-head">
          <strong>存储与容量控制面 (Fleet Storage)</strong>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void loadAll()}>{busyKey === 'load-all' ? '加载中…' : '刷新全部'}</button>
            <button type="button" class="pill-btn primary" data-capture-snapshot disabled={busyKey !== null} onClick={() => void captureSnapshot()}>记录今日存储快照</button>
          </div>
        </div>
        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '6px' }}>
          恢复窗口期 (quarantineDays): {String(rec(fleetStatus?.['local'])['quarantineDays'] ?? fleetStatus?.['quarantineDays'] ?? 7)} 天 · 控制面只读展示不执行清理。
        </div>
      </div>

      {notice && <div class={`status-chip ${notice.tone}`} style={{ whiteSpace: 'normal' }}>{notice.text}</div>}

      <div class="inline-card" data-storage-alerts>
        <div class="inline-card-head">
          <strong>全网存储容量与增长异常告警评估</strong>
          <span class={`status-chip ${alerts?.['status'] === 'ok' ? 'ok' : alerts?.['status'] === 'critical' ? 'err' : 'warn'}`}>{String(alerts?.['status'] ?? 'loading')}</span>
        </div>
        <div style={{ fontSize: '12px', marginTop: '4px' }}>当前告警 {activeAlerts.length} 条 · pendingCount: {String(alerts?.['pendingCount'] ?? 0)}</div>
        <div class="field-stack" style={{ marginTop: '8px', gap: '6px' }}>
          {activeAlerts.map((a, i) => (
            <div key={i} class="inline-card" style={{ padding: '8px' }}>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <span class={`status-chip ${a['severity'] === 'critical' ? 'err' : 'warn'}`}>{String(a['severity'])}</span>
                <strong>{String(a['title'] ?? a['type'])}</strong>
                {a['nodeId'] ? <span class="status-chip mono">{String(a['nodeId'])}</span> : null}
              </div>
              <div style={{ fontSize: '12px', marginTop: '4px' }}>{String(a['message'] ?? '')}</div>
            </div>
          ))}
          {activeAlerts.length === 0 && alerts && <div style={{ fontSize: '12px', color: 'var(--ok)' }}>当前无活跃容量告警。</div>}
        </div>
      </div>

      <div class="inline-card" data-fleet-storage-nodes>
        <strong>各节点磁盘与存储容量 ({fleetNodes.length} 远端节点 + 本机)</strong>
        <div class="field-stack" style={{ marginTop: '8px', gap: '8px' }}>
          <div class="inline-card" style={{ padding: '8px', fontSize: '12px' }}>
            本机节点 {String(fleetStatus?.['localNodeId'] ?? 'local')}: {JSON.stringify(fleetStatus?.['localStorageCapacity'] ?? {}).slice(0, 200)}
          </div>
          {fleetNodes.map((n, i) => {
            const cap = rec(n['storageCapacity']);
            const sched = rec(n['scheduling']);
            const h = rec(n['health']);
            return (
              <div key={i} data-storage-node={String(n['nodeId'])} style={{ border: '1px solid var(--border-subtle)', borderRadius: '6px', padding: '8px', fontSize: '12px' }}>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                  <strong class="mono">{String(n['nodeId'])}</strong>
                  <span class={`status-chip ${n['online'] ? 'ok' : 'warn'}`}>{n['online'] ? 'online' : 'offline'}</span>
                  <span class="status-chip">调度: {String(sched['state'] ?? '—')}</span>
                  <span class="status-chip">健康: {String(h['state'] ?? '—')}</span>
                  {cap['used_percent'] !== undefined && <span>磁盘占用 {String(cap['used_percent'])}%</span>}
                  {cap['available_bytes'] !== undefined && <span>可用 {fmtBytes(cap['available_bytes'])}</span>}
                </div>
                {n['error'] ? <div style={{ color: 'var(--warn)', marginTop: '4px' }}>{String(n['error'])}</div> : null}
                <JsonDetails label="查看该节点完整存储与 worker 详情" value={n} />
              </div>
            );
          })}
        </div>
      </div>

      <div class="inline-card" data-fleet-storage-plan>
        <strong>生命周期清理计划预览 (Dry-Run Plan)</strong>
        {localPlan && (
          <div style={{ fontSize: '12px', marginTop: '6px' }}>
            本机候选 {String(localPlan['candidateCount'] ?? 0)} 项（{fmtBytes(localPlan['candidateBytes'])}）· 保护 {String(localPlan['protectedCount'] ?? 0)} · 跳过 {String(localPlan['skippedCount'] ?? 0)}
          </div>
        )}
        {localPlanCandidates.length > 0 && (
          <div style={{ maxHeight: '180px', overflowY: 'auto', marginTop: '6px', fontSize: '11.5px' }} class="mono">
            {localPlanCandidates.slice(0, 30).map((c, i) => (
              <div key={i}>{String(c['kind'])} · {String(c['relativePath'])} · {fmtBytes(c['sizeBytes'])}</div>
            ))}
          </div>
        )}
        <JsonDetails label="查看完整 Fleet Plan JSON" value={fleetPlan} />
      </div>

      <div class="grid-cards" data-storage-growth>
        <div class="inline-card">
          <strong>7 天本地增长</strong>
          <div style={{ fontSize: '12px', marginTop: '6px' }}>{d7.text} {d7.pct}</div>
          <JsonDetails label="points" value={growth7} />
        </div>
        <div class="inline-card">
          <strong>30 天本地增长</strong>
          <div style={{ fontSize: '12px', marginTop: '6px' }}>{d30.text} {d30.pct}</div>
          <JsonDetails label="points" value={growth30} />
        </div>
        <div class="inline-card">
          <strong>Fleet 容量预测 (365d / 30d horizon)</strong>
          <div style={{ fontSize: '12px', marginTop: '6px' }}>
            {fleetGrowth ? `报告节点 ${String(fleetGrowth['reportedNodeCount'] ?? '—')} / ${String(fleetGrowth['expectedNodeCount'] ?? '—')}` : '加载中'}
          </div>
          <JsonDetails label="查看预测 forecast 详情" value={fleetGrowth} />
        </div>
      </div>

      <div class="inline-card">
        <strong>自定义窗口增长查询 & 本地存储补充</strong>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', marginTop: '8px' }}>
          <label style={{ fontSize: '12px' }}>days <input type="number" min={1} max={365} class="field-input mono" style={{ width: '80px', display: 'inline-block' }} value={customDays} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; setCustomDays(v === '' ? '' : Number(v)); }} /></label>
          <label style={{ fontSize: '12px' }}>horizonDays <input type="number" min={1} max={365} class="field-input mono" style={{ width: '80px', display: 'inline-block' }} value={customHorizon} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; setCustomHorizon(v === '' ? '' : Number(v)); }} /></label>
          <button
            type="button"
            class="pill-btn"
            onClick={() => {
              const built = buildStorageGrowthQuery(customDays, customHorizon);
              if (!built.ok) { setNotice({ tone: 'err', text: built.error }); return; }
              void api.getStorageGrowth(built.query).then(setCustomGrowth).catch((e) => setNotice({ tone: 'err', text: String(e) }));
            }}
          >
            查询本地增长
          </button>
          <button type="button" class="pill-btn" onClick={() => void api.getStorageStatus().then((v) => setLocalStatus({ ...v })).catch((e) => setNotice({ tone: 'err', text: String(e) }))}>加载本机 roots 存储明细</button>
        </div>
        {customGrowth && <JsonDetails label="自定义窗口结果" value={customGrowth} />}
        {localStatus && <JsonDetails label="本机 status() 完整输出（含各 roots 文件数与字节）" value={localStatus} />}
      </div>

      <div class="inline-card" data-storage-assets style={{ gap: '8px' }}>
        <strong>资产总览、浏览器与审计</strong>
        {assetSummary && (
          <div class="grid-cards" style={{ marginTop: '6px' }}>
            {assetScalarKeys.map((k) => (
              <div key={k} class="inline-card" style={{ padding: '6px 8px', fontSize: '12px' }}>
                <div style={{ color: 'var(--text-muted)', fontSize: '11px' }}>{k}</div>
                <strong>{k.includes('Bytes') || k === 'totalBytes' ? fmtBytes(assetSummary[k]) : String(assetSummary[k] ?? 0)}</strong>
              </div>
            ))}
          </div>
        )}
        <div class="agent-form-grid" style={{ marginTop: '8px' }}>
          <label class="field-group">
            <span class="field-label">kind</span>
            <select class="field-select" value={assetKind} onChange={(e) => setAssetKind((e.currentTarget as HTMLSelectElement).value)}>
              <option value="">全部类型</option>
              {ASSET_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">runId（可选）</span>
            <input class="field-input mono" value={assetRunId} onInput={(e) => setAssetRunId((e.currentTarget as HTMLInputElement).value)} />
          </label>
          <label class="field-group">
            <span class="field-label">limit（1–1000）</span>
            <input type="number" min={1} max={1000} class="field-input mono" value={assetLimit} onInput={(e) => { const v = (e.currentTarget as HTMLInputElement).value; setAssetLimit(v === '' ? '' : Number(v)); }} />
          </label>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '6px' }}>
          <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void queryAssets('list')}>查询资产列表</button>
          <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void queryAssets('verify')}>运行资产完整性校验</button>
          <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void runDupAudit()}>运行只读重复资产审计</button>
        </div>
        {assetsResult && <JsonDetails label="资产查询结果 JSON" value={assetsResult} />}
        {verifyResult && <JsonDetails label="完整性校验结果 JSON" value={verifyResult} />}
        {dupAudit && (
          <div class="grid-cards" data-dup-audit style={{ marginTop: '8px' }}>
            <div class="inline-card" style={{ padding: '6px' }}><div style={{ fontSize: '11px' }}>重复组数</div><strong>{String(dupAudit['duplicateGroupsTotal'] ?? 0)}</strong></div>
            <div class="inline-card" style={{ padding: '6px' }}><div style={{ fontSize: '11px' }}>重复文件数</div><strong>{String(dupAudit['duplicateFileCount'] ?? 0)}</strong></div>
            <div class="inline-card" style={{ padding: '6px' }}><div style={{ fontSize: '11px' }}>可独立去重字节</div><strong>{fmtBytes(dupAudit['independentDuplicateBytes'])}</strong></div>
          </div>
        )}
        <JsonDetails label="完整重复审计 JSON" value={dupAudit} />
      </div>

      <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
        提示：Web 存储控制面为只读概览与快照/审计工具，不执行实际文件清理；如需执行保留策略清理，请按运维流程通过 CLI 运行 <code class="mono">kdk retention run --apply</code> 或 <code class="mono">kdk retention purge --apply</code>。
      </div>
    </div>
  );
}
