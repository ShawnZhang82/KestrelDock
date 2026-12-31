import { validateCronExpression } from '../../core/cron-parser.js';
import type {
  AgentMemoryKind,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
  ScheduleTargetKind,
  ScheduleTriggerKind,
} from '../../core/state-store.js';
import {
  readJsonBody,
  safeDecodePathSegment,
  sendJson,
  type WebRouteContext,
} from '../http.js';

function strField(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function optStrOrNull(obj: Record<string, unknown>, ...keys: string[]): string | null | undefined {
  for (const k of keys) {
    if (k in obj) {
      const v = obj[k];
      if (v === null || v === '') return null;
      if (typeof v === 'string') return v.trim() || null;
    }
  }
  return undefined;
}

function numField(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  }
  return undefined;
}

function recordField(obj: Record<string, unknown>, ...keys: string[]): Record<string, unknown> | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return v as Record<string, unknown>;
    }
  }
  return undefined;
}

export async function handleSchedulesRoutes(ctx: WebRouteContext): Promise<boolean> {
  const { req, res, method, url, pathname, apiPrincipal, dispatcher } = ctx;
  const tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId;

  // ---- Schedules ----

  if (method === 'GET' && pathname === '/api/schedules') {
    const enabledParam = url.searchParams.get('enabled');
    const targetKindParam = url.searchParams.get('target_kind');
    const triggerKindParam = url.searchParams.get('trigger_kind');
    const schedules = dispatcher.listSchedules({
      tenantId,
      ...(enabledParam === 'true' ? { enabled: true } : enabledParam === 'false' ? { enabled: false } : {}),
      ...(targetKindParam === 'agent' || targetKindParam === 'workflow'
        ? { targetKind: targetKindParam }
        : {}),
      ...(triggerKindParam === 'cron' || triggerKindParam === 'interval' || triggerKindParam === 'event'
        ? { triggerKind: triggerKindParam }
        : {}),
      limit: Number(url.searchParams.get('limit') ?? 200),
    });
    sendJson(res, 200, {
      schedulerRunning: dispatcher.agentScheduler.isRunning(),
      schedules,
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/schedules/validate-cron') {
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const expr = strField(body, 'cron_expr', 'cronExpr', 'expr') ?? '';
    const tz = strField(body, 'timezone') ?? 'UTC';
    const result = validateCronExpression(expr, tz);
    sendJson(res, result.valid ? 200 : 400, result);
    return true;
  }

  if (method === 'POST' && pathname === '/api/schedules/events') {
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const eventType = strField(body, 'event_type', 'eventType');
    if (!eventType) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'event_type is required' } });
      return true;
    }
    const payload = recordField(body, 'payload') ?? {};
    const runs = await dispatcher.emitScheduleEvent(eventType, payload, tenantId);
    sendJson(res, 200, { eventType, triggeredCount: runs.length, runs });
    return true;
  }

  if (method === 'POST' && pathname === '/api/schedules') {
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    try {
      const targetKindRaw = strField(body, 'target_kind', 'targetKind') ?? 'agent';
      const triggerKindRaw = strField(body, 'trigger_kind', 'triggerKind') ?? 'cron';
      const overlapRaw = strField(body, 'overlap_policy', 'overlapPolicy');
      const misfireRaw = strField(body, 'misfire_policy', 'misfirePolicy');
      const schedule = dispatcher.createSchedule(
        {
          scheduleId: strField(body, 'schedule_id', 'scheduleId'),
          name: strField(body, 'name') ?? '',
          description: optStrOrNull(body, 'description'),
          enabled: body['enabled'] !== false,
          targetKind: (targetKindRaw === 'workflow' ? 'workflow' : 'agent') as ScheduleTargetKind,
          targetId: strField(body, 'target_id', 'targetId') ?? '',
          targetVersion: optStrOrNull(body, 'target_version', 'targetVersion'),
          taskPrompt: optStrOrNull(body, 'task_prompt', 'taskPrompt'),
          inputs: recordField(body, 'inputs') ?? {},
          triggerKind: (
            triggerKindRaw === 'interval'
              ? 'interval'
              : triggerKindRaw === 'event'
                ? 'event'
                : 'cron'
          ) as ScheduleTriggerKind,
          cronExpr: optStrOrNull(body, 'cron_expr', 'cronExpr'),
          intervalSeconds: numField(body, 'interval_seconds', 'intervalSeconds') ?? null,
          eventType: optStrOrNull(body, 'event_type', 'eventType'),
          timezone: strField(body, 'timezone') ?? 'UTC',
          preflightTool: optStrOrNull(body, 'preflight_tool', 'preflightTool'),
          preflightArgs: recordField(body, 'preflight_args', 'preflightArgs') ?? {},
          memoryNamespace: optStrOrNull(body, 'memory_namespace', 'memoryNamespace'),
          overlapPolicy: (
            overlapRaw === 'cancel_previous'
              ? 'cancel_previous'
              : overlapRaw === 'allow'
                ? 'allow'
                : 'skip'
          ) as ScheduleOverlapPolicy,
          misfirePolicy: (
            misfireRaw === 'run_once' ? 'run_once' : 'skip_stale'
          ) as ScheduleMisfirePolicy,
          maxDailyRuns: numField(body, 'max_daily_runs', 'maxDailyRuns'),
          dailyTokenBudget: numField(body, 'daily_token_budget', 'dailyTokenBudget') ?? null,
          maxConsecutiveFailures: numField(
            body,
            'max_consecutive_failures',
            'maxConsecutiveFailures',
          ),
        },
        tenantId,
      );
      sendJson(res, 201, { schedule });
    } catch (err) {
      sendJson(res, 400, {
        error: {
          code: 'invalid_schedule',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return true;
  }

  const schedRunsMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/runs$/);
  if (method === 'GET' && schedRunsMatch?.[1]) {
    const scheduleId = safeDecodePathSegment(schedRunsMatch[1]);
    const schedule = dispatcher.getSchedule(scheduleId, tenantId);
    if (!schedule) {
      sendJson(res, 404, { error: { code: 'schedule_not_found', message: `Schedule not found: ${scheduleId}` } });
      return true;
    }
    const runs = dispatcher.listScheduleRuns(scheduleId, {
      tenantId,
      limit: Number(url.searchParams.get('limit') ?? 50),
    });
    sendJson(res, 200, { scheduleId, runs });
    return true;
  }

  const schedActionMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/(trigger|reset-circuit)$/);
  if (method === 'POST' && schedActionMatch?.[1] && schedActionMatch[2]) {
    const scheduleId = safeDecodePathSegment(schedActionMatch[1]);
    const action = schedActionMatch[2];
    if (action === 'reset-circuit') {
      const schedule = dispatcher.resetScheduleCircuit(scheduleId, tenantId);
      if (!schedule) {
        sendJson(res, 404, { error: { code: 'schedule_not_found', message: `Schedule not found: ${scheduleId}` } });
      } else {
        sendJson(res, 200, { schedule });
      }
      return true;
    }
    if (action === 'trigger') {
      let body: Record<string, unknown> = {};
      try {
        body = (await readJsonBody(req)) as Record<string, unknown>;
      } catch {
        body = {};
      }
      try {
        const run = await dispatcher.triggerScheduleNow(scheduleId, {
          reason: 'manual',
          skipPreflight: body['skip_preflight'] === true || body['skipPreflight'] === true,
          forceBypassCircuit:
            body['force_bypass_circuit'] === true || body['forceBypassCircuit'] === true,
          eventPayload: recordField(body, 'event_payload', 'eventPayload'),
          tenantId,
        });
        const schedule = dispatcher.getSchedule(scheduleId, tenantId);
        sendJson(res, 200, { run, schedule });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, msg.includes('not found') ? 404 : 400, {
          error: { code: msg.includes('not found') ? 'schedule_not_found' : 'trigger_failed', message: msg },
        });
      }
      return true;
    }
  }

  const schedItemMatch = pathname.match(/^\/api\/schedules\/([^/]+)$/);
  if (schedItemMatch?.[1]) {
    const scheduleId = safeDecodePathSegment(schedItemMatch[1]);
    if (method === 'GET') {
      const schedule = dispatcher.getSchedule(scheduleId, tenantId);
      if (!schedule) {
        sendJson(res, 404, { error: { code: 'schedule_not_found', message: `Schedule not found: ${scheduleId}` } });
      } else {
        const runs = dispatcher.listScheduleRuns(scheduleId, { tenantId, limit: 30 });
        sendJson(res, 200, { schedule, runs });
      }
      return true;
    }
    if (method === 'PATCH' || method === 'PUT') {
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      try {
        const patch: Record<string, unknown> = {};
        if ('name' in body) patch['name'] = strField(body, 'name');
        if ('description' in body) patch['description'] = optStrOrNull(body, 'description');
        if ('enabled' in body) patch['enabled'] = Boolean(body['enabled']);
        if ('target_kind' in body || 'targetKind' in body) {
          patch['targetKind'] =
            strField(body, 'target_kind', 'targetKind') === 'workflow' ? 'workflow' : 'agent';
        }
        if ('target_id' in body || 'targetId' in body) patch['targetId'] = strField(body, 'target_id', 'targetId');
        if ('target_version' in body || 'targetVersion' in body) {
          patch['targetVersion'] = optStrOrNull(body, 'target_version', 'targetVersion');
        }
        if ('task_prompt' in body || 'taskPrompt' in body) {
          patch['taskPrompt'] = optStrOrNull(body, 'task_prompt', 'taskPrompt');
        }
        if ('inputs' in body) patch['inputs'] = recordField(body, 'inputs') ?? {};
        if ('trigger_kind' in body || 'triggerKind' in body) {
          const tk = strField(body, 'trigger_kind', 'triggerKind');
          patch['triggerKind'] = tk === 'interval' ? 'interval' : tk === 'event' ? 'event' : 'cron';
        }
        if ('cron_expr' in body || 'cronExpr' in body) patch['cronExpr'] = optStrOrNull(body, 'cron_expr', 'cronExpr');
        if ('interval_seconds' in body || 'intervalSeconds' in body) {
          patch['intervalSeconds'] = numField(body, 'interval_seconds', 'intervalSeconds') ?? null;
        }
        if ('event_type' in body || 'eventType' in body) {
          patch['eventType'] = optStrOrNull(body, 'event_type', 'eventType');
        }
        if ('timezone' in body) patch['timezone'] = strField(body, 'timezone') ?? 'UTC';
        if ('preflight_tool' in body || 'preflightTool' in body) {
          patch['preflightTool'] = optStrOrNull(body, 'preflight_tool', 'preflightTool');
        }
        if ('preflight_args' in body || 'preflightArgs' in body) {
          patch['preflightArgs'] = recordField(body, 'preflight_args', 'preflightArgs') ?? {};
        }
        if ('memory_namespace' in body || 'memoryNamespace' in body) {
          const ns = strField(body, 'memory_namespace', 'memoryNamespace');
          if (ns) patch['memoryNamespace'] = ns;
        }
        if ('overlap_policy' in body || 'overlapPolicy' in body) {
          const op = strField(body, 'overlap_policy', 'overlapPolicy');
          patch['overlapPolicy'] =
            op === 'cancel_previous' ? 'cancel_previous' : op === 'allow' ? 'allow' : 'skip';
        }
        if ('misfire_policy' in body || 'misfirePolicy' in body) {
          const mp = strField(body, 'misfire_policy', 'misfirePolicy');
          patch['misfirePolicy'] = mp === 'run_once' ? 'run_once' : 'skip_stale';
        }
        if ('max_daily_runs' in body || 'maxDailyRuns' in body) {
          patch['maxDailyRuns'] = numField(body, 'max_daily_runs', 'maxDailyRuns');
        }
        if ('daily_token_budget' in body || 'dailyTokenBudget' in body) {
          patch['dailyTokenBudget'] = numField(body, 'daily_token_budget', 'dailyTokenBudget') ?? null;
        }
        if ('max_consecutive_failures' in body || 'maxConsecutiveFailures' in body) {
          patch['maxConsecutiveFailures'] = numField(
            body,
            'max_consecutive_failures',
            'maxConsecutiveFailures',
          );
        }

        const updated = dispatcher.updateSchedule(
          scheduleId,
          patch as Parameters<typeof dispatcher.updateSchedule>[1],
          tenantId,
        );
        if (!updated) {
          sendJson(res, 404, { error: { code: 'schedule_not_found', message: `Schedule not found: ${scheduleId}` } });
        } else {
          sendJson(res, 200, { schedule: updated });
        }
      } catch (err) {
        sendJson(res, 400, {
          error: {
            code: 'invalid_schedule',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
    if (method === 'DELETE') {
      const deleted = dispatcher.deleteSchedule(scheduleId, tenantId);
      if (!deleted) {
        sendJson(res, 404, { error: { code: 'schedule_not_found', message: `Schedule not found: ${scheduleId}` } });
      } else {
        sendJson(res, 200, { deleted: true, scheduleId });
      }
      return true;
    }
  }

  // ---- Persistent Agent Memory ----

  if (method === 'GET' && pathname === '/api/agent-memory') {
    const namespaces = dispatcher.listAgentMemoryNamespaces(tenantId);
    sendJson(res, 200, { namespaces });
    return true;
  }

  const memSearchMatch = pathname.match(/^\/api\/agent-memory\/([^/]+)\/search$/);
  if (method === 'GET' && memSearchMatch?.[1]) {
    const namespace = safeDecodePathSegment(memSearchMatch[1]);
    try {
      const q = url.searchParams.get('q') ?? url.searchParams.get('query') ?? '';
      const kindRaw = url.searchParams.get('kind');
      const kinds: AgentMemoryKind[] | undefined =
        kindRaw === 'cursor' || kindRaw === 'episodic' || kindRaw === 'semantic' || kindRaw === 'rule'
          ? [kindRaw]
          : undefined;
      const includeProposed = url.searchParams.get('include_proposed') === '1' || url.searchParams.get('include_proposed') === 'true';
      const hits = dispatcher.searchAgentMemory(namespace, {
        query: q,
        ...(kinds ? { kinds } : {}),
        includeProposed,
        tenantId,
        limit: Number(url.searchParams.get('limit') ?? 10),
      });
      sendJson(res, 200, { namespace, query: q, hits });
    } catch (err) {
      sendJson(res, 400, { error: { code: 'memory_search_failed', message: err instanceof Error ? err.message : String(err) } });
    }
    return true;
  }

  const memRuleConfirmMatch = pathname.match(/^\/api\/agent-memory\/([^/]+)\/rules\/([^/]+)\/confirm$/);
  if (method === 'POST' && memRuleConfirmMatch?.[1] && memRuleConfirmMatch[2]) {
    const namespace = safeDecodePathSegment(memRuleConfirmMatch[1]);
    const entryKey = safeDecodePathSegment(memRuleConfirmMatch[2]);
    const entry = dispatcher.confirmAgentRuleMemory(namespace, entryKey, tenantId);
    if (!entry) {
      sendJson(res, 404, { error: { code: 'memory_not_found', message: 'Rule memory entry not found' } });
    } else {
      sendJson(res, 200, { entry });
    }
    return true;
  }

  const memRulesMatch = pathname.match(/^\/api\/agent-memory\/([^/]+)\/rules$/);
  if (method === 'POST' && memRulesMatch?.[1]) {
    const namespace = safeDecodePathSegment(memRulesMatch[1]);
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    try {
      const ruleText = strField(body, 'rule', 'rule_text', 'ruleText', 'text') ?? '';
      const entry = dispatcher.proposeAgentRuleMemory({
        namespace,
        ruleText,
        entryKey: strField(body, 'entry_key', 'entryKey'),
        source: strField(body, 'source'),
        autoConfirm: body['auto_confirm'] === true || body['autoConfirm'] === true,
        tenantId: tenantId ?? null,
      });
      sendJson(res, 201, { entry });
    } catch (err) {
      sendJson(res, 400, { error: { code: 'invalid_rule_memory', message: err instanceof Error ? err.message : String(err) } });
    }
    return true;
  }

  const memKeyMatch = pathname.match(/^\/api\/agent-memory\/([^/]+)\/([^/]+)$/);
  if (memKeyMatch?.[1] && memKeyMatch[2]) {
    const namespace = safeDecodePathSegment(memKeyMatch[1]);
    const entryKey = safeDecodePathSegment(memKeyMatch[2]);
    if (method === 'GET') {
      const entry = dispatcher.getAgentMemoryEntry(namespace, entryKey, tenantId);
      if (!entry) {
        sendJson(res, 404, { error: { code: 'memory_not_found', message: 'Memory entry not found' } });
      } else {
        sendJson(res, 200, { entry });
      }
      return true;
    }
    if (method === 'PUT') {
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      try {
        const kindRaw = strField(body, 'kind');
        const kind: AgentMemoryKind =
          kindRaw === 'cursor'
            ? 'cursor'
            : kindRaw === 'semantic'
              ? 'semantic'
              : kindRaw === 'rule'
                ? 'rule'
                : 'episodic';
        const entry = dispatcher.putAgentMemoryEntry({
          namespace,
          entryKey,
          kind,
          value: body['value'] ?? null,
          summary: optStrOrNull(body, 'summary'),
          expiresAt: optStrOrNull(body, 'expires_at', 'expiresAt'),
          tenantId: tenantId ?? null,
        });
        sendJson(res, 200, { entry });
      } catch (err) {
        sendJson(res, 400, {
          error: {
            code: 'invalid_memory_entry',
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return true;
    }
    if (method === 'DELETE') {
      const deleted = dispatcher.deleteAgentMemoryEntry(namespace, entryKey, tenantId);
      sendJson(res, deleted ? 200 : 404, deleted ? { deleted: true } : { error: { code: 'memory_not_found', message: 'Memory entry not found' } });
      return true;
    }
  }

  const memNsMatch = pathname.match(/^\/api\/agent-memory\/([^/]+)$/);
  if (memNsMatch?.[1]) {
    const namespace = safeDecodePathSegment(memNsMatch[1]);
    if (method === 'GET') {
      const kindParam = url.searchParams.get('kind');
      const kind: AgentMemoryKind | undefined =
        kindParam === 'cursor' || kindParam === 'semantic' || kindParam === 'episodic' || kindParam === 'rule'
          ? kindParam
          : undefined;
      const entries = dispatcher.listAgentMemoryEntries(namespace, {
        kind,
        tenantId,
        limit: Number(url.searchParams.get('limit') ?? 100),
      });
      sendJson(res, 200, { namespace, entries });
      return true;
    }
    if (method === 'DELETE') {
      const cleared = dispatcher.clearAgentMemoryNamespace(namespace, tenantId);
      sendJson(res, 200, { namespace, deletedCount: cleared });
      return true;
    }
  }

  return false;
}
