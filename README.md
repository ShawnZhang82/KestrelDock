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
[![Protocol](https://img.shields.io/badge/protocol-MCP%20stdio%20%2B%20Streamable%20HTTP-purple)](./docs/dev/architecture.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen)](./package.json)

## What is KestrelDock?

**KestrelDock (`kdk`)** is a cross-platform multi-agent control plane and MCP task dispatcher. It connects cloud-based primary agents (Claude, Gemini, ChatGPT, Antigravity, Cursor, Codex, etc.) to your local and federated compute machines: the cloud agent plans and dispatches work, while KestrelDock enforces locally configured roles, workspace boundaries, OS sandboxes, and approval policies.

- **Kestrel** — local or remote workers that execute scoped tasks using configured roles, model backends, external CLI/ACP agents, or deterministic tools.
- **Dock** — the unified control plane managing clients, sessions, projects, roles, workflows, multi-node federation, credentials, fleet upgrades, and observability.

## Core Capabilities

| Area | What You Can Do |
| --- | --- |
| **Built-in & Custom Roles** | 7 built-in domain groups (18 roles across `coding`, `copywriting`, `data-analysis`, `general`, `office`, `ops`, `video`) plus local overlays in `~/.kestreldock/roles/`. Each role owns its tool allowlist, permission tier, sandbox profile, and `local_only` / `cloud_allowed` policy. |
| **Model Pools & External CLI/ACP Workers** | Connect local runtimes (`oMLX`, `vLLM`, `llama.cpp`, `Ollama`) and cloud APIs (NVIDIA NIM, Groq, OpenAI-compatible) with multi-key rotation, fallback chains, and quota-safe inference verification. Plug in external CLI/ACP agents (Claude Code, Codex, Kimi, Hermes, Gemini CLI) with explicit inference modes and circuit breaking. |
| **Workflow Studio & Portable Bundles** | Author versioned multi-stage DAG workflows with SVG visualization, quality gates, human approvals, adaptive capability-based node placement, sanitized `.kdkwf` bundle sharing, and Hub↔node custom tool sync (`sync-tools` / `pull-tool`). |
| **Web Dashboard Control Plane** | Zero-bundler bilingual UI (`kdk web`, `http://127.0.0.1:8787`) covering Sessions, Agent/Role Studio, Workflow Studio, Node Control Plane (3-tier `Node / Tool / Worker` readiness), Models & API Keys, External Workers, and GitHub Release Upgrades. |
| **Multi-Node Federation & Safe Fleet Upgrades** | Federate macOS, Linux, and Windows machines over Tailscale/LAN with concurrent `dispatch_batch` fan-out, signed artifact streaming, Hub-cached offline/intranet release distribution, and Watchdog self-healing rollback. |
| **Cross-Platform Sandboxing & Safety** | Native OS isolation across macOS (Seatbelt), Linux (unprivileged `bwrap` + inference broker), Windows (`windows_restricted` Win32 Job Objects), and fail-closed Docker. Writer changes always run in isolated Git worktrees requiring human review and approval. |

## Quick Install

**Requirements:** Node.js **22.5.0+** (for built-in `node:sqlite`).

### One-Line Managed Installer (Recommended)

Installs into a managed release directory (`releases/<TAG>` + atomic `active-release.json` + Watchdog launcher + `kdk` shims) with SHA-256 verification and symlink/reparse-point rejection — no `sudo` or Administrator elevation required.

**Linux / macOS** (`~/.local/share/kestreldock`):

```bash
curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash
```

**Windows (PowerShell 5.1 / 7+)** (`%LOCALAPPDATA%\KestrelDock`):

```powershell
irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1 | iex
```

> Pass `--install-service` (bash) or `-InstallService` (PowerShell) if you also want to register and start the managed background compute-node gateway (port `8790` stays closed by default). See [Getting Started](./docs/user/getting-started.md) for offline (`--from-dir`), mirror (`KDK_GH_PROXY`), npm, and source installs.

### First Commands

```bash
kdk status          # Inspect local hardware profile, backends, and 3-tier readiness
kdk install mcp     # Connect local stdio MCP client (antigravity, claude, gemini, cursor, kimi)
kdk web             # Launch Web Dashboard Control Plane at http://127.0.0.1:8787
kdk serve           # Start remote Streamable HTTP MCP gateway (127.0.0.1:8790)
kdk fleet verify    # Verify federated nodes, versions, and 3-tier health
```

## Documentation

Full catalog: **[Documentation Index (`docs/README.md`)](./docs/README.md)**

### For Users & Operators ([`docs/user/`](./docs/README.md#user--operator-guides))
- [Getting Started](./docs/user/getting-started.md) — installation, first run, and MCP client setup
- [Web Dashboard Guide](./docs/user/dashboard-guide.md) — Sessions, Role/Agent Studio, Workflow Studio, Node Ops, and upgrades
- [Models & External Workers](./docs/user/models-and-workers.md) — multi-key model pools, CLI/ACP workers, inference modes, and 3-tier health
- [Roles & Workflows](./docs/user/roles-and-workflows.md) — built-in roles, Writer approval flow, DAG workflows, and `.kdkwf` bundles
- [Multi-Node Federation](./docs/user/multi-node-federation.md) — Hub/node setup, Tailscale, and [Cloudflare/Tailscale Hub Guide](./docs/user/cloudflare-tailscale-hub.md)
- [Upgrade & Release Management](./docs/user/upgrade-management.md) — canary rollout, Hub cache, offline bootstrap, and Watchdog rollback
- [CLI Reference](./docs/user/cli-reference.md) · [Configuration](./docs/user/configuration.md) · [Troubleshooting](./docs/user/troubleshooting.md)

### For Developers & Maintainers ([`docs/dev/`](./docs/dev/README.md))
- [Engineering Design Index](./docs/dev/README.md) — module-by-module bug-hunting & source map (all 135 source modules)
- [System Architecture](./docs/dev/architecture.md) — layered architecture, editions, security boundaries, and task lifecycle
- [Development & Release Guide](./docs/dev/development.md) — building, testing, security gates, and publishing releases
- [Unified Roadmap](./docs/dev/roadmap.md) — completed milestones and remaining open work
- [AI Host Skill (`AGENT_SKILL.md`)](./docs/integrations/AGENT_SKILL.md) — orchestration instructions for primary MCP agents
