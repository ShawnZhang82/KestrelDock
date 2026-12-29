import { KESTRELDOCK_VERSION } from '../../core/version.js';
import { readJsonBody, sendJson, type WebRouteContext } from '../http.js';

export async function handleSystemFleetRoutes(ctx: WebRouteContext): Promise<boolean> {
  const { req, res, method, url, pathname, dispatcher } = ctx;

  if (method === 'GET' && pathname === '/api/status') {
    const status = await dispatcher.getStatus();
    sendJson(res, 200, { version: KESTRELDOCK_VERSION, ...status });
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

  if (method === 'GET' && pathname === '/api/system/upgrade/status') {
    const jobId = url.searchParams.get('job_id')?.trim();
    if (jobId) {
      sendJson(res, 200, { job: dispatcher.getReleaseUpgradeJob(jobId) });
      return true;
    }
    sendJson(res, 200, { job: dispatcher.getReleaseUpgradeStatus(), is_hub_node: dispatcher.isHubControlNode() });
    return true;
  }

  if (method === 'GET' && pathname === '/api/system/upgrade/jobs') {
    const rawLimit = Number(url.searchParams.get('limit') ?? '20');
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 100)) : 20;
    sendJson(res, 200, { jobs: dispatcher.listReleaseUpgradeJobs(limit), is_hub_node: dispatcher.isHubControlNode() });
    return true;
  }

  if (method === 'POST' && pathname === '/api/system/upgrade/cancel') {
    const result = dispatcher.cancelReleaseUpgrade();
    sendJson(res, 200, result);
    return true;
  }

  if (method === 'POST' && pathname === '/api/system/upgrade') {
    const body = await readJsonBody(req);
    const rawScope = body['scope'];
    const scope: 'nodes' | 'hub' | 'all' =
      rawScope === 'nodes' || rawScope === 'hub' || rawScope === 'all' ? rawScope : 'all';
    const targetTag = typeof body['target_tag'] === 'string' && body['target_tag'].trim() ? body['target_tag'].trim() : undefined;
    const targetNodes = Array.isArray(body['target_nodes'])
      ? body['target_nodes'].map((x) => String(x).trim()).filter(Boolean)
      : undefined;
    const force = body['force'] === true;
    const dryRun = body['dry_run'] === true;
    try {
      if (dryRun) {
        const plan = await dispatcher.previewReleaseUpgrade({
          scope,
          targetTag,
          targetNodes,
          force,
          forceRefresh: true,
        });
        sendJson(res, 200, { dry_run: true, plan });
        return true;
      }
      const job = await dispatcher.startReleaseUpgrade({
        scope,
        targetTag,
        targetNodes,
        force,
        confirm: body['confirm'] === true,
        restartHubServices: body['restart_hub_services'] !== false,
        continueOnNodeFailure: body['continue_on_node_failure'] === true,
      });
      sendJson(res, 202, { dry_run: false, job });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = msg.includes('already running') ? 409 : 400;
      sendJson(res, code, { error: { code: code === 409 ? 'upgrade_in_progress' : 'upgrade_rejected', message: msg } });
    }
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
