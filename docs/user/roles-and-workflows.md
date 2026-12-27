# Roles, Custom Skills & Workflows Guide

> 🌐 **Language / 语言**: **English** | [简体中文](./roles-and-workflows.zh-CN.md)

KestrelDock organizes AI work around **Role Groups & Roles** (who executes and with what isolation/tools) and **Workflows** (multi-stage DAG pipelines that chain roles, quality gates, artifacts, and cross-node tool execution).

---

## 1. Built-In Role Groups & Roles

KestrelDock v0.11.0 ships with **7 Role Groups, 18 Built-in Roles, and 5 Standardized Shared Skills (`roles/_skills/`)**:

| Group | Roles | Typical Use Case | Sandbox / Permission Profile |
| :--- | :--- | :--- | :--- |
| **`coding`** | `scout`, `reviewer`, `tester`, `writer` | Codebase discovery, diff review, test execution, isolated worktree edits | `scout`/`reviewer`: read-only; `tester`: project-scoped test execution; `writer`: isolated `git worktree` + patch review |
| **`copywriting`** | `drafter`, `copy_editor` | Long-form drafting, outlines, rewriting, tone/clarity polishing | Read-only / artifact-only output |
| **`data-analysis`** | `analyst` | Data exploration, quantitative checks, structured summaries | Read-only + sandboxed analysis tools |
| **`general`** | `tool_runner`, `researcher`, `ui_inspector` | Deterministic shell/tool tasks (`tool_runner`), synthesis (`researcher`), screenshot/UI inspection (`ui_inspector`) | `tool_runner` executes via `ToolWorker` without requiring an LLM backend |
| **`office`** | `doc_assistant`, `sheet_analyst`, `slide_designer`, `slide_reviewer`, `gworkspace_assistant` | `.docx`/`.xlsx`/`.pptx` generation & audit, visual slide review, Google Workspace tasks | Scoped workspace + Office OOXML / rendering tools |
| **`ops`** | `deployer` | Node rollout, managed release upgrade, health/preflight checks | Guarded ops tools (`ops-deployment-tools`), policy-gated |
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

- **Agent-Level MCP Binding**: External MCP servers and tool budgets bind at the **Agent** layer (`~/.kestreldock/agents.yaml` or Dashboard **Agent Studio**) rather than globally on shared Roles, preventing cross-task tool call exhaustion.
- **Persistent Memory & Resident Schedules**: Each custom Agent can own an isolated `memory_namespace` (`episodic` / `semantic` / `procedural`) and run on recurring cron/interval schedules (`AgentScheduleService`).
- **Teams, Compete & Workflow Synergy**: Group multiple Agents into `sequential` / `parallel` / `debate` / `compete` teams sharing a cross-node **Blackboard**, embed teams directly inside workflows via `kind: 'team'` stages, or allowlist specific published workflows (`allowed_workflows`) for Agents to trigger from **Command Center**.

Create or scaffold a custom role via CLI or the Dashboard **Agent Studio**:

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
- [Web Dashboard Guide](./dashboard-guide.md) — Use Agent Studio, Workflow Studio, and Node Ops.
- [CLI Reference](./cli-reference.md) — Full list of `kdk` subcommands and flags.
- [Workflow Platform Engineering Design](../dev/workflow-platform-design.md) — Deep dive into DAG execution, versioning, `.kdkwf` bundles, and adaptive placement.
