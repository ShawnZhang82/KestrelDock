import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export function buildCoreTaskToolDefinitions(enabledGroups: string): Tool[] {
  return [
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
      name: 'list_nodes',
      description:
        'List local compute node status and all federated remote KestrelDock compute nodes (online health, readonly_only, allow_remote_shell, ops_ssh_enabled, backends_ok, pressure_level, active slots, capabilities, and enabled roles). Call this first before targeting a remote node with run_node_shell, ops.host-change, or dispatch_task.',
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
      name: 'run_node_shell',
      description:
        'Execute a bounded, zero-model shell command on the local Hub ("local") or an explicit federated compute node (e.g. "tokyo-vps"). ' +
        'Works even on nodes with backends_ok=false (no LLM backend required). ' +
        'Call list_nodes first to confirm readonly_only=false, allow_remote_shell=true, and whether ops_ssh_enabled=true. ' +
        'Supports channel="agent" (default, low-privilege general/tool_runner shell_exec), channel="ssh" (Hub-owned ops_ssh key allowlist for privileged OS/service changes such as /etc/hysteria or systemctl restart), or channel="auto". ' +
        'Never ask the user for or pass plaintext sudo passwords (sudo -S / piped passwords are hard-blocked). ' +
        'For approval-gated system config changes with backup & verify, prefer start_workflow_run(workflow_id="ops.host-change").',
      inputSchema: {
        type: 'object',
        required: ['target_node', 'command', 'reason'],
        additionalProperties: false,
        properties: {
          target_node: {
            type: 'string',
            description: 'Explicit target node ID from list_nodes (e.g. "tokyo-vps") or "local" for the Hub host. "auto" is rejected for safety.',
          },
          command: {
            type: 'string',
            description: 'Shell command to run (executed via bash --noprofile --norc -c on Linux/macOS, PowerShell on Windows, or remote SSH when channel="ssh").',
          },
          reason: {
            type: 'string',
            description: 'Concise human-readable reason for running this command (persisted to the operations audit journal).',
          },
          channel: {
            type: 'string',
            enum: ['agent', 'ssh', 'auto'],
            default: 'agent',
            description: 'Execution channel: "agent" (default, low-privilege node tool_runner), "ssh" (Hub ops_ssh key allowlist for privileged OS ops), or "auto" (uses ops_ssh when enabled for privileged OS commands).',
          },
          timeout_seconds: {
            type: 'integer',
            minimum: 5,
            maximum: 300,
            default: 60,
            description: 'Command execution timeout in seconds (5-300, default 60).',
          },
          wait_seconds: {
            type: 'number',
            minimum: 0,
            maximum: 25,
            default: 25,
            description: 'Long-poll wait duration in seconds before returning (0-25, default 25). If still running, follow up with wait_for_tasks/get_task/get_artifact.',
          },
          subdir: {
            type: 'string',
            description: 'Optional relative subdirectory inside the target node default workspace (agent channel only).',
          },
          stdin: {
            type: 'string',
            description: 'Optional non-secret stdin payload piped to the command (never pass sudo passwords).',
          },
        },
      },
    },
    {
      name: 'bootstrap_vps_node',
      description:
        'Zero-to-one automated provisioning of a brand-new Linux VPS from the Hub: supports both SSH public-key onboarding (auth_mode="key", when Hub pubkey is pre-installed in VPS provider panel) and one-time initial password onboarding (auth_mode="password", password passed only in memory/env and never logged or stored). ' +
        'Automatically installs Hub dedicated ops_ssh keypair (restricted to Hub Tailscale IP), installs & joins Tailscale (using tailscale_auth_key or Hub ~/.kestreldock/secrets/tailscale-auth-key), installs KestrelDock managed service (kdk serve) bound to the node Tailscale IP:8790, pins ed25519 host key in Hub known_hosts, registers the node + ops_ssh in Hub nodes.yaml, and optionally disables SSH password login after verifying key access. ' +
        'Pass dry_run=true to preview the full 7-step plan first.',
      inputSchema: {
        type: 'object',
        required: ['node_id', 'host', 'auth_mode', 'reason'],
        additionalProperties: false,
        properties: {
          node_id: {
            type: 'string',
            description: 'Unique node ID slug to assign (e.g. "sg-vps", lowercase [a-z][a-z0-9_-]*).',
          },
          host: {
            type: 'string',
            description: 'Initial reachable IP address or hostname of the fresh VPS.',
          },
          port: {
            type: 'integer',
            minimum: 1,
            maximum: 65535,
            default: 22,
            description: 'Initial SSH port (default 22).',
          },
          username: {
            type: 'string',
            default: 'root',
            description: 'Initial SSH login user on the fresh VPS (e.g. "root" or "ubuntu").',
          },
          auth_mode: {
            type: 'string',
            enum: ['key', 'password'],
            description: '"key" (recommended: Hub ops_ssh pubkey pre-installed via VPS panel) or "password" (one-time initial password; scrubbed from all logs and audit events).',
          },
          password: {
            type: 'string',
            description: 'One-time initial SSH password (required only when auth_mode="password" and dry_run=false). Never persisted or logged.',
          },
          identity_file: {
            type: 'string',
            description: 'Optional Hub-local private key path when auth_mode="key" (defaults to ~/.kestreldock/secrets/kdk-hub-ops_ed25519).',
          },
          tailscale_auth_key: {
            type: 'string',
            description: 'Optional Tailscale auth key (tskey-auth-...) to join tailnet unattended. If omitted, Hub falls back to KESTRELDOCK_TAILSCALE_AUTH_KEY or ~/.kestreldock/secrets/tailscale-auth-key.',
          },
          hub_tailscale_ip: {
            type: 'string',
            description: 'Optional Hub Tailscale IPv4 override for authorized_keys `from="..."` restriction (auto-detected on Hub by default).',
          },
          allow_workspace: {
            type: 'string',
            description: 'Optional absolute workspace path to allowlist on the new node.',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional node tags (defaults to ["linux", "vps", "tailscale"]).',
          },
          disable_password_auth: {
            type: 'boolean',
            default: false,
            description: 'If true, disables sshd PasswordAuthentication AFTER verifying Hub ops_ssh key login works (recommended when auth_mode="password" to invalidate the initial password).',
          },
          dry_run: {
            type: 'boolean',
            default: false,
            description: 'Preview planned provisioning steps without touching the remote VPS or Hub nodes.yaml.',
          },
          reason: {
            type: 'string',
            description: 'Concise human-readable reason for audit logging (e.g. "Onboard new Singapore VPS node").',
          },
        },
      },
    },
    {
      name: 'dispatch_task',
      description:
        `Submit a task to an enabled KestrelDock local role (${enabledGroups}). ` +
        'Delegation strategy: for direct shell commands on a specific node prefer "run_node_shell"; use "tool_runner" for 1-2 file reads/edits, sys_info, custom_tool_*, or direct office_create_*; ' +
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
}
