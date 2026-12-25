import { LifecycleFleetManager } from '../../core/lifecycle-fleet-manager.js';
import { LifecycleManager } from '../../core/lifecycle-manager.js';
import { buildOperationProposals } from '../../core/operation-proposals.js';
import type { OperationsIncidentQuery } from '../../core/operations-incidents.js';
import { RunAssetRegistry, type RunAssetKind } from '../../core/run-asset-registry.js';
import { StorageAlertManager } from '../../core/storage-alert-manager.js';
import { StorageFleetGrowthManager } from '../../core/storage-fleet-growth.js';
import {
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
import { sendJson, type WebRouteContext } from '../http.js';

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
    sendJson(res, 200, await manager.status());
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
    const store = new StorageSnapshotStore({
      userDataDir: dispatcher.config.paths.userDataDir,
      nodeId: dispatcher.nodeFederation.localNodeId,
    });
    try {
      sendJson(res, 200, await store.readGrowth(days));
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
