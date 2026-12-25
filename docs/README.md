# KestrelDock Documentation Index / 文档索引

[English](#english) | [中文](#中文)

---

## English

KestrelDock is a Cloud-Steered, Local-Docked & Federated Multi-Agent Control Plane (MCP Dispatcher).
Package: `kestreldock` · Binaries: `kdk` / `kestreldock` · Current version: [`package.json`](../package.json) · Runtime dependencies: 5.

### Getting Started

| Document | Description |
| --- | --- |
| [GETTING_STARTED.md](GETTING_STARTED.md) | Install the CLI, connect an MCP client, and run the Hub. |
| [GETTING_STARTED.zh-CN.md](GETTING_STARTED.zh-CN.md) | 快速开始（中文）：安装 CLI、接入 MCP 客户端、运行 Hub。 |
| [scripts/install.sh](../scripts/install.sh) | Linux/macOS managed installer with Node 22+ and SHA-256 checks. |
| [scripts/install.ps1](../scripts/install.ps1) | Windows managed installer with Node 22+ and SHA-256 checks. |

### CLI and Configuration

| Document | Description |
| --- | --- |
| [CLI_REFERENCE.md](CLI_REFERENCE.md) | CLI command groups and common workflows. |
| [CLI_REFERENCE.zh-CN.md](CLI_REFERENCE.zh-CN.md) | CLI 命令参考（中文）。 |
| [CONFIGURATION.md](CONFIGURATION.md) | Paths, environment variables, credentials, and runtime policy. |
| [CONFIGURATION.zh-CN.md](CONFIGURATION.zh-CN.md) | 配置说明（中文）。 |

### Federation and Upgrade Operations

| Document | Description |
| --- | --- |
| [UPGRADE_MANAGEMENT.md](UPGRADE_MANAGEMENT.md) | Authoritative Release upgrade guide: preflight, canary rollout, Hub cache, offline bootstrap, verification, and recovery. |
| [UPGRADE_MANAGEMENT.zh-CN.md](UPGRADE_MANAGEMENT.zh-CN.md) | 系统升级与发布管理（中文）：升级前检查、滚动发布、Hub 缓存、离线引导、验证与恢复。 |
| [MULTI_NODE_FEDERATION.md](MULTI_NODE_FEDERATION.md) | Hub/compute-node topology, federation, routing, and networking. |
| [MULTI_NODE_FEDERATION.zh-CN.md](MULTI_NODE_FEDERATION.zh-CN.md) | 多节点联邦（中文）。 |
| [CLOUDFLARE_TAILSCALE_HUB.md](CLOUDFLARE_TAILSCALE_HUB.md) | Cloudflare Tunnel and Tailscale listener deployment. |
| [scripts/deploy/README.md](../scripts/deploy/README.md) | Low-level artifact build, verification, and installation helpers. |

### Architecture, Agents, and Data

| Document | Description |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Dispatcher, gateway, editions, agents, and task lifecycle. |
| [AGENT_SKILL.md](AGENT_SKILL.md) | Agent skill definition and usage. |
| [AGENT_REGISTRY.md](AGENT_REGISTRY.md) | Versioned Agent identities, Roles, and capabilities. |
| [AGENT_WORKFLOWS.md](AGENT_WORKFLOWS.md) | Agent DAG workflows and portable `.kdkwf` bundles. |
| [AGENT_QUALITY_METRICS.md](AGENT_QUALITY_METRICS.md) | Agent quality metrics and cohort evaluation. |
| [DATA_ASSETS.md](DATA_ASSETS.md) | Run Data Asset index, verification, and deduplication. |
| [LIFECYCLE.md](LIFECYCLE.md) | Retention, quarantine, recovery, and lifecycle policy. |

### Development

| Document | Description |
| --- | --- |
| [DEVELOPMENT.md](DEVELOPMENT.md) | Build, test, security gates, and maintainer Release publication. |
| [DEVELOPMENT.zh-CN.md](DEVELOPMENT.zh-CN.md) | 本地开发与发布流程（中文）。 |
| [KDK_DEVELOPMENT_ROADMAP.md](KDK_DEVELOPMENT_ROADMAP.md) | Unified development roadmap and current remaining-work inventory (P0–P31). |

### Historical records

These documents record a specific Release or design point. They are not current operator runbooks.

| Document | Description |
| --- | --- |
| [PHASE0_BASELINE.md](PHASE0_BASELINE.md) | Phase 0 calibration and baseline measurements. |
| [RELEASE_NOTES_v0.5.0.md](RELEASE_NOTES_v0.5.0.md) | Historical v0.5.0 Release notes. |
| [RELEASE_NOTES_v0.4.0.md](RELEASE_NOTES_v0.4.0.md) | Historical v0.4.0 Release notes. |
| [Design and plan archive](./superpowers/) | Historical implementation designs and execution plans. |

---

## 中文

KestrelDock 是一个 Cloud-Steered、Local-Docked 的跨节点多 Agent 控制平面（MCP Dispatcher）。
包名：`kestreldock` · 二进制：`kdk` / `kestreldock` · 当前版本：[`package.json`](../package.json) · 运行时依赖：5 个。

### 快速开始

| 文档 | 说明 |
| --- | --- |
| [GETTING_STARTED.zh-CN.md](GETTING_STARTED.zh-CN.md) | 安装 CLI、接入 MCP 客户端、运行 Hub。 |
| [GETTING_STARTED.md](GETTING_STARTED.md) | Getting Started in English. |
| [scripts/install.sh](../scripts/install.sh) | Linux/macOS 托管安装器，支持 Node 22+ 与 SHA-256 校验。 |
| [scripts/install.ps1](../scripts/install.ps1) | Windows 托管安装器，支持 Node 22+ 与 SHA-256 校验。 |

### CLI 与配置

| 文档 | 说明 |
| --- | --- |
| [CLI_REFERENCE.zh-CN.md](CLI_REFERENCE.zh-CN.md) | `kdk` / `kestreldock` CLI 命令参考。 |
| [CLI_REFERENCE.md](CLI_REFERENCE.md) | CLI reference in English. |
| [CONFIGURATION.zh-CN.md](CONFIGURATION.zh-CN.md) | 配置路径、环境变量、凭据和运行策略。 |
| [CONFIGURATION.md](CONFIGURATION.md) | Configuration reference in English. |

### 联邦与升级运维

| 文档 | 说明 |
| --- | --- |
| [UPGRADE_MANAGEMENT.zh-CN.md](UPGRADE_MANAGEMENT.zh-CN.md) | 系统升级权威指南：升级前检查、canary、Hub 缓存、离线引导、验证与恢复。 |
| [UPGRADE_MANAGEMENT.md](UPGRADE_MANAGEMENT.md) | Upgrade and Release Management in English. |
| [MULTI_NODE_FEDERATION.zh-CN.md](MULTI_NODE_FEDERATION.zh-CN.md) | Hub/算力节点拓扑、联邦路由与网络配置。 |
| [MULTI_NODE_FEDERATION.md](MULTI_NODE_FEDERATION.md) | Multi-node federation in English. |
| [CLOUDFLARE_TAILSCALE_HUB.md](CLOUDFLARE_TAILSCALE_HUB.md) | Cloudflare Tunnel 与 Tailscale 监听部署。 |
| [scripts/deploy/README.md](../scripts/deploy/README.md) | 底层工件构建、校验与安装辅助脚本。 |

### 架构、Agent 与数据

| 文档 | 说明 |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Dispatcher、网关、版型、Agent 和任务生命周期。 |
| [AGENT_SKILL.md](AGENT_SKILL.md) | Agent 技能定义与使用。 |
| [AGENT_REGISTRY.md](AGENT_REGISTRY.md) | 版本化 Agent 身份、角色与能力。 |
| [AGENT_WORKFLOWS.md](AGENT_WORKFLOWS.md) | Agent DAG 工作流与 `.kdkwf` 便携包。 |
| [AGENT_QUALITY_METRICS.md](AGENT_QUALITY_METRICS.md) | Agent 质量指标与分组评估。 |
| [DATA_ASSETS.md](DATA_ASSETS.md) | Run 数据资产索引、校验与去重。 |
| [LIFECYCLE.md](LIFECYCLE.md) | 保留策略、隔离区、恢复与生命周期。 |

### 开发

| 文档 | 说明 |
| --- | --- |
| [DEVELOPMENT.zh-CN.md](DEVELOPMENT.zh-CN.md) | 构建、测试、安全门禁与维护者 Release 发布。 |
| [DEVELOPMENT.md](DEVELOPMENT.md) | Development guide in English. |
| [KDK_DEVELOPMENT_ROADMAP.md](KDK_DEVELOPMENT_ROADMAP.md) | 统一研发路线图与当前待开发清单（P0–P31）。 |

### 历史资料

以下文档记录特定版本或设计时点，不作为当前运维手册使用。

| 文档 | 说明 |
| --- | --- |
| [PHASE0_BASELINE.md](PHASE0_BASELINE.md) | Phase 0 校准与基线测量。 |
| [RELEASE_NOTES_v0.5.0.md](RELEASE_NOTES_v0.5.0.md) | v0.5.0 历史发布说明。 |
| [RELEASE_NOTES_v0.4.0.md](RELEASE_NOTES_v0.4.0.md) | v0.4.0 历史发布说明。 |
| [设计与计划归档](./superpowers/) | 历史实现设计与执行计划。 |
