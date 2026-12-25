import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { KestrelDockDispatcher } from '../core/dispatcher.js';
import { PolicyViolationError } from '../core/policy.js';
import type { OperationsIncidentQuery } from '../core/operations-incidents.js';
import { GatewayAuthStore } from '../core/remote-server.js';
import { LifecycleManager } from '../core/lifecycle-manager.js';
import { LifecycleFleetManager } from '../core/lifecycle-fleet-manager.js';
import { StorageFleetGrowthManager } from '../core/storage-fleet-growth.js';
import { StorageAlertManager } from '../core/storage-alert-manager.js';
import { ScalingRecommendationManager } from '../core/scaling-recommendations.js';
import { buildOperationProposals } from '../core/operation-proposals.js';
import {
  DEFAULT_STORAGE_FORECAST_HORIZON_DAYS,
  MAX_STORAGE_FORECAST_HORIZON_DAYS,
  MIN_STORAGE_FORECAST_HORIZON_DAYS,
} from '../core/storage-forecast.js';
import { RunAssetRegistry, type RunAssetKind } from '../core/run-asset-registry.js';
import {
  DEFAULT_GROWTH_DAYS,
  MAX_GROWTH_DAYS,
  MIN_GROWTH_DAYS,
  StorageSnapshotStore,
} from '../core/storage-snapshot.js';
import type {
  McpNetworkPolicy,
  McpTransportType,
  RoleMcpToolBinding,
  TaskStatus,
  WorkerAdapterName,
  WorkerOutputMode,
  WorkerPromptMode,
} from '../core/types.js';
import { DashboardAuthManager, type WebApiPrincipal } from './auth.js';
import {
  HttpRequestError,
  MAX_WORKFLOW_BUNDLE_REQUEST_BYTES,
  readJsonBody,
  safeDecodePathSegment,
  sendJson,
  type WebRouteContext,
} from './http.js';
import { handleGatewayProjectsSessionsRoutes } from './routes/gateway-projects-sessions.js';
import { handleNodesRoutes } from './routes/nodes.js';
import { handleSystemFleetRoutes } from './routes/system-fleet.js';
import { handleTasksTracesRoutes } from './routes/tasks-traces.js';
import { SseStreamManager } from './sse.js';
import { KESTRELDOCK_FAVICON_SVG, renderDashboardHtml } from './ui.js';

function parseMcpToolsField(raw: unknown): RoleMcpToolBinding[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return [];
  const out: RoleMcpToolBinding[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const server = typeof obj['server'] === 'string' ? obj['server'].trim() : '';
    const allow = Array.isArray(obj['allow'])
      ? obj['allow'].map((t) => String(t).trim()).filter(Boolean)
      : [];
    if (server && allow.length > 0) {
      out.push({ server, allow });
    }
  }
  return out;
}

export interface WebServerOptions {
  host?: string;
  port?: number;
  allowRemote?: boolean;
  sseIntervalMs?: number;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export class KestrelDockWebServer {
  private readonly dispatcher: KestrelDockDispatcher;
  private readonly scalingRecommendationManager: ScalingRecommendationManager;
  private readonly host: string;
  private readonly port: number;
  private readonly auth: DashboardAuthManager;
  private readonly sse: SseStreamManager;
  private readonly server: http.Server;

  constructor(dispatcher: KestrelDockDispatcher, options: WebServerOptions = {}) {
    this.dispatcher = dispatcher;
    this.scalingRecommendationManager = new ScalingRecommendationManager();
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 8787;
    const allowRemote = options.allowRemote === true;
    const authStore = new GatewayAuthStore(this.dispatcher.config.paths.gatewayFile);
    this.auth = new DashboardAuthManager({
      dispatcher: this.dispatcher,
      authStore,
      allowRemote,
    });
    this.sse = new SseStreamManager({
      dispatcher: this.dispatcher,
      sseIntervalMs: options.sseIntervalMs ?? 1500,
    });

    if (!options.allowRemote && !LOOPBACK_HOSTS.has(this.host)) {
      throw new Error(
        `Refusing to bind KestrelDock Web dashboard to non-loopback host '${this.host}' without explicit allowRemote=true`,
      );
    }

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  public async start(): Promise<{ host: string; port: number; url: string }> {
    await this.dispatcher.init();
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    const addr = this.server.address() as AddressInfo;
    const actualPort = addr?.port ?? this.port;
    return {
      host: this.host,
      port: actualPort,
      url: `http://${this.host}:${actualPort}`,
    };
  }

  public async close(): Promise<void> {
    this.sse.closeAll();
    this.auth.clearSessions();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', `http://${this.host}:${this.port}`);
      const pathname = url.pathname;
      let apiPrincipal: WebApiPrincipal | null = null;
      if (await this.auth.handleAuthRoute(req, res, method, pathname)) {
        return;
      }
      if (pathname.startsWith('/api/')) {
        apiPrincipal = this.auth.authorizeApiRequest(req, res, method, pathname);
        if (!apiPrincipal) return;
      }

      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderDashboardHtml());
        return;
      }

      if (method === 'GET' && (pathname === '/favicon.svg' || pathname === '/favicon.ico')) {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=86400',
        });
        res.end(KESTRELDOCK_FAVICON_SVG);
        return;
      }

      const routeCtx: WebRouteContext = {
        req,
        res,
        method,
        url,
        pathname,
        apiPrincipal,
        dispatcher: this.dispatcher,
        auth: this.auth,
        sse: this.sse,
      };

      if (await handleSystemFleetRoutes(routeCtx)) return;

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
            return;
          }
          query['limit'] = Number(rawLimit);
        }
        try {
          sendJson(res, 200, this.dispatcher.listLatestMetricSamples(query));
        } catch (error) {
          sendJson(res, 400, { error: { code: 'invalid_metric_query', message: error instanceof Error ? error.message : 'Invalid metric query' } });
        }
        return;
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
            return;
          }
          query['limit'] = Number(rawLimit);
        }
        const cursor = url.searchParams.get('cursor') ?? undefined;
        try {
          sendJson(res, 200, await this.dispatcher.listFederatedMetricSamples(query, cursor));
        } catch (error) {
          sendJson(res, 400, { error: { code: 'invalid_metric_query', message: error instanceof Error ? error.message : 'Invalid metric query' } });
        }
        return;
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
              return;
            }
            query[key] = Number(value);
          }
        }
        if (apiPrincipal && !apiPrincipal.platformWide) query['tenantId'] = apiPrincipal.tenantId;
        try {
          sendJson(res, 200, this.dispatcher.stateStore.listOperationsIncidents(query as OperationsIncidentQuery));
        } catch (error) {
          sendJson(res, 400, { error: { code: 'invalid_incident_query', message: error instanceof Error ? error.message : 'Invalid incident query' } });
        }
        return;
      }

      const incidentMatch = pathname.match(/^\/api\/incidents\/([0-9]+)$/);
      if (method === 'GET' && incidentMatch) {
        const id = Number(incidentMatch[1]);
        if (!Number.isSafeInteger(id) || id < 1) {
          sendJson(res, 400, { error: { code: 'invalid_incident_id', message: 'Invalid incident ID' } });
          return;
        }
        const incident = this.dispatcher.stateStore.getOperationsIncident(
          id, apiPrincipal && !apiPrincipal.platformWide ? apiPrincipal.tenantId : undefined,
        );
        if (!incident) sendJson(res, 404, { error: { code: 'incident_not_found', message: 'Operations incident not found' } });
        else sendJson(res, 200, incident);
        return;
      }

      if (method === 'GET' && pathname === '/api/metrics/definitions') {
        sendJson(res, 200, this.dispatcher.getMetricDefinitions());
        return;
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
              return;
            }
            const number = Number(value);
            if (!Number.isSafeInteger(number)) {
              sendJson(res, 400, { error: { code: 'invalid_metric_query', message: `Invalid ${key}` } });
              return;
            }
            query[key] = number;
          }
        }
        try {
          sendJson(res, 200, this.dispatcher.listMetricSamples(query));
        } catch (error) {
          sendJson(res, 400, { error: { code: 'invalid_metric_query', message: error instanceof Error ? error.message : 'Invalid metric query' } });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/scaling/recommendations') {
        const [local, remotes] = await Promise.all([
          this.dispatcher.getStatus(),
          this.dispatcher.nodeFederation.probeAllNodes({ enabledOnly: true }),
        ]);
        const configuredNodeIds = this.dispatcher.nodeFederation.listNodes()
          .filter((node) => node.enabled)
          .map((node) => node.id);
        const scaling = this.scalingRecommendationManager.observeFleet({
          localNodeId: this.dispatcher.nodeFederation.localNodeId,
          local,
          remotes,
          configuredNodeIds,
        });
        const proposals = buildOperationProposals(scaling);
        this.dispatcher.stateStore.registerOperationProposals(proposals);
        sendJson(res, 200, { ...scaling, proposals });
        return;
      }

      if (method === 'GET' && pathname === '/api/storage/status') {
        const manager = new LifecycleManager({
          config: this.dispatcher.config,
          stateStore: this.dispatcher.stateStore,
          projectManager: this.dispatcher.projectManager,
        });
        sendJson(res, 200, await manager.status());
        return;
      }

      if (method === 'GET' && pathname === '/api/storage/plan') {
        const manager = new LifecycleManager({
          config: this.dispatcher.config,
          stateStore: this.dispatcher.stateStore,
          projectManager: this.dispatcher.projectManager,
        });
        sendJson(res, 200, await manager.plan());
        return;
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
          return;
        }
        const store = new StorageSnapshotStore({
          userDataDir: this.dispatcher.config.paths.userDataDir,
          nodeId: this.dispatcher.nodeFederation.localNodeId,
        });
        try {
          sendJson(res, 200, await store.readGrowth(days));
        } catch {
          sendJson(res, 500, {
            error: { code: 'storage_growth_read_failed', message: 'Storage growth report failed' },
          });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/storage/snapshot') {
        const store = new StorageSnapshotStore({
          userDataDir: this.dispatcher.config.paths.userDataDir,
          nodeId: this.dispatcher.nodeFederation.localNodeId,
        });
        try {
          const manager = new LifecycleManager({
            config: this.dispatcher.config,
            stateStore: this.dispatcher.stateStore,
            projectManager: this.dispatcher.projectManager,
          });
          const status = await manager.status();
          const result = await store.appendWithResult(status);
          sendJson(res, result.written ? 201 : 200, result);
        } catch {
          sendJson(res, 500, {
            error: { code: 'storage_snapshot_failed', message: 'Storage snapshot capture failed' },
          });
        }
        return;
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
          return;
        }
        const registry = new RunAssetRegistry(this.dispatcher.stateStore);
        sendJson(res, 200, registry.list({
          runId: url.searchParams.get('runId') ?? undefined,
          tenantId: apiPrincipal?.tenantId,
          kind: kind ?? undefined,
          limit,
          offset,
        }));
        return;
      }

      if (method === 'GET' && pathname === '/api/assets/duplicates') {
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 100;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
          sendJson(res, 400, { error: 'Asset duplicate audit limit must be from 1 to 500' });
          return;
        }
        const registry = new RunAssetRegistry(this.dispatcher.stateStore);
        sendJson(res, 200, registry.auditDuplicates({
          runId: url.searchParams.get('runId') ?? undefined,
          tenantId: apiPrincipal?.tenantId,
          limit,
        }));
        return;
      }

      if (method === 'GET' && pathname === '/api/assets/verify') {
        const limitRaw = url.searchParams.get('limit');
        const offsetRaw = url.searchParams.get('offset');
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 250;
        const offset = offsetRaw ? Number.parseInt(offsetRaw, 10) : 0;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000
          || !Number.isSafeInteger(offset) || offset < 0) {
          sendJson(res, 400, { error: 'Invalid asset verification pagination parameters' });
          return;
        }
        const kindRaw = url.searchParams.get('kind');
        const allowedKinds = new Set<RunAssetKind>([
          'request_file', 'result_file', 'event_log', 'worker_log', 'artifact', 'output_mirror', 'conversation',
        ]);
        if (kindRaw && !allowedKinds.has(kindRaw as RunAssetKind)) {
          sendJson(res, 400, { error: 'Invalid asset verification kind' });
          return;
        }
        const registry = new RunAssetRegistry(this.dispatcher.stateStore);
        sendJson(res, 200, registry.verify({
          runId: url.searchParams.get('runId') ?? undefined,
          tenantId: apiPrincipal?.tenantId,
          kind: kindRaw as RunAssetKind | null ?? undefined,
          limit,
          offset,
        }));
        return;
      }

      if (method === 'GET' && pathname === '/api/storage/fleet/status') {
        const manager = new LifecycleFleetManager({
          config: this.dispatcher.config,
          stateStore: this.dispatcher.stateStore,
          projectManager: this.dispatcher.projectManager,
          nodeFederation: this.dispatcher.nodeFederation,
          getLocalWorkerHealth: () => this.dispatcher.getStatus().then((status) => status.worker_health),
        });
        sendJson(res, 200, await manager.status());
        return;
      }

      if (method === 'POST' && pathname === '/api/storage/fleet/alerts') {
        const fleetManager = new LifecycleFleetManager({
          config: this.dispatcher.config,
          stateStore: this.dispatcher.stateStore,
          projectManager: this.dispatcher.projectManager,
          nodeFederation: this.dispatcher.nodeFederation,
          getLocalWorkerHealth: () => this.dispatcher.getStatus().then((status) => status.worker_health),
        });
        const growthManager = new StorageFleetGrowthManager({
          userDataDir: this.dispatcher.config.paths.userDataDir,
          localNodeId: this.dispatcher.nodeFederation.localNodeId,
          nodeFederation: this.dispatcher.nodeFederation,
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
            userDataDir: this.dispatcher.config.paths.userDataDir,
            disk: this.dispatcher.config.lifecycle.disk,
            config: this.dispatcher.config.lifecycle.alerts,
          });
          sendJson(res, 200, await alertManager.evaluate({ nodes, growth }));
        } catch {
          sendJson(res, 500, {
            error: { code: 'storage_alert_evaluation_failed', message: 'Fleet storage alert evaluation failed' },
          });
        }
        return;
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
          return;
        }
        if (!Number.isInteger(horizonDays)
          || horizonDays < MIN_STORAGE_FORECAST_HORIZON_DAYS
          || horizonDays > MAX_STORAGE_FORECAST_HORIZON_DAYS) {
          sendJson(res, 400, {
            error: 'Forecast horizon must be an integer between '
              + MIN_STORAGE_FORECAST_HORIZON_DAYS + ' and ' + MAX_STORAGE_FORECAST_HORIZON_DAYS,
          });
          return;
        }
        const manager = new StorageFleetGrowthManager({
          userDataDir: this.dispatcher.config.paths.userDataDir,
          localNodeId: this.dispatcher.nodeFederation.localNodeId,
          nodeFederation: this.dispatcher.nodeFederation,
        });
        try {
          sendJson(res, 200, await manager.readGrowth(days, horizonDays));
        } catch {
          sendJson(res, 500, {
            error: { code: 'storage_fleet_growth_failed', message: 'Fleet storage growth report failed' },
          });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/storage/fleet/plan') {
        const manager = new LifecycleFleetManager({
          config: this.dispatcher.config,
          stateStore: this.dispatcher.stateStore,
          projectManager: this.dispatcher.projectManager,
          nodeFederation: this.dispatcher.nodeFederation,
        });
        sendJson(res, 200, await manager.plan());
        return;
      }


      if (await handleGatewayProjectsSessionsRoutes(routeCtx)) return;
      if (await handleNodesRoutes(routeCtx)) return;

      if (method === 'GET' && pathname === '/api/agent-workflows') {
        const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
        sendJson(res, 200, { workflows: this.dispatcher.listAgentWorkflows(Number(url.searchParams.get('limit') ?? 50), tenantId) });
        return;
      }

      if (method === 'POST' && pathname === '/api/agent-workflows') {
        const body = await readJsonBody(req);
        try {
          const workflow = this.dispatcher.createAgentWorkflow(body, {
            initiator: 'web_api',
            initiatorId: apiPrincipal?.platformWide ? 'master' : (apiPrincipal?.clientId ?? 'master'),
            tenantId: apiPrincipal?.platformWide ? null : (apiPrincipal?.tenantId ?? null),
          });
          sendJson(res, 202, { workflow });
        } catch {
          sendJson(res, 400, { error: { code: 'invalid_agent_workflow', message: 'Agent workflow specification is invalid' } });
        }
        return;
      }

      const agentWorkflowEventsMatch = pathname.match(/^\/api\/agent-workflows\/([^/]+)\/events$/);
      if (method === 'GET' && agentWorkflowEventsMatch?.[1]) {
        const workflowId = decodeURIComponent(agentWorkflowEventsMatch[1]);
        const page = this.dispatcher.getAgentWorkflowEvents(
          workflowId,
          Number(url.searchParams.get('limit') ?? 100),
          Number(url.searchParams.get('after_id') ?? 0),
          apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
        );
        if (!page) sendJson(res, 404, { error: { code: 'workflow_not_found', message: 'Agent workflow not found' } });
        else sendJson(res, 200, page);
        return;
      }

      const agentWorkflowActionMatch = pathname.match(/^\/api\/agent-workflows\/([^/]+)\/(wait|resume|cancel)$/);
      if (agentWorkflowActionMatch?.[1] && agentWorkflowActionMatch[2]) {
        const workflowId = decodeURIComponent(agentWorkflowActionMatch[1]);
        const action = agentWorkflowActionMatch[2];
        if (method === 'POST' && action === 'wait') {
          const workflow = await this.dispatcher.waitForAgentWorkflow(
            workflowId,
            Number(url.searchParams.get('timeout_seconds') ?? 25),
            apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
          );
          if (!workflow) sendJson(res, 404, { error: { code: 'workflow_not_found', message: 'Agent workflow not found' } });
          else sendJson(res, 200, { workflow });
          return;
        }
        if (method === 'POST' && action === 'resume') {
          try {
            const workflow = this.dispatcher.resumeAgentWorkflow(
              workflowId, apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
            );
            if (!workflow) sendJson(res, 404, { error: { code: 'workflow_not_found', message: 'Agent workflow not found' } });
            else sendJson(res, 202, { workflow });
          } catch {
            sendJson(res, 409, { error: { code: 'workflow_not_resumable', message: 'Agent workflow is not resumable' } });
          }
          return;
        }
        if (method === 'POST' && action === 'cancel') {
          const workflow = await this.dispatcher.cancelAgentWorkflow(
            workflowId, apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
          );
          if (!workflow) sendJson(res, 404, { error: { code: 'workflow_not_found', message: 'Agent workflow not found' } });
          else sendJson(res, 200, { workflow });
          return;
        }
      }

      const agentWorkflowMatch = pathname.match(/^\/api\/agent-workflows\/([^/]+)$/);
      if (method === 'GET' && agentWorkflowMatch?.[1]) {
        const workflow = this.dispatcher.getAgentWorkflow(
          decodeURIComponent(agentWorkflowMatch[1]),
          apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
        );
        if (!workflow) sendJson(res, 404, { error: { code: 'workflow_not_found', message: 'Agent workflow not found' } });
        else sendJson(res, 200, { workflow });
        return;
      }

      // ======================================================================
      // P15.6 Versioned Workflow Platform REST APIs
      // ======================================================================
      if (method === 'GET' && pathname === '/api/workflows') {
        const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
        sendJson(res, 200, { workflows: this.dispatcher.listWorkflowCatalog(tenantId) });
        return;
      }

      if (method === 'GET' && pathname === '/api/workflows/templates') {
        sendJson(res, 200, {
          templates: [
            {
              id: 'ops.workspace_check',
              title: 'Workspace Diagnostic Check',
              description: 'Single-stage deterministic diagnostic workflow using worker_tool.',
              version: '1.0.0',
              definition: {
                schemaVersion: 1,
                workflowId: 'ops.workspace_check',
                name: 'Workspace Diagnostic Check',
                owner: 'platform',
                description: 'Deterministic workspace health and git status check.',
                tags: ['ops', 'deterministic'],
                inputSchema: { fields: { target: { type: 'string', required: false } } },
                outputSchema: { fields: { summary: { type: 'string', required: false } } },
                permissionRequirements: { maxTier: 'execute', allowedTools: ['shell_exec', 'fs_read'] },
                compatibility: { minKdkVersion: '0.5.0' },
                placement: { scope: 'fleet_portable', strategy: 'per_stage' },
                maxParallel: 1,
                failurePolicy: 'stop',
                nodes: [
                  {
                    id: 'inspect_workspace',
                    kind: 'worker_tool',
                    dependsOn: [],
                    toolName: 'shell_exec',
                    toolArgs: { command: 'pwd' },
                  },
                ],
                edges: [],
              },
            },
            {
              id: 'code.review_pipeline',
              title: 'Two-Stage Code Scout & Review',
              description: 'Scouts target files first, then runs a structured reviewer stage.',
              version: '1.0.0',
              definition: {
                schemaVersion: 1,
                workflowId: 'code.review_pipeline',
                name: 'Two-Stage Code Scout & Review',
                owner: 'platform',
                description: 'Scout repository changes and run read-only code review.',
                tags: ['coding', 'review'],
                inputSchema: { fields: { brief: { type: 'string', required: true } } },
                outputSchema: { fields: { report: { type: 'string', required: false } } },
                permissionRequirements: { maxTier: 'read', allowedTools: ['fs_read', 'fs_search', 'git_diff'] },
                compatibility: { minKdkVersion: '0.5.0' },
                placement: { scope: 'fleet_portable', strategy: 'per_stage' },
                maxParallel: 2,
                failurePolicy: 'stop',
                nodes: [
                  { id: 'scout_code', kind: 'agent', dependsOn: [], agentId: 'coding/scout', taskPrompt: 'Map relevant files for: {{brief}}' },
                  { id: 'review_code', kind: 'agent', dependsOn: ['scout_code'], agentId: 'coding/reviewer', taskPrompt: 'Review mapped files for: {{brief}}' },
                ],
                edges: [],
              },
            },
            {
              id: 'office.approval_pipeline',
              title: 'Draft, Human Approval & Finalize',
              description: 'Demonstrates an explicit approval gate between draft and release.',
              version: '1.0.0',
              definition: {
                schemaVersion: 1,
                workflowId: 'office.approval_pipeline',
                name: 'Draft, Human Approval & Finalize',
                owner: 'platform',
                description: 'Draft content, pause at explicit operator approval gate, then finalize.',
                tags: ['office', 'approval'],
                inputSchema: { fields: { topic: { type: 'string', required: true } } },
                outputSchema: { fields: { deliverable: { type: 'string', required: false } } },
                permissionRequirements: { maxTier: 'write', allowedTools: ['fs_read', 'fs_write'] },
                compatibility: { minKdkVersion: '0.5.0' },
                placement: { scope: 'fleet_portable', strategy: 'per_stage' },
                maxParallel: 1,
                failurePolicy: 'stop',
                nodes: [
                  { id: 'draft_outline', kind: 'agent', dependsOn: [], agentId: 'copywriting/drafter', taskPrompt: 'Draft outline for: {{topic}}' },
                  { id: 'operator_gate', kind: 'approval', dependsOn: ['draft_outline'], approverPolicy: 'operator_manual', description: 'Review draft outline before finalization.' },
                  { id: 'finalize_doc', kind: 'agent', dependsOn: ['operator_gate'], agentId: 'copywriting/copy_editor', taskPrompt: 'Polish final deliverable for: {{topic}}' },
                ],
                edges: [],
              },
            },
          ],
        });
        return;
      }

      const wfBundleExportMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/versions\/([^/]+)\/bundle$/);
      if (method === 'GET' && wfBundleExportMatch?.[1] && wfBundleExportMatch?.[2]) {
        const workflowId = safeDecodePathSegment(wfBundleExportMatch[1]);
        const version = safeDecodePathSegment(wfBundleExportMatch[2]);
        const stripNodePins = url.searchParams.get('strip_node_pins') !== 'false' && url.searchParams.get('sanitize') !== 'false';
        const stripLocalPaths = url.searchParams.get('strip_local_paths') !== 'false' && url.searchParams.get('sanitize') !== 'false';
        const includeTools = url.searchParams.get('include_tools') !== 'false';
        try {
          const built = this.dispatcher.exportWorkflowBundle(workflowId, version, {
            tenantId: apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
            includeCustomTools: includeTools,
            sanitize: {
              stripNodePins,
              stripLocalPaths,
              blockOnSecrets: true,
            },
          });
          if (!built.ok || !built.bundle) {
            sendJson(res, 422, {
              error: {
                code: built.issues[0]?.code ?? 'workflow_bundle_export_blocked',
                message: built.issues[0]?.message ?? 'Bundle export blocked by security sanitizer.',
              },
              issues: built.issues,
              sanitizeReport: built.sanitizeReport,
            });
            return;
          }
          if (url.searchParams.get('download') === '1') {
            const safeWf = workflowId.replace(/[^a-zA-Z0-9._-]+/g, '_');
            const safeVer = version.replace(/[^a-zA-Z0-9._-]+/g, '_');
            const filename = `${safeWf}_${safeVer}.kdkwf.json`;
            const bodyStr = JSON.stringify(built.bundle, null, 2);
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Disposition': `attachment; filename="${filename}"`,
              'X-Content-Type-Options': 'nosniff',
            });
            res.end(bodyStr);
            return;
          }
          sendJson(res, 200, built);
        } catch (err) {
          sendJson(res, err instanceof PolicyViolationError && err.code === 'workflow_version_not_found' ? 404 : 400, {
            error: {
              code: err instanceof PolicyViolationError ? err.code : 'workflow_bundle_export_error',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/workflows/bundles/inspect') {
        const body = await readJsonBody(req, MAX_WORKFLOW_BUNDLE_REQUEST_BYTES);
        try {
          const bundle = body['bundle'] !== undefined ? body['bundle'] : body;
          const resolvePlacement = body['resolve_placement'] !== false;
          const inspected = await this.dispatcher.inspectWorkflowBundle(
            bundle as Parameters<KestrelDockDispatcher['inspectWorkflowBundle']>[0],
            { resolvePlacement },
          );
          sendJson(res, inspected.ok ? 200 : 422, inspected);
        } catch (err) {
          sendJson(res, 400, {
            error: {
              code: err instanceof PolicyViolationError ? err.code : 'workflow_bundle_inspect_error',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/workflows/bundles/import') {
        const body = await readJsonBody(req, MAX_WORKFLOW_BUNDLE_REQUEST_BYTES);
        try {
          const bundle = body['bundle'];
          if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
            throw new PolicyViolationError('invalid_workflow_bundle', 'bundle object is required');
          }
          const result = await this.dispatcher.installWorkflowBundle(
            bundle as Parameters<KestrelDockDispatcher['installWorkflowBundle']>[0],
            {
              dryRun: body['dry_run'] === true,
              installTools: body['install_tools'] !== false,
              overwriteTools: body['overwrite_tools'] === true,
              allowToolInstall: apiPrincipal ? apiPrincipal.platformWide : true,
              conflictPolicy: (typeof body['conflict_policy'] === 'string' ? body['conflict_policy'] : 'fail') as 'fail' | 'rename_id' | 'bump_version' | 'skip',
              overrideWorkflowId: typeof body['override_workflow_id'] === 'string' ? body['override_workflow_id'] : undefined,
              overrideVersion: typeof body['override_version'] === 'string' ? body['override_version'] : undefined,
              syncToNodes:
                body['sync_to_nodes'] === 'all_online'
                  ? 'all_online'
                  : Array.isArray(body['sync_to_nodes'])
                    ? body['sync_to_nodes'].filter((n): n is string => typeof n === 'string')
                    : undefined,
              tenantId: apiPrincipal?.platformWide ? null : (apiPrincipal?.tenantId ?? null),
              actor: apiPrincipal?.clientId ?? 'web_api',
            },
          );
          sendJson(res, result.ok ? 201 : 422, result);
        } catch (err) {
          const status = err instanceof PolicyViolationError && err.code === 'workflow_version_conflict'
            ? 409
            : err instanceof PolicyViolationError && err.code === 'platform_operator_required'
              ? 403
              : 400;
          sendJson(res, status, {
            error: {
              code: err instanceof PolicyViolationError ? err.code : 'workflow_bundle_import_error',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      if (method === 'GET' && /^\/api\/workflows\/[^/]+\/fleet-readiness$/.test(pathname)) {
        const workflowId = decodeURIComponent(pathname.split('/')[3] ?? '');
        const version = url.searchParams.get('version') ?? undefined;
        try {
          const report = await this.dispatcher.getWorkflowFleetReadiness(workflowId, {
            version,
            tenantId: apiPrincipal?.platformWide ? undefined : (apiPrincipal?.tenantId ?? undefined),
          });
          sendJson(res, 200, report);
        } catch (err) {
          const status = err instanceof PolicyViolationError && err.code === 'workflow_not_found' ? 404 : 400;
          sendJson(res, status, {
            error: {
              code: err instanceof PolicyViolationError ? err.code : 'workflow_fleet_readiness_error',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      if (method === 'POST' && /^\/api\/workflows\/[^/]+\/sync-tools$/.test(pathname)) {
        const workflowId = decodeURIComponent(pathname.split('/')[3] ?? '');
        const body = await readJsonBody(req);
        try {
          const result = await this.dispatcher.syncWorkflowToolsToNodes(workflowId, {
            version: typeof body['version'] === 'string' ? body['version'] : undefined,
            targetNodes: Array.isArray(body['target_nodes'])
              ? body['target_nodes'].filter((n): n is string => typeof n === 'string')
              : undefined,
            toolNames: Array.isArray(body['tool_names'])
              ? body['tool_names'].filter((t): t is string => typeof t === 'string')
              : undefined,
            overwrite: body['overwrite'] !== false,
            dryRun: body['dry_run'] === true,
            refreshCapabilities: body['refresh_capabilities'] !== false,
            allowToolSync: apiPrincipal ? apiPrincipal.platformWide : true,
            tenantId: apiPrincipal?.platformWide ? undefined : (apiPrincipal?.tenantId ?? undefined),
            actor: apiPrincipal?.clientId ?? 'web_api',
          });
          sendJson(res, result.ok ? 200 : 422, result);
        } catch (err) {
          const status = err instanceof PolicyViolationError && err.code === 'platform_operator_required'
            ? 403
            : err instanceof PolicyViolationError && err.code === 'workflow_not_found'
              ? 404
              : 400;
          sendJson(res, status, {
            error: {
              code: err instanceof PolicyViolationError ? err.code : 'workflow_tool_sync_error',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/workflows/tools/pull') {
        const body = await readJsonBody(req);
        try {
          const sourceNodeId = typeof body['source_node_id'] === 'string' ? body['source_node_id'] : '';
          const toolName = typeof body['tool_name'] === 'string' ? body['tool_name'] : '';
          const rawAttach =
            body['attach_to_workflow'] &&
            typeof body['attach_to_workflow'] === 'object' &&
            !Array.isArray(body['attach_to_workflow'])
              ? (body['attach_to_workflow'] as Record<string, unknown>)
              : null;
          const result = await this.dispatcher.pullCustomToolFromNode({
            sourceNodeId,
            toolName,
            overwriteLocal: body['overwrite_local'] !== false,
            dryRun: body['dry_run'] === true,
            ...(rawAttach && typeof rawAttach['workflow_id'] === 'string'
              ? {
                  attachToWorkflow: {
                    workflowId: rawAttach['workflow_id'],
                    baseVersion: typeof rawAttach['base_version'] === 'string' ? rawAttach['base_version'] : undefined,
                    nextVersion: typeof rawAttach['next_version'] === 'string' ? rawAttach['next_version'] : undefined,
                    pinSha256: rawAttach['pin_sha256'] !== false,
                    publish: rawAttach['publish'] === true,
                    allowBreakingUpgrade: rawAttach['allow_breaking_upgrade'] === true,
                  },
                }
              : {}),
            allowToolPull: apiPrincipal ? apiPrincipal.platformWide : true,
            tenantId: apiPrincipal?.platformWide ? undefined : (apiPrincipal?.tenantId ?? undefined),
            actor: apiPrincipal?.clientId ?? 'web_api',
          });
          sendJson(res, 200, result);
        } catch (err) {
          const status = err instanceof PolicyViolationError && err.code === 'platform_operator_required'
            ? 403
            : err instanceof PolicyViolationError && err.code === 'tool_already_exists'
              ? 409
              : 400;
          sendJson(res, status, {
            error: {
              code: err instanceof PolicyViolationError ? err.code : 'workflow_tool_pull_error',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/workflows/validate') {
        const body = await readJsonBody(req);
        try {
          const def = body['definition'] !== undefined ? body['definition'] : body;
          const result = await this.dispatcher.validateWorkflowDefinition(def, {
            resolvePlacement: body['resolve_placement'] === true || url.searchParams.get('resolve_placement') === 'true',
          });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, {
            error: {
              code: err instanceof PolicyViolationError ? err.code : 'workflow_validation_error',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      const wfDraftsMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/drafts$/);
      if (method === 'POST' && wfDraftsMatch?.[1]) {
        const body = await readJsonBody(req);
        const workflowId = decodeURIComponent(wfDraftsMatch[1]);
        const version = typeof body['version'] === 'string' ? body['version'] : '';
        const definition = body['definition'];
        try {
          if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
            throw new PolicyViolationError('invalid_workflow_definition', 'definition object is required');
          }
          const rec = this.dispatcher.createWorkflowDraft(
            { ...(definition as Record<string, unknown>), workflowId },
            version,
            {
              tenantId: apiPrincipal?.platformWide ? null : (apiPrincipal?.tenantId ?? null),
              actor: apiPrincipal?.clientId ?? 'web_api',
            },
          );
          sendJson(res, 201, { version: rec });
        } catch (err) {
          sendJson(res, 400, {
            error: {
              code: err instanceof PolicyViolationError ? err.code : 'invalid_workflow_draft',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      const wfRollbackMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/rollback$/);
      if (method === 'POST' && wfRollbackMatch?.[1]) {
        const body = await readJsonBody(req);
        const workflowId = decodeURIComponent(wfRollbackMatch[1]);
        const version = typeof body['version'] === 'string' ? body['version'] : '';
        const reason = typeof body['reason'] === 'string' ? body['reason'] : '';
        try {
          const rec = this.dispatcher.rollbackWorkflowVersion(workflowId, version, reason, {
            tenantId: apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
            actor: apiPrincipal?.clientId ?? 'web_api',
          });
          sendJson(res, 200, { version: rec });
        } catch (err) {
          sendJson(res, 409, {
            error: {
              code: err instanceof PolicyViolationError ? err.code : 'workflow_rollback_rejected',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      const wfRunsCreateMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/runs$/);
      if (method === 'POST' && wfRunsCreateMatch?.[1]) {
        const body = await readJsonBody(req);
        const workflowId = decodeURIComponent(wfRunsCreateMatch[1]);
        try {
          const run = await this.dispatcher.startWorkflowRun(workflowId, {
            version: typeof body['version'] === 'string' ? body['version'] : undefined,
            inputs:
              body['inputs'] && typeof body['inputs'] === 'object' && !Array.isArray(body['inputs'])
                ? (body['inputs'] as Record<string, unknown>)
                : {},
            tenantId: apiPrincipal?.platformWide ? null : (apiPrincipal?.tenantId ?? null),
            workspace: typeof body['workspace'] === 'string' ? body['workspace'] : undefined,
          });
          sendJson(res, 202, { run });
        } catch (err) {
          const statusCode =
            err instanceof PolicyViolationError && err.code === 'workflow_not_found' ? 404 : 400;
          sendJson(res, statusCode, {
            error: {
              code: err instanceof PolicyViolationError ? err.code : 'workflow_run_start_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      const wfVersionsMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/versions$/);
      if (method === 'GET' && wfVersionsMatch?.[1]) {
        const workflowId = decodeURIComponent(wfVersionsMatch[1]);
        const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
        const versions = this.dispatcher.listWorkflowVersions(workflowId, tenantId);
        if (versions.length === 0) {
          sendJson(res, 404, { error: { code: 'workflow_not_found', message: `Workflow not found: ${workflowId}` } });
          return;
        }
        sendJson(res, 200, {
          versions,
          events: this.dispatcher.getWorkflowCatalogEvents(workflowId, 100, 0),
        });
        return;
      }

      const wfVersionActionMatch = pathname.match(
        /^\/api\/workflows\/([^/]+)\/versions\/([^/]+)\/(validate|publish|deprecate|archive)$/,
      );
      if (method === 'POST' && wfVersionActionMatch?.[1] && wfVersionActionMatch[2] && wfVersionActionMatch[3]) {
        const workflowId = decodeURIComponent(wfVersionActionMatch[1]);
        const version = decodeURIComponent(wfVersionActionMatch[2]);
        const action = wfVersionActionMatch[3];
        const body = await readJsonBody(req);
        const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
        const actor = apiPrincipal?.clientId ?? 'web_api';
        try {
          if (action === 'validate') {
            sendJson(res, 200, this.dispatcher.validateWorkflowVersion(workflowId, version, { tenantId, actor }));
          } else if (action === 'publish') {
            sendJson(
              res,
              200,
              this.dispatcher.publishWorkflowVersion(workflowId, version, {
                allowBreakingUpgrade: body['allow_breaking_upgrade'] === true,
                tenantId,
                actor,
              }),
            );
          } else if (action === 'deprecate') {
            const reason = typeof body['reason'] === 'string' ? body['reason'] : '';
            sendJson(res, 200, {
              version: this.dispatcher.deprecateWorkflowVersion(workflowId, version, reason, { tenantId, actor }),
            });
          } else {
            sendJson(res, 200, {
              version: this.dispatcher.archiveWorkflowVersion(workflowId, version, { tenantId, actor }),
            });
          }
        } catch (err) {
          const statusCode =
            err instanceof PolicyViolationError && err.code === 'workflow_not_found' ? 404 : 409;
          sendJson(res, statusCode, {
            error: {
              code: err instanceof PolicyViolationError ? err.code : 'workflow_version_action_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      const wfVersionItemMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/versions\/([^/]+)$/);
      if (wfVersionItemMatch?.[1] && wfVersionItemMatch[2]) {
        const workflowId = decodeURIComponent(wfVersionItemMatch[1]);
        const version = decodeURIComponent(wfVersionItemMatch[2]);
        const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
        if (method === 'GET') {
          const rec = this.dispatcher.getWorkflowVersion(workflowId, version, tenantId);
          if (!rec) sendJson(res, 404, { error: { code: 'workflow_not_found', message: 'Workflow version not found' } });
          else sendJson(res, 200, { version: rec });
          return;
        }
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          try {
            const def = body['definition'] !== undefined ? body['definition'] : body;
            const updated = this.dispatcher.updateWorkflowDraft(workflowId, version, def, {
              tenantId,
              actor: apiPrincipal?.clientId ?? 'web_api',
            });
            sendJson(res, 200, { version: updated });
          } catch (err) {
            const statusCode =
              err instanceof PolicyViolationError && err.code === 'workflow_not_found' ? 404 : 409;
            sendJson(res, statusCode, {
              error: {
                code: err instanceof PolicyViolationError ? err.code : 'workflow_draft_update_failed',
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
          return;
        }
      }

      if (method === 'GET' && pathname === '/api/workflow-runs') {
        const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
        const workflowId = url.searchParams.get('workflow_id') || undefined;
        const status = url.searchParams.get('status') || undefined;
        const limit = Number(url.searchParams.get('limit') ?? 50);
        sendJson(res, 200, {
          runs: this.dispatcher.listWorkflowRuns({
            workflowId,
            status: status as Parameters<KestrelDockDispatcher['listWorkflowRuns']>[0] extends infer F
              ? F extends { status?: infer S } ? S : never
              : never,
            tenantId,
            limit: Number.isFinite(limit) ? limit : 50,
          }),
        });
        return;
      }

      const wfRunEventsMatch = pathname.match(/^\/api\/workflow-runs\/([^/]+)\/events$/);
      if (method === 'GET' && wfRunEventsMatch?.[1]) {
        const runId = decodeURIComponent(wfRunEventsMatch[1]);
        const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
        const page = this.dispatcher.getWorkflowRunEvents(
          runId,
          Number(url.searchParams.get('limit') ?? 100),
          Number(url.searchParams.get('after_id') ?? 0),
          tenantId,
        );
        if (!page) sendJson(res, 404, { error: { code: 'not_found', message: `Workflow run not found: ${runId}` } });
        else sendJson(res, 200, page);
        return;
      }

      const wfRunArtifactsMatch = pathname.match(/^\/api\/workflow-runs\/([^/]+)\/artifacts$/);
      if (method === 'GET' && wfRunArtifactsMatch?.[1]) {
        const runId = decodeURIComponent(wfRunArtifactsMatch[1]);
        const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
        if (!this.dispatcher.getWorkflowRun(runId, tenantId)) {
          sendJson(res, 404, { error: { code: 'not_found', message: `Workflow run not found: ${runId}` } });
          return;
        }
        sendJson(res, 200, { artifacts: this.dispatcher.listWorkflowRunArtifacts(runId, tenantId) });
        return;
      }

      const wfStageApproveMatch = pathname.match(/^\/api\/workflow-runs\/([^/]+)\/stages\/([^/]+)\/approve$/);
      if (method === 'POST' && wfStageApproveMatch?.[1] && wfStageApproveMatch[2]) {
        const runId = decodeURIComponent(wfStageApproveMatch[1]);
        const stageId = decodeURIComponent(wfStageApproveMatch[2]);
        const body = await readJsonBody(req);
        const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
        try {
          const decisionStatus = body['status'] === 'rejected' ? 'rejected' : 'approved';
          const approverId =
            typeof body['approver_id'] === 'string' && body['approver_id'].trim()
              ? body['approver_id'].trim()
              : (apiPrincipal?.clientId ?? 'operator');
          const run = this.dispatcher.approveWorkflowStage(
            runId,
            stageId,
            {
              status: decisionStatus,
              approverId,
              ...(typeof body['note'] === 'string' ? { note: body['note'] } : {}),
            },
            { tenantId },
          );
          if (!run) sendJson(res, 404, { error: { code: 'not_found', message: `Workflow run not found: ${runId}` } });
          else sendJson(res, 200, { run });
        } catch (err) {
          sendJson(res, 409, {
            error: {
              code: err instanceof PolicyViolationError ? err.code : 'approval_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      const wfRunActionMatch = pathname.match(/^\/api\/workflow-runs\/([^/]+)\/(wait|resume|cancel)$/);
      if (method === 'POST' && wfRunActionMatch?.[1] && wfRunActionMatch[2]) {
        const runId = decodeURIComponent(wfRunActionMatch[1]);
        const action = wfRunActionMatch[2];
        const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
        if (action === 'wait') {
          const run = await this.dispatcher.waitForWorkflowRun(
            runId,
            Number(url.searchParams.get('timeout_seconds') ?? 25),
            tenantId,
          );
          if (!run) sendJson(res, 404, { error: { code: 'not_found', message: `Workflow run not found: ${runId}` } });
          else sendJson(res, 200, { run });
          return;
        }
        if (action === 'resume') {
          try {
            const run = this.dispatcher.resumeWorkflowRun(runId, { tenantId });
            if (!run) sendJson(res, 404, { error: { code: 'not_found', message: `Workflow run not found: ${runId}` } });
            else sendJson(res, 202, { run });
          } catch (err) {
            sendJson(res, 409, {
              error: {
                code: err instanceof PolicyViolationError ? err.code : 'workflow_not_resumable',
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
          return;
        }
        const run = await this.dispatcher.cancelWorkflowRun(runId, tenantId);
        if (!run) sendJson(res, 404, { error: { code: 'not_found', message: `Workflow run not found: ${runId}` } });
        else sendJson(res, 200, { run });
        return;
      }

      const wfRunMatch = pathname.match(/^\/api\/workflow-runs\/([^/]+)$/);
      if (method === 'GET' && wfRunMatch?.[1]) {
        const runId = decodeURIComponent(wfRunMatch[1]);
        const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
        const run = this.dispatcher.getWorkflowRun(runId, tenantId);
        if (!run) sendJson(res, 404, { error: { code: 'not_found', message: `Workflow run not found: ${runId}` } });
        else sendJson(res, 200, { run });
        return;
      }

      const wfArtifactLineageMatch = pathname.match(/^\/api\/workflow-artifacts\/([^/]+)\/lineage$/);
      if (method === 'GET' && wfArtifactLineageMatch?.[1]) {
        const artifactId = decodeURIComponent(wfArtifactLineageMatch[1]);
        const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
        const lineage = this.dispatcher.traceWorkflowArtifactLineage(artifactId, tenantId);
        if (!lineage) sendJson(res, 404, { error: { code: 'not_found', message: `Workflow artifact not found: ${artifactId}` } });
        else sendJson(res, 200, { lineage });
        return;
      }

      if (method === 'GET' && pathname === '/api/agents/catalog') {
        const agents = await this.dispatcher.listAgentCatalogView({
          enabledOnly: url.searchParams.get('enabled_only') === 'true',
          verify: url.searchParams.get('verify') === 'true',
        });
        sendJson(res, 200, {
          agents,
          generated_at: new Date().toISOString(),
        });
        return;
      }

      const agentRunDetailMatch = pathname.match(/^\/api\/agents\/runs\/([^/]+)$/);
      if (method === 'GET' && agentRunDetailMatch?.[1]) {
        const runId = decodeURIComponent(agentRunDetailMatch[1]);
        const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
        const detail = this.dispatcher.getAgentRunDetail(runId, tenantId);
        if (!detail) {
          sendJson(res, 404, { error: { code: 'not_found', message: `Agent run not found: ${runId}` } });
          return;
        }
        sendJson(res, 200, { detail });
        return;
      }

      if (method === 'GET' && pathname === '/api/agents/runs') {
        const validStatuses = new Set<TaskStatus>([
          'queued', 'preparing', 'running', 'validating', 'retry_wait',
          'succeeded', 'failed', 'cancelled', 'timed_out',
        ]);
        const rawStatus = url.searchParams.get('status') ?? undefined;
        if (rawStatus && !validStatuses.has(rawStatus as TaskStatus)) {
          sendJson(res, 400, { error: { code: 'invalid_agent_runs_query', message: `Invalid status filter: ${rawStatus}` } });
          return;
        }
        const since = url.searchParams.get('since') ?? undefined;
        if (since && Number.isNaN(Date.parse(since))) {
          sendJson(res, 400, { error: { code: 'invalid_agent_runs_query', message: 'Invalid since ISO timestamp' } });
          return;
        }
        const until = url.searchParams.get('until') ?? undefined;
        if (until && Number.isNaN(Date.parse(until))) {
          sendJson(res, 400, { error: { code: 'invalid_agent_runs_query', message: 'Invalid until ISO timestamp' } });
          return;
        }
        const rawLimit = url.searchParams.get('limit');
        let limit = 50;
        if (rawLimit !== null && rawLimit !== '') {
          const parsedLimit = Number(rawLimit);
          if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
            sendJson(res, 400, { error: { code: 'invalid_agent_runs_query', message: 'limit must be an integer between 1 and 200' } });
            return;
          }
          limit = parsedLimit;
        }
        const agentId = url.searchParams.get('agent_id') || undefined;
        const agentVersion = url.searchParams.get('agent_version') || undefined;
        const nodeId = url.searchParams.get('node_id') || undefined;
        const runs = this.dispatcher.listAgentRuns({
          agentId,
          agentVersion,
          status: (rawStatus as TaskStatus | undefined) || undefined,
          nodeId,
          since,
          until,
          tenantId: apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId,
          limit,
        });
        sendJson(res, 200, {
          runs,
          total: runs.length,
          filters: {
            agent_id: agentId ?? null,
            agent_version: agentVersion ?? null,
            status: rawStatus ?? null,
            node_id: nodeId ?? null,
            since: since ?? null,
            until: until ?? null,
            limit,
          },
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/agents/quality') {
        try {
          const report = this.dispatcher.getAgentQualityReport({
            days: url.searchParams.has('days') ? Number(url.searchParams.get('days')) : undefined,
            agent_id: url.searchParams.get('agent_id') ?? undefined,
            task_class: url.searchParams.get('task_class') ?? undefined,
            difficulty_band: url.searchParams.get('difficulty_band') ?? undefined,
            min_sample_size: url.searchParams.has('min_sample_size') ? Number(url.searchParams.get('min_sample_size')) : undefined,
            limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
          });
          sendJson(res, 200, report);
        } catch {
          sendJson(res, 400, { error: { code: 'invalid_agent_quality_query', message: 'Agent quality report options are invalid' } });
        }
        return;
      }

      const agentVersionEventsMatch = pathname.match(/^\/api\/agents\/([^/]+)\/version-events$/);
      if (method === 'GET' && agentVersionEventsMatch?.[1]) {
        const agentId = decodeURIComponent(agentVersionEventsMatch[1]);
        try {
          sendJson(res, 200, this.dispatcher.getAgentRegistryEvents(
            agentId,
            Number(url.searchParams.get('limit') ?? 100),
            Number(url.searchParams.get('after_id') ?? 0),
          ));
        } catch {
          sendJson(res, 404, { error: { code: 'agent_not_found', message: 'Agent registry entry not found' } });
        }
        return;
      }

      const agentVersionsMatch = pathname.match(/^\/api\/agents\/([^/]+)\/versions$/);
      if (agentVersionsMatch?.[1]) {
        const agentId = decodeURIComponent(agentVersionsMatch[1]);
        if (method === 'GET') {
          const versions = this.dispatcher.listAgentVersions(agentId);
          if (versions.length === 0) sendJson(res, 404, { error: { code: 'agent_not_found', message: 'Agent not found' } });
          else sendJson(res, 200, { versions });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          try {
            const release = this.dispatcher.registerAgentVersion(agentId, { ...body, id: agentId }, 'web_api');
            sendJson(res, 201, { release });
          } catch {
            sendJson(res, 400, { error: { code: 'agent_release_invalid', message: 'Agent release is invalid or immutable' } });
          }
          return;
        }
      }

      const agentVersionActionMatch = pathname.match(/^\/api\/agents\/([^/]+)\/(activate|rollback|rollout|deprecate)$/);
      if (agentVersionActionMatch?.[1] && agentVersionActionMatch[2] && method === 'POST') {
        const agentId = decodeURIComponent(agentVersionActionMatch[1]);
        const action = agentVersionActionMatch[2];
        const body = await readJsonBody(req);
        try {
          if (action === 'activate' || action === 'rollback') {
            if (typeof body['version'] !== 'string' || typeof body['reason'] !== 'string') {
              sendJson(res, 400, { error: { code: 'invalid_agent_version_action', message: 'version and reason are required' } });
              return;
            }
            const agent = action === 'rollback'
              ? this.dispatcher.rollbackAgentVersion(agentId, body['version'], body['reason'], 'web_api', body['allow_deprecated'] === true)
              : this.dispatcher.activateAgentVersion(agentId, body['version'], body['reason'], 'web_api', body['allow_deprecated'] === true);
            sendJson(res, 200, { agent });
            return;
          }
          if (action === 'rollout') {
            const policy = body['policy'] === undefined ? null : body['policy'];
            const updated = this.dispatcher.setAgentRolloutPolicy(agentId, policy, 'web_api');
            sendJson(res, 200, { policy: updated });
            return;
          }
          if (action === 'deprecate') {
            if (typeof body['version'] !== 'string' || typeof body['note'] !== 'string') {
              sendJson(res, 400, { error: { code: 'invalid_agent_deprecation', message: 'version and note are required' } });
              return;
            }
            const version = this.dispatcher.deprecateAgentVersion(agentId, body['version'], body['note'], 'web_api');
            sendJson(res, 200, { version });
            return;
          }
        } catch {
          sendJson(res, 409, { error: { code: 'agent_version_operation_rejected', message: 'Agent version operation was rejected' } });
          return;
        }
      }

      const agentCapabilityMatch = pathname.match(/^\/api\/agents\/([^/]+)\/capabilities$/);
      if (method === 'GET' && agentCapabilityMatch?.[1]) {
        const agentId = decodeURIComponent(agentCapabilityMatch[1]);
        const profile = await this.dispatcher.getAgentCapabilityProfile(agentId, {
          verify: url.searchParams.get('verify') === 'true',
          version: url.searchParams.get('version') ?? undefined,
        });
        if (!profile) {
          sendJson(res, 404, { error: { code: 'agent_not_found', message: `Agent not found: ${agentId}` } });
          return;
        }
        sendJson(res, 200, profile);
        return;
      }

      if (method === 'GET' && pathname === '/api/agents') {
        sendJson(res, 200, {
          agents: this.dispatcher.listAgents({
            enabledOnly: url.searchParams.get('enabled_only') === 'true',
            explicitOnly: url.searchParams.get('explicit_only') === 'true',
          }),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/agents/route') {
        const body = await readJsonBody(req);
        try {
          const plan = await this.dispatcher.planAgentRoute(body);
          sendJson(res, 200, plan);
        } catch (err) {
          sendJson(res, 400, {
            error: { code: 'invalid_agent_requirements', message: err instanceof Error ? err.message : String(err) },
          });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/agents') {
        const body = await readJsonBody(req);
        try {
          const agent = this.dispatcher.registerAgent(body);
          sendJson(res, 201, { agent });
        } catch (err) {
          sendJson(res, 400, {
            error: { code: 'invalid_agent', message: err instanceof Error ? err.message : String(err) },
          });
        }
        return;
      }

      const agentItemMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
      if (agentItemMatch?.[1]) {
        const agentId = decodeURIComponent(agentItemMatch[1]);
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          try {
            const compat =
              body['compatibility'] && typeof body['compatibility'] === 'object' && !Array.isArray(body['compatibility'])
                ? (body['compatibility'] as { platforms?: ('linux' | 'darwin' | 'win32')[]; architectures?: string[] })
                : undefined;
            const agent = this.dispatcher.upsertAgent({
              id: agentId,
              role: String(body['role'] ?? ''),
              version: typeof body['version'] === 'string' && body['version'].trim() ? body['version'].trim() : undefined,
              owner: typeof body['owner'] === 'string' && body['owner'].trim() ? body['owner'].trim() : undefined,
              enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : undefined,
              description: typeof body['description'] === 'string' ? body['description'] : undefined,
              compatibility: compat,
            });
            sendJson(res, 200, { agent });
          } catch (err) {
            sendJson(res, 400, {
              error: { code: 'invalid_agent', message: err instanceof Error ? err.message : String(err) },
            });
          }
          return;
        }
        if (method === 'DELETE') {
          try {
            const out = this.dispatcher.deleteAgent(agentId);
            sendJson(res, out.deleted ? 200 : 404, out);
          } catch (err) {
            sendJson(res, 400, {
              error: { code: 'delete_agent_failed', message: err instanceof Error ? err.message : String(err) },
            });
          }
          return;
        }
      }

      if (method === 'POST' && pathname === '/api/dispatch') {
        const body = await readJsonBody(req);
        try {
          const idempotencyHeader = req.headers['idempotency-key'] ?? req.headers['x-kestreldock-correlation-id'];
          const view = await this.dispatcher.dispatchTask(body, {
            auditContext: {
              initiator: 'web_api',
              initiatorId: 'local-dashboard',
              ...(typeof idempotencyHeader === 'string' ? { correlationId: idempotencyHeader } : {}),
            },
          });
          sendJson(res, 201, { task: view });
        } catch (err) {
          sendJson(res, 400, {
            error: {
              code: 'dispatch_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/groups') {
        const groups = this.dispatcher.registry.listGroups().map((g) => ({
          ...g,
          roles: this.dispatcher.registry.listAll({ group: g.id }).map((r) => ({
            id: r.id,
            group: r.group,
            name: r.name,
            description: r.description,
            source: r.source,
            enabled: r.enabled,
            groupEnabled: r.groupEnabled,
            effectiveEnabled: r.enabled && r.groupEnabled,
            adapter: r.adapter,
            worker_id: r.worker_id ?? null,
            allowed_workers: r.allowed_workers ?? null,
            default_worker: r.default_worker ?? null,
            capability: r.capability,
            data_policy: r.data_policy,
            sandbox_profile: r.sandbox_profile,
            write_access: r.write_access,
            permission_tier: r.permission_tier ?? 'read',
            tools: r.tools,
            mcp_tools: r.mcp_tools,
            timeout_seconds: r.timeout_seconds,
            max_turns: r.max_turns,
            idempotent: r.idempotent,
            max_retries: r.max_retries,
            queue_priority: r.queue_priority ?? 0,
            max_concurrent_tasks: r.max_concurrent_tasks ?? null,
            result_schema: r.result_schema,
            configHash: r.configHash,
            soulContent: r.soulContent,
          })),
        }));
        sendJson(res, 200, {
          user_roles_dir: this.dispatcher.roleManager.userRolesDir,
          capabilities: Object.keys(this.dispatcher.config.capabilityBindings),
          groups,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/groups') {
        const body = await readJsonBody(req);
        try {
          const group = await this.dispatcher.roleManager.createGroup({
            id: String(body['id'] ?? ''),
            title: String(body['title'] ?? ''),
            description: typeof body['description'] === 'string' ? body['description'] : '',
            enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : true,
          });
          this.dispatcher.reloadRegistry();
          sendJson(res, 201, { group });
        } catch (err) {
          sendJson(res, 400, {
            error: { code: 'invalid_group', message: err instanceof Error ? err.message : String(err) },
          });
        }
        return;
      }

      const groupItemMatch = pathname.match(/^\/api\/groups\/([^/]+)$/);
      if (groupItemMatch?.[1]) {
        const groupId = decodeURIComponent(groupItemMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          try {
            if (typeof body['enabled'] !== 'boolean') {
              throw new Error('PATCH /api/groups/:group requires boolean "enabled"');
            }
            const group = await this.dispatcher.roleManager.setGroupEnabled(groupId, body['enabled']);
            this.dispatcher.reloadRegistry();
            sendJson(res, 200, { group });
          } catch (err) {
            sendJson(res, 400, {
              error: { code: 'invalid_group', message: err instanceof Error ? err.message : String(err) },
            });
          }
          return;
        }
        if (method === 'DELETE') {
          try {
            const out = await this.dispatcher.roleManager.deleteGroup(groupId);
            this.dispatcher.reloadRegistry();
            sendJson(res, 200, out);
          } catch (err) {
            sendJson(res, 400, {
              error: { code: 'delete_group_failed', message: err instanceof Error ? err.message : String(err) },
            });
          }
          return;
        }
      }

      if (method === 'POST' && pathname === '/api/roles') {
        const body = await readJsonBody(req);
        try {
          const parsedMcpTools = parseMcpToolsField(body['mcp_tools']) ?? [];
          const dataPolicy = (body['data_policy'] as 'local_only' | 'cloud_allowed') ?? 'local_only';
          const adapter = (body['adapter'] as WorkerAdapterName) ?? 'generic_agent';
          const workerId =
            typeof body['worker_id'] === 'string' && body['worker_id'].trim()
              ? body['worker_id'].trim()
              : undefined;
          const previewRole = {
            id: `${String(body['group'] ?? '')}/${String(body['name'] ?? '')}`,
            adapter,
            worker_id: workerId,
            data_policy: dataPolicy,
            mcp_tools: parsedMcpTools,
          } as unknown as import('../core/types.js').RoleDefinition;
          if (parsedMcpTools.length > 0) {
            this.dispatcher.mcpPool.assertRoleBindingsAllowed(previewRole);
          }
          if (adapter === 'cli_worker') {
            this.dispatcher.workerRegistry.assertRoleWorkerAllowed(previewRole);
          }
          const role = await this.dispatcher.roleManager.saveRole({
            group: String(body['group'] ?? ''),
            name: String(body['name'] ?? ''),
            description: typeof body['description'] === 'string' ? body['description'] : '',
            enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : true,
            adapter,
            worker_id: workerId,
            allowed_workers: Array.isArray(body['allowed_workers'])
              ? body['allowed_workers'].map((w) => String(w).trim()).filter(Boolean)
              : undefined,
            default_worker:
              typeof body['default_worker'] === 'string' && body['default_worker'].trim()
                ? body['default_worker'].trim()
                : undefined,
            capability:
              body['capability'] === null || body['capability'] === ''
                ? null
                : String(body['capability'] ?? 'general_research'),
            data_policy: dataPolicy,
            sandbox_profile:
              (body['sandbox_profile'] as 'readonly_local_only' | 'workspace_test_no_net' | 'worktree_rw_no_net') ??
              'readonly_local_only',
            write_access:
              (body['write_access'] as 'none' | 'artifacts_only' | 'workspace_direct' | 'isolated_worktree') ?? 'artifacts_only',
            permission_tier:
              (body['permission_tier'] as 'read' | 'write' | 'execute' | 'deploy' | 'admin') ?? 'read',
            tools: Array.isArray(body['tools'])
              ? body['tools'].map((t) => String(t).trim()).filter(Boolean)
              : ['read'],
            mcp_tools: parsedMcpTools,
            timeout_seconds:
              typeof body['timeout_seconds'] === 'number' ? body['timeout_seconds'] : 240,
            max_turns: typeof body['max_turns'] === 'number' ? body['max_turns'] : 4,
            queue_priority: typeof body['queue_priority'] === 'number' ? body['queue_priority'] : undefined,
            max_concurrent_tasks: body['max_concurrent_tasks'] === null
              ? null
              : typeof body['max_concurrent_tasks'] === 'number' ? body['max_concurrent_tasks'] : undefined,
            soulContent: String(body['soulContent'] ?? ''),
          });
          this.dispatcher.reloadRegistry();
          sendJson(res, 201, { role });
        } catch (err) {
          sendJson(res, 400, {
            error: { code: 'invalid_role', message: err instanceof Error ? err.message : String(err) },
          });
        }
        return;
      }

      const roleItemMatch = pathname.match(/^\/api\/roles\/([^/]+)\/([^/]+)$/);
      if (roleItemMatch?.[1] && roleItemMatch[2]) {
        const groupId = decodeURIComponent(roleItemMatch[1]);
        const roleName = decodeURIComponent(roleItemMatch[2]);
        const canonicalId = `${groupId}/${roleName}`;

        if (method === 'PUT') {
          const body = await readJsonBody(req);
          try {
            const parsedMcpTools = parseMcpToolsField(body['mcp_tools']);
            const dataPolicy = (body['data_policy'] as 'local_only' | 'cloud_allowed') ?? 'local_only';
            const adapter = (body['adapter'] as WorkerAdapterName) ?? 'generic_agent';
            const workerId =
              typeof body['worker_id'] === 'string' && body['worker_id'].trim()
                ? body['worker_id'].trim()
                : undefined;
            const effectiveMcpTools =
              parsedMcpTools ?? this.dispatcher.registry.get(canonicalId)?.mcp_tools ?? [];
            const previewRole = {
              id: canonicalId,
              adapter,
              worker_id: workerId,
              data_policy: dataPolicy,
              mcp_tools: effectiveMcpTools,
            } as unknown as import('../core/types.js').RoleDefinition;
            if (effectiveMcpTools.length > 0) {
              this.dispatcher.mcpPool.assertRoleBindingsAllowed(previewRole);
            }
            if (adapter === 'cli_worker') {
              this.dispatcher.workerRegistry.assertRoleWorkerAllowed(previewRole);
            }
            const role = await this.dispatcher.roleManager.saveRole({
              group: groupId,
              name: roleName,
              description: typeof body['description'] === 'string' ? body['description'] : undefined,
              enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : undefined,
              adapter,
              worker_id: workerId,
              capability:
                body['capability'] === null || body['capability'] === ''
                  ? null
                  : String(body['capability'] ?? 'general_research'),
              data_policy: dataPolicy,
              sandbox_profile:
                (body['sandbox_profile'] as 'readonly_local_only' | 'workspace_test_no_net' | 'worktree_rw_no_net') ??
                'readonly_local_only',
              write_access:
                (body['write_access'] as 'none' | 'artifacts_only' | 'isolated_worktree') ?? 'artifacts_only',
              permission_tier: typeof body['permission_tier'] === 'string'
                ? body['permission_tier'] as 'read' | 'write' | 'execute' | 'deploy' | 'admin'
                : undefined,
              tools: Array.isArray(body['tools'])
                ? body['tools'].map((t) => String(t).trim()).filter(Boolean)
                : undefined,
              mcp_tools: parsedMcpTools,
              timeout_seconds:
                typeof body['timeout_seconds'] === 'number' ? body['timeout_seconds'] : undefined,
              max_turns: typeof body['max_turns'] === 'number' ? body['max_turns'] : undefined,
              queue_priority: typeof body['queue_priority'] === 'number' ? body['queue_priority'] : undefined,
              max_concurrent_tasks: body['max_concurrent_tasks'] === null
                ? null
                : typeof body['max_concurrent_tasks'] === 'number' ? body['max_concurrent_tasks'] : undefined,
              soulContent: String(body['soulContent'] ?? ''),
            });
            this.dispatcher.reloadRegistry();
            sendJson(res, 200, { role });
          } catch (err) {
            sendJson(res, 400, {
              error: { code: 'invalid_role', message: err instanceof Error ? err.message : String(err) },
            });
          }
          return;
        }

        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          try {
            if (typeof body['enabled'] !== 'boolean') {
              throw new Error('PATCH /api/roles/:group/:name requires boolean "enabled"');
            }
            const role = await this.dispatcher.roleManager.setRoleEnabled(canonicalId, body['enabled']);
            this.dispatcher.reloadRegistry();
            sendJson(res, 200, { role });
          } catch (err) {
            sendJson(res, 400, {
              error: { code: 'invalid_role', message: err instanceof Error ? err.message : String(err) },
            });
          }
          return;
        }

        if (method === 'DELETE') {
          try {
            const out = await this.dispatcher.roleManager.deleteOrRevertRole(groupId, roleName);
            this.dispatcher.reloadRegistry();
            sendJson(res, 200, out);
          } catch (err) {
            sendJson(res, 400, {
              error: { code: 'delete_role_failed', message: err instanceof Error ? err.message : String(err) },
            });
          }
          return;
        }
      }

      if (method === 'GET' && pathname === '/api/workers') {
        const st = await this.dispatcher.getStatus();
        const piState = st.worker_health?.builtin_adapters?.pi_worker?.state
          ?? (st.workerRuntimes.pi.available ? 'ready' : st.workerRuntimes.pi.fallbackEnabled ? 'degraded_fallback' : 'unavailable');
        sendJson(res, 200, {
          config_path: this.dispatcher.workerRegistry.configPath,
          pi: { ...st.workerRuntimes.pi, state: piState },
          workers: this.dispatcher.workerRegistry.listWorkers(),
          presets: this.dispatcher.workerRegistry.listPresets(),
        });
        return;
      }

      const workerTestMatch = pathname.match(/^\/api\/workers\/([^/]+)\/test$/);
      if (method === 'POST' && workerTestMatch?.[1]) {
        const workerId = decodeURIComponent(workerTestMatch[1]);
        try {
          const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
          const live = body['live'] === true || url.searchParams.get('live') === '1' || url.searchParams.get('live') === 'true';
          const result = live
            ? await this.dispatcher.workerRegistry.liveSmokeTestWorker(workerId)
            : await this.dispatcher.workerRegistry.testWorker(workerId);
          sendJson(res, result.ok ? 200 : 400, result);
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            workerId,
            command: '',
            resolvedPath: null,
            envOk: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      const workerItemMatch = pathname.match(/^\/api\/workers\/([^/]+)$/);
      if (workerItemMatch?.[1]) {
        const workerId = decodeURIComponent(workerItemMatch[1]);
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          try {
            const parseEnv = (v: unknown): Record<string, string> | undefined => {
              if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
              const rec: Record<string, string> = {};
              for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
                if (k.trim() && val !== undefined && val !== null) rec[k.trim()] = String(val);
              }
              return rec;
            };
            const worker = await this.dispatcher.saveWorker({
              id: workerId,
              title: typeof body['title'] === 'string' ? body['title'] : undefined,
              enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : true,
              description: typeof body['description'] === 'string' ? body['description'] : '',
              command: String(body['command'] ?? ''),
              args: Array.isArray(body['args']) ? body['args'].map((a) => String(a)) : [],
              ...(body['protocol'] === 'cli' || body['protocol'] === 'acp'
                ? { protocol: body['protocol'] }
                : {}),
              prompt_mode: (body['prompt_mode'] as WorkerPromptMode) ?? 'arg',
              output_mode: (body['output_mode'] as WorkerOutputMode) ?? 'text',
              env: parseEnv(body['env']),
              ...(body['auth_check'] === null
                ? { auth_check: null }
                : body['auth_check'] && typeof body['auth_check'] === 'object' && !Array.isArray(body['auth_check'])
                  ? { auth_check: body['auth_check'] as import('../core/types.js').ExternalWorkerAuthCheckConfig }
                  : {}),
              ...(typeof body['inference_mode'] === 'string'
                ? { inference_mode: body['inference_mode'] as import('../core/types.js').ExternalWorkerInferenceMode }
                : {}),
              ...(body['backend'] === null || typeof body['backend'] === 'string' ? { backend: body['backend'] } : {}),
              ...(body['model_id'] === null || typeof body['model_id'] === 'string' ? { model_id: body['model_id'] } : {}),
              ...(typeof body['use_node_backend_proxy'] === 'boolean'
                ? { use_node_backend_proxy: body['use_node_backend_proxy'] }
                : {}),
              network_policy: (body['network_policy'] as McpNetworkPolicy) ?? 'allow_egress',
              use_os_sandbox: typeof body['use_os_sandbox'] === 'boolean' ? body['use_os_sandbox'] : false,
              fallback_to_builtin:
                typeof body['fallback_to_builtin'] === 'boolean' ? body['fallback_to_builtin'] : true,
              fallback_on_error:
                typeof body['fallback_on_error'] === 'boolean' ? body['fallback_on_error'] : false,
              timeout_seconds:
                typeof body['timeout_seconds'] === 'number' ? body['timeout_seconds'] : 300,
            });
            sendJson(res, 200, { worker });
          } catch (err) {
            sendJson(res, 400, {
              error: {
                code: 'invalid_worker',
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          try {
            if (typeof body['enabled'] !== 'boolean') {
              throw new Error('PATCH /api/workers/:id requires boolean "enabled"');
            }
            const worker = await this.dispatcher.workerRegistry.setWorkerEnabled(
              workerId,
              body['enabled'],
            );
            sendJson(res, 200, { worker });
          } catch (err) {
            sendJson(res, 400, {
              error: {
                code: 'invalid_worker',
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
          return;
        }
        if (method === 'DELETE') {
          try {
            const out = await this.dispatcher.workerRegistry.deleteWorker(workerId);
            sendJson(res, 200, out);
          } catch (err) {
            sendJson(res, 400, {
              error: {
                code: 'delete_worker_failed',
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
          return;
        }
      }

      const workerBindMatch = pathname.match(/^\/api\/workers\/([^/]+)\/bind$/);
      if (workerBindMatch?.[1] && method === 'POST') {
        const workerRef = decodeURIComponent(workerBindMatch[1]);
        try {
          const body = await readJsonBody(req);
          const groups = Array.isArray(body['groups'])
            ? body['groups'].map((g) => String(g).trim()).filter(Boolean)
            : [];
          const roles = Array.isArray(body['roles'])
            ? body['roles'].map((r) => String(r).trim()).filter(Boolean)
            : [];
          const setDefault = Boolean(body['set_default']);
          const unbind = Boolean(body['unbind']);
          const result = await this.dispatcher.roleManager.bindWorkerToTargets(
            { workerRef, groups, roles, setDefault, unbind },
            this.dispatcher.workerRegistry,
          );
          this.dispatcher.reloadRegistry();
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, {
            error: {
              code: 'worker_bind_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/backends') {
        let healthMap: Map<string, import('../core/types.js').BackendHealth> | undefined;
        if (url.searchParams.get('probe') === '1') {
          const checks = await Promise.all(
            Array.from(this.dispatcher.backends.values()).map((b) => b.healthCheck()),
          );
          healthMap = new Map(checks.map((c) => [c.backend, c]));
        }
        const snapshot = this.dispatcher.backendStore.getPublicSnapshot(healthMap);
        const poolHealth = this.dispatcher.getBackendPoolHealth();
        const builtinRoles = this.dispatcher.registry
          .listAll()
          .filter((r) => r.source === 'builtin' && r.adapter !== 'tool_worker')
          .map((r) => ({
            id: r.id,
            name: r.name,
            capability: r.capability,
            data_policy: r.data_policy,
          }));
        sendJson(res, 200, {
          ...snapshot,
          pool_health: poolHealth,
          trust_mode: this.dispatcher.config.security.trustMode ?? 'personal',
          builtin_roles: builtinRoles,
          available_drivers: [
            'openai_compat',
            'llamacpp_openai',
            'omlx_openai',
            'vllm_openai',
            'sglang_openai',
          ],
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/backends/health') {
        const backendFilter = url.searchParams.get('backend')?.trim() || undefined;
        sendJson(res, 200, this.dispatcher.getBackendPoolHealth(backendFilter));
        return;
      }

      if (method === 'POST' && pathname === '/api/backends/test') {
        const body = await readJsonBody(req);
        try {
          const baseUrl = String(body['base_url'] ?? '').trim();
          const name = typeof body['name'] === 'string' ? body['name'].trim() : 'draft';
          if (!baseUrl) {
            throw new Error('base_url is required');
          }
          const result = await this.dispatcher.testBackendConfig({
            name,
            driver: (body['driver'] as import('../core/types.js').BackendConfig['driver']) ?? 'openai_compat',
            base_url: baseUrl,
            health_check: typeof body['health_check'] === 'string' ? body['health_check'] : '/v1/models',
            api_key: typeof body['api_key'] === 'string' ? body['api_key'] : undefined,
            api_key_env: typeof body['api_key_env'] === 'string' ? body['api_key_env'] : undefined,
            clear_api_key: body['clear_api_key'] === true,
            is_local: typeof body['is_local'] === 'boolean' ? body['is_local'] : false,
          });
          sendJson(res, result.ok ? 200 : 400, result);
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            backend: 'draft',
            driver: 'openai_compat',
            baseUrl: '',
            latencyMs: 0,
            models: [],
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (method === 'PUT' && pathname === '/api/backends/config') {
        const body = await readJsonBody(req);
        try {
          const snapshot = this.dispatcher.backendStore.saveBindingsAndPolicy({
            allow_cloud_for_builtin_roles:
              typeof body['allow_cloud_for_builtin_roles'] === 'boolean'
                ? body['allow_cloud_for_builtin_roles']
                : undefined,
            role_policy_overrides:
              body['role_policy_overrides'] &&
              typeof body['role_policy_overrides'] === 'object' &&
              !Array.isArray(body['role_policy_overrides'])
                ? (body['role_policy_overrides'] as Record<string, import('../core/types.js').DataPolicy>)
                : undefined,
            capability_bindings:
              body['capability_bindings'] &&
              typeof body['capability_bindings'] === 'object' &&
              !Array.isArray(body['capability_bindings'])
                ? (body['capability_bindings'] as Record<
                    string,
                    {
                      backend: string;
                      model_id: string;
                      reasoning_mode?: 'off' | 'low' | 'medium' | 'high';
                      max_context_tokens?: number;
                      max_output_tokens?: number;
                      fallbacks?: import('../core/types.js').CapabilityFallbackTarget[];
                    }
                  >)
                : undefined,
          });
          const reloaded = this.dispatcher.reloadBackends();
          sendJson(res, 200, { snapshot, reloaded, pool_health: this.dispatcher.getBackendPoolHealth() });
        } catch (err) {
          sendJson(res, 400, {
            error: {
              code: 'invalid_backend_config',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      const backendModelsProbeMatch = pathname.match(/^\/api\/backends\/([^/]+)\/models\/probe$/);
      if (method === 'POST' && backendModelsProbeMatch?.[1]) {
        const backendName = safeDecodePathSegment(backendModelsProbeMatch[1]);
        const body = await readJsonBody(req);
        try {
          const modelIds = Array.isArray(body['model_ids'])
            ? body['model_ids'].filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            : (typeof body['model_id'] === 'string' && body['model_id'].trim() ? [body['model_id'].trim()] : undefined);
          const summary = await this.dispatcher.probeBackendModels(backendName, {
            modelIds,
            force: body['force'] !== false,
            checkTools: body['check_tools'] !== false,
          });
          sendJson(res, 200, {
            summary,
            pool_health: this.dispatcher.getBackendPoolHealth(backendName),
          });
        } catch (err) {
          sendJson(res, 400, {
            error: {
              code: 'model_probe_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      const backendModelToggleMatch = pathname.match(/^\/api\/backends\/([^/]+)\/models\/(.+)$/);
      if (method === 'PATCH' && backendModelToggleMatch?.[1] && backendModelToggleMatch?.[2]) {
        const backendName = safeDecodePathSegment(backendModelToggleMatch[1]);
        const modelId = safeDecodePathSegment(backendModelToggleMatch[2]);
        const body = await readJsonBody(req);
        try {
          if (typeof body['enabled'] !== 'boolean') {
            throw new Error('enabled boolean is required');
          }
          const backend = this.dispatcher.setBackendModelEnabled(backendName, modelId, body['enabled'], {
            ...(typeof body['priority'] === 'number' ? { priority: body['priority'] } : {}),
            ...(typeof body['label'] === 'string' ? { label: body['label'] } : {}),
            ...(typeof body['supports_tools'] === 'boolean' ? { supports_tools: body['supports_tools'] } : {}),
          });
          sendJson(res, 200, {
            backend,
            snapshot: this.dispatcher.backendStore.getPublicSnapshot(),
            pool_health: this.dispatcher.getBackendPoolHealth(backendName),
          });
        } catch (err) {
          sendJson(res, 400, {
            error: {
              code: 'model_toggle_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      const backendKeyToggleMatch = pathname.match(/^\/api\/backends\/([^/]+)\/keys\/([^/]+)$/);
      if (method === 'PATCH' && backendKeyToggleMatch?.[1] && backendKeyToggleMatch?.[2]) {
        const backendName = safeDecodePathSegment(backendKeyToggleMatch[1]);
        const keyId = safeDecodePathSegment(backendKeyToggleMatch[2]);
        const body = await readJsonBody(req);
        try {
          if (typeof body['enabled'] !== 'boolean') {
            throw new Error('enabled boolean is required');
          }
          const backend = this.dispatcher.setBackendKeyEnabled(backendName, keyId, body['enabled']);
          sendJson(res, 200, {
            backend,
            snapshot: this.dispatcher.backendStore.getPublicSnapshot(),
            pool_health: this.dispatcher.getBackendPoolHealth(backendName),
          });
        } catch (err) {
          sendJson(res, 400, {
            error: {
              code: 'key_toggle_failed',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      const backendTestMatch = pathname.match(/^\/api\/backends\/([^/]+)\/test$/);
      if (method === 'POST' && backendTestMatch?.[1]) {
        const backendName = safeDecodePathSegment(backendTestMatch[1]);
        try {
          const result = await this.dispatcher.testBackendConfig(backendName);
          sendJson(res, result.ok ? 200 : 400, result);
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            backend: backendName,
            driver: 'unknown',
            baseUrl: '',
            latencyMs: 0,
            models: [],
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      const buildSaveBackendInput = (body: Record<string, unknown>): import('../core/backend-store.js').SaveBackendInput => ({
        driver: (body['driver'] as import('../core/types.js').BackendConfig['driver']) ?? 'openai_compat',
        base_url: String(body['base_url'] ?? ''),
        health_check: typeof body['health_check'] === 'string' ? body['health_check'] : undefined,
        api_key: typeof body['api_key'] === 'string' ? body['api_key'] : undefined,
        api_key_env: typeof body['api_key_env'] === 'string' ? body['api_key_env'] : undefined,
        clear_api_key: body['clear_api_key'] === true,
        ...(Array.isArray(body['api_keys']) ? { api_keys: body['api_keys'] as import('../core/backend-store.js').SaveBackendApiKeyInput[] } : {}),
        ...(body['key_strategy'] === 'round_robin' || body['key_strategy'] === 'failover'
          ? { key_strategy: body['key_strategy'] }
          : {}),
        ...(body['compat'] && typeof body['compat'] === 'object' && !Array.isArray(body['compat'])
          ? { compat: body['compat'] as import('../core/types.js').BackendCompatOptions }
          : {}),
        ...(Array.isArray(body['models'])
          ? { models: body['models'] as NonNullable<import('../core/backend-store.js').SaveBackendInput['models']> }
          : {}),
        ...(body['probe'] && typeof body['probe'] === 'object' && !Array.isArray(body['probe'])
          ? { probe: body['probe'] as Partial<import('../core/types.js').BackendProbeConfig> }
          : {}),
        is_local: typeof body['is_local'] === 'boolean' ? body['is_local'] : false,
      });

      if (method === 'POST' && pathname === '/api/backends') {
        const body = await readJsonBody(req);
        try {
          const backendName = String(body['name'] ?? '').trim();
          const backend = this.dispatcher.backendStore.saveBackend(backendName, buildSaveBackendInput(body));
          this.dispatcher.reloadBackends();
          sendJson(res, 200, {
            backend,
            snapshot: this.dispatcher.backendStore.getPublicSnapshot(),
            pool_health: this.dispatcher.getBackendPoolHealth(),
          });
        } catch (err) {
          sendJson(res, 400, {
            error: {
              code: 'invalid_backend',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      const backendItemMatch = pathname.match(/^\/api\/backends\/([^/]+)$/);
      if (backendItemMatch?.[1]) {
        const backendName = safeDecodePathSegment(backendItemMatch[1]);
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          try {
            const backend = this.dispatcher.backendStore.saveBackend(backendName, buildSaveBackendInput(body));
            this.dispatcher.reloadBackends();
            sendJson(res, 200, {
              backend,
              snapshot: this.dispatcher.backendStore.getPublicSnapshot(),
              pool_health: this.dispatcher.getBackendPoolHealth(),
            });
          } catch (err) {
            sendJson(res, 400, {
              error: {
                code: 'invalid_backend',
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
          return;
        }
        if (method === 'DELETE') {
          try {
            const out = this.dispatcher.backendStore.deleteBackend(backendName);
            this.dispatcher.reloadBackends();
            sendJson(res, 200, { ...out, snapshot: this.dispatcher.backendStore.getPublicSnapshot() });
          } catch (err) {
            sendJson(res, 400, {
              error: {
                code: 'delete_backend_failed',
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
          return;
        }
      }

      if (method === 'GET' && pathname === '/api/mcp-servers') {
        sendJson(res, 200, {
          config_path: this.dispatcher.mcpPool.configPath,
          servers: this.dispatcher.mcpPool.listServers(),
          presets: this.dispatcher.mcpPool.listPresets(),
        });
        return;
      }

      const mcpTestMatch = pathname.match(/^\/api\/mcp-servers\/([^/]+)\/test$/);
      if (method === 'POST' && mcpTestMatch?.[1]) {
        const serverId = decodeURIComponent(mcpTestMatch[1]);
        try {
          const result = await this.dispatcher.mcpPool.testAndDiscover(serverId);
          sendJson(res, result.ok ? 200 : 400, result);
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            serverId,
            latencyMs: 0,
            tools: [],
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      const mcpItemMatch = pathname.match(/^\/api\/mcp-servers\/([^/]+)$/);
      if (mcpItemMatch?.[1]) {
        const serverId = decodeURIComponent(mcpItemMatch[1]);
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          try {
            const parseStringRecord = (v: unknown): Record<string, string> | undefined => {
              if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
              const rec: Record<string, string> = {};
              for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
                if (k.trim() && val !== undefined && val !== null) {
                  rec[k.trim()] = String(val);
                }
              }
              return Object.keys(rec).length > 0 ? rec : undefined;
            };
            const server = await this.dispatcher.mcpPool.saveServer({
              id: serverId,
              enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : true,
              transport: (body['transport'] as McpTransportType) ?? 'stdio',
              description: typeof body['description'] === 'string' ? body['description'] : '',
              command: typeof body['command'] === 'string' ? body['command'] : undefined,
              args: Array.isArray(body['args'])
                ? body['args'].map((a) => String(a))
                : undefined,
              cwd: typeof body['cwd'] === 'string' ? body['cwd'] : undefined,
              env: parseStringRecord(body['env']),
              url: typeof body['url'] === 'string' ? body['url'] : undefined,
              headers: parseStringRecord(body['headers']),
              network_policy: (body['network_policy'] as McpNetworkPolicy) ?? 'local_only',
              max_concurrency:
                typeof body['max_concurrency'] === 'number' ? body['max_concurrency'] : undefined,
              tool_timeout_seconds:
                typeof body['tool_timeout_seconds'] === 'number'
                  ? body['tool_timeout_seconds']
                  : undefined,
              idle_ttl_seconds:
                typeof body['idle_ttl_seconds'] === 'number' ? body['idle_ttl_seconds'] : undefined,
            });
            sendJson(res, 200, { server });
          } catch (err) {
            sendJson(res, 400, {
              error: {
                code: 'invalid_mcp_server',
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          try {
            if (typeof body['enabled'] !== 'boolean') {
              throw new Error('PATCH /api/mcp-servers/:id requires boolean "enabled"');
            }
            const server = await this.dispatcher.mcpPool.setServerEnabled(
              serverId,
              body['enabled'],
            );
            sendJson(res, 200, { server });
          } catch (err) {
            sendJson(res, 400, {
              error: {
                code: 'invalid_mcp_server',
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
          return;
        }
        if (method === 'DELETE') {
          try {
            const out = await this.dispatcher.mcpPool.deleteServer(serverId);
            sendJson(res, 200, out);
          } catch (err) {
            sendJson(res, 400, {
              error: {
                code: 'delete_mcp_server_failed',
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
          return;
        }
      }

      if (await handleTasksTracesRoutes(routeCtx)) return;

      sendJson(res, 404, { error: { code: 'not_found', message: `Route not found: ${method} ${pathname}` } });
    } catch (err) {
      if (err instanceof HttpRequestError) {
        sendJson(res, err.statusCode, { error: { code: err.code, message: err.message } });
        return;
      }
      if (err instanceof URIError) {
        sendJson(res, 400, { error: { code: 'invalid_uri', message: 'Malformed URI component' } });
        return;
      }
      sendJson(res, 500, {
        error: {
          code: 'internal_error',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }
}
