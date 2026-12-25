/**
 * Modular Dashboard View — Storage, Lifecycle & Duplicate Asset Governance.
 */

export function renderStorageViewMarkup(): string {
  return `
      <main id="storageView" class="storage-view" style="display:none;">
        <section class="detail storage-dashboard-panel">
          <div class="detail-header">
            <div>
              <strong id="storageTitle">Storage &amp; Retention</strong>
              <div class="run-id" id="storageSubtitle">Local storage, federated node usage, and read-only retention previews.</div>
            </div>
            <div style="display:flex;gap:8px;align-items:center;">
              <span class="badge" id="storageRecoveryBadge">Recovery window: 7 days</span>
              <button id="refreshStorageBtn" type="button">Refresh</button>
            </div>
          </div>
          <div class="detail-body" id="storageBody">
            <div class="empty">Loading storage status...</div>
          </div>
        </section>
      </main>`;
}

export function renderStorageClientScript(): string {
  return `
    function formatStorageBytes(value) {
      const bytes = Number(value) || 0;
      if (bytes < 1024) return bytes + ' B';
      const units = ['KB', 'MB', 'GB', 'TB'];
      let size = bytes / 1024;
      let index = 0;
      while (size >= 1024 && index < units.length - 1) {
        size /= 1024;
        index += 1;
      }
      return size.toFixed(size >= 10 ? 1 : 2) + ' ' + units[index];
    }

    function storageStatCard(label, value, detail = '') {
      const card = el('div', { class: 'storage-stat-card' });
      card.appendChild(el('div', { class: 'storage-stat-label' }, label));
      card.appendChild(el('div', { class: 'storage-stat-value' }, value));
      if (detail) {
        card.appendChild(el('div', { class: 'storage-muted', style: 'font-size:11px;margin-top:5px;' }, detail));
      }
      return card;
    }

    function renderStorage() {
      const body = document.getElementById('storageBody');
      if (!body) return;
      body.replaceChildren();

      if (state.storageError) {
        body.appendChild(el('div', { class: 'empty storage-warning' }, state.storageError));
        body.appendChild(el('button', { type: 'button', onclick: fetchStorage }, t('refresh')));
        return;
      }

      const status = state.storageStatus;
      const plan = state.storagePlan;
      if (!status || !plan) {
        body.appendChild(el('div', { class: 'empty' }, state.lang === 'zh' ? '正在加载存储状态…' : 'Loading storage status…'));
        return;
      }

      const local = status.local || {};
      const alertPanel = el('section', { class: 'storage-alert-panel' });
      alertPanel.appendChild(el('div', { class: 'storage-section-title' },
        state.lang === 'zh' ? '容量告警与恢复记录' : 'Capacity alerts & recovery'));
      if (state.storageAlertsError) {
        alertPanel.appendChild(el('div', { class: 'storage-muted' }, state.storageAlertsError));
      } else if (!state.storageAlerts) {
        alertPanel.appendChild(el('div', { class: 'storage-muted' },
          state.lang === 'zh' ? '告警状态暂不可用。' : 'Alert state is unavailable.'));
      } else if (!state.storageAlerts.enabled) {
        alertPanel.appendChild(el('div', { class: 'storage-muted' },
          state.lang === 'zh' ? '容量告警已在配置中禁用。' : 'Capacity alerts are disabled in configuration.'));
      } else {
        const alertStatusLabels = state.lang === 'zh'
          ? { ok: '正常', warning: '预警', critical: '严重', unknown: '遥测未知', disabled: '已禁用' }
          : { ok: 'Normal', warning: 'Warning', critical: 'Critical', unknown: 'Telemetry unknown', disabled: 'Disabled' };
        alertPanel.appendChild(el('div', { class: 'storage-muted' },
          (state.lang === 'zh' ? '状态：' : 'Status: ')
          + (alertStatusLabels[state.storageAlerts.status] || state.storageAlerts.status)
          + ' · ' + (state.lang === 'zh' ? '活跃告警 ' : 'Active alerts ')
          + (state.storageAlerts.activeAlerts?.length ?? 0)
          + ' · ' + (state.lang === 'zh' ? '待确认 ' : 'Pending ')
          + (state.storageAlerts.pendingCount ?? 0)));
        const activeAlerts = state.storageAlerts.activeAlerts || [];
        if (activeAlerts.length === 0) {
          alertPanel.appendChild(el('div', { class: 'storage-muted' },
            state.lang === 'zh' ? '当前没有已触发的容量告警。' : 'There are no active capacity alerts.'));
        }
        for (const alert of activeAlerts) {
          const item = el('div', { class: 'storage-alert-item' });
          const left = el('div', {});
          left.appendChild(el('div', { class: 'storage-alert-severity ' + alert.severity },
            (alert.severity === 'critical' ? 'CRITICAL' : 'WARNING') + ' · '
            + (alert.type === 'disk_capacity'
              ? (state.lang === 'zh' ? '磁盘容量' : 'Disk capacity')
              : (state.lang === 'zh' ? '增长异常' : 'Growth anomaly'))
            + ' · ' + (alert.title || alert.nodeId)));
          left.appendChild(el('div', { class: 'storage-alert-meta' }, alert.message || ''));
          const right = el('div', { class: 'storage-alert-meta' });
          right.textContent = (state.lang === 'zh' ? '样本 ' : 'Samples ')
            + alert.sampleCount + ' · ' + new Date(alert.lastObservedAt).toLocaleString();
          item.appendChild(left);
          item.appendChild(right);
          alertPanel.appendChild(item);
        }
        const recentEvents = state.storageAlerts.recentEvents || [];
        if (recentEvents.length > 0) {
          alertPanel.appendChild(el('div', { class: 'storage-fleet-secondary' },
            state.lang === 'zh' ? '最近告警变化' : 'Recent alert transitions'));
          for (const event of recentEvents.slice(0, 5)) {
            const line = el('div', { class: 'storage-alert-meta' });
            line.textContent = new Date(event.createdAt).toLocaleString() + ' · '
              + event.action + ' · ' + event.nodeId + ' · ' + (event.message || '');
            alertPanel.appendChild(line);
          }
        }
        alertPanel.appendChild(el('div', { class: 'storage-alert-meta' },
          state.lang === 'zh'
            ? '通过独立采样、滞回和去重控制告警抖动；告警不会自动执行清理、迁移或删除。'
            : 'Distinct samples, hysteresis and deduplication reduce alert flapping. Alerts never trigger cleanup, migration or deletion.'));
      }
      body.appendChild(alertPanel);
      const recoveryBadge = document.getElementById('storageRecoveryBadge');
      if (recoveryBadge) {
        recoveryBadge.textContent = t('storageRecoveryText') + ': ' + (local.quarantineDays ?? 7) +
          (state.lang === 'zh' ? ' 天' : ' days');
      }
      const roots = local.roots || {};
      const localPlan = plan.local || {};
      const rootFiles = Object.values(roots).reduce((sum, root) => sum + (Number(root && root.files) || 0), 0);
      const rootBytes = Object.values(roots).reduce((sum, root) => sum + (Number(root && root.bytes) || 0), 0);
      const top = el('div', { class: 'storage-stat-grid' });
      top.appendChild(storageStatCard(
        state.lang === 'zh' ? '本机管理文件' : 'Local managed files',
        String(rootFiles),
        formatStorageBytes(rootBytes),
      ));
      top.appendChild(storageStatCard(
        state.lang === 'zh' ? '隔离区任务' : 'Quarantine jobs',
        String(local.quarantineJobs ?? 0),
        (local.quarantineDays ?? 7) + (state.lang === 'zh' ? ' 天恢复期' : ' day recovery window'),
      ));
      top.appendChild(storageStatCard(
        state.lang === 'zh' ? '本机清理候选' : 'Local cleanup candidates',
        String(localPlan.candidateCount ?? 0),
        formatStorageBytes(localPlan.candidateBytes ?? 0),
      ));
      top.appendChild(storageStatCard(
        state.lang === 'zh' ? '受保护文件' : 'Protected files',
        String(localPlan.protectedCount ?? 0),
        (localPlan.skippedCount ?? 0) + (state.lang === 'zh' ? ' 项跳过或未关联' : ' skipped or unassociated'),
      ));
      body.appendChild(top);

      const filesystem = local.filesystem;
      const filesystemSection = el('section', { class: 'storage-section' });
      filesystemSection.appendChild(el('div', { class: 'storage-section-title' },
        state.lang === 'zh' ? '数据所在文件系统空间' : 'Filesystem capacity for KestrelDock data'));
      if (filesystem) {
        const filesystemStats = el('div', { class: 'storage-stat-grid' });
        filesystemStats.appendChild(storageStatCard(
          state.lang === 'zh' ? '容量压力' : 'Capacity pressure',
          Number(filesystem.usedPercent).toFixed(1) + '%',
          formatStorageBytes(filesystem.capacityUsedBytes) + ' / ' + formatStorageBytes(filesystem.totalBytes),
        ));
        filesystemStats.appendChild(storageStatCard(
          state.lang === 'zh' ? '可用空间' : 'Available to KestrelDock',
          formatStorageBytes(filesystem.availableBytes),
          (state.lang === 'zh' ? '文件系统空闲：' : 'Filesystem free: ') + formatStorageBytes(filesystem.freeBytes),
        ));
        const pressureLabels = state.lang === 'zh'
          ? { normal: '正常', warning: '预警', cleanup: '达到清理阈值', emergency: '紧急' }
          : { normal: 'Normal', warning: 'Warning', cleanup: 'Cleanup threshold', emergency: 'Emergency' };
        filesystemStats.appendChild(storageStatCard(
          state.lang === 'zh' ? '磁盘压力级别' : 'Disk pressure level',
          pressureLabels[filesystem.level] || String(filesystem.level),
          (state.lang === 'zh' ? '预警 / 清理 / 紧急：' : 'Warning / cleanup / emergency: ')
            + filesystem.thresholds.warningPercent + '% / '
            + filesystem.thresholds.cleanupPercent + '% / '
            + filesystem.thresholds.emergencyPercent + '%',
        ));
        filesystemSection.appendChild(filesystemStats);
        const pressureNotes = {
          normal: state.lang === 'zh' ? '当前低于预警阈值。' : 'Below the warning threshold.',
          warning: state.lang === 'zh' ? '已达到磁盘预警阈值，建议关注容量趋势。' : 'Warning threshold reached; monitor disk growth.',
          cleanup: state.lang === 'zh' ? '已达到清理阈值；请审查生命周期计划，系统不会自动清理。' : 'Cleanup threshold reached; review the lifecycle plan. No automatic cleanup runs.',
          emergency: state.lang === 'zh' ? '已达到紧急阈值；请优先检查空间增长来源。系统不会自动删除数据。' : 'Emergency threshold reached; investigate disk growth. Data is never deleted automatically.',
        };
        filesystemSection.appendChild(el('div', { class: 'storage-muted' },
          pressureNotes[filesystem.level] || ''));
      } else {
        filesystemSection.appendChild(el('div', { class: 'storage-muted' },
          state.lang === 'zh'
            ? '无法读取数据目录所在文件系统的容量信息；磁盘阈值暂不可用。'
            : 'Filesystem capacity could not be read; disk thresholds are unavailable.'));
      }
      body.appendChild(filesystemSection);

      // Fleet-wide capacity and scheduler eligibility (read-only).
      const fleetSection = el('section', { class: 'storage-section' });
      fleetSection.appendChild(el('div', { class: 'storage-section-title' },
        state.lang === 'zh' ? '集群节点容量与调度资格' : 'Fleet capacity & scheduling eligibility'));
      const fleetTable = el('div', { class: 'storage-fleet-table' });
      const fleetHeader = el('div', { class: 'storage-fleet-row header' });
      const fleetColumnLabels = state.lang === 'zh'
        ? ['节点', '管理数据', '容量使用', '可用空间', '采样状态', '调度资格 / 原因']
        : ['Node', 'Managed data', 'Capacity used', 'Available', 'Sample freshness', 'Scheduling eligibility / reason'];
      for (const label of fleetColumnLabels) {
        fleetHeader.appendChild(el('div', { class: 'storage-fleet-cell' }, label));
      }
      fleetTable.appendChild(fleetHeader);

      const fleetNodes = [{
        nodeId: status.localNodeId || 'local',
        title: status.localNodeId || 'local',
        enabled: true,
        online: true,
        local: true,
        status: local,
        storageCapacity: status.localStorageCapacity || null,
        workerHealth: status.localWorkerHealth || null,
        health: status.localHealth || null,
        scheduling: status.localScheduling || null,
      }, ...(Array.isArray(status.nodes) ? status.nodes.map((node) => ({
        ...node,
        local: false,
        status: node.status && typeof node.status === 'object' ? node.status : null,
      })) : [])];

      const freshnessText = (sampledAt) => {
        if (!sampledAt || !Number.isFinite(Date.parse(sampledAt))) {
          return state.lang === 'zh' ? '未知 / 无采样时间' : 'Unknown / no timestamp';
        }
        const ageMs = Date.now() - Date.parse(sampledAt);
        if (ageMs < -5 * 60 * 1000) {
          return state.lang === 'zh' ? '时钟偏差' : 'Clock skew';
        }
        if (ageMs > 60 * 1000) {
          return state.lang === 'zh' ? '陈旧' : 'Stale';
        }
        const ageSeconds = Math.max(0, Math.floor(ageMs / 1000));
        return (state.lang === 'zh' ? '新鲜 · ' : 'Fresh · ') + ageSeconds
          + (state.lang === 'zh' ? ' 秒前' : 's ago');
      };

      const stateLabels = state.lang === 'zh'
        ? { eligible: '可调度', limited: '受限 / 降权', blocked: '禁止自动调度', unknown: '未知' }
        : { eligible: 'Eligible', limited: 'Limited / penalized', blocked: 'Blocked', unknown: 'Unknown' };
      const nodeStateLabels = state.lang === 'zh'
        ? { online: '在线', offline: '离线', disabled: '已禁用', error: '错误' }
        : { online: 'Online', offline: 'Offline', disabled: 'Disabled', error: 'Error' };
      const healthStateLabels = state.lang === 'zh'
        ? { ready: '就绪', degraded: '降级', unavailable: '不可用', unknown: '未知', stale: '遥测陈旧', offline: '离线', disabled: '已禁用' }
        : { ready: 'Ready', degraded: 'Degraded', unavailable: 'Unavailable', unknown: 'Unknown', stale: 'Stale telemetry', offline: 'Offline', disabled: 'Disabled' };
      const heartbeatStateLabels = state.lang === 'zh'
        ? { fresh: '新鲜', stale: '陈旧', missed: '丢失', unknown: '未知' }
        : { fresh: 'Fresh', stale: 'Stale', missed: 'Missed', unknown: 'Unknown' };

      for (const node of fleetNodes) {
        const nodeStatus = node.status && typeof node.status === 'object' ? node.status : {};
        const rootsForNode = nodeStatus.roots && typeof nodeStatus.roots === 'object'
          ? Object.values(nodeStatus.roots) : [];
        const hasManagedRoots = rootsForNode.length > 0;
        const managedBytes = hasManagedRoots
          ? rootsForNode.reduce((sum, root) => sum + (Number(root && root.bytes) || 0), 0)
          : null;
        const managedFiles = hasManagedRoots
          ? rootsForNode.reduce((sum, root) => sum + (Number(root && root.files) || 0), 0)
          : null;
        const filesystemForNode = nodeStatus.filesystem && typeof nodeStatus.filesystem === 'object'
          ? nodeStatus.filesystem : null;
        const capacity = node.storageCapacity || (node.local && filesystemForNode ? {
          total_bytes: filesystemForNode.totalBytes,
          available_bytes: filesystemForNode.availableBytes,
          used_percent: filesystemForNode.usedPercent,
          pressure_level: filesystemForNode.level,
          sampled_at: filesystemForNode.sampledAt || null,
          state: 'ok',
        } : null);
        const usedPercent = capacity && Number.isFinite(capacity.used_percent)
          ? Number(capacity.used_percent).toFixed(1) + '%' : '—';
        const availableBytes = capacity && Number.isFinite(capacity.available_bytes)
          ? formatStorageBytes(capacity.available_bytes) : '—';
        const totalBytes = capacity && Number.isFinite(capacity.total_bytes)
          ? formatStorageBytes(capacity.total_bytes) : '—';
        const sampledAt = capacity?.sampled_at || filesystemForNode?.sampledAt || null;
        const scheduling = node.scheduling || (node.local ? status.localScheduling : null);
        const schedulingState = scheduling?.state || 'unknown';
        const nodeOnline = node.enabled !== false && node.online !== false;
        const operationalState = node.enabled === false ? 'disabled'
          : !nodeOnline ? 'offline'
          : node.error ? 'error' : 'online';

        const row = el('div', { class: 'storage-fleet-row' });
        const nodeCell = el('div', { class: 'storage-fleet-cell' });
        nodeCell.appendChild(el('div', { class: 'storage-fleet-primary' }, node.title || node.nodeId));
        nodeCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
          (node.local ? (state.lang === 'zh' ? '本机 · ' : 'Local · ') : '')
          + (nodeStateLabels[operationalState] || operationalState)
          + (node.latencyMs != null ? ' · ' + node.latencyMs + ' ms' : '')));
        const health = node.health && typeof node.health === 'object' ? node.health : null;
        const healthState = health?.state || 'unknown';
        const heartbeatState = health?.heartbeat_state || 'unknown';
        nodeCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
          (state.lang === 'zh' ? '运行健康：' : 'Runtime health: ')
          + (healthStateLabels[healthState] || healthState)
          + (state.lang === 'zh' ? ' · 心跳：' : ' · Heartbeat: ')
          + (heartbeatStateLabels[heartbeatState] || heartbeatState)));
        if (health?.transition) {
          const transition = health.transition;
          nodeCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
            (state.lang === 'zh' ? '最近状态变化：' : 'Last transition: ')
            + (healthStateLabels[transition.from] || transition.from) + ' → '
            + (healthStateLabels[transition.to] || transition.to)
            + (transition.changed_at ? ' · ' + new Date(transition.changed_at).toLocaleString() : '')));
        }
        const workerHealth = node.workerHealth && typeof node.workerHealth === 'object' ? node.workerHealth : null;
        if (workerHealth) {
          const roles = Array.isArray(workerHealth.role_readiness) ? workerHealth.role_readiness : [];
          const readyRoles = roles.filter((role) => role.state === 'ready').length;
          const backendState = workerHealth.backend_summary?.state || 'unknown';
          const modelSlots = workerHealth.worker_slots?.model;
          const toolSlots = workerHealth.worker_slots?.tool;
          const detail = state.lang === 'zh'
            ? '角色就绪 ' + readyRoles + '/' + roles.length + ' · 后端 ' + backendState
              + ' · 模型槽 ' + String(modelSlots?.active ?? '—') + '/' + String(modelSlots?.limit ?? '—')
              + ' · 工具槽 ' + String(toolSlots?.active ?? '—') + '/' + String(toolSlots?.limit ?? '—')
            : 'Roles ready ' + readyRoles + '/' + roles.length + ' · Backend ' + backendState
              + ' · Model slots ' + String(modelSlots?.active ?? '—') + '/' + String(modelSlots?.limit ?? '—')
              + ' · Tool slots ' + String(toolSlots?.active ?? '—') + '/' + String(toolSlots?.limit ?? '—');
          nodeCell.appendChild(el('div', { class: 'storage-fleet-secondary' }, detail));
        }
        row.appendChild(nodeCell);

        const managedCell = el('div', { class: 'storage-fleet-cell' });
        managedCell.appendChild(el('div', { class: 'storage-fleet-primary' },
          managedBytes == null ? '—' : formatStorageBytes(managedBytes)));
        managedCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
          managedFiles == null ? (state.lang === 'zh' ? '管理数据不可用' : 'Managed data unavailable')
            : managedFiles + (state.lang === 'zh' ? ' 个文件' : ' files')));
        row.appendChild(managedCell);

        const usedCell = el('div', { class: 'storage-fleet-cell' });
        usedCell.appendChild(el('div', { class: 'storage-fleet-primary' }, usedPercent));
        usedCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
          capacity ? (state.lang === 'zh' ? '总容量 ' : 'of ') + totalBytes : (state.lang === 'zh' ? '容量未知' : 'Capacity unknown')));
        row.appendChild(usedCell);

        const availableCell = el('div', { class: 'storage-fleet-cell' });
        availableCell.appendChild(el('div', { class: 'storage-fleet-primary' }, availableBytes));
        availableCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
          capacity?.pressure_level || (state.lang === 'zh' ? '压力未知' : 'Pressure unknown')));
        row.appendChild(availableCell);

        const freshnessCell = el('div', { class: 'storage-fleet-cell' });
        freshnessCell.appendChild(el('div', { class: 'storage-fleet-primary' },
          freshnessText(sampledAt)));
        freshnessCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
          sampledAt ? new Date(sampledAt).toLocaleString() : (state.lang === 'zh' ? '等待有效遥测' : 'Awaiting valid telemetry')));
        row.appendChild(freshnessCell);

        const schedulingCell = el('div', { class: 'storage-fleet-cell' });
        schedulingCell.appendChild(el('div', {
          class: 'storage-fleet-state ' + schedulingState,
        }, stateLabels[schedulingState] || schedulingState));
        schedulingCell.appendChild(el('div', { class: 'storage-fleet-secondary' },
          (scheduling?.reasonCode || (state.lang === 'zh' ? '无资格数据' : 'No eligibility data'))
          + (scheduling?.reason ? ' · ' + scheduling.reason : '')));
        row.appendChild(schedulingCell);
        fleetTable.appendChild(row);
      }

      fleetSection.appendChild(fleetTable);
      if (fleetNodes.length <= 1) {
        fleetSection.appendChild(el('div', { class: 'storage-muted' },
          state.lang === 'zh' ? '尚未配置其他计算节点。' : 'No additional compute nodes are configured.'));
      }
      fleetSection.appendChild(el('div', { class: 'storage-muted' },
        state.lang === 'zh'
          ? '容量与调度状态为只读观测；未知或陈旧数据不会被视为可用空间。不会自动清理、迁移或删除数据。'
          : 'Capacity and scheduling are read-only observations. Unknown or stale data is never treated as available space. No data is automatically cleaned, moved, or deleted.'));
      body.appendChild(fleetSection);

      const growthSection = el('section', { class: 'storage-section storage-growth-section' });
      growthSection.appendChild(el('div', { class: 'storage-section-title' },
        state.lang === 'zh' ? '存储增长趋势' : 'Storage growth trends'));
      if (state.storageGrowthError) {
        growthSection.appendChild(el('div', { class: 'empty storage-warning' }, state.storageGrowthError));
      }
      const growth7 = state.storageGrowth7;
      const growth30 = state.storageGrowth30;
      const points7 = Array.isArray(growth7?.points) ? growth7.points : [];
      const points30 = Array.isArray(growth30?.points) ? growth30.points : [];
      const summarize = (points) => {
        if (!Array.isArray(points) || points.length < 2) return null;
        const first = points[0];
        const last = points[points.length - 1];
        const deltaBytes = Number(last.totalBytes) - Number(first.totalBytes);
        const growthPercent = Number(first.totalBytes) > 0
          ? (deltaBytes / Number(first.totalBytes)) * 100 : null;
        return { deltaBytes, growthPercent, firstDate: first.localDate, lastDate: last.localDate };
      };
      const growth7Summary = summarize(points7);
      const growth30Summary = summarize(points30);
      const latest = points30[points30.length - 1] || points7[points7.length - 1] || null;
      const signedBytes = (value) => (value > 0 ? '+' : value < 0 ? '−' : '') + formatStorageBytes(Math.abs(value));
      const growthStats = el('div', { class: 'storage-stat-grid' });
      growthStats.appendChild(storageStatCard(
        state.lang === 'zh' ? '近 7 天净增长' : 'Net growth · 7 days',
        growth7Summary ? signedBytes(growth7Summary.deltaBytes) : '—',
        growth7Summary && growth7Summary.growthPercent !== null
          ? growth7Summary.growthPercent.toFixed(1) + '%' : (state.lang === 'zh' ? '数据不足' : 'Insufficient data'),
      ));
      growthStats.appendChild(storageStatCard(
        state.lang === 'zh' ? '近 30 天净增长' : 'Net growth · 30 days',
        growth30Summary ? signedBytes(growth30Summary.deltaBytes) : '—',
        growth30Summary && growth30Summary.growthPercent !== null
          ? growth30Summary.growthPercent.toFixed(1) + '%' : (state.lang === 'zh' ? '数据不足' : 'Insufficient data'),
      ));
      growthStats.appendChild(storageStatCard(
        state.lang === 'zh' ? '最近快照时间' : 'Latest snapshot',
        latest?.capturedAt ? new Date(latest.capturedAt).toLocaleString() : '—',
        latest?.localDate || (state.lang === 'zh' ? '尚无快照' : 'No snapshots yet'),
      ));
      const latestDisk = latest?.filesystemCapacityUsedBytes;
      growthStats.appendChild(storageStatCard(
        state.lang === 'zh' ? '快照时磁盘已用' : 'Disk used at snapshot',
        latestDisk == null ? '—' : formatStorageBytes(latestDisk),
        latest?.filesystemTotalBytes == null
          ? (state.lang === 'zh' ? '磁盘探测不可用' : 'Filesystem probe unavailable')
          : formatStorageBytes(latest.filesystemTotalBytes) + ' · ' +
            (latest.filesystemUsedPercent == null ? '—' : Number(latest.filesystemUsedPercent).toFixed(1) + '%'),
      ));
      growthSection.appendChild(growthStats);

      const fleetGrowth = state.storageFleetGrowth;
      const forecast = fleetGrowth?.forecast;
      const forecastSection = el('div', { class: 'storage-forecast-card' });
      forecastSection.appendChild(el('div', { class: 'storage-subtitle' },
        state.lang === 'zh' ? '集群托管数据容量预测' : 'Fleet managed-data forecast'));
      if (state.storageFleetGrowthError) {
        forecastSection.appendChild(el('div', { class: 'empty storage-warning' }, state.storageFleetGrowthError));
      } else if (!fleetGrowth || !forecast) {
        forecastSection.appendChild(el('div', { class: 'storage-muted' },
          state.lang === 'zh' ? '正在等待集群历史数据。' : 'Waiting for fleet history.'));
      } else {
        if (fleetGrowth.status === 'partial') {
          forecastSection.appendChild(el('div', { class: 'storage-muted' },
            (state.lang === 'zh' ? '集群采样不完整：已报告 ' : 'Partial fleet coverage: ')
            + fleetGrowth.reportedNodeCount + '/' + fleetGrowth.expectedNodeCount
            + (state.lang === 'zh' ? ' 个节点；预测只使用完整日期。' : ' nodes reported; forecasts use complete days only.')));
        }
        if (forecast.status === 'insufficient') {
          forecastSection.appendChild(el('div', { class: 'storage-muted' },
            (state.lang === 'zh'
              ? '历史数据不足：至少需要 3 个完整的集群日样本，当前可用 '
              : 'Insufficient history: at least 3 complete fleet-day samples are required; currently available ')
            + forecast.sampleCount + '.'));
          forecastSection.appendChild(el('div', { class: 'storage-fleet-secondary' }, forecast.note));
        } else {
          const signedForecastBytes = (value) => (value > 0 ? '+' : value < 0 ? '−' : '')
            + formatStorageBytes(Math.abs(value));
          const qualityLabels = state.lang === 'zh'
            ? { low: '低', medium: '中', high: '高', insufficient: '不足' }
            : { low: 'Low', medium: 'Medium', high: 'High', insufficient: 'Insufficient' };
          const trendLabels = state.lang === 'zh'
            ? { growth: '增长', stable: '基本稳定', contraction: '收缩', unknown: '未知' }
            : { growth: 'Growing', stable: 'Stable', contraction: 'Contracting', unknown: 'Unknown' };
          const quality = qualityLabels[forecast.dataQuality] || forecast.dataQuality;
          const trend = trendLabels[forecast.trend] || forecast.trend;
          const forecastStats = el('div', { class: 'storage-stat-grid' });
          forecastStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '预计日均变化' : 'Estimated daily change',
            forecast.estimatedDailyGrowthBytes == null
              ? '—' : signedForecastBytes(forecast.estimatedDailyGrowthBytes),
            trend,
          ));
          forecastStats.appendChild(storageStatCard(
            (state.lang === 'zh' ? '未来 ' : 'Projected after ')
              + forecast.horizonDays + (state.lang === 'zh' ? ' 天' : ' days'),
            forecast.projectedManagedBytes == null
              ? '—' : formatStorageBytes(forecast.projectedManagedBytes),
            forecast.estimatedHorizonChangeBytes == null
              ? (state.lang === 'zh' ? '无预测变化量' : 'No projected change')
              : signedForecastBytes(forecast.estimatedHorizonChangeBytes),
          ));
          forecastStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '数据质量' : 'Data quality',
            quality,
            forecast.sampleCount + (state.lang === 'zh' ? ' 个完整样本' : ' complete samples'),
          ));
          forecastStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '预测区间' : 'Projected range',
            forecast.projectedRangeLowerBytes == null || forecast.projectedRangeUpperBytes == null
              ? '—'
              : formatStorageBytes(forecast.projectedRangeLowerBytes) + ' – '
                + formatStorageBytes(forecast.projectedRangeUpperBytes),
            forecast.lastSampleDate || '—',
          ));
          forecastSection.appendChild(forecastStats);
          forecastSection.appendChild(el('div', { class: 'storage-fleet-secondary' }, forecast.note));
        }
      }
      forecastSection.appendChild(el('div', { class: 'storage-fleet-secondary' },
        state.lang === 'zh'
          ? '该预测针对 KestrelDock 管理的数据量，不等同于整块磁盘使用量；预测区间由历史波动估算，不是概率置信区间。'
          : 'This forecast applies to KestrelDock-managed data, not total filesystem usage; the range reflects historical dispersion and is not a probabilistic confidence interval.'));
      growthSection.appendChild(forecastSection);

      if (!state.storageGrowthError && points30.length === 0) {
        growthSection.appendChild(el('div', { class: 'empty' },
          state.lang === 'zh' ? '尚无每日快照。点击下方按钮采集今日快照，后续即可形成趋势。' : 'No daily snapshots yet. Capture today’s snapshot below to start a trend.'));
      } else if (!growth7Summary && !growth30Summary) {
        growthSection.appendChild(el('div', { class: 'storage-muted' },
          state.lang === 'zh' ? '目前只有一条真实快照；趋势至少需要两个不同日期的快照。' : 'Only one real snapshot is available; at least two dates are needed to calculate a trend.'));
      }
      if (points30.length > 0) {
        const history = el('div', { class: 'storage-growth-history' });
        for (const point of points30.slice(-5).reverse()) {
          const row = el('div', { class: 'storage-growth-date-row' });
          row.appendChild(el('span', {}, point.localDate + ' · ' + formatStorageBytes(point.totalBytes)));
          row.appendChild(el('span', {}, point.filesystemUsedPercent == null
            ? (state.lang === 'zh' ? '磁盘容量不可用' : 'Disk capacity unavailable')
            : Number(point.filesystemUsedPercent).toFixed(1) + '%'));
          history.appendChild(row);
        }
        growthSection.appendChild(history);
      }
      if (state.storageSnapshotNotice) {
        growthSection.appendChild(el('div', { class: 'storage-muted' }, state.storageSnapshotNotice));
      }
      if (state.storageSnapshotError) {
        growthSection.appendChild(el('div', { class: 'empty storage-warning' }, state.storageSnapshotError));
      }
      growthSection.appendChild(el('button', {
        type: 'button',
        disabled: state.storageSnapshotLoading,
        onclick: captureStorageSnapshot,
      }, state.storageSnapshotLoading
        ? (state.lang === 'zh' ? '正在采集快照…' : 'Capturing snapshot…')
        : (state.lang === 'zh' ? '采集今日快照' : 'Capture today’s snapshot')));
      body.appendChild(growthSection);

      const assetSummary = state.storageAssets;
      if (assetSummary) {
        const assetSection = el('section', { class: 'storage-section' });
        assetSection.appendChild(el('div', { class: 'storage-section-title' },
          state.lang === 'zh' ? '统一 Run 数据资产索引' : 'Unified Run data asset index'));
        const assetStats = el('div', { class: 'storage-stat-grid' });
        assetStats.appendChild(storageStatCard(
          state.lang === 'zh' ? '登记资产' : 'Indexed assets',
          String(assetSummary.assetCount ?? 0),
          (assetSummary.runCount ?? 0) + (state.lang === 'zh' ? ' 个 Run' : ' Runs'),
        ));
        assetStats.appendChild(storageStatCard(
          state.lang === 'zh' ? '文件占用' : 'Indexed file bytes',
          formatStorageBytes(assetSummary.totalBytes ?? 0),
          (assetSummary.fileCount ?? 0) + (state.lang === 'zh' ? ' 个文件' : ' files'),
        ));
        assetStats.appendChild(storageStatCard(
          state.lang === 'zh' ? 'Outputs 镜像' : 'Output mirrors',
          formatStorageBytes(assetSummary.mirroredBytes ?? 0),
          state.lang === 'zh' ? '与原始 Artifact 关联' : 'Linked to source artifacts',
        ));
        assetStats.appendChild(storageStatCard(
          state.lang === 'zh' ? '缺失 / 阻断' : 'Missing / blocked',
          String((assetSummary.missingCount ?? 0) + (assetSummary.blockedCount ?? 0)),
          state.lang === 'zh' ? '路径安全与一致性待检查' : 'Path or integrity checks needed',
        ));
        assetSection.appendChild(assetStats);
        assetSection.appendChild(el('button', {
          type: 'button',
          id: 'runStorageDuplicateAuditBtn',
          disabled: state.storageDuplicateLoading,
          onclick: fetchStorageDuplicateAudit,
        }, state.storageDuplicateLoading
          ? (state.lang === 'zh' ? '正在审计重复内容…' : 'Auditing duplicate content…')
          : (state.lang === 'zh' ? '执行只读重复资产审计' : 'Run read-only duplicate audit')));

        if (state.storageDuplicateError) {
          assetSection.appendChild(el('div', { class: 'empty storage-warning' }, state.storageDuplicateError));
        }
        const duplicateAudit = state.storageDuplicateAudit;
        if (duplicateAudit) {
          const auditStats = el('div', { class: 'storage-stat-grid' });
          auditStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '重复内容组' : 'Duplicate groups',
            String(duplicateAudit.duplicateGroupsTotal ?? 0),
            (duplicateAudit.duplicateFileCount ?? 0) + (state.lang === 'zh' ? ' 个文件' : ' files'),
          ));
          auditStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '独立重复占用' : 'Independent duplicate bytes',
            formatStorageBytes(duplicateAudit.independentDuplicateBytes ?? 0),
            state.lang === 'zh' ? '不含声明的 Outputs 镜像关系' : 'Excludes declared Outputs mirrors',
          ));
          auditStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '预期镜像占用' : 'Declared mirror bytes',
            formatStorageBytes(duplicateAudit.declaredMirrorBytesInDuplicateGroups ?? 0),
            state.lang === 'zh' ? '兼容性副本，不作为清理建议' : 'Compatibility copies; not cleanup advice',
          ));
          auditStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '跨 Run 重复' : 'Cross-Run duplicates',
            formatStorageBytes(duplicateAudit.crossRunDuplicateBytes ?? 0),
            (duplicateAudit.crossRunDuplicateGroupsTotal ?? 0) + (state.lang === 'zh' ? ' 组' : ' groups'),
          ));
          auditStats.appendChild(storageStatCard(
            state.lang === 'zh' ? '同 Run 重复' : 'Within-Run duplicates',
            formatStorageBytes(duplicateAudit.sameRunDuplicateBytes ?? 0),
            (duplicateAudit.sameRunDuplicateGroupsTotal ?? 0) + (state.lang === 'zh' ? ' 组' : ' groups'),
          ));
          assetSection.appendChild(auditStats);
          assetSection.appendChild(el('div', { class: 'storage-muted' },
            (state.lang === 'zh' ? '扫描文件：' : 'Hashed files: ') + (duplicateAudit.hashedFiles ?? 0)
            + ' / ' + (duplicateAudit.candidateFiles ?? 0)
            + (state.lang === 'zh' ? '；按唯一文件大小跳过：' : '; skipped by unique size: ')
            + (duplicateAudit.skippedByUniqueSize ?? 0)
            + (state.lang === 'zh' ? '；元数据哈希不一致：' : '; metadata mismatches: ')
            + (duplicateAudit.metadataMismatchFiles ?? 0)));
        }
        body.appendChild(assetSection);
      }

      const rootSection = el('section', { class: 'storage-section' });
      rootSection.appendChild(el('div', { class: 'storage-section-title' }, state.lang === 'zh' ? '本地存储目录' : 'Local storage roots'));
      for (const kind of ['runs', 'outputs', 'conversations']) {
        const root = roots[kind] || {};
        const row = el('div', { class: 'storage-node-row' });
        row.appendChild(el('div', { class: 'storage-node-name' }, kind));
        row.appendChild(el('div', {}, (root.files ?? 0) + ' files'));
        row.appendChild(el('div', {}, formatStorageBytes(root.bytes ?? 0)));
        row.appendChild(el('div', { class: 'storage-muted', style: 'overflow-wrap:anywhere;' }, root.path || '-'));
        rootSection.appendChild(row);
      }
      body.appendChild(rootSection);

      const nodeSection = el('section', { class: 'storage-section' });
      nodeSection.appendChild(el('div', { class: 'storage-section-title' }, state.lang === 'zh' ? '集群节点存储' : 'Fleet node storage'));
      const nodeHeader = el('div', { class: 'storage-node-row header' });
      for (const label of (state.lang === 'zh' ? ['节点', 'Runs', 'Outputs', '状态'] : ['Node', 'Runs', 'Outputs', 'Status'])) {
        nodeHeader.appendChild(el('div', {}, label));
      }
      nodeSection.appendChild(nodeHeader);
      for (const node of (status.nodes || [])) {
        const row = el('div', { class: 'storage-node-row' });
        row.appendChild(el('div', { class: 'storage-node-name' }, node.title || node.nodeId));
        const nodeStatus = node.status || {};
        const nodeRoots = nodeStatus.roots || {};
        row.appendChild(el('div', {}, node.online ? (nodeRoots.runs?.files ?? '-') + ' / ' + formatStorageBytes(nodeRoots.runs?.bytes ?? 0) : '-'));
        row.appendChild(el('div', {}, node.online ? (nodeRoots.outputs?.files ?? '-') + ' / ' + formatStorageBytes(nodeRoots.outputs?.bytes ?? 0) : '-'));
        const nodeStatusCell = el('div', {});
        nodeStatusCell.appendChild(el(
          'div',
          { class: node.online ? 'badge ok' : 'badge warn' },
          node.online
            ? (state.lang === 'zh' ? '在线' : 'Online')
            : (node.enabled ? (state.lang === 'zh' ? '离线' : 'Offline') : (state.lang === 'zh' ? '已禁用' : 'Disabled')),
        ));
        const nodeFilesystem = nodeStatus.filesystem;
        if (node.online && nodeFilesystem && Number.isFinite(Number(nodeFilesystem.usedPercent))) {
          const nodePressureLabels = state.lang === 'zh'
            ? { normal: '正常', warning: '预警', cleanup: '清理阈值', emergency: '紧急' }
            : { normal: 'Normal', warning: 'Warning', cleanup: 'Cleanup', emergency: 'Emergency' };
          const pressureLevel = nodeFilesystem.level || 'normal';
          nodeStatusCell.appendChild(el(
            'div',
            { class: pressureLevel === 'normal' ? 'storage-muted' : 'storage-warning', style: 'margin-top:4px;' },
            Number(nodeFilesystem.usedPercent).toFixed(1) + '% · '
              + (nodePressureLabels[pressureLevel] || String(pressureLevel)),
          ));
        }
        row.appendChild(nodeStatusCell);
        nodeSection.appendChild(row);
        if (node.error) nodeSection.appendChild(el('div', { class: 'storage-warning' }, node.error));
      }
      if (!(status.nodes || []).length) {
        nodeSection.appendChild(el('div', { class: 'empty' }, state.lang === 'zh' ? '尚未注册远程计算节点。' : 'No remote compute nodes registered.'));
      }
      body.appendChild(nodeSection);

      const planSection = el('section', { class: 'storage-section' });
      planSection.appendChild(el('div', { class: 'storage-section-title' }, state.lang === 'zh' ? '清理预览（只读）' : 'Retention plan (read-only)'));
      const plans = [{
        nodeId: plan.localNodeId || 'local',
        title: state.lang === 'zh' ? '本机' : 'Local',
        plan: localPlan,
      }].concat((plan.nodes || []).filter((node) => node.plan).map((node) => ({
        nodeId: node.nodeId,
        title: node.title || node.nodeId,
        plan: node.plan,
      })));
      for (const item of plans) {
        const nodePlan = item.plan || {};
        const line = el('div', { class: 'storage-candidate' });
        line.appendChild(el('span', { class: 'storage-node-name' }, item.title));
        line.appendChild(el('span', {}, (nodePlan.candidateCount ?? 0) + ' candidates · ' + formatStorageBytes(nodePlan.candidateBytes ?? 0)));
        planSection.appendChild(line);
        for (const candidate of (nodePlan.candidates || []).slice(0, 5)) {
          const candidateRow = el('div', { class: 'storage-candidate storage-muted' });
          candidateRow.appendChild(el('span', {}, candidate.kind + ': ' + candidate.relativePath));
          candidateRow.appendChild(el('span', {}, formatStorageBytes(candidate.sizeBytes ?? 0)));
          planSection.appendChild(candidateRow);
        }
      }
      for (const node of (plan.nodes || []).filter((item) => item.error)) {
        planSection.appendChild(el('div', { class: 'storage-warning' }, node.nodeId + ': ' + node.error));
      }
      body.appendChild(planSection);

      const note = el('div', {
        class: 'storage-muted',
        style: 'font-size:12px;line-height:1.6;padding:10px 12px;border:1px solid var(--border);border-radius:8px;',
      });
      note.textContent = state.lang === 'zh'
        ? '此面板仅显示状态和清理预览，不会移动或永久删除文件。需要隔离时使用对应节点的 kdk retention run --apply；隔离期到期后，永久回收必须在该节点本地使用 kdk retention purge --apply。'
        : 'This dashboard is read-only. It does not move or permanently delete files. To quarantine, run kdk retention run --apply on the target node. After the recovery window, permanent purge must be explicitly run locally with kdk retention purge --apply.';
      body.appendChild(note);
    }

    async function fetchStorageDuplicateAudit() {
      state.storageDuplicateLoading = true;
      state.storageDuplicateError = null;
      renderStorage();
      try {
        const response = await fetch('/api/assets/duplicates?limit=20');
        if (!response.ok) throw new Error('Duplicate audit API returned HTTP ' + response.status);
        state.storageDuplicateAudit = await response.json();
      } catch (error) {
        state.storageDuplicateError = error instanceof Error ? error.message : String(error);
      } finally {
        state.storageDuplicateLoading = false;
        renderStorage();
      }
    }
    async function fetchStorage() {
      const button = document.getElementById('refreshStorageBtn');
      if (button) button.disabled = true;
      state.storageError = null;
      try {
        const results = await Promise.all([
          fetch('/api/storage/fleet/status'),
          fetch('/api/storage/fleet/plan'),
          fetch('/api/assets?limit=1'),
        ]);
        const failed = results.find((response) => !response.ok);
        if (failed) throw new Error('Storage API returned HTTP ' + failed.status);
        state.storageStatus = await results[0].json();
        state.storagePlan = await results[1].json();
        const assets = await results[2].json();
        state.storageAssets = assets.summary ?? null;
      } catch (error) {
        state.storageError = error instanceof Error ? error.message : String(error);
      } finally {
        if (button) button.disabled = false;
      }
      try {
        const alertResponse = await fetch('/api/storage/fleet/alerts', { method: 'POST' });
        if (!alertResponse.ok) throw new Error('HTTP ' + alertResponse.status);
        state.storageAlerts = await alertResponse.json();
        state.storageAlertsError = null;
      } catch (error) {
        state.storageAlerts = null;
        state.storageAlertsError = (state.lang === 'zh' ? '无法读取容量告警：' : 'Unable to load capacity alerts: ')
          + (error instanceof Error ? error.message : String(error));
      }
      await fetchStorageGrowth();
      renderStorage();
    }

    async function fetchStorageGrowth() {
      state.storageGrowthError = null;
      state.storageFleetGrowthError = null;
      try {
        const [g7Res, g30Res, fleetRes] = await Promise.all([
          fetch('/api/storage/growth?days=7'),
          fetch('/api/storage/growth?days=30'),
          fetch('/api/storage/fleet/growth?days=365&horizonDays=30'),
        ]);
        if (g7Res.ok) state.storageGrowth7 = await g7Res.json();
        else state.storageGrowth7 = null;
        if (g30Res.ok) state.storageGrowth30 = await g30Res.json();
        else state.storageGrowth30 = null;
        if (fleetRes.ok) state.storageFleetGrowth = await fleetRes.json();
        else {
          state.storageFleetGrowth = null;
          state.storageFleetGrowthError = state.lang === 'zh'
            ? '集群预测接口暂不可用' : 'Fleet forecast API is temporarily unavailable';
        }
        if (!g7Res.ok || !g30Res.ok) {
          state.storageGrowthError = state.lang === 'zh'
            ? '增长趋势接口暂不可用' : 'Growth trend API is temporarily unavailable';
        }
      } catch {
        state.storageGrowth7 = null;
        state.storageGrowth30 = null;
        state.storageFleetGrowth = null;
        state.storageGrowthError = state.lang === 'zh'
          ? '无法读取存储增长趋势' : 'Unable to load storage growth trends';
        state.storageFleetGrowthError = state.storageGrowthError;
      }
    }

    async function captureStorageSnapshot() {
      if (state.storageSnapshotLoading) return;
      state.storageSnapshotLoading = true;
      state.storageSnapshotNotice = null;
      state.storageSnapshotError = null;
      renderStorage();
      try {
        const response = await fetch('/api/storage/snapshot', { method: 'POST' });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(result?.error?.message || 'Snapshot capture failed (HTTP ' + response.status + ')');
        }
        state.storageSnapshotNotice = result.written
          ? (state.lang === 'zh' ? '已新建今日快照' : 'A new snapshot was created for today')
          : (state.lang === 'zh' ? '今日快照已存在，已复用原记录' : 'Today’s snapshot already exists; the saved record was reused');
        await fetchStorageGrowth();
      } catch (error) {
        state.storageSnapshotError = error instanceof Error ? error.message : String(error);
      } finally {
        state.storageSnapshotLoading = false;
        renderStorage();
      }
    }`;
}
