---
name: kestreldock
description: Orchestrate KestrelDock local sub-agents and deterministic tools over MCP for codebase scouting, code review, two-stage testing, isolated worktree edits, local RAG research, and privacy-preserving local screenshot inspection.
---

# KestrelDock Multi-Agent Orchestration Guide

Use the `kestreldock` MCP tools to offload well-scoped, repeatable, or privacy-sensitive subtasks to local workers managed by KestrelDock's bounded scheduler and OS sandbox.

## Available Local Roles

| Role | Kind | Best Used For |
| :--- | :--- | :--- |
| `tool_runner` | Deterministic (0 model) | Fast `repo_snapshot`, `rg_search`, `git_diff_bundle`, or `local_rag_retrieve` with zero LLM cost. |
| `scout` | Local fast model (read-only sandbox) | Locating files, symbols, call sites, and impact scope in a repository. |
| `reviewer` | Local deep model + `git_diff_bundle` | Auditing diffs or target files for bugs, security issues, and regressions. |
| `tester` | Two-stage (0 model when green) | Running allowlisted project tests in a no-net sandbox; invokes local read-only root-cause triage ONLY when tests fail. |
| `writer` | Local deep model (isolated worktree) | Small surgical code fixes/implementations. Runs `patch_scope_check` + tests automatically and parks changes as `pending_approval` (never mutates main branch directly). |
| `researcher` | Pure base model + `local_rag_retrieve` | Summarizing local docs/specs with line-range citations. |
| `ui_inspector` | Local VLM (`local_only`) | Inspecting local screenshots/error captures without sending sensitive visuals to any cloud API. |

## Best Practices

1. **Always pass `inputs.workspace`**: Point `inputs.workspace` at the user's active repository path so KestrelDock operates on the right repo. Use `inputs.paths` to narrow focus scope (especially for `writer` and `ui_inspector`).
2. **Avoid spin-polling**:
   - For single short tasks, pass `wait_seconds: 25` directly to `dispatch_task`.
   - For multiple parallel subtasks, submit via `dispatch_batch` and wait cleanly with `wait_for_tasks(run_ids, mode="all", timeout_seconds=25)`.
   - Only call `get_artifact` when you need full raw reports, diffs, or logs beyond the structured `result` summary.
3. **Never try to override role policy**: Do not pass `systemPrompt`, `tools`, `model`, `sandbox`, or `data_policy` — KestrelDock hard-blocks overrides by design.
4. **Human-in-the-loop for `writer` patches**:
   - After a `writer` run finishes with `approval_status: "pending_approval"`, inspect its `patch.diff` (via `get_artifact(run_id, "patch.diff")`), optionally cross-check with `reviewer`, and ask the user to approve via `kdk approve <run_id>` (or `kestreldock approve <run_id>`) or the local Web dashboard (`http://127.0.0.1:8787`).
