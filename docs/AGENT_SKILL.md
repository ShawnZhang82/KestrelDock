---
name: kestreldock
description: Orchestrate KestrelDock local sub-agents and deterministic tools over MCP for codebase scouting, code review, two-stage testing, isolated worktree edits, local RAG research, and privacy-preserving local screenshot inspection.
---

# KestrelDock Multi-Agent Orchestration Guide

Use the `kestreldock` MCP tools to offload well-scoped, repeatable, or privacy-sensitive subtasks to local workers managed by KestrelDock's bounded scheduler and OS sandbox.

## Available Local Role Groups

Call `list_roles` (optionally passing `group`) to discover all currently enabled built-in and user-defined roles. You can dispatch either canonical `group/role` (e.g. `coding/scout`, `video/storyboarder`) or unambiguous short names (`scout`, `storyboarder`).

| Group | Built-in Roles | Best Used For |
| :--- | :--- | :--- |
| **`coding`** | `scout`, `reviewer`, `tester`, `writer` | Read-only codebase scouting, diff auditing, two-stage testing (0 model when green), and isolated worktree fixes with human approval. |
| **`general`** | `tool_runner`, `researcher`, `ui_inspector` | Deterministic zero-model tools (`repo_snapshot`/`rg_search`/`git_diff_bundle`/`local_rag_retrieve`/`office_extract`), local RAG research, and `local_only` VLM screenshot auditing. |
| **`office`** | `doc_assistant`, `sheet_analyst`, `slide_designer`, `slide_reviewer`, `gworkspace_assistant` | Daily office workflows: read/create Word (`.docx`), formula-driven Excel (`.xlsx`/`.csv`), PowerPoint (`.pptx`), local VLM slide screenshot auditing, and Google Workspace (Docs/Slides/Sheets/Drive via MCP or upload-ready exports). |
| **`copywriting`** | `drafter`, `copy_editor` | Article/post/copy drafting and editorial polishing on clean base models. |
| **`data-analysis`** | `analyst` | Local CSV/JSON/log metric analysis, trend summarization, and anomaly diagnosis. |
| **`video`** | `storyboarder`, `frame_reviewer` | Shot lists, narration scripts, and `local_only` VLM keyframe/thumbnail visual review. |
| *(User custom)* | Managed locally in `~/.kestreldock/roles/` | Any custom domain groups/roles added by the user via `kdk role create` or the Web dashboard (`http://127.0.0.1:8787`). |

## Best Practices

1. **Always pass `inputs.workspace`**: Point `inputs.workspace` at the user's active repository path so KestrelDock operates on the right repo. Use `inputs.paths` to narrow focus scope (especially for `writer` and `ui_inspector`).
2. **Avoid spin-polling**:
   - For single short tasks, pass `wait_seconds: 25` directly to `dispatch_task`.
   - For multiple parallel subtasks, submit via `dispatch_batch` and wait cleanly with `wait_for_tasks(run_ids, mode="all", timeout_seconds=25)`.
   - Only call `get_artifact` when you need full raw reports, diffs, or logs beyond the structured `result` summary.
3. **Multi-Node Compute Federation (`list_nodes` & `target_node`)**:
   - Call `list_nodes` to inspect local and federated remote KestrelDock compute nodes (live pressure, available worker slots, capabilities).
   - Pass `target_node: "auto"` on `dispatch_task` for automatic pressure/load-aware routing across healthy nodes, or pass an explicit node ID (e.g. `target_node: "gpu-vllm"`). Federated `run_id`s (`node:<id>::<run_id>`) work transparently with `get_task`, `wait_for_tasks`, `get_artifact`, and `cancel_task`.
4. **Never try to override role policy**: Do not pass `systemPrompt`, `tools`, `model`, `sandbox`, or `data_policy` — KestrelDock hard-blocks overrides by design.
5. **Human-in-the-loop for `writer` patches**:
   - After a `writer` run finishes with `approval_status: "pending_approval"`, inspect its `patch.diff` (via `get_artifact(run_id, "patch.diff")`), optionally cross-check with `reviewer`, and ask the user to approve via `kdk approve <run_id>` (or `kestreldock approve <run_id>`) or the local Web dashboard (`http://127.0.0.1:8787`).
