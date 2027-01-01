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
| **Built-in Roles, Shared Skills & Agent Studio** | 7 built-in domain groups (**19** roles across `coding`, `copywriting`, `data-analysis`, `general`, `office`, `ops`, `video`) + standardized reusable skills (`roles/_skills/`) + local overlays in `~/.kestreldock/roles/`. Customize persistent Agents with dedicated Soul prompts, extra skills, Agent-level MCP bindings with call budgets, persistent memory (`episodic`/`semantic`/`procedural`), and allowlisted workflow triggers. |
| **Multi-Agent Teams, Compete & Resident Schedules** | Orchestrate multi-agent collaboration (`sequential`, `parallel`, `debate`, and `compete` modes) backed by a cross-node shared **Blackboard** with Hub CAS merge, or schedule resident recurring/cron/one-shot agent runs (`AgentScheduleService`). |
| **General + Domain Specialist In-Thread Collaboration** | Users chat with `general-assistant` for everyday tasks (reasoning, web search, office docs, subagent delegation). When asked KDK ops questions or `ops.*` workflows, `general-assistant` calls the narrow `consult_ops_assistant` tool to invoke the Ops Specialist (`ops-assistant`) **inside the same chat thread and session**: `ops-assistant` uses its own read-only `ops_*` tools, `ops_assistant` memory, and six built-in ops workflows (including zero-model approval-gated `ops.host-change` for OS/service config changes), then replies in its own assistant bubble — no new thread, no domain tools leaked into the general assistant. |
| **Model Pools & External CLI/ACP Workers** | Connect local runtimes (`oMLX`, `vLLM`, `llama.cpp`, `Ollama`) and cloud APIs (NVIDIA NIM, Groq, OpenAI-compatible) with multi-key rotation, fallback chains, and quota-safe inference verification. Plug in external CLI/ACP agents (Claude Code, Codex, Kimi, Hermes, Gemini CLI) with explicit inference modes and circuit breaking. |
| **Workflow Studio, 3-Gate Approvals & Fleet Resilience** | Author versioned multi-stage DAG workflows (including native `team` stages, quality gates, and human approvals with rich `approvalContext` push + `redo_stages` / `input_overrides`), hardware/wave-aware placement & low-spec VPS concurrency pacing, sanitized `.kdkwf` bundle sharing, and Hub↔node custom tool sync (`sync-tools` / `pull-tool`). |
| **Chat-Scoped Workflows & Graded Session Cleanup** | Each chat thread binds 1:1 to a `cht_` execution session. Workflows launched in a chat (via Agent `invoke_workflow` or the composer Workflow tab) belong to that thread/session; standalone runs create a dedicated `wfs_` session first. Session deletion cascades to `workflow_runs`, tasks, and events (files move to recoverable quarantine); active or approval-pending workflows block deletion with `session_has_blockers`. Chat deletion offers 3 modes (chat only / cleanup keeping audit / permanent, confirm-only dialog). |
| **Web Dashboard Control Plane** | Compile-time Vite + Preact + TypeScript static bilingual bundle (`dist/web/`, served by `kdk web` at `http://127.0.0.1:8787`, zero runtime build tooling on nodes) with 6 workspaces: **Conversation** (rich Markdown, live tool/specialist progress, self-polling inline workflow cards & live drawer, inline approvals, sidebar `⋯` thread menu), **Work & Tasks** (paginated task/session tables, two-mode session cleanup, project tabs), **Workflows** (workflow tabs, visual DAG Studio, runs, templates/bundles, fleet sync), **Agents & Teams** (daily assistant / subagent / role blueprint layers), **Models & Settings** (backends/key pools, external workers, MCP), and **Nodes & Ops** (3-tier health matrix, node CRUD, Gateway/OAuth, upgrades, incidents, metrics/storage). Lists default to 10 rows per page; legacy v2 is retired (`/legacy` redirects 302 to `/`). |
| **Multi-Node Federation, Zero-Model Remote Ops & Safe Fleet Upgrades** | Federate macOS, Linux, and Windows machines over Tailscale/LAN with dynamic MCP `initialize.instructions`, zero-model `run_node_shell` (`agent` + Hub-owned `ops_ssh` key allowlist, hard-blocking plaintext `sudo -S` passwords and working on `backends_ok=false` model-less nodes), `bootstrap_vps_node` (zero-to-one Tailscale + KDK + `ops_ssh` VPS onboarding via SSH key or one-time password), concurrent `dispatch_batch` fan-out, signed artifact streaming, **Hub Release Cache + per-node signed intranet URLs**, and Watchdog self-healing rollback. |
| **Cross-Platform Sandboxing & Safety** | Native OS isolation across macOS (Seatbelt), Linux (unprivileged `bwrap` + inference broker), Windows (`windows_restricted` Win32 Job Objects), and fail-closed Docker. Writer changes always run in isolated Git worktrees requiring human review and approval; multi-tenant SQLite & memory boundaries are strictly enforced. |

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

### For Users & Operators ([`docs/user/`](./docs/README.md#1-user--operator-guides-docsuser))
- [Getting Started](./docs/user/getting-started.md) — installation, first run, and MCP client setup
- [Web Dashboard Guide](./docs/user/dashboard-guide.md) — All six v3 workspaces (Conversation, Work & Tasks, Workflows, Agents & Teams, Models & Settings, Nodes & Ops)
- [Models & External Workers](./docs/user/models-and-workers.md) — multi-key model pools, CLI/ACP workers, inference modes, and 3-tier health
- [Roles & Workflows](./docs/user/roles-and-workflows.md) — 7 groups / 19 built-in roles, general↔ops specialist collaboration, shared skills, teams, Writer approval flow, and DAG workflows
- [Multi-Node Federation](./docs/user/multi-node-federation.md) — Hub/node setup, Tailscale, and [Cloudflare/Tailscale Hub Guide](./docs/user/cloudflare-tailscale-hub.md)
- [Upgrade & Release Management](./docs/user/upgrade-management.md) — canary rollout, Hub cache, offline bootstrap, and Watchdog rollback
- [CLI Reference](./docs/user/cli-reference.md) · [Configuration](./docs/user/configuration.md) · [Troubleshooting](./docs/user/troubleshooting.md)

### For Developers & Maintainers ([`docs/dev/`](./docs/dev/README.md))
- [Engineering Design Index](./docs/dev/README.md) — module-by-module bug-hunting & source map (aligned with `v0.14.0` module layout)
- [System Architecture](./docs/dev/architecture.md) — layered architecture, editions, security boundaries, and task lifecycle
- [Agent Runtime & Collaboration](./docs/dev/agent-runtime-and-registry.md) — domain specialist collaboration pattern, checklist for adding new specialists, and session ownership invariants
- [Development & Release Guide](./docs/dev/development.md) — building, testing, 196-file security gate allowlist, and publishing releases
- [Prompt Engineering Guidelines](./docs/dev/prompt-engineering-guidelines.md) — `SOUL.md` & role/agent prompt design conventions
- [Unified Roadmap](./docs/dev/roadmap.md) · [Bug Tracker](./docs/dev/bug-tracker.md)
- [AI Host Skill (`AGENT_SKILL.md`)](./docs/integrations/AGENT_SKILL.md) — orchestration instructions for primary MCP agents

## Acknowledgements & Open-Source References

KestrelDock stands on the shoulders of the open-source engineering community. Beyond our runtime dependencies (Node.js, Preact, Vite, TypeScript, Zod, and the Model Context Protocol SDK), we explicitly credit the open-source projects whose engineering patterns, verification philosophies, and architectural ideas have inspired or informed KestrelDock's design. Future referenced projects will continue to be tracked in this table:

| Project | Author / Organization | License | Inspired / Referenced Capabilities in KestrelDock |
| :--- | :--- | :--- | :--- |
| **[cursor/plugins — `pstack`](https://github.com/cursor/plugins/tree/main/pstack)** | Lauren Tan (`@poteto`) / Cursor | MIT | Blinded & cross-vendor Arena judging, Pick+Graft synthesis, evidence-proven adversarial review (`interrogate`), append-only Decision Trail with event-log auditing, writer/verifier separation & gate-relaxation countersigning, project-level Verification Harness & Feature Map, global reasoning budget presets, prompt anti-bloat hygiene auditing, and TLA+ formal specifications for critical concurrent state machines (P48). |
| *(Future open-source references)* | — | — | Additional open-source projects referenced during future KestrelDock milestones will be documented here with attribution, license, and concrete design lineage. |
