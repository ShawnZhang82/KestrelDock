import type { TaskStatus } from '../../core/types.js';
import { readJsonBody, safeDecodePathSegment, sendJson, type WebRouteContext } from '../http.js';
import { isSystemOverlayAgentId } from '../../core/agent-registry.js';
import { parsePermissionProfileId } from '../../core/permission-profile.js';

export async function handleAgentsRoutes(ctx: WebRouteContext): Promise<boolean> {
  const { req, res, method, url, pathname, apiPrincipal, dispatcher } = ctx;

  if (method === 'GET' && pathname === '/api/agents/catalog') {
    const agents = await dispatcher.listAgentCatalogView({
      enabledOnly: url.searchParams.get('enabled_only') === 'true',
      verify: url.searchParams.get('verify') === 'true',
    });
    sendJson(res, 200, {
      agents,
      tombstoned_agent_ids: dispatcher.getTombstonedAgentIds(),
      generated_at: new Date().toISOString(),
    });
    return true;
  }

  const agentRunDetailMatch = pathname.match(/^\/api\/agents\/runs\/([^/]+)$/);
  if (method === 'GET' && agentRunDetailMatch?.[1]) {
    const runId = safeDecodePathSegment(agentRunDetailMatch[1]);
    const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;
    const detail = dispatcher.getAgentRunDetail(runId, tenantId);
    if (!detail) {
      sendJson(res, 404, { error: { code: 'not_found', message: `Agent run not found: ${runId}` } });
      return true;
    }
    sendJson(res, 200, { detail });
    return true;
  }

  if (method === 'GET' && pathname === '/api/agents/runs') {
    const validStatuses = new Set<TaskStatus>([
      'queued', 'preparing', 'running', 'validating', 'retry_wait',
      'succeeded', 'failed', 'cancelled', 'timed_out',
    ]);
    const rawStatus = url.searchParams.get('status') ?? undefined;
    if (rawStatus && !validStatuses.has(rawStatus as TaskStatus)) {
      sendJson(res, 400, { error: { code: 'invalid_agent_runs_query', message: `Invalid status filter: ${rawStatus}` } });
      return true;
    }
    const since = url.searchParams.get('since') ?? undefined;
    if (since && Number.isNaN(Date.parse(since))) {
      sendJson(res, 400, { error: { code: 'invalid_agent_runs_query', message: 'Invalid since ISO timestamp' } });
      return true;
    }
    const until = url.searchParams.get('until') ?? undefined;
    if (until && Number.isNaN(Date.parse(until))) {
      sendJson(res, 400, { error: { code: 'invalid_agent_runs_query', message: 'Invalid until ISO timestamp' } });
      return true;
    }
    const rawLimit = url.searchParams.get('limit');
    let limit = 50;
    if (rawLimit !== null && rawLimit !== '') {
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
        sendJson(res, 400, { error: { code: 'invalid_agent_runs_query', message: 'limit must be an integer between 1 and 200' } });
        return true;
      }
      limit = parsedLimit;
    }
    const agentId = url.searchParams.get('agent_id') || undefined;
    const agentVersion = url.searchParams.get('agent_version') || undefined;
    const nodeId = url.searchParams.get('node_id') || undefined;
    const runs = dispatcher.listAgentRuns({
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
    return true;
  }

  if (method === 'GET' && pathname === '/api/agents/quality') {
    try {
      const report = dispatcher.getAgentQualityReport({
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
    return true;
  }

  const agentVersionEventsMatch = pathname.match(/^\/api\/agents\/([^/]+)\/version-events$/);
  if (method === 'GET' && agentVersionEventsMatch?.[1]) {
    const agentId = safeDecodePathSegment(agentVersionEventsMatch[1]);
    try {
      sendJson(res, 200, dispatcher.getAgentRegistryEvents(
        agentId,
        Number(url.searchParams.get('limit') ?? 100),
        Number(url.searchParams.get('after_id') ?? 0),
      ));
    } catch {
      sendJson(res, 404, { error: { code: 'agent_not_found', message: 'Agent registry entry not found' } });
    }
    return true;
  }

  const agentVersionsMatch = pathname.match(/^\/api\/agents\/([^/]+)\/versions$/);
  if (agentVersionsMatch?.[1]) {
    const agentId = safeDecodePathSegment(agentVersionsMatch[1]);
    if (method === 'GET') {
      const versions = dispatcher.listAgentVersions(agentId);
      if (versions.length === 0) sendJson(res, 404, { error: { code: 'agent_not_found', message: 'Agent not found' } });
      else sendJson(res, 200, { versions, rollout: dispatcher.agentRegistry.getAgentRolloutPolicy(agentId) ?? null });
      return true;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      try {
        const release = dispatcher.registerAgentVersion(agentId, { ...body, id: agentId }, 'web_api');
        sendJson(res, 201, { release });
      } catch {
        sendJson(res, 400, { error: { code: 'agent_release_invalid', message: 'Agent release is invalid or immutable' } });
      }
      return true;
    }
  }

  const agentVersionActionMatch = pathname.match(/^\/api\/agents\/([^/]+)\/(activate|rollback|rollout|deprecate)$/);
  if (agentVersionActionMatch?.[1] && agentVersionActionMatch[2] && method === 'POST') {
    const agentId = safeDecodePathSegment(agentVersionActionMatch[1]);
    const action = agentVersionActionMatch[2];
    const body = await readJsonBody(req);
    try {
      if (action === 'activate' || action === 'rollback') {
        if (typeof body['version'] !== 'string' || typeof body['reason'] !== 'string') {
          sendJson(res, 400, { error: { code: 'invalid_agent_version_action', message: 'version and reason are required' } });
          return true;
        }
        const agent = action === 'rollback'
          ? dispatcher.rollbackAgentVersion(agentId, body['version'], body['reason'], 'web_api', body['allow_deprecated'] === true)
          : dispatcher.activateAgentVersion(agentId, body['version'], body['reason'], 'web_api', body['allow_deprecated'] === true);
        sendJson(res, 200, { agent });
        return true;
      }
      if (action === 'rollout') {
        const policy = body['policy'] === undefined ? null : body['policy'];
        const updated = dispatcher.setAgentRolloutPolicy(agentId, policy, 'web_api');
        sendJson(res, 200, { policy: updated });
        return true;
      }
      if (action === 'deprecate') {
        if (typeof body['version'] !== 'string' || typeof body['note'] !== 'string') {
          sendJson(res, 400, { error: { code: 'invalid_agent_deprecation', message: 'version and note are required' } });
          return true;
        }
        const version = dispatcher.deprecateAgentVersion(agentId, body['version'], body['note'], 'web_api');
        sendJson(res, 200, { version });
        return true;
      }
    } catch {
      sendJson(res, 409, { error: { code: 'agent_version_operation_rejected', message: 'Agent version operation was rejected' } });
      return true;
    }
  }

  const agentCapabilityMatch = pathname.match(/^\/api\/agents\/([^/]+)\/capabilities$/);
  if (method === 'GET' && agentCapabilityMatch?.[1]) {
    const agentId = safeDecodePathSegment(agentCapabilityMatch[1]);
    const profile = await dispatcher.getAgentCapabilityProfile(agentId, {
      verify: url.searchParams.get('verify') === 'true',
      version: url.searchParams.get('version') ?? undefined,
    });
    if (!profile) {
      sendJson(res, 404, { error: { code: 'agent_not_found', message: `Agent not found: ${agentId}` } });
      return true;
    }
    sendJson(res, 200, profile);
    return true;
  }

  if (method === 'GET' && pathname === '/api/agents') {
    sendJson(res, 200, {
      agents: dispatcher.listAgents({
        enabledOnly: url.searchParams.get('enabled_only') === 'true',
        explicitOnly: url.searchParams.get('explicit_only') === 'true',
      }),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/agents/route') {
    const body = await readJsonBody(req);
    try {
      const plan = await dispatcher.planAgentRoute(body);
      sendJson(res, 200, plan);
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'invalid_agent_requirements', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/agents') {
    const body = await readJsonBody(req);
    try {
      const normalized = { ...body };
      if ('permission_profile' in normalized && (normalized['permission_profile'] === null || normalized['permission_profile'] === '')) {
        delete normalized['permission_profile'];
      }
      const agent = dispatcher.registerAgent(normalized);
      sendJson(res, 201, { agent });
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'invalid_agent', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  const agentRestoreMatch = pathname.match(/^\/api\/agents\/([^/]+)\/restore-default$/);
  if (method === 'POST' && agentRestoreMatch?.[1]) {
    const agentId = safeDecodePathSegment(agentRestoreMatch[1]);
    try {
      const out = dispatcher.restoreAgentDefault(agentId);
      sendJson(res, 200, out);
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'invalid_agent', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  const agentPersonaMatch = pathname.match(/^\/api\/agents\/([^/]+)\/persona$/);
  if (method === 'PATCH' && agentPersonaMatch?.[1]) {
    const agentId = safeDecodePathSegment(agentPersonaMatch[1]);
    if (!dispatcher.getAgentConfig(agentId)) {
      sendJson(res, 404, { error: { code: 'agent_not_found', message: `Agent '${agentId}' not found` } });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new Error('Persona request body must be a JSON object');
      }
      const out = dispatcher.updateAgentPersona(agentId, body as Record<string, unknown>);
      sendJson(res, 200, out);
    } catch (err) {
      sendJson(res, 400, {
        error: { code: 'invalid_agent_persona', message: err instanceof Error ? err.message : String(err) },
      });
    }
    return true;
  }

  const agentItemMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
  if (agentItemMatch?.[1]) {
    const agentId = safeDecodePathSegment(agentItemMatch[1]);
    if (method === 'GET') {
      const view = dispatcher.getAgentConfig(agentId);
      if (!view) sendJson(res, 404, { error: { code: 'agent_not_found', message: `Agent '${agentId}' not found` } });
      else sendJson(res, 200, view);
      return true;
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      try {
        const compat =
          body['compatibility'] && typeof body['compatibility'] === 'object' && !Array.isArray(body['compatibility'])
            ? (body['compatibility'] as { platforms?: ('linux' | 'darwin' | 'win32')[]; architectures?: string[] })
            : undefined;
        const focusBias = Array.isArray(body['focus_bias'])
          ? body['focus_bias'].map((x) => String(x).trim()).filter(Boolean)
          : undefined;
        const skills = Array.isArray(body['skills'])
          ? body['skills'].map((x) => String(x).trim()).filter(Boolean)
          : undefined;
        const allowedWorkflows: string[] | null | undefined =
          body['allowed_workflows'] === null
            ? null
            : Array.isArray(body['allowed_workflows'])
              ? body['allowed_workflows'].map((x) => String(x).trim()).filter(Boolean)
              : undefined;
        const mcpTools: Array<{ server: string; allow: string[] }> | null | undefined =
          body['mcp_tools'] === null
            ? null
            : Array.isArray(body['mcp_tools'])
              ? (body['mcp_tools'] as Array<{ server: string; allow: string[] }>)
              : undefined;
        const reasoningRaw =
          body['reasoning_style'] === null
            ? null
            : typeof body['reasoning_style'] === 'string'
              ? body['reasoning_style'].trim()
              : undefined;
        const reasoningStyle =
          reasoningRaw === null || reasoningRaw === ''
            ? null
            : reasoningRaw === 'balanced' ||
                reasoningRaw === 'exploratory' ||
                reasoningRaw === 'conservative' ||
                reasoningRaw === 'adversarial'
              ? reasoningRaw
              : undefined;
        const tierRaw =
          body['model_tier'] === null
            ? null
            : typeof body['model_tier'] === 'string'
              ? body['model_tier'].trim()
              : undefined;
        const modelTier =
          tierRaw === null || tierRaw === ''
            ? null
            : tierRaw === 'fast' || tierRaw === 'balanced' || tierRaw === 'deep_reasoning'
              ? tierRaw
              : undefined;
        const netScopeRaw =
          body['network_scope'] === null
            ? null
            : typeof body['network_scope'] === 'string'
              ? body['network_scope'].trim()
              : undefined;
        const networkScope =
          netScopeRaw === null || netScopeRaw === ''
            ? null
            : netScopeRaw === 'local_only' || netScopeRaw === 'any'
              ? netScopeRaw
              : undefined;
        if ('chat_exposure' in body && body['chat_exposure'] !== null && body['chat_exposure'] !== 'assistant' && body['chat_exposure'] !== 'subagent') {
          throw new Error('chat_exposure must be "assistant", "subagent", or null');
        }
        if ('data_policy' in body && body['data_policy'] !== null && body['data_policy'] !== 'local_only' && body['data_policy'] !== 'cloud_allowed') {
          throw new Error('data_policy must be "local_only", "cloud_allowed", or null');
        }
        if (
          'permission_profile' in body &&
          body['permission_profile'] !== null &&
          body['permission_profile'] !== '' &&
          parsePermissionProfileId(body['permission_profile']) === null
        ) {
          throw new Error('permission_profile must be "read_only", "daily_collab", "trusted_auto", or null');
        }
        if ('allowed_subagents' in body && body['allowed_subagents'] !== null && !Array.isArray(body['allowed_subagents'])) {
          throw new Error('allowed_subagents must be an array or null');
        }
        if ('delegation_enabled' in body && body['delegation_enabled'] !== null && typeof body['delegation_enabled'] !== 'boolean') {
          throw new Error('delegation_enabled must be a boolean or null');
        }
        if ('subagent_policy' in body && body['subagent_policy'] !== null && body['subagent_policy'] !== 'auto_review' && body['subagent_policy'] !== 'always_ask' && body['subagent_policy'] !== 'auto_all') {
          throw new Error('subagent_policy must be "auto_review", "always_ask", "auto_all", or null');
        }
        const allowedSubagents = Array.isArray(body['allowed_subagents'])
          ? body['allowed_subagents'].map((x) => String(x).trim()).filter(Boolean)
          : null;
        const systemTarget = isSystemOverlayAgentId(agentId);
        const toolsPatch: string[] | null | undefined =
          body['tools'] === null
            ? null
            : Array.isArray(body['tools'])
              ? body['tools'].map((x) => String(x).trim()).filter(Boolean)
              : body['tools'] !== undefined
                ? (() => { throw new Error('tools must be an array or null'); })()
                : undefined;
        const agent = dispatcher.upsertAgent({
          id: agentId,
          role: systemTarget ? '' : String(body['role'] ?? '').trim(),
          version: typeof body['version'] === 'string' && body['version'].trim() ? body['version'].trim() : undefined,
          owner: typeof body['owner'] === 'string' && body['owner'].trim() ? body['owner'].trim() : undefined,
          enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : undefined,
          description: typeof body['description'] === 'string' ? body['description'] : undefined,
          compatibility: compat,
          ...('preferred_worker' in body
            ? {
                preferred_worker:
                  typeof body['preferred_worker'] === 'string' && body['preferred_worker'].trim()
                    ? body['preferred_worker'].trim()
                    : '',
              }
            : {}),
          ...('network_scope' in body ? { network_scope: networkScope } : {}),
          ...('mcp_tools' in body ? { mcp_tools: mcpTools } : {}),
          ...(skills !== undefined ? { skills } : {}),
          ...('persona_overlay' in body
            ? {
                persona_overlay:
                  typeof body['persona_overlay'] === 'string' ? body['persona_overlay'].trim() : '',
              }
            : {}),
          ...('reasoning_style' in body ? { reasoning_style: reasoningStyle } : {}),
          ...('model_tier' in body ? { model_tier: modelTier } : {}),
          ...(focusBias !== undefined ? { focus_bias: focusBias } : {}),
          ...('memory_namespace' in body
            ? {
                memory_namespace:
                  typeof body['memory_namespace'] === 'string' ? body['memory_namespace'].trim() : '',
              }
            : {}),
          ...('allowed_workflows' in body ? { allowed_workflows: allowedWorkflows } : {}),
          ...('chat_exposure' in body && !systemTarget
            ? { chat_exposure: body['chat_exposure'] as 'assistant' | 'subagent' | null }
            : {}),
          ...('soul' in body
            ? { soul: typeof body['soul'] === 'string' ? body['soul'].trim() : null }
            : {}),
          ...('delegation_enabled' in body
            ? { delegation_enabled: (body['delegation_enabled'] ?? null) as boolean | null }
            : {}),
          ...('allowed_subagents' in body
            ? { allowed_subagents: allowedSubagents }
            : {}),
          ...('data_policy' in body
            ? { data_policy: (body['data_policy'] ?? null) as 'local_only' | 'cloud_allowed' | null }
            : {}),
          ...('permission_profile' in body
            ? {
                permission_profile:
                  body['permission_profile'] === null || body['permission_profile'] === ''
                    ? null
                    : parsePermissionProfileId(body['permission_profile']),
              }
            : {}),
          ...('model_backend' in body ? { model_backend: body['model_backend'] as string | null } : {}),
          ...('model_id' in body ? { model_id: body['model_id'] as string | null } : {}),
          ...('extra_tools' in body ? { extra_tools: body['extra_tools'] as string[] | null } : {}),
          ...(toolsPatch !== undefined ? { tools: toolsPatch } : {}),
          ...('federation_exposure' in body ? { federation_exposure: (body['federation_exposure'] ?? null) as 'off' | 'metadata_only' | 'callable' | null } : {}),
          ...('federation_allowed_callers' in body ? { federation_allowed_callers: (Array.isArray(body['federation_allowed_callers']) ? body['federation_allowed_callers'].map((x) => String(x)) : null) as string[] | null } : {}),
          ...('federation_max_concurrent' in body ? { federation_max_concurrent: (typeof body['federation_max_concurrent'] === 'number' ? body['federation_max_concurrent'] : null) as number | null } : {}),
          ...('chat_pinned' in body ? { chat_pinned: body['chat_pinned'] as boolean | null } : {}),
          ...('nickname' in body
            ? { nickname: typeof body['nickname'] === 'string' || body['nickname'] === null ? body['nickname'] as string | null : (() => { throw new Error('nickname must be a string or null'); })() }
            : {}),
          ...('avatar' in body
            ? { avatar: typeof body['avatar'] === 'string' || body['avatar'] === null ? body['avatar'] as string | null : (() => { throw new Error('avatar must be a string or null'); })() }
            : {}),
          ...('max_turns' in body ? { max_turns: body['max_turns'] as number | null } : {}),
          ...('subagent_policy' in body
            ? { subagent_policy: (body['subagent_policy'] ?? null) as 'auto_review' | 'always_ask' | 'auto_all' | null }
            : {}),
        });
        if (systemTarget) {
          sendJson(res, 200, dispatcher.getAgentConfig(agentId) ?? { agent });
        } else {
          sendJson(res, 200, { agent });
        }
      } catch (err) {
        sendJson(res, 400, {
          error: { code: 'invalid_agent', message: err instanceof Error ? err.message : String(err) },
        });
      }
      return true;
    }
    if (method === 'DELETE') {
      try {
        const out = dispatcher.deleteAgent(agentId);
        sendJson(res, out.deleted ? 200 : 404, out);
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'builtin_general_assistant_protected') {
          sendJson(res, 409, {
            error: { code, message: err instanceof Error ? err.message : String(err) },
          });
        } else {
          sendJson(res, 400, {
            error: { code: 'delete_agent_failed', message: err instanceof Error ? err.message : String(err) },
          });
        }
      }
      return true;
    }
  }

  if (method === 'POST' && pathname === '/api/dispatch') {
    const body = await readJsonBody(req);
    try {
      const idempotencyHeader = req.headers['idempotency-key'] ?? req.headers['x-kestreldock-correlation-id'];
      const view = await dispatcher.dispatchTask(body, {
        auditContext: {
          initiator: 'web_api',
          initiatorId:
            apiPrincipal && apiPrincipal.clientId && apiPrincipal.clientId !== 'local'
              ? apiPrincipal.clientId
              : 'local-dashboard',
          tenantId: apiPrincipal?.platformWide || !apiPrincipal ? null : (apiPrincipal.tenantId ?? null),
          ...(apiPrincipal?.platformWide || !apiPrincipal ? { platformOperator: true } : {}),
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
    return true;
  }

  return false;
}
