import fs from 'node:fs/promises';
import path from 'node:path';
import { LifecycleFleetManager } from '../../core/lifecycle-fleet-manager.js';
import { LifecycleManager } from '../../core/lifecycle-manager.js';
import { buildOperationProposals } from '../../core/operation-proposals.js';
import type { OperationsIncidentQuery } from '../../core/operations-incidents.js';
import { RunAssetRegistry, type RunAssetKind } from '../../core/run-asset-registry.js';
import { StorageAlertManager } from '../../core/storage-alert-manager.js';
import { StorageFleetGrowthManager } from '../../core/storage-fleet-growth.js';
import {
  calculateStorageForecast,
  DEFAULT_STORAGE_FORECAST_HORIZON_DAYS,
  MAX_STORAGE_FORECAST_HORIZON_DAYS,
  MIN_STORAGE_FORECAST_HORIZON_DAYS,
} from '../../core/storage-forecast.js';
import {
  DEFAULT_GROWTH_DAYS,
  MAX_GROWTH_DAYS,
  MIN_GROWTH_DAYS,
  StorageSnapshotStore,
} from '../../core/storage-snapshot.js';
import { readJsonBody, safeDecodePathSegment, sendJson, type WebRouteContext } from '../http.js';

async function safeDirUsage(targetPath: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 8) return;
    let stat;
    try {
      stat = await fs.lstat(dir);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) return;
    if (stat.isFile()) {
      files += 1;
      bytes += stat.size;
      return;
    }
    if (!stat.isDirectory()) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        const st = await fs.lstat(full).catch(() => null);
        if (st && st.isFile() && !st.isSymbolicLink()) {
          files += 1;
          bytes += st.size;
        }
      }
    }
  };
  await walk(targetPath, 0);
  return { files, bytes };
}

async function safeDatabaseUsage(dbFile: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    const st = await fs.lstat(`${dbFile}${suffix}`).catch(() => null);
    if (st && st.isFile() && !st.isSymbolicLink()) {
      files += 1;
      bytes += st.size;
    }
  }
  return { files, bytes };
}

export async function handleObservabilityRoutes(ctx: WebRouteContext): Promise<boolean> {
  const { res, method, url, pathname, apiPrincipal, dispatcher, scalingRecommendationManager } = ctx;

  if (method === 'GET' && pathname === '/api/metrics/latest') {
    const query: Record<string, unknown> = {};
    for (const key of ['name', 'subject_kind', 'subject_id', 'since', 'until'] as const) {
      const value = url.searchParams.get(key);
      if (value !== null) query[key] = value;
    }
    const rawLimit = url.searchParams.get('limit');
    if (rawLimit !== null) {
      if (!/^[1-9]\d*$/.test(rawLimit) || !Number.isSafeInteger(Number(rawLimit))) {
        sendJson(res, 400, { error: { code: 'invalid_metric_query', message: 'Invalid limit' } });
        return true;
      }
      query['limit'] = Number(rawLimit);
    }
    try {
      sendJson(res, 200, dispatcher.listLatestMetricSamples(query));
    } catch (error) {
      sendJson(res, 400, { error: { code: 'invalid_metric_query', message: error instanceof Error ? error.message : 'Invalid metric query' } });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/metrics/federated') {
    const query: Record<string, unknown> = {};
    for (const key of ['name', 'subject_kind', 'subject_id', 'since', 'until'] as const) {
      const value = url.searchParams.get(key);
      if (value !== null) query[key] = value;
    }
    const rawLimit = url.searchParams.get('limit');
    if (rawLimit !== null) {
      if (!/^[1-9]\d*$/.test(rawLimit) || !Number.isSafeInteger(Number(rawLimit))) {
        sendJson(res, 400, { error: { code: 'invalid_metric_query', message: 'Invalid limit' } });
        return true;
      }
      query['limit'] = Number(rawLimit);
    }
    const cursor = url.searchParams.get('cursor') ?? undefined;
    try {
      sendJson(res, 200, await dispatcher.listFederatedMetricSamples(query, cursor));
    } catch (error) {
      sendJson(res, 400, { error: { code: 'invalid_metric_query', message: error instanceof Error ? error.message : 'Invalid metric query' } });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/incidents') {
    const query: Record<string, unknown> = {};
    for (const [param, key] of [
      ['status', 'status'], ['category', 'category'], ['severity', 'severity'],
      ['resource_kind', 'resourceKind'], ['resource_id', 'resourceId'], ['run_id', 'runId'], ['node_id', 'nodeId'],
    ] as const) {
      const value = url.searchParams.get(param);
      if (value !== null) query[key] = value;
    }
    for (const [param, key] of [['after_id', 'afterId'], ['limit', 'limit']] as const) {
      const value = url.searchParams.get(param);
      if (value !== null) {
        if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
          sendJson(res, 400, { error: { code: 'invalid_incident_query', message: `Invalid ${param}` } });
          return true;
        }
        query[key] = Number(value);
      }
    }
    if (apiPrincipal && !apiPrincipal.platformWide) query['tenantId'] = apiPrincipal.tenantId;
    try {
      sendJson(res, 200, dispatcher.stateStore.listOperationsIncidents(query as OperationsIncidentQuery));
    } catch (error) {
      sendJson(res, 400, { error: { code: 'invalid_incident_query', message: error instanceof Error ? error.message : 'Invalid incident query' } });
    }
    return true;
  }

  const incidentMatch = pathname.match(/^\/api\/incidents\/([0-9]+)$/);
  if (method === 'GET' && incidentMatch) {
    const id = Number(incidentMatch[1]);
    if (!Number.isSafeInteger(id) || id < 1) {
      sendJson(res, 400, { error: { code: 'invalid_incident_id', message: 'Invalid incident ID' } });
      return true;
    }
    const incident = dispatcher.stateStore.getOperationsIncident(
      id, apiPrincipal && !apiPrincipal.platformWide ? apiPrincipal.tenantId : undefined,
    );
    if (!incident) sendJson(res, 404, { error: { code: 'incident_not_found', message: 'Operations incident not found' } });
    else sendJson(res, 200, incident);
    return true;
  }

  if (method === 'GET' && pathname === '/api/metrics/definitions') {
    sendJson(res, 200, dispatcher.getMetricDefinitions());
    return true;
  }

  if (method === 'GET' && pathname === '/api/metrics') {
    const query: Record<string, unknown> = {};
    for (const key of ['name', 'subject_kind', 'subject_id', 'since', 'until'] as const) {
      const value = url.searchParams.get(key);
      if (value !== null) query[key] = value;
    }
    for (const key of ['after_id', 'limit'] as const) {
      const value = url.searchParams.get(key);
      if (value !== null) {
        if (!/^(0|[1-9]\d*)$/.test(value)) {
          sendJson(res, 400, { error: { code: 'invalid_metric_query', message: `Invalid ${key}` } });
          return true;
        }
        const number = Number(value);
        if (!Number.isSafeInteger(number)) {
          sendJson(res, 400, { error: { code: 'invalid_metric_query', message: `Invalid ${key}` } });
          return true;
        }
        query[key] = number;
      }
    }
    try {
      sendJson(res, 200, dispatcher.listMetricSamples(query));
    } catch (error) {
      sendJson(res, 400, { error: { code: 'invalid_metric_query', message: error instanceof Error ? error.message : 'Invalid metric query' } });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/scaling/recommendations') {
    const [local, remotes] = await Promise.all([
      dispatcher.getStatus(),
      dispatcher.nodeFederation.probeAllNodes({ enabledOnly: true }),
    ]);
    const configuredNodeIds = dispatcher.nodeFederation.listNodes()
      .filter((node) => node.enabled)
      .map((node) => node.id);
    const scaling = scalingRecommendationManager.observeFleet({
      localNodeId: dispatcher.nodeFederation.localNodeId,
      local,
      remotes,
      configuredNodeIds,
    });
    const proposals = buildOperationProposals(scaling);
    dispatcher.stateStore.registerOperationProposals(proposals);
    sendJson(res, 200, { ...scaling, proposals });
    return true;
  }

  if (method === 'GET' && pathname === '/api/storage/status') {
    const manager = new LifecycleManager({
      config: dispatcher.config,
      stateStore: dispatcher.stateStore,
      projectManager: dispatcher.projectManager,
    });
    const status = await manager.status();
    const userDataDir = dispatcher.config.paths.userDataDir;
    const workspacesDir = dispatcher.config.paths.workspacesDir;
    const releaseCacheDir = path.join(userDataDir, 'release-cache');
    const quarantineDir = path.join(userDataDir, 'quarantine');
    const dbFile = dispatcher.config.paths.sqliteDb;
    const [workspaces, releaseCache, quarantine, database] = await Promise.all([
      safeDirUsage(workspacesDir),
      safeDirUsage(releaseCacheDir),
      safeDirUsage(quarantineDir),
      safeDatabaseUsage(dbFile),
    ]);
    const breakdown = [
      { key: 'runs', path: status.roots.runs.path, files: status.roots.runs.files, bytes: status.roots.runs.bytes },
      { key: 'outputs', path: status.roots.outputs.path, files: status.roots.outputs.files, bytes: status.roots.outputs.bytes },
      { key: 'conversations', path: status.roots.conversations.path, files: status.roots.conversations.files, bytes: status.roots.conversations.bytes },
      { key: 'workspaces', path: workspacesDir, files: workspaces.files, bytes: workspaces.bytes },
      { key: 'release_cache', path: releaseCacheDir, files: releaseCache.files, bytes: releaseCache.bytes },
      { key: 'quarantine', path: quarantineDir, files: quarantine.files, bytes: quarantine.bytes },
      { key: 'database', path: dbFile, files: database.files, bytes: database.bytes },
    ];
    sendJson(res, 200, { ...status, breakdown });
    return true;
  }

  if (method === 'GET' && pathname === '/api/storage/quarantine') {
    const manager = new LifecycleManager({
      config: dispatcher.config,
      stateStore: dispatcher.stateStore,
      projectManager: dispatcher.projectManager,
    });
    const jobs = await manager.listQuarantineJobs();
    sendJson(res, 200, { jobs, quarantineDays: dispatcher.config.lifecycle.quarantine_days });
    return true;
  }

  if (method === 'POST' && pathname === '/api/storage/retention/apply') {
    if (apiPrincipal && (!apiPrincipal.platformWide || apiPrincipal.readOnly)) {
      sendJson(res, 403, { error: { code: 'platform_operator_required', message: 'Platform operator write privileges are required' } });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(ctx.req);
    } catch {
      sendJson(res, 400, { error: { code: 'invalid_json', message: 'Request body must be a JSON object' } });
      return true;
    }
    if (body['confirm'] !== true) {
      sendJson(res, 400, { error: { code: 'confirmation_required', message: 'confirm: true is required to move candidates to quarantine' } });
      return true;
    }
    const manager = new LifecycleManager({
      config: dispatcher.config,
      stateStore: dispatcher.stateStore,
      projectManager: dispatcher.projectManager,
    });
    try {
      const result = await manager.run({ apply: true });
      sendJson(res, 200, { ok: true, applied: result });
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'retention_apply_failed', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  const restoreQuarantineMatch = pathname.match(/^\/api\/storage\/quarantine\/([^/]+)\/restore$/);
  if (method === 'POST' && restoreQuarantineMatch?.[1]) {
    if (apiPrincipal && (!apiPrincipal.platformWide || apiPrincipal.readOnly)) {
      sendJson(res, 403, { error: { code: 'platform_operator_required', message: 'Platform operator write privileges are required' } });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(ctx.req);
    } catch {
      sendJson(res, 400, { error: { code: 'invalid_json', message: 'Request body must be a JSON object' } });
      return true;
    }
    if (body['confirm'] !== true) {
      sendJson(res, 400, { error: { code: 'confirmation_required', message: 'confirm: true is required to restore quarantined files' } });
      return true;
    }
    const jobId = safeDecodePathSegment(restoreQuarantineMatch[1]);
    const manager = new LifecycleManager({
      config: dispatcher.config,
      stateStore: dispatcher.stateStore,
      projectManager: dispatcher.projectManager,
    });
    try {
      const result = await manager.restore(jobId);
      sendJson(res, 200, { ok: true, restored: result });
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'quarantine_restore_failed', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/storage/plan') {
    const manager = new LifecycleManager({
      config: dispatcher.config,
      stateStore: dispatcher.stateStore,
      projectManager: dispatcher.projectManager,
    });
    sendJson(res, 200, await manager.plan());
    return true;
  }

  if (method === 'GET' && pathname === '/api/storage/growth') {
    const daysRaw = url.searchParams.get('days');
    const days = daysRaw === null ? DEFAULT_GROWTH_DAYS : Number(daysRaw);
    const horizonRaw = url.searchParams.get('horizonDays');
    const horizonDays = horizonRaw === null
      ? DEFAULT_STORAGE_FORECAST_HORIZON_DAYS : Number(horizonRaw);
    if (!Number.isInteger(days) || days < MIN_GROWTH_DAYS || days > MAX_GROWTH_DAYS) {
      sendJson(res, 400, {
        error: 'Growth days must be an integer between '
          + MIN_GROWTH_DAYS + ' and ' + MAX_GROWTH_DAYS,
      });
      return true;
    }
    if (!Number.isInteger(horizonDays)
      || horizonDays < MIN_STORAGE_FORECAST_HORIZON_DAYS
      || horizonDays > MAX_STORAGE_FORECAST_HORIZON_DAYS) {
      sendJson(res, 400, {
        error: 'Forecast horizon must be an integer between '
          + MIN_STORAGE_FORECAST_HORIZON_DAYS + ' and ' + MAX_STORAGE_FORECAST_HORIZON_DAYS,
      });
      return true;
    }
    const store = new StorageSnapshotStore({
      userDataDir: dispatcher.config.paths.userDataDir,
      nodeId: dispatcher.nodeFederation.localNodeId,
    });
    try {
      const report = await store.readGrowth(days);
      const localFleetPoints = report.points.map((pt) => ({
        utcDate: pt.localDate,
        complete: true,
        expectedNodeCount: 1,
        observedNodeCount: 1,
        observedManagedBytes: pt.totalBytes,
        filesystemCapacityNodeCount: pt.filesystemTotalBytes !== null ? 1 : 0,
        observedFilesystemCapacityBytes: pt.filesystemTotalBytes,
        observedFilesystemAvailableBytes: pt.filesystemAvailableBytes,
        observedFilesystemUsedBytes: pt.filesystemCapacityUsedBytes,
        deltaBytes: pt.deltaBytes,
        growthPercent: pt.growthPercent,
      }));
      const forecast = calculateStorageForecast(localFleetPoints as never, horizonDays);
      sendJson(res, 200, { ...report, horizonDays, forecast });
    } catch {
      sendJson(res, 500, {
        error: { code: 'storage_growth_read_failed', message: 'Storage growth report failed' },
      });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/storage/snapshot') {
    const store = new StorageSnapshotStore({
      userDataDir: dispatcher.config.paths.userDataDir,
      nodeId: dispatcher.nodeFederation.localNodeId,
    });
    try {
      const manager = new LifecycleManager({
        config: dispatcher.config,
        stateStore: dispatcher.stateStore,
        projectManager: dispatcher.projectManager,
      });
      const status = await manager.status();
      const result = await store.appendWithResult(status);
      sendJson(res, result.written ? 201 : 200, result);
    } catch {
      sendJson(res, 500, {
        error: { code: 'storage_snapshot_failed', message: 'Storage snapshot capture failed' },
      });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/assets') {
    const kind = url.searchParams.get('kind') as RunAssetKind | null;
    const limitRaw = url.searchParams.get('limit');
    const offsetRaw = url.searchParams.get('offset');
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 250;
    const offset = offsetRaw ? Number.parseInt(offsetRaw, 10) : 0;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000
      || !Number.isSafeInteger(offset) || offset < 0) {
      sendJson(res, 400, { error: 'Invalid assets pagination parameters' });
      return true;
    }
    const registry = new RunAssetRegistry(dispatcher.stateStore);
    sendJson(res, 200, registry.list({
      runId: url.searchParams.get('runId') ?? undefined,
      tenantId: apiPrincipal?.tenantId,
      kind: kind ?? undefined,
      limit,
      offset,
    }));
    return true;
  }

  if (method === 'GET' && pathname === '/api/assets/duplicates') {
    const limitRaw = url.searchParams.get('limit');
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      sendJson(res, 400, { error: 'Asset duplicate audit limit must be from 1 to 500' });
      return true;
    }
    const registry = new RunAssetRegistry(dispatcher.stateStore);
    sendJson(res, 200, registry.auditDuplicates({
      runId: url.searchParams.get('runId') ?? undefined,
      tenantId: apiPrincipal?.tenantId,
      limit,
    }));
    return true;
  }

  if (method === 'GET' && pathname === '/api/assets/verify') {
    const limitRaw = url.searchParams.get('limit');
    const offsetRaw = url.searchParams.get('offset');
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 250;
    const offset = offsetRaw ? Number.parseInt(offsetRaw, 10) : 0;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000
      || !Number.isSafeInteger(offset) || offset < 0) {
      sendJson(res, 400, { error: 'Invalid asset verification pagination parameters' });
      return true;
    }
    const kindRaw = url.searchParams.get('kind');
    const allowedKinds = new Set<RunAssetKind>([
      'request_file', 'result_file', 'event_log', 'worker_log', 'artifact', 'output_mirror', 'conversation',
    ]);
    if (kindRaw && !allowedKinds.has(kindRaw as RunAssetKind)) {
      sendJson(res, 400, { error: 'Invalid asset verification kind' });
      return true;
    }
    const registry = new RunAssetRegistry(dispatcher.stateStore);
    sendJson(res, 200, registry.verify({
      runId: url.searchParams.get('runId') ?? undefined,
      tenantId: apiPrincipal?.tenantId,
      kind: kindRaw as RunAssetKind | null ?? undefined,
      limit,
      offset,
    }));
    return true;
  }

  if (method === 'GET' && pathname === '/api/storage/fleet/status') {
    const manager = new LifecycleFleetManager({
      config: dispatcher.config,
      stateStore: dispatcher.stateStore,
      projectManager: dispatcher.projectManager,
      nodeFederation: dispatcher.nodeFederation,
      getLocalWorkerHealth: () => dispatcher.getStatus().then((status) => status.worker_health),
    });
    sendJson(res, 200, await manager.status());
    return true;
  }

  if (method === 'POST' && pathname === '/api/storage/fleet/alerts') {
    const fleetManager = new LifecycleFleetManager({
      config: dispatcher.config,
      stateStore: dispatcher.stateStore,
      projectManager: dispatcher.projectManager,
      nodeFederation: dispatcher.nodeFederation,
      getLocalWorkerHealth: () => dispatcher.getStatus().then((status) => status.worker_health),
    });
    const growthManager = new StorageFleetGrowthManager({
      userDataDir: dispatcher.config.paths.userDataDir,
      localNodeId: dispatcher.nodeFederation.localNodeId,
      nodeFederation: dispatcher.nodeFederation,
    });
    try {
      const [fleet, growth] = await Promise.all([
        fleetManager.status(),
        growthManager.readGrowth(365),
      ]);
      const nodes = [{
        nodeId: fleet.localNodeId,
        title: fleet.localNodeId,
        enabled: true,
        online: true,
        storageCapacity: fleet.localStorageCapacity,
      }, ...fleet.nodes.map((node) => ({
        nodeId: node.nodeId,
        title: node.title,
        enabled: node.enabled,
        online: node.online,
        storageCapacity: node.storageCapacity,
      }))];
      const alertManager = new StorageAlertManager({
        userDataDir: dispatcher.config.paths.userDataDir,
        disk: dispatcher.config.lifecycle.disk,
        config: dispatcher.config.lifecycle.alerts,
      });
      sendJson(res, 200, await alertManager.evaluate({ nodes, growth }));
    } catch {
      sendJson(res, 500, {
        error: { code: 'storage_alert_evaluation_failed', message: 'Fleet storage alert evaluation failed' },
      });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/storage/fleet/growth') {
    const daysRaw = url.searchParams.get('days');
    const days = daysRaw === null ? DEFAULT_GROWTH_DAYS : Number(daysRaw);
    const horizonRaw = url.searchParams.get('horizonDays');
    const horizonDays = horizonRaw === null
      ? DEFAULT_STORAGE_FORECAST_HORIZON_DAYS : Number(horizonRaw);
    if (!Number.isInteger(days) || days < MIN_GROWTH_DAYS || days > MAX_GROWTH_DAYS) {
      sendJson(res, 400, {
        error: 'Growth days must be an integer between '
          + MIN_GROWTH_DAYS + ' and ' + MAX_GROWTH_DAYS,
      });
      return true;
    }
    if (!Number.isInteger(horizonDays)
      || horizonDays < MIN_STORAGE_FORECAST_HORIZON_DAYS
      || horizonDays > MAX_STORAGE_FORECAST_HORIZON_DAYS) {
      sendJson(res, 400, {
        error: 'Forecast horizon must be an integer between '
          + MIN_STORAGE_FORECAST_HORIZON_DAYS + ' and ' + MAX_STORAGE_FORECAST_HORIZON_DAYS,
      });
      return true;
    }
    const manager = new StorageFleetGrowthManager({
      userDataDir: dispatcher.config.paths.userDataDir,
      localNodeId: dispatcher.nodeFederation.localNodeId,
      nodeFederation: dispatcher.nodeFederation,
    });
    try {
      sendJson(res, 200, await manager.readGrowth(days, horizonDays));
    } catch {
      sendJson(res, 500, {
        error: { code: 'storage_fleet_growth_failed', message: 'Fleet storage growth report failed' },
      });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/storage/fleet/plan') {
    const manager = new LifecycleFleetManager({
      config: dispatcher.config,
      stateStore: dispatcher.stateStore,
      projectManager: dispatcher.projectManager,
      nodeFederation: dispatcher.nodeFederation,
    });
    sendJson(res, 200, await manager.plan());
    return true;
  }


  return false;
}
