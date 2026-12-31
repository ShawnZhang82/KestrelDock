import {
  errorResult,
  getMcpTenantFilter,
  jsonText,
  type McpHandlerContext,
  type McpToolCallResult,
} from '../context.js';

export async function handleAgentScheduleTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpHandlerContext,
): Promise<McpToolCallResult | null> {
  const { dispatcher, options } = ctx;
  switch (toolName) {
    case 'list_agents': {
      const enabledOnly = args['enabled_only'] === true;
      const explicitOnly = args['explicit_only'] === true;
      return jsonText({ agents: dispatcher.listAgents({ enabledOnly, explicitOnly }) });
    }

    case 'get_agent_capability_profile': {
      const agentId = typeof args['agent_id'] === 'string' ? args['agent_id'] : '';
      if (!agentId) return errorResult('invalid_request', 'Missing agent_id');
      const profile = await dispatcher.getAgentCapabilityProfile(agentId, {
        verify: args['verify'] === true,
        version: typeof args['version'] === 'string' ? args['version'] : undefined,
      });
      if (!profile) return errorResult('not_found', `Agent not found: ${agentId}`);
      return jsonText(profile);
    }

    case 'list_agent_versions': {
      const agentId = typeof args['agent_id'] === 'string' ? args['agent_id'] : '';
      const versions = agentId ? dispatcher.listAgentVersions(agentId) : [];
      return versions.length ? jsonText({ versions }) : errorResult('not_found', 'Agent not found');
    }

    case 'upsert_agent': {
      if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Agent mutation is blocked on read-only endpoints');
      const id = typeof args['id'] === 'string' ? args['id'].trim() : '';
      const role = typeof args['role'] === 'string' ? args['role'].trim() : '';
      if (!id || !role) return errorResult('invalid_request', 'Missing id or role');
      const entry = dispatcher.upsertAgent({
        id,
        role,
        ...(typeof args['version'] === 'string' ? { version: args['version'] } : {}),
        ...(typeof args['owner'] === 'string' ? { owner: args['owner'] } : {}),
        ...(typeof args['enabled'] === 'boolean' ? { enabled: args['enabled'] } : {}),
        ...(typeof args['description'] === 'string' ? { description: args['description'] } : {}),
      });
      return jsonText({ agent: entry });
    }

    case 'register_agent_version': {
      if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Agent version registration is blocked on read-only endpoints');
      const agentId = typeof args['agent_id'] === 'string' ? args['agent_id'] : '';
      if (!agentId) return errorResult('invalid_request', 'Missing agent_id');
      try {
        const releaseInput = {
          id: agentId,
          version: args['version'],
          owner: args['owner'],
          role: args['role'],
          enabled: args['enabled'],
          description: args['description'],
          compatibility: args['compatibility'],
        };
        const release = dispatcher.registerAgentVersion(agentId, releaseInput, 'mcp_client');
        return jsonText({ release });
      } catch {
        return errorResult('agent_release_invalid', 'Agent release is invalid or immutable');
      }
    }

    case 'activate_agent_version': {
      if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Agent version activation is blocked on read-only endpoints');
      const agentId = typeof args['agent_id'] === 'string' ? args['agent_id'] : '';
      const version = typeof args['version'] === 'string' ? args['version'] : '';
      const reason = typeof args['reason'] === 'string' ? args['reason'] : '';
      try {
        return jsonText({ agent: dispatcher.activateAgentVersion(agentId, version, reason, 'mcp_client') });
      } catch {
        return errorResult('agent_version_activation_rejected', 'Agent version activation was rejected');
      }
    }

    case 'rollback_agent_version': {
      if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Agent version rollback is blocked on read-only endpoints');
      const agentId = typeof args['agent_id'] === 'string' ? args['agent_id'] : '';
      const version = typeof args['version'] === 'string' ? args['version'] : '';
      const reason = typeof args['reason'] === 'string' ? args['reason'] : '';
      try {
        return jsonText({ agent: dispatcher.rollbackAgentVersion(agentId, version, reason, 'mcp_client', args['allow_deprecated'] === true) });
      } catch {
        return errorResult('agent_version_rollback_rejected', 'Agent version rollback was rejected');
      }
    }

    case 'set_agent_rollout_policy': {
      if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Agent rollout policy changes are blocked on read-only endpoints');
      const agentId = typeof args['agent_id'] === 'string' ? args['agent_id'] : '';
      try {
        return jsonText({ policy: dispatcher.setAgentRolloutPolicy(agentId, args['policy'], 'mcp_client') });
      } catch {
        return errorResult('agent_rollout_rejected', 'Agent rollout policy was rejected');
      }
    }

    case 'deprecate_agent_version': {
      if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Agent version deprecation is blocked on read-only endpoints');
      const agentId = typeof args['agent_id'] === 'string' ? args['agent_id'] : '';
      const version = typeof args['version'] === 'string' ? args['version'] : '';
      const note = typeof args['note'] === 'string' ? args['note'] : '';
      try {
        return jsonText({ version: dispatcher.deprecateAgentVersion(agentId, version, note, 'mcp_client') });
      } catch {
        return errorResult('agent_version_deprecation_rejected', 'Agent version deprecation was rejected');
      }
    }

    case 'get_agent_registry_events': {
      const agentId = typeof args['agent_id'] === 'string' ? args['agent_id'] : '';
      if (!agentId) return errorResult('invalid_request', 'Missing agent_id');
      try {
        return jsonText(dispatcher.getAgentRegistryEvents(agentId, Number(args['limit'] ?? 100), Number(args['after_id'] ?? 0)));
      } catch {
        return errorResult('not_found', 'Agent registry audit entry not found');
      }
    }

    case 'plan_agent_route': {
      const plan = await dispatcher.planAgentRoute(args);
      return jsonText(plan);
    }

    case 'get_agent_quality_report': {
      try {
        return jsonText(dispatcher.getAgentQualityReport(args));
      } catch {
        return errorResult('invalid_agent_quality_query', 'Agent quality report options are invalid');
      }
    }

    case 'create_agent_workflow': {
      if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Creating agent workflows is blocked on read-only endpoints');
      if (!args['spec'] || typeof args['spec'] !== 'object' || Array.isArray(args['spec'])) {
        return errorResult('invalid_request', 'create_agent_workflow requires a spec object');
      }
      try {
        return jsonText(dispatcher.createAgentWorkflow(args['spec'], options.auditContext));
      } catch {
        return errorResult('invalid_agent_workflow', 'Agent workflow specification is invalid');
      }
    }

    case 'get_agent_workflow': {
      const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
      const workflow = workflowId ? dispatcher.getAgentWorkflow(workflowId, getMcpTenantFilter(options.auditContext)) : null;
      return workflow ? jsonText(workflow) : errorResult('not_found', 'Agent workflow not found');
    }

    case 'list_agent_workflows': {
      const limit = typeof args['limit'] === 'number' ? args['limit'] : 50;
      return jsonText({ workflows: dispatcher.listAgentWorkflows(limit, getMcpTenantFilter(options.auditContext)) });
    }

    case 'wait_for_agent_workflow': {
      const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
      const timeoutSeconds = typeof args['timeout_seconds'] === 'number' ? args['timeout_seconds'] : 25;
      const workflow = workflowId ? await dispatcher.waitForAgentWorkflow(workflowId, timeoutSeconds, getMcpTenantFilter(options.auditContext)) : null;
      return workflow ? jsonText(workflow) : errorResult('not_found', 'Agent workflow not found');
    }

    case 'resume_agent_workflow': {
      if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Resuming agent workflows is blocked on read-only endpoints');
      const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
      try {
        const workflow = workflowId ? dispatcher.resumeAgentWorkflow(workflowId, getMcpTenantFilter(options.auditContext)) : null;
        return workflow ? jsonText(workflow) : errorResult('not_found', 'Agent workflow not found');
      } catch {
        return errorResult('workflow_not_resumable', 'Agent workflow is not resumable');
      }
    }

    case 'cancel_agent_workflow': {
      if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Cancelling agent workflows is blocked on read-only endpoints');
      const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
      const workflow = workflowId ? await dispatcher.cancelAgentWorkflow(workflowId, getMcpTenantFilter(options.auditContext)) : null;
      return workflow ? jsonText(workflow) : errorResult('not_found', 'Agent workflow not found');
    }

    case 'get_agent_workflow_events': {
      const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
      const limit = typeof args['limit'] === 'number' ? args['limit'] : 100;
      const afterId = typeof args['after_id'] === 'number' ? args['after_id'] : 0;
      const page = workflowId ? dispatcher.getAgentWorkflowEvents(workflowId, limit, afterId, getMcpTenantFilter(options.auditContext)) : null;
      return page ? jsonText(page) : errorResult('not_found', 'Agent workflow not found');
    }

    case 'list_schedules': {
      const tenantId = getMcpTenantFilter(options.auditContext);
      const schedules = dispatcher.listSchedules({
        tenantId,
        ...(typeof args['enabled'] === 'boolean' ? { enabled: args['enabled'] } : {}),
        ...(args['target_kind'] === 'agent' || args['target_kind'] === 'workflow'
          ? { targetKind: args['target_kind'] }
          : {}),
        ...(args['trigger_kind'] === 'cron' || args['trigger_kind'] === 'interval' || args['trigger_kind'] === 'event'
          ? { triggerKind: args['trigger_kind'] }
          : {}),
        ...(typeof args['limit'] === 'number' ? { limit: args['limit'] } : {}),
      });
      return jsonText({
        scheduler_running: dispatcher.agentScheduler.isRunning(),
        count: schedules.length,
        schedules,
      });
    }

    case 'manage_schedule': {
      const action = typeof args['action'] === 'string' ? args['action'] : '';
      if (options.readOnly && action !== 'runs') {
        return errorResult('readonly_endpoint_violation', `Schedule action '${action}' is blocked on read-only endpoints`);
      }
      const scheduleId = typeof args['schedule_id'] === 'string' ? args['schedule_id'].trim() : '';
      const tenantId = getMcpTenantFilter(options.auditContext);
      try {
        if (action === 'create') {
          const schedule = dispatcher.createSchedule(
            {
              ...(scheduleId ? { scheduleId } : {}),
              name: typeof args['name'] === 'string' ? args['name'] : '',
              ...(typeof args['description'] === 'string' ? { description: args['description'] } : {}),
              ...(typeof args['enabled'] === 'boolean' ? { enabled: args['enabled'] } : {}),
              targetKind: args['target_kind'] === 'workflow' ? 'workflow' : 'agent',
              targetId: typeof args['target_id'] === 'string' ? args['target_id'] : '',
              ...(typeof args['target_version'] === 'string' ? { targetVersion: args['target_version'] } : {}),
              ...(typeof args['task_prompt'] === 'string' ? { taskPrompt: args['task_prompt'] } : {}),
              ...(args['inputs'] && typeof args['inputs'] === 'object' && !Array.isArray(args['inputs'])
                ? { inputs: args['inputs'] as Record<string, unknown> }
                : {}),
              triggerKind:
                args['trigger_kind'] === 'interval'
                  ? 'interval'
                  : args['trigger_kind'] === 'event'
                    ? 'event'
                    : 'cron',
              ...(typeof args['cron_expr'] === 'string' ? { cronExpr: args['cron_expr'] } : {}),
              ...(typeof args['interval_seconds'] === 'number' ? { intervalSeconds: args['interval_seconds'] } : {}),
              ...(typeof args['event_type'] === 'string' ? { eventType: args['event_type'] } : {}),
              ...(typeof args['timezone'] === 'string' ? { timezone: args['timezone'] } : {}),
              ...(typeof args['preflight_tool'] === 'string' ? { preflightTool: args['preflight_tool'] } : {}),
              ...(args['preflight_args'] && typeof args['preflight_args'] === 'object' && !Array.isArray(args['preflight_args'])
                ? { preflightArgs: args['preflight_args'] as Record<string, unknown> }
                : {}),
              ...(typeof args['memory_namespace'] === 'string' ? { memoryNamespace: args['memory_namespace'] } : {}),
              ...(args['overlap_policy'] === 'skip' || args['overlap_policy'] === 'cancel_previous' || args['overlap_policy'] === 'allow'
                ? { overlapPolicy: args['overlap_policy'] }
                : {}),
              ...(args['misfire_policy'] === 'skip_stale' || args['misfire_policy'] === 'run_once'
                ? { misfirePolicy: args['misfire_policy'] }
                : {}),
              ...(typeof args['max_daily_runs'] === 'number' ? { maxDailyRuns: args['max_daily_runs'] } : {}),
              ...(typeof args['daily_token_budget'] === 'number' ? { dailyTokenBudget: args['daily_token_budget'] } : {}),
              ...(typeof args['max_consecutive_failures'] === 'number'
                ? { maxConsecutiveFailures: args['max_consecutive_failures'] }
                : {}),
            },
            tenantId,
          );
          return jsonText({ schedule });
        }
        if (!scheduleId) return errorResult('invalid_request', 'schedule_id is required');
        if (action === 'enable' || action === 'disable') {
          const updated = dispatcher.updateSchedule(scheduleId, { enabled: action === 'enable' }, tenantId);
          if (!updated) return errorResult('not_found', `Schedule not found: ${scheduleId}`);
          return jsonText({ schedule: updated });
        }
        if (action === 'reset_circuit') {
          const updated = dispatcher.resetScheduleCircuit(scheduleId, tenantId);
          if (!updated) return errorResult('not_found', `Schedule not found: ${scheduleId}`);
          return jsonText({ schedule: updated });
        }
        if (action === 'delete') {
          const deleted = dispatcher.deleteSchedule(scheduleId, tenantId);
          if (!deleted) return errorResult('not_found', `Schedule not found: ${scheduleId}`);
          return jsonText({ deleted: true, schedule_id: scheduleId });
        }
        if (action === 'runs') {
          const runs = dispatcher.listScheduleRuns(scheduleId, {
            tenantId,
            limit: typeof args['limit'] === 'number' ? args['limit'] : 30,
          });
          return jsonText({ schedule_id: scheduleId, runs });
        }
        if (action === 'update') {
          const updated = dispatcher.updateSchedule(
            scheduleId,
            {
              ...(typeof args['name'] === 'string' ? { name: args['name'] } : {}),
              ...(typeof args['description'] === 'string' ? { description: args['description'] } : {}),
              ...(typeof args['enabled'] === 'boolean' ? { enabled: args['enabled'] } : {}),
              ...(typeof args['task_prompt'] === 'string' ? { taskPrompt: args['task_prompt'] } : {}),
              ...(typeof args['cron_expr'] === 'string' ? { cronExpr: args['cron_expr'] } : {}),
              ...(typeof args['interval_seconds'] === 'number' ? { intervalSeconds: args['interval_seconds'] } : {}),
              ...(typeof args['event_type'] === 'string' ? { eventType: args['event_type'] } : {}),
              ...(typeof args['timezone'] === 'string' ? { timezone: args['timezone'] } : {}),
              ...(typeof args['preflight_tool'] === 'string' ? { preflightTool: args['preflight_tool'] } : {}),
              ...(typeof args['max_daily_runs'] === 'number' ? { maxDailyRuns: args['max_daily_runs'] } : {}),
              ...(typeof args['daily_token_budget'] === 'number' ? { dailyTokenBudget: args['daily_token_budget'] } : {}),
              ...(typeof args['max_consecutive_failures'] === 'number'
                ? { maxConsecutiveFailures: args['max_consecutive_failures'] }
                : {}),
            },
            tenantId,
          );
          if (!updated) return errorResult('not_found', `Schedule not found: ${scheduleId}`);
          return jsonText({ schedule: updated });
        }
        return errorResult('invalid_request', `Unsupported action: ${action}`);
      } catch (err) {
        return errorResult('invalid_schedule', err instanceof Error ? err.message : String(err));
      }
    }

    case 'trigger_schedule': {
      if (options.readOnly) {
        return errorResult('readonly_endpoint_violation', 'Triggering schedules is blocked on read-only endpoints');
      }
      const scheduleId = typeof args['schedule_id'] === 'string' ? args['schedule_id'].trim() : '';
      if (!scheduleId) return errorResult('invalid_request', 'schedule_id is required');
      const tenantId = getMcpTenantFilter(options.auditContext);
      try {
        const run = await dispatcher.triggerScheduleNow(scheduleId, {
          reason: 'manual',
          skipPreflight: args['skip_preflight'] === true,
          forceBypassCircuit: args['force_bypass_circuit'] === true,
          ...(args['event_payload'] && typeof args['event_payload'] === 'object' && !Array.isArray(args['event_payload'])
            ? { eventPayload: args['event_payload'] as Record<string, unknown> }
            : {}),
          tenantId,
        });
        return jsonText({ run, schedule: dispatcher.getSchedule(scheduleId, tenantId) });
      } catch (err) {
        return errorResult('trigger_failed', err instanceof Error ? err.message : String(err));
      }
    }

    case 'get_agent_memory': {
      const tenantId = getMcpTenantFilter(options.auditContext);
      const namespace = typeof args['namespace'] === 'string' ? args['namespace'].trim() : '';
      const key = typeof args['key'] === 'string' ? args['key'].trim() : '';
      if (!namespace) {
        return jsonText({ namespaces: dispatcher.listAgentMemoryNamespaces(tenantId) });
      }
      if (key) {
        const entry = dispatcher.getAgentMemoryEntry(namespace, key, tenantId);
        if (!entry) return errorResult('not_found', `Memory entry not found: ${namespace}/${key}`);
        return jsonText({ entry });
      }
      const entries = dispatcher.listAgentMemoryEntries(namespace, {
        ...(args['kind'] === 'cursor' || args['kind'] === 'episodic' || args['kind'] === 'semantic' || args['kind'] === 'rule'
          ? { kind: args['kind'] }
          : {}),
        tenantId,
        limit: typeof args['limit'] === 'number' ? args['limit'] : 50,
      });
      return jsonText({ namespace, count: entries.length, entries });
    }

    case 'put_agent_memory': {
      if (options.readOnly) {
        return errorResult('readonly_endpoint_violation', 'Agent memory mutations are blocked on read-only endpoints');
      }
      const tenantId = getMcpTenantFilter(options.auditContext);
      const namespace = typeof args['namespace'] === 'string' ? args['namespace'].trim() : '';
      const key = typeof args['key'] === 'string' ? args['key'].trim() : '';
      const action = args['action'] === 'delete' ? 'delete' : 'put';
      if (!namespace || !key) {
        return errorResult('invalid_request', 'namespace and key are required');
      }
      try {
        if (action === 'delete') {
          const deleted = dispatcher.deleteAgentMemoryEntry(namespace, key, tenantId);
          return jsonText({ deleted, namespace, key });
        }
        const entry = dispatcher.putAgentMemoryEntry({
          namespace,
          entryKey: key,
          kind:
            args['kind'] === 'cursor'
              ? 'cursor'
              : args['kind'] === 'semantic'
                ? 'semantic'
                : 'episodic',
          value: args['value'] ?? null,
          summary: typeof args['summary'] === 'string' ? args['summary'] : null,
          expiresAt: typeof args['expires_at'] === 'string' ? args['expires_at'] : null,
          tenantId: tenantId ?? null,
        });
        return jsonText({ entry });
      } catch (err) {
        return errorResult('invalid_memory_entry', err instanceof Error ? err.message : String(err));
      }
    }

    default:
      return null;
  }
}
