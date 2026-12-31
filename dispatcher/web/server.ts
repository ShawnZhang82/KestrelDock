import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { KestrelDockDispatcher } from '../core/dispatcher.js';
import { ensureOpsBuiltinAssets } from '../core/ops-builtin-assets.js';
import { LifecycleManager } from '../core/lifecycle-manager.js';
import { StorageSnapshotStore } from '../core/storage-snapshot.js';
import { redactSensitiveText } from '../core/secret-hygiene.js';
import { GatewayAuthStore } from '../core/remote-server.js';
import { ScalingRecommendationManager } from '../core/scaling-recommendations.js';
import { DashboardAuthManager, type WebApiPrincipal } from './auth.js';
import {
  HttpRequestError,
  sendJson,
  type WebRouteContext,
  type WebRouteHandler,
} from './http.js';
import { handleAgentsRoutes } from './routes/agents.js';
import { handleGatewayProjectsSessionsRoutes } from './routes/gateway-projects-sessions.js';
import { handleNodesRoutes } from './routes/nodes.js';
import { handleOpsAutonomyRoutes } from './routes/ops-autonomy.js';
import { handleObservabilityRoutes } from './routes/observability.js';
import { handleP55EvalDistillRoutes } from './routes/p55-eval-distill.js';
import { handleRolesWorkersRoutes } from './routes/roles-workers.js';
import { handleSchedulesRoutes } from './routes/schedules.js';
import { handleSystemFleetRoutes } from './routes/system-fleet.js';
import { handleTeamsRoutes } from './routes/teams.js';
import { handleTasksTracesRoutes } from './routes/tasks-traces.js';
import { handleWorkflowsRoutes } from './routes/workflows.js';
import { SseStreamManager } from './sse.js';
import { DASHBOARD_V3_CSP, KESTRELDOCK_FAVICON_SVG, resolveWebDistDir, serveDashboardV3Static } from './static-assets.js';

export interface WebServerOptions {
  host?: string;
  port?: number;
  allowRemote?: boolean;
  sseIntervalMs?: number;
  dashboardDistDir?: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/**
 * Ordered domain route pipeline. Preserves exact route-matching precedence
 * from the original monolithic handler.
 */
const WEB_API_ROUTE_HANDLERS: readonly WebRouteHandler[] = [
  handleSystemFleetRoutes,
  handleOpsAutonomyRoutes,
  handleObservabilityRoutes,
  handleGatewayProjectsSessionsRoutes,
  handleNodesRoutes,
  handleWorkflowsRoutes,
  handleSchedulesRoutes,
  handleP55EvalDistillRoutes,
  handleTeamsRoutes,
  handleAgentsRoutes,
  handleRolesWorkersRoutes,
  handleTasksTracesRoutes,
];

export class KestrelDockWebServer {
  private readonly dispatcher: KestrelDockDispatcher;
  private readonly scalingRecommendationManager: ScalingRecommendationManager;
  private readonly host: string;
  private readonly port: number;
  private readonly auth: DashboardAuthManager;
  private readonly sse: SseStreamManager;
  private readonly server: http.Server;
  private readonly dashboardDistDir?: string;
  private autoSnapshotInitialTimer: NodeJS.Timeout | null = null;
  private autoSnapshotIntervalTimer: NodeJS.Timeout | null = null;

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
    this.dashboardDistDir = options.dashboardDistDir;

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
    // Long-lived daemon only (never from dispatcher.init()): publish the
    // builtin ops workflows/schedules idempotently; failures must not block
    // web startup.
    await ensureOpsBuiltinAssets({ dispatcher: this.dispatcher }).catch((err: unknown) => {
      console.warn(
        '[kdk-web] ops builtin assets ensure skipped:',
        redactSensitiveText(err instanceof Error ? err.message : String(err)),
      );
    });
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    const addr = this.server.address() as AddressInfo;
    const actualPort = addr?.port ?? this.port;
    this.scheduleAutoStorageSnapshots();
    return {
      host: this.host,
      port: actualPort,
      url: `http://${this.host}:${actualPort}`,
    };
  }

  private scheduleAutoStorageSnapshots(): void {
    if (process.env['KESTRELDOCK_DISABLE_AUTO_SNAPSHOT'] === '1') return;
    const captureOnce = async () => {
      try {
        const manager = new LifecycleManager({
          config: this.dispatcher.config,
          stateStore: this.dispatcher.stateStore,
          projectManager: this.dispatcher.projectManager,
        });
        const status = await manager.status();
        const store = new StorageSnapshotStore({
          userDataDir: this.dispatcher.config.paths.userDataDir,
          nodeId: this.dispatcher.nodeFederation.localNodeId,
        });
        await store.appendWithResult(status);
      } catch {
        // best-effort silent daily storage snapshot
      }
    };
    // Delayed initial capture (5 min) avoids mutating fresh test/short-lived workspaces,
    // then captures once every 24h idempotently while the daemon stays up.
    this.autoSnapshotInitialTimer = setTimeout(() => {
      this.autoSnapshotInitialTimer = null;
      void captureOnce();
      this.autoSnapshotIntervalTimer = setInterval(() => {
        void captureOnce();
      }, 24 * 60 * 60_000);
      this.autoSnapshotIntervalTimer.unref();
    }, 5 * 60_000);
    this.autoSnapshotInitialTimer.unref();
  }

  public async close(): Promise<void> {
    if (this.autoSnapshotInitialTimer) {
      clearTimeout(this.autoSnapshotInitialTimer);
      this.autoSnapshotInitialTimer = null;
    }
    if (this.autoSnapshotIntervalTimer) {
      clearInterval(this.autoSnapshotIntervalTimer);
      this.autoSnapshotIntervalTimer = null;
    }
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

      if ((method === 'GET' || method === 'HEAD') && (pathname === '/legacy' || pathname === '/legacy/')) {
        res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && (pathname === '/v3' || pathname === '/v3/')) {
        res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/v3/')) {
        if (serveDashboardV3Static(res, pathname, '/v3', this.dashboardDistDir, method === 'HEAD')) {
          return;
        }
      }

      if (
        (method === 'GET' || method === 'HEAD') &&
        (pathname === '/' || pathname === '/index.html' || pathname.startsWith('/assets/'))
      ) {
        if (resolveWebDistDir(this.dashboardDistDir)) {
          if (serveDashboardV3Static(res, pathname, '/', this.dashboardDistDir, method === 'HEAD')) {
            return;
          }
        }
        if (pathname === '/' || pathname === '/index.html') {
          res.writeHead(503, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': DASHBOARD_V3_CSP,
          });
          res.end(method === 'HEAD' ? undefined : '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>KestrelDock Dashboard</title></head><body><p>Dashboard v3 assets not built. Run npm run build.</p></body></html>');
          return;
        }
      }

      if ((method === 'GET' || method === 'HEAD') && (pathname === '/favicon.svg' || pathname === '/favicon.ico')) {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Content-Length': Buffer.byteLength(KESTRELDOCK_FAVICON_SVG),
          'Cache-Control': 'public, max-age=86400',
        });
        res.end(method === 'HEAD' ? undefined : KESTRELDOCK_FAVICON_SVG);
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
        scalingRecommendationManager: this.scalingRecommendationManager,
        auth: this.auth,
        sse: this.sse,
      };

      for (const handler of WEB_API_ROUTE_HANDLERS) {
        if (await handler(routeCtx)) return;
      }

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
      console.error('[kdk-web] request failed:', redactSensitiveText(err instanceof Error ? err.message : String(err)));
      sendJson(res, 500, {
        error: {
          code: 'internal_error',
          message: 'Internal server error',
        },
      });
    }
  }
}
