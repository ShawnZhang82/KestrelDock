<p align="center">
  <img src="./assets/kestreldock-icon.svg" alt="KestrelDock" width="88" height="88" />
</p>

<h1 align="center">KestrelDock</h1>

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

> **Cloud-Steered, Local-Docked & Federated Multi-Agent Control Plane**
> Cloud planning · Local policy enforcement · Sandboxed execution · Multi-node compute federation

[![CI](https://github.com/ShawnZhang82/KestrelDock/actions/workflows/ci.yml/badge.svg)](https://github.com/ShawnZhang82/KestrelDock/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ShawnZhang82/KestrelDock?color=blue)](https://github.com/ShawnZhang82/KestrelDock/releases)
[![Protocol](https://img.shields.io/badge/protocol-MCP%20stdio%20%2B%20Streamable%20HTTP-purple)](./docs/ARCHITECTURE.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen)](./package.json)

## What is KestrelDock?

**KestrelDock (kdk)** is a cross-platform multi-agent control plane and MCP task dispatcher. It connects cloud-based primary agents to local and federated compute resources: the primary agent plans and dispatches tasks, while KestrelDock enforces locally configured roles, permissions, workspace boundaries, and execution policies.

Cloud agents are strong planners, but they do not automatically have safe, reliable access to local files, GPUs, Office documents, development toolchains, or long-running jobs. Giving a remote agent unrestricted shell access is not a safe substitute. KestrelDock provides a controlled execution layer between planners and the machines that do the work.

The system has two parts:

- **Kestrel** — local or remote workers that execute scoped tasks using configured roles, adapters, and tools.
- **Dock** — the unified control plane managing clients, roles, projects, task dispatch, workflows, node federation, credentials, and observability.

## Main Functional Modules

| Module | What it provides |
| --- | --- |
| **Role Packs, Multi-Worker Execution & Worker Readiness (P14 / P20 / P25)** | 7 built-in domain groups (18 roles: `coding`, `copywriting`, `data-analysis`, `general`, `office`, `ops`, `video`), per-role multi-worker allowlists (`pi_worker`, `generic_agent`, `hybrid_two_stage`, `tool_worker`, and external CLI workers such as Claude Code, Codex, Kimi, Hermes, Gemini CLI), unified `protocol: 'cli' \| 'acp'` stdio JSON-RPC execution (`plan`/`auto` mode mapping & `session/cancel`), layered L1/L2/ACP `auth_check` probing, passive runtime circuit breaking (`auth_failed` / `quota_exceeded`), opt-in loopback proxy routing, network-scoped routing (`local_only` / `any`), frozen Task Contracts (P14), and user role overlays (`~/.kestreldock/roles/`). |
| **Workflow Platform, Bundles & Tool Collaboration (P15 / P21 / P24)** | Versioned multi-stage DAG workflows, artifact lineage, quality gates and human approvals, automatic role-readiness & bound-backend (`backend.summary.active_health`) placement (`node.roleId`), P13.7 `runtimeDependencies` fleet preflight (`binary.*`, `tool.custom.*`, `font.cjk`, `network.egress`), sanitized `.kdkwf` Workflow Bundles (`export` / `inspect-bundle` / `install` / `uninstall`), Fleet Readiness Matrix (`fleet-readiness`), Hub-to-node SHA-256 incremental `sync-tools`, and node-to-Hub `pull-tool` workflow version promotion. |
| **Web Dashboard Control Plane v2 (P18 / P25)** | Modular 5-domain collapsible UI (`Agent Studio`, `Workflow Studio`, `Node Ops`, `Session Hub`), Hub Node Switcher, Models & API Keys multi-key/probe/fallback editor, External Workers L1/L2/L3 Live Smoke & `auth_check` / ACP config editor, Workflow Studio Fleet Readiness & Tool Collaboration panel, and built-in GitHub Release Updater UI for dynamic fleet upgrades. |
| **Single-Codebase Editions & MCP Connectivity** | `lite` / `standard` / `pro` runtime editions, local stdio MCP and native Streamable HTTP gateway (`/mcp` & `/mcp/ro`) with OAuth 2.1, pairing codes, `trust_mode: personal \| team`, and runtime MCP tool-group filtering (`core` 15 / `workflow` 34 / `ops` 29). |
| **Multi-Node Federation & Fleet Operations** | Star-topology Hub federation across macOS, Linux, and Windows nodes, coalesced concurrent `dispatch_batch` fan-out and parallel `wait_for_tasks`, per-node failover circuit breakers, `kdk fleet status\|verify\|sync`, unified universal pure-JS release artifacts, dynamic `--online` rollouts, and signed artifact streaming. |
| **Model Backends, Multi-Key Pools & Cross-Platform Sandboxing (P13.1 / P22 / P23)** | User-level `~/.kestreldock/backends.yaml` (`0600`) with multi-key rotation/cooldown (`api_keys[]`), quota-safe active/passive model probing (`supports_tools`), ordered fallback chains, and ephemeral `127.0.0.1` loopback proxy routing for sandboxed `pi_worker`; auto-detected profiles (`mac-m5max-128g-omlx`, `linux-nvidia-vllm`, `cross-platform-llamacpp`, `windows-generic`) with macOS Seatbelt, Linux unprivileged `bwrap` + `LinuxInferenceBroker`, Windows Win32 Job Object `windows_restricted`, and fail-closed `docker`. |
| **Tools, Office, Assets & Lifecycle Ops** | Zero-model `tool_runner`, reusable custom local tools (`kdk tool` / `custom_tool_get`), built-in DOCX/XLSX/PPTX/CSV automation, SQLite WAL state & tracing, unified Run Data Asset index (`kdk assets`), retention & quarantine (`kdk retention`), sandbox temp-dir hygiene (`kdk hygiene`), and SHA-256 online `VACUUM INTO` backup/restore (`kdk backup`). |

## Trust and Execution Model

- **Local policy remains authoritative.** A primary agent can request work, but role permissions, tool allowlists, and execution policy are defined strictly by the local KestrelDock installation.
- **Workspace access is bounded.** Configure explicit workspace roots for task execution; sensitive system and credential directories remain outside those roots.
- **Read-only access is separate.** The gateway exposes a dedicated read-only MCP endpoint (`/mcp/ro`) for clients that should not run write workflows.
- **Code changes require review.** Writer tasks run in an isolated Git worktree. Inspect the diff (`kdk diff`) and run read-only review (`kdk review-patch`) before approving changes (`kdk approve`).
- **Credentials are treated as operational secrets.** Gateway, node, MCP server, and OAuth credentials stay outside source control and task prompts, and exported Workflow Bundles are automatically scanned by secret-hygiene checks.

KestrelDock coordinates execution; it does not make every host equivalent. Model-backed tasks depend on the model runtime and worker capabilities available on the selected machine. Deterministic local tools and metadata operations run without a local model backend.

## Install and Use

**Requirements:** Node.js **22.5.0 or newer** (required for built-in `node:sqlite`) and npm.

### 1. One-Line Auto-Install (Recommended)

The official installers automatically detect your OS and architecture, check or install Node.js 22+, resolve the latest GitHub Release (`universal.tar.gz`), verify the SHA-256 checksum (rejecting symlinks/reparse points), install into a managed release layout (`releases/<TAG>` + atomic `active-release.json` + Watchdog launcher), and expose `kdk` / `kestreldock` shims without requiring `sudo`/Administrator privileges or in-place `npm install -g`:

**Linux / macOS** (default root: `~/.local/share/kestreldock`, shims: `~/.local/bin`):

```bash
curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash
```

**Windows (PowerShell 5.1 / 7+)** (default root: `%LOCALAPPDATA%\KestrelDock`, shims: `%LOCALAPPDATA%\KestrelDock\bin`):

```powershell
irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1 | iex
```

Optional flags: pass `--install-service` / `-InstallService` to also register and start the managed background gateway service (port `8790` stays closed by default unless requested), `--version vX.Y.Z` / `-Version vX.Y.Z` to pin a release, `--install-root <dir>` / `-InstallRoot <dir>` to customize the root, `--from-dir <dir>` / `-FromDir <dir>` for offline installs, `--legacy-global` / `-LegacyGlobal` for legacy global npm installs, `--force` / `-Force` to reinstall, `--restart` / `-Restart` to restart active services, or set `KDK_GH_PROXY` for mirror acceleration.

### 2. Direct npm Install from GitHub Releases

If Node.js 22.5+ is already installed, you can install any release tarball directly from [GitHub Releases](https://github.com/ShawnZhang82/KestrelDock/releases):

```bash
npm install -g https://github.com/ShawnZhang82/KestrelDock/releases/download/vX.Y.Z/kestreldock-X.Y.Z.tgz
```

Replace `vX.Y.Z` and `X.Y.Z` with the selected Release tag and version.

### 3. Install from Source

```bash
git clone https://github.com/ShawnZhang82/KestrelDock.git
cd KestrelDock
npm install
npm run build
npm install -g . --omit=dev
```

### 4. Quick Start

```bash
# Verify local dispatcher, hardware profile, and worker status
kdk status

# Register local stdio MCP server (antigravity, gemini, claude, cursor, kimi, kimi-code, mcp)
kdk install mcp

# Launch the local Web Dashboard Control Plane (default: http://127.0.0.1:8787)
kdk web

# Start the remote Streamable HTTP MCP gateway (default: 127.0.0.1:8790)
kdk serve

# Check federated fleet status and version alignment
kdk fleet verify

# Check external worker layered readiness (L1/L2/ACP) or run an on-demand L3 live smoke test
kdk worker list
kdk worker test <workerId> --live

# Inspect fleet readiness, sync custom workflow tools to nodes, or pull a node-developed tool back to Hub
kdk workflow fleet-readiness <workflowId>
kdk workflow sync-tools <workflowId> --dry-run
kdk workflow pull-tool <sourceNodeId> <toolName> --dry-run
```

Before exposing `kdk serve` over HTTPS, Cloudflare Tunnel, Tailscale, or a LAN reverse proxy, review the [Multi-Node Federation](./docs/MULTI_NODE_FEDERATION.md) and [Cloudflare / Tailscale Hub](./docs/CLOUDFLARE_TAILSCALE_HUB.md) guides.

## Documentation

- [Documentation Index](./docs/README.md) — full catalog of guides and references.
- [Getting Started](./docs/GETTING_STARTED.md) — installation, first run, and troubleshooting.
- [CLI Reference](./docs/CLI_REFERENCE.md) — all `kdk` command groups and workflows.
- [Configuration](./docs/CONFIGURATION.md) — paths, environment variables, and credential handling.
- [Multi-Node Federation](./docs/MULTI_NODE_FEDERATION.md) — Hub, compute nodes, routing, and recovery.
- [Upgrade and Release Management](./docs/UPGRADE_MANAGEMENT.md) — preflight, canary rollout, Hub cache, offline bootstrap, verification, and recovery.
- [Architecture](./docs/ARCHITECTURE.md) — system design, editions, and task lifecycle.
- [Agent Workflows](./docs/AGENT_WORKFLOWS.md) — built-in roles, DAG workflows, and bundles.
- [Data Assets & Lifecycle](./docs/DATA_ASSETS.md) — run asset index, retention, and quarantine ([Lifecycle](./docs/LIFECYCLE.md)).
- [Development & Roadmap](./docs/DEVELOPMENT.md) — testing, release process, and [Unified Roadmap](./docs/KDK_DEVELOPMENT_ROADMAP.md).

## Project Scope

KestrelDock is the orchestration and controlled-execution layer around MCP clients, local workers, and federated compute nodes. It does not bundle a universal model backend or guarantee that every task can run on every host. Select nodes based on their verified worker, model, GPU, filesystem, runtime dependency, and network capabilities.
