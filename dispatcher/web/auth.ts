import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { KestrelDockDispatcher } from '../core/dispatcher.js';
import { GatewayAuthStore, isTrustedProxyRequest } from '../core/remote-server.js';
import { readJsonBody, sendJson } from './http.js';

export const DASHBOARD_SESSION_COOKIE = 'kdk_dashboard_session';
export const DASHBOARD_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const DASHBOARD_SESSION_MAX_COUNT = 4096;

export interface DashboardBrowserSession {
  token: string;
  expiresAt: number;
}

export function readCookie(req: IncomingMessage, name: string): string | null {
  const raw = req.headers.cookie;
  if (typeof raw !== 'string') return null;
  for (const part of raw.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return null;
}

export function isSameOriginRequest(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (typeof origin !== 'string' || typeof host !== 'string' || !host.trim()) return false;
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && parsed.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

export const WEB_TRUSTED_PROXIES = new Set<string>([
  '127.0.0.1',
  '::1',
  '::ffff:127.0.0.1',
  ...(process.env['KDK_TRUSTED_PROXIES'] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean),
]);

export function shouldUseSecureCookie(req: IncomingMessage): boolean {
  if (Boolean((req.socket as typeof req.socket & { encrypted?: boolean }).encrypted)) return true;
  if (isTrustedProxyRequest(req, WEB_TRUSTED_PROXIES)) {
    const fwdProto =
      typeof req.headers['x-forwarded-proto'] === 'string'
        ? req.headers['x-forwarded-proto'].split(',')[0]!.trim().toLowerCase()
        : '';
    if (fwdProto === 'https') return true;
  }
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !isSameOriginRequest(req)) return false;
  try {
    return new URL(origin).protocol === 'https:';
  } catch {
    return false;
  }
}

export function dashboardSessionCookie(req: IncomingMessage, sessionId: string, maxAgeSeconds: number): string {
  const attributes = [
    `${DASHBOARD_SESSION_COOKIE}=${sessionId}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (shouldUseSecureCookie(req)) attributes.push('Secure');
  if (maxAgeSeconds === 0) attributes.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  return attributes.join('; ');
}

export interface WebApiPrincipal {
  clientId: string;
  tenantId?: string;
  platformWide: boolean;
  readOnly: boolean;
}

const TENANT_SCOPED_API_PATHS = [
  /^\/api\/projects(?:\/[^/]+)?$/,
  /^\/api\/assets$/,
  /^\/api\/assets\/(?:duplicates|verify)$/,
];

export function isTenantScopedApiPath(method: string, pathname: string): boolean {
  if (/^\/api\/projects\/[^/]+\/extensions$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/projects\/[^/]+\/extensions\/scaffold$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (pathname === '/api/tasks' || /^\/api\/tasks\/[^/]+(?:\/(?:stream|events|diff))?$/.test(pathname) ||
      /^\/api\/tasks\/[^/]+\/artifacts\/[^/]+(?:\/download)?$/.test(pathname) ||
      /^\/api\/tasks\/[^/]+\/workspace-file\/download$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/tasks\/[^/]+\/rollback\/preview$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/tasks\/[^/]+\/rollback$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/tasks\/[^/]+\/cancel$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if ((pathname === '/api/incidents' || /^\/api\/incidents\/[0-9]+$/.test(pathname))
      && ['GET', 'HEAD'].includes(method.toUpperCase())) return true;
  if ((pathname === '/api/agents/runs' || /^\/api\/agents\/runs\/[^/]+$/.test(pathname))
      && ['GET', 'HEAD'].includes(method.toUpperCase())) return true;
  if (pathname === '/api/workflows' || pathname === '/api/workflows/templates' || pathname === '/api/workflow-runs' || pathname === '/api/workflow-approvals/pending') {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (pathname === '/api/workflows/validate' || /^\/api\/workflows\/[^/]+\/(?:drafts|rollback|runs)$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/workflows\/[^/]+\/versions$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/workflows\/[^/]+\/versions\/[^/]+$/.test(pathname)) {
    return ['GET', 'HEAD', 'PUT'].includes(method.toUpperCase());
  }
  if (/^\/api\/workflows\/[^/]+\/versions\/[^/]+\/(?:validate|publish|deprecate|archive)$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/workflows\/[^/]+\/versions\/[^/]+\/bundle$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (pathname === '/api/workflows/bundles/inspect' || pathname === '/api/workflows/bundles/import') {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/workflows\/[^/]+\/fleet-readiness$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/workflows\/[^/]+\/sync-tools$/.test(pathname) || pathname === '/api/workflows/tools/pull') {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/workflow-runs\/[^/]+$/.test(pathname) && method.toUpperCase() === 'DELETE') {
    return true;
  }
  if (/^\/api\/workflow-runs\/[^/]+(?:\/(?:events|artifacts|blackboard|collaboration))?$/.test(pathname)
      || /^\/api\/workflow-runs\/[^/]+\/stages\/[^/]+\/approval-context$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/workflow-runs\/[^/]+\/blackboard$/.test(pathname)) {
    return method.toUpperCase() === 'PATCH';
  }
  if (/^\/api\/workflow-runs\/[^/]+\/(?:wait|resume|cancel)$/.test(pathname)
      || /^\/api\/workflow-runs\/[^/]+\/stages\/[^/]+\/approve$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/workflow-artifacts\/[^/]+\/lineage$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (pathname === '/api/sessions') {
    return ['GET', 'HEAD', 'POST'].includes(method.toUpperCase());
  }
  if (/^\/api\/sessions\/[^/]+$/.test(pathname)) {
    return ['GET', 'HEAD', 'PATCH', 'DELETE'].includes(method.toUpperCase());
  }
  if (/^\/api\/sessions\/[^/]+\/(?:timeline|deletion-preview)$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/sessions\/[^/]+\/(?:dispatch|promote)$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (pathname === '/api/schedules') {
    return ['GET', 'HEAD', 'POST'].includes(method.toUpperCase());
  }
  if (pathname === '/api/schedules/validate-cron' || pathname === '/api/schedules/events') {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/schedules\/[^/]+$/.test(pathname)) {
    return ['GET', 'HEAD', 'PATCH', 'PUT', 'DELETE'].includes(method.toUpperCase());
  }
  if (/^\/api\/schedules\/[^/]+\/runs$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/schedules\/[^/]+\/(?:trigger|reset-circuit)$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (pathname === '/api/agent-memory') {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/agent-memory\/[^/]+$/.test(pathname)) {
    return ['GET', 'HEAD', 'DELETE'].includes(method.toUpperCase());
  }
  if (/^\/api\/agent-memory\/[^/]+\/search$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/agent-memory\/[^/]+\/rules$/.test(pathname) || /^\/api\/agent-memory\/[^/]+\/rules\/[^/]+\/confirm$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/agent-memory\/[^/]+\/[^/]+$/.test(pathname)) {
    return ['GET', 'HEAD', 'PUT', 'DELETE'].includes(method.toUpperCase());
  }
  if (pathname === '/api/teams') {
    return ['GET', 'HEAD', 'POST'].includes(method.toUpperCase());
  }
  if (/^\/api\/teams\/[^/]+$/.test(pathname)) {
    return ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase());
  }
  if (/^\/api\/teams\/[^/]+\/run$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (pathname === '/api/team-runs') {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (
    pathname === '/api/team-runs/arena' ||
    pathname === '/api/team-runs/interrogate' ||
    /^\/api\/team-runs\/[^/]+\/pick-winner$/.test(pathname)
  ) {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/team-runs\/[^/]+$/.test(pathname)) {
    return ['GET', 'HEAD', 'PATCH', 'DELETE'].includes(method.toUpperCase());
  }
  if (/^\/api\/projects\/[^/]+\/verification$/.test(pathname)) {
    return ['GET', 'HEAD', 'PUT'].includes(method.toUpperCase());
  }
  if (/^\/api\/projects\/[^/]+\/extensions$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/projects\/[^/]+\/verification\/scaffold$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (pathname === '/api/agent-chat/threads') {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (
    pathname === '/api/agent-chat/send' ||
    pathname === '/api/agent-chat/workflow-runs' ||
    pathname === '/api/agent-chat/group/send'
  ) {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/agent-chat\/threads\/[^/]+$/.test(pathname)) {
    return ['GET', 'HEAD', 'PATCH', 'DELETE'].includes(method.toUpperCase());
  }
  if (/^\/api\/agent-chat\/threads\/[^/]+\/group$/.test(pathname)) {
    return ['GET', 'HEAD', 'PUT'].includes(method.toUpperCase());
  }
  if (/^\/api\/agent-chat\/threads\/[^/]+\/group\/steer$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/agent-chat\/threads\/[^/]+\/distill-workflow$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/agent-chat\/threads\/[^/]+\/analytics$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/agent-chat\/threads\/[^/]+\/context-stats$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/agent-chat\/threads\/[^/]+\/(?:compact|fork)$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/tasks\/[^/]+\/timeline$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (pathname === '/api/evals/suites') {
    return ['GET', 'HEAD', 'POST'].includes(method.toUpperCase());
  }
  if (/^\/api\/evals\/suites\/[^/]+\/(?:capture-thread|run)$/.test(pathname) || pathname === '/api/evals/compare') {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/evals\/suites\/[^/]+\/runs$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/agent-chat\/threads\/[^/]+\/artifact-file$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (pathname === '/api/federation/agent-directory') {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/agent-chat\/threads\/[^/]+\/subagent-grants$/.test(pathname)) {
    return ['GET', 'HEAD', 'DELETE'].includes(method.toUpperCase());
  }
  if (/^\/api\/agent-chat\/threads\/[^/]+\/deletion-preview$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/agent-chat\/threads\/[^/]+\/cancel-tasks$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (/^\/api\/agent-chat\/group\/turns\/[^/]+\/status$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/agent-chat\/group\/turns\/[^/]+\/cancel$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  if (pathname === '/api/agent-chat/subagent-proposals' || /^\/api\/agent-chat\/subagent-proposals\/[^/]+$/.test(pathname)) {
    return ['GET', 'HEAD'].includes(method.toUpperCase());
  }
  if (/^\/api\/agent-chat\/subagent-proposals\/[^/]+\/decision$/.test(pathname)) {
    return method.toUpperCase() === 'POST';
  }
  return TENANT_SCOPED_API_PATHS.some((pattern) => pattern.test(pathname));
}

export interface DashboardAuthOptions {
  dispatcher: KestrelDockDispatcher;
  authStore: GatewayAuthStore;
  allowRemote: boolean;
}

export class DashboardAuthManager {
  private readonly dispatcher: KestrelDockDispatcher;
  private readonly authStore: GatewayAuthStore;
  private readonly allowRemote: boolean;
  private readonly dashboardSessions = new Map<string, DashboardBrowserSession>();

  constructor(options: DashboardAuthOptions) {
    this.dispatcher = options.dispatcher;
    this.authStore = options.authStore;
    this.allowRemote = options.allowRemote;
  }

  public clearSessions(): void {
    this.dashboardSessions.clear();
  }

  public async handleAuthRoute(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
  ): Promise<boolean> {
    if (method === 'GET' && pathname === '/auth/session') {
      this.handleDashboardSessionStatus(req, res);
      return true;
    }
    if (method === 'POST' && pathname === '/auth/login') {
      await this.handleDashboardLogin(req, res);
      return true;
    }
    if (method === 'POST' && pathname === '/auth/session/end') {
      this.handleDashboardSessionEnd(req, res);
      return true;
    }
    return false;
  }

  public authorizeApiRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
  ): WebApiPrincipal | null {
    // Loopback-only Dashboard remains a trusted local management surface. With
    // remote access enabled, REST calls require either a Gateway bearer credential
    // or an opaque browser session; both are revalidated against GatewayAuthStore.
    if (!this.allowRemote) {
      return { clientId: 'local', platformWide: true, readOnly: false };
    }

    const authorization = req.headers.authorization;
    let token = '';
    let sessionId: string | null = null;
    if (typeof authorization === 'string') {
      const match = authorization.match(/^Bearer\s+([^\s]+)$/i);
      if (!match || match[1]!.length > 4096) {
        res.setHeader('WWW-Authenticate', 'Bearer realm=\"kestreldock\"');
        sendJson(res, 401, { error: { code: 'authentication_required', message: 'A valid Gateway Bearer credential is required.' } });
        return null;
      }
      token = match[1]!;
    } else {
      sessionId = readCookie(req, DASHBOARD_SESSION_COOKIE);
      const session = sessionId ? this.dashboardSessions.get(sessionId) : undefined;
      if (!session || session.expiresAt <= Date.now()) {
        if (sessionId) {
          this.dashboardSessions.delete(sessionId);
          res.setHeader('Set-Cookie', dashboardSessionCookie(req, '', 0));
        }
        res.setHeader('WWW-Authenticate', 'Bearer realm=\"kestreldock\"');
        sendJson(res, 401, { error: { code: 'authentication_required', message: 'A valid Gateway Bearer credential or Dashboard session is required.' } });
        return null;
      }
      const fetchSite = req.headers['sec-fetch-site'];
      const unsafeMethod = !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
      if (fetchSite === 'cross-site' || (unsafeMethod && !isSameOriginRequest(req))) {
        sendJson(res, 403, { error: { code: 'cross_site_request_rejected', message: 'Cross-site requests are not allowed for Dashboard sessions.' } });
        return null;
      }
      token = session.token;
    }

    let verified: ReturnType<GatewayAuthStore['verifyBearerToken']>;
    try {
      verified = this.authStore.verifyBearerToken(token);
    } catch {
      sendJson(res, 503, { error: { code: 'authentication_unavailable', message: 'Gateway authentication is unavailable.' } });
      return null;
    }
    if (!verified.valid) {
      if (sessionId) {
        this.dashboardSessions.delete(sessionId);
        res.setHeader('Set-Cookie', dashboardSessionCookie(req, '', 0));
      }
      res.setHeader('WWW-Authenticate', 'Bearer realm=\"kestreldock\", error=\"invalid_token\"');
      sendJson(res, 401, { error: { code: 'invalid_bearer_token', message: 'The Gateway credential is invalid or expired.' } });
      return null;
    }
    const platformWide = verified.tenantId === null
      && (verified.platformOperator || verified.clientId === 'master' || verified.clientId === 'explicit');
    const tenantId = platformWide
      ? undefined
      : (verified.tenantId ?? this.authStore.getTenantIdForClient(verified.clientId) ?? undefined);
    if (!platformWide && !tenantId) {
      const enforceTenantIsolation =
        this.authStore.getTenancyMode() === 'multi_tenant' ||
        Boolean(this.dispatcher.config.security.enforceTenantIsolation);
      if (!enforceTenantIsolation) {
        return { clientId: verified.clientId, tenantId: undefined, platformWide: true, readOnly: verified.readOnly };
      }
      sendJson(res, 401, { error: { code: 'tenant_scope_unavailable', message: 'The authenticated principal has no valid Tenant scope.' } });
      return null;
    }

    if (verified.readOnly && !['GET', 'HEAD'].includes(method.toUpperCase())) {
      sendJson(res, 403, { error: { code: 'read_only_token', message: 'This Gateway token is read-only.' } });
      return null;
    }

    if (!platformWide && !isTenantScopedApiPath(method, pathname)) {
      sendJson(res, 403, { error: { code: 'platform_operator_required', message: 'This REST resource is platform-scoped and requires a platform operator principal.' } });
      return null;
    }

    return { clientId: verified.clientId, tenantId, platformWide, readOnly: verified.readOnly };
  }

  private getDashboardSession(req: IncomingMessage): { sessionId: string; session: DashboardBrowserSession } | null {
    const sessionId = readCookie(req, DASHBOARD_SESSION_COOKIE);
    if (!sessionId) return null;
    const session = this.dashboardSessions.get(sessionId);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      this.dashboardSessions.delete(sessionId);
      return null;
    }
    return { sessionId, session };
  }

  public async handleDashboardLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (!this.allowRemote) {
      sendJson(res, 409, { error: { code: 'dashboard_auth_not_required', message: 'This Dashboard is operating in local-only mode.' } });
      return;
    }
    if (!isSameOriginRequest(req)) {
      sendJson(res, 403, { error: { code: 'cross_site_request_rejected', message: 'Dashboard sign-in must be submitted from the same origin.' } });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { error: { code: 'invalid_login_request', message: 'A valid JSON request with a Gateway token is required.' } });
      return;
    }
    const token = typeof body['token'] === 'string' ? body['token'].trim() : '';
    if (!token || token.length > 4096) {
      sendJson(res, 400, { error: { code: 'invalid_login_request', message: 'A Gateway token is required.' } });
      return;
    }

    let verified: ReturnType<GatewayAuthStore['verifyBearerToken']>;
    try {
      verified = this.authStore.verifyBearerToken(token);
    } catch {
      sendJson(res, 503, { error: { code: 'authentication_unavailable', message: 'Gateway authentication is unavailable.' } });
      return;
    }
    if (!verified.valid) {
      sendJson(res, 401, { error: { code: 'invalid_bearer_token', message: 'The Gateway credential is invalid or expired.' } });
      return;
    }

    const now = Date.now();
    for (const [id, session] of this.dashboardSessions) {
      if (session.expiresAt <= now) this.dashboardSessions.delete(id);
    }
    if (this.dashboardSessions.size >= DASHBOARD_SESSION_MAX_COUNT) {
      sendJson(res, 503, { error: { code: 'dashboard_session_capacity', message: 'Dashboard session capacity is temporarily full.' } });
      return;
    }

    const sessionId = randomBytes(32).toString('base64url');
    const expiresAt = now + DASHBOARD_SESSION_TTL_MS;
    this.dashboardSessions.set(sessionId, { token, expiresAt });
    res.setHeader('Set-Cookie', dashboardSessionCookie(req, sessionId, DASHBOARD_SESSION_TTL_MS / 1000));
    sendJson(res, 200, {
      authenticated: true,
      mode: 'remote',
      clientId: verified.clientId,
      tenantId: verified.tenantId,
      readOnly: verified.readOnly,
      expiresAt: new Date(expiresAt).toISOString(),
    });
  }

  public handleDashboardSessionStatus(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader('Cache-Control', 'no-store');
    if (!this.allowRemote) {
      sendJson(res, 200, { authenticated: true, mode: 'local', clientId: 'local', readOnly: false });
      return;
    }
    const found = this.getDashboardSession(req);
    if (!found) {
      sendJson(res, 200, { authenticated: false, mode: 'remote' });
      return;
    }

    let verified: ReturnType<GatewayAuthStore['verifyBearerToken']>;
    try {
      verified = this.authStore.verifyBearerToken(found.session.token);
    } catch {
      sendJson(res, 503, { error: { code: 'authentication_unavailable', message: 'Gateway authentication is unavailable.' } });
      return;
    }
    if (!verified.valid) {
      this.dashboardSessions.delete(found.sessionId);
      res.setHeader('Set-Cookie', dashboardSessionCookie(req, '', 0));
      sendJson(res, 200, { authenticated: false, mode: 'remote' });
      return;
    }
    sendJson(res, 200, {
      authenticated: true,
      mode: 'remote',
      clientId: verified.clientId,
      tenantId: verified.tenantId,
      readOnly: verified.readOnly,
      expiresAt: new Date(found.session.expiresAt).toISOString(),
    });
  }

  public handleDashboardSessionEnd(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginRequest(req)) {
      sendJson(res, 403, { error: { code: 'cross_site_request_rejected', message: 'Dashboard session changes must be submitted from the same origin.' } });
      return;
    }
    const sessionId = readCookie(req, DASHBOARD_SESSION_COOKIE);
    if (sessionId) this.dashboardSessions.delete(sessionId);
    res.setHeader('Set-Cookie', dashboardSessionCookie(req, '', 0));
    sendJson(res, 200, { authenticated: !this.allowRemote, mode: this.allowRemote ? 'remote' : 'local' });
  }

  /** Resolve a task only when the authenticated principal owns its persisted Tenant scope. */
  public getAuthorizedTask(
    runId: string,
    principal: WebApiPrincipal | null,
  ): ReturnType<KestrelDockDispatcher['getTask']> {
    const task = this.dispatcher.getTask(runId);
    if (!task) return null;
    if (principal && !principal.platformWide &&
        (!principal.tenantId || task.audit_context?.tenantId !== principal.tenantId)) {
      return null;
    }
    return task;
  }
}
