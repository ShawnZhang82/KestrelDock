import path from 'node:path';
import { loadOpsAutonomyConfig, saveOpsAutonomyConfig } from '../../core/ops-autonomy-config.js';
import {
  assertSafeOpsHubUrl,
  loadOpsHubConfig,
  resolveOpsHubToken,
  saveOpsHubConnection,
  type OpsHubConfig,
} from '../../core/ops-hub-config.js';
import { OpsHubClient } from '../../core/ops-hub-client.js';
import { OPS_ACTION_KINDS } from '../../core/ops-types.js';
import { redactSensitiveText } from '../../core/secret-hygiene.js';
import { readJsonBody, sendJson, type WebRouteContext } from '../http.js';

function safeErrorMessage(err: unknown, maxLength: number): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSensitiveText(raw || 'unknown error').slice(0, maxLength);
}

function tryLoadOpsHubConfig(userDataDir: string): OpsHubConfig | null {
  try {
    return loadOpsHubConfig(userDataDir);
  } catch {
    return null;
  }
}

function hasResolvableHubToken(hubCfg: OpsHubConfig | null): boolean {
  if (!hubCfg) return false;
  try {
    resolveOpsHubToken(hubCfg);
    return true;
  } catch {
    return false;
  }
}

function hubConnectionSafeView(hubCfg: OpsHubConfig | null): Record<string, unknown> {
  return {
    configured: Boolean(hubCfg),
    hub_url: hubCfg?.hub_url ?? null,
    hub_node_id: hubCfg?.hub_node_id ?? null,
    token_env: hubCfg?.token_env ?? null,
    has_token: hasResolvableHubToken(hubCfg),
  };
}

export async function handleOpsAutonomyRoutes(ctx: WebRouteContext): Promise<boolean> {
  const { req, res, method, url, pathname, dispatcher } = ctx;
  const userDataDir = path.resolve(dispatcher.config.paths.userDataDir);

  if (method === 'GET' && pathname === '/api/ops/autonomy') {
    const autonomyFilePath = path.join(userDataDir, 'ops-autonomy.yaml');
    let loaded: ReturnType<typeof loadOpsAutonomyConfig>;
    try {
      loaded = loadOpsAutonomyConfig(autonomyFilePath);
    } catch (err) {
      sendJson(res, 500, {
        error: { code: 'ops_autonomy_unavailable', message: safeErrorMessage(err, 300) },
      });
      return true;
    }
    const circuits: Record<string, { open_until: string | null; consecutive_failures: number }> = {};
    for (const kind of OPS_ACTION_KINDS) {
      const row = dispatcher.stateStore.opsGetCircuit(kind);
      circuits[kind] = row
        ? { open_until: row.openUntil, consecutive_failures: row.consecutiveFailures }
        : { open_until: null, consecutive_failures: 0 };
    }
    const hubCfg = tryLoadOpsHubConfig(userDataDir);
    sendJson(res, 200, {
      config: loaded.config,
      source: loaded.source,
      circuits,
      hub_configured: Boolean(hubCfg),
      hub_node_id: hubCfg?.hub_node_id ?? null,
    });
    return true;
  }

  if (method === 'PUT' && pathname === '/api/ops/autonomy') {
    const autonomyFilePath = path.join(userDataDir, 'ops-autonomy.yaml');
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, {
        error: { code: 'invalid_ops_autonomy', message: 'Request body must be a JSON object' },
      });
      return true;
    }
    try {
      const saved = saveOpsAutonomyConfig(autonomyFilePath, body);
      sendJson(res, 200, { config: saved, saved: true });
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'invalid_ops_autonomy', message: safeErrorMessage(err, 500) },
      });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/ops/autonomy/ledger') {
    const rawLimit = url.searchParams.get('limit');
    let limit = 50;
    if (rawLimit !== null) {
      const parsed = Number(rawLimit);
      if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
        sendJson(res, 400, { error: { code: 'invalid_limit', message: 'limit must be an integer between 1 and 100' } });
        return true;
      }
      limit = parsed;
    }
    const rawActionKind = url.searchParams.get('action_kind');
    let actionKind: string | undefined;
    if (rawActionKind !== null && rawActionKind !== '') {
      if (!(OPS_ACTION_KINDS as readonly string[]).includes(rawActionKind)) {
        sendJson(res, 400, { error: { code: 'invalid_action_kind', message: `Unknown action_kind: ${rawActionKind}` } });
        return true;
      }
      actionKind = rawActionKind;
    }
    const rows = dispatcher.stateStore.opsListRecentLedger(limit, actionKind);
    sendJson(res, 200, {
      items: rows.map((r) => ({
        ledger_id: r.ledgerId,
        action_kind: r.actionKind,
        target_node_id: r.targetNodeId,
        decision: r.decision,
        status: r.status,
        reasons: r.reasons,
        initiator: r.initiator,
        actor: r.actor,
        created_at: r.createdAt,
        started_at: r.startedAt,
        finished_at: r.finishedAt,
        verification_verified: r.verification && r.verification['verified'] === true ? true : null,
      })),
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/ops/hub-connection') {
    sendJson(res, 200, hubConnectionSafeView(tryLoadOpsHubConfig(userDataDir)));
    return true;
  }

  if (method === 'PUT' && pathname === '/api/ops/hub-connection') {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, {
        error: { code: 'invalid_hub_connection', message: 'Request body must be a JSON object' },
      });
      return true;
    }
    const hubUrl = typeof body['hub_url'] === 'string' ? body['hub_url'].trim() : '';
    if (!hubUrl) {
      sendJson(res, 400, {
        error: { code: 'invalid_hub_connection', message: 'hub_url is required and must be a non-empty string' },
      });
      return true;
    }
    const token = typeof body['token'] === 'string' && body['token'].trim() ? body['token'].trim() : undefined;
    try {
      const saved = saveOpsHubConnection(userDataDir, {
        hub_url: hubUrl,
        ...(typeof body['hub_node_id'] === 'string' && body['hub_node_id'].trim()
          ? { hub_node_id: body['hub_node_id'].trim() }
          : {}),
        ...(typeof body['token_env'] === 'string' && body['token_env'].trim()
          ? { token_env: body['token_env'].trim() }
          : {}),
        ...(token ? { token } : {}),
      });
      sendJson(res, 200, { saved: true, ...hubConnectionSafeView(saved) });
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'invalid_hub_connection', message: safeErrorMessage(err, 300) },
      });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/ops/hub-connection/test') {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, {
        error: { code: 'invalid_hub_url', message: 'Request body must be a JSON object' },
      });
      return true;
    }
    const savedCfg = tryLoadOpsHubConfig(userDataDir);
    const draftUrl =
      typeof body['hub_url'] === 'string' && body['hub_url'].trim()
        ? body['hub_url'].trim()
        : (savedCfg?.hub_url ?? '');
    if (!draftUrl) {
      sendJson(res, 400, {
        error: { code: 'invalid_hub_url', message: 'hub_url is required and must be a non-empty string' },
      });
      return true;
    }
    let draftParsed: URL;
    try {
      draftParsed = assertSafeOpsHubUrl(draftUrl);
    } catch (err) {
      sendJson(res, 400, {
        error: {
          code: 'invalid_hub_url',
          message: safeErrorMessage(err, 200) || `hub_url is not a safe URL: ${draftUrl.slice(0, 120)}`,
        },
      });
      return true;
    }
    const bodyToken = typeof body['token'] === 'string' && body['token'].trim() ? body['token'].trim() : undefined;
    let token = bodyToken;
    if (!token && savedCfg) {
      let savedOrigin: string | null = null;
      try {
        savedOrigin = new URL(savedCfg.hub_url).origin;
      } catch {
        savedOrigin = null;
      }
      if (!savedOrigin || draftParsed.origin !== savedOrigin) {
        sendJson(res, 400, {
          error: {
            code: 'hub_token_required',
            message: 'Testing a different Hub origin requires explicitly providing a token for that Hub',
          },
        });
        return true;
      }
      try {
        token = resolveOpsHubToken(savedCfg);
      } catch {
        token = undefined;
      }
    }
    try {
      const client = new OpsHubClient({ hubUrl: draftUrl, token: token ?? '', timeoutMs: 20000 });
      try {
        const snapshot = await client.callToolJson<Record<string, unknown>>(
          'ops_fleet_snapshot',
          { refresh: false },
          { timeoutMs: 20000 },
        );
        const nodes = Array.isArray(snapshot['nodes']) ? snapshot['nodes'] : [];
        sendJson(res, 200, {
          ok: true,
          hub_node_id:
            typeof snapshot['hub_node_id'] === 'string'
              ? snapshot['hub_node_id']
              : (savedCfg?.hub_node_id ?? null),
          node_count: nodes.length,
        });
      } finally {
        await client.close().catch(() => {});
      }
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      if (code === 'hub_ops_tools_unavailable') {
        sendJson(res, 200, {
          ok: false,
          code: 'hub_ops_tools_unavailable',
          message: 'Hub 版本尚未提供运维查询接口，请先升级 Hub',
        });
        return true;
      }
      sendJson(res, 200, {
        ok: false,
        code: typeof code === 'string' ? code : 'hub_test_failed',
        message: safeErrorMessage(err, 300),
      });
    }
    return true;
  }

  return false;
}
