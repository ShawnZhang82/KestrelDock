import { useEffect, useRef, useState } from 'preact/hooks';
import { WorkbenchHeader, WorkbenchScaffold, WorkbenchTabs } from '../../components/WorkbenchLayout';
import { statusLabel } from '../../lib/labels';
import {
  api,
  type IncidentSummary,
  type NodeSummary,
  type StatusSnapshot,
  type UpgradeJobStatus,
} from '../../lib/api';
import {
  isUpgradeJobActive,
  nextUpgradePollDelayMs,
  resolveUpgradePollOutcome,
} from './upgrade-job-model';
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
  initialSubTab?: FleetSubTab | null;
  onSubTabChange?: (tab: FleetSubTab) => void;
  onOpenSchedules?: () => void;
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
  initialSubTab,
  onSubTabChange,
  onOpenSchedules,
}: FleetWorkbenchProps) {
  const zh = lang === 'zh';
  const [subTab, setSubTab] = useState<FleetSubTab>(initialSubTab ?? 'nodes');
  useEffect(() => {
    if (initialSubTab) setSubTab(initialSubTab);
  }, [initialSubTab]);
  const changeSubTab = (next: FleetSubTab) => {
    setSubTab(next);
    onSubTabChange?.(next);
  };
  const [storageView, setStorageView] = useState<'metrics' | 'storage'>('metrics');
  const [upgradeJob, setUpgradeJob] = useState<UpgradeJobStatus | null>(null);
  const [upgradePollError, setUpgradePollError] = useState<string | null>(null);
  const [upgradeTrackingLost, setUpgradeTrackingLost] = useState<string | null>(null);
  const [isHubNode, setIsHubNode] = useState<boolean | undefined>(undefined);
  const [upgradeMode, setUpgradeMode] = useState<string | undefined>(undefined);
  const [proxyHubUrl, setProxyHubUrl] = useState<string | null>(null);
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;

  useEffect(() => {
    let alive = true;
    void api.getUpgradeStatus().then((up) => {
      if (!alive) return;
      setUpgradeJob(up.job ?? null);
      if (typeof up.is_hub_node === 'boolean') setIsHubNode(up.is_hub_node);
      if (up.upgrade_mode) setUpgradeMode(up.upgrade_mode);
      if (up.proxy_hub_url !== undefined) setProxyHubUrl(up.proxy_hub_url);
    }).catch((err) => {
      if (alive) setUpgradePollError(err instanceof Error ? err.message : String(err));
    });
    return () => { alive = false; };
  }, []);

  const trackedJobId = upgradeJob?.job_id ?? null;
  const upgradeActive = isUpgradeJobActive(upgradeJob, upgradeTrackingLost);

  useEffect(() => {
    if (!upgradeActive || !trackedJobId) return;
    let stopped = false;
    let timer: number | undefined;
    let consecutiveErrors = 0;
    let stillRunning = true;

    const tick = async () => {
      try {
        const res = await api.getUpgradeStatus(trackedJobId);
        if (stopped) return;
        const outcome = resolveUpgradePollOutcome(trackedJobId, res);
        if (outcome.kind === 'lost') {
          setUpgradeTrackingLost(outcome.reason);
          setUpgradePollError(null);
          stillRunning = false;
        } else {
          setUpgradeTrackingLost(null);
          setUpgradePollError(null);
          consecutiveErrors = 0;
          setUpgradeJob(outcome.job);
          if (typeof (res as { is_hub_node?: boolean }).is_hub_node === 'boolean') {
            setIsHubNode((res as { is_hub_node?: boolean }).is_hub_node);
          }
          if (res.upgrade_mode) setUpgradeMode(res.upgrade_mode);
          if (res.proxy_hub_url !== undefined) setProxyHubUrl(res.proxy_hub_url ?? null);
          if (outcome.job.state !== 'running') {
            stillRunning = false;
            refreshRef.current();
          }
        }
      } catch (err) {
        if (stopped) return;
        consecutiveErrors += 1;
        setUpgradePollError(err instanceof Error ? err.message : String(err));
      }
      if (!stopped && stillRunning) {
        timer = window.setTimeout(() => {
          void tick();
        }, nextUpgradePollDelayMs(consecutiveErrors));
      }
    };

    void tick();
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [trackedJobId, upgradeActive]);

  const handleUpgradeJobChange = (job: UpgradeJobStatus | null) => {
    setUpgradeTrackingLost(null);
    setUpgradePollError(null);
    setUpgradeJob(job);
  };

  const refreshUpgradeMeta = async () => {
    try {
      const res = await api.getUpgradeStatus();
      if (res.upgrade_mode) setUpgradeMode(res.upgrade_mode);
      if (res.proxy_hub_url !== undefined) setProxyHubUrl(res.proxy_hub_url ?? null);
      if (typeof res.is_hub_node === 'boolean') setIsHubNode(res.is_hub_node);
    } catch {
      // status polling surfaces connectivity errors separately
    }
  };

  return (
    <WorkbenchScaffold
      frameAttrs={{ 'data-fleet-workbench': '' }}
      header={(
        <WorkbenchHeader
          title={zh ? '节点与运维' : 'Nodes & Operations'}
          subtitle={zh ? '监控集群三层健康，管理节点接入、版本升级、事件告警与运维自动化' : 'Monitor cluster health, manage node registration, upgrades, incidents, and ops automation'}
          actions={<button type="button" class="pill-btn" onClick={onRefresh}>↻ {zh ? '刷新状态' : 'Refresh'}</button>}
        />
      )}
      tabs={(
        <WorkbenchTabs<FleetSubTab>
          active={subTab}
          onChange={changeSubTab}
          label={zh ? '运维功能分类' : 'Operations sections'}
          tabs={[
            { id: 'nodes', label: zh ? '节点与网关' : 'Nodes & Gateway' },
            { id: 'upgrade', label: zh ? '升级与同步' : 'Upgrades & Sync' },
            { id: 'incidents', label: zh ? '告警与事件' : 'Incidents', count: openIncidents.length > 0 ? openIncidents.length : undefined },
            { id: 'storage', label: zh ? '资源与存储' : 'Resources & Storage' },
            { id: 'ops_automation', label: zh ? '运维自动化' : 'Ops Automation' },
          ]}
        />
      )}
    >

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
          onUpgradeJobChange={handleUpgradeJobChange}
          upgradeJobPollError={upgradePollError}
          upgradeTrackingLost={upgradeTrackingLost}
          isHubNode={isHubNode}
          upgradeMode={upgradeMode}
          proxyHubUrl={proxyHubUrl}
          onRefreshMeta={() => void refreshUpgradeMeta()}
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
        <OpsAutonomyPanel lang={lang} onOpenSchedules={onOpenSchedules} />
      )}

      {subTab === 'storage' && (
        <div class="field-stack" style={{ gap: '16px' }}>
          <WorkbenchTabs<'metrics' | 'storage'>
            small
            active={storageView}
            onChange={setStorageView}
            label={zh ? '资源与存储视图' : 'Resources and storage views'}
            tabs={[
              { id: 'metrics', label: zh ? '运行监控' : 'Resource Monitor' },
              { id: 'storage', label: zh ? '磁盘与清理' : 'Disk & Cleanup' },
            ]}
          />
          {storageView === 'metrics' && <MetricsSection zh={zh} nodes={nodes} />}
          {storageView === 'storage' && (
            <StorageSection
              zh={zh}
              activeView="storage"
              onOpenOpsAutomation={() => setSubTab('ops_automation')}
            />
          )}
        </div>
      )}
    </WorkbenchScaffold>
  );
}

