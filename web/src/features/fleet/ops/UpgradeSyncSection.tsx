import { useEffect, useState } from 'preact/hooks';
import { api, type NodeSummary, type ReleaseCheckResult, type StatusSnapshot, type UpgradeJobStatus } from '../../../lib/api';
import { buildUpgradeBody } from '../fleet-models';
import {
  allowedUpgradeScopes,
  describeUpgradeJobBanner,
  isRestartHubOptionEnabled,
  isUpgradeJobActive,
  upgradeJobChipTone,
  upgradeJobStateLabel,
  upgradeNodeStatusLabel,
  upgradeStepLabel,
} from '../upgrade-job-model';
import { CapabilityMatchCard } from './CapabilityMatchCard';
import { PaginatedItems, PaginationControls, usePagination } from '../../../components/PaginationBar';
import { JsonViewer } from '../../../components/JsonViewer';

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown, fallback = '—'): string {
  return typeof v === 'string' && v ? v : v !== undefined && v !== null ? String(v) : fallback;
}

export function UpgradeSyncSection({
  zh,
  status,
  nodes,
  upgradeJob,
  onUpgradeJobChange,
  onRefresh,
  onNotify,
  upgradeJobPollError = null,
  upgradeTrackingLost = null,
  isHubNode,
  upgradeMode,
  proxyHubUrl = null,
  onRefreshMeta,
}: {
  zh: boolean;
  status: StatusSnapshot | null;
  nodes: NodeSummary[];
  upgradeJob: UpgradeJobStatus | null;
  onUpgradeJobChange: (job: UpgradeJobStatus | null) => void;
  onRefresh: () => void;
  onNotify?: (tone: 'ok' | 'err' | 'accent', text: string) => void;
  upgradeJobPollError?: string | null;
  upgradeTrackingLost?: string | null;
  isHubNode?: boolean;
  upgradeMode?: string;
  proxyHubUrl?: string | null;
  onRefreshMeta?: () => void;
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
  const [historyJobs, setHistoryJobs] = useState<UpgradeJobStatus[]>([]);
  const [historyReloadKey, setHistoryReloadKey] = useState(0);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);

  const effectiveMode =
    upgradeMode ??
    (isHubNode === false ? 'local_non_hub' : 'local_hub');
  const allowedScopes = allowedUpgradeScopes(effectiveMode);
  const restartHubAllowed = isRestartHubOptionEnabled(scope);
  const isHubNodeNonHub = effectiveMode === 'local_non_hub';
  const isProxyMode = effectiveMode === 'hub_proxy';

  useEffect(() => {
    if (!allowedScopes.includes(scope)) setScope('nodes');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveMode, scope]);

  const jobBanner = describeUpgradeJobBanner(upgradeJob, {
    zh,
    pollError: upgradeJobPollError,
    trackingLost: upgradeTrackingLost,
  });
  const jobRunning = isUpgradeJobActive(upgradeJob, upgradeTrackingLost);
  const historyPg = usePagination(historyJobs, 10, []);

  useEffect(() => {
    let alive = true;
    api.listUpgradeJobs(50)
      .then((res) => {
        if (alive && res.jobs) setHistoryJobs(res.jobs);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [upgradeJob?.state, historyReloadKey]);

  useEffect(() => {
    if (upgradeJob && upgradeJob.state !== 'running') {
      setLocalNotice((prev) => (prev?.tone === 'accent' ? null : prev));
    }
  }, [upgradeJob?.state, upgradeJob?.job_id]);

  async function confirmCancelUpgrade() {
    setCancelBusy(true);
    try {
      const res = await api.cancelUpgrade();
      if (res.job) onUpgradeJobChange(res.job);
      setCancelOpen(false);
      if (res.cancelled) {
        notify('accent', zh ? '已发送取消请求：当前原子步骤完成后将停止后续升级。' : 'Cancellation requested.');
      } else {
        notify('err', res.reason ?? (zh ? '当前任务无法取消。' : 'Job cannot be cancelled.'));
      }
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    } finally {
      setCancelBusy(false);
    }
  }

  async function viewHistoryJob(jobId: string) {
    try {
      const res = await api.getUpgradeStatus(jobId);
      if (res.job) onUpgradeJobChange(res.job);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : String(err));
    }
  }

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
      restartHubServices: restartHubAllowed ? restartHub : false,
      continueOnNodeFailure: continueOnFail,
    });
    if (!built.ok) {
      notify('err', built.error);
      return;
    }
    if (!dryRun && !allowedScopes.includes(scope)) {
      notify('err', zh ? '当前节点未接入 Hub 控制通道，只允许执行远端托管节点升级。' : 'Scope not allowed on this unconnected non-Hub node.');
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
        if (res.upgrade_mode) onRefreshMeta?.();
        notify('accent', `已启动托管升级任务 ${res.job?.job_id ?? ''}（${isProxyMode ? '由 Hub 远程执行，可在本页实时查看进度' : '可在本页实时查看进度'}）`);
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

        {isHubNodeNonHub && (
          <div class="inline-card warn" data-non-hub-hint style={{ marginTop: '8px', fontSize: '12px', whiteSpace: 'normal' }}>
            {zh
              ? '当前节点未接入 Hub 控制通道（缺少 ops-hub.yaml），仅允许执行本机可处理的远端托管节点升级，不可选择 Hub 自升级范围。'
              : 'This node is not connected to a Hub controller; Hub self-upgrade scopes are disabled.'}
          </div>
        )}
        {isProxyMode && (
          <div class="inline-card" data-proxy-hub-hint style={{ marginTop: '8px', fontSize: '12px', whiteSpace: 'normal' }}>
            {zh
              ? '当前为非 Hub 节点，升级任务将通过已配置的 Hub 通道远程下发并由 Hub 执行（不会改动本机开发目录或本机服务）。'
              : 'Upgrade requests are delegated to the configured Hub and executed on Hub.'}
            {proxyHubUrl ? <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '3px' }}>Hub: {proxyHubUrl}</div> : null}
          </div>
        )}
        <div class="agent-form-grid" style={{ marginTop: '10px' }}>
          <label class="field-group">
            <span class="field-label">{zh ? '升级范围（执行位置：' : 'Scope (executed on: '}{effectiveMode === 'hub_proxy' ? 'Hub 远程' : effectiveMode === 'local_hub' ? '本机 Hub' : '本机'}{zh ? '）' : ')'}
            </span>
            <select class="field-select" data-field="up-scope" value={scope} onChange={(e) => setScope((e.currentTarget as HTMLSelectElement).value as 'nodes' | 'hub' | 'all')}>
              <option value="nodes">{zh ? '仅远端托管节点（不升级、不重启 Hub）' : 'Managed nodes only (Hub untouched)'}</option>
              <option value="hub" disabled={!allowedScopes.includes('hub')}>{zh ? '仅 Hub 控制节点（由 Hub 自升级）' : 'Hub control node only (self-upgraded on Hub)'}</option>
              <option value="all" disabled={!allowedScopes.includes('all')}>{zh ? 'Hub 与全部托管节点（先节点后 Hub）' : 'Hub and all managed nodes (nodes first, then Hub)'}</option>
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
          <label
            title={restartHubAllowed ? undefined : (zh ? '仅升级托管节点不会重启 Hub；该选项仅在范围包含 Hub 自升级时生效' : 'Only applies when scope includes Hub self-upgrade')}
            style={{ display: 'flex', gap: '5px', alignItems: 'center', opacity: restartHubAllowed ? 1 : 0.5, cursor: restartHubAllowed ? 'pointer' : 'not-allowed' }}
          >
            <input type="checkbox" disabled={!restartHubAllowed} checked={restartHubAllowed ? restartHub : false} onChange={(e) => setRestartHub((e.currentTarget as HTMLInputElement).checked)} />
            <span>{zh ? '升级 Hub 后重启服务并核验健康' : 'Restart Hub services and verify health after Hub upgrade'}</span>
          </label>
          <label style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
            <input type="checkbox" checked={continueOnFail} onChange={(e) => setContinueOnFail((e.currentTarget as HTMLInputElement).checked)} />
            <span>{zh ? '单节点失败时继续升级其余节点' : 'Continue other nodes on failure'}</span>
          </label>
        </div>
        <div style={{ marginTop: '4px', fontSize: '11.5px', color: 'var(--text-muted)', whiteSpace: 'normal' }}>
          {zh
            ? '说明：该选项仅控制“Hub 自身升级完成后”是否自动重启 Hub 服务并做重启后健康核验；选择“仅远端托管节点”时不涉及 Hub 升级与重启。重启 Hub 服务不会升级 Hub 代码。'
            : 'Applies only to Hub self-upgrade restarts. Restarting Hub services alone does not upgrade Hub code.'}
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
          <button type="button" class="pill-btn" data-dry-run-upgrade disabled={busyKey !== null || jobRunning} onClick={() => void submitUpgrade(true)}>
            {busyKey === 'dry-run' ? (zh ? '正在生成预览…' : 'Planning…') : (zh ? '预览升级计划' : 'Preview Plan')}
          </button>
          {jobRunning && (
            <button type="button" class="pill-btn" data-cancel-upgrade disabled={cancelBusy} onClick={() => setCancelOpen(true)}>
              {zh ? '取消升级任务' : 'Cancel Upgrade'}
            </button>
          )}
          <button type="button" class="pill-btn primary" data-open-live-upgrade disabled={jobRunning} onClick={() => { setUpgradeAck(false); setConfirmOpen(true); }}>
            {jobRunning ? (zh ? '有升级任务正在运行…' : 'Upgrade running…') : (zh ? '执行托管升级' : 'Run Managed Upgrade')}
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
            <details style={{ marginTop: '6px' }}><summary style={{ cursor: 'pointer', fontSize: '11.5px' }}>原始演练 JSON</summary><JsonViewer value={dryPlan} zh={zh} /></details>
          </div>
        )}

        {jobBanner && (
          <div
            data-upgrade-banner
            class="inline-card"
            style={{
              marginTop: '10px',
              borderColor: `var(--${jobBanner.tone === 'accent' ? 'accent' : jobBanner.tone})`,
              whiteSpace: 'normal',
              overflowWrap: 'anywhere',
              wordBreak: 'break-word',
              overflowX: 'hidden',
              maxWidth: '100%',
            }}
          >
            <strong style={{ fontSize: '13px' }}>{jobBanner.title}</strong>
            {jobBanner.detail && (
              <div style={{ fontSize: '12.5px', marginTop: '4px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                {jobBanner.detail}
              </div>
            )}
          </div>
        )}

        {(upgradeJob || upgradeTrackingLost) && (
          <div class="inline-card" style={{ marginTop: '10px', maxWidth: '100%' }} data-upgrade-job-panel>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
              <span class="mono">{upgradeJob?.job_id ?? ''}</span>
              {upgradeJob && (
                <span class={`status-chip ${upgradeJobChipTone(upgradeJob.state)}`}>
                  {upgradeJobStateLabel(upgradeJob.state, zh)}{upgradeJob.target_tag ? ` · ${upgradeJob.target_tag}` : ''}
                </span>
              )}
              {upgradeJob?.cancel_requested && upgradeJob.state === 'running' && (
                <span class="status-chip warn">{zh ? '已请求取消（等待当前步骤完成）' : 'Cancel requested'}</span>
              )}
              {upgradeJob?.current_step && (
                <span style={{ fontSize: '12px' }}>{zh ? '当前阶段：' : 'Step: '}{upgradeStepLabel(upgradeJob.current_step, zh)}</span>
              )}
            </div>
            {upgradeJob?.hub_result && (
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'baseline', marginTop: '6px', fontSize: '12px', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                <span style={{ color: 'var(--text-muted)' }}>{zh ? 'Hub 自升级：' : 'Hub self-upgrade:'}</span>
                <span class={`status-chip ${upgradeJob.hub_result.status === 'succeeded' ? 'ok' : upgradeJob.hub_result.status === 'failed' ? 'err' : 'accent'}`}>
                  {upgradeNodeStatusLabel(upgradeJob.hub_result.status, zh)}
                </span>
                <span style={{ flex: '1 1 260px', minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{upgradeJob.hub_result.message}</span>
              </div>
            )}
            {jobBanner?.showLogTail && upgradeJob?.logs && upgradeJob.logs.length > 0 && (
              <pre
                class="mono"
                style={{ marginTop: '8px', fontSize: '11.5px', padding: '8px', borderRadius: '6px', background: 'var(--bg-base)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', overflowX: 'hidden', maxWidth: '100%' }}
              >
                {upgradeJob.logs.slice(-8).join('\n')}
              </pre>
            )}
            {upgradeJob?.node_results && upgradeJob.node_results.length > 0 && (
              <div class="field-stack" style={{ marginTop: '8px', gap: '4px' }}>
                <PaginatedItems items={upgradeJob.node_results} renderItem={(nr) => (
                  <div key={nr.node_id} class="node-health-row" style={{ flexWrap: 'wrap' }}>
                    <span class="mono">{nr.node_id}</span>
                    <span class={`status-chip ${nr.status === 'succeeded' ? 'ok' : nr.status === 'failed' ? 'err' : nr.status === 'running' ? 'accent' : nr.status === 'skipped' ? 'warn' : ''}`}>
                      {upgradeNodeStatusLabel(nr.status, zh)}
                    </span>
                    {nr.message && <span style={{ fontSize: '12px', flex: '1 1 240px', minWidth: 0, whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{nr.message}</span>}
                  </div>
                )} />
              </div>
            )}
            {upgradeJob?.logs && upgradeJob.logs.length > 0 && (
              <details style={{ marginTop: '8px' }}>
                <summary style={{ fontSize: '12px', cursor: 'pointer' }}>{zh ? `查看完整升级日志（${upgradeJob.logs.length} 条）` : 'Full logs'}</summary>
                <pre class="mono" style={{ fontSize: '11px', maxHeight: '240px', overflowY: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', overflowX: 'hidden' }}>{upgradeJob.logs.slice(-100).join('\n')}</pre>
              </details>
            )}
          </div>
        )}

        <div class="inline-card" style={{ marginTop: '10px' }} data-upgrade-history>
          <div class="inline-card-head">
            <strong style={{ fontSize: '13px' }}>{zh ? '升级任务记录（含重启前持久化记录）' : 'Upgrade job history'}</strong>
            <button type="button" class="pill-btn" onClick={() => setHistoryReloadKey((k) => k + 1)}>{zh ? '刷新' : 'Refresh'}</button>
          </div>
          {historyJobs.length === 0 ? (
            <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>{zh ? '暂无历史升级任务记录' : 'No recorded upgrade jobs yet'}</div>
          ) : (
            <>
              <div style={{ overflowX: 'auto', marginTop: '6px' }}>
                <table style={{ width: '100%', fontSize: '12px', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ textAlign: 'left' }}>
                      <th>{zh ? '任务 ID' : 'Job ID'}</th>
                      <th>{zh ? '目标版本' : 'Target'}</th>
                      <th>{zh ? '状态' : 'State'}</th>
                      <th>{zh ? '开始时间' : 'Started at'}</th>
                      <th>{zh ? '操作' : 'Action'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {historyPg.rows.map((j) => (
                      <tr key={j.job_id} style={{ borderTop: '1px solid var(--border-subtle)' }}>
                        <td class="mono">{j.job_id ?? ''}</td>
                        <td class="mono">{j.target_tag ?? '—'}</td>
                        <td><span class={`status-chip ${upgradeJobChipTone(j.state)}`}>{upgradeJobStateLabel(j.state, zh)}</span></td>
                        <td>{j.started_at ? new Date(j.started_at).toLocaleString(zh ? 'zh-CN' : 'en-US') : '—'}</td>
                        <td>
                          <button type="button" class="pill-btn" data-view-upgrade-job={j.job_id ?? ''} onClick={() => void viewHistoryJob(j.job_id!)}>
                            {zh ? '查看' : 'View'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <PaginationControls p={historyPg} />
            </>
          )}
        </div>
      </div>

      <div class="grid-cards">
        <div class="inline-card" style={{ gap: '8px' }}>
          <div class="inline-card-head"><strong>{zh ? '集群健康校验' : 'Fleet Health Verify'}</strong><button type="button" class="pill-btn" disabled={busyKey === 'fleet-verify'} onClick={() => void runFleetVerify()}>{busyKey === 'fleet-verify' ? '探测中…' : '运行健康校验'}</button></div>
          {verifyData && (
            <div style={{ fontSize: '12px' }}>
              <span class={`status-chip ${verifyData['ok'] ? 'ok' : 'warn'}`}>{verifyData['ok'] ? 'OK' : '需关注'}</span>
              <span style={{ marginLeft: '6px' }}>healthy {String(verifyData['healthy_count'] ?? '—')} / unhealthy {String(verifyData['unhealthy_count'] ?? '—')}</span>
              <JsonViewer value={verifyData} zh={zh} />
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
              <JsonViewer value={syncData} zh={zh} />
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
        {localSnap && <JsonViewer value={localSnap} zh={zh} />}
        {fedCaps && <JsonViewer value={fedCaps} zh={zh} />}
      </div>

      <CapabilityMatchCard zh={zh} />

      {cancelOpen && (
        <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setCancelOpen(false); }}>
          <div class="kdk-modal-card" style={{ maxWidth: '480px', background: 'var(--bg-surface)' }}>
            <div class="inline-card-head">
              <strong>{zh ? '确认取消当前升级任务？' : 'Cancel running upgrade?'}</strong>
              <button type="button" class="pill-btn" onClick={() => setCancelOpen(false)}>✕</button>
            </div>
            <p style={{ fontSize: '13px', whiteSpace: 'normal' }}>
              {zh
                ? '取消为协作式安全取消：正在执行的单个节点原子升级/回滚步骤完成后，不再派发后续节点升级，也不会启动 Hub 自升级。已升级的节点不会自动降级。'
                : 'Cancellation stops remaining nodes at the next safe checkpoint; already-upgraded nodes stay on the new version.'}
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '12px' }}>
              <button type="button" class="pill-btn" onClick={() => setCancelOpen(false)}>{zh ? '返回' : 'Back'}</button>
              <button type="button" class="pill-btn primary" data-confirm-cancel-upgrade disabled={cancelBusy} onClick={() => void confirmCancelUpgrade()}>
                {cancelBusy ? (zh ? '正在取消…' : 'Cancelling…') : (zh ? '确认取消升级' : 'Confirm cancel')}
              </button>
            </div>
          </div>
        </div>
      )}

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
              <li>{zh ? '执行位置' : 'Executed on'}: <span>{isProxyMode ? (zh ? 'Hub 远程执行' : 'Remote Hub') : (zh ? '本机进程' : 'Local process')}</span></li>
              <li>{zh ? 'Hub 升级后重启并核验' : 'Restart Hub after Hub upgrade'}: <span>{String(restartHubAllowed && restartHub)}</span></li>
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
