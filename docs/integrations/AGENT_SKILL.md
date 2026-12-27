---
name: kestreldock
description: Orchestrate KestrelDock local and federated sub-agents, multi-stage workflows, and deterministic sandboxed tools over MCP for codebase scouting, review, testing, isolated worktree edits, office automation, operations deployment, and media QA.
---

# KestrelDock Multi-Agent & Workflow Orchestration Guide (v0.11.0)

Use the `kestreldock` MCP tools to offload well-scoped, repeatable, multi-node, or privacy-sensitive subtasks to workers managed by KestrelDock's bounded scheduler, resilient model pool, multi-agent team/schedule fabric, and cross-platform OS sandboxes (Linux `bwrap`/Docker, macOS `sandbox-exec`, Windows `windows_restricted`).

## 1. Built-In Role Groups & Roles (7 Groups / 18 Roles)

Call `list_roles` (optionally passing `group`) to discover all enabled built-in, user-global (`~/.kestreldock/roles/`), and project-local (`.kestreldock/roles/`) roles. Dispatch using canonical `group/role` (e.g. `coding/scout`, `ops/deployer`) or unambiguous short names.

| Group | Built-in Roles | Best Used For |
| :--- | :--- | :--- |
| **`coding`** | `scout`, `reviewer`, `tester`, `writer` | Read-only codebase scouting, diff auditing, two-stage testing (zero-model when green), and isolated `git worktree` edits with human patch approval. |
| **`copywriting`** | `drafter`, `copy_editor` | Article/post/document drafting, outlines, and editorial polishing. |
| **`data-analysis`** | `analyst` | Local CSV/JSON/log metric analysis, quantitative verification, and anomaly diagnosis. |
| **`general`** | `tool_runner`, `researcher`, `ui_inspector` | Deterministic zero-model sandboxed tools (`tool_runner`), local RAG/web synthesis (`researcher`), and privacy-preserving VLM screenshot inspection (`ui_inspector`). |
| **`office`** | `doc_assistant`, `sheet_analyst`, `slide_designer`, `slide_reviewer`, `gworkspace_assistant` | `.docx` / `.xlsx` / `.pptx` creation & auditing, visual slide QA, and Google Workspace workflows. |
| **`ops`** | `deployer` | Guarded node health checks, managed rollout preflight, and Hub-managed release operations (`ops-deployment-tools`). |
| **`video`** | `storyboarder`, `frame_reviewer` | Video shot lists, narration scripts, and keyframe/thumbnail visual QA. |

## 2. Three-Tier Node Readiness & Explicit Fulfillment Semantics

When inspecting nodes (`list_nodes`) or evaluating task results:

- **Three-Tier Node Readiness**:
  1. **`Node Ready`** — host online, fresh heartbeat, compatible protocol.
  2. **`Tool Ready`** — `ToolWorker` passed a live sandboxed probe (independent of LLM availability; a `Tool Ready` node without a model can still run `general/tool_runner` and deterministic workflow tool stages).
  3. **`Worker Ready`** — at least one required model backend completed a real end-to-end inference probe and passed output verification.
- **Explicit Fulfillment**: Always check the task's `fulfillment` / degraded status fields. KestrelDock explicitly marks zero-model or degraded fallback results rather than disguising them as full LLM completions.

## 3. Multi-Stage Workflows, 3-Gate Approvals, Schedules & Memory

For repeatable multi-step pipelines (research → analysis → rendering → review), prefer KestrelDock's versioned workflow tools over manual ad-hoc loops:
- **Workflows**: Discover with `list_workflows`, validate with `validate_workflow`, launch with `start_workflow_run`, and monitor with `get_workflow_run` / `wait_for_workflow_run`.
- **Human-in-the-Loop Approvals**: Check paused runs via `list_pending_approvals`, inspect full review materials via `get_workflow_approval_context(run_id, stage_id)`, and submit decisions (including optional `redo_stages` or `input_overrides`) via `approve_workflow_stage`.
- **Agents, Schedules & Persistent Memory**: Manage custom Agents (`list_agents`, `upsert_agent`, `plan_agent_route`), recurring resident schedules (`list_schedules`, `manage_schedule`, `trigger_schedule`), and tenant-scoped persistent memory (`get_agent_memory`, `put_agent_memory`).
- **Adaptive Placement & Fleet Resilience**: Stages match federated nodes adaptively by **Role readiness**, **Tool readiness**, and **Host capabilities** (`ffmpeg`, `soffice`, `pdftoppm`, `font.cjk`, GPU/RAM), automatically spread parallel heavy LLM waves across distinct idle nodes, pace low-spec VPS concurrency, and keep `.kdkwf` bundles + custom tools aligned via `sync_workflow_tools` / `pull_workflow_tool_from_node`.

## 4. Best Practices

1. **Always pass `inputs.workspace`**: Point `inputs.workspace` at the active repository path; narrow scope with `inputs.paths` for `writer` and `ui_inspector`.
2. **Avoid spin-polling**:
   - Single short task: pass `wait_seconds: 25` to `dispatch_task`.
   - Parallel subtasks: submit via `dispatch_batch` (which fans out concurrently per target node) and wait with `wait_for_tasks(run_ids, mode="all", timeout_seconds=25)`.
   - Fetch `get_artifact` only when you need raw diffs, full reports, or logs beyond the structured summary.
3. **Multi-Node Routing (`list_nodes` & `target_node`)**:
   - Pass `target_node: "auto"` for health-, readiness-, and load-aware placement, or specify a node ID explicitly. Federated `run_id`s (`node:<id>::<run_id>`) work transparently with `get_task`, `wait_for_tasks`, `get_artifact`, and `cancel_task`.
4. **Never attempt policy overrides**: Do not pass `systemPrompt`, `tools`, `model`, `sandbox`, or `data_policy` — KestrelDock hard-blocks unauthorized overrides by design.
5. **Human-in-the-loop for `coding/writer` patches**:
   - When a `writer` run finishes with `approval_status: "pending_approval"`, inspect `patch.diff` via `get_artifact(run_id, "patch.diff")`, optionally cross-check with `coding/reviewer`, and let the user approve via `kdk approve <run_id>` or the Web Dashboard (`http://127.0.0.1:8787`).
