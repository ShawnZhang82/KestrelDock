/**
 * Dynamic MCP server `instructions` builder sent during MCP `initialize`.
 * Adapts strictly to enabled MCP tool groups (`core`, `workflow`, `ops`),
 * read-only gateway mode (`/mcp/ro`), and trust mode (`personal` vs `team`).
 * Leaf module under `dispatcher/core/mcp/` (no imports from definitions/handlers/mcp-server).
 */

export interface McpInstructionsParams {
  enabledGroups?: readonly string[] | 'all';
  readOnly?: boolean;
  trustMode?: 'personal' | 'team';
  localNodeId?: string;
}

function resolveEnabledGroupSet(enabledGroups?: readonly string[] | 'all'): Set<string> {
  if (!enabledGroups || enabledGroups === 'all' || enabledGroups.length === 0) {
    return new Set(['core', 'workflow', 'ops']);
  }
  const normalized = enabledGroups.map((g) => g.trim().toLowerCase()).filter(Boolean);
  if (normalized.length === 0 || normalized.includes('all') || normalized.includes('*')) {
    return new Set(['core', 'workflow', 'ops']);
  }
  return new Set(normalized);
}

export function buildMcpServerInstructions(params: McpInstructionsParams = {}): string {
  const groups = resolveEnabledGroupSet(params.enabledGroups);
  const readOnly = Boolean(params.readOnly);
  const trustMode = params.trustMode ?? 'personal';
  const nodeLabel = params.localNodeId ? ` (hub/node: ${params.localNodeId})` : '';

  const sections: string[] = [
    `KestrelDock MCP Gateway${nodeLabel} — mode: ${readOnly ? 'READ-ONLY (/mcp/ro)' : 'read-write'}, trust_mode: ${trustMode}.`,
  ];

  if (groups.has('core')) {
    const coreLines = [
      '',
      '## Core: Multi-Node Discovery, Zero-Model Shell & Model-Less Node Fallback',
      '- Always call `list_nodes` first to inspect each node: `online`, `readonly_only`, `allow_remote_shell`, `ops_ssh_enabled`, and `backends_ok`.',
      '- **Model-less nodes (`backends_ok=false`)**: NEVER route LLM-backed roles/agents (e.g. `ops-assistant`, `coding/reviewer`, `general/researcher`) to a node with `backends_ok=false`. Keep reasoning on yourself (or a node with `backends_ok=true` / Hub default) and execute zero-model commands on the target node via `run_node_shell`, `dispatch_task(role="general/tool_runner")`, or the zero-model `ops.host-change` workflow.',
      ...(readOnly
        ? [
            '- This gateway is READ-ONLY: `run_node_shell`, file edits, and write roles are disabled. Use read-only tools/roles only.',
          ]
        : [
            '- To execute a bounded zero-model shell command on the Hub (`"local"`) or any remote node (e.g. `tokyo-vps`), use `run_node_shell({ target_node, command, reason, channel? })`:',
            '  - `channel="agent"` (default): low-privilege `general/tool_runner` (`shell_exec`), works even when the node has no LLM backend.',
            '  - `channel="ssh"`: Hub-owned `ops_ssh` key allowlist (requires `ops_ssh_enabled=true` in `list_nodes`) for privileged OS/service changes such as `/etc/hysteria` or `systemctl restart`.',
            '  - `channel="auto"`: automatically uses `ops_ssh` when enabled for privileged OS commands, else `"agent"`.',
            '- For parallel shell commands across multiple nodes, use `dispatch_batch` with `role: "general/tool_runner"`, explicit `target_node`, and `inputs: { tool: "shell_exec", tool_args: { command } }` (NEVER pass a Hub local path in `inputs.workspace` for remote nodes).',
            '- **Zero-to-one new VPS onboarding (`bootstrap_vps_node`)**: when the user provides a brand-new VPS IP + username (either with Hub pubkey pre-installed `auth_mode="key"`, or a one-time initial password `auth_mode="password"`) to install Tailscale + KDK and join the Hub, ALWAYS call `bootstrap_vps_node` (never run ad-hoc `sshpass` or plaintext passwords via `run_node_shell`). When `auth_mode="password"`, suggest `disable_password_auth=true` (or remind the user to rotate/disable the initial password) once Hub `ops_ssh` key access is verified.',
            '- **Privilege & Password Hard Rule**: NEVER ask the user for or send plaintext `sudo` passwords (`sudo -S` / piped passwords are hard-blocked). If a node returns Permission denied, switch to `channel="ssh"` if `ops_ssh_enabled=true`, or report the missing permission and suggest configuring `ops_ssh` or a narrow `NOPASSWD` sudoers script.',
            '- **OS/service change hygiene**: inspect first (`id`, `sudo -n -l`, service status), back up existing config before editing, validate syntax, verify service health after restart, and provide a rollback command. For recurring risky operations, encapsulate them via `custom_tool_create` / `custom_tool_run`.',
          ]),
      '- **Using the built-in Ops Agent (`ops-assistant`) via MCP**: call `dispatch_task({ agent_id: "ops-assistant", task: "..." })` WITHOUT pinning `target_node` to a model-less node (let Hub / a healthy reasoning node run `ops-assistant`, which then inspects the fleet and triggers approved `ops.*` workflows).',
      '- Prefer specialized local roles via `dispatch_task` (`coding/scout`, `coding/reviewer`, `coding/writer`, `coding/tester`, `office/*`) when a node has `backends_ok=true`, rather than chaining dozens of `run_node_shell` / `fs_read` calls.',
      '- Daily Session vs Project: omit `project` for ad-hoc tasks; use `manage_project` + `project: "<id>"` for persistent repo work.',
      '- Long-running tasks: `wait_seconds` caps at 25s. If status is still `queued` or `running`, call `wait_for_tasks` / `get_task`, then `get_artifact` (e.g. `shell-output.log`) or `create_artifact_download_link` for full outputs.',
    ];
    sections.push(...coreLines);
  }

  if (groups.has('workflow')) {
    sections.push(
      '',
      '## Workflows, Agents & Schedules',
      '- Prefer P15 platform workflows (`list_workflows` -> `start_workflow_run` -> `wait_for_workflow_run`) over legacy `*_agent_workflow` tools.',
      '- **Approval-gated system config changes (zero-model, works on model-less nodes)**: call `start_workflow_run({ workflow_id: "ops.host-change", inputs: { target_node, channel: "auto", reason, inspect_command, apply_command, verify_command, rollback_command } })`. It runs read-only inspection first, pauses at `awaiting_approval`, and executes `apply_command` + `verify_command` only after human approval.',
      '- When any workflow pauses at `awaiting_approval`, inspect with `list_pending_approvals` and `get_workflow_approval_context`, present the diff/commands/rollback to the human user, and only after explicit confirmation call `approve_workflow_stage`.',
      '- Use `list_agents` / `plan_agent_route` to discover configured agents (including `ops-assistant` and `general-assistant`), `list_schedules` / `manage_schedule` for recurring jobs, and `get_agent_memory` / `put_agent_memory` for persistent notes or rules.',
    );
  }

  if (groups.has('ops')) {
    sections.push(
      '',
      '## Fleet Ops & Telemetry',
      '- Use deterministic read-only telemetry first: `ops_fleet_snapshot`, `ops_node_diagnostics`, `ops_hub_cache_audit`, `storage_growth`, `get_trace_timeline`.',
      '- For KDK-managed platform maintenance (`restart_managed_node_service`, `release_rollout`, `hygiene_temp_cleanup`, `hub_service_restart`), use `ops_execute_action` (with `dry_run: true` first) or approved runbooks (`list_operation_runbooks` -> `evaluate_operation_proposal` -> `approve_operation_proposal`).',
      '- Note: `ops_execute_action` only manages KDK platform actions; third-party OS/service config changes (such as hy2 or nginx) must use `ops.host-change` (approval-gated) or `run_node_shell`.',
    );
  }

  return sections.join('\n');
}
