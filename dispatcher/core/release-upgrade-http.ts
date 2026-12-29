import type { UpgradeJobStatus, UpgradePlanPreview } from './release-updater.js';
import { loadOpsHubConfig, resolveOpsHubToken } from './ops-hub-config.js';

export interface ReleaseUpgradeApiDispatcher {
  previewReleaseUpgrade(options: {
    scope?: 'nodes' | 'hub' | 'all';
    targetTag?: string;
    force?: boolean;
    targetNodes?: string[];
    forceRefresh?: boolean;
  }): Promise<UpgradePlanPreview>;
  startReleaseUpgrade(options: {
    scope?: 'nodes' | 'hub' | 'all';
    targetTag?: string;
    targetNodes?: string[];
    force?: boolean;
    confirm?: boolean;
    restartHubServices?: boolean;
    continueOnNodeFailure?: boolean;
  }): Promise<UpgradeJobStatus>;
  getReleaseUpgradeStatus(): UpgradeJobStatus;
  getReleaseUpgradeJob(jobId: string): UpgradeJobStatus | null;
  listReleaseUpgradeJobs(limit?: number): UpgradeJobStatus[];
  cancelReleaseUpgrade(): { cancelled: boolean; reason: string | null; job: UpgradeJobStatus };
  isHubControlNode(): boolean;
}

export const UPGRADE_PROXY_PATHS = new Set([
  '/api/system/upgrade',
  '/api/system/upgrade/status',
  '/api/system/upgrade/jobs',
  '/api/system/upgrade/cancel',
]);

const FORWARDED_BODY_KEYS = [
  'scope',
  'target_tag',
  'target_nodes',
  'force',
  'dry_run',
  'confirm',
  'restart_hub_services',
  'continue_on_node_failure',
] as const;

export function isUpgradeHttpPath(pathname: string): boolean {
  return UPGRADE_PROXY_PATHS.has(pathname);
}

function pickForwardedBody(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of FORWARDED_BODY_KEYS) {
    if (key in body) out[key] = body[key];
  }
  return out;
}

export async function executeReleaseUpgradeApiRequest(
  dispatcher: ReleaseUpgradeApiDispatcher,
  method: string,
  url: URL,
  body: Record<string, unknown> = {},
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const { pathname } = url;
  try {
    if (pathname === '/api/system/upgrade/status' && method === 'GET') {
      const jobId = url.searchParams.get('job_id')?.trim();
      if (jobId) {
        return { statusCode: 200, body: { job: dispatcher.getReleaseUpgradeJob(jobId) } };
      }
      return { statusCode: 200, body: { job: dispatcher.getReleaseUpgradeStatus(), is_hub_node: dispatcher.isHubControlNode() } };
    }
    if (pathname === '/api/system/upgrade/jobs' && method === 'GET') {
      const rawLimit = Number(url.searchParams.get('limit') ?? '20');
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 100)) : 20;
      return { statusCode: 200, body: { jobs: dispatcher.listReleaseUpgradeJobs(limit), is_hub_node: dispatcher.isHubControlNode() } };
    }
    if (pathname === '/api/system/upgrade/cancel' && method === 'POST') {
      return { statusCode: 200, body: { ...dispatcher.cancelReleaseUpgrade() } };
    }
    if (pathname === '/api/system/upgrade' && method === 'POST') {
      const rawScope = body['scope'];
      const scope: 'nodes' | 'hub' | 'all' = rawScope === 'nodes' || rawScope === 'hub' || rawScope === 'all' ? rawScope : 'all';
      const targetTag = typeof body['target_tag'] === 'string' && body['target_tag'].trim() ? body['target_tag'].trim() : undefined;
      const targetNodes = Array.isArray(body['target_nodes'])
        ? body['target_nodes'].map((x) => String(x).trim()).filter(Boolean)
        : undefined;
      const force = body['force'] === true;
      if (body['dry_run'] === true) {
        const plan = await dispatcher.previewReleaseUpgrade({ scope, targetTag, targetNodes, force, forceRefresh: true });
        return { statusCode: 200, body: { dry_run: true, plan } };
      }
      try {
        const job = await dispatcher.startReleaseUpgrade({
          scope,
          targetTag,
          targetNodes,
          force,
          confirm: body['confirm'] === true,
          restartHubServices: body['restart_hub_services'] !== false,
          continueOnNodeFailure: body['continue_on_node_failure'] === true,
        });
        return { statusCode: 202, body: { dry_run: false, job } };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = msg.includes('already running') ? 409 : 400;
        return { statusCode: code, body: { error: { code: code === 409 ? 'upgrade_in_progress' : 'upgrade_rejected', message: msg } } };
      }
    }
    return { statusCode: 405, body: { error: { code: 'method_not_allowed', message: `Unsupported method ${method} for ${pathname}` } } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { statusCode: 400, body: { error: { code: 'upgrade_request_failed', message: msg.slice(0, 400) } } };
  }
}

async function proxyUpgradeToHub(
  hubUrl: string,
  token: string,
  method: string,
  url: URL,
  pathname: string,
  body: Record<string, unknown>,
  fetchImpl: typeof globalThis.fetch,
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const base = new URL(hubUrl);
  if ((base.protocol !== 'http:' && base.protocol !== 'https:') || base.username || base.password) {
    return {
      statusCode: 502,
      body: { error: { code: 'hub_proxy_invalid_origin', message: 'ops-hub.yaml hub_url is invalid or contains embedded credentials' }, upgrade_mode: 'hub_proxy' },
    };
  }
  const origin = base.origin;
  const prefix = base.pathname.replace(/\/+$/, '');
  const target = new URL(`${origin}${prefix}${pathname}${url.search}`);
  if (target.origin !== origin) {
    return { statusCode: 502, body: { error: { code: 'hub_proxy_invalid_origin', message: 'Target origin mismatch' }, upgrade_mode: 'hub_proxy' } };
  }

  const payload =
    method === 'POST'
      ? JSON.stringify(pathname === '/api/system/upgrade' ? pickForwardedBody(body) : {})
      : undefined;
  try {
    const res = await fetchImpl(target.toString(), {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(payload !== undefined ? { body: payload } : {}),
      signal: AbortSignal.timeout(method === 'GET' ? 15_000 : 90_000),
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      return {
        statusCode: 502,
        body: {
          error: { code: 'hub_proxy_redirect_blocked', message: `Hub upgrade API returned unexpected redirect HTTP ${res.status}` },
          upgrade_mode: 'hub_proxy',
          proxy_hub_url: origin,
        },
      };
    }
    const text = await res.text();
    let parsed: unknown = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { error: { code: 'hub_proxy_invalid_json', message: text.slice(0, 300) || `HTTP ${res.status}` } };
    }
    const obj: Record<string, unknown> =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { data: parsed };
    return {
      statusCode: res.status,
      body: { ...obj, upgrade_mode: 'hub_proxy', proxy_hub_url: origin },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      statusCode: 502,
      body: {
        error: {
          code: 'hub_proxy_unreachable',
          message: `转发升级请求到 Hub 失败（${origin}）：${msg.slice(0, 240)}。请确认 Hub 服务在线且本机 ops-hub.yaml 配置正确。`,
        },
        upgrade_mode: 'hub_proxy',
        proxy_hub_url: origin,
      },
    };
  }
}

export async function handleSystemUpgradeEndpoint(
  dispatcher: ReleaseUpgradeApiDispatcher,
  userDataDir: string,
  method: string,
  url: URL,
  pathname: string,
  body: Record<string, unknown> = {},
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  if (dispatcher.isHubControlNode()) {
    const result = await executeReleaseUpgradeApiRequest(dispatcher, method, url, body);
    return { statusCode: result.statusCode, body: { ...result.body, upgrade_mode: 'local_hub' } };
  }

  let hubCfg = null;
  try {
    hubCfg = loadOpsHubConfig(userDataDir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      statusCode: 502,
      body: { error: { code: 'hub_proxy_config_error', message: `ops-hub.yaml 读取失败：${msg}` }, upgrade_mode: 'hub_proxy' },
    };
  }

  if (hubCfg) {
    let token = '';
    try {
      token = resolveOpsHubToken(hubCfg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        statusCode: 502,
        body: { error: { code: 'hub_proxy_token_error', message: `无法解析 Hub 连接凭据：${msg}` }, upgrade_mode: 'hub_proxy' },
      };
    }
    return proxyUpgradeToHub(hubCfg.hub_url, token, method, url, pathname, body, fetchImpl);
  }

  const result = await executeReleaseUpgradeApiRequest(dispatcher, method, url, body);
  return { statusCode: result.statusCode, body: { ...result.body, upgrade_mode: 'local_non_hub' } };
}
