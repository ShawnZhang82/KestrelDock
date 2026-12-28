import { useEffect, useState } from 'preact/hooks';
import {
  api,
  type IncidentSummary,
  type NodeSummary,
  type StatusSnapshot,
  type StorageStatusSummary,
  type UpgradeJobStatus,
} from '../../lib/api';
import { normalizeStorageStatus } from '../../lib/dashboard-data';
import type { Lang } from '../../lib/i18n';
import { NodesGatewaySection } from './nodes/NodesGatewaySection';
import { UpgradeSyncSection } from './ops/UpgradeSyncSection';
import { IncidentsSection } from './ops/IncidentsSection';
import { StorageSection } from './ops/StorageSection';
import { MetricsSection } from './ops/MetricsSection';
import { OpsAutonomyPanel } from '../ops/OpsAutonomyPanel';

interface FleetWorkbenchProps {
  lang: Lang;
  status: StatusSnapshot | null;
  nodes: NodeSummary[];
  openIncidents: IncidentSummary[];
  onRefresh: () => void;
  activeHubContextNodeId?: string | null;
  onSetHubContextNode?: (nodeId: string | null) => void;
}

type FleetSubTab = 'nodes' | 'upgrade' | 'incidents' | 'storage' | 'ops_automation';

function fmtBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '-';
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
  activeHubContextNodeId = null,
  onSetHubContextNode,
}: FleetWorkbenchProps) {
  const zh = lang === 'zh';
  const [subTab, setSubTab] = useState<FleetSubTab>('nodes');
  const [upgradeJob, setUpgradeJob] = useState<UpgradeJobStatus | null>(null);
  const [storage, setStorage] = useState<StorageStatusSummary | null>(null);

  useEffect(() => {
    let alive = true;
    void Promise.allSettled([api.getUpgradeStatus(), api.getStorageStatus()]).then(([up, st]) => {
      if (!alive) return;
      if (up.status === 'fulfilled') setUpgradeJob(up.value.job ?? null);
      if (st.status === 'fulfilled') setStorage(normalizeStorageStatus(st.value));
    });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (upgradeJob?.state !== 'running') return;
    const timer = window.setInterval(() => {
      api.getUpgradeStatus()
        .then((res) => {
          setUpgradeJob(res.job ?? null);
          if (res.job?.state !== 'running') onRefresh();
        })
        .catch(() => {});
    }, 3000);
    return () => window.clearInterval(timer);
  }, [upgradeJob?.state, onRefresh]);

  return (
    <div class="workbench-frame" data-fleet-workbench>
      <div class="inline-card-head" style={{ flexWrap: 'wrap', gap: '10px' }}>
        <div>
          <strong style={{ fontSize: '16px' }}>{zh ? '算力集群与托管运维中心' : 'Fleet Control Center'}</strong>
          <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
            {zh ? '节点与网关、升级与同步、告警与事件、指标与存储一体化控制面' : 'Nodes & Gateway, Upgrade & Sync, Incidents, Metrics & Storage'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <div class="mode-tabs" role="tablist">
            {([
              ['nodes', zh ? '节点与网关' : 'Nodes & Gateway'],
              ['upgrade', zh ? '升级与同步' : 'Upgrade & Sync'],
              ['incidents', zh ? '告警与事件' : 'Incidents'],
              ['storage', zh ? '指标与存储' : 'Metrics & Storage'],
              ['ops_automation', zh ? '运维自动化' : 'Ops Automation'],
            ] as const).map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={subTab === id} class={`mode-tab ${subTab === id ? 'active' : ''}`} onClick={() => setSubTab(id)}>
                {label}
              </button>
            ))}
          </div>
          <button type="button" class="pill-btn" onClick={onRefresh}>↻ {zh ? '刷新状态' : 'Refresh'}</button>
        </div>
      </div>

      {subTab === 'nodes' && (
        <NodesGatewaySection
          zh={zh}
          statusNodes={nodes}
          status={status}
          onRefreshStatus={onRefresh}
          activeHubContextNodeId={activeHubContextNodeId}
          onSelectHubContextNode={(id) => onSetHubContextNode?.(id)}
        />
      )}

      {subTab === 'upgrade' && (
        <UpgradeSyncSection
          zh={zh}
          status={status}
          nodes={nodes}
          upgradeJob={upgradeJob}
          onUpgradeJobChange={setUpgradeJob}
          onRefresh={onRefresh}
        />
      )}

      {subTab === 'incidents' && (
        <div class="field-stack" style={{ gap: '12px' }}>
          <div class="inline-card"><div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', width: '100%' }}>
            <div>
              <strong>⚠ {zh ? `活跃告警 (${openIncidents.length})` : `Open Incidents (${openIncidents.length})`}</strong>
              <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '2px' }}>
                {openIncidents.length === 0
                  ? (zh ? '当前没有 status=open 的未处理告警' : 'No open incidents')
                  : openIncidents.slice(0, 4).map((inc) => `${inc.title || inc.category} (${inc.severity})`).join(' · ')}
              </div>
            </div>
            <span class={`status-chip ${openIncidents.length ? 'warn' : 'ok'}`}>{openIncidents.length ? 'open' : 'clear'}</span>
          </div></div>
          <IncidentsSection zh={zh} initialOpenIncidents={openIncidents} />
        </div>
      )}

      {subTab === 'ops_automation' && (
        <OpsAutonomyPanel lang={lang} />
      )}

      {subTab === 'storage' && (
        <div class="field-stack" style={{ gap: '14px' }}>
          <div class="grid-cards">
            <div class="inline-card">
              <div class="inline-card-head">
                <strong>💾 {zh ? '存储水位概览' : 'Storage & Pressure'}</strong>
                <span class={`status-chip ${storage?.pressure === 'normal' ? 'ok' : storage?.pressure === 'warning' ? 'warn' : ''}`}>{storage?.pressure ?? status?.pressure ?? 'normal'}</span>
              </div>
              <div class="fleet-stat-row">
                <div class="fleet-stat"><div class="fleet-stat-lbl">{zh ? '磁盘占用' : 'Disk Used'}</div><div class="fleet-stat-val tabular">{storage?.disk?.used_percent != null ? `${storage.disk.used_percent}%` : '-'}</div></div>
                <div class="fleet-stat"><div class="fleet-stat-lbl">{zh ? '剩余空间' : 'Available'}</div><div class="fleet-stat-val tabular">{fmtBytes(storage?.disk?.available_bytes)}</div></div>
                <div class="fleet-stat"><div class="fleet-stat-lbl">{zh ? '运行数据' : 'Run Data'}</div><div class="fleet-stat-val tabular">{fmtBytes(storage?.totals?.total_bytes)}</div></div>
              </div>
            </div>
            <div class="inline-card" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: '6px' }}>
              <strong style={{ fontSize: '13px' }}>📊 指标图表 (Metrics)</strong>
              <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>下方依次展示指标时序折线与完整存储控制面区块。</div>
            </div>
          </div>
          <MetricsSection zh={zh} />
          <StorageSection zh={zh} />
        </div>
      )}
    </div>
  );
}

