import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { OPERATIONS_INCIDENT_RESOLUTION_CODES } from '../../operations-incidents.js';
import {
  DEFAULT_GROWTH_DAYS,
  MAX_GROWTH_DAYS,
  MIN_GROWTH_DAYS,
} from '../../storage-snapshot.js';
import { getTrustedApprovalActor, type McpServerOptions } from '../context.js';

export function buildOpsTelemetryToolDefinitions(options: McpServerOptions): Tool[] {
  return [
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
  ];
}
