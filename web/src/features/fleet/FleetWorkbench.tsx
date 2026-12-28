import { useEffect, useState } from 'preact/hooks';
import { WorkbenchHeader, WorkbenchTabs } from '../../components/WorkbenchLayout';
import { statusLabel } from '../../lib/labels';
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
      <WorkbenchHeader
        title={zh ? '节点与运维' : 'Nodes & Operations'}
        subtitle={zh ? '监控集群三层健康，管理节点接入、版本升级、事件告警与运维自动化' : 'Monitor cluster health, manage node registration, upgrades, incidents, and ops automation'}
        actions={<button type="button" class="pill-btn" onClick={onRefresh}>↻ {zh ? '刷新状态' : 'Refresh'}</button>}
      />
      <WorkbenchTabs<FleetSubTab>
        active={subTab}
        onChange={setSubTab}
        label={zh ? '运维功能分类' : 'Operations sections'}
        tabs={[
          { id: 'nodes', label: zh ? '节点与网关' : 'Nodes & Gateway' },
          { id: 'upgrade', label: zh ? '升级与同步' : 'Upgrades & Sync' },
          { id: 'incidents', label: zh ? '告警与事件' : 'Incidents', count: openIncidents.length > 0 ? openIncidents.length : undefined },
          { id: 'storage', label: zh ? '指标与存储' : 'Metrics & Storage' },
          { id: 'ops_automation', label: zh ? '运维自动化' : 'Ops Automation' },
        ]}
      />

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
                  ? (zh ? '当前没有未处理的告警事件' : 'No open incidents')
                  : openIncidents.slice(0, 4).map((inc) => `${inc.title || inc.category} (${inc.severity})`).join(' · ')}
              </div>
            </div>
            <span class={`status-chip ${openIncidents.length ? 'warn' : 'ok'}`}>{statusLabel(openIncidents.length ? 'open' : 'clear', zh)}</span>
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
              <strong style={{ fontSize: '13.5px' }}>📊 {zh ? '指标趋势与存储治理' : 'Metric Trends & Storage'}</strong>
              <div style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>{zh ? '查看关键指标时序折线、容量增长预测与数据清理计划。' : 'Inspect time-series metrics, storage growth forecasts, and cleanup plans.'}</div>
            </div>
          </div>
          <MetricsSection zh={zh} />
          <StorageSection zh={zh} />
        </div>
      )}
    </div>
  );
}

