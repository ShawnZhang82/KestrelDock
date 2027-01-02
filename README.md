<p align="center">
  <img src="./assets/kestreldock-icon.svg" alt="KestrelDock" width="88" height="88" />
</p>

<h1 align="center">KestrelDock</h1>

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

> **Cloud-Steered, Local-Docked & Federated Multi-Agent Control Plane**
> 60-second setup · Built-in assistants & group chats · Safe local project diffs & rollback · Multi-node federation

[![CI](https://github.com/ShawnZhang82/KestrelDock/actions/workflows/ci.yml/badge.svg)](https://github.com/ShawnZhang82/KestrelDock/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ShawnZhang82/KestrelDock?color=blue)](https://github.com/ShawnZhang82/KestrelDock/releases)
[![Protocol](https://img.shields.io/badge/protocol-MCP%20stdio%20%2B%20Streamable%20HTTP-purple)](./docs/dev/architecture.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen)](./package.json)

## 60-Second Start: Pick Your Path

**KestrelDock (`kdk`)** works out of the box in **Simple Mode** for everyday AI work and scales up to **Pro Mode** for multi-node ops and custom workflows — pick the path that fits you:

| I want to… | Commands (60 seconds) | What you get immediately |
| :--- | :--- | :--- |
| **1. Use a personal AI workspace (Recommended)** | Install → `kdk web --open` | Built-in **1-Minute Setup Wizard** auto-detects local Ollama/oMLX or connects 1 cloud API key (DeepSeek / OpenAI / Gemini / OpenRouter), then opens **General Assistant** with live token streaming, `#` project attach, unified diff & 1-click rollback. |
| **2. Give Claude / Cursor / Antigravity safe local tools** | Install → `kdk install mcp` | Registers KestrelDock as a local stdio MCP server with OS sandboxes, worktree approvals, and 7 built-in domain role groups. |
| **3. Manage multiple computers or VPS nodes** | Install → `kdk serve` | Star-topology Hub over Tailscale/LAN with zero-model remote ops shell, 1-command VPS onboarding, and Hub-cached fleet upgrades. |

## Quick Install

**Requirements:** Node.js **22.5.0+** (the one-line installer checks and installs it automatically if missing).

**Linux / macOS** (`~/.local/share/kestreldock`, no `sudo` needed):

```bash
curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash
```

**Windows PowerShell** (`%LOCALAPPDATA%\KestrelDock`):

```powershell
irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1 | iex
```

> Pass `--install-service` / `-InstallService` to also register the background gateway service (port `8790` stays closed by default). See [Getting Started](./docs/user/getting-started.md) for mirrors (`KDK_GH_PROXY`), offline installs (`--from-dir`), npm, and source builds.

### First Commands

```bash
kdk web --open      # Launch Web Dashboard + 1-Minute Setup Wizard & Guided Tour
kdk setup           # Or configure your first cloud/local model in the terminal (60s)
kdk doctor          # Check Node, real model reachability, tools, ports & MCP wiring
kdk update          # Upgrade KestrelDock (auto-detects Hub vs GitHub; interactive or --source hub|github)
kdk install mcp     # Connect local MCP clients (antigravity, claude, gemini, cursor, kimi)
kdk serve           # Start remote Streamable HTTP MCP gateway (127.0.0.1:8790)
```

## Core Highlights

- **Zero-Friction Out-of-the-Box UX**: Auto-discovers running local runtimes (Ollama, oMLX, LM Studio, llama.cpp, vLLM) and cloud env keys; 1-step atomic model setup, 4-step getting-started checklist, interactive spotlight tour, actionable error recovery cards, and **Simple / Pro Mode** progressive disclosure.
- **Built-in Assistants, Agent Groups & Live Streaming**: Chat with `general-assistant` or `ops-assistant` right away (with in-thread specialist handoff, token-level live Markdown streaming with real-time token/cost meter, and custom Agents/Groups with persistent memory, Soul prompts, Skills, and MCP tools).
- **Safe Local Workspace Editing & `.kdk/` Extensions**: Attach any folder via `#` — edits automatically generate `artifacts/changes.diff` with SHA-256 conflict-checked **one-click rollback**, plus non-disruptive read-only `.kdk/` project extensions (`instructions.md`, `skills/*/SKILL.md`, `workflows/*.yaml`) with Dashboard inspection and one-click starter scaffolding.
- **Workflow Studio & Quality Gates**: Author versioned DAG workflows (with `team` stages, deterministic deliverable checks, and 3-gate human approvals), or distill a successful chat directly into a reusable workflow.
- **Multi-Node Federation & Cross-Platform Sandboxes**: Federate macOS, Linux, and Windows machines over Tailscale/LAN with native OS sandboxes (Seatbelt, unprivileged `bwrap`, Windows Job Objects), zero-model remote ops (`run_node_shell`, `ops.host-change`, `bootstrap_vps_node`), and Hub-cached self-healing fleet upgrades.

<details>
<summary><strong>Full Capability Matrix (Architecture & Pro Features)</strong></summary>

| Area | Details |
| :--- | :--- |
| **Roles, Skills & Agent Studio** | 7 built-in domain groups (19 roles) + shared skills (`roles/_skills/`) + `~/.kestreldock/roles/` overlays + per-agent Soul, Skills, tighten-only MCP budgets, and tiered memory (`episodic`/`semantic`/`procedural`). |
| **Teams, Compete & Schedules** | Multi-agent `sequential` / `parallel` / `debate` / blinded cross-vendor `compete` Arena backed by cross-node Blackboard CAS merge, plus resident cron/interval/event schedules. |
| **Model Pools & External Workers** | Multi-key rotation & failover for local/cloud OpenAI-compatible endpoints, plus external CLI/ACP workers (Claude Code, Codex, Kimi, Hermes, Gemini CLI) with 3-tier readiness (`Node/Tool/Worker`). |
| **Workflow Platform & Approvals** | Versioned DAGs, `approvalContext` push + `redo_stages`, `.kdkwf` sanitized bundles, hardware/wave-aware placement, and chat-scoped (`cht_`) vs standalone (`wfs_`) session ownership. |
| **Web Dashboard Control Plane** | Precompiled Vite + Preact + TS static bilingual bundle (`dist/web/`, zero node build deps) with Simple/Pro modes, `? Guide` walkthroughs, live SSE streaming, diff rollback drawer, and 6 Pro workspaces. |
| **Federation & Fleet Governance** | Star-topology Hub, dynamic MCP `initialize.instructions`, Hub-owned `ops_ssh` key allowlist, signed artifact streaming, Hub Release Cache + Watchdog rollback, and multi-tenant fail-closed boundaries. |

</details>

## Documentation

Full catalog: **[Documentation Index (`docs/README.md`)](./docs/README.md)**

### For Users & Operators ([`docs/user/`](./docs/README.md#1-user--operator-guides-docsuser))
- [Getting Started](./docs/user/getting-started.md) — 3 tailored 5-minute paths, 1-minute model setup, and `kdk doctor`
- [Web Dashboard Guide](./docs/user/dashboard-guide.md) — Simple/Pro modes, Setup Wizard, Guided Tour, streaming, rollback, and all 6 workspaces
- [Models & External Workers](./docs/user/models-and-workers.md) — multi-key pools, CLI/ACP workers, and 3-tier health
- [Roles & Workflows](./docs/user/roles-and-workflows.md) — built-in roles, specialist handoff, teams, approvals, and DAG workflows
- [Multi-Node Federation](./docs/user/multi-node-federation.md) · [Cloudflare/Tailscale Hub](./docs/user/cloudflare-tailscale-hub.md) · [Upgrade Management](./docs/user/upgrade-management.md)
- [CLI Reference](./docs/user/cli-reference.md) · [Configuration](./docs/user/configuration.md) · [Troubleshooting](./docs/user/troubleshooting.md)

### For Developers & Maintainers ([`docs/dev/`](./docs/dev/README.md))
- [Engineering Design Index](./docs/dev/README.md) · [Architecture Map](./docs/dev/architecture-map.md) · [System Architecture](./docs/dev/architecture.md)
- [Development & Release Guide](./docs/dev/development.md) · [Unified Roadmap](./docs/dev/roadmap.md) · [Bug Tracker](./docs/dev/bug-tracker.md)
- [AI Host Skill (`AGENT_SKILL.md`)](./docs/integrations/AGENT_SKILL.md)

## Acknowledgements & Open-Source References

| Project | Author / Organization | License | Inspired / Referenced Capabilities in KestrelDock |
| :--- | :--- | :--- | :--- |
| **[cursor/plugins — `pstack`](https://github.com/cursor/plugins/tree/main/pstack)** | Lauren Tan (`@poteto`) / Cursor | MIT | Blinded & cross-vendor Arena judging, Pick+Graft synthesis, evidence-proven adversarial review (`interrogate`), append-only Decision Trail with event-log auditing, writer/verifier separation & gate-relaxation countersigning, project-level Verification Harness & Feature Map, global reasoning budget presets, prompt anti-bloat hygiene auditing, and TLA+ formal specifications for critical concurrent state machines (P48). |
