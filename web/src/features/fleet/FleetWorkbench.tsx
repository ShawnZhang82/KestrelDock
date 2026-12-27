import { useEffect, useState } from 'preact/hooks';
import {
  api,
  type IncidentSummary,
  type NodeSummary,
  type ReleaseCheckResult,
  type StatusSnapshot,
  type StorageStatusSummary,
  type UpgradeJobStatus,
} from '../../lib/api';
import { normalizeStorageStatus } from '../../lib/dashboard-data';
import { probeNode } from './fleet-actions';
import type { Lang } from '../../lib/i18n';

interface FleetWorkbenchProps {
  lang: Lang;
  status: StatusSnapshot | null;
  nodes: NodeSummary[];
  openIncidents: IncidentSummary[];
  onRefresh: () => void;
}

function tierTone(st?: string): string {
  if (!st) return '';
  const l = st.toLowerCase();
  if (l === 'ready' || l === 'verified' || l === 'ok') return 'ok';
  if (l === 'degraded' || l === 'busy' || l === 'unverified') return 'warn';
  if (l === 'unavailable' || l === 'offline' || l === 'failed') return 'err';
  return '';
}

function fmtBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes)) return '-';
  const gb = bytes / (1024 ** 3);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${(bytes / (1024 ** 2)).toFixed(0)} MB`;
}

export function FleetWorkbench({
  lang,
  status,
  nodes,
  openIncidents,
  onRefresh,
}: FleetWorkbenchProps) {
  const zh = lang === 'zh';
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err' | 'accent'; text: string } | null>(null);
  const [releaseInfo, setReleaseInfo] = useState<ReleaseCheckResult | null>(null);
  const [upgradeJob, setUpgradeJob] = useState<UpgradeJobStatus | null>(null);
  const [dryRunPlan, setDryRunPlan] = useState<string | null>(null);
  const [storage, setStorage] = useState<StorageStatusSummary | null>(null);
  const [targetTag, setTargetTag] = useState('');

  useEffect(() => {
    let alive = true;
    Promise.allSettled([
      api.getUpgradeStatus(),
      api.getStorageStatus(),
    ]).then(([up, st]) => {
      if (!alive) return;
      if (up.status === 'fulfilled') setUpgradeJob(up.value.job ?? null);
      if (st.status === 'fulfilled') setStorage(normalizeStorageStatus(st.value));
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (upgradeJob?.state !== 'running') return;
    const timer = window.setInterval(() => {
      api
        .getUpgradeStatus()
        .then((res) => {
          setUpgradeJob(res.job ?? null);
          if (res.job?.state !== 'running') onRefresh();
        })
        .catch(() => {});
    }, 3000);
    return () => window.clearInterval(timer);
  }, [upgradeJob?.state, onRefresh]);

  async function handleTestNode(nodeId: string) {
    const node = nodes.find((candidate) => candidate.id === nodeId);
    if (!node) return;
    setBusyKey(`test:${nodeId}`);
    setNotice(null);
    try {
      await probeNode(node, api, onRefresh);
      setNotice({ tone: 'ok', text: zh ? `节点 ${nodeId} 探活完成` : `Probed node ${nodeId}` });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Probe failed' });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleResetCircuit(nodeId: string) {
    setBusyKey(`reset:${nodeId}`);
    setNotice(null);
    try {
      await api.resetNodeCircuit(nodeId);
      setNotice({ tone: 'ok', text: zh ? `已复位 ${nodeId} 熔断器并重测` : `Circuit reset for ${nodeId}` });
      onRefresh();
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Circuit reset failed' });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCheckRelease() {
    setBusyKey('check-rel');
    setNotice(null);
    try {
      const res = await api.checkLatestRelease();
      setReleaseInfo(res);
      if (res.latest_tag && !targetTag) setTargetTag(res.latest_tag);
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Release check failed' });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleUpgrade(dryRun: boolean) {
    setBusyKey(dryRun ? 'dry-run' : 'upgrade');
    setNotice(null);
    try {
      const res = await api.runSystemUpgrade({
        scope: 'nodes',
        ...(targetTag.trim() ? { target_tag: targetTag.trim() } : {}),
        dry_run: dryRun,
        confirm: !dryRun,
        continue_on_node_failure: true,
      });
      if (dryRun) {
        setDryRunPlan(JSON.stringify(res.plan ?? res, null, 2).slice(0, 3200));
      } else {
        setUpgradeJob(res.job ?? null);
        setDryRunPlan(null);
        setNotice({ tone: 'accent', text: zh ? `已启动全网托管升级 ${res.job?.job_id ?? ''}` : `Started managed upgrade ${res.job?.job_id ?? ''}` });
      }
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Upgrade request failed' });
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <div class="workbench-frame">
      <div class="inline-card-head">
        <div>
          <strong style={{ fontSize: '16px' }}>{zh ? '算力集群与托管运维中心' : 'Fleet Control Center'}</strong>
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
            {zh ? '三层健康矩阵（Node / Tool / Worker）、模型槽位负载、一键托管升级与存储告警' : '3-Tier Health Matrix, live slot pressure, guided Hub-managed upgrades, incidents & storage'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          <button type="button" class="pill-btn" onClick={onRefresh}>↻ {zh ? '刷新状态' : 'Refresh'}</button>
          <a class="pill-btn" href="/legacy#nodes">{zh ? '旧版运维页 ↗' : 'Legacy Ops ↗'}</a>
        </div>
      </div>

      {notice && <div class={`status-chip ${notice.tone}`}>{notice.text}</div>}

      {/* 1. Three-Tier Health Matrix */}
      <div class="fleet-matrix-wrap">
        <table class="fleet-matrix">
          <thead>
            <tr>
              <th>{zh ? '节点' : 'Node'}</th>
              <th>Node</th>
              <th>Tool</th>
              <th>Worker</th>
              <th>{zh ? '硬件 / 模式' : 'Hardware'}</th>
              <th>{zh ? '模型槽位' : 'Slots'}</th>
              <th>{zh ? '操作' : 'Actions'}</th>
            </tr>
          </thead>
          <tbody>
            {nodes.map((node) => {
              const layers = node.readiness_layers;
              const nSt = layers?.node?.status ?? (node.online === false ? 'offline' : 'ready');
              const tSt = layers?.tool?.status ?? '-';
              const wSt = layers?.worker?.status ?? '-';
              const active = node.active_model_workers ?? 0;
              const limit = node.effective_model_limit ?? 2;
              const pct = Math.min(100, Math.round((active / Math.max(1, limit)) * 100));
              const dev = node.device;
              return (
                <tr key={node.id}>
                  <td>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span class={`dot ${node.online === false ? 'err' : 'ok'}`} />
                      <div>
                        <strong class="mono">{node.id}</strong>
                        <div class="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                          {node.version ? `v${node.version}` : '—'}
                          {node.deployment_runtime?.managed ? ' · managed' : ''}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td><span class={`status-chip ${tierTone(nSt)}`}>{nSt}</span></td>
                  <td><span class={`status-chip ${tierTone(tSt)}`}>{tSt}</span></td>
                  <td><span class={`status-chip ${tierTone(wSt)}`}>{wSt}</span></td>
                  <td style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                    {dev ? `${dev.cpu_cores ?? '?'}C · ${dev.memory_total_gb ?? '?'}GB${dev.gpu_hint && !dev.gpu_hint.includes('CPU') ? ' · GPU' : ''}` : (node.tags?.slice(0, 3).join(', ') || '—')}
                  </td>
                  <td class="tabular" style={{ fontSize: '12px' }}>
                    <span class="slot-bar"><span class="slot-bar-fill" style={{ inlineSize: `${pct}%` }} /></span>
                    {active}/{limit}
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <button
                        type="button"
                        class="pill-btn"
                        disabled={busyKey === `test:${node.id}`}
                        onClick={() => void handleTestNode(node.id)}
                      >
                        {zh ? '探活' : 'Probe'}
                      </button>
                      {!node.local && (
                        <button
                          type="button"
                          class="pill-btn"
                          disabled={busyKey === `reset:${node.id}`}
                          onClick={() => void handleResetCircuit(node.id)}
                        >
                          {zh ? '复位熔断' : 'Reset'}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* 2. Guided Managed Release Upgrade Wizard */}
      <div class="inline-card">
        <div class="inline-card-head">
          <div>
            <strong>🚀 {zh ? '集群托管升级向导（Hub 缓存加速）' : 'Managed Fleet Upgrade Wizard'}</strong>
            <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
              {zh ? `当前 Hub 版本：v${status?.version ?? '-'}` : `Current Hub version: v${status?.version ?? '-'}`}
              {releaseInfo?.latest_tag ? ` · GitHub Latest: ${releaseInfo.latest_tag}` : ''}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              class="thread-filter-input mono"
              style={{ inlineSize: '110px' }}
              value={targetTag}
              onInput={(e) => setTargetTag((e.currentTarget as HTMLInputElement).value)}
              placeholder="v0.11.0"
            />
            <button type="button" class="pill-btn" disabled={busyKey === 'check-rel'} onClick={() => void handleCheckRelease()}>
              {zh ? '检查最新版本' : 'Check Release'}
            </button>
            <button type="button" class="pill-btn" disabled={busyKey === 'dry-run'} onClick={() => void handleUpgrade(true)}>
              {zh ? '演练计划' : 'Dry-Run Plan'}
            </button>
            <button type="button" class="pill-btn primary" disabled={busyKey === 'upgrade' || upgradeJob?.state === 'running'} onClick={() => void handleUpgrade(false)}>
              {zh ? '执行全网托管升级' : 'Upgrade Fleet'}
            </button>
          </div>
        </div>

        {dryRunPlan && (
          <details open>
            <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--accent)' }}>
              {zh ? '升级演练预览' : 'Dry-Run Preview'}
            </summary>
            <pre class="diff-pre" style={{ maxBlockSize: '200px', marginTop: '6px' }}>{dryRunPlan}</pre>
          </details>
        )}

        {upgradeJob && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span class="mono" style={{ fontSize: '12px' }}>{upgradeJob.job_id}</span>
              <span class={`status-chip ${upgradeJob.state === 'succeeded' ? 'ok' : upgradeJob.state === 'running' ? 'accent' : 'err'}`}>
                {upgradeJob.state} · {upgradeJob.target_tag}
              </span>
            </div>
            {(upgradeJob.node_results ?? []).length > 0 && (
              <div class="grid-cards">
                {(upgradeJob.node_results ?? []).map((nr) => (
                  <div key={nr.node_id} class="node-health-row">
                    <span class="mono" style={{ fontWeight: 600 }}>{nr.node_id}</span>
                    <span class={`status-chip ${nr.status === 'succeeded' ? 'ok' : nr.status === 'failed' ? 'err' : nr.status === 'running' ? 'accent' : ''}`}>
                      {nr.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 3. Storage & Open Incidents Overview */}
      <div class="arena-columns">
        <div class="inline-card">
          <div class="inline-card-head">
            <strong>💾 {zh ? '存储水位概览' : 'Storage & Pressure'}</strong>
            <span class={`status-chip ${storage?.pressure === 'normal' ? 'ok' : storage?.pressure === 'warning' ? 'warn' : ''}`}>
              {storage?.pressure ?? status?.pressure ?? 'normal'}
            </span>
          </div>
          <div class="fleet-stat-row">
            <div class="fleet-stat">
              <div class="fleet-stat-lbl">{zh ? '磁盘占用' : 'Disk Used'}</div>
              <div class="fleet-stat-val tabular">{storage?.disk?.used_percent != null ? `${storage.disk.used_percent}%` : '-'}</div>
            </div>
            <div class="fleet-stat">
              <div class="fleet-stat-lbl">{zh ? '剩余空间' : 'Available'}</div>
              <div class="fleet-stat-val tabular">{fmtBytes(storage?.disk?.available_bytes)}</div>
            </div>
            <div class="fleet-stat">
              <div class="fleet-stat-lbl">{zh ? '运行数据' : 'Run Data'}</div>
              <div class="fleet-stat-val tabular">{fmtBytes(storage?.totals?.total_bytes)}</div>
            </div>
          </div>
        </div>

        <div class="inline-card">
          <div class="inline-card-head">
            <strong>⚠ {zh ? `活跃告警 (${openIncidents.length})` : `Open Incidents (${openIncidents.length})`}</strong>
          </div>
          {openIncidents.length === 0 ? (
            <div style={{ fontSize: '13px', color: 'var(--ok)' }}>✓ {zh ? '全网无未处理告警' : 'All clear — no open incidents'}</div>
          ) : (
            openIncidents.slice(0, 4).map((inc) => (
              <div key={inc.id} class="node-health-row">
                <span style={{ fontSize: '12.5px' }}>{inc.title || inc.summary || inc.category}</span>
                <span class={`status-chip ${inc.severity === 'critical' || inc.severity === 'error' ? 'err' : 'warn'}`}>{inc.severity}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
