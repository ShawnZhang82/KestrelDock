# KestrelDock Documentation Index / 文档索引

[English](#english) | [中文](#中文)

---

## English

KestrelDock is a Cloud-Steered, Local-Docked & Federated Multi-Agent Control Plane (MCP Dispatcher).
Package: `kestreldock` · Binaries: `kdk` / `kestreldock` · Version: `0.9.1` · Runtime dependencies: 5.

### Getting Started

| Document | Description |
| --- | --- |
| [GETTING_STARTED.md](GETTING_STARTED.md) | Quick start (English): install the CLI, connect an MCP client, run the hub. |
| [GETTING_STARTED.zh-CN.md](GETTING_STARTED.zh-CN.md) | 快速开始（中文）：安装 CLI、接入 MCP 客户端、运行 Hub。 |
| [scripts/install.sh](../scripts/install.sh) | One-line Linux / macOS auto-installer (OS/arch detection, Node 22+, SHA-256 verification). |
| [scripts/install.ps1](../scripts/install.ps1) | One-line Windows PowerShell auto-installer (winget Node 22+, SHA-256 verification). |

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

### Federation & Operations

| Document | Description |
| --- | --- |
| [MULTI_NODE_FEDERATION.md](MULTI_NODE_FEDERATION.md) | Multi-node federation concepts, Hub control plane, and setup. |
| [MULTI_NODE_FEDERATION.zh-CN.md](MULTI_NODE_FEDERATION.zh-CN.md) | 多节点联邦（中文）。 |
| [CLOUDFLARE_TAILSCALE_HUB.md](CLOUDFLARE_TAILSCALE_HUB.md) | Cloudflare Tunnel / Tailscale hub deployment and networking. |
| [NETWORK_OPERATIONS.md](NETWORK_OPERATIONS.md) | Fleet rollout, operational runbooks, proposals, and incident controls. |
| [scripts/deploy/README.md](../scripts/deploy/README.md) | Immutable artifact build, verification, and node-side systemd rollout scripts. |

### Architecture

| Document | Description |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | System architecture: dispatcher, gateway, editions, agents, data flow. |

### Agents & Workflows

| Document | Description |
| --- | --- |
| [AGENT_SKILL.md](AGENT_SKILL.md) | Agent skill definition and usage. |
| [AGENT_REGISTRY.md](AGENT_REGISTRY.md) | Agent registry: versioned identities, roles, and capabilities. |
| [AGENT_WORKFLOWS.md](AGENT_WORKFLOWS.md) | Agent DAG workflows, P15 versioned workflows, and portable `.kdkwf` bundles. |
| [AGENT_QUALITY_METRICS.md](AGENT_QUALITY_METRICS.md) | Agent quality metrics and cohort evaluation. |

### Data & Lifecycle

| Document | Description |
| --- | --- |
| [DATA_ASSETS.md](DATA_ASSETS.md) | Unified Run Data Asset index: schemas, roles, verification, and deduplication. |
| [LIFECYCLE.md](LIFECYCLE.md) | Log & artifact lifecycle, retention policies, quarantine, and recovery. |

### Development & Releases

| Document | Description |
| --- | --- |
| [DEVELOPMENT.md](DEVELOPMENT.md) | Local development workflow: build, test, security gates, and release scripts. |
| [DEVELOPMENT.zh-CN.md](DEVELOPMENT.zh-CN.md) | 本地开发流程（中文）。 |
| [KDK_DEVELOPMENT_ROADMAP.md](KDK_DEVELOPMENT_ROADMAP.md) | Canonical unified development roadmap (P0–P25): security, observability, Agent Fabric, Workflows, Bundles, multi-key model pools, Windows parity, adaptive role-readiness placement, federated tool collaboration, and worker credential governance / ACP execution. |
| [PHASE0_BASELINE.md](PHASE0_BASELINE.md) | Phase 0 calibration & baseline measurements. |
| [RELEASE_NOTES_v0.5.0.md](RELEASE_NOTES_v0.5.0.md) | Release notes for v0.5.0 (Agent Execution Fabric, Workflow Platform, User Backends & Fleet Hub). |
| [RELEASE_NOTES_v0.4.0.md](RELEASE_NOTES_v0.4.0.md) | Release notes for v0.4.0. |

---

## 中文

KestrelDock 是一个 Cloud-Steered、Local-Docked 的跨节点多 Agent 控制平面（MCP Dispatcher）。
包名：`kestreldock` · 二进制：`kdk` / `kestreldock` · 版本：`0.9.1` · 运行时依赖：5 个。

### Getting Started（快速开始）

| 文档 | 说明 |
| --- | --- |
| [GETTING_STARTED.zh-CN.md](GETTING_STARTED.zh-CN.md) | 快速开始（中文）：安装 CLI、接入 MCP 客户端、运行 Hub。 |
| [GETTING_STARTED.md](GETTING_STARTED.md) | Quick start (English): install the CLI, connect an MCP client, run the hub. |
| [scripts/install.sh](../scripts/install.sh) | Linux / macOS 一键自动安装脚本（系统/架构检测、Node 22+、SHA-256 校验）。 |
| [scripts/install.ps1](../scripts/install.ps1) | Windows PowerShell 一键自动安装脚本（winget 自动补齐 Node 22+、SHA-256 校验）。 |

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

### Federation & Operations（联邦与运维）

| 文档 | 说明 |
| --- | --- |
| [MULTI_NODE_FEDERATION.zh-CN.md](MULTI_NODE_FEDERATION.zh-CN.md) | 多节点联邦概念、Hub 控制平面与搭建（中文）。 |
| [MULTI_NODE_FEDERATION.md](MULTI_NODE_FEDERATION.md) | Multi-node federation concepts and setup. |
| [CLOUDFLARE_TAILSCALE_HUB.md](CLOUDFLARE_TAILSCALE_HUB.md) | Cloudflare Tunnel / Tailscale Hub 部署与网络。 |
| [NETWORK_OPERATIONS.md](NETWORK_OPERATIONS.md) | 集群滚动发布、运维手册、变更提案与事件控制。 |
| [scripts/deploy/README.md](../scripts/deploy/README.md) | 不可变制品构建、校验与节点侧 systemd 原子发布脚本说明。 |

### Architecture（架构）

| 文档 | 说明 |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 系统架构：dispatcher、gateway、版型、agents、数据流。 |

### Agents & Workflows（智能体与工作流）

| 文档 | 说明 |
| --- | --- |
| [AGENT_SKILL.md](AGENT_SKILL.md) | Agent 技能定义与使用。 |
| [AGENT_REGISTRY.md](AGENT_REGISTRY.md) | Agent 注册表：版本化身份、角色与能力。 |
| [AGENT_WORKFLOWS.md](AGENT_WORKFLOWS.md) | Agent DAG 工作流、P15 版本化工作流与 `.kdkwf` 便携包。 |
| [AGENT_QUALITY_METRICS.md](AGENT_QUALITY_METRICS.md) | Agent 质量指标与评估。 |

### Data & Lifecycle（数据资产与生命周期）

| 文档 | 说明 |
| --- | --- |
| [DATA_ASSETS.md](DATA_ASSETS.md) | 统一 Run 数据资产索引：schemas、roles、校验与去重。 |
| [LIFECYCLE.md](LIFECYCLE.md) | 日志与工件生命周期、保留策略、隔离区与恢复。 |

### Development & Releases（开发与发布）

| 文档 | 说明 |
| --- | --- |
| [DEVELOPMENT.zh-CN.md](DEVELOPMENT.zh-CN.md) | 本地开发流程：构建、测试、安全门禁与发布脚本（中文）。 |
| [DEVELOPMENT.md](DEVELOPMENT.md) | Local development workflow: build, test, lint, release scripts. |
| [KDK_DEVELOPMENT_ROADMAP.md](KDK_DEVELOPMENT_ROADMAP.md) | 统一研发路线图（P0–P25）：安全、可观测性、Agent 执行层、工作流、便携包、多 Key 模型池、Windows 原生沙箱、自适应角色就绪调度、联邦工具双向协同与 Worker 凭据治理 / ACP 统一执行。 |
| [PHASE0_BASELINE.md](PHASE0_BASELINE.md) | Phase 0 基线测量。 |
| [RELEASE_NOTES_v0.5.0.md](RELEASE_NOTES_v0.5.0.md) | v0.5.0 发布说明（Agent 执行层、工作流平台、用户模型后端与 Hub 集群控制面）。 |
| [RELEASE_NOTES_v0.4.0.md](RELEASE_NOTES_v0.4.0.md) | v0.4.0 发布说明。 |
