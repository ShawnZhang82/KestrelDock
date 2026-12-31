import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { KestrelDockDispatcher } from '../../dispatcher.js';
import { getMcpToolGroup } from '../../mcp-tool-groups.js';
import {
  getMcpTenantFilter,
  PLATFORM_AGENT_REGISTRY_ONLY_TOOLS,
  PLATFORM_OPERATIONS_ONLY_TOOLS,
  type McpServerOptions,
} from '../context.js';
import { buildAgentScheduleToolDefinitions } from './agents-schedules.js';
import { buildCoreTaskToolDefinitions } from './core-tasks.js';
import { buildOpsTelemetryToolDefinitions } from './ops-telemetry.js';
import { buildWorkflowToolDefinitions } from './workflows.js';

export function buildMcpToolDefinitions(
  dispatcher: KestrelDockDispatcher,
  options: McpServerOptions = {},
): Tool[] {
  const enabledGroups = dispatcher.registry
    .listGroups()
    .filter((g) => g.enabled)
    .map((g) => {
      const roles = dispatcher.registry
        .listAll({ group: g.id, enabledOnly: true })
        .filter((r) => !options.readOnly || (r.write_access !== 'isolated_worktree' && (r.write_access !== 'workspace_direct' || r.adapter === 'tool_worker')))
        .map((r) => r.name);
      return `${g.id}:[${roles.join(',')}]`;
    })
    .join('; ');

  const tools: Tool[] = [
    ...buildCoreTaskToolDefinitions(enabledGroups),
    ...buildAgentScheduleToolDefinitions(),
    ...buildWorkflowToolDefinitions(),
    ...buildOpsTelemetryToolDefinitions(options),
  ];

  const tenantScoped = getMcpTenantFilter(options.auditContext) !== undefined;
  const visibleTools = tenantScoped
    ? tools.filter((tool) => !PLATFORM_OPERATIONS_ONLY_TOOLS.has(tool.name)
      && !PLATFORM_AGENT_REGISTRY_ONLY_TOOLS.has(tool.name))
    : tools;
  // Validate the complete catalog before applying principal-specific exposure filtering.
  const uncategorized = tools.map((tool) => tool.name).filter((name) => getMcpToolGroup(name) === null);
  if (uncategorized.length) {
    throw new Error('MCP tools must belong to core/workflow/ops: ' + uncategorized.join(', '));
  }
  return visibleTools;
}
