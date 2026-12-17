<p align="center">
  <img src="./assets/kestreldock-icon.svg" alt="KestrelDock" width="88" height="88" />
</p>

<h1 align="center">KestrelDock</h1>

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

> **Cloud-Steered, Local-Docked & Federated Multi-Agent Control Plane**  
> Cloud planning · Sandboxed local execution · Native Streamable HTTP remote gateway · Multi-node compute federation

[![CI](https://github.com/ShawnZhang82/KestrelDock/actions/workflows/ci.yml/badge.svg)](https://github.com/ShawnZhang82/KestrelDock/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ShawnZhang82/KestrelDock?color=blue)](https://github.com/ShawnZhang82/KestrelDock/releases)
[![Protocol](https://img.shields.io/badge/protocol-MCP%20stdio%20%2B%20Streamable%20HTTP-purple)](./docs/ARCHITECTURE.md#7-mcp-协议与任务状态机)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen)](./package.json)

**KestrelDock (`kdk`)** is a production-oriented, cross-platform multi-agent control plane and MCP task dispatcher built with only 4 lightweight runtime dependencies and zero native C++ compilation requirements:

- **Kestrel**: Lightweight local or remote workers dispatched by a cloud primary agent (Antigravity, Claude Code, Gemini CLI, Cursor, Kimi CLI, Claude Web, Gemini Web, etc.) to execute well-scoped subtasks strictly inside explicit permission and sandbox boundaries.
- **Dock**: A unified control plane and trust boundary offering both local `stdio` MCP and a native cross-network **Streamable HTTP MCP Gateway (`/mcp`, `/mcp/ro` + OAuth 2.1 + Multi-Node Federation)**. It includes bounded concurrency, prefix-cache affinity scheduling, OS kernel-level sandboxing, Git Worktree write isolation with human approval, SQLite WAL crash-recoverable state machine, versioned role groups, a zero-dependency Office OOXML engine, dual-mode Daily Session vs. Project management, and a bilingual Web observability dashboard.

---

## Core Capabilities

### 1. Grouped Role Packs (6 Built-In Domains, 17 Roles + User Overlay)

Every role's system prompt (`SOUL.md`), explicit skills (`SKILL.md`), tool allowlist, sandbox policy, and output JSON Schema are organized by domain under `roles/<group>/<role>/`. Users can freely add custom groups/roles or override built-in roles in **`~/.kestreldock/roles/`** (upgrade-safe, without touching source code). **Cloud primary agents cannot override or escalate role policies.**

| Group (`group`) | Built-In Roles | Executor & Capability Routing | Typical Use Cases |
| :--- | :--- | :--- | :--- |
| **`coding`** | `scout`, `reviewer`, `tester`, `writer` | `pi_worker` (auto-falls back to `generic_agent` if `pi` is not installed) / `hybrid_two_stage` + `coding_fast/deep` | Code navigation, diff security audits, two-stage unit test attribution (0-model on all-green), isolated worktree fixes with human approval |
| **`office`** | `doc_assistant`, `sheet_analyst`, `slide_designer`, `slide_reviewer`, `gworkspace_assistant` | `generic_agent` + pure-Node zero-dependency OOXML engine + local VLM + Google Workspace MCP | Reading/generating Word (`.docx`), Excel (`.xlsx`/`.csv` with real formulas), PPT (`.pptx` with speaker notes), local VLM slide visual review, Google Docs/Slides/Sheets collaboration |
| **`general`** | `tool_runner`, `researcher`, `ui_inspector` | Zero-model deterministic tools / clean base model / local VLM (`local_only`) | Repo snapshots, `rg` search, `office_extract`, filesystem & shell tools, local RAG research, private screenshot UI inspection |
| **`copywriting`** | `drafter`, `copy_editor` | `generic_agent` + clean base (`general_research`) | Articles, product copy, release notes drafting, proofreading, and structural polishing |
| **`data-analysis`** | `analyst` | `generic_agent` + `local_rag_retrieve` + clean base | Local CSV/TSV/JSON/log data exploration, metric comparisons, and anomaly insights |
| **`video`** | `storyboarder`, `frame_reviewer` | Clean base + local VLM (`vision_inspect`, `local_only`) | Video storyboarding & voiceover scripts, keyframe and thumbnail visual review |

- Supports both canonical IDs (e.g., `coding/scout`, `office/slide_designer`) and unambiguous short names (e.g., `scout`, `slide_designer`).
- Custom roles that omit `result_schema` automatically inherit [generic-report.json](./schemas/generic-report.json)—just author a minimal `role.yaml` and `SOUL.md` for hot-reloaded execution.

### 2. Zero-Dependency Native Office Engine (Word / Excel / PPT / Google Workspace)

No Python or Office suite required. Built directly on Node's `node:zlib` as a pure TypeScript OOXML engine with zip-bomb rate limiting ([office-ooxml.ts](./dispatcher/adapters/office-ooxml.ts)):

- **Deterministic Extraction (`office_extract` & `office_read`)**: Parses `.docx` (headings/paragraphs/tables/comments), `.xlsx` (multi-sheet/shared strings/real `<f>` formulas), `.pptx` (ordered titles/body/tables/speaker notes), and `.csv`/`.tsv`. Usable directly as a zero-model `tool_runner` tool or as a pre-stage pipeline for `office/*` roles.
- **Standard OOXML Binary Generation (`office_create_docx` / `office_create_xlsx` / `office_create_pptx`)**: Strictly governed by `write_access` policies; artifacts are written to `runs/<run_id>/artifacts/` with SHA-256 digests and are compatible with Microsoft Office, WPS, LibreOffice, Apple iWork, and direct import into **Google Docs / Google Sheets / Google Slides**.
- **Cloud Collaboration Presets**: Built-in MCP presets for `google_workspace`, `google_drive`, `office_word`, `office_excel`, and `office_ppt`.

### 3. Native Cross-Network Remote MCP Gateway & Multi-Node Federation

Zero third-party proxy dependencies. Built-in **Streamable HTTP MCP Gateway (`kdk serve`)** and **Multi-Node Federation Scheduler** securely connect remote IDEs, web AI clients (Gemini Web / Claude Web), and heterogeneous machines (Mac Apple Silicon + Linux NVIDIA GPU + laptops):

- **Dual Endpoints & Zero Admin Exposure**: Exposes `/mcp` (full controlled access), `/mcp/ro` (hard read-only, hiding and blocking `isolated_worktree` write roles), `/health`, and `/federation/info`. Admin dashboard and `/api/*` strictly return `404` on the gateway port, making it safe behind Cloudflare Tunnel, Tailscale Serve/Funnel, Caddy, or Nginx.
- **Complete Remote Auth Stack** (persisted in `~/.kestreldock/gateway.yaml` with `0600` permissions):
  - Master Bearer Token (`kdk token`, atomic rotation + session revocation via `kdk token rotate`);
  - **2-minute one-time pairing codes `XXXX-XXXX`** (`kdk pair [--read-only]`);
  - **OAuth 2.1 PKCE (S256) + Dynamic Client Registration + Refresh Token Rotation** (RFC 9728 / 8414 / 7591), plus static Client ID/Secret support (`kdk client create`).
- **Defense-in-Depth Network Security**:
  - **Mandatory Workspace Allowlist (`allowed_workspaces`)**: `realpath`-verified against symlink escapes, hard-blocking sensitive paths (`/etc`, `/proc`, `/sys`, `~/.ssh`, `~/.aws`, `~/.kestreldock`, etc.).
  - **SSRF & Privacy Zone Guard**: Blocks cloud metadata IPs (`169.254.169.254`), link-local addresses, and public plaintext HTTP. `local_only` roles only route to `trust_zone: private_lan` nodes and are never sent to `public_cloud` nodes.
  - **Loop & Hop Protection**: Detects routing loops or >2 hops via `X-KestrelDock-Via` / `X-KestrelDock-Hop` and returns `HTTP 508 Loop Detected`.
- **Transparent Multi-Node Federation**:
  - Register remote `kdk` compute nodes and use `target_node: "auto"` for load-aware routing and thin-hub auto-offloading based on live `pressure_level` (`normal/warn/critical`), free slots, queue depth, and priority—or pin explicitly via `target_node: "<node_id>"`.
  - Remote runs are transparently wrapped as federated run IDs (`node:<nodeId>::<remoteRunId>`) across `get_task`, `wait_for_tasks` (mixed local + remote), `get_artifact`, and `cancel_task`.

### 4. Standard MCP Tool Interface (10 Tools)

Both local `stdio` (`kdk mcp`) and cross-network Streamable HTTP (`kdk serve` -> `/mcp`, `/mcp/ro`) expose the exact same 10 standard MCP tools:

| MCP Tool | Purpose & Key Capabilities |
| :--- | :--- |
| **`list_roles`** | Discover enabled built-in and custom roles by group (read-only endpoints auto-filter write roles) |
| **`list_nodes`** | Inspect local and federated compute nodes' health, pressure level, active slots, capabilities, and latency |
| **`manage_project`** | Create, attach, list, inspect, promote (from daily session), archive, or unregister managed projects (`~/.kestreldock/projects.yaml`) |
| **`dispatch_task`** | Dispatch a single task; supports `project` (Project mode vs. Daily Session), `target_node` (`"local" \| "auto" \| "<node_id>"`), and `wait_seconds` (0–25s long-poll) |
| **`dispatch_batch`** | Dispatch multiple subtasks in one batch with per-task policy validation, bounded concurrency, or multi-node fan-out |
| **`wait_for_tasks`** | Event-driven batch long-polling (`mode: "any" \| "all"`, `timeout_seconds <= 25`), supporting mixed local + remote `run_id`s |
| **`get_task`** | Fetch task status, queue position, structured `result`, audit hashes, metrics, and artifact index (supports federated `run_id`) |
| **`list_tasks`** | Filter historical and active tasks by `batch_id`, `role`, or `status` |
| **`cancel_task`** | Cancel a queued task or terminate a running worker's entire process group (`PGID`, supports federated `run_id`) |
| **`get_artifact`** | Paginated byte-range reads of run artifacts (`report.md`, `patch.diff`, `office-extract.md`, `.docx/.xlsx/.pptx` metadata, `worker.log`, etc., supports federated `run_id`) |

### 5. Global MCP Server Pool & Pluggable External CLI Workers

- **Global MCP Server Pool (`~/.kestreldock/mcp_servers.yaml`)**: Configure once and share across roles with least-privilege tool allowlists. Supports `stdio` and `streamable_http`, `${ENV_VAR}` runtime secret injection (no plaintext secrets on disk), per-server concurrency semaphores, and idle connection reclamation. Ships with **11 built-in presets**: `google_workspace`, `google_drive`, `office_word`, `office_excel`, `office_ppt`, `context7`, `blender`, `remotion`, `google_flow`, `filesystem`, and `fetch`.
- **Pluggable External CLI Workers (`~/.kestreldock/workers.yaml`)**: Beyond built-in `pi`, includes **5 external agent presets** (`claude_code`, `codex`, `kimi_code`, `hermes`, `gemini_cli`) plus custom CLI definitions. Gracefully degrades to built-in `generic_agent` when `pi` or external binaries are absent.

### 6. Reliability, Verification Hardening, Four-Layer Abstraction & Bilingual Web Dashboard

- **Sandwich Pipeline (`Gather → Reason → Verify`) & Output Hardening**: Deterministic pre-collection → focused short-turn local reasoning → deterministic scope check / unit tests / JSON Schema validation. Hardened against empty reports, reasoning-token exhaustion, and hallucinated file paths (grounding reported paths and `tester` root causes against real workspace files and git diffs).
- **Prefix-Cache Affinity & Dynamic Backpressure**: Three-tier frozen prompt prefix (L1 role / L2 repo snapshot / L3 dynamic task) + `(adapter, role, revision)` affinity scheduling + aging anti-starvation + real-time memory/VRAM pressure throttling.
- **SQLite WAL Crash Recovery & OS Sandboxing**: Startup orphan `PGID` cleanup and stale worktree reclamation; macOS Seatbelt / Linux `bubblewrap` / Docker isolation; `Writer` isolated `git worktree` (APFS CoW / Reflink instant dependency reuse) + human approval merge flow.
- **Four-Layer Cross-Platform Abstraction**: `InferenceBackend` (oMLX / vLLM / SGLang / llama.cpp / Ollama), `Logical Capability` (`coding_fast` / `coding_deep` / `general_research` / `vision_inspect`), `PlatformProvider` (macOS / Linux / Docker / Generic), and `WorkerAdapter` (`tool_worker` / `pi_worker` / `cli_worker` / `generic_agent` / `hybrid_two_stage`).
- **Dynamic Runtime Versioning**: Dynamically reads `package.json` version across `/health`, `/federation/info`, MCP handshake, and `/api/status`.
- **Bilingual Local Web Dashboard (`kdk web`, default `127.0.0.1:8787`)**: Zero external frontend dependencies, redesigned left navigation rail, **Auto / Light / Dark** themes, **中文 / EN** language toggle, and **6 views**:
  - **Tasks Monitor**: Live SSE stream, Quick Dispatch, Diff approval, Reviewer cross-check, and direct artifact download;
  - **Projects**: Visual management for creating, attaching, editing, and archiving/deleting project directories;
  - **Nodes & Remote**: Live compute node health, pressure telemetry, and federation management;
  - **Roles & Groups**: Visual role policy and `SOUL.md` management;
  - **MCP Servers**: Global MCP pool configuration and one-click probing;
  - **Workers**: External CLI agent preset and connectivity management.

---

## Architecture Overview

```text
Primary Agents: Antigravity / Claude Code / Gemini CLI / Cursor / Kimi CLI / Gemini Web / Claude Web
                     │                                           │
                     │ Local MCP (stdio: kdk mcp)                │ Cross-Network HTTPS (Streamable HTTP: kdk serve)
                     │                                           │ OAuth 2.1 (2-min pairing code) / Bearer + /mcp & /mcp/ro
                     ▼                                           ▼
        ┌─────────────────────────────────────────────────────────────────────────┐
        │  KestrelDock Control Plane (SQLite WAL · Affinity · Allowlist · Routing) │
        └──────────┬──────────────────┬──────────────────┬────────────────────────┘
                   │                  │                  │  Multi-Node Federation (target_node=auto|<id>)
                   ▼                  ▼                  ▼  HTTPS / Tailscale + HTTP 508 Loop Guard
         Tool & Office Pool   Worker & VLM Pool   MCP Client Pool     ┌──────────────────────────┐
         (0-Model / OOXML)    (Pi/CLI/Generic)    (Google/Office/3D)  │ Remote KestrelDock Nodes │
                   └──────────┬───────┘                               │ • Mac M5 Max (oMLX)      │
                              ▼                                       │ • Linux GPU (vLLM)       │
             Pluggable Local Inference (oMLX / vLLM / SGLang / llama.cpp) └──────────────────────┘
```

---

## Installation

### Prerequisites

- **Node.js `>= 22.5`** (uses built-in `node:sqlite` and `node:zlib`, zero native compilation)
- **`git`** and **`rg` (ripgrep, optional)**
- **Local Inference Engine**: `oMLX` on Apple Silicon (default `http://127.0.0.1:8800/v1`), `vLLM / SGLang` on Linux GPU, or `llama.cpp / Ollama`
- **`pi` CLI (optional)**: When installed, coding roles run in isolated `pi` processes; otherwise seamlessly falls back to built-in `generic_agent`

### Option 1: Install Directly from GitHub Release

```bash
npm i -g https://github.com/ShawnZhang82/KestrelDock/releases/download/v0.3.3/kestreldock-0.3.3.tgz
```

### Option 2: Install from Source (Recommended)

```bash
git clone https://github.com/ShawnZhang82/KestrelDock.git
cd KestrelDock
npm install
npm run build
npm link
```

Verify installation:

```bash
kdk status
kdk group list
kdk roles
```

---

## Inference Engine & Hardware Profiles

Three cross-platform profiles are built in under [dispatcher/config/profiles/](./dispatcher/config/profiles/):

| Profile Name | Platform & Engine | Description |
| :--- | :--- | :--- |
| `auto` *(default)* | Auto-detects host hardware & OS | Apple Silicon → `mac-m5max-128g-omlx`; Linux NVIDIA → `linux-nvidia-vllm`; others → `cross-platform-llamacpp` |
| `mac-m5max-128g-omlx` | macOS Apple Silicon + oMLX (`127.0.0.1:8800`) | Seatbelt sandbox + APFS CoW + `memory_pressure` |
| `linux-nvidia-vllm` | Linux + NVIDIA GPU + vLLM (`127.0.0.1:8000`) | `bubblewrap` sandbox + Reflink + `nvidia-smi` NVML |
| `cross-platform-llamacpp` | Cross-platform + llama.cpp (`127.0.0.1:8080`) | Generic workspace & resource telemetry |

- **Local Override**: Create `<profile>.local.yaml` under `dispatcher/config/profiles/` (gitignored) to customize `base_url`, `model_id`, `adapter`, or concurrency.
- **Switch via Env / CLI**: `KESTRELDOCK_PROFILE=<profile>` or `--profile <profile>`.

---

## Connecting Primary Agent Clients

### One-Line Local Setup (`stdio`, Safe Config Merge)

| Target Client | One-Line Command | Config Target |
| :--- | :--- | :--- |
| **Antigravity** | `kdk install antigravity` | Generates native plugin `~/.gemini/config/plugins/kestreldock/` (MCP + Skill + Rule) |
| **Gemini CLI** | `kdk install gemini` | Safely merges into `~/.gemini/settings.json` |
| **Claude Code** | `kdk install claude` | Safely merges into `~/.claude.json` |
| **Cursor** | `kdk install cursor` | Safely merges into `~/.cursor/mcp.json` |
| **Kimi CLI** | `kdk install kimi` | Safely merges into `~/.kimi/mcp.json` |
| **Generic Global MCP** | `kdk install mcp` | Safely merges into `~/.gemini/config/mcp_config.json` |

- Dry run without writing: `kdk install <target> --dry-run` · Clean uninstall: `kdk uninstall <target>`

### Cross-Network Setup (Streamable HTTP + OAuth 2.1 / Bearer)

Start `kdk serve` on your host and expose HTTPS via Cloudflare Tunnel, Tailscale Serve/Funnel, Caddy, or Nginx:

- **OAuth 2.1 Dynamic Registration / 2-Min Pairing Code (Gemini Web / Claude Web / VS Code)**: Point to `https://<your-host>/mcp` (or read-only `https://<your-host>/mcp/ro`), run `kdk pair` on the host, and enter the one-time `XXXX-XXXX` pairing code in the browser.
- **OAuth Client ID + Client Secret (Gemini Web Static Client Mode)**: Run `kdk client create --name gemini-web` to generate persistent credentials (supports `authorization_code` with/without PKCE, `client_credentials`, `client_secret_basic`, and `client_secret_post`).
- **Bearer Clients (Claude Code / Cursor / Gemini CLI / Peer `kdk`)**: Pass header `Authorization: Bearer <kdk token>`.

> **Automatic Per-Device Node Identity**: On first launch, each machine derives a unique `node_id` (`<hostname>-<6-char-hash>`) from its hardware/OS fingerprint and auto-selects its matching profile, preventing ID collisions even if `~/.kestreldock` is copied across machines.

---

## Remote Gateway & Multi-Node Federation Guide

> **Recommended Production Architecture**: **Cloudflare Tunnel (single public HTTPS Hub entry) + Tailscale (private WireGuard compute mesh)**. See **[docs/CLOUDFLARE_TAILSCALE_HUB.md](./docs/CLOUDFLARE_TAILSCALE_HUB.md)** for full architecture diagrams, DNS/Tunnel/Tailscale setup, `systemd` services, and troubleshooting.

```text
Gemini Web ──HTTPS──▶ Cloudflare Tunnel (kdkhub.example.com) ──▶ Cloud VPS kdk-hub (Single Entry · Zero Open Ports)
                                                                       │
                                                            Tailscale WireGuard Mesh (100.64.0.0/10)
                                                              ┌────────┴────────┐
                                                              ▼                 ▼
                                                     mac-m5 (Apple M5 Max)  gpu-vllm (Linux NVIDIA)
```

### 1. Start Hub & Compute Node Gateways

```bash
# Option A: Single Public Hub Node (bind 127.0.0.1:8790, exposed via Cloudflare Tunnel)
kdk serve \
  --host 127.0.0.1 \
  --port 8790 \
  --node-id kdk-hub \
  --allow-workspace /path/to/codeworks \
  --public-url https://kdkhub.example.com

# Option B: Private Tailscale Compute Node (bind Tailscale IP only, zero public exposure)
kdk serve \
  --host 100.97.160.99 \
  --port 8790 \
  --node-id mac-m5 \
  --allow-workspace /Users/yourname/workspace

# Credentials, OAuth Clients & Pairing
kdk client create --name gemini-web   # Create persistent OAuth Client ID + Secret (supports --read-only)
kdk client list                       # List OAuth clients
kdk client revoke <client_id>         # Revoke an OAuth client and all active sessions
kdk pair                              # Generate a 2-minute full-access pairing code
kdk pair --read-only                  # Generate a 2-minute read-only pairing code
kdk token                             # View master Bearer Token
kdk token rotate                      # Atomically rotate master Token and revoke all prior sessions
```

### 2. Register Remote Compute Nodes & Federate Tasks

```bash
# Register heterogeneous compute nodes on kdk-hub via Tailscale (${ENV_VAR} keeps tokens out of plaintext files)
kdk node add mac-m5   --url http://100.97.160.99:8790  --token '${MAC_M5_TOKEN}' --trust-zone private_lan --priority 10 --tags macos,omlx,vision
kdk node add gpu-vllm --url http://100.97.160.88:8790  --token '${GPU_TOKEN}'    --trust-zone private_lan --priority 20 --tags linux,nvidia,vllm
kdk node add nas-ro   --url http://100.97.160.77:8790  --token '${NAS_TOKEN}'    --trust-zone private_lan --readonly --workspace /volume1/docs

# Probe online health, memory/VRAM pressure, active slots, and latency
kdk node list
kdk node test mac-m5

# Load-aware routing & Thin-Hub auto-offload (automatically routes to idle compute nodes when hub has no local LLM or is saturated)
kdk dispatch --role coding/scout --node auto --task "Map core module dependencies" --sync

# Explicit node targeting (returns federated run_id: node:<id>::<run_id>)
kdk dispatch --role office/slide_designer --node mac-m5 --task "Build executive deck from product spec" --sync
```

---

## CLI Quick Reference

### Daily Office Workflows (`office` Group)

```bash
# Zero-model extraction of local Word / Excel / PPT / CSV files
kdk dispatch --role tool_runner --tool office_extract --paths report.docx,budget.xlsx,deck.pptx --task "Extract office documents" --sync

# Office authoring & generation (artifacts saved to runs/<run_id>/artifacts/)
kdk dispatch --role office/doc_assistant        --task "Summarize meeting notes into a formal Word report" --paths notes.md --sync
kdk dispatch --role office/sheet_analyst        --task "Analyze quarterly sales and output summary Excel with SUM formulas" --paths sales.xlsx --sync
kdk dispatch --role office/slide_designer       --task "Create an 8-slide briefing PPT with speaker notes" --paths spec.docx --sync
kdk dispatch --role office/slide_reviewer       --task "Inspect exported slide screenshots for layout and readability" --paths slide1.png --sync
kdk dispatch --role office/gworkspace_assistant --task "Prepare Google Docs / Slides draft and export importable files" --paths brief.md --sync
```

### Universal Zero-Model Toolbox & Cloud-Guided Local Tool Development (`tool_runner`)

Even on a Thin-Hub with no local LLM, cloud primary agents can safely perform local operations via `tool_runner`, including **authoring, syntax-checking, and registering reusable local tools** (persisted in `~/.kestreldock/tools/`):

- **Read-Only Exploration & System Inspection** (`/mcp` & `/mcp/ro`): `sys_info`, `fs_list`, `fs_read`, `fs_find`, `repo_snapshot`, `rg_search`, `git_diff_bundle`, `local_rag_retrieve`, `office_extract`, `custom_tool_list`
- **Zero-Model OOXML Generation**: `office_create_pptx`, `office_create_docx`, `office_create_xlsx`
- **Controlled Write & Shell Execution** (full `/mcp` only, protected by `allowed_workspaces` and destructive-command guards; hard-blocked on `/mcp/ro`): `fs_write`, `fs_edit`, `fs_mkdir`, `shell_exec`
- **Cloud-Guided Custom Local Tools**: `custom_tool_create` (`node`/`python`/`bash` with automatic syntax check), `custom_tool_run` (passes args via `$KDK_TOOL_ARGS` / `stdin`, auto-collects artifacts written to `$KDK_ARTIFACTS_DIR`), `custom_tool_delete` (CLI: `kdk tool list|show|remove`)

### Unified Data Layout: Daily Session vs. Project Dual-Mode (`~/.kestreldock/`)

KestrelDock separates workflows into **Daily Sessions** and **Projects**, consolidating all configuration and default data under **`~/.kestreldock/`**:

- **Daily Session Mode** (default when `dispatch_task` omits `project`):
  - `~/.kestreldock/outputs/YYYY-MM-DD/<run_id>_<filename>`: Ad-hoc deliverables archived by date;
  - `~/.kestreldock/conversations/YYYY-MM-DD/<run_id>.md`: Per-run summary and output paths.
- **Project Mode** (managed via MCP `manage_project` or CLI `kdk project`, bound via `project: "<id>"` in `dispatch_task`):
  - **Managed Projects**: Auto-created under **`~/.kestreldock/projects/<project_id>/`** (or custom path);
  - **Attached Directories**: Register existing allowlisted directories (local or on remote nodes like `mac-m5`) in `~/.kestreldock/projects.yaml`;
  - **Project Persistence**: Deliverables archive to `<project_dir>/outputs/`, project logs to `<project_dir>/.kdk/conversations/`, and shared context to `<project_dir>/.kdk/PROJECT.md` (seamless continuity across Gemini / ChatGPT / Claude). Supports promoting a daily session into a project (`promote`).
- **Global Audit & Config**: `~/.kestreldock/runs/`, `tools/`, `roles/`, `gateway.yaml`, `nodes.yaml`, `projects.yaml`.
- **Common Commands**: `kdk outputs` · `kdk project list | add | create | attach | show | edit | promote | archive | unarchive | delete` (also manageable visually in the `kdk web` **Projects** view).

### Coding & Controlled Approval Workflow (`coding` & `general` Groups)

```bash
# Deterministic tools, read-only exploration/review, two-stage testing & local VLM inspection
kdk dispatch --role tool_runner  --tool repo_snapshot --task "Snapshot repo" --sync
kdk dispatch --role tool_runner  --tool rg_search --pattern PolicyViolationError --task "Search error class" --sync
kdk dispatch --role scout        --task "Locate policy validation entry points" --paths dispatcher/core --sync
kdk dispatch --role reviewer     --task "Audit recent changes" --sync
kdk dispatch --role tester       --task "Run project unit tests" --sync
kdk dispatch --role researcher   --task "Summarize four-layer abstraction" --paths docs/ARCHITECTURE.md --sync
kdk dispatch --role ui_inspector --task "Check layout issues" --paths screenshots/error.png --sync

# Controlled Writer isolated edits & human approval merge
kdk dispatch --role writer --task "Fix bug in src/foo.ts" --paths src/foo.ts --sync
kdk diff <run_id>                    # Preview patch.diff and changed files
kdk review-patch <run_id>            # Dispatch Reviewer to cross-check the isolated worktree
kdk approve <run_id> --note "LGTM"   # Dry-run conflict check, merge into main workspace, clean worktree
kdk reject <run_id> --note "Discard" # Reject and destroy isolated worktree (main workspace untouched)
```

### Role Groups, MCP Pool, External Workers & Operations

```bash
# Role & group management (stored in ~/.kestreldock/roles/, upgrade-safe)
kdk group list
kdk roles --group office
kdk group create marketing --title "Marketing" --description "Campaign planning & copy"
kdk role create marketing/campaign_planner --adapter generic_agent --capability general_research --description "Plan marketing campaigns"
kdk role validate

# Global MCP server pool (configure once, allowlist per role)
kdk mcp-server presets
kdk mcp-server add google_workspace --preset google_workspace
kdk mcp-server add office_excel --preset office_excel
kdk mcp-server add blender --preset blender
kdk mcp-server test google_workspace
kdk role create video/blender_artist --mcp blender:get_scene_info,get_viewport_screenshot --description "Blender 3D assistant"

# External CLI Workers (Claude Code / Codex / Kimi Code / Hermes / Gemini CLI)
kdk worker presets
kdk worker add claude_code --preset claude_code
kdk worker test claude_code
kdk role create coding/claude_architect --worker claude_code --data-policy cloud_allowed --description "Claude Code architecture specialist"

# Task tracking, Web dashboard & hardware benchmarking
kdk tasks --limit 20
kdk logs <run_id> -f
kdk cancel <run_id>
kdk web --port 8787
kdk benchmark --suite all --concurrency 1,2,4
```

---

## Development, Testing & Release Automation

```bash
# Full offline unit & integration tests (policy immutability, SQLite WAL, crash recovery, backpressure, sandbox, Tester, Writer approval, Office OOXML, OAuth 2.1, multi-node federation, reviewer hardening)
npm test

# Live end-to-end smoke tests (requires local oMLX online)
npm run test:live

# Install local pre-commit hook (runs typecheck + build on every commit)
npm run hooks:install

# One-command verify, commit & push (typecheck -> npm test -> npm pack --dry-run -> commit -> push)
npm run ship -- "feat: your change summary"

# Bump version, tag & trigger GitHub Release workflow (.tgz + SHA256SUMS.txt)
npm run release -- patch   # patch | minor | major | 0.3.4; supports --dry-run
```

---

## Related Documentation

- **[docs/CLOUDFLARE_TAILSCALE_HUB.md](./docs/CLOUDFLARE_TAILSCALE_HUB.md)** — Cloudflare Tunnel (single public Hub entry) + Tailscale (private compute mesh) architecture and deployment guide
- **[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)** — Full KestrelDock Architecture Design v3.0
- **[docs/PHASE0_BASELINE.md](./docs/PHASE0_BASELINE.md)** — Mac M5 Max 128GB + oMLX (`Qwen4-35B-A3B`) hardware baseline benchmarks
- **[docs/AGENT_SKILL.md](./docs/AGENT_SKILL.md)** — Primary Agent orchestration Skill (single source of truth across clients)
