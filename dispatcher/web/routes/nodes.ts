import type { NodeOpsSshConfig, NodeTrustZone } from '../../core/types.js';
import { readJsonBody, safeDecodePathSegment, sendJson, type WebRouteContext } from '../http.js';

export async function handleNodesRoutes(ctx: WebRouteContext): Promise<boolean> {
  const { req, res, method, url, pathname, dispatcher } = ctx;

  if (method === 'GET' && pathname === '/api/nodes') {
    const forceRefresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    const data = await dispatcher.listNodes({ forceRefresh });
    sendJson(res, 200, {
      config_path: dispatcher.nodeFederation.configPath,
      ...data,
    });
    return true;
  }

  const nodeCircuitResetMatch = pathname.match(/^\/api\/nodes\/([^/]+)\/circuit-reset$/);
  if (method === 'POST' && nodeCircuitResetMatch?.[1]) {
    const nodeId = safeDecodePathSegment(nodeCircuitResetMatch[1]);
    const node = dispatcher.nodeFederation.getNode(nodeId);
    if (!node) {
      sendJson(res, 404, { error: { code: 'node_not_found', message: `Compute node not found: ${nodeId}` } });
      return true;
    }
    const circuit = dispatcher.nodeFederation.resetNodeCircuit(nodeId);
    const qualityBucketsCleared = dispatcher.nodeFederation.qualityLedger.resetNode(nodeId);
    sendJson(res, 200, { node_id: nodeId, circuit, quality_buckets_cleared: qualityBucketsCleared });
    return true;
  }

  const nodeTestMatch = pathname.match(/^\/api\/nodes\/([^/]+)\/test$/);
  if (method === 'POST' && nodeTestMatch?.[1]) {
    const nodeId = safeDecodePathSegment(nodeTestMatch[1]);
    try {
      const probe = await dispatcher.nodeFederation.probeNode(nodeId, {
        forceRefresh: true,
      });
      sendJson(res, 200, probe);
    } catch (err) {
      sendJson(res, 400, {
        error: {
          code: 'node_test_failed',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const nodeMatch = pathname.match(/^\/api\/nodes\/([^/]+)$/);
  if (nodeMatch?.[1]) {
    const nodeId = safeDecodePathSegment(nodeMatch[1]);
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      try {
        const tags = Array.isArray(body['tags'])
          ? body['tags'].map((x) => String(x).trim()).filter(Boolean)
          : typeof body['tags'] === 'string'
            ? body['tags']
                .split(',')
                .map((x) => x.trim())
                .filter(Boolean)
            : undefined;
        const saved = await dispatcher.nodeFederation.saveNode({
          id: nodeId,
          title: typeof body['title'] === 'string' ? body['title'] : undefined,
          enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : undefined,
          url: String(body['url'] ?? ''),
          token: typeof body['token'] === 'string' ? body['token'] : undefined,
          readonly_only:
            typeof body['readonly_only'] === 'boolean' ? body['readonly_only'] : undefined,
          allow_remote_shell:
            typeof body['allow_remote_shell'] === 'boolean' ? body['allow_remote_shell'] : undefined,
          ops_ssh:
            body['ops_ssh'] === null
              ? null
              : body['ops_ssh'] && typeof body['ops_ssh'] === 'object' && !Array.isArray(body['ops_ssh'])
                ? (body['ops_ssh'] as NodeOpsSshConfig)
                : undefined,
          trust_zone:
            typeof body['trust_zone'] === 'string'
              ? (body['trust_zone'] as NodeTrustZone)
              : undefined,
          allow_private_http:
            typeof body['allow_private_http'] === 'boolean'
              ? body['allow_private_http']
              : undefined,
          priority: typeof body['priority'] === 'number' ? body['priority'] : undefined,
          tags,
          default_workspace:
            typeof body['default_workspace'] === 'string'
              ? body['default_workspace']
              : undefined,
          timeout_seconds:
            typeof body['timeout_seconds'] === 'number' ? body['timeout_seconds'] : undefined,
          description:
            typeof body['description'] === 'string' ? body['description'] : undefined,
        });
        sendJson(res, 200, { node: saved });
      } catch (err) {
        sendJson(res, 400, {
          error: {
            code: 'node_save_failed',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      if (typeof body['enabled'] !== 'boolean') {
        sendJson(res, 400, { error: { code: 'invalid_request', message: 'enabled boolean required' } });
        return true;
      }
      try {
        const updated = await dispatcher.nodeFederation.setNodeEnabled(
          nodeId,
          body['enabled'],
        );
        sendJson(res, 200, { node: updated });
      } catch (err) {
        sendJson(res, 400, {
          error: {
            code: 'node_toggle_failed',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
    if (method === 'DELETE') {
      try {
        const removed = await dispatcher.nodeFederation.deleteNode(nodeId);
        sendJson(res, 200, removed);
      } catch (err) {
        sendJson(res, 400, {
          error: {
            code: 'node_delete_failed',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
  }

  return false;
}
