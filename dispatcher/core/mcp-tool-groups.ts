/**
 * Complete, compatibility-preserving MCP exposure taxonomy.
 * Group metadata is not an authorization boundary; filtering is deferred to P17.
 */
export type McpToolGroup = 'core' | 'workflow' | 'ops';
export type McpToolGroupCatalog = Readonly<Record<McpToolGroup, readonly string[]>>;

export const MCP_TOOL_GROUPS: McpToolGroupCatalog = Object.freeze({
  core: Object.freeze([
    'list_roles', 'list_nodes', 'manage_project', 'run_node_shell', 'bootstrap_vps_node', 'dispatch_task', 'dispatch_batch',
    'wait_for_tasks', 'get_task', 'get_task_events', 'list_tasks', 'cancel_task',
    'get_artifact', 'create_artifact_download_link', 'get_node_capability_snapshot', 'list_agent_directory', 'match_node_capability_candidates',
    'list_federated_node_capability_snapshots',
  ]),
  workflow: Object.freeze([
    'list_agents', 'get_agent_capability_profile', 'get_agent_quality_report',
    'upsert_agent', 'list_agent_versions', 'register_agent_version', 'activate_agent_version',
    'rollback_agent_version', 'set_agent_rollout_policy', 'deprecate_agent_version',
    'get_agent_registry_events', 'plan_agent_route', 'create_agent_workflow',
    'get_agent_workflow', 'list_agent_workflows', 'wait_for_agent_workflow',
    'resume_agent_workflow', 'cancel_agent_workflow', 'get_agent_workflow_events',
    'list_workflows', 'validate_workflow', 'manage_workflow_version',
    'start_workflow_run', 'get_workflow_run', 'list_workflow_runs', 'wait_for_workflow_run',
    'list_pending_approvals', 'get_workflow_approval_context',
    'approve_workflow_stage', 'get_workflow_artifact_lineage',
    'export_workflow_bundle', 'inspect_workflow_bundle',
    'install_workflow_bundle', 'uninstall_workflow_bundle',
    'get_workflow_fleet_readiness', 'sync_workflow_tools',
    'pull_workflow_tool_from_node',
    'list_schedules', 'manage_schedule', 'trigger_schedule',
    'get_agent_memory', 'put_agent_memory',
  ]),
  ops: Object.freeze([
    'storage_growth', 'retention_status', 'retention_plan', 'assets_list', 'assets_verify',
    'assets_duplicates', 'retention_get_policy', 'retention_set_policy', 'retention_clear_policy',
    'list_federated_metric_samples', 'get_metric_definitions', 'list_metric_samples',
    'list_operation_runbooks', 'run_readonly_operation_runbook', 'list_operation_runbook_executions',
    'list_operation_audit_events', 'list_operation_proposals', 'evaluate_operation_proposal',
    'approve_operation_proposal', 'prepare_role_concurrency_change', 'set_role_concurrency', 'execute_approved_operation_runbook',
    'rollback_approved_operation_runbook', 'list_operations_incidents', 'get_operations_incident',
    'acknowledge_operations_incident', 'resolve_operations_incident', 'get_trace_events',
    'get_trace_timeline',
    'ops_fleet_snapshot', 'ops_node_diagnostics', 'ops_hub_cache_audit', 'ops_execute_action',
  ]),
});

const MCP_TOOL_GROUP_BY_NAME: Readonly<Record<string, McpToolGroup>> = Object.freeze(
  Object.fromEntries(
    Object.entries(MCP_TOOL_GROUPS).flatMap(([group, names]) =>
      names.map((name) => [name, group as McpToolGroup]),
    ),
  ),
);

export function getMcpToolGroup(toolName: string): McpToolGroup | null {
  return MCP_TOOL_GROUP_BY_NAME[toolName] ?? null;
}

export const LEGACY_AGENT_WORKFLOW_MCP_TOOLS: readonly string[] = Object.freeze([
  'get_agent_workflow',
  'list_agent_workflows',
  'wait_for_agent_workflow',
  'resume_agent_workflow',
  'cancel_agent_workflow',
  'get_agent_workflow_events',
]);

export function filterMcpToolDefinitions<T extends { name: string }>(
  tools: readonly T[],
  enabledGroups?: readonly string[] | 'all',
  options?: { excludeLegacyAgentWorkflows?: boolean },
): T[] {
  const legacySet = options?.excludeLegacyAgentWorkflows ? new Set(LEGACY_AGENT_WORKFLOW_MCP_TOOLS) : null;
  const applyLegacyFilter = (list: T[]): T[] => (legacySet ? list.filter((tool) => !legacySet.has(tool.name)) : list);
  if (!enabledGroups || enabledGroups === 'all' || enabledGroups.length === 0) {
    return applyLegacyFilter([...tools]);
  }
  const normalized = new Set(enabledGroups.map((g) => g.trim().toLowerCase()).filter(Boolean));
  if (normalized.size === 0 || normalized.has('all') || normalized.has('*')) {
    return applyLegacyFilter([...tools]);
  }
  return applyLegacyFilter(tools.filter((tool) => {
    const group = getMcpToolGroup(tool.name);
    return group !== null && normalized.has(group);
  }));
}

export function assertMcpToolGroupCoverage(
  toolNames: readonly string[],
  groups: McpToolGroupCatalog = MCP_TOOL_GROUPS,
): void {
  const duplicates = toolNames.filter((name, index) => toolNames.indexOf(name) !== index);
  const catalogNames = Object.values(groups).flat();
  const uniqueCatalogNames = new Set(catalogNames);
  const missing = toolNames.filter((name) => !uniqueCatalogNames.has(name));
  const unknown = catalogNames.filter((name) => !toolNames.includes(name));
  const catalogDuplicates = catalogNames.filter((name, index) => catalogNames.indexOf(name) !== index);
  if (duplicates.length || missing.length || unknown.length || catalogDuplicates.length) {
    throw new Error([
      ...(duplicates.length ? ['Duplicate MCP definitions: ' + [...new Set(duplicates)].join(', ')] : []),
      ...(missing.length ? ['Uncategorized MCP tools: ' + missing.join(', ')] : []),
      ...(unknown.length ? ['Catalog entries without a tool definition: ' + unknown.join(', ')] : []),
      ...(catalogDuplicates.length ? ['MCP tools assigned to multiple groups: ' + [...new Set(catalogDuplicates)].join(', ')] : []),
    ].join('; '));
  }
}
