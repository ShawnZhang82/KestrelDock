/**
 * Complete, compatibility-preserving MCP exposure taxonomy.
 * Group metadata is not an authorization boundary; filtering is deferred to P17.
 */
export type McpToolGroup = 'core' | 'workflow' | 'ops';
export type McpToolGroupCatalog = Readonly<Record<McpToolGroup, readonly string[]>>;

export const MCP_TOOL_GROUPS: McpToolGroupCatalog = Object.freeze({
  core: Object.freeze([
    'list_roles', 'list_nodes', 'manage_project', 'dispatch_task', 'dispatch_batch',
    'wait_for_tasks', 'get_task', 'get_task_events', 'list_tasks', 'cancel_task',
    'get_artifact', 'create_artifact_download_link', 'get_node_capability_snapshot', 'match_node_capability_candidates',
    'list_federated_node_capability_snapshots',
  ]),
  workflow: Object.freeze([
    'list_agents', 'get_agent_capability_profile', 'get_agent_quality_report',
    'list_agent_versions', 'register_agent_version', 'activate_agent_version',
    'rollback_agent_version', 'set_agent_rollout_policy', 'deprecate_agent_version',
    'get_agent_registry_events', 'plan_agent_route', 'create_agent_workflow',
    'get_agent_workflow', 'list_agent_workflows', 'wait_for_agent_workflow',
    'resume_agent_workflow', 'cancel_agent_workflow', 'get_agent_workflow_events',
  ]),
  ops: Object.freeze([
    'storage_growth', 'retention_status', 'retention_plan', 'assets_list', 'assets_verify',
    'assets_duplicates', 'retention_get_policy', 'retention_set_policy', 'retention_clear_policy',
    'list_federated_metric_samples', 'get_metric_definitions', 'list_metric_samples',
    'list_operation_runbooks', 'run_readonly_operation_runbook', 'list_operation_runbook_executions',
    'list_operation_audit_events', 'list_operation_proposals', 'evaluate_operation_proposal',
    'approve_operation_proposal', 'prepare_role_concurrency_change', 'execute_approved_operation_runbook',
    'rollback_approved_operation_runbook', 'list_operations_incidents', 'get_operations_incident',
    'acknowledge_operations_incident', 'resolve_operations_incident', 'get_trace_events',
    'get_trace_timeline',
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
