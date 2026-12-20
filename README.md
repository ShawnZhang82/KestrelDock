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

**KestrelDock (kdk)** is a cross-platform multi-agent control plane and MCP task dispatcher. It connects cloud-based primary agents and local compute resources, allowing an agent to request a task while KestrelDock applies locally configured roles, permissions, workspace boundaries, and execution policies.

Cloud agents are effective planners, but they do not automatically have safe, reliable access to your local files, GPUs, Office documents, development tools, or long-running jobs. Giving a remote agent unrestricted shell access is not a good substitute. KestrelDock provides a controlled execution layer between the planner and the machines that do the work.

The project has two parts:

- **Kestrel** — local or remote workers that execute scoped tasks using configured roles and tools.
- **Dock** — the control plane that manages clients, roles, projects, task dispatch, node federation, credentials, and observability.

## Main Functional Modules

| Module | What it provides |
| --- | --- |
| **Role Packs, Agent Fabric & Workflows** | Grouped roles, skills, tool allowlists, frozen Task Contracts (P14), versioned DAG/multi-stage Workflows (P15), quality gates, and user role overlays maintained separately from source. |
| **Model Backends & Cloud API Keys** | User-level `~/.kestreldock/backends.yaml` (`0600`) with hot-reloaded local/cloud OpenAI-compatible endpoints, opt-in cloud role policy, capability bindings, and a Dashboard Models & API Keys editor. |
| **MCP Connectivity** | Local stdio MCP and native Streamable HTTP gateway with OAuth 2.1, pairing flows, `trust_mode: personal \| team`, and runtime MCP tool-group filtering (`core` / `workflow` / `ops`). |
| **Multi-Node Federation & Hub Control Plane** | Star-topology Hub Dashboard Node Switcher, per-node failover circuit breaker, `kdk fleet status\|verify\|sync`, heterogeneous routing, and authenticated artifact streaming. |
| **Task, Tool & Office Execution** | Dispatch, wait, logs, cancellation, lightweight `tool_runner`, custom local tools, external CLI workers, isolated workspaces, and built-in DOCX/XLSX/PPTX/CSV automation. |
| **Observability, Hygiene & Backup** | SQLite state, tracing, unified metrics, process memory telemetry, incident center, automated sandbox temp-dir hygiene (`kdk hygiene`), and SHA-256 online `VACUUM INTO` backup/restore (`kdk backup`). |

## Trust and Execution Model

- **Local policy remains authoritative.** A primary agent can request work, but role permissions and execution policy are defined by the local KestrelDock installation.
- **Workspace access is bounded.** Configure explicit workspace roots for task execution; sensitive system and credential directories should remain outside those roots.
- **Read-only access is separate.** The gateway provides a restricted read-only MCP endpoint for clients that should not run write workflows.
- **Code changes require review.** Writer tasks work in an isolated Git worktree. Inspect the diff and request review before approving changes into the source workspace.
- **Credentials are treated as operational secrets.** Keep gateway, node, MCP server, and OAuth client credentials out of source control and task prompts.

KestrelDock coordinates execution; it does not make every host equivalent. Model-backed tasks depend on the model runtime and worker capabilities available on the selected machine. Deterministic local tools and metadata operations can still run without a local model backend.

## Install and Use

**Requirements:** Node.js **22.5.0 or newer** and npm.

### 1. Install the CLI

Download the package tarball, **kestreldock-0.5.0.tgz**, from the [v0.5.0 GitHub Release](https://github.com/ShawnZhang82/KestrelDock/releases/tag/v0.5.0) (see [v0.5.0 Release Notes](./docs/RELEASE_NOTES_v0.5.0.md)), then install it from the downloaded local file:

    npm install -g ./kestreldock-0.5.0.tgz

This installs the kdk and kestreldock command-line aliases. The release tarball is distributed through GitHub Releases.

### 2. Check the local installation

    kdk status

This inspects the local dispatcher and reports the current runtime and worker status.

### 3. Connect a local MCP client

    kdk install mcp

This registers KestrelDock as a local stdio MCP server in the supported client configuration. It does not start a network gateway.

Supported client targets include antigravity, gemini, claude, cursor, kimi, and mcp.

### 4. Start the remote gateway when needed

    kdk serve

The default gateway bind is 127.0.0.1:8790. Use the gateway guide before exposing it through HTTPS, Cloudflare Tunnel, Tailscale, or another network edge.

### Install from source

    git clone https://github.com/ShawnZhang82/KestrelDock.git
    cd KestrelDock
    npm install
    npm run build
    npm link

## Documentation

- [Documentation Map](./docs/README.md) — all guides and feature documentation.
- [Getting Started](./docs/GETTING_STARTED.md) — installation, first run, and troubleshooting.
- [CLI Reference](./docs/CLI_REFERENCE.md) — command groups and common workflows.
- [Configuration](./docs/CONFIGURATION.md) — paths, environment variables, and credential handling.
- [Multi-Node Federation](./docs/MULTI_NODE_FEDERATION.md) — Hub, compute nodes, routing, and recovery.
- [Architecture](./docs/ARCHITECTURE.md) — system design and task lifecycle.
- [Agent Workflows](./docs/AGENT_WORKFLOWS.md) — built-in role and workflow patterns.
- [Development](./docs/DEVELOPMENT.md) — development, testing, and maintainer release process.

## Project Scope

KestrelDock is the orchestration and controlled-execution layer around MCP clients, local workers, and compute nodes. It does not provide a universal model backend or guarantee that every task can run on every host. Select nodes based on their actual worker, model, GPU, filesystem, and network capabilities.
