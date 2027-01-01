---
name: kestreldock
description: Orchestrate KestrelDock local and federated sub-agents, multi-stage workflows, and deterministic sandboxed tools over MCP for codebase scouting, review, testing, isolated worktree edits, office automation, operations deployment, and media QA.
---

# KestrelDock Multi-Agent, Remote Ops & Workflow Orchestration Guide (v0.15.x)

Use the `kestreldock` MCP tools to offload well-scoped, repeatable, multi-node, or privacy-sensitive subtasks to workers managed by KestrelDock's bounded scheduler, resilient model pool, multi-agent team/schedule fabric, cross-platform OS sandboxes (Linux `bwrap`/Docker, macOS `sandbox-exec`, Windows `windows_restricted`), and zero-model remote node operations.

> Note: KestrelDock MCP servers automatically send tailored `initialize.instructions` matching the enabled tool groups (`core`, `workflow`, `ops`), read-only mode (`/mcp/ro`), and `trust_mode` (`personal` vs `team`).

## 1. Built-In Role Groups & Roles (7 Groups / 19 Roles)

Call `list_roles` (optionally passing `group`) to discover all enabled built-in, user-global (`~/.kestreldock/roles/`), and project-local (`.kestreldock/roles/`) roles. Dispatch using canonical `group/role` (e.g. `coding/scout`, `ops/deployer`) or unambiguous short names.

| Group | Built-in Roles | Best Used For |
| :--- | :--- | :--- |
| **`coding`** | `scout`, `reviewer`, `tester`, `writer` | Read-only codebase scouting, diff auditing, two-stage testing (zero-model when green), and isolated `git worktree` edits with human patch approval. |
| **`copywriting`** | `drafter`, `copy_editor` | Article/post/document drafting, outlines, and editorial polishing. |
| **`data-analysis`** | `analyst` | Local CSV/JSON/log metric analysis, quantitative verification, and anomaly diagnosis. |
| **`general`** | `tool_runner`, `researcher`, `ui_inspector` | Deterministic zero-model tools (`tool_runner`), local RAG/web synthesis (`researcher`), and privacy-preserving VLM screenshot inspection (`ui_inspector`). |
| **`office`** | `doc_assistant`, `sheet_analyst`, `slide_designer`, `slide_reviewer`, `gworkspace_assistant` | `.docx` / `.xlsx` / `.pptx` creation & auditing, visual slide QA, and Google Workspace workflows. |
| **`ops`** | `operator`, `deployer` | Fleet diagnostics & approval-gated ops workflows (`operator` / `ops-assistant`), guarded node health checks, and Hub-managed release rollouts (`deployer`). |
| **`video`** | `storyboarder`, `frame_reviewer` | Video shot lists, narration scripts, and keyframe/thumbnail visual QA. |

## 2. Node Discovery, Zero-Model Shell (`run_node_shell`) & Model-Less Fallback

Always call `list_nodes` first to inspect each node's `online`, `readonly_only`, `allow_remote_shell`, `ops_ssh_enabled`, and `backends_ok` fields:

- **Model-Less Node Fallback (`backends_ok=false`)**: NEVER route LLM-backed roles/agents (e.g. `ops-assistant`, `coding/reviewer`, `general/researcher`) to a node with `backends_ok=false`. Keep reasoning on yourself (or a `backends_ok=true` node / Hub default) and execute zero-model commands on the target node via `run_node_shell`, `dispatch_task(role="general/tool_runner")`, or the zero-model `ops.host-change` workflow.
- **Direct Zero-Model Shell (`run_node_shell`)**:
  - Use `run_node_shell({ target_node, command, reason, channel? })` (`target_node` must be `"local"` or an explicit node ID from `list_nodes`; `"auto"` is rejected).
  - `channel="agent"` (default): low-privilege `general/tool_runner` (`shell_exec`), works on any online node even without an LLM backend.
  - `channel="ssh"`: Hub-owned dedicated `ops_ssh` key allowlist (requires `ops_ssh_enabled=true`) for privileged OS/service changes (such as `/etc/hysteria` or `systemctl restart`).
  - `channel="auto"`: selects `ops_ssh` when enabled for privileged OS commands, otherwise `"agent"`.
  - For parallel shell checks across multiple nodes, use `dispatch_batch` with `role: "general/tool_runner"`, explicit `target_node`, and `inputs: { tool: "shell_exec", tool_args: { command } }` (NEVER pass a Hub local `inputs.workspace` path for remote nodes).
- **Privilege & Password Hard Rule**: NEVER ask the user for or send plaintext `sudo` passwords (`sudo -S` and piped passwords are hard-blocked). If a node returns `Permission denied`, switch to `channel="ssh"` when `ops_ssh_enabled=true`, or report the missing permission and suggest `setup-ops-ssh.sh` / a narrow `NOPASSWD` sudoers script.

## 3. Zero-to-One New VPS Onboarding (`bootstrap_vps_node`)

When the user provides a brand-new Linux VPS IP + username (with either a pre-installed Hub public key `auth_mode="key"`, or a one-time initial password `auth_mode="password"`) to install Tailscale + KDK and join the Hub:
- ALWAYS call `bootstrap_vps_node({ node_id, host, username, auth_mode, password?, tailscale_auth_key?, disable_password_auth?, dry_run?, reason })` — never run ad-hoc `sshpass` or plaintext passwords via `run_node_shell`.
- Pass `dry_run: true` to preview the 7-step plan first when desired.
- With `auth_mode="password"`, Hub uses the password strictly in memory once to install Hub's dedicated `ops_ssh` key, scrubs it from all logs/audits, and switches to key auth; recommend `disable_password_auth: true` (or rotating the initial password) once key login is verified.

## 4. Ops Specialist (`ops-assistant`), Workflows & Approvals

For repeatable multi-step pipelines or approval-gated OS changes, prefer KestrelDock's versioned workflow tools and built-in Ops Specialist:
- **Ops Specialist (`ops-assistant`)**: Call `dispatch_task({ agent_id: "ops-assistant", task: "..." })` WITHOUT pinning `target_node` to a model-less node.
- **Approval-Gated System Config Changes (`ops.host-change`, 100% zero-model)**:
  - Launch `start_workflow_run({ workflow_id: "ops.host-change", inputs: { target_node, channel: "auto", reason, inspect_command, apply_command, verify_command, rollback_command } })`.
  - Runs read-only `inspect_command` first, pauses at `awaiting_approval` (scope-locked to `target_node` + `apply_command`), and executes `apply_command` + read-only `verify_command` only after human approval.
- **Workflows & Human-in-the-Loop Approvals**: Discover with `list_workflows`, launch with `start_workflow_run`, monitor with `get_workflow_run` / `wait_for_workflow_run`; inspect paused approvals via `list_pending_approvals` + `get_workflow_approval_context(run_id, stage_id)`, confirm with the human user, then call `approve_workflow_stage`.
- **Agents, Schedules & Persistent Memory**: Manage custom Agents (`list_agents`, `upsert_agent`, `plan_agent_route`), recurring schedules (`list_schedules`, `manage_schedule`, `trigger_schedule`), and persistent memory (`get_agent_memory`, `put_agent_memory`).

## 5. Best Practices

1. **Workspace hygiene**: Pass `inputs.workspace` for local/project repo work; **omit** `inputs.workspace` when dispatching remote node `tool_runner` commands unless the path exists on that remote node.
2. **Avoid spin-polling**:
   - Single short task: pass `wait_seconds: 25` to `dispatch_task` or `run_node_shell`.
   - Parallel subtasks: submit via `dispatch_batch` and wait with `wait_for_tasks(run_ids, mode="all", timeout_seconds=25)`.
   - Fetch `get_artifact` (e.g. `shell-output.log` or `patch.diff`) only when you need raw logs/diffs beyond the structured summary.
3. **Never attempt policy overrides**: Do not pass `systemPrompt`, `tools`, `model`, `sandbox`, or `data_policy` — KestrelDock hard-blocks unauthorized overrides by design.
4. **Human-in-the-loop for `coding/writer` patches**:
   - When a `writer` run finishes with `approval_status: "pending_approval"`, inspect `patch.diff` via `get_artifact(run_id, "patch.diff")`, optionally cross-check with `coding/reviewer`, and let the user approve via `kdk approve <run_id>` or the Web Dashboard (`http://127.0.0.1:8787`).
