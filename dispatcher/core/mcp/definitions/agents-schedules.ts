import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export function buildAgentScheduleToolDefinitions(): Tool[] {
  return [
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
  ];
}
