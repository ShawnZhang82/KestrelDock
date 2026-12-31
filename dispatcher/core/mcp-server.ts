import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type { KestrelDockDispatcher } from './dispatcher.js';
import { LifecycleManager } from './lifecycle-manager.js';
import {
  DEFAULT_GROWTH_DAYS,
  MAX_GROWTH_DAYS,
  MIN_GROWTH_DAYS,
  StorageSnapshotStore,
} from './storage-snapshot.js';
import { RunAssetRegistry, type RunAssetKind } from './run-asset-registry.js';
import { createArtifactDownloadToken } from './artifact-download-token.js';
import { parseFederatedRunId } from './node-federation.js';
import { filterMcpToolDefinitions, getMcpToolGroup } from './mcp-tool-groups.js';
import { splitRoleDefinition } from './role-layers.js';
import { getRuntimeEditionProfile, type EditionProfile } from './edition-profile.js';
import { clearLifecyclePolicy, readLifecyclePolicy, setLifecyclePolicy } from './lifecycle-policy.js';
import { evaluateOperationProposalPolicy, fingerprintOperationProposal, OPERATION_PROPOSAL_POLICY_VERSION } from './operation-proposal-policy.js';
import { executeReadOnlyOperationRunbook, listReadOnlyOperationRunbooks } from './operation-runbooks.js';
import { executeApprovedRoleConcurrencyChange, prepareRoleConcurrencyChangeProposal, rollbackRoleConcurrencyRunbook } from './operation-runbooks.js';
import {
  buildHubAuthoritativeFleetSnapshot,
  buildHubCacheAudit,
  buildHubNodeDiagnostics,
  evaluateOpsActionPreview,
  executeOpsRemediateCore,
} from './ops-fleet-service.js';
import { buildOpsReleaseDryRun } from './ops-host-adapter.js';
import { OPS_ACTION_KINDS } from './ops-types.js';
import { redactSensitiveText } from './secret-hygiene.js';
import { PolicyViolationError } from './policy.js';
import { QueueBackpressureError } from './scheduler.js';
import type { TaskAuditContext, TaskStatus } from './types.js';
import type { NodeCapabilityRequirementSetV1 } from './node-capability-requirements.js';
import {
  assertArtifactTenantAccess,
  getAuditTenantId,
  isPrivilegedArtifactPrincipal,
  getTenantFilterForPrincipal,
} from './tenant-scope.js';
import { OPERATIONS_INCIDENT_RESOLUTION_CODES, type OperationsIncidentQuery, type OperationsIncidentResolutionCode } from './operations-incidents.js';
import { KESTRELDOCK_VERSION } from './version.js';

function getMcpTenantFilter(context: Partial<TaskAuditContext> | undefined): string | undefined {
  return getTenantFilterForPrincipal(context);
}

// Global Operations administration remains platform-only. Owner-backed resource reads
// (Incidents, Proposals and Runbook executions) use the authenticated Tenant filter below.
const PLATFORM_OPERATIONS_ONLY_TOOLS = new Set([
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
const PLATFORM_AGENT_REGISTRY_ONLY_TOOLS = new Set([
  'list_agents', 'get_agent_capability_profile', 'list_agent_versions',
  'upsert_agent', 'register_agent_version', 'activate_agent_version', 'rollback_agent_version',
  'set_agent_rollout_policy', 'deprecate_agent_version',
  'get_agent_registry_events', 'plan_agent_route', 'get_agent_quality_report',
]);

function assertMcpTaskAccess(
  task: { audit_context?: Partial<TaskAuditContext> | null } | null,
  context: Partial<TaskAuditContext> | undefined,
): void {
  if (!task) throw new Error('task_not_found');
  assertArtifactTenantAccess(task.audit_context ?? null, context);
}

function assertMcpTraceAccess(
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

function jsonText(payload: unknown): { content: Array<{ type: 'text'; text: string }> } {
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
  return {
    ...(res['local_node_id'] !== undefined ? { local_node_id: res['local_node_id'] } : {}),
    ...(res['checked_at'] !== undefined ? { checked_at: res['checked_at'] } : {}),
    nodes: nodes.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const node = item as Record<string, unknown>;
      const enabledRoles = Array.isArray(node['enabled_roles']) ? node['enabled_roles'] : undefined;
      return {
        id: node['id'],
        ...(node['name'] !== undefined ? { name: node['name'] } : {}),
        ...(node['local'] !== undefined ? { local: node['local'] } : {}),
        online: node['online'],
        ...(node['latency_ms'] !== undefined ? { latency_ms: node['latency_ms'] } : {}),
        ...(node['version'] !== undefined ? { version: node['version'] } : {}),
        ...(node['pressure_level'] !== undefined ? { pressure_level: node['pressure_level'] } : {}),
        ...(node['backends_ok'] !== undefined ? { backends_ok: node['backends_ok'] } : {}),
        ...(node['device'] !== undefined ? { device: node['device'] } : {}),
        ...(node['worker_slots'] !== undefined ? { worker_slots: node['worker_slots'] } : {}),
        ...(enabledRoles ? { enabled_roles_count: enabledRoles.length, enabled_roles: enabledRoles } : {}),
        ...(node['error'] != null ? { error: node['error'] } : {}),
      };
    }),
  };
}

/** Append a normalized, allowlisted operation audit event to the shared local event journal. */
function recordOperationAuditEvent(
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

function errorResult(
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

export interface McpServerOptions {
  /** Stable Hub signing key used only for possession-based download links. */
  artifactSigningSecret?: string;
  /** Optional public Gateway base URL; when omitted, return a relative /dl path. */
  downloadBaseUrl?: string;
  editionProfile?: EditionProfile;
  readOnly?: boolean;
  allowedWorkspaces?: string[];
  /** Trusted identity and correlation context supplied by the local MCP/HTTP gateway. */
  auditContext?: import('./types.js').TaskAuditContext | Partial<import('./types.js').TaskAuditContext>;
  /** Verified Federation envelope; supplied only by the authenticated remote gateway. */
  inheritedCapabilityRequirements?: NodeCapabilityRequirementSetV1;
}

function getTrustedApprovalActor(options: McpServerOptions): string | null {
  if (getMcpTenantFilter(options.auditContext) !== undefined) return null;
  const actorId = options.auditContext?.initiatorId;
  if (options.readOnly || options.auditContext?.initiator !== 'remote_mcp'
    || typeof actorId !== 'string' || actorId === 'explicit'
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(actorId)) return null;
  return actorId;
}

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
    {
      name: 'list_roles',
      description:
        'List available KestrelDock local role groups and roles (with descriptions, adapters, and capabilities). ' +
        'Use this to discover domain-specific roles across enabled groups (e.g. coding, general, office, copywriting, data-analysis, video, or user custom groups).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          group: {
            type: 'string',
            description: 'Optional group ID to filter roles (e.g. coding, office, copywriting, data-analysis, video).',
          },
          include_disabled: {
            type: 'boolean',
            default: false,
            description: 'Include disabled groups or roles in output.',
          },
        },
      },
    },
    {
      name: 'list_agents',
      description: 'List versioned Agent identities, ownership, role mapping, enablement and platform compatibility. Execution permissions remain defined by the referenced Role.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled_only: { type: 'boolean', default: false },
          explicit_only: {
            type: 'boolean',
            default: false,
            description: 'When true, return only explicitly registered custom Agents (excluding implicit builtin_role and role_alias entries).',
          },
        },
      },
    },
    {
      name: 'get_agent_capability_profile',
      description: 'Return an Agent capability profile with separate Role-derived declarations and runtime verification evidence. Set verify=true to actively probe configured MCP tools and Backend health/model availability.',
      inputSchema: {
        type: 'object',
        required: ['agent_id'],
        additionalProperties: false,
        properties: {
          agent_id: { type: 'string' },
          version: { type: 'string', description: 'Optional exact immutable Agent release version.' },
          verify: { type: 'boolean', default: false },
        },
      },
    },
    {
      name: 'get_agent_quality_report',
      description: 'Get evidence-based local Agent quality cohorts for a bounded window. Metrics are sample-size gated; no rankings, inferred cost or task-level resource estimates are produced.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          days: { type: 'integer', minimum: 1, maximum: 365, default: 30 },
          agent_id: { type: 'string' },
          task_class: { type: 'string' },
          difficulty_band: { type: 'string', enum: ['low', 'medium', 'high', 'unclassified'] },
          min_sample_size: { type: 'integer', minimum: 5, maximum: 100, default: 10 },
          limit: { type: 'integer', minimum: 100, maximum: 5000, default: 2000 },
        },
      },
    },
    {
      name: 'list_agent_versions',
      description: 'List immutable stored releases, active version, compatibility, deprecation and rollout-candidate state for a custom Agent or built-in alias.',
      inputSchema: { type: 'object', required: ['agent_id'], additionalProperties: false, properties: { agent_id: { type: 'string' } } },
    },
    {
      name: 'upsert_agent',
      description: 'Directly create or update a custom Agent in-place with hot reload and automatic backup (no SemVer bump or separate activation required).',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object' as const,
        required: ['id', 'role'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 48 },
          role: { type: 'string', minLength: 3, maxLength: 97 },
          version: { type: 'string', minLength: 5, maxLength: 64 },
          owner: { type: 'string', minLength: 1, maxLength: 128 },
          enabled: { type: 'boolean' },
          description: { type: 'string', maxLength: 512 },
        },
      },
    },
    {
      name: 'register_agent_version',
      description: 'Append a new immutable Agent release. Registration does not activate it. Existing release versions cannot be overwritten.',
      inputSchema: {
        type: 'object', required: ['agent_id', 'version', 'owner', 'role'], additionalProperties: false,
        properties: {
          agent_id: { type: 'string' }, version: { type: 'string' }, owner: { type: 'string' }, role: { type: 'string' },
          enabled: { type: 'boolean', default: true }, description: { type: 'string' },
          compatibility: { type: 'object', additionalProperties: false, properties: {
            platforms: { type: 'array', items: { type: 'string', enum: ['linux', 'darwin', 'win32'] } },
            architectures: { type: 'array', items: { type: 'string' } },
          } },
        },
      },
    },
    {
      name: 'activate_agent_version',
      description: 'Switch the active Agent release for new tasks. A reason is required; in-flight tasks retain their version snapshot.',
      inputSchema: { type: 'object', required: ['agent_id', 'version', 'reason'], additionalProperties: false, properties: { agent_id: { type: 'string' }, version: { type: 'string' }, reason: { type: 'string', minLength: 3, maxLength: 512 } } },
    },
    {
      name: 'rollback_agent_version',
      description: 'Rollback new dispatches to an existing release. A reason is required; reactivating a deprecated release requires allow_deprecated=true.',
      inputSchema: { type: 'object', required: ['agent_id', 'version', 'reason'], additionalProperties: false, properties: { agent_id: { type: 'string' }, version: { type: 'string' }, reason: { type: 'string', minLength: 3, maxLength: 512 }, allow_deprecated: { type: 'boolean', default: false } } },
    },
    {
      name: 'set_agent_rollout_policy',
      description: 'Configure staged rollout for new tasks. Percentage rollout salt is generated by the server; allowlist uses trusted initiator IDs resolved by the host, never request-supplied identity.',
      inputSchema: {
        type: 'object', required: ['agent_id', 'policy'], additionalProperties: false,
        properties: {
          agent_id: { type: 'string' },
          policy: { anyOf: [
            { type: 'null' },
            { type: 'object', required: ['strategy', 'candidate_version', 'percentage'], additionalProperties: false, properties: { strategy: { const: 'percentage' }, candidate_version: { type: 'string' }, percentage: { type: 'integer', minimum: 0, maximum: 100 } } },
            { type: 'object', required: ['strategy', 'candidate_version', 'initiator_ids'], additionalProperties: false, properties: { strategy: { const: 'allowlist' }, candidate_version: { type: 'string' }, initiator_ids: { type: 'array', items: { type: 'string' }, maxItems: 500 } } },
          ] },
        },
      },
    },
    {
      name: 'deprecate_agent_version',
      description: 'Mark a non-active release deprecated with a reason note. Deprecated releases cannot receive new traffic unless explicitly reactivated by rollback policy.',
      inputSchema: { type: 'object', required: ['agent_id', 'version', 'note'], additionalProperties: false, properties: { agent_id: { type: 'string' }, version: { type: 'string' }, note: { type: 'string', minLength: 3, maxLength: 512 } } },
    },
    {
      name: 'get_agent_registry_events',
      description: 'Read paginated Agent release/activation/rollback/rollout/deprecation audit events.',
      inputSchema: { type: 'object', required: ['agent_id'], additionalProperties: false, properties: { agent_id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 }, after_id: { type: 'integer', minimum: 0, default: 0 } } },
    },
    {
      name: 'plan_agent_route',
      description: 'Plan an explainable Agent route for a task class and required capabilities. Exact matches win; partial matches are selected only when allow_partial=true. verify=true enables bounded live MCP and Backend evidence probes.',
      inputSchema: {
        type: 'object',
        required: ['task_class'],
        additionalProperties: false,
        properties: {
          task_class: { type: 'string' },
          required_tools: { type: 'array', items: { type: 'string' }, maxItems: 32 },
          required_mcp_tools: { type: 'array', items: { type: 'string' }, maxItems: 32 },
          backend: { type: 'string' },
          model_id: { type: 'string' },
          min_context_tokens: { type: 'integer', minimum: 1, maximum: 1000000 },
          allow_partial: { type: 'boolean', default: false },
          verify: { type: 'boolean', default: false },
        },
      },
    },
    {
      name: 'create_agent_workflow',
      description: 'Create and start a bounded Agent DAG workflow. The spec is strictly validated; each node must pin an Agent or provide Agent requirements. Returns immediately with a workflow ID.',
      inputSchema: {
        type: 'object',
        required: ['spec'],
        additionalProperties: false,
        properties: { spec: { type: 'object', additionalProperties: true } },
      },
    },
    {
      name: 'get_agent_workflow',
      description: 'Get a workflow status, persisted specification, and per-node execution state.',
      inputSchema: { type: 'object', required: ['workflow_id'], additionalProperties: false, properties: { workflow_id: { type: 'string' } } },
    },
    {
      name: 'list_agent_workflows',
      description: 'List recent Agent DAG workflows.',
      inputSchema: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 } } },
    },
    {
      name: 'wait_for_agent_workflow',
      description: 'Wait briefly for a workflow to progress or finish, then return current node states.',
      inputSchema: { type: 'object', required: ['workflow_id'], additionalProperties: false, properties: { workflow_id: { type: 'string' }, timeout_seconds: { type: 'integer', minimum: 0, maximum: 300, default: 25 } } },
    },
    {
      name: 'resume_agent_workflow',
      description: 'Explicitly continue an interrupted/partial workflow. Existing child run IDs are never replayed; unknown remote dispatch outcomes fail closed.',
      inputSchema: { type: 'object', required: ['workflow_id'], additionalProperties: false, properties: { workflow_id: { type: 'string' } } },
    },
    {
      name: 'cancel_agent_workflow',
      description: 'Cancel active child tasks and prevent pending workflow nodes from being released.',
      inputSchema: { type: 'object', required: ['workflow_id'], additionalProperties: false, properties: { workflow_id: { type: 'string' } } },
    },
    {
      name: 'get_agent_workflow_events',
      description: 'Read a paginated append-only Agent workflow event history.',
      inputSchema: { type: 'object', required: ['workflow_id'], additionalProperties: false, properties: { workflow_id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 }, after_id: { type: 'integer', minimum: 0, default: 0 } } },
    },
    {
      name: 'list_workflows',
      description: 'List versioned P15 Workflows in the catalog with active/latest version and lifecycle states.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    },
    {
      name: 'validate_workflow',
      description: 'Validate a typed P15 WorkflowDefinitionV1 (graph, schemas, permissions, node requirements) and optionally resolve P13.7 placement without executing.',
      inputSchema: {
        type: 'object',
        required: ['definition'],
        additionalProperties: false,
        properties: {
          definition: { type: 'object', additionalProperties: true },
          resolve_placement: { type: 'boolean', default: false },
        },
      },
    },
    {
      name: 'manage_workflow_version',
      description: 'Manage versioned P15 Workflow lifecycle: create_draft, update_draft, validate, publish, deprecate, archive, rollback, or list_versions.',
      inputSchema: {
        type: 'object',
        required: ['action', 'workflow_id'],
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['create_draft', 'update_draft', 'validate', 'publish', 'deprecate', 'archive', 'rollback', 'list_versions'],
          },
          workflow_id: { type: 'string' },
          version: { type: 'string' },
          definition: { type: 'object', additionalProperties: true },
          reason: { type: 'string' },
          allow_breaking_upgrade: { type: 'boolean', default: false },
        },
      },
    },
    {
      name: 'start_workflow_run',
      description: 'Start a version-pinned P15 Workflow run using an immutable snapshot of definitions, bindings, and P13.7 placement evidence.',
      inputSchema: {
        type: 'object',
        required: ['workflow_id'],
        additionalProperties: false,
        properties: {
          workflow_id: { type: 'string' },
          version: { type: 'string' },
          inputs: { type: 'object', additionalProperties: true },
          wait_seconds: { type: 'integer', minimum: 0, maximum: 300, default: 0 },
        },
      },
    },
    {
      name: 'get_workflow_run',
      description: 'Inspect a P15 Workflow run including pinned snapshot, per-stage states, quality gates, artifacts, and optional events.',
      inputSchema: {
        type: 'object',
        required: ['run_id'],
        additionalProperties: false,
        properties: {
          run_id: { type: 'string' },
          include_events: { type: 'boolean', default: false },
        },
      },
    },
    {
      name: 'list_workflow_runs',
      description: 'List recent P15 Workflow runs filtered by workflow_id or status within the caller tenant scope.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          workflow_id: { type: 'string' },
          status: { type: 'string', enum: ['queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled', 'partial'] },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        },
      },
    },
    {
      name: 'wait_for_workflow_run',
      description: 'Wait briefly for a P15 Workflow run to reach a terminal or awaiting_approval state. When paused for human approval, returns compact pending_approvals review packets inline.',
      inputSchema: {
        type: 'object',
        required: ['run_id'],
        additionalProperties: false,
        properties: {
          run_id: { type: 'string' },
          timeout_seconds: { type: 'integer', minimum: 0, maximum: 300, default: 25 },
        },
      },
    },
    {
      name: 'list_pending_approvals',
      description: 'List all P15 Workflow stages currently awaiting human approval along with compact review packets (inputs, scores, issues, artifacts, available actions).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          workflow_id: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        },
      },
    },
    {
      name: 'get_workflow_approval_context',
      description: 'Fetch the compact approval review packet for a paused workflow stage (without dumping the full workflow snapshot), including resolved review inputs, upstream summaries, artifacts, and allowed decision/redo actions.',
      inputSchema: {
        type: 'object',
        required: ['run_id'],
        additionalProperties: false,
        properties: {
          run_id: { type: 'string' },
          stage_id: { type: 'string' },
        },
      },
    },
    {
      name: 'approve_workflow_stage',
      description: 'Approve or reject a paused approval or quality_gate stage on a P15 Workflow run. Supports structured stage decisions, bounded redo_stages, schema-scoped input_overrides, and optional wait_seconds to return the next pending_approvals packet inline.',
      inputSchema: {
        type: 'object',
        required: ['run_id', 'stage_id', 'status'],
        additionalProperties: false,
        properties: {
          run_id: { type: 'string' },
          stage_id: { type: 'string' },
          status: { type: 'string', enum: ['approved', 'rejected'] },
          approver_id: { type: 'string' },
          note: { type: 'string' },
          decisions: { type: 'object', additionalProperties: true },
          redo_stages: { type: 'array', items: { type: 'string' } },
          input_overrides: { type: 'object', additionalProperties: true },
          wait_seconds: { type: 'integer', minimum: 0, maximum: 300, default: 0 },
        },
      },
    },
    {
      name: 'list_schedules',
      description: 'List resident & scheduled Agents/Workflows with status, next wake time, circuit breaker state, and 7-day preflight skip stats.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          target_kind: { type: 'string', enum: ['agent', 'workflow'] },
          trigger_kind: { type: 'string', enum: ['cron', 'interval', 'event'] },
          limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
        },
      },
    },
    {
      name: 'manage_schedule',
      description: 'Create, update, enable/disable, reset circuit breaker, or delete a resident/scheduled Agent or Workflow (Sleep–Wake trigger with optional zero-token preflight_tool and persistent memory_namespace).',
      inputSchema: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['create', 'update', 'delete', 'enable', 'disable', 'reset_circuit', 'runs'] },
          schedule_id: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          enabled: { type: 'boolean' },
          target_kind: { type: 'string', enum: ['agent', 'workflow'] },
          target_id: { type: 'string' },
          target_version: { type: 'string' },
          task_prompt: { type: 'string' },
          inputs: { type: 'object', additionalProperties: true },
          trigger_kind: { type: 'string', enum: ['cron', 'interval', 'event'] },
          cron_expr: { type: 'string' },
          interval_seconds: { type: 'integer', minimum: 30, maximum: 2592000 },
          event_type: { type: 'string' },
          timezone: { type: 'string', default: 'UTC' },
          preflight_tool: { type: 'string' },
          preflight_args: { type: 'object', additionalProperties: true },
          memory_namespace: { type: 'string' },
          overlap_policy: { type: 'string', enum: ['skip', 'cancel_previous', 'allow'] },
          misfire_policy: { type: 'string', enum: ['skip_stale', 'run_once'] },
          max_daily_runs: { type: 'integer', minimum: 1, maximum: 1000 },
          daily_token_budget: { type: 'integer', minimum: 100 },
          max_consecutive_failures: { type: 'integer', minimum: 1, maximum: 20 },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      },
    },
    {
      name: 'trigger_schedule',
      description: 'Manually wake a scheduled/resident Agent or Workflow right now (optionally bypassing preflight or circuit breaker).',
      inputSchema: {
        type: 'object',
        required: ['schedule_id'],
        additionalProperties: false,
        properties: {
          schedule_id: { type: 'string' },
          skip_preflight: { type: 'boolean', default: false },
          force_bypass_circuit: { type: 'boolean', default: false },
          event_payload: { type: 'object', additionalProperties: true },
        },
      },
    },
    {
      name: 'get_agent_memory',
      description: 'Read persistent Agent memory entries (cursors, semantic facts, episodic history) by namespace or list all namespaces.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          namespace: { type: 'string' },
          key: { type: 'string' },
          kind: { type: 'string', enum: ['cursor', 'episodic', 'semantic'] },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        },
      },
    },
    {
      name: 'put_agent_memory',
      description: 'Upsert or delete a persistent Agent memory/cursor entry (secret-redacted, size-bounded).',
      inputSchema: {
        type: 'object',
        required: ['namespace', 'key'],
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['put', 'delete'], default: 'put' },
          namespace: { type: 'string' },
          key: { type: 'string' },
          kind: { type: 'string', enum: ['cursor', 'episodic', 'semantic'], default: 'episodic' },
          value: {},
          summary: { type: 'string' },
          expires_at: { type: 'string' },
        },
      },
    },
    {
      name: 'export_workflow_bundle',
      description: 'Export a versioned P15 Workflow and its referenced custom tools as a sanitized, SHA-256 verified .kdkwf portable bundle for cross-user sharing.',
      inputSchema: {
        type: 'object',
        required: ['workflow_id'],
        additionalProperties: false,
        properties: {
          workflow_id: { type: 'string' },
          version: { type: 'string' },
          strip_node_pins: { type: 'boolean', default: true },
          strip_local_paths: { type: 'boolean', default: true },
          include_custom_tools: { type: 'boolean', default: true },
        },
      },
    },
    {
      name: 'inspect_workflow_bundle',
      description: 'Read-only quarantine inspection of a shared .kdkwf WorkflowBundle (verifies SHA-256, path safety, secret leaks, bundled tool source, egress hosts, and optional P13.7 placement dependencyDiff). Never executes code.',
      inputSchema: {
        type: 'object',
        required: ['bundle'],
        additionalProperties: false,
        properties: {
          bundle: { type: 'object', additionalProperties: true },
          resolve_placement: { type: 'boolean', default: true },
        },
      },
    },
    {
      name: 'install_workflow_bundle',
      description: 'Install a verified .kdkwf WorkflowBundle into the catalog as a draft version, optionally registering bundled custom tools and handling ID/version conflicts.',
      inputSchema: {
        type: 'object',
        required: ['bundle'],
        additionalProperties: false,
        properties: {
          bundle: { type: 'object', additionalProperties: true },
          dry_run: { type: 'boolean', default: false },
          install_tools: { type: 'boolean', default: true },
          overwrite_tools: { type: 'boolean', default: false },
          conflict_policy: { type: 'string', enum: ['fail', 'rename_id', 'bump_version', 'skip'], default: 'fail' },
          override_workflow_id: { type: 'string' },
          override_version: { type: 'string' },
          sync_to_nodes: {
            oneOf: [
              { type: 'string', enum: ['all_online'] },
              { type: 'array', items: { type: 'string' } },
            ],
          },
        },
      },
    },
    {
      name: 'uninstall_workflow_bundle',
      description: 'Archive an installed workflow version and optionally purge its bundled custom tools.',
      inputSchema: {
        type: 'object',
        required: ['workflow_id', 'version'],
        additionalProperties: false,
        properties: {
          workflow_id: { type: 'string' },
          version: { type: 'string' },
          purge_tools: { type: 'boolean', default: false },
        },
      },
    },
    {
      name: 'get_workflow_fleet_readiness',
      description: 'Compute the per-node, per-stage Fleet Readiness Matrix for a workflow version (role readiness, missing binaries, custom tool SHA-256 diffs, syncable tools, and fleet stage coverage).',
      inputSchema: {
        type: 'object',
        required: ['workflow_id'],
        additionalProperties: false,
        properties: {
          workflow_id: { type: 'string' },
          version: { type: 'string' },
        },
      },
    },
    {
      name: 'sync_workflow_tools',
      description: 'Incrementally synchronize custom tools referenced by a workflow from Hub to target federated nodes by SHA-256 diff (supports dry_run preview, secret scanning, and post-sync capability refresh).',
      inputSchema: {
        type: 'object',
        required: ['workflow_id'],
        additionalProperties: false,
        properties: {
          workflow_id: { type: 'string' },
          version: { type: 'string' },
          target_nodes: { type: 'array', items: { type: 'string' } },
          tool_names: { type: 'array', items: { type: 'string' } },
          overwrite: { type: 'boolean', default: true },
          dry_run: { type: 'boolean', default: false },
          refresh_capabilities: { type: 'boolean', default: true },
        },
      },
    },
    {
      name: 'pull_workflow_tool_from_node',
      description: 'Fetch a custom tool developed on a federated node via read-only custom_tool_get, verify SHA-256 & secret hygiene, register on Hub, and optionally bump & pin a workflow version (supports dry_run quarantine preview).',
      inputSchema: {
        type: 'object',
        required: ['source_node_id', 'tool_name'],
        additionalProperties: false,
        properties: {
          source_node_id: { type: 'string' },
          tool_name: { type: 'string' },
          overwrite_local: { type: 'boolean', default: true },
          dry_run: { type: 'boolean', default: false },
          attach_to_workflow: {
            type: 'object',
            required: ['workflow_id'],
            additionalProperties: false,
            properties: {
              workflow_id: { type: 'string' },
              base_version: { type: 'string' },
              next_version: { type: 'string' },
              pin_sha256: { type: 'boolean', default: true },
              publish: { type: 'boolean', default: false },
              allow_breaking_upgrade: { type: 'boolean', default: false },
            },
          },
        },
      },
    },
    {
      name: 'get_workflow_artifact_lineage',
      description: 'Trace first-class P15 Artifact provenance from source inputs through producing nodes, versions, and validation evidence.',
      inputSchema: {
        type: 'object',
        required: ['artifact_id'],
        additionalProperties: false,
        properties: {
          artifact_id: { type: 'string' },
        },
      },
    },
    {
      name: 'list_nodes',
      description:
        'List local compute node status and all federated remote KestrelDock compute nodes (online health, pressure_level, active slots, capabilities, and enabled roles).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          refresh: {
            type: 'boolean',
            default: false,
            description: 'Bypass 5s telemetry cache and force a fresh live probe of all peer nodes.',
          },
          verbose: {
            type: 'boolean',
            default: false,
            description: 'Include full capability_snapshot and role_readiness details for each node.',
          },
        },
      },
    },
    {
      name: 'storage_growth',
      description: 'Read this node local daily storage growth snapshots. This tool never changes files.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          days: { type: 'integer', minimum: 1, maximum: 365, default: 30 },
        },
      },
    },
    {
      name: 'retention_status',
      description: 'Read this node local retention and storage status. This tool never changes files.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: 'retention_plan',
      description: 'Preview this node local expired retention candidates. This tool never quarantines or deletes files.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: 'assets_list',
      description: 'List the unified read-only Run data asset index, including SQLite records, run files, artifacts, output mirrors, logs, and conversations.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          run_id: { type: 'string', description: 'Optional Run ID filter.' },
          kind: {
            type: 'string',
            enum: ['task_record', 'request', 'result', 'audit', 'metrics', 'event_records',
              'request_file', 'result_file', 'event_log', 'worker_log', 'artifact', 'output_mirror', 'conversation'],
          },
          limit: { type: 'integer', minimum: 1, maximum: 1000, default: 250 },
          offset: { type: 'integer', minimum: 0, default: 0 },
        },
      },
    },
    {
      name: 'assets_verify',
      description: 'Read-only SHA-256 verification of registered filesystem assets. This tool never changes files.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          run_id: { type: 'string', description: 'Optional Run ID filter.' },
          kind: { type: 'string', enum: ['request_file', 'result_file', 'event_log', 'worker_log', 'artifact', 'output_mirror', 'conversation'] },
          limit: { type: 'integer', minimum: 1, maximum: 1000, default: 250 },
          offset: { type: 'integer', minimum: 0, default: 0 },
        },
      },
    },
    {
      name: 'assets_duplicates',
      description: 'Read-only SHA-256 duplicate audit of registered Artifacts and Outputs mirrors. Distinguishes declared output mirrors from independent cross-Run duplicate content; never changes files.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          run_id: { type: 'string', description: 'Optional Run ID filter.' },
          limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
        },
      },
    },
    {
      name: 'retention_get_policy',
      description: 'Read the persistent lifecycle retention policy override configured on this node.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: 'retention_set_policy',
      description: 'Set a whitelisted retention policy override on this node. This does not execute cleanup or purge.',
      inputSchema: {
        type: 'object',
        required: ['policy'],
        additionalProperties: false,
        properties: {
          policy: {
            type: 'object',
            additionalProperties: false,
            properties: {
              quarantine_days: { type: 'integer', minimum: 1, maximum: 90 },
              worker_logs: {
                type: 'object',
                additionalProperties: false,
                properties: { retention_days: { type: 'integer', minimum: 1, maximum: 3650 } },
              },
              events: {
                type: 'object',
                additionalProperties: false,
                properties: { retention_days: { type: 'integer', minimum: 1, maximum: 3650 } },
              },
              conversations: {
                type: 'object',
                additionalProperties: false,
                properties: { retention_days: { type: 'integer', minimum: 1, maximum: 3650 } },
              },
              outputs: {
                type: 'object',
                additionalProperties: false,
                properties: { retention_days: { type: 'integer', minimum: 1, maximum: 3650 } },
              },
            },
          },
        },
      },
    },
    {
      name: 'retention_clear_policy',
      description: 'Clear this node lifecycle policy override and return to its system.base.yaml defaults. Does not execute cleanup.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: 'manage_project',
      description:
        'Manage KestrelDock Projects vs. Daily Sessions. ' +
        'Daily sessions (default when dispatch_task omits "project") archive files under ~/.kestreldock/{outputs,conversations}. ' +
        'Projects bind a dedicated workspace directory (default auto-created under ~/.kestreldock/projects/<id>, or user-specified custom/existing directory) and optionally a target compute node, archiving deliverables to <project_dir>/outputs/ and shared project context to <project_dir>/.kdk/PROJECT.md.',
      inputSchema: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'get', 'create', 'attach', 'promote', 'archive', 'delete'],
            description:
              'list: list active projects; get: inspect project metadata & .kdk/PROJECT.md; ' +
              'create: create a new project directory (under ~/.kestreldock/projects/<id> by default, or custom path); ' +
              'attach: register an existing user directory as a project; ' +
              'promote: promote a daily-session run_id into a project; archive/delete: archive or unregister a project.',
          },
          id: {
            type: 'string',
            description: 'Project ID slug (lowercase letters, digits, hyphens/underscores, e.g. "winter-deck").',
          },
          title: {
            type: 'string',
            description: 'Human-readable project title (required for create).',
          },
          description: {
            type: 'string',
            description: 'Optional project description or goals.',
          },
          path: {
            type: 'string',
            description:
              'Optional absolute directory path. For attach: existing directory; for create: custom path (omit to create under ~/.kestreldock/projects/<id>).',
          },
          node_id: {
            type: 'string',
            description: 'Optional compute node that hosts this project directory (defaults to local node; e.g. "mac-m5").',
          },
          git_init: {
            type: 'boolean',
            default: false,
            description: 'For create: initialize a git repository in the new project directory.',
          },
          run_id: {
            type: 'string',
            description: 'For promote: existing daily-session run_id to move/mirror into a project.',
          },
          include_archived: {
            type: 'boolean',
            default: false,
            description: 'For list: include archived projects.',
          },
          delete_files: {
            type: 'boolean',
            default: false,
            description: 'For delete: also remove directory on disk (only allowed for managed projects under ~/.kestreldock/projects/).',
          },
        },
      },
    },
    {
      name: 'dispatch_task',
      description:
        `Submit a task to an enabled KestrelDock local role (${enabledGroups}). ` +
        'Delegation strategy: use "tool_runner" for fast single-step commands, 1-2 file reads/edits, sys_info, or direct office_create_*; ' +
        'prefer specialized local Workers whenever a node with backends_ok=true is online (check list_nodes) for multi-file code audits ("coding/reviewer"), broad codebase scouting ("coding/scout"), isolated-worktree multi-file changes with human approval ("coding/writer"), test failure diagnosis ("coding/tester"), rich Office workflows ("office/*"), and local screenshot inspection ("general/ui_inspector") — avoiding dozens of sequential tool_runner calls that bloat cloud context. ' +
        'Supports two work modes: omit "project" for Daily Session mode (~/.kestreldock/{outputs,conversations}), or pass "project": "<id>" for Project mode (auto-binds project directory, node, <project_dir>/outputs/, and .kdk/PROJECT.md). ' +
        'Supports optional wait_seconds (0-25s) long-polling. Role policy, soul, skills, tools, model, and sandbox are strictly locked by local config and cannot be overridden.',
      inputSchema: {
        type: 'object',
        required: ['task'],
        additionalProperties: false,
        properties: {
          role: {
            type: 'string',
            description: 'Optional registered role name. May be omitted when agent_id or agent_requirements selects a canonical Role.',
          },
          task: {
            type: 'string',
            description: 'Clear task objective for the local sub-agent or deterministic tool.',
          },
          agent_id: {
            type: 'string',
            description: 'Optional Agent identity to pin; its canonical Role remains the sole source of execution permissions.',
          },
          remote_target_agent_id: {
            type: 'string',
            description: 'Federated-only target Agent ID on this node (must be configured with federation_exposure="callable"); Hub injects this for cross-node Agent invocation.',
          },
          agent_requirements: {
            type: 'object',
            additionalProperties: false,
            required: ['task_class'],
            description: 'Optional capability requirements for exact-first Agent selection. Partial matches require allow_partial=true; live probes require verify=true.',
            properties: {
              task_class: { type: 'string' },
              required_tools: { type: 'array', items: { type: 'string' }, maxItems: 32 },
              required_mcp_tools: { type: 'array', items: { type: 'string' }, maxItems: 32 },
              backend: { type: 'string' },
              model_id: { type: 'string' },
              min_context_tokens: { type: 'integer', minimum: 1, maximum: 1000000 },
              allow_partial: { type: 'boolean', default: false },
              verify: { type: 'boolean', default: false },
            },
          },
          project: {
            type: 'string',
            description:
              'Optional registered project ID (from manage_project). Omit for Daily Session mode; pass project ID to bind workspace, node, and archive outputs inside the project directory.',
          },
          target_node: {
            type: 'string',
            description:
              'Optional compute node target: "local" (default), "auto" (load-aware routing across healthy local/federated nodes), or an explicit registered node ID.',
          },
          task_contract: {
            type: 'object',
            description:
              'Optional versioned P14.1 TaskContractV1 (Pro edition) defining objective, executionMode, placement policy, acceptanceCriteria, budget limits, dataPolicy, and permissionScope.',
          },
          inputs: {
            type: 'object',
            additionalProperties: false,
            properties: {
              workspace: {
                type: 'string',
                description: 'Absolute path to target workspace directory (defaults to KestrelDock workspace).',
              },
              base_revision: {
                type: 'string',
                description: 'Optional git revision/commit for immutable read-only snapshot or diff base.',
              },
              paths: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional focus file/directory paths relative to workspace.',
              },
              tool: {
                type: 'string',
                description:
                  'For tool_runner role: universal zero-model local tool name — ' +
                  'Read/Explore: repo_snapshot, rg_search, git_diff_bundle, local_rag_retrieve, fs_list, fs_read, fs_find, sys_info, office_extract, custom_tool_list; ' +
                  'Office OOXML: office_create_docx, office_create_xlsx, office_create_pptx; ' +
                  'Write/Terminal (full access only): fs_write, fs_edit, fs_mkdir, shell_exec; ' +
                  'Cloud-Guided Local Tool Development: custom_tool_create (author & syntax-check reusable Node/Python/Bash tool), custom_tool_run (execute tool & auto-collect files written to $KDK_ARTIFACTS_DIR), custom_tool_delete.',
              },
              tool_args: {
                type: 'object',
                description:
                  'Tool arguments: e.g. shell_exec { command, subdir?, timeout_seconds?, stdin?, env? }; ' +
                  'fs_read { path, start_line?, end_line? }; fs_write { path, content, append? }; fs_edit { path, target, replacement, replace_all? }; fs_list { path?, recursive? }; fs_find { pattern?, ext? }; ' +
                  'office_create_pptx { filename, title, slides }; office_create_docx { filename, title, sections }; office_create_xlsx { filename, sheets }; ' +
                  'custom_tool_create { name, description, runtime: "node"|"python"|"bash", code, input_schema?, timeout_seconds? }; custom_tool_run { name, args? }; custom_tool_delete { name }.',
              },
              extra: {
                type: 'object',
                description: 'Optional additional task input metadata.',
              },
            },
          },
          constraints: {
            type: 'object',
            additionalProperties: false,
            properties: {
              max_findings: { type: 'integer', minimum: 1 },
              focus: { type: 'string' },
              notes: { type: 'string' },
              worker: {
                type: 'string',
                description:
                  'Optional worker reference from the role allowed_workers allowlist (e.g. "builtin:pi_worker" or "kimi_code").',
              },
              network_scope: {
                type: 'string',
                enum: ['local_only', 'any'],
                description:
                  'Optional tighten-only network scope ("local_only" forces a local-only worker; never loosens a local_only role).',
              },
            },
          },
          timeout_seconds: {
            type: 'integer',
            minimum: 5,
            description: 'Optional timeout cap (cannot exceed role registry ceiling in team mode).',
          },
          max_turns: {
            type: 'integer',
            minimum: 1,
            maximum: 200,
            description: 'Optional turn limit override (permitted in personal trust_mode).',
          },
          wait_seconds: {
            type: 'number',
            minimum: 0,
            maximum: 25,
            description: 'Optional long-poll wait duration (0-25s) before returning current task state.',
          },
          batch_id: {
            type: 'string',
            description: 'Optional batch identifier for grouping related tasks.',
          },
          verbose: {
            type: 'boolean',
            default: false,
            description: 'Include full audit, task_contract, agent_checkpoint, and verification_result metadata.',
          },
        },
      },
    },
    {
      name: 'dispatch_batch',
      description:
        'Submit multiple tasks in a single batch. Each task is individually policy-validated and scheduled under bounded concurrency. Returns batch_id and run_ids.',
      inputSchema: {
        type: 'object',
        required: ['tasks'],
        additionalProperties: false,
        properties: {
          batch_id: { type: 'string' },
          tasks: {
            type: 'array',
            minItems: 1,
            items: { type: 'object' },
          },
        },
      },
    },
    {
      name: 'wait_for_tasks',
      description:
        'Long-poll wait for one or more run_ids until mode ("any" | "all") reaches a terminal state or timeout_seconds (<= 25) elapses.',
      inputSchema: {
        type: 'object',
        required: ['run_ids'],
        additionalProperties: false,
        properties: {
          run_ids: {
            type: 'array',
            minItems: 1,
            items: { type: 'string' },
          },
          mode: {
            type: 'string',
            enum: ['any', 'all'],
            default: 'all',
          },
          timeout_seconds: {
            type: 'number',
            minimum: 0,
            maximum: 25,
            default: 25,
          },
        },
      },
    },
    {
      name: 'get_task',
      description:
        'Fetch task status, queue position, suggested poll interval, structured result summary, audit metadata, metrics, and artifact index.',
      inputSchema: {
        type: 'object',
        required: ['run_id'],
        additionalProperties: false,
        properties: {
          run_id: { type: 'string' },
          verbose: {
            type: 'boolean',
            default: false,
            description: 'Include full audit, task_contract, agent_checkpoint, and verification_result metadata.',
          },
        },
      },
    },
    {
      name: 'get_task_events',
      description: 'Read append-only task audit events in ascending ID order using cursor pagination. Each event includes the immutable audit context when available.',
      inputSchema: {
        type: 'object',
        required: ['run_id'],
        additionalProperties: false,
        properties: {
          run_id: { type: 'string' },
          after_id: { type: 'integer', minimum: 0, default: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
        },
      },
    },
    {
      name: 'list_agent_directory',
      description: 'P50.2: Authenticated peer Agent directory (agents with federation_exposure metadata_only/callable only). Supports if_digest short-circuit.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          if_digest: { type: 'string', maxLength: 128 },
        },
      },
    },
    {
      name: 'get_node_capability_snapshot',
      description: 'Read the normalized, versioned capability snapshot for the local node (default) or one configured federation peer. Includes source node identity, compatibility status, evidence provenance and freshness; peer evidence is never upgraded to local verification.',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object' as const, additionalProperties: false, properties: {
        node_id: { type: 'string', minLength: 1, maxLength: 128 },
      } },
    },
    {
      name: 'match_node_capability_candidates',
      description: 'Read-only placement preview over the local node and bounded configured federation peers. Hard requirements determine eligibility; weighted soft preferences rank eligible candidates. Returns rejected/unknown evidence and selection reasons. Never dispatches tasks or grants permissions.',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object' as const, required: ['requirement_set'], additionalProperties: false, properties: {
        requirement_set: { type: 'object' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 25 },
      } },
    },
    {
      name: 'list_federated_node_capability_snapshots',
      description: 'Read bounded capability snapshots from enabled federation peers. Older peers fall back to sanitized federation-info fields; unreachable peers are reported with explicit coverage status.',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object' as const, additionalProperties: false, properties: {
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 25 },
      } },
    },
    {
      name: 'list_federated_metric_samples',
      description: 'List metric samples across enabled authenticated peers with a topology-bound per-node cursor and explicit partial coverage. Does not recursively fan out; local and peers are queried individually.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {
        name: { type: 'string' },
        subject_kind: { type: 'string', enum: ['task', 'agent', 'workflow', 'workflow_node', 'worker', 'tool', 'node', 'queue', 'backend', 'artifact'] },
        subject_id: { type: 'string', maxLength: 128 },
        since: { type: 'string', format: 'date-time' },
        until: { type: 'string', format: 'date-time' },
        after_id: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
        cursor: { type: 'string', maxLength: 8192 },
      } },
    },
    {
      name: 'get_metric_definitions',
      description: 'List the canonical versioned metric definitions, units and aggregation semantics. Definition metadata only; no samples.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    },
    {
      name: 'list_metric_samples',
      description: 'List metric samples from this node only, using bounded ID-cursor pagination and optional metric/subject/time filters. The response explicitly states scope=local_node; this does not aggregate the fleet.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {
        name: { type: 'string' },
        subject_kind: { type: 'string', enum: ['task', 'agent', 'workflow', 'workflow_node', 'worker', 'tool', 'node', 'queue', 'backend', 'artifact'] },
        subject_id: { type: 'string', maxLength: 128 },
        since: { type: 'string', format: 'date-time' },
        until: { type: 'string', format: 'date-time' },
        after_id: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
      } },
    },
    {
      name: 'list_operation_runbooks',
      description: 'List the fixed catalog of local read-only operations runbooks. No actions or mutations are performed.',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object' as const, additionalProperties: false, properties: {} },
    },
    {
      name: 'run_readonly_operation_runbook',
      description: 'Run one allowlisted local read-only diagnostic runbook with a strict output byte bound. Does not mutate scheduler, tasks, configuration or nodes.',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object' as const, required: ['runbook_id'], additionalProperties: false, properties: {
        runbook_id: { type: 'string', enum: ['collect_local_diagnostics', 'inspect_scheduler_pressure', 'inspect_recent_operations', 'inspect_metrics_window'] },
        max_bytes: { type: 'integer', minimum: 4096, maximum: 131072, default: 32768 },
      } },
    },
    {
      name: 'list_operation_runbook_executions',
      description: 'List bounded persisted runbook execution and rollback states for local operations.',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object' as const, additionalProperties: false, properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 100 },
      } },
    },
    {
      name: 'list_operation_audit_events',
      description: 'Read the append-only, allowlisted audit lifecycle for one local operation proposal. Includes policy, approval, execution and rollback evidence; never returns prompts, free-form notes or credentials.',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object' as const, required: ['proposal_id'], additionalProperties: false, properties: {
        proposal_id: { type: 'string', minLength: 1, maxLength: 192 },
        after_id: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 100 },
      } },
    },
    {
      name: 'list_operation_proposals',
      description: 'List current validated operation proposals with their policy evaluation and approval status. Read-only; proposals never execute through this tool.',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object' as const, additionalProperties: false, properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 100 },
      } },
    },
    {
      name: 'evaluate_operation_proposal',
      description: 'Evaluate one exact proposal snapshot by ID and SHA-256 fingerprint. Returns policy reasons; never authorizes execution.',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object' as const, required: ['proposal_id', 'proposal_fingerprint'], additionalProperties: false, properties: {
        proposal_id: { type: 'string', minLength: 1, maxLength: 192 },
        proposal_fingerprint: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      } },
    },
    ...(getTrustedApprovalActor(options) ? [{
      name: 'approve_operation_proposal',
      description: 'Record explicit approval for the exact proposal snapshot. Requires confirm=true and a trusted authenticated remote MCP client identity. Approval does not execute any operation or grant execution authority.',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: { type: 'object' as const, required: ['proposal_id', 'proposal_fingerprint', 'confirm'], additionalProperties: false, properties: {
        proposal_id: { type: 'string', minLength: 1, maxLength: 192 },
        proposal_fingerprint: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        confirm: { type: 'boolean', const: true },
      } },
    }] : []),
    ...(getTrustedApprovalActor(options) ? [
      {
        name: 'set_role_concurrency',
        description: 'Directly set or reset (limit=null) a role runtime concurrency limit (1-64) without the 5-step operation proposal flow.',
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: { type: 'object' as const, required: ['role_key', 'limit'], additionalProperties: false, properties: {
            role_key: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$' },
          limit: { type: ['integer', 'null'], minimum: 1, maximum: 64 },
        } },
      },
      {
        name: 'prepare_role_concurrency_change',
        description: 'Prepare a proposal for a single +1 role concurrency override only when the local queue is saturated and resource pressure is normal. This stores a proposal but does not change scheduler settings; explicit approval is required before execution.',
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: { type: 'object' as const, required: ['role_key'], additionalProperties: false, properties: {
          role_key: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$' },
        } },
      },
      {
        name: 'execute_approved_operation_runbook',
        description: 'Execute only an approved, exact-fingerprint set_role_concurrency_limit proposal. Applies one bounded +1 runtime override after fresh preconditions; no arbitrary commands or persistent config changes are allowed.',
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: { type: 'object' as const, required: ['proposal_id', 'proposal_fingerprint', 'confirm'], additionalProperties: false, properties: {
          proposal_id: { type: 'string', minLength: 1, maxLength: 192 },
          proposal_fingerprint: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          confirm: { type: 'boolean', const: true },
        } },
      },
      {
        name: 'rollback_approved_operation_runbook',
        description: 'Restore the exact previous runtime role concurrency override for an applied runbook execution. Requires trusted authentication and confirm=true; no unrelated scheduler settings are changed.',
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: { type: 'object' as const, required: ['proposal_id', 'proposal_fingerprint', 'confirm'], additionalProperties: false, properties: {
          proposal_id: { type: 'string', minLength: 1, maxLength: 192 },
          proposal_fingerprint: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          confirm: { type: 'boolean', const: true },
        } },
      },
    ] : []),
    {
      name: 'ops_fleet_snapshot',
      description: 'Hub-authoritative fleet snapshot: every registered node plus the Hub itself, with managed/purpose/deploy_enabled policy metadata, circuit state and offline evidence. Read-only; never restarts or mutates anything.',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object' as const, additionalProperties: false, properties: {
        refresh: { type: 'boolean', default: false },
      } },
    },
    {
      name: 'ops_node_diagnostics',
      description: 'Per-node diagnostics for one registered fleet node (or the Hub itself): online state, version, pressure, circuit, managed/deploy metadata and compact worker health summaries. Read-only.',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object' as const, required: ['node_id'], additionalProperties: false, properties: {
        node_id: { type: 'string', minLength: 1, maxLength: 64 },
      } },
    },
    {
      name: 'ops_hub_cache_audit',
      description: 'Audit the Hub release cache: cached release tags, per-archive SHA-256 verification against release manifests, latest-release cross-check, and repair guidance flags. Read-only.',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object' as const, additionalProperties: false, properties: {} },
    },
    {
      name: 'ops_execute_action',
      description: 'Evaluate or execute one closed-enum fleet-ops action through the Hub ops ledger. dry_run=true returns a policy/rollout preview with zero side effects; dry_run=false executes with idempotent ledger semantics and THROWS (isError) on blocked, unapproved or unverified outcomes.',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: { type: 'object' as const, required: ['action_kind'], additionalProperties: false, properties: {
        action_kind: { type: 'string' },
        dry_run: { type: 'boolean', default: false },
        step_key: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' },
        target_node_id: { type: 'string', minLength: 1, maxLength: 64 },
        params: { type: 'object' },
        preview: { type: 'object', additionalProperties: false, properties: {
          items: { type: 'number' },
          bytes: { type: 'number' },
        } },
        caller_node_id: { type: 'string', minLength: 1, maxLength: 128 },
        idempotency_scope: { type: 'string', minLength: 1, maxLength: 200 },
        human_approval: { type: 'object', additionalProperties: false, properties: {
          workflow_run_id: { type: 'string' },
          node_id: { type: 'string' },
          approver_id: { type: 'string' },
          approved_at: { type: 'string' },
          action_hash: { type: 'string' },
        } },
      } },
    },
    {
      name: 'list_operations_incidents',
      description: 'List normalized incidents with status/category/severity/resource/run/node filters and bounded ID-cursor pagination. Evidence contains only sanitized event snapshots.',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object' as const, additionalProperties: false, properties: {
        after_id: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
        status: { type: 'string', enum: ['open', 'acknowledged', 'resolved'] },
        category: { type: 'string' },
        severity: { type: 'string', enum: ['debug', 'info', 'warning', 'error', 'critical'] },
        resource_kind: { type: 'string' },
        resource_id: { type: 'string', maxLength: 128 },
        run_id: { type: 'string', maxLength: 128 },
        node_id: { type: 'string', maxLength: 128 },
      } },
    },
    {
      name: 'get_operations_incident',
      description: 'Get one incident and its bounded sanitized evidence snapshots by local incident ID.',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: 'object' as const, required: ['incident_id'], additionalProperties: false, properties: {
        incident_id: { type: 'integer', minimum: 1 },
      } },
    },
    ...(options.readOnly ? [] : [
      {
        name: 'acknowledge_operations_incident',
        description: 'Acknowledge an open incident. Actor identity is derived from the authenticated MCP gateway context, never from tool arguments.',
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: { type: 'object' as const, required: ['incident_id'], additionalProperties: false, properties: {
          incident_id: { type: 'integer', minimum: 1 },
        } },
      },
      {
        name: 'resolve_operations_incident',
        description: 'Resolve an open or acknowledged incident using an enumerated resolution code. Actor identity is derived from the authenticated MCP gateway context.',
        annotations: { readOnlyHint: false, destructiveHint: false },
        inputSchema: { type: 'object' as const, required: ['incident_id', 'resolution_code'], additionalProperties: false, properties: {
          incident_id: { type: 'integer', minimum: 1 },
          resolution_code: { type: 'string', enum: [...OPERATIONS_INCIDENT_RESOLUTION_CODES] },
        } },
      },
    ]),
    {
      name: 'get_trace_events',
      description: 'Read append-only audit events across all local task runs sharing a trace ID, in ascending global event ID order using cursor pagination. Legacy events without trace IDs are excluded.',
      inputSchema: { type: 'object', required: ['trace_id'], additionalProperties: false, properties: {
        trace_id: { type: 'string', minLength: 8, maxLength: 96 },
        after_id: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
      } },
    },
    {
      name: 'get_trace_timeline',
      description: 'Read a trace timeline with bounded parent/child task, Agent and Workflow run metadata plus cursor-paginated events. Only trusted persisted audit context is used; task prompts are not returned.',
      inputSchema: { type: 'object', required: ['trace_id'], additionalProperties: false, properties: {
        trace_id: { type: 'string', minLength: 8, maxLength: 96 },
        after_id: { type: 'integer', minimum: 0, default: 0 },
        cursor: { type: 'string', maxLength: 8192 },
        include_federated: { type: 'boolean', default: true },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
      } },
    },
    {
      name: 'list_tasks',
      description: 'List tasks filtered optionally by batch_id, role, or status.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          batch_id: { type: 'string' },
          role: { type: 'string' },
          status: {
            type: 'string',
            enum: [
              'queued',
              'preparing',
              'running',
              'validating',
              'retry_wait',
              'succeeded',
              'failed',
              'cancelled',
              'timed_out',
            ],
          },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      },
    },
    {
      name: 'cancel_task',
      description:
        'Cancel a queued task or terminate a running worker and its entire process group.',
      inputSchema: {
        type: 'object',
        required: ['run_id'],
        additionalProperties: false,
        properties: {
          run_id: { type: 'string' },
        },
      },
    },
    {
      name: 'create_artifact_download_link',
      description: 'Create a short-lived, Hub-signed download link for one registered Run artifact. The token is bound to the node, run, filename and SHA-256; links expire within 30 minutes.',
      inputSchema: {
        type: 'object',
        required: ['run_id', 'name'],
        additionalProperties: false,
        properties: {
          run_id: { type: 'string' },
          name: { type: 'string' },
          ttl_seconds: { type: 'integer', minimum: 30, maximum: 1800, default: 900 },
        },
      },
    },
    {
      name: 'get_artifact',
      description:
        'Read a paginated byte chunk of a run artifact (e.g., report.md, git-diff-bundle.md, rg-matches.txt, worker.log, events.jsonl, result.json).',
      inputSchema: {
        type: 'object',
        required: ['run_id', 'name'],
        additionalProperties: false,
        properties: {
          run_id: { type: 'string' },
          name: { type: 'string' },
          offset: { type: 'integer', minimum: 0, default: 0 },
          max_bytes: { type: 'integer', minimum: 512, maximum: 131072 },
        },
      },
    },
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

export function createKestrelDockMcpServer(
  dispatcher: KestrelDockDispatcher,
  options: McpServerOptions = {},
): Server {
  const editionProfile = options.editionProfile ?? getRuntimeEditionProfile();
  const server = new Server(
    {
      name: 'kestreldock',
      version: KESTRELDOCK_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const allTools = buildMcpToolDefinitions(dispatcher, options);
    const configuredGroups =
      (options as { toolGroups?: readonly string[] | 'all' }).toolGroups ??
      dispatcher.config.security.mcpToolGroups;
    return {
      tools: filterMcpToolDefinitions(allTools, configuredGroups),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;

    try {
      if (getMcpTenantFilter(options.auditContext) !== undefined) {
        if (PLATFORM_OPERATIONS_ONLY_TOOLS.has(toolName)) {
          return errorResult(
            'platform_operator_required',
            'This Operations resource is platform-scoped and requires a platform operator principal.',
          );
        }
        if (PLATFORM_AGENT_REGISTRY_ONLY_TOOLS.has(toolName)) {
          return errorResult(
            'platform_operator_required',
            'Agent Registry resources are platform-scoped and require a platform operator principal.',
          );
        }
      }
      switch (toolName) {
        case 'list_roles': {
          const groupFilter =
            typeof args['group'] === 'string' && args['group'].trim()
              ? args['group'].trim()
              : undefined;
          const includeDisabled = args['include_disabled'] === true;
          const groups = dispatcher.registry
            .listGroups()
            .filter((g) => (!groupFilter || g.id === groupFilter) && (includeDisabled || g.enabled))
            .map((g) => ({
              id: g.id,
              title: g.title,
              description: g.description,
              enabled: g.enabled,
              source: g.source,
              roles: dispatcher.registry
                .listAll({ group: g.id, enabledOnly: !includeDisabled })
                .filter((r) => !options.readOnly || (r.write_access !== 'isolated_worktree' && (r.write_access !== 'workspace_direct' || r.adapter === 'tool_worker')))
                .map((r) => {
                  const layers = splitRoleDefinition(r, dispatcher.config.capabilityBindings, editionProfile);
                  return {
                    id: r.id,
                    name: r.name,
                    description: r.description,
                    enabled: r.enabled && r.groupEnabled,
                    adapter: r.adapter,
                    worker_id: r.worker_id ?? null,
                    // Legacy declaration retained for existing clients; it is not proof of runtime readiness.
                    capability: r.capability,
                    write_access: r.write_access,
                    data_policy: r.data_policy,
                    tools: r.tools,
                    mcp_tools: r.mcp_tools,
                    execution_policy: {
                      sandbox_profile: layers.policy.sandbox_profile,
                      permission_tier: layers.policy.permission_tier ?? 'read',
                      write_access: layers.policy.write_access,
                      data_policy: layers.policy.data_policy,
                      tool_allowlist: layers.policy.tools,
                      mcp_tool_allowlist: layers.policy.mcp_tools,
                      max_retries: layers.policy.max_retries,
                      max_concurrent_tasks: layers.policy.max_concurrent_tasks ?? null,
                      timeout_seconds: layers.policy.timeout_seconds,
                      max_turns: layers.policy.max_turns,
                    },
                    inference_binding: {
                      mode: layers.inference.mode,
                      capability: layers.inference.capability,
                      ...(layers.inference.backend ? { backend: layers.inference.backend } : {}),
                      ...(layers.inference.model_id ? { model_id: layers.inference.model_id } : {}),
                      ...(layers.inference.quant ? { quant: layers.inference.quant } : {}),
                      ...(layers.inference.reasoning_mode ? { reasoning_mode: layers.inference.reasoning_mode } : {}),
                      ...(layers.inference.thinking_budget !== undefined
                        ? { thinking_budget: layers.inference.thinking_budget } : {}),
                      ...(layers.inference.max_context_tokens !== undefined
                        ? { max_context_tokens: layers.inference.max_context_tokens } : {}),
                      ...(layers.inference.max_output_tokens !== undefined
                        ? { max_output_tokens: layers.inference.max_output_tokens } : {}),
                      multi_turn_tool_loop: layers.inference.multiTurnToolLoop,
                    },
                  };
                }),
            }));
          return jsonText({ groups, read_only: Boolean(options.readOnly) });
        }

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

        case 'list_workflows': {
          const tenantId = getMcpTenantFilter(options.auditContext);
          return jsonText({ workflows: dispatcher.listWorkflowCatalog(tenantId) });
        }

        case 'validate_workflow': {
          const tenantId = getMcpTenantFilter(options.auditContext);
          const result = await dispatcher.validateWorkflowDefinition(args['definition'], {
            resolvePlacement: args['resolve_placement'] === true,
            ...(tenantId !== undefined ? { tenantId } : {}),
          });
          return jsonText(result);
        }

        case 'manage_workflow_version': {
          if (options.readOnly && args['action'] !== 'list_versions') {
            return errorResult('read_only_endpoint', 'Workflow version mutation is blocked on read-only endpoints');
          }
          const action = String(args['action'] ?? '');
          const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
          const version = typeof args['version'] === 'string' ? args['version'] : '';
          const tenantId = getMcpTenantFilter(options.auditContext);
          const actor = options.auditContext?.initiatorId ?? 'mcp_client';
          if (action === 'list_versions') {
            const versions = dispatcher.listWorkflowVersions(workflowId, tenantId);
            // BUG-132: Do not expose workflow catalog audit events when the caller owns no versions of workflowId.
            if (versions.length === 0 && tenantId !== undefined) {
              return errorResult('not_found', `Workflow not found: ${workflowId}`);
            }
            return jsonText({
              versions,
              events: versions.length > 0 ? dispatcher.getWorkflowCatalogEvents(workflowId, 100, 0) : [],
            });
          }
          if (action === 'create_draft') {
            const def = args['definition'];
            if (!def || typeof def !== 'object' || Array.isArray(def)) {
              return errorResult('invalid_request', 'definition object is required for create_draft');
            }
            return jsonText({
              version: dispatcher.createWorkflowDraft(
                { ...(def as Record<string, unknown>), workflowId },
                version,
                { tenantId: tenantId ?? null, actor },
              ),
            });
          }
          if (action === 'update_draft') {
            return jsonText({
              version: dispatcher.updateWorkflowDraft(workflowId, version, args['definition'], { tenantId, actor }),
            });
          }
          if (action === 'validate') {
            return jsonText(dispatcher.validateWorkflowVersion(workflowId, version, { tenantId, actor }));
          }
          if (action === 'publish') {
            return jsonText(
              dispatcher.publishWorkflowVersion(workflowId, version, {
                allowBreakingUpgrade: args['allow_breaking_upgrade'] === true,
                tenantId,
                actor,
              }),
            );
          }
          if (action === 'deprecate') {
            return jsonText({
              version: dispatcher.deprecateWorkflowVersion(
                workflowId,
                version,
                typeof args['reason'] === 'string' ? args['reason'] : '',
                { tenantId, actor },
              ),
            });
          }
          if (action === 'archive') {
            return jsonText({
              version: dispatcher.archiveWorkflowVersion(workflowId, version, { tenantId, actor }),
            });
          }
          if (action === 'rollback') {
            return jsonText({
              version: dispatcher.rollbackWorkflowVersion(
                workflowId,
                version,
                typeof args['reason'] === 'string' ? args['reason'] : '',
                { tenantId, actor },
              ),
            });
          }
          return errorResult('invalid_request', `Unsupported workflow action: ${action}`);
        }

        case 'start_workflow_run': {
          if (options.readOnly) {
            return errorResult('read_only_endpoint', 'Starting workflow runs is blocked on read-only endpoints');
          }
          const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
          const tenantId = getMcpTenantFilter(options.auditContext);
          const started = await dispatcher.startWorkflowRun(workflowId, {
            version: typeof args['version'] === 'string' ? args['version'] : undefined,
            inputs:
              args['inputs'] && typeof args['inputs'] === 'object' && !Array.isArray(args['inputs'])
                ? (args['inputs'] as Record<string, unknown>)
                : {},
            tenantId: tenantId ?? null,
          });
          const waitSec = typeof args['wait_seconds'] === 'number' ? args['wait_seconds'] : 0;
          const run = waitSec > 0
            ? (await dispatcher.waitForWorkflowRun(started.runId, waitSec, tenantId)) ?? started
            : started;
          const pendingApprovals =
            run.status === 'awaiting_approval'
              ? dispatcher.listPendingWorkflowApprovals({ workflowId: run.workflowId, tenantId })
                  .filter((a) => a.runId === run.runId)
              : [];
          return jsonText({ run, ...(pendingApprovals.length > 0 ? { pending_approvals: pendingApprovals } : {}) });
        }

        case 'wait_for_workflow_run': {
          const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
          const tenantId = getMcpTenantFilter(options.auditContext);
          const waitSec = typeof args['timeout_seconds'] === 'number' ? args['timeout_seconds'] : 25;
          const run = runId ? await dispatcher.waitForWorkflowRun(runId, waitSec, tenantId) : null;
          if (!run) return errorResult('not_found', `Workflow run not found: ${runId}`);
          const pendingApprovals =
            run.status === 'awaiting_approval'
              ? dispatcher.listPendingWorkflowApprovals({ workflowId: run.workflowId, tenantId })
                  .filter((a) => a.runId === run.runId)
              : [];
          const compactStages = Object.fromEntries(
            Object.entries(run.stages).map(([id, st]) => [
              id,
              {
                status: st.status,
                assignedNodeId: st.assignedNodeId,
                summary: st.summary,
                errorCode: st.errorCode,
                artifactCount: st.artifactIds.length,
              },
            ]),
          );
          return jsonText({
            run: {
              runId: run.runId,
              workflowId: run.workflowId,
              pinnedVersion: run.pinnedVersion,
              status: run.status,
              errorCode: run.errorCode,
              errorMessage: run.errorMessage,
              stages: compactStages,
              updatedAt: run.updatedAt,
            },
            ...(pendingApprovals.length > 0 ? { pending_approvals: pendingApprovals } : {}),
          });
        }

        case 'list_pending_approvals': {
          const tenantId = getMcpTenantFilter(options.auditContext);
          const approvals = dispatcher.listPendingWorkflowApprovals({
            workflowId: typeof args['workflow_id'] === 'string' ? args['workflow_id'] : undefined,
            tenantId,
            limit: typeof args['limit'] === 'number' ? args['limit'] : 50,
          });
          return jsonText({ approvals });
        }

        case 'get_workflow_approval_context': {
          const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
          const stageId = typeof args['stage_id'] === 'string' && args['stage_id'].trim() ? args['stage_id'].trim() : undefined;
          const tenantId = getMcpTenantFilter(options.auditContext);
          const approval = runId ? dispatcher.getWorkflowApprovalContext(runId, stageId, tenantId) : null;
          if (!approval) return errorResult('not_found', `Approval context not found for run '${runId}'${stageId ? ` stage '${stageId}'` : ''}`);
          return jsonText({ approval });
        }

        case 'get_workflow_run': {
          const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
          const tenantId = getMcpTenantFilter(options.auditContext);
          const run = runId ? dispatcher.getWorkflowRun(runId, tenantId) : null;
          if (!run) return errorResult('not_found', `Workflow run not found: ${runId}`);
          const events = args['include_events'] === true
            ? dispatcher.getWorkflowRunEvents(runId, 100, 0, tenantId)?.events ?? []
            : undefined;
          return jsonText({ run, ...(events ? { events } : {}) });
        }

        case 'list_workflow_runs': {
          const tenantId = getMcpTenantFilter(options.auditContext);
          return jsonText({
            runs: dispatcher.listWorkflowRuns({
              workflowId: typeof args['workflow_id'] === 'string' ? args['workflow_id'] : undefined,
              status: typeof args['status'] === 'string' ? (args['status'] as 'queued' | 'running' | 'awaiting_approval' | 'succeeded' | 'failed' | 'cancelled' | 'partial') : undefined,
              tenantId,
              limit: typeof args['limit'] === 'number' ? args['limit'] : 50,
            }),
          });
        }

        case 'approve_workflow_stage': {
          if (options.readOnly) {
            return errorResult('read_only_endpoint', 'Approving workflow stages is blocked on read-only endpoints');
          }
          const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
          const stageId = typeof args['stage_id'] === 'string' ? args['stage_id'] : '';
          const status = args['status'] === 'rejected' ? 'rejected' : 'approved';
          const tenantId = getMcpTenantFilter(options.auditContext);
          const approvedRun = dispatcher.approveWorkflowStage(
            runId,
            stageId,
            {
              status,
              approverId:
                typeof args['approver_id'] === 'string' && args['approver_id'].trim()
                  ? args['approver_id'].trim()
                  : (options.auditContext?.initiatorId ?? 'mcp_operator'),
              ...(typeof args['note'] === 'string' ? { note: args['note'] } : {}),
              ...(args['decisions'] && typeof args['decisions'] === 'object' && !Array.isArray(args['decisions'])
                ? { decisions: args['decisions'] as Record<string, unknown> }
                : {}),
              ...(Array.isArray(args['redo_stages'])
                ? { redoStages: args['redo_stages'].filter((x): x is string => typeof x === 'string') }
                : {}),
              ...(args['input_overrides'] && typeof args['input_overrides'] === 'object' && !Array.isArray(args['input_overrides'])
                ? { inputOverrides: args['input_overrides'] as Record<string, unknown> }
                : {}),
            },
            { tenantId },
          );
          if (!approvedRun) return errorResult('not_found', `Workflow run not found: ${runId}`);
          const waitSec = typeof args['wait_seconds'] === 'number' ? args['wait_seconds'] : 0;
          const run = waitSec > 0
            ? (await dispatcher.waitForWorkflowRun(runId, waitSec, tenantId)) ?? approvedRun
            : approvedRun;
          const pendingApprovals =
            run.status === 'awaiting_approval'
              ? dispatcher.listPendingWorkflowApprovals({ workflowId: run.workflowId, tenantId })
                  .filter((a) => a.runId === run.runId)
              : [];
          return jsonText({ run, ...(pendingApprovals.length > 0 ? { pending_approvals: pendingApprovals } : {}) });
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

        case 'export_workflow_bundle': {
          const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
          const version = typeof args['version'] === 'string' ? args['version'] : undefined;
          const tenantId = getMcpTenantFilter(options.auditContext);
          const built = dispatcher.exportWorkflowBundle(workflowId, version, {
            tenantId,
            includeCustomTools: args['include_custom_tools'] !== false,
            sanitize: {
              stripNodePins: args['strip_node_pins'] !== false,
              stripLocalPaths: args['strip_local_paths'] !== false,
              blockOnSecrets: true,
            },
          });
          return jsonText(built);
        }

        case 'inspect_workflow_bundle': {
          const bundle = args['bundle'];
          if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
            return errorResult('invalid_request', 'bundle object is required');
          }
          const inspected = await dispatcher.inspectWorkflowBundle(
            bundle as Parameters<typeof dispatcher.inspectWorkflowBundle>[0],
            { resolvePlacement: args['resolve_placement'] !== false },
          );
          return jsonText(inspected);
        }

        case 'install_workflow_bundle': {
          if (options.readOnly) {
            return errorResult('read_only_endpoint', 'Workflow bundle installation is blocked on read-only endpoints');
          }
          const bundle = args['bundle'];
          if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
            return errorResult('invalid_request', 'bundle object is required');
          }
          const tenantId = getMcpTenantFilter(options.auditContext);
          const actor = options.auditContext?.initiatorId ?? 'mcp_client';
          const isPlatformCaller = !options.auditContext || isPrivilegedArtifactPrincipal(options.auditContext);
          const result = await dispatcher.installWorkflowBundle(
            bundle as Parameters<typeof dispatcher.installWorkflowBundle>[0],
            {
              dryRun: args['dry_run'] === true,
              installTools: args['install_tools'] !== false,
              overwriteTools: args['overwrite_tools'] === true,
              allowToolInstall: isPlatformCaller,
              conflictPolicy: (typeof args['conflict_policy'] === 'string' ? args['conflict_policy'] : 'fail') as 'fail' | 'rename_id' | 'bump_version' | 'skip',
              overrideWorkflowId: typeof args['override_workflow_id'] === 'string' ? args['override_workflow_id'] : undefined,
              overrideVersion: typeof args['override_version'] === 'string' ? args['override_version'] : undefined,
              syncToNodes:
                args['sync_to_nodes'] === 'all_online'
                  ? 'all_online'
                  : Array.isArray(args['sync_to_nodes'])
                    ? args['sync_to_nodes'].filter((n): n is string => typeof n === 'string')
                    : undefined,
              tenantId: tenantId ?? null,
              actor,
            },
          );
          return jsonText(result);
        }

        case 'uninstall_workflow_bundle': {
          if (options.readOnly) {
            return errorResult('read_only_endpoint', 'Workflow bundle uninstallation is blocked on read-only endpoints');
          }
          const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
          const version = typeof args['version'] === 'string' ? args['version'] : '';
          const tenantId = getMcpTenantFilter(options.auditContext);
          const actor = options.auditContext?.initiatorId ?? 'mcp_client';
          const isPlatformCaller = !options.auditContext || isPrivilegedArtifactPrincipal(options.auditContext);
          const result = await dispatcher.uninstallWorkflowBundle(workflowId, version, {
            purgeTools: args['purge_tools'] === true,
            allowPurgeTools: isPlatformCaller,
            tenantId,
            actor,
          });
          return jsonText(result);
        }

        case 'get_workflow_fleet_readiness': {
          const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
          const version = typeof args['version'] === 'string' ? args['version'] : undefined;
          const tenantId = getMcpTenantFilter(options.auditContext);
          const report = await dispatcher.getWorkflowFleetReadiness(workflowId, {
            version,
            tenantId,
          });
          return jsonText(report);
        }

        case 'sync_workflow_tools': {
          if (options.readOnly) {
            return errorResult('read_only_endpoint', 'Workflow tool synchronization is blocked on read-only endpoints');
          }
          const workflowId = typeof args['workflow_id'] === 'string' ? args['workflow_id'] : '';
          const version = typeof args['version'] === 'string' ? args['version'] : undefined;
          const tenantId = getMcpTenantFilter(options.auditContext);
          const actor = options.auditContext?.initiatorId ?? 'mcp_client';
          const isPlatformCaller = !options.auditContext || isPrivilegedArtifactPrincipal(options.auditContext);
          const result = await dispatcher.syncWorkflowToolsToNodes(workflowId, {
            version,
            targetNodes: Array.isArray(args['target_nodes'])
              ? args['target_nodes'].filter((n): n is string => typeof n === 'string')
              : undefined,
            toolNames: Array.isArray(args['tool_names'])
              ? args['tool_names'].filter((t): t is string => typeof t === 'string')
              : undefined,
            overwrite: args['overwrite'] !== false,
            dryRun: args['dry_run'] === true,
            refreshCapabilities: args['refresh_capabilities'] !== false,
            allowToolSync: isPlatformCaller,
            tenantId,
            actor,
          });
          return jsonText(result);
        }

        case 'pull_workflow_tool_from_node': {
          if (options.readOnly) {
            return errorResult('read_only_endpoint', 'Pulling custom tools onto Hub is blocked on read-only endpoints');
          }
          const sourceNodeId = typeof args['source_node_id'] === 'string' ? args['source_node_id'] : '';
          const toolName = typeof args['tool_name'] === 'string' ? args['tool_name'] : '';
          const tenantId = getMcpTenantFilter(options.auditContext);
          const actor = options.auditContext?.initiatorId ?? 'mcp_client';
          const isPlatformCaller = !options.auditContext || isPrivilegedArtifactPrincipal(options.auditContext);
          const rawAttach =
            args['attach_to_workflow'] &&
            typeof args['attach_to_workflow'] === 'object' &&
            !Array.isArray(args['attach_to_workflow'])
              ? (args['attach_to_workflow'] as Record<string, unknown>)
              : null;
          const result = await dispatcher.pullCustomToolFromNode({
            sourceNodeId,
            toolName,
            overwriteLocal: args['overwrite_local'] !== false,
            dryRun: args['dry_run'] === true,
            ...(rawAttach && typeof rawAttach['workflow_id'] === 'string'
              ? {
                  attachToWorkflow: {
                    workflowId: rawAttach['workflow_id'],
                    baseVersion: typeof rawAttach['base_version'] === 'string' ? rawAttach['base_version'] : undefined,
                    nextVersion: typeof rawAttach['next_version'] === 'string' ? rawAttach['next_version'] : undefined,
                    pinSha256: rawAttach['pin_sha256'] !== false,
                    publish: rawAttach['publish'] === true,
                    allowBreakingUpgrade: rawAttach['allow_breaking_upgrade'] === true,
                  },
                }
              : {}),
            allowToolPull: isPlatformCaller,
            tenantId,
            actor,
          });
          return jsonText(result);
        }

        case 'get_workflow_artifact_lineage': {
          const artifactId = typeof args['artifact_id'] === 'string' ? args['artifact_id'] : '';
          const tenantId = getMcpTenantFilter(options.auditContext);
          const lineage = artifactId ? dispatcher.traceWorkflowArtifactLineage(artifactId, tenantId) : null;
          return lineage ? jsonText({ lineage }) : errorResult('not_found', `Workflow artifact not found: ${artifactId}`);
        }

        case 'list_nodes': {
          const forceRefresh = args['refresh'] === true;
          const verbose =
            typeof args['verbose'] === 'boolean'
              ? args['verbose']
              : Boolean(dispatcher.config.security.mcpVerboseDefault);
          const res = await dispatcher.listNodes({ forceRefresh });
          return jsonText(verbose ? res : compactListNodesResult(res as unknown as Record<string, unknown>));
        }

        case 'storage_growth': {
          const days = typeof args['days'] === 'number' ? args['days'] : DEFAULT_GROWTH_DAYS;
          if (!Number.isInteger(days) || days < MIN_GROWTH_DAYS || days > MAX_GROWTH_DAYS) {
            return errorResult('invalid_request', 'storage_growth days must be an integer from 1 to 365');
          }
          const store = new StorageSnapshotStore({
            userDataDir: dispatcher.config.paths.userDataDir,
            nodeId: dispatcher.nodeFederation.localNodeId,
          });
          return jsonText(await store.readGrowth(days));
        }

        case 'retention_status': {
          const manager = new LifecycleManager({
            config: dispatcher.config,
            stateStore: dispatcher.stateStore,
            projectManager: dispatcher.projectManager,
          });
          return jsonText(await manager.status());
        }

        case 'retention_plan': {
          const manager = new LifecycleManager({
            config: dispatcher.config,
            stateStore: dispatcher.stateStore,
            projectManager: dispatcher.projectManager,
          });
          return jsonText(await manager.plan());
        }

        case 'assets_duplicates': {
          const limit = typeof args['limit'] === 'number' ? args['limit'] : 100;
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
            return errorResult('invalid_request', 'assets_duplicates limit must be from 1 to 500');
          }
          const registry = new RunAssetRegistry(dispatcher.stateStore);
          return jsonText(registry.auditDuplicates({
            runId: typeof args['run_id'] === 'string' ? args['run_id'] : undefined,
            tenantId: getMcpTenantFilter(options.auditContext),
            limit,
          }));
        }

        case 'assets_list': {
          const kind = typeof args['kind'] === 'string' ? args['kind'] as RunAssetKind : undefined;
          const limitValue = typeof args['limit'] === 'number' ? args['limit'] : 250;
          const offsetValue = typeof args['offset'] === 'number' ? args['offset'] : 0;
          if (!Number.isSafeInteger(limitValue) || limitValue < 1 || limitValue > 1000
            || !Number.isSafeInteger(offsetValue) || offsetValue < 0) {
            return errorResult('invalid_request', 'assets_list limit/offset is outside the supported range');
          }
          const registry = new RunAssetRegistry(dispatcher.stateStore);
          return jsonText(registry.list({
            runId: typeof args['run_id'] === 'string' ? args['run_id'] : undefined,
            tenantId: getMcpTenantFilter(options.auditContext),
            kind,
            limit: limitValue,
            offset: offsetValue,
          }));
        }

        case 'assets_verify': {
          const limit = typeof args['limit'] === 'number' ? args['limit'] : 250;
          const offset = typeof args['offset'] === 'number' ? args['offset'] : 0;
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000
            || !Number.isSafeInteger(offset) || offset < 0) {
            return errorResult('invalid_request', 'assets_verify limit/offset is outside the supported range');
          }
          const kind = typeof args['kind'] === 'string' ? args['kind'] as RunAssetKind : undefined;
          const allowedKinds = new Set<RunAssetKind>([
            'request_file', 'result_file', 'event_log', 'worker_log', 'artifact', 'output_mirror', 'conversation',
          ]);
          if (kind && !allowedKinds.has(kind)) {
            return errorResult('invalid_request', 'assets_verify kind is not a filesystem asset type');
          }
          const registry = new RunAssetRegistry(dispatcher.stateStore);
          return jsonText(registry.verify({
            runId: typeof args['run_id'] === 'string' ? args['run_id'] : undefined,
            tenantId: getMcpTenantFilter(options.auditContext),
            kind,
            limit,
            offset,
          }));
        }

        case 'retention_get_policy':
          return jsonText(await readLifecyclePolicy(dispatcher.config.paths.userDataDir));

        case 'retention_set_policy':
          if (options.readOnly) {
            return errorResult('readonly_endpoint_violation', 'Retention policy changes are blocked on read-only endpoints');
          }
          if (!args['policy'] || typeof args['policy'] !== 'object' || Array.isArray(args['policy'])) {
            return errorResult('invalid_request', 'retention_set_policy requires a policy object');
          }
          return jsonText(await setLifecyclePolicy(
            dispatcher.config.paths.userDataDir,
            args['policy'],
            dispatcher.nodeFederation.localNodeId,
          ));

        case 'retention_clear_policy':
          if (options.readOnly) {
            return errorResult('readonly_endpoint_violation', 'Retention policy changes are blocked on read-only endpoints');
          }
          return jsonText(await clearLifecyclePolicy(dispatcher.config.paths.userDataDir));

        case 'manage_project': {
          const tenantId = getMcpTenantFilter(options.auditContext);
          const action = typeof args['action'] === 'string' ? args['action'].trim() : 'list';
          const mutatingActions = new Set(['create', 'attach', 'promote', 'archive', 'delete']);
          if (options.readOnly && mutatingActions.has(action)) {
            return errorResult(
              'readonly_endpoint_violation',
              `Project action '${action}' is blocked on read-only endpoints`,
            );
          }
          const allowed = options.allowedWorkspaces ?? dispatcher.config.security.allowedWorkspaces;
          switch (action) {
            case 'list': {
              const projects = dispatcher.projectManager.listProjects({
                includeArchived: args['include_archived'] === true,
                nodeId: typeof args['node_id'] === 'string' ? args['node_id'] : undefined,
                tenantId,
              });
              return jsonText({
                ...(tenantId === undefined ? { projects_dir: dispatcher.projectManager.projectsDir } : {}),
                count: projects.length,
                projects,
              });
            }
            case 'get': {
              const id = typeof args['id'] === 'string' ? args['id'] : '';
              if (!id) return errorResult('invalid_request', 'manage_project get requires "id"');
              const proj = dispatcher.projectManager.getProject(id, { tenantId });
              if (!proj) return errorResult('project_not_found', `Project not found: ${id}`);
              return jsonText(proj);
            }
            case 'create': {
              const title = typeof args['title'] === 'string' ? args['title'] : '';
              const proj = await dispatcher.projectManager.createProject({
                id: typeof args['id'] === 'string' ? args['id'] : undefined,
                title,
                description: typeof args['description'] === 'string' ? args['description'] : undefined,
                path: typeof args['path'] === 'string' ? args['path'] : undefined,
                nodeId: typeof args['node_id'] === 'string' ? args['node_id'] : undefined,
                gitInit: args['git_init'] === true,
                allowedWorkspaces: allowed,
                tenantId,
              });
              return jsonText({ created: true, project: proj });
            }
            case 'attach': {
              const dirPath = typeof args['path'] === 'string' ? args['path'] : '';
              const proj = await dispatcher.projectManager.attachProject({
                id: typeof args['id'] === 'string' ? args['id'] : undefined,
                title: typeof args['title'] === 'string' ? args['title'] : undefined,
                path: dirPath,
                description: typeof args['description'] === 'string' ? args['description'] : undefined,
                nodeId: typeof args['node_id'] === 'string' ? args['node_id'] : undefined,
                allowedWorkspaces: allowed,
                tenantId,
              });
              return jsonText({ attached: true, project: proj });
            }
            case 'promote': {
              const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
              if (!runId) return errorResult('invalid_request', 'manage_project promote requires "run_id"');
              const task = await dispatcher.getTaskAsync(runId, options.auditContext);
              try { assertMcpTaskAccess(task, options.auditContext); }
              catch { return errorResult('not_found', 'Task not found: ' + runId); }
              const res = await dispatcher.projectManager.promoteRunToProject({
                runId,
                projectId: typeof args['id'] === 'string' ? args['id'] : undefined,
                title: typeof args['title'] === 'string' ? args['title'] : undefined,
                path: typeof args['path'] === 'string' ? args['path'] : undefined,
                stateStore: dispatcher.stateStore,
                allowedWorkspaces: allowed,
                tenantId,
              });
              return jsonText(res);
            }
            case 'archive': {
              const id = typeof args['id'] === 'string' ? args['id'] : '';
              if (!id) return errorResult('invalid_request', 'manage_project archive requires "id"');
              const proj = await dispatcher.projectManager.archiveProject(id, true, { tenantId });
              return jsonText({ archived: true, project: proj });
            }
            case 'delete': {
              const id = typeof args['id'] === 'string' ? args['id'] : '';
              if (!id) return errorResult('invalid_request', 'manage_project delete requires "id"');
              const res = await dispatcher.projectManager.deleteProject(id, {
                deleteFiles: args['delete_files'] === true,
                tenantId,
              });
              return jsonText(res);
            }
            default:
              return errorResult('invalid_request', `Unknown manage_project action: '${action}'`);
          }
        }

        case 'dispatch_task': {
          const verbose =
            typeof args['verbose'] === 'boolean'
              ? args['verbose']
              : Boolean(dispatcher.config.security.mcpVerboseDefault);
          const dispatchArgs = { ...args };
          delete dispatchArgs['verbose'];
          const remoteTargetId = typeof dispatchArgs['remote_target_agent_id'] === 'string' ? dispatchArgs['remote_target_agent_id'].trim() : '';
          if (remoteTargetId) {
            if (options.readOnly) return errorResult('read_only_forbidden', 'Remote Agent invocation is blocked on read-only gateway');
            const entry = dispatcher.agentRegistry.getAgent(remoteTargetId);
            if (!entry || entry.effective_enabled === false || (entry.federation_exposure ?? 'off') !== 'callable') {
              return errorResult('remote_agent_not_callable', `Agent '${remoteTargetId}' is not enabled with federation_exposure='callable' on this node`);
            }
            const allowedCallers = entry.federation_allowed_callers;
            if (Array.isArray(allowedCallers) && allowedCallers.length > 0) {
              // P51.1: Authorize caller allowlist exclusively against the cryptographically verified origin node ID,
              // never against raw unauthenticated forwarding headers (X-KestrelDock-Via / X-KestrelDock-Origin-Node-Id).
              const callerNode = options.auditContext?.trustedOriginNodeId ?? '';
              if (!callerNode || !allowedCallers.includes(callerNode)) {
                return errorResult('remote_agent_caller_forbidden', `Caller node '${callerNode || 'unknown'}' is not in this Agent's federation_allowed_callers`);
              }
            }
            const maxConc = entry.federation_max_concurrent ?? 0;
            let slotToken = '';
            if (maxConc > 0) {
              const slot = dispatcher.acquireRemoteAgentSlot(entry.id, maxConc);
              if (!slot.ok) {
                return errorResult('remote_agent_busy', `Agent '${remoteTargetId}' has reached max concurrent cross-node calls (${maxConc})`);
              }
              slotToken = slot.slotToken;
            }
            const cleanInputs = dispatchArgs['inputs'] && typeof dispatchArgs['inputs'] === 'object' && !Array.isArray(dispatchArgs['inputs'])
              ? { ...dispatchArgs['inputs'] } as Record<string, unknown>
              : undefined;
            if (cleanInputs) delete cleanInputs['workspace'];
            const localReq: Record<string, unknown> = {
              role: entry.role,
              agent_id: entry.id,
              task: dispatchArgs['task'],
              wait_seconds: typeof dispatchArgs['wait_seconds'] === 'number' ? dispatchArgs['wait_seconds'] : 0,
            };
            if (cleanInputs && Object.keys(cleanInputs).length > 0) localReq['inputs'] = cleanInputs;
            let view: Awaited<ReturnType<typeof dispatcher.dispatchTask>> | null = null;
            try {
              view = await dispatcher.dispatchTask(localReq, {
                readOnlyMode: false,
                allowedWorkspaces: options.allowedWorkspaces,
                inheritedCapabilityRequirements: options.inheritedCapabilityRequirements,
                auditContext: {
                  ...(options.auditContext ?? { initiator: 'remote_mcp' }),
                  initiator: 'remote_mcp',
                },
              });
            } finally {
              if (maxConc > 0) {
                dispatcher.commitRemoteAgentSlot(entry.id, slotToken, view?.run_id ?? null, view?.status ?? null);
              }
            }
            return jsonText(verbose ? view : compactTaskView(view as unknown as Record<string, unknown>));
          }
          const view = await dispatcher.dispatchTask(dispatchArgs, {
            readOnlyMode: options.readOnly,
            allowedWorkspaces: options.allowedWorkspaces,
            auditContext: options.auditContext ?? { initiator: 'mcp_client' },
            inheritedCapabilityRequirements: options.inheritedCapabilityRequirements,
          });
          return jsonText(verbose ? view : compactTaskView(view as unknown as Record<string, unknown>));
        }

        case 'dispatch_batch': {
          const tasks = args['tasks'];
          const batchId =
            typeof args['batch_id'] === 'string' ? args['batch_id'] : undefined;
          const res = await dispatcher.dispatchBatch(tasks as unknown[], batchId, {
            readOnlyMode: options.readOnly,
            allowedWorkspaces: options.allowedWorkspaces,
            auditContext: options.auditContext ?? { initiator: 'mcp_client' },
            inheritedCapabilityRequirements: options.inheritedCapabilityRequirements,
          });
          return jsonText(res);
        }

        case 'wait_for_tasks': {
          const runIds = Array.isArray(args['run_ids'])
            ? args['run_ids'].filter((x): x is string => typeof x === 'string')
            : [];
          if (runIds.length === 0) {
            return errorResult('invalid_request', 'run_ids must be a non-empty string array');
          }
          const mode = args['mode'] === 'any' ? 'any' : 'all';
          const timeoutSeconds =
            typeof args['timeout_seconds'] === 'number' ? args['timeout_seconds'] : 25;
          for (const runId of runIds) {
            if (!parseFederatedRunId(runId)) {
              const task = dispatcher.getTask(runId);
              try { assertMcpTaskAccess(task, options.auditContext); }
              catch { return errorResult('not_found', 'One or more tasks were not found'); }
            }
          }
          let res: Awaited<ReturnType<KestrelDockDispatcher['waitForTasks']>>;
          try {
            res = await dispatcher.waitForTasks(runIds, mode, timeoutSeconds, options.auditContext);
          } catch (err) {
            if (err instanceof PolicyViolationError && err.code === 'not_found') {
              return errorResult('not_found', 'One or more tasks were not found');
            }
            throw err;
          }
          const seenIds = new Set<string>();
          for (const task of res.tasks) {
            try { assertMcpTaskAccess(task, options.auditContext); }
            catch { return errorResult('not_found', 'One or more tasks were not found'); }
            seenIds.add(task.run_id);
          }
          for (const runId of runIds) {
            if (!seenIds.has(runId)) {
              return errorResult('not_found', 'One or more tasks were not found');
            }
          }
          return jsonText(res);
        }

        case 'get_task': {
          const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
          if (!runId) return errorResult('invalid_request', 'Missing run_id');
          const verbose =
            typeof args['verbose'] === 'boolean'
              ? args['verbose']
              : Boolean(dispatcher.config.security.mcpVerboseDefault);
          const task = await dispatcher.getTaskAsync(runId, options.auditContext);
          if (!task) return errorResult('not_found', 'Task not found: ' + runId);
          try { assertMcpTaskAccess(task, options.auditContext); }
          catch { return errorResult('not_found', 'Task not found: ' + runId); }
          return jsonText(verbose ? task : compactTaskView(task as unknown as Record<string, unknown>));
        }

        case 'get_task_events': {
          const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
          if (!runId) return errorResult('invalid_request', 'Missing run_id');
          const page = await dispatcher.getTaskEvents(
            runId,
            typeof args['limit'] === 'number' ? args['limit'] : 100,
            typeof args['after_id'] === 'number' ? args['after_id'] : 0,
            options.auditContext,
          );
          if (!page) return errorResult('not_found', 'Task not found: ' + runId);
          try { assertMcpTaskAccess(page, options.auditContext); }
          catch { return errorResult('not_found', 'Task not found: ' + runId); }
          return jsonText(page);
        }

        case 'list_agent_directory': {
          const dir = dispatcher.getLocalFederationAgentDirectory();
          const ifDigest = typeof args['if_digest'] === 'string' ? args['if_digest'] : '';
          if (ifDigest && ifDigest === dir.digest) {
            return jsonText({ schemaVersion: 1, nodeId: dir.nodeId, notModified: true, digest: dir.digest, entries: [] });
          }
          return jsonText({ ...dir, notModified: false });
        }

        case 'get_node_capability_snapshot': {
          const nodeId = args['node_id'];
          if (nodeId !== undefined && (typeof nodeId !== 'string' || nodeId.trim().length === 0 || nodeId.length > 128)) {
            return errorResult('invalid_capability_query', 'Invalid node_id');
          }
          try {
            return jsonText(await dispatcher.queryNodeCapabilitySnapshot(nodeId as string | undefined));
          } catch {
            return errorResult('capability_snapshot_unavailable', 'Capability snapshot is unavailable');
          }
        }

        case 'match_node_capability_candidates': {
          const requirementSet = args['requirement_set'];
          if (!requirementSet || typeof requirementSet !== 'object' || Array.isArray(requirementSet)) {
            return errorResult('invalid_capability_match', 'Missing or invalid requirement_set');
          }
          const limit = args['limit'] === undefined ? 25 : args['limit'];
          if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 25) {
            return errorResult('invalid_capability_match', 'Invalid candidate limit');
          }
          try {
            const result = await dispatcher.previewNodeCapabilityMatch(requirementSet, limit);
            if (result.validationStatus !== 'valid') return errorResult('invalid_capability_match', result.reasonCode ?? 'Invalid capability requirements');
            return jsonText(result);
          } catch {
            return errorResult('capability_match_unavailable', 'Capability match preview is unavailable');
          }
        }

        case 'list_federated_node_capability_snapshots': {
          const limit = typeof args['limit'] === 'number' ? args['limit'] : 25;
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25) {
            return errorResult('invalid_capability_query', 'Invalid limit');
          }
          try {
            return jsonText(await dispatcher.listFederatedNodeCapabilitySnapshots(limit));
          } catch {
            return errorResult('federated_capability_query_unavailable', 'Federated capability query is unavailable');
          }
        }

        case 'list_federated_metric_samples': {
          try {
            return jsonText(await dispatcher.listFederatedMetricSamples(args, typeof args['cursor'] === 'string' ? args['cursor'] : undefined));
          } catch (error) {
            return errorResult('invalid_metric_query', error instanceof Error ? error.message : 'Invalid federated metric query');
          }
        }
        case 'get_metric_definitions': {
          return jsonText(dispatcher.getMetricDefinitions());
        }
        case 'list_metric_samples': {
          try {
            return jsonText(dispatcher.listMetricSamples(args));
          } catch (error) {
            return errorResult('invalid_metric_query', error instanceof Error ? error.message : 'Invalid metric query');
          }
        }
        case 'list_operation_runbooks': {
          return jsonText({ runbooks: listReadOnlyOperationRunbooks(), scope: 'local_node' });
        }

        case 'run_readonly_operation_runbook': {
          const runbookId = args['runbook_id'];
          const maxBytesValue = args['max_bytes'];
          if (typeof runbookId !== 'string' || (maxBytesValue !== undefined && typeof maxBytesValue !== 'number')) {
            return errorResult('invalid_request', 'runbook_id and numeric max_bytes are required');
          }
          const maxBytes = typeof maxBytesValue === 'number' ? maxBytesValue : undefined;
          try {
            return jsonText(await executeReadOnlyOperationRunbook(dispatcher, runbookId, { maxBytes }));
          } catch (error) {
            return errorResult('operation_runbook_failed', error instanceof Error ? error.message : 'Read-only runbook failed');
          }
        }

        case 'prepare_role_concurrency_change': {
          const actorId = getTrustedApprovalActor(options);
          if (!actorId) return errorResult('authenticated_operator_required', 'Preparing a mutating runbook proposal requires a trusted authenticated remote MCP operator');
          const roleKey = args['role_key'];
          if (typeof roleKey !== 'string') return errorResult('invalid_request', 'role_key is required');
          const generatedAt = new Date().toISOString();
          const requestId = `operator:role_concurrency:${randomUUID()}`;
          try {
            const proposal = await prepareRoleConcurrencyChangeProposal(dispatcher, { requestId, roleKey, generatedAt });
            dispatcher.stateStore.registerOperationProposals([proposal], 'operator_request');
            const fingerprint = fingerprintOperationProposal(proposal);
            if (!fingerprint) return errorResult('invalid_operation_proposal', 'Generated proposal failed fingerprint validation');
            const policy = evaluateOperationProposalPolicy(proposal);
            recordOperationAuditEvent(dispatcher, 'operation_proposal_prepared', proposal.id, {
              proposalFingerprint: fingerprint, policyDecision: policy.decision,
              policyVersion: OPERATION_PROPOSAL_POLICY_VERSION, actorId, runbookId: 'set_role_concurrency_limit',
              roleKey, previousLimit: proposal.action.parameters.previousLimit, targetLimit: proposal.action.parameters.targetLimit,
            });
            recordOperationAuditEvent(dispatcher, 'operation_proposal_evaluated', proposal.id, {
              proposalFingerprint: fingerprint, policyDecision: policy.decision,
              policyVersion: OPERATION_PROPOSAL_POLICY_VERSION, policyReasonCode: policy.reasons[0],
              runbookId: 'set_role_concurrency_limit',
            });
            return jsonText({
              proposal,
              fingerprint,
              preparedBy: actorId,
              policy,
              executionAllowed: false,
              message: 'Proposal prepared only. Approve the exact fingerprint before executing the runbook.',
            });
          } catch (error) {
            return errorResult('role_concurrency_proposal_failed', error instanceof Error ? error.message : 'Unable to prepare role concurrency proposal');
          }
        }

        case 'execute_approved_operation_runbook': {
          const actorId = getTrustedApprovalActor(options);
          if (!actorId) return errorResult('authenticated_operator_required', 'Runbook execution requires a trusted authenticated remote MCP operator');
          const proposalId = args['proposal_id'];
          const fingerprint = args['proposal_fingerprint'];
          if (typeof proposalId !== 'string' || typeof fingerprint !== 'string' || args['confirm'] !== true) {
            return errorResult('explicit_confirmation_required', 'Execution requires proposal_id, proposal_fingerprint and confirm=true');
          }
          let executionCreated = false;
          let actionApplied = false;
          try {
            const stored = dispatcher.stateStore.getOperationProposal(proposalId);
            if (!stored) return errorResult('not_found', 'Operation proposal not found');
            if (stored.fingerprint !== fingerprint) return errorResult('stale_proposal', 'Proposal fingerprint does not match the current snapshot');
            if (stored.status !== 'approved' || !stored.approvedBy) return errorResult('approval_required', 'The exact proposal must be approved before runbook execution');
            const policy = evaluateOperationProposalPolicy(stored.proposal);
            if (policy.decision === 'blocked') return errorResult('operation_proposal_policy_blocked', 'Policy blocked runbook execution', { policy });

            const existing = dispatcher.stateStore.getOperationRunbookExecution(proposalId, fingerprint);
            if (existing && existing.nodeId !== dispatcher.nodeFederation.localNodeId) return errorResult('runbook_node_mismatch', 'Execution ledger belongs to another node');
            if (existing?.status === 'applied') {
              const runtimeOverridePresent = dispatcher.scheduler.getRoleConcurrencyOverride(existing.roleKey) === existing.targetLimit;
              if (!runtimeOverridePresent) return errorResult('runtime_override_not_present', 'Execution was recorded but its runtime-only override is no longer present; prepare a fresh proposal');
              return jsonText({ ...existing, idempotent: true, runtimeOverridePresent, policy });
            }
            if (existing?.status === 'pending') {
              const currentOverride = dispatcher.scheduler.getRoleConcurrencyOverride(existing.roleKey);
              if (currentOverride === existing.targetLimit) {
                const reconciled = dispatcher.stateStore.completeOperationRunbookExecution(proposalId, fingerprint);
                if (!reconciled) return errorResult('runbook_ledger_reconciliation_failed', 'Unable to reconcile pending execution record');
                recordOperationAuditEvent(dispatcher, 'operation_runbook_execution_applied', proposalId, {
                  proposalFingerprint: fingerprint, executionId: reconciled.executionId, runbookId: reconciled.runbookId,
                  approverId: reconciled.approvedBy, actorId, roleKey: reconciled.roleKey,
                  previousLimit: reconciled.previousLimit, targetLimit: reconciled.targetLimit, status: reconciled.status,
                });
                return jsonText({ ...reconciled, idempotent: true, reconciled: true, policy });
              }
              const errorCode = currentOverride === existing.previousOverride ? 'interrupted_before_apply' : 'runtime_state_conflict';
              const failed = dispatcher.stateStore.failOperationRunbookExecution(proposalId, fingerprint, errorCode);
              recordOperationAuditEvent(dispatcher, 'operation_runbook_execution_failed', proposalId, {
                proposalFingerprint: fingerprint, executionId: failed?.executionId, runbookId: existing.runbookId,
                approverId: existing.approvedBy, actorId, roleKey: existing.roleKey, errorCode, status: 'failed',
              });
              return errorResult('runbook_execution_interrupted', 'A pending execution could not be safely reconciled; create a fresh proposal', { errorCode });
            }
            if (existing?.status === 'rolled_back') return errorResult('runbook_already_rolled_back', 'This proposal execution was rolled back; prepare a fresh proposal before applying again');
            if (existing?.status === 'failed') return errorResult('runbook_execution_failed', 'This proposal execution previously failed; prepare a fresh proposal');

            let executionId: string | null = null;
            const result = await executeApprovedRoleConcurrencyChange(dispatcher, {
              proposal: stored.proposal,
              fingerprint,
              approvalStatus: stored.status,
              approvedBy: stored.approvedBy,
              executedBy: actorId,
              beforeApply: () => {
                const begun = dispatcher.stateStore.beginOperationRunbookExecution({
                  proposalId,
                  fingerprint,
                  nodeId: stored.proposal.action.target.nodeId!,
                  roleKey: stored.proposal.action.target.roleKey!,
                  previousLimit: stored.proposal.action.parameters.previousLimit!,
                  targetLimit: stored.proposal.action.parameters.targetLimit!,
                  previousOverride: stored.proposal.action.parameters.previousOverride,
                  approvedBy: stored.approvedBy!,
                  executedBy: actorId,
                });
                if (!begun.created) throw new Error(`Runbook execution already exists with status ${begun.record.status}`);
                executionCreated = true;
                executionId = begun.record.executionId;
                recordOperationAuditEvent(dispatcher, 'operation_runbook_execution_started', proposalId, {
                  proposalFingerprint: fingerprint, executionId: begun.record.executionId, runbookId: begun.record.runbookId,
                  approverId: begun.record.approvedBy, actorId, roleKey: begun.record.roleKey,
                  previousLimit: begun.record.previousLimit, targetLimit: begun.record.targetLimit, status: begun.record.status,
                });
              },
            });
            actionApplied = true;
            const completed = dispatcher.stateStore.completeOperationRunbookExecution(proposalId, fingerprint);
            if (!completed) return errorResult('runbook_ledger_pending', 'Runtime override was applied but the ledger remains pending; retry to reconcile safely');
            recordOperationAuditEvent(dispatcher, 'operation_runbook_execution_applied', proposalId, {
              proposalFingerprint: fingerprint, executionId: completed.executionId, runbookId: completed.runbookId,
              approverId: completed.approvedBy, actorId, roleKey: completed.roleKey,
              previousLimit: completed.previousLimit, targetLimit: completed.targetLimit, status: completed.status,
            });
            return jsonText({ ...result, executionId: executionId ?? completed.executionId, ledgerStatus: completed.status, idempotent: false, policy });
          } catch (error) {
            if (executionCreated && !actionApplied) {
              const failed = dispatcher.stateStore.failOperationRunbookExecution(proposalId, fingerprint, 'runbook_execution_failed');
              recordOperationAuditEvent(dispatcher, 'operation_runbook_execution_failed', proposalId, {
                proposalFingerprint: fingerprint, executionId: failed?.executionId,
                runbookId: 'set_role_concurrency_limit', actorId, status: 'failed', errorCode: 'runbook_execution_failed',
              });
            }
            return errorResult('operation_runbook_execution_failed', error instanceof Error ? error.message : 'Approved runbook execution failed');
          }
        }

        case 'rollback_approved_operation_runbook': {
          const actorId = getTrustedApprovalActor(options);
          if (!actorId) return errorResult('authenticated_operator_required', 'Runbook rollback requires a trusted authenticated remote MCP operator');
          const proposalId = args['proposal_id'];
          const fingerprint = args['proposal_fingerprint'];
          if (typeof proposalId !== 'string' || typeof fingerprint !== 'string' || args['confirm'] !== true) {
            return errorResult('explicit_confirmation_required', 'Rollback requires proposal_id, proposal_fingerprint and confirm=true');
          }
          try {
            const record = dispatcher.stateStore.getOperationRunbookExecution(proposalId, fingerprint);
            if (!record) return errorResult('runbook_execution_not_found', 'No persisted execution exists for this proposal snapshot');
            if (record.status === 'rolled_back') return jsonText({ ...record, idempotent: true });
            if (record.status !== 'applied') return errorResult('runbook_not_applied', 'Only an applied runbook execution can be rolled back');
            const rollback = rollbackRoleConcurrencyRunbook(dispatcher, {
              executionId: record.executionId,
              proposalId: record.proposalId,
              nodeId: record.nodeId,
              roleKey: record.roleKey,
              previousLimit: record.previousLimit,
              targetLimit: record.targetLimit,
              previousOverride: record.previousOverride,
              status: record.status,
              rollbackBy: actorId,
            });
            const rolledBack = dispatcher.stateStore.rollbackOperationRunbookExecution(proposalId, fingerprint, actorId, rollback.rolledBackAt);
            if (!rolledBack) return errorResult('runbook_rollback_ledger_pending', 'Runtime override was restored but rollback ledger update is pending; retry to reconcile safely');
            recordOperationAuditEvent(dispatcher, 'operation_runbook_rolled_back', proposalId, {
              proposalFingerprint: fingerprint, executionId: rolledBack.executionId, runbookId: rolledBack.runbookId,
              approverId: rolledBack.approvedBy, actorId, roleKey: rolledBack.roleKey,
              previousLimit: rolledBack.previousLimit, targetLimit: rolledBack.targetLimit,
              restoredOverride: rollback.restoredOverride, rollbackVerified: true, status: rolledBack.status,
            });
            return jsonText({ ...rollback, ledgerStatus: rolledBack.status });
          } catch (error) {
            return errorResult('operation_runbook_rollback_failed', error instanceof Error ? error.message : 'Runbook rollback failed');
          }
        }

        case 'list_operation_runbook_executions': {
          const limitValue = args['limit'];
          if (limitValue !== undefined && typeof limitValue !== 'number') return errorResult('invalid_runbook_execution_query', 'limit must be numeric');
          const limit = typeof limitValue === 'number' ? limitValue : 100;
          try {
            return jsonText({ items: dispatcher.stateStore.listOperationRunbookExecutions(limit, getMcpTenantFilter(options.auditContext)), scope: 'local_node' });
          } catch (error) {
            return errorResult('invalid_runbook_execution_query', error instanceof Error ? error.message : 'Invalid runbook execution query');
          }
        }

        case 'ops_fleet_snapshot': {
          const host = dispatcher.getOpsServiceHost();
          return jsonText(await buildHubAuthoritativeFleetSnapshot(host, { refresh: args['refresh'] === true }));
        }

        case 'ops_node_diagnostics': {
          const nodeId = args['node_id'];
          if (typeof nodeId !== 'string' || !nodeId.trim()) {
            return errorResult('invalid_node_id', 'node_id must be a non-empty string');
          }
          try {
            const host = dispatcher.getOpsServiceHost();
            return jsonText(await buildHubNodeDiagnostics(host, nodeId.trim()));
          } catch (err) {
            if (err instanceof PolicyViolationError) {
              return errorResult(err.code, redactSensitiveText(err.message).slice(0, 400));
            }
            throw err;
          }
        }

        case 'ops_hub_cache_audit': {
          const host = dispatcher.getOpsServiceHost();
          return jsonText(await buildHubCacheAudit(host));
        }

        case 'ops_execute_action': {
          const host = dispatcher.getOpsServiceHost();
          if (options.readOnly && args['dry_run'] !== true) {
            return errorResult('readonly_endpoint_violation', 'Ops action execution is blocked on read-only endpoints (dry_run previews are allowed)');
          }
          const actionKind = typeof args['action_kind'] === 'string' ? args['action_kind'] : '';
          const targetNodeId = typeof args['target_node_id'] === 'string' && args['target_node_id'].trim()
            ? args['target_node_id'].trim()
            : undefined;
          const params = args['params'] && typeof args['params'] === 'object' && !Array.isArray(args['params'])
            ? args['params'] as Record<string, unknown>
            : {};
          const preview = args['preview'] && typeof args['preview'] === 'object' && !Array.isArray(args['preview'])
            ? args['preview'] as { items?: number; bytes?: number }
            : undefined;

          if (args['dry_run'] === true) {
            try {
              if (actionKind === 'release_rollout') {
                return jsonText(await buildOpsReleaseDryRun(dispatcher, params));
              }
              return jsonText(await evaluateOpsActionPreview(host, {
                action_kind: actionKind,
                ...(targetNodeId ? { target_node_id: targetNodeId } : {}),
                params,
                ...(preview ? { preview } : {}),
              }));
            } catch (err) {
              if (err instanceof PolicyViolationError) {
                return errorResult(err.code, redactSensitiveText(err.message).slice(0, 400));
              }
              return errorResult('ops_preview_failed', redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 400));
            }
          }

          if (!(OPS_ACTION_KINDS as readonly string[]).includes(actionKind)) {
            return errorResult('invalid_action_kind', `Unknown action_kind '${actionKind}'`);
          }
          const stepKey = typeof args['step_key'] === 'string' && args['step_key'].trim()
            ? args['step_key'].trim()
            : 'default';
          if (!/^[a-zA-Z0-9_-]{1,64}$/.test(stepKey)) {
            return errorResult('invalid_step_key', 'step_key must match ^[a-zA-Z0-9_-]{1,64}$');
          }
          const idempotencyScope = typeof args['idempotency_scope'] === 'string' && args['idempotency_scope'].trim()
            ? args['idempotency_scope'].trim()
            : undefined;
          if (idempotencyScope !== undefined && (idempotencyScope.length < 1 || idempotencyScope.length > 200)) {
            return errorResult('invalid_idempotency_scope', 'idempotency_scope must be 1-200 characters');
          }
          const humanApproval = args['human_approval'] && typeof args['human_approval'] === 'object' && !Array.isArray(args['human_approval'])
            ? args['human_approval'] as {
                workflow_run_id: string;
                node_id: string;
                approver_id: string;
                approved_at: string;
                action_hash: string;
              }
            : undefined;
          try {
            const stats = await executeOpsRemediateCore(
              host,
              {
                action_kind: actionKind,
                step_key: stepKey,
                ...(targetNodeId ? { target_node_id: targetNodeId } : {}),
                params,
                approval_node_id: undefined,
                ...(idempotencyScope ? { idempotency_scope: idempotencyScope } : {}),
                ...(humanApproval ? { human_approval: humanApproval } : {}),
              },
              { localTaskRunId: 'mcp:' + randomUUID(), localParentRunId: null },
            );
            return jsonText({ ok: true, stats });
          } catch (err) {
            return errorResult(
              err instanceof PolicyViolationError ? err.code : 'ops_action_failed',
              redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 400),
            );
          }
        }

        case 'list_operation_audit_events': {
          const proposalId = args['proposal_id'];
          const afterId = typeof args['after_id'] === 'number' ? args['after_id'] : 0;
          const limit = typeof args['limit'] === 'number' ? args['limit'] : 100;
          if (typeof proposalId !== 'string') return errorResult('invalid_operation_audit_query', 'proposal_id is required');
          try {
            const result = dispatcher.stateStore.listOperationsEvents({
              resourceKind: 'system', resourceId: proposalId, afterId, limit, tenantId: getMcpTenantFilter(options.auditContext),
            });
            const items = result.items.filter((item) => item.event.eventType.startsWith('operation.'));
            return jsonText({ items, nextAfterId: result.nextAfterId, hasMore: result.hasMore, scope: 'local_node', proposalId });
          } catch (error) {
            return errorResult('invalid_operation_audit_query', error instanceof Error ? error.message : 'Invalid operation audit query');
          }
        }

        case 'list_operation_proposals': {
          const limit = typeof args['limit'] === 'number' ? args['limit'] : 100;
          try {
            const items = dispatcher.stateStore.listOperationProposals(limit, undefined, getMcpTenantFilter(options.auditContext)).map((stored) => ({
              ...stored,
              policy: evaluateOperationProposalPolicy(stored.proposal),
            }));
            return jsonText({ items, scope: 'local_registry' });
          } catch (error) {
            return errorResult('invalid_operation_proposal_query', error instanceof Error ? error.message : 'Invalid operation proposal query');
          }
        }

        case 'evaluate_operation_proposal': {
          const proposalId = args['proposal_id'];
          const fingerprint = args['proposal_fingerprint'];
          if (typeof proposalId !== 'string' || typeof fingerprint !== 'string') {
            return errorResult('invalid_request', 'proposal_id and proposal_fingerprint are required');
          }
          try {
            const stored = dispatcher.stateStore.getOperationProposal(proposalId, getMcpTenantFilter(options.auditContext));
            if (!stored) return errorResult('not_found', 'Operation proposal not found');
            if (stored.fingerprint !== fingerprint) return errorResult('stale_proposal', 'Proposal fingerprint does not match the current snapshot');
            const policy = evaluateOperationProposalPolicy(stored.proposal);
            recordOperationAuditEvent(dispatcher, 'operation_proposal_evaluated', proposalId, {
              proposalFingerprint: fingerprint, policyDecision: policy.decision,
              policyVersion: OPERATION_PROPOSAL_POLICY_VERSION, policyReasonCode: policy.reasons[0],
              runbookId: 'set_role_concurrency_limit',
            });
            return jsonText({
              proposal: stored.proposal,
              fingerprint: stored.fingerprint,
              status: stored.status,
              approvedBy: stored.approvedBy ?? null,
              approvedAt: stored.approvedAt ?? null,
              policy,
            });
          } catch (error) {
            return errorResult('invalid_operation_proposal', error instanceof Error ? error.message : 'Invalid operation proposal');
          }
        }

        case 'approve_operation_proposal': {
          if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Operation proposal approval is blocked on read-only endpoints');
          const actorId = getTrustedApprovalActor(options);
          if (!actorId) return errorResult('authenticated_operator_required', 'Approval requires a trusted authenticated remote MCP operator identity');
          const proposalId = args['proposal_id'];
          const fingerprint = args['proposal_fingerprint'];
          if (typeof proposalId !== 'string' || typeof fingerprint !== 'string' || args['confirm'] !== true) {
            return errorResult('explicit_confirmation_required', 'Approval requires proposal_id, proposal_fingerprint and confirm=true');
          }
          try {
            const stored = dispatcher.stateStore.getOperationProposal(proposalId);
            if (!stored) return errorResult('not_found', 'Operation proposal not found');
            if (stored.fingerprint !== fingerprint) return errorResult('stale_proposal', 'Proposal fingerprint does not match the current snapshot');
            const policy = evaluateOperationProposalPolicy(stored.proposal);
            recordOperationAuditEvent(dispatcher, 'operation_proposal_evaluated', proposalId, {
              proposalFingerprint: fingerprint, policyDecision: policy.decision,
              policyVersion: OPERATION_PROPOSAL_POLICY_VERSION, policyReasonCode: policy.reasons[0],
              actorId, runbookId: 'set_role_concurrency_limit',
            });
            if (policy.decision === 'blocked') return errorResult('operation_proposal_policy_blocked', 'Policy blocked approval for this proposal', { policy });
            const approved = dispatcher.stateStore.approveOperationProposal(
              proposalId, fingerprint, actorId, OPERATION_PROPOSAL_POLICY_VERSION,
            );
            if (!approved) return errorResult('stale_operation_proposal', 'Proposal is expired, superseded or changed; fetch and review the latest proposal');
            recordOperationAuditEvent(dispatcher, 'operation_proposal_approved', proposalId, {
              proposalFingerprint: fingerprint, approverId: actorId,
              policyVersion: OPERATION_PROPOSAL_POLICY_VERSION, policyDecision: policy.decision,
              runbookId: 'set_role_concurrency_limit', status: approved.status,
            });
            return jsonText({
              proposalId: approved.proposal.id,
              status: approved.status,
              approvedBy: approved.approvedBy ?? null,
              approvedAt: approved.approvedAt ?? null,
              policyVersion: approved.policyVersion ?? null,
              policy,
              executionAllowed: false,
              executed: false,
              message: 'Approval recorded. No operation was executed.',
            });
          } catch (error) {
            return errorResult('operation_proposal_approval_failed', error instanceof Error ? error.message : 'Unable to approve operation proposal');
          }
        }

        case 'list_operations_incidents': {
          const query: OperationsIncidentQuery = {
            ...(typeof args['after_id'] === 'number' ? { afterId: args['after_id'] } : {}),
            ...(typeof args['limit'] === 'number' ? { limit: args['limit'] } : {}),
            ...(typeof args['status'] === 'string' ? { status: args['status'] as OperationsIncidentQuery['status'] } : {}),
            ...(typeof args['category'] === 'string' ? { category: args['category'] as OperationsIncidentQuery['category'] } : {}),
            ...(typeof args['severity'] === 'string' ? { severity: args['severity'] as OperationsIncidentQuery['severity'] } : {}),
            ...(typeof args['resource_kind'] === 'string' ? { resourceKind: args['resource_kind'] as OperationsIncidentQuery['resourceKind'] } : {}),
            ...(typeof args['resource_id'] === 'string' ? { resourceId: args['resource_id'] } : {}),
            ...(typeof args['run_id'] === 'string' ? { runId: args['run_id'] } : {}),
            ...(typeof args['node_id'] === 'string' ? { nodeId: args['node_id'] } : {}),
            tenantId: getMcpTenantFilter(options.auditContext),
          };
          try { return jsonText(dispatcher.stateStore.listOperationsIncidents(query)); }
          catch (error) { return errorResult('invalid_incident_query', error instanceof Error ? error.message : 'Invalid incident query'); }
        }
        case 'get_operations_incident': {
          const id = args['incident_id'];
          if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return errorResult('invalid_request', 'incident_id must be a positive integer');
          const incident = dispatcher.stateStore.getOperationsIncident(id, getMcpTenantFilter(options.auditContext));
          return incident ? jsonText(incident) : errorResult('not_found', 'Operations incident not found');
        }
        case 'acknowledge_operations_incident': {
          if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Incident acknowledgement is blocked on read-only endpoints');
          const id = args['incident_id'];
          if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return errorResult('invalid_request', 'incident_id must be a positive integer');
          const actorId = typeof options.auditContext?.initiatorId === 'string' ? options.auditContext.initiatorId : 'local-operator';
          try { return jsonText(dispatcher.stateStore.acknowledgeOperationsIncident(id, actorId)); }
          catch (error) { return errorResult('incident_action_failed', error instanceof Error ? error.message : 'Unable to acknowledge incident'); }
        }
        case 'resolve_operations_incident': {
          if (options.readOnly) return errorResult('readonly_endpoint_violation', 'Incident resolution is blocked on read-only endpoints');
          const id = args['incident_id'];
          const resolutionCode = args['resolution_code'];
          if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof resolutionCode !== 'string'
            || !OPERATIONS_INCIDENT_RESOLUTION_CODES.includes(resolutionCode as never)) {
            return errorResult('invalid_request', 'incident_id or resolution_code is invalid');
          }
          const actorId = typeof options.auditContext?.initiatorId === 'string' ? options.auditContext.initiatorId : 'local-operator';
          try { return jsonText(dispatcher.stateStore.resolveOperationsIncident(id, actorId, resolutionCode as OperationsIncidentResolutionCode)); }
          catch (error) { return errorResult('incident_action_failed', error instanceof Error ? error.message : 'Unable to resolve incident'); }
        }

        case 'get_trace_events': {
          const traceId = typeof args['trace_id'] === 'string' ? args['trace_id'] : '';
          if (!traceId) return errorResult('invalid_request', 'Missing trace_id');
          try {
            assertMcpTraceAccess(dispatcher, traceId, options.auditContext);
            return jsonText(dispatcher.getTraceEvents(
              traceId, typeof args['limit'] === 'number' ? args['limit'] : 100,
              typeof args['after_id'] === 'number' ? args['after_id'] : 0,
            ));
          } catch (error) {
            return errorResult('invalid_request', error instanceof Error ? error.message : 'Invalid trace_id');
          }
        }

        case 'get_trace_timeline': {
          const traceId = typeof args['trace_id'] === 'string' ? args['trace_id'] : '';
          if (!traceId) return errorResult('invalid_request', 'Missing trace_id');
          try {
            assertMcpTraceAccess(dispatcher, traceId, options.auditContext);
            return jsonText(await dispatcher.getTraceTimeline(
              traceId, typeof args['limit'] === 'number' ? args['limit'] : 100,
              typeof args['after_id'] === 'number' ? args['after_id'] : 0,
              typeof args['cursor'] === 'string' ? args['cursor'] : undefined,
              args['include_federated'] !== false,
              options.auditContext,
            ));
          } catch (error) {
            return errorResult('invalid_request', error instanceof Error ? error.message : 'Invalid trace_id');
          }
        }

        case 'list_tasks': {
          const tenantFilter = isPrivilegedArtifactPrincipal(options.auditContext)
            ? undefined
            : getMcpTenantFilter(options.auditContext);
          const tasks = dispatcher.listTasks({
            batchId: typeof args['batch_id'] === 'string' ? args['batch_id'] : undefined,
            role: typeof args['role'] === 'string' ? args['role'] : undefined,
            status: typeof args['status'] === 'string' ? (args['status'] as TaskStatus) : undefined,
            ...(tenantFilter !== undefined ? { tenantId: tenantFilter } : {}),
            limit: typeof args['limit'] === 'number' ? args['limit'] : undefined,
          }).filter((task) => {
            if (isPrivilegedArtifactPrincipal(options.auditContext)) return true;
            return getAuditTenantId(task.audit_context) === getMcpTenantFilter(options.auditContext);
          });
          return jsonText({ tasks });
        }

        case 'cancel_task': {
          if (options.readOnly) {
            return errorResult('readonly_endpoint_violation', 'Cancelling tasks is blocked on read-only endpoints');
          }
          const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
          if (!runId) return errorResult('invalid_request', 'Missing run_id');
          const task = await dispatcher.getTaskAsync(runId, options.auditContext);
          try { assertMcpTaskAccess(task, options.auditContext); }
          catch { return errorResult('not_found', 'Task not found: ' + runId); }
          const res = await dispatcher.cancelTask(runId, options.auditContext);
          if (!res) return errorResult('not_found', `Task not found: ${runId}`);
          return jsonText(res);
        }

        case 'create_artifact_download_link': {
          if (!options.artifactSigningSecret) {
            return errorResult('download_link_unavailable', 'Download links are available only through an initialized authenticated Gateway.');
          }
          const runId = typeof args['run_id'] === 'string' ? args['run_id'].trim() : '';
          const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
          const ttlSeconds = typeof args['ttl_seconds'] === 'number' ? args['ttl_seconds'] : 900;
          if (!runId || !name || !Number.isSafeInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 1800) {
            return errorResult('invalid_request', 'run_id, name and ttl_seconds (30–1800) are required.');
          }

          const federated = parseFederatedRunId(runId);
          const nodeId = federated?.nodeId ?? dispatcher.nodeFederation.localNodeId;
          const targetRunId = federated?.remoteRunId ?? runId;
          const listing = federated
            ? await dispatcher.nodeFederation.callRemoteMcpTool<ReturnType<RunAssetRegistry['list']>>(
              nodeId, 'assets_list', { run_id: targetRunId, kind: 'artifact', limit: 1000, offset: 0 },
              { auditContext: options.auditContext },
            )
            : new RunAssetRegistry(dispatcher.stateStore).list({
              runId: targetRunId, tenantId: getMcpTenantFilter(options.auditContext), kind: 'artifact', limit: 1000,
            });
          const matches = listing.items.filter((asset) => asset.kind === 'artifact' && asset.name === name);
          if (matches.length !== 1 || matches[0]!.state !== 'available') {
            return errorResult('artifact_not_found', 'A unique, available registered artifact with this name was not found.');
          }
          const asset = matches[0]!;
          const verification = federated
            ? await dispatcher.nodeFederation.callRemoteMcpTool<ReturnType<RunAssetRegistry['verify']>>(
              nodeId, 'assets_verify', { run_id: targetRunId, kind: 'artifact', limit: 1000, offset: 0 },
              { auditContext: options.auditContext },
            )
            : new RunAssetRegistry(dispatcher.stateStore).verify({
              runId: targetRunId,
              tenantId: getMcpTenantFilter(options.auditContext),
              kind: 'artifact',
              limit: 1000,
              offset: 0,
            });
          const verified = verification.items.find((item) => item.assetId === asset.assetId);
          if (!verified || (verified.state !== 'match' && verified.state !== 'hashed') || !verified.actualSha256) {
            return errorResult('artifact_integrity_failed', 'The registered artifact could not pass SHA-256 verification.');
          }

          const token = createArtifactDownloadToken({
            nodeId,
            runId: targetRunId,
            artifactName: name,
            sha256: verified.actualSha256,
          }, options.artifactSigningSecret, { ttlSeconds });
          const downloadPath = '/dl/' + token;
          const downloadUrl = options.downloadBaseUrl
            ? new URL(downloadPath, options.downloadBaseUrl).toString()
            : null;
          return jsonText({
            node_id: nodeId,
            run_id: targetRunId,
            artifact_name: name,
            sha256: verified.actualSha256,
            size_bytes: verified.sizeBytes,
            mime_type: asset.mimeType,
            expires_at: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
            expires_in_seconds: ttlSeconds,
            download_path: downloadPath,
            download_url: downloadUrl,
            url_note: downloadUrl ? undefined : 'Append download_path to this node Gateway public URL.',
          });
        }

        case 'get_artifact': {
          const runId = typeof args['run_id'] === 'string' ? args['run_id'] : '';
          const name = typeof args['name'] === 'string' ? args['name'] : '';
          if (!runId || !name) {
            return errorResult('invalid_request', 'Both run_id and name are required');
          }
          const offset = typeof args['offset'] === 'number' ? args['offset'] : 0;
          const maxBytes = typeof args['max_bytes'] === 'number' ? args['max_bytes'] : undefined;
          const task = await dispatcher.getTaskAsync(runId, options.auditContext);
          try { assertMcpTaskAccess(task, options.auditContext); }
          catch { return errorResult('not_found', 'Artifact not found'); }
          const chunk = await dispatcher.getArtifact(runId, name, offset, maxBytes, options.auditContext);
          return jsonText(chunk);
        }

        default:
          return errorResult('unknown_tool', `Unknown MCP tool: ${toolName}`);
      }
    } catch (err) {
      if (err instanceof PolicyViolationError) {
        return errorResult(err.code, err.message, { violations: err.violations });
      }
      if (err instanceof QueueBackpressureError) {
        return errorResult(err.code, err.message);
      }
      return errorResult(
        'internal_error',
        err instanceof Error ? err.message : String(err),
      );
    }
  });

  return server;
}

export async function runMcpStdioServer(dispatcher: KestrelDockDispatcher): Promise<void> {
  const { recoveredRunIds } = await dispatcher.init();
  if (recoveredRunIds.length > 0) {
    process.stderr.write(
      `[kestreldock] Recovered ${recoveredRunIds.length} orphaned task(s): ${recoveredRunIds.join(', ')}\n`,
    );
  }

  const server = createKestrelDockMcpServer(dispatcher);
  const transport = new StdioServerTransport();

  const cleanup = () => {
    dispatcher.shutdown();
  };
  process.once('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });

  await server.connect(transport);
  process.stderr.write(
    `[kestreldock] MCP stdio server ready (profile=${dispatcher.config.profileName}, sandbox=${dispatcher.platform.sandbox.name})\n`,
  );
}
