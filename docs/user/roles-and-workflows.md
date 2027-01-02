# Roles, Custom Skills & Workflows Guide

> 🌐 **Language / 语言**: **English** | [简体中文](./roles-and-workflows.zh-CN.md)

KestrelDock organizes AI work around **Role Groups & Roles** (who executes and with what isolation/tools) and **Workflows** (multi-stage DAG pipelines that chain roles, quality gates, artifacts, and cross-node tool execution).

---

## 1. Built-In Role Groups & Roles

KestrelDock ships with **7 Role Groups, 21 Built-in Roles, and 9 Standardized Shared Skills (`roles/_skills/`)**:

| Group | Roles | Typical Use Case | Sandbox / Permission Profile |
| :--- | :--- | :--- | :--- |
| **`coding`** | `scout`, `reviewer`, `tester`, `writer` | Codebase discovery, diff review, test execution, isolated worktree edits | `scout`/`reviewer`: read-only; `tester`: project-scoped test execution; `writer`: isolated `git worktree` + patch review |
| **`copywriting`** | `drafter`, `copy_editor` | Long-form drafting, outlines, rewriting, tone/clarity polishing | Read-only / artifact-only output |
| **`data-analysis`** | `analyst` | Data exploration, quantitative checks, structured summaries | Read-only + sandboxed analysis tools |
| **`general`** | `tool_runner`, `researcher`, `ui_inspector`, `cli_writer` *(plus deprecated alias `kimi_code_writer`)* | Deterministic shell/tool tasks (`tool_runner`), synthesis (`researcher`), screenshot/UI inspection (`ui_inspector`), vendor-agnostic external CLI/ACP writer (`cli_writer`, `allowed_workers: [external:*]`) | `tool_runner` executes via `ToolWorker` without requiring an LLM backend; `cli_writer` binds dynamically to any enabled external worker matching `data_policy` |
| **`office`** | `doc_assistant`, `sheet_analyst`, `slide_designer`, `slide_reviewer`, `gworkspace_assistant` | `.docx`/`.xlsx`/`.pptx` generation & audit, visual slide review, Google Workspace tasks | Scoped workspace + Office OOXML / rendering tools |
| **`ops`** | `operator`, `deployer` | `operator`: KDK network operations (read-only diagnostics, patrol, controlled maintenance); `deployer`: node rollout & managed release upgrades | `operator` backs `ops-assistant` with read-only `ops_*` tools & autonomy policy; `deployer` uses guarded `ops-deployment-tools` |
| **`video`** | `storyboarder`, `frame_reviewer` | Video script/storyboard design and frame-level visual QA | Artifact-oriented + media inspection |

Inspect all active roles and their real-time readiness:

```bash
kdk roles list
kdk roles show coding/reviewer
kdk doctor
```

---

## 2. How Roles Resolve (Built-In + User + Project Layers)

KestrelDock loads roles in layered order so you can customize or add roles without modifying the installation directory:

1. **Built-in roles**: `<install_dir>/roles/<group>/<role>/`
2. **User global roles**: `~/.kestreldock/roles/<group>/<role>/`
3. **Project-local roles**: `<project_root>/.kestreldock/roles/<group>/<role>/`

Each role directory contains:

- `role.yaml` — metadata (`name`, `group`, `description`), `capability` (`reasoning` / `fast_coding` / `vision` / `tool_only`), `permission_level`, `allowed_tools`, `skills` (referencing shared skills under `roles/_skills/<domain>/<skill>/SKILL.md` with fail-closed tool validation), `idempotent`, `worker` preference, and optional `fallback` / `output_schema`.
- `SOUL.md` — system prompt defining persona, constraints, and output contract (see [Prompt Engineering Guidelines](../dev/prompt-engineering-guidelines.md)).
- Shared reusable skills live in `roles/_skills/` (user overrides in `~/.kestreldock/roles/_skills/`) with v1 frontmatter, eliminating duplicated per-role skill copies.

### Custom Agents, Agent-Level MCP & Multi-Agent Collaboration

- **Agent-Level MCP Binding**: External MCP servers and tool budgets bind at the **Agent** layer (`~/.kestreldock/agents.yaml` or Dashboard **Agents & Teams**) rather than globally on shared Roles, preventing cross-task tool call exhaustion.
- **Persistent Memory & Resident Schedules**: Each custom Agent can own an isolated `memory_namespace` (`episodic` / `semantic` / `procedural`) and run on recurring cron/interval schedules (`AgentScheduleService`).
- **Teams, Compete & Workflow Synergy**: Group multiple Agents into `sequential` / `parallel` / `debate` / `compete` teams sharing a cross-node **Blackboard**, embed teams directly inside workflows via `kind: 'team'` stages, or allowlist specific published workflows (`allowed_workflows`) for Agents to trigger and approve inline inside the chat stream.

#### Daily Assistant Layers & General ↔ Domain Specialist Collaboration (Standard Pattern)

Only **assistant-exposed** Agents (`chat_exposure: 'assistant'`) appear as daily chat targets; built-in role blueprints and `subagent` Agents never appear in the chat dropdown:

- **General Assistant (`general-assistant`)**: Default daily assistant for general chat, web search (1-click keyless DuckDuckGo MCP setup in the onboarding checklist or custom MCP), Office document tools, and bounded subagent delegation.
- **Coding Assistant (`coding-assistant`)**: Built-in daily software engineering assistant backed by the read-only `coding/scout` baseline with `coding/code-review` and `coding/root-cause-debug` skills (`coding_assistant` memory namespace) for codebase exploration, code review, root-cause debugging, and safe `propose_file_write` / subagent delegation.
- **Office & Data Assistant (`office-assistant`)**: Built-in daily document and spreadsheet assistant backed by `office/doc_assistant` with full Office read + `.docx`/`.xlsx`/`.pptx` generation tools and 4 writing/Office skills (`office_assistant` memory namespace).
- **Ops Specialist (`ops-assistant`)**: Domain daily assistant bound to the `ops/operator` role with 6 read-only `ops_*` tools, its own `ops_assistant` memory namespace, and 6 allowlisted ops workflows (`ops.fleet-patrol`, `ops.hub-guardian`, `ops.node-remediate`, `ops.release-rollout-supervisor`, `ops.system-hygiene`, plus the 100% zero-model approval-gated host change workflow `ops.host-change`). On single-node Simple Mode setups with no ops conversations yet, it tucks neatly under "More assistants" to keep the sidebar focused. It sets `delegation_enabled: false` so it acts as a leaf specialist while background scheduled patrols remain strictly `permission_tier: read`. Cloud AI hosts can also invoke it via MCP `dispatch_task({ agent_id: "ops-assistant", ... })` or launch `ops.host-change` directly.

**Asking ops questions inside a `general-assistant` conversation (same-thread handoff)**:
1. For KDK node/cluster status, version drift, Hub health or release cache, ops incidents, or `ops.*` workflows, `general-assistant` calls `consult_ops_assistant` (mounted only on `general-assistant`, target hardcoded to `ops-assistant`, max 3 calls per run). `general-assistant` never mounts `ops_*` tools itself.
2. `ops-assistant` executes as a child task **in the same chat thread and its bound `cht_` session** (carrying `parentRunId` and a compact recent-thread context snippet for follow-up continuity), querying real ops tools and workflows.
3. The chat renders a short handoff note from `general-assistant` (with child-run badge) followed by **a separate `ops-assistant` assistant bubble** with its full answer and live-linked workflow cards (inline cards and the drawer poll live status & approval gates). No extra thread is created; deleting the conversation cascades cleanup to the specialist's child tasks and workflow records.
4. Mutating actions remain protected by autonomy policy, cooldowns/circuit breakers, and operator approval gates. To add future domain specialists (finance, content, etc.), follow [Agent Runtime & Collaboration §2.5](../dev/agent-runtime-and-registry.md) instead of giving `general-assistant` domain tools directly.

Create or scaffold a custom role via CLI or the Dashboard **Agents & Teams** workbench:

```bash
# Inspect effective merged role definition
kdk roles show my-group/my-role
```

---

## 3. Safe Code Editing with `coding/writer` (Worktree + Patch Approval)

Unlike read-only roles, `coding/writer` never mutates your active working tree directly:

1. KestrelDock creates an isolated `git worktree` on a dedicated branch for the task.
2. The worker applies edits and runs verification inside that isolated worktree.
3. Review the resulting patch before merging it into your main working tree:

```bash
# Inspect diff produced by a writer task
kdk diff <task_id>

# Optional: run an automated coding/reviewer audit on the patch
kdk review-patch <task_id>

# Apply/merge the approved patch into the target project
kdk approve <task_id>
```

You can also inspect diffs and approve/reject patches in the **Sessions & Tasks** tab of the Web Dashboard.

---

## 4. Running & Managing Workflows

### Workflow Session Ownership Rules (v0.14.0+)

- **Launched inside a conversation** (Agent `invoke_workflow` or the composer **Workflow** tab): bound to the current chat thread and its `cht_` execution session; if no conversation exists yet, launching from the composer creates one first. Workflow cards render inside the conversation with live-polling inline cards and detail drawer, never leaking into unrelated empty-chat screens.
- **Launched standalone** (Workflows run console, CLI, or schedules): creates a dedicated `wfs_<hash>` execution session first (listed under **Work & Tasks → Sessions**) without fabricating chat threads in the left rail.
- **Task & nested subworkflow inheritance**: all stage tasks and `subworkflow` runs inherit the same `sessionId` / `chatThreadId` (never dumped into `auto_day_..._workflow-*` buckets).
- **Cascade deletion & safety blockers**: non-terminal workflows (`queued` / `running` / `awaiting_approval`) add `active_workflow` blockers (`session_has_blockers`) to cleanup/permanent deletion until cancelled or finished. `cleanup` detaches session links, quarantines files, and preserves audit rows; `all` permanently deletes `workflow_runs`, events, and task records and moves files to recoverable quarantine (`~/.kestreldock/quarantine/`).


Workflows combine multiple roles and tool stages into a directed acyclic graph (DAG) with:

- **Stage contracts, artifact handoff & 3-gate approvals**: Downstream stages automatically receive typed outputs and artifact paths from upstream stages; human `approval` stages capture rich `approvalContext` payloads and support `redo_stages` and `input_overrides`.
- **Quality gates & native `team` stages**: Support schema validation, reviewer verification, multi-agent `team` stages, and bounded retry/fallback policies per stage.
- **Hardware/wave-aware placement & low-spec VPS resilience (`v0.11.0`)**: Stages match candidate nodes by **Role readiness**, **Tool readiness**, and **Host capability requirements** (`ffmpeg`, `soffice`, `pdftoppm`, `font.cjk`, GPU/RAM), spread parallel heavy LLM waves across distinct idle nodes weighted by hardware tier and model slot load, pace per-node heavy concurrency (`<= 2` on low-spec VPS), isolate queue wait and `validating` extraction grace from execution timeouts, auto-cancel timed-out remote tasks, and safely fail over zero-MCP `idempotent: true` roles.

### CLI Workflow Commands

```bash
# List installed workflows and active versions
kdk workflow list

# Inspect a workflow definition and stage requirements
kdk workflow show <workflow_id>

# Validate a workflow file before registering
kdk workflow validate ./my-workflow.yaml

# Run a workflow (optionally binding a project and JSON input)
kdk workflow run <workflow_id> --project my-app --input '{"topic":"Edge AI"}'

# Check execution status, stage outputs, and artifacts
kdk workflow status <run_id>
```

### Portable `.kdkwf` Bundles (Export & Import)

Workflows together with their custom tool scripts and manifests can be packaged as portable `.kdkwf` bundles:

```bash
# Export a workflow and its referenced custom tools
kdk workflow export <workflow_id> --output ./my-workflow.kdkwf

# Import on another Hub or cluster
kdk workflow import ./my-workflow.kdkwf
```

### Syncing Custom Workflow Tools Across Federated Nodes

When a workflow relies on custom tool scripts installed on the Hub, KestrelDock tracks tool digests and can distribute them to federated nodes:

```bash
# Push/sync custom workflow tools from Hub to eligible online nodes
kdk workflow sync-tools <workflow_id>

# On a worker node, pull a specific custom tool from the Hub
kdk workflow pull-tool <tool_name>
```

> **Tip**: You can also author, version, publish, run, export/import `.kdkwf` bundles, and monitor stage timelines visually in the Web Dashboard under **Workflows** (see [Web Dashboard Guide](./dashboard-guide.md)).

---

## 5. Related Guides

- [Models, Backends & Workers Guide](./models-and-workers.md) — Configure inference backends, fallback chains, and external workers.
- [Web Dashboard Guide](./dashboard-guide.md) — Use the six v3 workspaces (including Agents & Teams, Workflow Studio, and Nodes & Ops).
- [CLI Reference](./cli-reference.md) — Full list of `kdk` subcommands and flags.
- [Workflow Platform Engineering Design](../dev/workflow-platform-design.md) — Deep dive into DAG execution, versioning, `.kdkwf` bundles, and adaptive placement.
