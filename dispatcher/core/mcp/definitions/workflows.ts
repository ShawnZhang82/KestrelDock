import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export function buildWorkflowToolDefinitions(): Tool[] {
  return [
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
  ];
}
