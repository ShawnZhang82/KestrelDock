import { KESTRELDOCK_VERSION } from '../../core/version.js';
import {
  detectOnboardingState,
  enableKeylessWebSearch,
  runOnboardingQuickSetup,
  type QuickSetupInput,
} from '../../core/onboarding-service.js';
import { handleSystemUpgradeEndpoint, isUpgradeHttpPath } from '../../core/release-upgrade-http.js';
import { readJsonBody, sendJson, type WebRouteContext } from '../http.js';

export async function handleSystemFleetRoutes(ctx: WebRouteContext): Promise<boolean> {
  const { req, res, method, url, pathname, dispatcher } = ctx;

  if (method === 'GET' && pathname === '/api/status') {
    const status = await dispatcher.getStatus();
    sendJson(res, 200, { version: KESTRELDOCK_VERSION, ...status });
    return true;
  }

  if (method === 'GET' && pathname === '/api/onboarding/status') {
    const scanLocal = url.searchParams.get('scan_local') !== '0';
    const probeConfigured = url.searchParams.get('probe') !== '0';
    const onboarding = await detectOnboardingState(dispatcher, {
      scanLocalRuntimes: scanLocal,
      probeConfiguredBackends: probeConfigured,
    });
    sendJson(res, 200, onboarding);
    return true;
  }

  if (method === 'POST' && pathname === '/api/onboarding/quick-setup') {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, {
        ok: false,
        errorCategory: 'invalid_input',
        error: 'Invalid or oversized JSON request body',
      });
      return true;
    }
    const result = await runOnboardingQuickSetup(dispatcher, body as QuickSetupInput);
    sendJson(res, result.ok ? 200 : 400, result);
    return true;
  }

  if (method === 'POST' && pathname === '/api/onboarding/enable-web-search') {
    try {
      const result = await enableKeylessWebSearch(dispatcher);
      sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/hygiene') {
    const maxAgeMinRaw = url.searchParams.get('max_age_minutes');
    const maxAgeMs =
      maxAgeMinRaw !== null && Number.isFinite(Number(maxAgeMinRaw)) && Number(maxAgeMinRaw) >= 0
        ? Math.round(Number(maxAgeMinRaw) * 60_000)
        : undefined;
    const report = await dispatcher.runRuntimeHygiene({ dryRun: true, maxAgeMs });
    sendJson(res, 200, {
      hygiene: report,
      process_memory: (await dispatcher.getStatus({ recordObservations: false })).process_memory,
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/fleet/context') {
    const nodeId = url.searchParams.get('node_id') ?? 'all';
    const forceRefresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    const context = await dispatcher.getHubFleetContext({ nodeId, forceRefresh });
    if (!context) {
      sendJson(res, 404, { error: { code: 'unknown_node', message: `Unknown fleet node: ${nodeId}` } });
      return true;
    }
    sendJson(res, 200, context);
    return true;
  }

  if (method === 'GET' && pathname === '/api/fleet/verify') {
    const forceRefresh = url.searchParams.get('refresh') !== '0';
    const report = await dispatcher.verifyFleetHealth({ forceRefresh });
    sendJson(res, 200, report);
    return true;
  }

  if (method === 'GET' && pathname === '/api/fleet/sync/plan') {
    const ref = url.searchParams.get('ref') || 'HEAD';
    const includeDev = url.searchParams.get('include_dev') === '1' || url.searchParams.get('include_dev') === 'true';
    const plan = dispatcher.planFleetSync({ ref, includeDev });
    sendJson(res, 200, { mode: 'dry_run', plan });
    return true;
  }

  if (method === 'GET' && pathname === '/api/system/release/check') {
    const forceRefresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    const release = await dispatcher.checkLatestRelease({ forceRefresh });
    sendJson(res, 200, { release });
    return true;
  }

  if (isUpgradeHttpPath(pathname)) {
    const body = method === 'POST' && pathname === '/api/system/upgrade' ? await readJsonBody(req) : {};
    const result = await handleSystemUpgradeEndpoint(
      dispatcher,
      dispatcher.config?.paths?.userDataDir || '',
      method,
      url,
      pathname,
      body as Record<string, unknown>,
    );
    sendJson(res, result.statusCode, result.body);
    return true;
  }

  if (method === 'GET' && pathname === '/api/capabilities/snapshot') {
    const rawNodeId = url.searchParams.get('node_id');
    if (rawNodeId !== null && (!rawNodeId.trim() || rawNodeId.length > 128)) {
      sendJson(res, 400, { error: { code: 'invalid_capability_query', message: 'Invalid node_id' } });
      return true;
    }
    try {
      sendJson(res, 200, await dispatcher.queryNodeCapabilitySnapshot(rawNodeId ?? undefined));
    } catch {
      sendJson(res, 503, { error: { code: 'capability_snapshot_unavailable', message: 'Capability snapshot is unavailable' } });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/capabilities/match') {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { error: { code: 'invalid_capability_match', message: 'Invalid or oversized JSON request body' } });
      return true;
    }
    const allowedKeys = new Set(['requirement_set', 'limit']);
    if (Object.keys(body).some((key) => !allowedKeys.has(key))
      || !body['requirement_set'] || typeof body['requirement_set'] !== 'object' || Array.isArray(body['requirement_set'])) {
      sendJson(res, 400, { error: { code: 'invalid_capability_match', message: 'requirement_set is required and extra fields are not allowed' } });
      return true;
    }
    const limit = body['limit'] === undefined ? 25 : body['limit'];
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 25) {
      sendJson(res, 400, { error: { code: 'invalid_capability_match', message: 'limit must be an integer between 1 and 25' } });
      return true;
    }
    try {
      const result = await dispatcher.previewNodeCapabilityMatch(body['requirement_set'], limit);
      if (result.validationStatus !== 'valid') {
        sendJson(res, 400, { error: { code: 'invalid_capability_match', message: result.reasonCode ?? 'Invalid capability requirements' } });
        return true;
      }
      sendJson(res, 200, result);
    } catch {
      sendJson(res, 503, { error: { code: 'capability_match_unavailable', message: 'Capability match preview is unavailable' } });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/capabilities/federated') {
    const rawLimit = url.searchParams.get('limit');
    let limit = 25;
    if (rawLimit !== null) {
      if (!/^[1-9]\d*$/.test(rawLimit) || !Number.isSafeInteger(Number(rawLimit)) || Number(rawLimit) > 25) {
        sendJson(res, 400, { error: { code: 'invalid_capability_query', message: 'Invalid limit' } });
        return true;
      }
      limit = Number(rawLimit);
    }
    try {
      sendJson(res, 200, await dispatcher.listFederatedNodeCapabilitySnapshots(limit));
    } catch {
      sendJson(res, 503, { error: { code: 'federated_capability_query_unavailable', message: 'Federated capability query is unavailable' } });
    }
    return true;
  }

  return false;
}
