# Web Dashboard Guide (v3 Control Plane)

[English](./dashboard-guide.md) | [简体中文](./dashboard-guide.zh-CN.md) · [← Documentation Index](../README.md)

The KestrelDock Web Dashboard is a bilingual control plane built at compile time with **Vite + Preact + TypeScript** into pure static assets (`dist/web/`). Nodes serve static files and REST APIs directly, with **zero runtime frontend build tooling**.

Legacy v2 has been fully retired: `dispatcher/web/ui*` source files have been removed and `/` serves only v3. `/legacy` (and `/legacy/`) returns `302 Location: /` solely for old bookmarks and never renders legacy HTML. If `dist/web/index.html` is missing (for example after a fresh source checkout before building), `/` returns `503` instructing `npm run build` (run `npm run build` in a source checkout). `/v3` and `/v3/` also redirect `302` to `/`.

## 1. Launch and Access

```bash
# In a source checkout, build backend and static web bundle first
npm run build

# Default local loopback (recommended for personal use)
kdk web

# Custom port
kdk web --port 8787
```

Open `http://127.0.0.1:8787` in a browser. Language (`中` / `EN`) and theme (`System` / `Light` / `Dark`) switches sit at the bottom of the left rail.

> **Security:** Keep `kdk web` bound to `127.0.0.1` and reach remote Hubs via SSH port forwarding (`ssh -L 8787:127.0.0.1:8787 user@hub`) or a controlled tunnel. With `allowRemote=true`, all `/api/*` requests enforce Bearer authentication and platform-admin ACLs. Static pages are served with a strict CSP (`script-src 'self'`) and `nosniff`.

## 2. Navigation and Common UI Conventions

- **Left rail**: Top actions are **New chat**, the **Archived** toggle button (archived threads can be unarchived back), and the **filter threads** search box, followed by a **chat thread list without its own inner scrollbar** (truncated long titles never cover action buttons). Each row has a `⋯` **thread management menu** (Rename, Archive, Link to project…, Convert to new project…, Delete). Below is **Workbenches** with five buttons — **Work & Tasks**, **Workflows**, **Agents & Teams**, **Nodes & Ops**, **Models & Settings** — plus Conversation for **six top-level workspaces**. Pending approvals are handled via the approval banner on the chat stage and the right drawer (no separate "Action Inbox" rail category).
- **Top bar**: Current workspace title, global search / jump (`⌘K` command palette), and the fleet health popover on the right. There are no links to legacy v2 anywhere.
- **Lists and pagination**:
  - Detail tables and card lists share a pagination bar (total count, visible range, current/total pages, First/Prev/Next/Last, page sizes `10 / 20 / 50 / 100`, **default 10 per page**). Changing filters or search resets to page 1.
  - **Workflow catalog** and **Projects** use **tab switching**: each workflow/project is a selectable tab and the selected item's detail renders directly below (no sidebar list and no project pagination bar).
- **Hub node context linkage**: Choosing a specific node in **Nodes & Ops → Nodes & Gateway → Hub Node Context Switcher** shows a global context banner and auto-filters **Sessions** and **Agents & Teams → Ops & Quality → Agent Runs** by that `node_id` (clearable from the banner).

## 3. Six Workspaces in Detail

### 3.1 Conversation (default home)
- Multi-turn threads with tenant isolation and memory consolidation. New chats appear and highlight in the left rail immediately; thread identity (`targetId`) is pinned by the first user message so switching back to `general-assistant` after a specialist reply stays in the same thread.
- **Two system daily assistants**: `general-assistant` (default) and **KDK Ops Specialist** (`ops-assistant`, KDK 网络运维管家). Built-in role subagents never appear in the daily chat dropdown.
- **Ask ops questions in `general-assistant`**: `general-assistant` calls `consult_ops_assistant` to hand ops questions or `ops.*` workflow requests to `ops-assistant` as a child task inside the same `cht_` session. You see one short handoff line from `general-assistant`, then an independent `ops-assistant` reply bubble with its full tables and workflow cards — one conversation, no new thread. You can also select `ops-assistant` directly from the dropdown.
- Assistant replies render rich Markdown (headings, bold/italic, lists, tables, syntax-highlighted code blocks, blockquotes, safe links), with a Copy MD button on the message header; user bubbles remain plain text.
- **Live progress indicator**: while running, the status bubble updates every ~2.5s with active tool calls (e.g. `Calling tool ops_node_status…`) or reasoning turns, and shows explicit **Ops Specialist** labels (`Ops Specialist is calling tool …` / `正在调用工具…` in zh) when the ops child task is active.
- `Omni-Composer` has **Agent / Team / Arena / Workflow** tabs. In **Workflow** mode, leaving the box empty uses workflow defaults or you can enter JSON inputs; the run is attached to the **current conversation (or a newly created thread if none)**. Malformed JSON and missing required inputs surface explicit errors inside that conversation instead of orphan runs.
- **Live workflow cards & drawer**: inline workflow cards self-poll every 2.5s for status and approval gates (with inline Approve/Reject), and the right detail drawer polls every 2s for stages/artifacts while open. Only workflows belonging to the active chat thread render on chat; empty welcome screens never show global workflow runs. Deliverable chips open the right preview drawer (Markdown, code diff, images, native MP4 playback, downloads).
- **Chat deletion (sidebar `⋯` → Delete)**: three modes — `chat_only` (default: removes chat history, cancels non-terminal child tasks/workflows and prevents late replies, keeps session & audit), `cleanup` (quarantines files, removes bound session, keeps task audit rows & detaches workflow session links), and `all` (permanently deletes task & workflow records; **confirm dialog only — no full-title typing**). Non-terminal tasks or workflows produce blockers (`session_has_blockers`, HTTP 409) and can be cancelled in one click inside the dialog. **Work & Tasks → Sessions** uses the matching two-mode session deletion (`cleanup` / `all`) and the same cascade/blocker rules.

### 3.2 Work & Tasks (`任务与工作`)
Three tabs: `Tasks` | `Sessions` | `Projects` (中文 `任务监控 | 会话管理 | 项目`).

- **Tasks**: Compact table (10 rows/page default) with role, status, node, time-window filters, keyword search, manual or 5s auto-refresh, collapsible queue fairness and worker scaling cards, and Quick Dispatch modal. Clicking a row opens a 5-tab detail modal (Overview & Result, Diff & Approval with note/review/cancel/approve/reject, Events with SSE stream, Worker Log snapshot + live stream, Artifacts preview/download).
- **Sessions**: Node scope (current/all/specific), mode filters (`active`/`pinned`/`session`/`project`/`archived`), debounced search, manual session creation, and paginated table (default 10). Session detail modal provides turn timeline, inline rename, pin, archive, promote to project, follow-up dispatch, and **two-mode safe deletion** (`cleanup` file quarantine preserving audit rows and detaching workflow session links, or `all` deleting task/workflow/context records; both require a blocker-free preview and simple dialog confirmation, **no full-title typing**). Non-terminal workflows block with `active_workflow` until cancelled or finished.
- **Projects**: **Project tabs** above (with search and show/hide archived toggle), and an inline detail panel below for the selected project: edit/save title & description, archive/unarchive, dispatch task in project, Outputs list, `PROJECT.md` context, remove/unbind (keep files), and `delete files` for local managed projects. Create (`create` with optional `git_init`) and Attach (`attach`) flows are built in.

### 3.3 Workflows (`工作流`)
Four tabs: Catalog & Studio, Runs & Approvals, Templates & Import/Export, Fleet & Tools.

- **Catalog & Studio**: Search + state filter narrows a **workflow tab grid** (switch workflows by tabs, no list pagination). Below are the workflow header (Edit in Studio, Delete Workflow guarded by active/non-terminal/subworkflow rules), paginated version history (default 10/page: draft validate/publish, published rollback/deprecate/archive/export sanitized Bundle, version delete, `allow_breaking` and sanitize toggles), and collapsed catalog audit events.
- **Studio**: Full visual editor (stage list, SVG DAG, property inspector for all node kinds including subagent/role bindings, JSON mode, draft save/validate/publish).
- **Runs & Approvals**: Parameterized run launcher (form or JSON inputs, published/draft version selection), filtered runs list (paginated default 10), and detail modal with stages/nodes, events, artifacts & lineage, Resume/Cancel, and full approval form (`note`, `decisions`, `input_overrides`, `redo_stages`).
- **Templates & Import/Export**: Template cards (paginated default 10, load into Studio), JSON import/export, and the 3-step `.kdkwf` Bundle import wizard (`install_tools`, conflict policy, egress/dependency preflight).
- **Fleet & Tools**: Fleet Readiness tables (paginated default 10), `sync-tools` dry-run/apply, and pulling node custom tools back to Hub.

### 3.4 Agents & Teams (`智能体与团队`)
Layering: **Daily Assistants → Subagents (internal executors) → Role Blueprints**, plus Teams, Schedules, and Ops & Quality. Main card lists paginate at 10 per page by default (Role blueprints paginate per group).

- **Daily Agents**: Pinned protected system assistants `general-assistant` and `ops-assistant` (neither can be deleted — only configured via overlays or reset; `ops-assistant` is bounded by the `ops/operator` role ceiling) plus custom assistant cards. Out of the box `general-assistant` uses a general-purpose Soul (uses full model knowledge/reasoning, proactively calls web search for time-sensitive facts and cites source URLs, delegates shell/code tasks to subagents — no longer the local researcher citation template), default `max_turns: 20`, and Office read + Word/Excel/PPT generation tools (overridable via overlay or resettable). Every agent form also includes an **Independent Model Binding** block (`model_backend` + `model_id` pair with backend model datalist and clear button, enforced against effective `data_policy` so `local_only` cannot bind non-local backends) so you can give the assistant a stronger model without changing a shared Role slot (applies to local execution only; cross-node remote dispatch strips agent pins and uses the remote node default slot); plus **Extra workspace tools** checkboxes and `max_turns` (1–40) override (for independent agents only; `write`/`edit` still require Role write access; shell is never in-process). Note `model_tier` is only a profile tag — use Independent Model Binding to switch models. Setting assistant MCP to `custom` lets you attach any policy-compatible MCP server (including web search). Configure Soul, Skills (with preview), tri-state MCP binding, memory namespace & `MemoryPanel`, owner and compatibility. Permissions are set once in the **Permission profile** card: **Permission tier** defaults to **Follow Role baseline** (saving without touching it never changes role permissions). Only when you explicitly pick `read_only` (read/none), `daily_collab` (write, no `shell_exec`) or `trusted_auto` (execute, no `admin`/`deploy`) does it override the permission tier / write access / sandbox baseline (Role `tools` allowlist, `data_policy` limits and `isolated_worktree` patch review still apply). **Data & network policy** stays separate, and teams/group members inherit each Agent's configuration automatically. The Version Governance internal tab handles registration (locked owner, no auto-activation), activate/rollback/deprecate with 3–512 char reason, percentage/allowlist rollouts, and paginated audit events.
- **Subagents**: Role-derived and custom subagent cards with configure/remove/delete and restore of tombstoned built-ins; subagents cannot be chatted with directly.
- **Role Blueprints**: Grouped cards (paginated per group, default 10) with Group/Role CRUD, enable/disable, tombstone restore, SOUL, adapter, concurrency/priority, worker bindings, Skill preview, exact MCP tool subset whitelist editing (never widened to `*`), capability-binding jump to highlighted Settings slots, spawn subagent, and template-to-assistant. `data_policy` / `sandbox_profile` / `write_access` / `permission_tier` are folded into the collapsed **Advanced: permission and sandbox baseline** panel (header shows the inferred recommended profile).
- **Lighter approvals**: Subagent confirmation cards include **Approve, remember in session**, which auto-runs same-category delegations (read-only analysis or workspace/artifact write) in this conversation for 24h via the existing auto-execution path. Shell, mutating deterministic tools and `admin`/`deploy` roles are never session-exempted. A banner above the conversation lets you revoke anytime (`GET/DELETE /api/agent-chat/threads/:id/subagent-grants`); deleting the conversation clears grants automatically. Workflow gate approvals support select-all + batch approve/reject in the **Pending approvals** drawer.
- **Teams**: Team CRUD (coordination mode, agent/role members, lead, shared instructions, labels), run single-team tasks, and Compete Arena (judge model, rubric, parallel teams, Arena detail modal with human winner pick) plus paginated team runs (default 10).
- **Schedules**: Agent/workflow targets, cron/interval/event triggers, timezone, overlap/misfire policies, daily/token/circuit limits, preflight tools, memory namespace, cron presets/validation, run-now, reset circuit, pause/enable, delete, run history, and memory viewer.
- **Ops & Quality**: Four sub-tabs — `Agent Runs` (filters, paginated table, rich detail modal), `Catalog` (`verify=true`, search, capability profile modal, links to Runs and Quality), `Quality Report` (paginated cohort table), and `Route Simulator` (real `task_class`/`required_tools` schema, paginated candidate results).

### 3.5 Models & Settings (`模型与设置`)
Exactly three tabs: **Models** | **Workers** | **MCP** (`模型池` | `外部 Worker` | `MCP`). The old Settings `projects` tab is removed: projects live in **Work & Tasks → Projects**, and Gateway tokens/pairing/OAuth clients live in **Nodes & Ops → Nodes & Gateway**. Card lists and model catalog rows paginate at 10 per page by default.

- **Models**: 7 backend presets plus custom local/OpenAI-compatible backends; full editor modal (masked password placeholders never prefilled, blank keeps existing secret, multi-key pool rotation, `api_key_env`/`is_local` roundtrip), test connection, profile override reset, model catalog merge/filter/toggle/probe/quick slot bind, and full capability bindings + `allow_cloud_for_builtin_roles`.
- **Workers**: Full CLI/ACP CRUD and presets, `inference_mode` invariants (`kdk_backend`/`local_backend`/`self_managed_cloud`), `env` and `auth_check` roundtrip, enable toggle, separate L1/L2 check and L3 live smoke test, and bulk group/role bind/unbind.
- **MCP**: Full server CRUD with presets, `stdio`/`streamable_http` settings, `cwd`/`env`/`headers`, `network_policy`, concurrency/timeout/`idle_ttl` bounds, enable toggle, test & tool discovery, and expandable `cached_tools` viewer. Built-in search presets include **DuckDuckGo Web Search (no API key)** (`uvx duckduckgo-mcp-server` with `search`/`fetch_content`/`expand_link` and 120s timeout), **Tavily**, and **Brave Search** (preset modal shows API Key `env` hints). Search servers use `allow_egress`, so assistants binding them via `custom` MCP need `data_policy=cloud_allowed`; run Test first to discover tools before granting.

### 3.6 Nodes & Ops (`节点与运维`)
Five tabs: Nodes & Gateway, Upgrades & Sync, Incidents, Metrics & Storage, and Ops Automation (unified underline tab navigation, Hub connection & autonomy allowlist).

- **Nodes & Gateway**: Three-tier health matrix (Node/Tool/Worker badges, hardware, slot utilization, probe and circuit reset, paginated 10), remote node registration list (paginated 10, `?refresh=1`, CRUD, blank-token omission, enable/disable), Hub node context switcher, Gateway summary, tokenless `kdk serve` command copy, pairing codes, ack-gated token rotation, and OAuth clients (paginated 10, one-time `client_secret` display on create, revoke).
- **Upgrade & Sync**: Upgrade wizard (`scope`, `target_tag`, `force`, multi-node targets, hub restart, continue-on-failure), Dry-Run node plan table (paginated 10), explicit ack-gated real upgrade (`confirm:true` only after checkbox, 202 job polling survives tab switches), per-node results (paginated 10), release check & notes, Fleet Verify, Sync Plan, capability snapshots, and Placement Matcher (real `requirement_set` schema, paginated candidates).
- **Incidents**: Real open-incident summary, read-only incident center with filters, table paginated at 10 per page plus cursor-based Load More for older pages, detail modal with `evidence[]`, and Hygiene report card.
- **Metrics & Storage**: split into 4 focused sub-views (**Metrics**, **Storage & Cleanup**, **Capacity Growth**, **Data Assets**) with instant switching: metric overview KPIs, per-metric+subject trend cards (latest value & range, never mixing units), paginated samples and scaling advice; storage pressure bars, alerts, node capacity cards and read-only cleanup plan preview; 7/30d growth, forecast & custom window queries; Chinese/English asset summary cards, kind/run filters, integrity verification and duplicate audit.

## 4. Related Guides

- [Getting Started](./getting-started.md)
- [Models and External Workers](./models-and-workers.md)
- [Roles and Workflows](./roles-and-workflows.md)
- [Upgrade Management](./upgrade-management.md)
- [Troubleshooting](./troubleshooting.md)
