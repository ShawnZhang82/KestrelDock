import { useState } from 'preact/hooks';
import { api, type NodeSummary, type ReleaseCheckResult, type StatusSnapshot, type UpgradeJobStatus } from '../../../lib/api';
import { buildUpgradeBody } from '../fleet-models';
import { CapabilityMatchCard } from './CapabilityMatchCard';
import { PaginatedItems, PaginationControls, usePagination } from '../../../components/PaginationBar';

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown, fallback = '—'): string {
  return typeof v === 'string' && v ? v : v !== undefined && v !== null ? String(v) : fallback;
}

function JsonPre({ value, max = 9000 }: { value: unknown; max?: number }) {
  const text = JSON.stringify(value, null, 2) ?? '';
  return (
    <pre class="mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '11px', maxHeight: '320px', overflowY: 'auto', background: 'var(--bg-canvas)', padding: '8px', borderRadius: '6px' }}>
      {text.length > max ? `${text.slice(0, max)}\n… (截断显示)` : text}
    </pre>
  );
}

export function UpgradeSyncSection({
  zh,
  status,
  nodes,
  upgradeJob,
  onUpgradeJobChange,
  onRefresh,
  onNotify,
}: {
  zh: boolean;
  status: StatusSnapshot | null;
  nodes: NodeSummary[];
  upgradeJob: UpgradeJobStatus | null;
  onUpgradeJobChange: (job: UpgradeJobStatus | null) => void;
  onRefresh: () => void;
  onNotify?: (tone: 'ok' | 'err' | 'accent', text: string) => void;
}) {
  const [scope, setScope] = useState<'nodes' | 'hub' | 'all'>('nodes');
  const [targetTag, setTargetTag] = useState('');
  const [force, setForce] = useState(false);
  const [selectedTargets, setSelectedTargets] = useState<string[]>([]);
  const [restartHub, setRestartHub] = useState(true);
  const [continueOnFail, setContinueOnFail] = useState(true);
  const [releaseInfo, setReleaseInfo] = useState<ReleaseCheckResult | null>(null);
  const [dryPlan, setDryPlan] = useState<Record<string, unknown> | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [upgradeAck, setUpgradeAck] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);

  const [verifyData, setVerifyData] = useState<Record<string, unknown> | null>(null);
  const [syncRef, setSyncRef] = useState('HEAD');
  const [includeDev, setIncludeDev] = useState(false);
  const [syncData, setSyncData] = useState<Record<string, unknown> | null>(null);
  const [snapNodeId, setSnapNodeId] = useState('');
  const [localSnap, setLocalSnap] = useState<Record<string, unknown> | null>(null);
  const [fedCaps, setFedCaps] = useState<Record<string, unknown> | null>(null);

  function notify(tone: 'ok' | 'err' | 'accent', text: string) {
    setLocalNotice({ tone, text });
    onNotify?.(tone, text);
  }

  async function checkRelease() {
    setBusyKey('check-rel');
    try {
      const res = await api.checkLatestRelease();
      setReleaseInfo(res);
      if (res.latest_tag && !targetTag) setTargetTag(res.latest_tag);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function submitUpgrade(dryRun: boolean, confirmed = false) {
    const built = buildUpgradeBody({
      scope,
      targetTag,
      targetNodes: selectedTargets,
      force,
      dryRun,
      confirm: dryRun ? undefined : confirmed,
      restartHubServices: restartHub,
      continueOnNodeFailure: continueOnFail,
    });
    if (!built.ok) {
      notify('err', built.error);
      return;
    }
    setBusyKey(dryRun ? 'dry-run' : 'upgrade');
    try {
      const res = await api.runSystemUpgrade(built.body as Parameters<typeof api.runSystemUpgrade>[0]);
      if (dryRun) {
        setDryPlan(res.plan ?? {});
        setConfirmOpen(false);
        notify('ok', `演练计划已生成：可升级 ${String(rec(res.plan)['eligible_node_count'] ?? '?')} 个节点`);
      } else {
        if (res.job) onUpgradeJobChange(res.job);
        setConfirmOpen(false);
        setDryPlan(null);
        notify('accent', `已启动托管升级任务 ${res.job?.job_id ?? ''}（可在本页实时查看进度）`);
        onRefresh();
      }
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function runFleetVerify() {
    setBusyKey('fleet-verify');
    try {
      setVerifyData(await api.getFleetVerify(true));
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function runSyncPlan() {
    setBusyKey('sync-plan');
    try {
      const res = await api.getFleetSyncPlan({ ref: syncRef.trim() || 'HEAD', includeDev });
      setSyncData(res);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  const remoteNodeOpts = nodes.filter((n) => !n.local);
  const planNodes = Array.isArray(dryPlan?.['nodes']) ? (dryPlan!['nodes'] as Array<Record<string, unknown>>) : [];
  const planPg = usePagination(planNodes, 10, [dryPlan]);
  const syncPlan = syncData ? (syncData['plan'] ? rec(syncData['plan']) : syncData) : null;

  return (
    <div class="field-stack" data-upgrade-sync-section style={{ gap: '14px' }}>
      {localNotice && <div class={`status-chip ${localNotice.tone}`} style={{ whiteSpace: 'normal' }}>{localNotice.text}</div>}

      <div class="inline-card" data-upgrade-wizard>
        <div class="inline-card-head">
          <div>
            <strong>🚀 集群托管升级向导（Hub 缓存加速）</strong>
            <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
              当前 Hub 版本: v{status?.version ?? '—'}
              {releaseInfo?.latest_tag ? ` · GitHub Latest: ${releaseInfo.latest_tag}${releaseInfo.update_available ? ' (有新版本)' : ''}` : ''}
            </div>
          </div>
          <button type="button" class="pill-btn" disabled={busyKey === 'check-rel'} onClick={() => void checkRelease()}>
            {busyKey === 'check-rel' ? '检查中…' : '检查最新版本'}
          </button>
        </div>

        {releaseInfo?.release_notes && (
          <details style={{ marginTop: '6px' }}>
            <summary style={{ cursor: 'pointer', fontSize: '12px' }}>{zh ? '版本说明' : 'Release Notes'}</summary>
            <pre class="mono" style={{ whiteSpace: 'pre-wrap', fontSize: '11.5px', maxHeight: '180px', overflowY: 'auto' }}>{releaseInfo.release_notes}</pre>
          </details>
        )}

        <div class="agent-form-grid" style={{ marginTop: '10px' }}>
          <label class="field-group">
            <span class="field-label">{zh ? '升级范围' : 'Scope'}</span>
            <select class="field-select" data-field="up-scope" value={scope} onChange={(e) => setScope((e.currentTarget as HTMLSelectElement).value as 'nodes' | 'hub' | 'all')}>
              <option value="nodes">{zh ? '仅远端托管节点' : 'Managed remote nodes only'}</option>
              <option value="hub">{zh ? '仅 Hub 控制节点' : 'Hub control node only'}</option>
              <option value="all">{zh ? 'Hub 与全部托管节点' : 'Hub and all managed nodes'}</option>
            </select>
          </label>
          <label class="field-group">
            <span class="field-label">{zh ? '目标版本（留空自动最新）' : 'Target version (auto latest)'}</span>
            <input class="field-input mono" data-field="up-target-tag" value={targetTag} onInput={(e) => setTargetTag((e.currentTarget as HTMLInputElement).value)} placeholder="vX.Y.Z" />
          </label>
        </div>
        <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', marginTop: '8px', fontSize: '12px' }}>
          <label style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
            <input type="checkbox" checked={force} onChange={(e) => setForce((e.currentTarget as HTMLInputElement).checked)} />
            <span>{zh ? '强制重装（同版本也重装）' : 'Force reinstall (same version)'}</span>
          </label>
          <label style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
            <input type="checkbox" checked={restartHub} onChange={(e) => setRestartHub((e.currentTarget as HTMLInputElement).checked)} />
            <span>{zh ? '升级完成后重启 Hub 服务' : 'Restart Hub services after upgrade'}</span>
          </label>
          <label style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
            <input type="checkbox" checked={continueOnFail} onChange={(e) => setContinueOnFail((e.currentTarget as HTMLInputElement).checked)} />
            <span>{zh ? '单节点失败时继续升级其余节点' : 'Continue other nodes on failure'}</span>
          </label>
        </div>
        {remoteNodeOpts.length > 0 && (
          <div style={{ marginTop: '8px', fontSize: '11.5px' }}>
            <span style={{ color: 'var(--text-muted)' }}>{zh ? '指定目标节点（不选择时按上方升级范围自动匹配）：' : 'Target nodes (defaults to scope selection):'}</span>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '4px' }}>
              {remoteNodeOpts.map((n) => (
                <label key={n.id} style={{ display: 'flex', gap: '4px', alignItems: 'center', border: '1px solid var(--border-subtle)', borderRadius: '6px', padding: '3px 7px' }}>
                  <input
                    type="checkbox"
                    checked={selectedTargets.includes(n.id)}
                    onChange={(e) => setSelectedTargets((prev) => (e.currentTarget as HTMLInputElement).checked ? [...prev, n.id] : prev.filter((x) => x !== n.id))}
                  />
                  <span class="mono">{n.id}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '12px', flexWrap: 'wrap' }}>
          <button type="button" class="pill-btn" data-dry-run-upgrade disabled={busyKey !== null || upgradeJob?.state === 'running'} onClick={() => void submitUpgrade(true)}>
            {busyKey === 'dry-run' ? (zh ? '正在生成预览…' : 'Planning…') : (zh ? '预览升级计划' : 'Preview Plan')}
          </button>
          <button type="button" class="pill-btn primary" data-open-live-upgrade disabled={upgradeJob?.state === 'running'} onClick={() => { setUpgradeAck(false); setConfirmOpen(true); }}>
            {upgradeJob?.state === 'running' ? '有升级任务正在运行…' : '执行托管升级'}
          </button>
        </div>

        {dryPlan && (
          <div class="inline-card" style={{ marginTop: '10px' }} data-dry-run-result>
            <div style={{ fontSize: '12.5px' }}>
              目标版本： <span class="mono">{str(dryPlan['target_tag'])}</span> · 可升级 {String(dryPlan['eligible_node_count'] ?? 0)} · 跳过 {String(dryPlan['skipped_node_count'] ?? 0)}
              {dryPlan['artifact_source'] ? ` · 包来源：${dryPlan['artifact_source'] === 'hub_cache' ? 'Hub 缓存' : 'GitHub 直连'}` : ''}
            </div>
            {planNodes.length > 0 && (
              <div style={{ overflowX: 'auto', marginTop: '8px' }}>
                <table style={{ width: '100%', fontSize: '12px', borderCollapse: 'collapse' }}>
                  <thead><tr style={{ textAlign: 'left' }}><th>节点</th><th>当前版本</th><th>动作</th><th>原因</th></tr></thead>
                  <tbody>
                    {planPg.rows.map((n, i) => (
                      <tr key={`${str(n['node_id'])}-${i}`} data-plan-node={str(n['node_id'], '')} style={{ borderTop: '1px solid var(--border-subtle)' }}>
                        <td class="mono" style={{ padding: '5px 6px' }}>{str(n['node_id'])}</td>
                        <td class="mono">{str(n['current_version'])}</td>
                        <td><span class={`status-chip ${n['action'] === 'upgrade' ? 'ok' : 'warn'}`}>{str(n['action'])}</span></td>
                        <td>{str(n['reason_code'], '')} {n['reason'] ? `— ${String(n['reason'])}` : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <PaginationControls p={planPg} />
              </div>
            )}
            <details style={{ marginTop: '6px' }}><summary style={{ cursor: 'pointer', fontSize: '11.5px' }}>原始演练 JSON</summary><JsonPre value={dryPlan} /></details>
          </div>
        )}

        {upgradeJob && (
          <div class="inline-card" style={{ marginTop: '10px' }} data-upgrade-job-panel>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
              <span class="mono">{upgradeJob.job_id ?? ''}</span>
              <span class={`status-chip ${upgradeJob.state === 'succeeded' ? 'ok' : upgradeJob.state === 'running' ? 'accent' : upgradeJob.state === 'failed' ? 'err' : ''}`}>{upgradeJob.state} · {upgradeJob.target_tag ?? ''}</span>
              {upgradeJob.current_step && <span style={{ fontSize: '11.5px' }}>step: {upgradeJob.current_step}</span>}
            </div>
            {upgradeJob.node_results && upgradeJob.node_results.length > 0 && (
              <div class="field-stack" style={{ marginTop: '6px', gap: '4px' }}>
                <PaginatedItems items={upgradeJob.node_results} renderItem={(nr) => (
                  <div key={nr.node_id} class="node-health-row">
                    <span class="mono">{nr.node_id}</span>
                    <span class={`status-chip ${nr.status === 'succeeded' ? 'ok' : nr.status === 'failed' ? 'err' : nr.status === 'running' ? 'accent' : ''}`}>{nr.status}</span>
                    {nr.message && <span style={{ fontSize: '11.5px' }}>{nr.message}</span>}
                  </div>
                )} />
              </div>
            )}
            {upgradeJob.logs && upgradeJob.logs.length > 0 && (
              <details style={{ marginTop: '6px' }}><summary style={{ fontSize: '12px', cursor: 'pointer' }}>升级日志</summary><pre class="mono" style={{ fontSize: '11px', maxHeight: '200px', overflowY: 'auto' }}>{upgradeJob.logs.slice(-50).join('\n')}</pre></details>
            )}
          </div>
        )}
      </div>

      <div class="grid-cards">
        <div class="inline-card" style={{ gap: '8px' }}>
          <div class="inline-card-head"><strong>{zh ? '集群健康校验' : 'Fleet Health Verify'}</strong><button type="button" class="pill-btn" disabled={busyKey === 'fleet-verify'} onClick={() => void runFleetVerify()}>{busyKey === 'fleet-verify' ? '探测中…' : '运行健康校验'}</button></div>
          {verifyData && (
            <div style={{ fontSize: '12px' }}>
              <span class={`status-chip ${verifyData['ok'] ? 'ok' : 'warn'}`}>{verifyData['ok'] ? 'OK' : '需关注'}</span>
              <span style={{ marginLeft: '6px' }}>healthy {String(verifyData['healthy_count'] ?? '—')} / unhealthy {String(verifyData['unhealthy_count'] ?? '—')}</span>
              <JsonPre value={verifyData} />
            </div>
          )}
        </div>

        <div class="inline-card" style={{ gap: '8px' }}>
          <div class="inline-card-head"><strong>{zh ? '节点同步计划预览' : 'Sync Plan Preview'}</strong><button type="button" class="pill-btn" disabled={busyKey === 'sync-plan'} onClick={() => void runSyncPlan()}>{busyKey === 'sync-plan' ? '加载中…' : '加载同步计划'}</button></div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <input class="field-input mono" style={{ maxWidth: '130px' }} value={syncRef} onInput={(e) => setSyncRef((e.currentTarget as HTMLInputElement).value)} placeholder="HEAD" />
            <label style={{ fontSize: '11.5px', display: 'flex', gap: '4px', alignItems: 'center' }}>
              <input type="checkbox" checked={includeDev} onChange={(e) => setIncludeDev((e.currentTarget as HTMLInputElement).checked)} />
              <span>包含开发节点</span>
            </label>
          </div>
          {syncPlan && (
            <div style={{ fontSize: '12px' }}>
              <div>ref: <span class="mono">{str(syncPlan['ref'], syncRef)}</span> · 可同步 {Array.isArray(syncPlan['targets']) ? syncPlan['targets'].length : 0} · 跳过 {Array.isArray(syncPlan['skipped']) ? syncPlan['skipped'].length : 0}</div>
              <JsonPre value={syncData} />
            </div>
          )}
        </div>
      </div>

      <div class="inline-card" style={{ gap: '8px' }}>
        <strong>{zh ? '节点能力快照' : 'Capability Snapshots'}</strong>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
          <input class="field-input mono" style={{ maxWidth: '200px' }} value={snapNodeId} onInput={(e) => setSnapNodeId((e.currentTarget as HTMLInputElement).value)} placeholder="可选 node_id（留空本机）" />
          <button type="button" class="pill-btn" onClick={() => void api.getCapabilitySnapshot(snapNodeId.trim() || undefined).then(setLocalSnap).catch((e) => notify('err', String(e)))}>查询本地/指定节点快照</button>
          <button type="button" class="pill-btn" onClick={() => void api.getFederatedCapabilities(25).then(setFedCaps).catch((e) => notify('err', String(e)))}>查询联邦能力快照</button>
        </div>
        {localSnap && <JsonPre value={localSnap} max={5000} />}
        {fedCaps && <JsonPre value={fedCaps} max={5000} />}
      </div>

      <CapabilityMatchCard zh={zh} />

      {confirmOpen && (
        <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setConfirmOpen(false); }}>
          <div class="kdk-modal-card" data-upgrade-confirm-modal style={{ maxWidth: '560px', background: 'var(--bg-surface)' }}>
            <div class="inline-card-head">
              <strong>确认执行托管升级</strong>
              <button type="button" class="pill-btn" data-cancel-live-upgrade onClick={() => setConfirmOpen(false)}>✕</button>
            </div>
            <p style={{ fontSize: '13px' }}>即将对目标节点/Hub 执行真实的版本升级与重启（不是演练）。请确认已完成 Dry-Run 计划核对或了解当前版本差异。</p>
            <ul style={{ fontSize: '12.5px', paddingLeft: '18px' }}>
              <li>scope: <span class="mono">{scope}</span></li>
              <li>target_tag: <span class="mono">{targetTag || '自动最新 release'}</span></li>
              <li>force 重装: <span>{String(force)}</span></li>
              <li>指定节点: <span>{selectedTargets.length ? selectedTargets.join(', ') : '按 scope 自动选择'}</span></li>
            </ul>
            <label style={{ display: 'flex', gap: '8px', alignItems: 'center', fontSize: '12.5px' }}>
              <input type="checkbox" data-upgrade-ack checked={upgradeAck} onChange={(e) => setUpgradeAck((e.currentTarget as HTMLInputElement).checked)} />
              <span>我确认本次为真实升级操作（非演练），目标版本与范围无误</span>
            </label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '12px' }}>
              <button type="button" class="pill-btn" data-cancel-live-upgrade-2 onClick={() => setConfirmOpen(false)}>取消</button>
              <button type="button" class="pill-btn primary" data-confirm-live-upgrade disabled={!upgradeAck || busyKey === 'upgrade'} onClick={() => void submitUpgrade(false, upgradeAck)}>
                {busyKey === 'upgrade' ? '启动中…' : '确认执行升级'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
