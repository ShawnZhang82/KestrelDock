import type { KestrelDockDispatcher } from '../dispatcher.js';
import type { EditionProfile } from '../edition-profile.js';
import type { NodeCapabilityRequirementSetV1 } from '../node-capability-requirements.js';
import {
  assertArtifactTenantAccess,
  getTenantFilterForPrincipal,
  isPrivilegedArtifactPrincipal,
} from '../tenant-scope.js';
import type { TaskAuditContext } from '../types.js';

export interface McpServerOptions {
  /** Stable Hub signing key used only for possession-based download links. */
  artifactSigningSecret?: string;
  /** Optional public Gateway base URL; when omitted, return a relative /dl path. */
  downloadBaseUrl?: string;
  editionProfile?: EditionProfile;
  readOnly?: boolean;
  allowedWorkspaces?: string[];
  /** Trusted identity and correlation context supplied by the local MCP/HTTP gateway. */
  auditContext?: TaskAuditContext | Partial<TaskAuditContext>;
  /** Verified Federation envelope; supplied only by the authenticated remote gateway. */
  inheritedCapabilityRequirements?: NodeCapabilityRequirementSetV1;
}

export type McpToolCallResult =
  | { content: Array<{ type: 'text'; text: string }> }
  | { isError: true; content: Array<{ type: 'text'; text: string }> };

export interface McpHandlerContext {
  dispatcher: KestrelDockDispatcher;
  options: McpServerOptions;
  editionProfile: EditionProfile;
}

export type McpDomainToolHandler = (
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpHandlerContext,
) => Promise<McpToolCallResult | null>;

export function getMcpTenantFilter(context: Partial<TaskAuditContext> | undefined): string | undefined {
  return getTenantFilterForPrincipal(context);
}

// Global Operations administration remains platform-only. Owner-backed resource reads
// (Incidents, Proposals and Runbook executions) use the authenticated Tenant filter below.
export const PLATFORM_OPERATIONS_ONLY_TOOLS = new Set([
  'list_nodes', 'run_node_shell', 'bootstrap_vps_node',
  'storage_growth', 'retention_status', 'retention_plan',
  'retention_get_policy', 'retention_set_policy', 'retention_clear_policy',
  'list_federated_metric_samples', 'get_metric_definitions', 'list_metric_samples',
  'list_operation_runbooks', 'run_readonly_operation_runbook',
  'approve_operation_proposal', 'prepare_role_concurrency_change', 'set_role_concurrency',
  'execute_approved_operation_runbook', 'rollback_approved_operation_runbook',
  'acknowledge_operations_incident', 'resolve_operations_incident',
]);

// Agent Registry is a global platform catalog without per-Tenant ownership.
// Keep inspection and version/rollout administration platform-only until
// registry entries gain an explicit Tenant ownership contract.
export const PLATFORM_AGENT_REGISTRY_ONLY_TOOLS = new Set([
  'list_agents', 'get_agent_capability_profile', 'list_agent_versions',
  'upsert_agent', 'register_agent_version', 'activate_agent_version', 'rollback_agent_version',
  'set_agent_rollout_policy', 'deprecate_agent_version',
  'get_agent_registry_events', 'plan_agent_route', 'get_agent_quality_report',
]);

export function assertMcpTaskAccess(
  task: { audit_context?: Partial<TaskAuditContext> | null } | null,
  context: Partial<TaskAuditContext> | undefined,
): void {
  if (!task) throw new Error('task_not_found');
  assertArtifactTenantAccess(task.audit_context ?? null, context);
}

export function assertMcpTraceAccess(
  dispatcher: KestrelDockDispatcher,
  traceId: string,
  context: Partial<TaskAuditContext> | undefined,
): void {
  if (isPrivilegedArtifactPrincipal(context)) return;
  const matchingTasks = dispatcher.stateStore.listAllTasks()
    .filter((task) => task.auditContext?.traceId === traceId);
  if (matchingTasks.length === 0
    || matchingTasks.some((task) => {
      try {
        assertArtifactTenantAccess(task.auditContext ?? null, context);
        return false;
      } catch {
        return true;
      }
    })) {
    throw new Error('trace_not_found');
  }
}

export function jsonText(payload: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

/** Compact TaskView serializer for default (verbose=false) MCP responses. */
export function compactTaskView(view: Record<string, unknown>): Record<string, unknown> {
  const metrics = view['metrics'] && typeof view['metrics'] === 'object'
    ? view['metrics'] as Record<string, unknown>
    : undefined;
  return {
    run_id: view['run_id'],
    node_id: view['node_id'],
    ...(view['work_mode'] !== undefined ? { work_mode: view['work_mode'] } : {}),
    ...(view['project_id'] ? { project_id: view['project_id'] } : {}),
    ...(view['batch_id'] ? { batch_id: view['batch_id'] } : {}),
    role: view['role'],
    status: view['status'],
    fulfillment: view['fulfillment'],
    execution_mode: view['execution_mode'],
    degradation_reason: view['degradation_reason'],
    fallback_plan_id: view['fallback_plan_id'],
    ...((view['audit'] && typeof view['audit'] === 'object'
      && typeof (view['audit'] as Record<string, unknown>)['resolvedWorkerRef'] === 'string')
      ? {
          worker: {
            workerRef: (view['audit'] as Record<string, unknown>)['resolvedWorkerRef'],
            workerId: (view['audit'] as Record<string, unknown>)['resolvedWorkerId'] ?? null,
            selectionReason: (view['audit'] as Record<string, unknown>)['workerSelectionReason'] ?? null,
          },
        }
      : {}),
    ...(view['queue_position'] != null ? { queue_position: view['queue_position'] } : {}),
    ...(view['poll_after_ms'] != null ? { poll_after_ms: view['poll_after_ms'] } : {}),
    summary: view['summary'],
    ...(view['result'] !== undefined ? { result: view['result'] } : {}),
    ...(view['error'] != null ? { error: view['error'] } : {}),
    ...(Array.isArray(view['artifacts']) && view['artifacts'].length > 0 ? { artifacts: view['artifacts'] } : {}),
    ...(Array.isArray(view['output_files']) && view['output_files'].length > 0 ? { output_files: view['output_files'] } : {}),
    ...(metrics ? {
      metrics: {
        ...(metrics['runtimeMs'] !== undefined ? { runtimeMs: metrics['runtimeMs'] } : {}),
        ...(metrics['turns'] !== undefined ? { turns: metrics['turns'] } : {}),
        ...(metrics['toolCalls'] !== undefined ? { toolCalls: metrics['toolCalls'] } : {}),
        ...(metrics['modelCalls'] !== undefined ? { modelCalls: metrics['modelCalls'] } : {}),
        ...(metrics['totalMs'] !== undefined ? { totalMs: metrics['totalMs'] } : {}),
      },
    } : {}),
  };
}

/** Compact list_nodes serializer for default (verbose=false) MCP responses. */
export function compactListNodesResult(res: Record<string, unknown>): Record<string, unknown> {
  const nodes = Array.isArray(res['nodes']) ? res['nodes'] : [];
  const localObj =
    res['local'] && typeof res['local'] === 'object' ? (res['local'] as Record<string, unknown>) : undefined;
  const localNodeId = res['local_node_id'] ?? localObj?.['node_id'];
  return {
    ...(localNodeId !== undefined ? { local_node_id: localNodeId } : {}),
    ...(res['checked_at'] !== undefined ? { checked_at: res['checked_at'] } : {}),
    nodes: nodes.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const node = item as Record<string, unknown>;
      const info =
        node['info'] && typeof node['info'] === 'object' ? (node['info'] as Record<string, unknown>) : undefined;
      const rawRoles = Array.isArray(node['enabled_roles'])
        ? node['enabled_roles']
        : Array.isArray(info?.['enabled_roles'])
          ? (info['enabled_roles'] as unknown[])
          : undefined;
      const version = node['version'] ?? info?.['version'];
      const pressureLevel = node['pressure_level'] ?? info?.['pressure_level'];
      const backendsOk = node['backends_ok'] ?? info?.['backends_ok'];
      const device = node['device'] ?? info?.['device'];
      const workerSlots = node['worker_slots'] ?? (info?.['worker_health'] && typeof info['worker_health'] === 'object'
        ? (info['worker_health'] as Record<string, unknown>)['worker_slots']
        : undefined);
      return {
        id: node['id'],
        ...(node['name'] !== undefined ? { name: node['name'] } : {}),
        ...(node['local'] !== undefined ? { local: node['local'] } : {}),
        online: node['online'],
        ...(node['readonly_only'] !== undefined ? { readonly_only: node['readonly_only'] } : {}),
        ...(node['allow_remote_shell'] !== undefined ? { allow_remote_shell: node['allow_remote_shell'] } : {}),
        ...(node['ops_ssh_enabled'] !== undefined ? { ops_ssh_enabled: node['ops_ssh_enabled'] } : {}),
        ...(node['latency_ms'] !== undefined ? { latency_ms: node['latency_ms'] } : {}),
        ...(version !== undefined ? { version } : {}),
        ...(pressureLevel !== undefined ? { pressure_level: pressureLevel } : {}),
        ...(backendsOk !== undefined ? { backends_ok: backendsOk } : {}),
        ...(device !== undefined ? { device } : {}),
        ...(workerSlots !== undefined ? { worker_slots: workerSlots } : {}),
        ...(rawRoles ? { enabled_roles_count: rawRoles.length, enabled_roles: rawRoles } : {}),
        ...(node['error'] != null ? { error: node['error'] } : {}),
      };
    }),
  };
}

/** Append a normalized, allowlisted operation audit event to the shared local event journal. */
export function recordOperationAuditEvent(
  dispatcher: KestrelDockDispatcher,
  sourceEventType: string,
  proposalId: string,
  details: Record<string, unknown>,
): void {
  dispatcher.stateStore.recordOperationsEvent({
    sourceEventType,
    nodeId: dispatcher.nodeFederation.localNodeId,
    resource: { kind: 'system', id: proposalId },
    details: { proposalId, ...details },
  });
}

export function errorResult(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          { error: { code, message, ...(details ? { details } : {}) } },
          null,
          2,
        ),
      },
    ],
  };
}

export function getTrustedApprovalActor(options: McpServerOptions): string | null {
  if (getMcpTenantFilter(options.auditContext) !== undefined) return null;
  const actorId = options.auditContext?.initiatorId;
  if (options.readOnly || options.auditContext?.initiator !== 'remote_mcp'
    || typeof actorId !== 'string' || actorId === 'explicit'
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(actorId)) return null;
  return actorId;
}
