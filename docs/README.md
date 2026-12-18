# KestrelDock Documentation Index / 文档索引

[English](#english) | [中文](#中文)

---

## English

KestrelDock is a Cloud-Steered, Local-Docked Multi-Agent Control Plane (MCP Dispatcher).
Package: `kestreldock` · Binaries: `kdk` / `kestreldock` · Version: `0.4.7` · Runtime dependencies: 5.

### Getting Started

| Document | Description |
| --- | --- |
| [GETTING_STARTED.md](GETTING_STARTED.md) | Quick start (English): install the CLI, connect an MCP client, run the hub. |
| [GETTING_STARTED.zh-CN.md](GETTING_STARTED.zh-CN.md) | 快速开始（中文）：安装 CLI、接入 MCP 客户端、运行 Hub。 |

### CLI

| Document | Description |
| --- | --- |
| [CLI_REFERENCE.md](CLI_REFERENCE.md) | Full CLI command reference for `kdk` / `kestreldock`. |
| [CLI_REFERENCE.zh-CN.md](CLI_REFERENCE.zh-CN.md) | CLI 命令参考（中文）。 |

### Config

| Document | Description |
| --- | --- |
| [CONFIGURATION.md](CONFIGURATION.md) | Configuration file layout, options, and gateway master credential / OAuth 2.1 / pairing code / Client ID & Secret authentication overview. |
| [CONFIGURATION.zh-CN.md](CONFIGURATION.zh-CN.md) | 配置说明（中文）。 |

### Federation

| Document | Description |
| --- | --- |
| [MULTI_NODE_FEDERATION.md](MULTI_NODE_FEDERATION.md) | Multi-node federation concepts and setup. |
| [MULTI_NODE_FEDERATION.zh-CN.md](MULTI_NODE_FEDERATION.zh-CN.md) | 多节点联邦（中文）。 |
| [CLOUDFLARE_TAILSCALE_HUB.md](CLOUDFLARE_TAILSCALE_HUB.md) | Cloudflare Tunnel / Tailscale hub deployment and networking. |

### Development

| Document | Description |
| --- | --- |
| [DEVELOPMENT.md](DEVELOPMENT.md) | Local development workflow: build, test, lint, release scripts. |
| [DEVELOPMENT.zh-CN.md](DEVELOPMENT.zh-CN.md) | 本地开发流程（中文）。 |
| [KDK_DEVELOPMENT_ROADMAP.md](KDK_DEVELOPMENT_ROADMAP.md) | Canonical unified development roadmap: security, observability, Agent, Workflow and heterogeneous-node execution. |
| [LIFECYCLE.md](LIFECYCLE.md) | Project lifecycle and stage definitions. |
| [PHASE0_BASELINE.md](PHASE0_BASELINE.md) | Phase 0 baseline measurements. |

### Architecture

| Document | Description |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | System architecture: dispatcher, gateway, agents, data flow. |

### Agents

| Document | Description |
| --- | --- |
| [AGENT_SKILL.md](AGENT_SKILL.md) | Agent skill definition and usage. |
| [AGENT_REGISTRY.md](AGENT_REGISTRY.md) | Agent registry: roles and capabilities. |
| [AGENT_WORKFLOWS.md](AGENT_WORKFLOWS.md) | Agent workflow orchestration. |
| [AGENT_QUALITY_METRICS.md](AGENT_QUALITY_METRICS.md) | Agent quality metrics and evaluation. |

### Data & Operations

| Document | Description |
| --- | --- |
| [DATA_ASSETS.md](DATA_ASSETS.md) | Data assets: schemas, roles, and shipped assets. |

### Release

| Document | Description |
| --- | --- |
| [RELEASE_NOTES_v0.4.0.md](RELEASE_NOTES_v0.4.0.md) | Release notes for v0.4.0. |

---

## 中文

KestrelDock 是一个 Cloud-Steered、Local-Docked 的多 Agent 控制平面（MCP Dispatcher）。
包名：`kestreldock` · 二进制：`kdk` / `kestreldock` · 版本：`0.4.7` · 运行时依赖：5 个。

### Getting Started（快速开始）

| 文档 | 说明 |
| --- | --- |
| [GETTING_STARTED.zh-CN.md](GETTING_STARTED.zh-CN.md) | 快速开始（中文）：安装 CLI、接入 MCP 客户端、运行 Hub。 |
| [GETTING_STARTED.md](GETTING_STARTED.md) | Quick start (English): install the CLI, connect an MCP client, run the hub. |

### CLI（命令行）

| 文档 | 说明 |
| --- | --- |
| [CLI_REFERENCE.zh-CN.md](CLI_REFERENCE.zh-CN.md) | `kdk` / `kestreldock` CLI 命令参考（中文）。 |
| [CLI_REFERENCE.md](CLI_REFERENCE.md) | Full CLI command reference for `kdk` / `kestreldock`. |

### Config（配置）

| 文档 | 说明 |
| --- | --- |
| [CONFIGURATION.zh-CN.md](CONFIGURATION.zh-CN.md) | 配置文件结构、选项，以及 gateway master credential / OAuth 2.1 / pairing code / Client ID & Secret 认证概览（中文）。 |
| [CONFIGURATION.md](CONFIGURATION.md) | Configuration file layout, options, and authentication overview. |

### Federation（联邦）

| 文档 | 说明 |
| --- | --- |
| [MULTI_NODE_FEDERATION.zh-CN.md](MULTI_NODE_FEDERATION.zh-CN.md) | 多节点联邦概念与搭建（中文）。 |
| [MULTI_NODE_FEDERATION.md](MULTI_NODE_FEDERATION.md) | Multi-node federation concepts and setup. |
| [CLOUDFLARE_TAILSCALE_HUB.md](CLOUDFLARE_TAILSCALE_HUB.md) | Cloudflare Tunnel / Tailscale Hub 部署与网络。 |

### Development（开发）

| 文档 | 说明 |
| --- | --- |
| [DEVELOPMENT.zh-CN.md](DEVELOPMENT.zh-CN.md) | 本地开发流程：构建、测试、发布脚本（中文）。 |
| [DEVELOPMENT.md](DEVELOPMENT.md) | Local development workflow: build, test, lint, release scripts. |
| [KDK_DEVELOPMENT_ROADMAP.md](KDK_DEVELOPMENT_ROADMAP.md) | 统一研发计划：安全、可观测性、Agent、Workflow 与异构算力节点执行。 |
| [LIFECYCLE.md](LIFECYCLE.md) | 项目生命周期与阶段定义。 |
| [PHASE0_BASELINE.md](PHASE0_BASELINE.md) | Phase 0 基线测量。 |

### Architecture（架构）

| 文档 | 说明 |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 系统架构：dispatcher、gateway、agents、数据流。 |

### Agents（智能体）

| 文档 | 说明 |
| --- | --- |
| [AGENT_SKILL.md](AGENT_SKILL.md) | Agent 技能定义与使用。 |
| [AGENT_REGISTRY.md](AGENT_REGISTRY.md) | Agent 注册表：角色与能力。 |
| [AGENT_WORKFLOWS.md](AGENT_WORKFLOWS.md) | Agent 工作流编排。 |
| [AGENT_QUALITY_METRICS.md](AGENT_QUALITY_METRICS.md) | Agent 质量指标与评估。 |

### Data & Operations（数据与运维）

| 文档 | 说明 |
| --- | --- |
| [DATA_ASSETS.md](DATA_ASSETS.md) | 数据资产：schemas、roles 与随包资产。 |

### Release（发布）

| 文档 | 说明 |
| --- | --- |
| [RELEASE_NOTES_v0.4.0.md](RELEASE_NOTES_v0.4.0.md) | v0.4.0 发布说明。 |
