# KestrelDock Documentation Index / 文档总索引

[English](#english) | [中文](#中文)

---

## English

KestrelDock (`kdk` / `kestreldock`) documentation is organized by audience so users, operators, and developers can jump straight to what they need.

### 1. User & Operator Guides (`docs/user/`)

| Document | Description |
| --- | --- |
| [Getting Started](./user/getting-started.md) ([中文](./user/getting-started.zh-CN.md)) | Install KestrelDock, verify local health, and connect your first MCP client. |
| [Web Dashboard Guide](./user/dashboard-guide.md) ([中文](./user/dashboard-guide.zh-CN.md)) | Use the Control Plane UI: Sessions, Role/Agent Studio, Workflow Studio, Node Ops, Models, Workers, and Release Updater. |
| [Models & External Workers](./user/models-and-workers.md) ([中文](./user/models-and-workers.zh-CN.md)) | Configure local/cloud multi-key model pools, external CLI/ACP agents, inference modes, and 3-tier `Node/Tool/Worker` readiness. |
| [Roles & Workflows](./user/roles-and-workflows.md) ([中文](./user/roles-and-workflows.zh-CN.md)) | Use built-in domain roles, custom role overlays, Writer worktree approval, DAG workflows, `.kdkwf` bundles, and tool sync. |
| [Multi-Node Federation](./user/multi-node-federation.md) ([中文](./user/multi-node-federation.zh-CN.md)) | Connect macOS, Linux, and Windows compute nodes over Tailscale/LAN. |
| [Cloudflare & Tailscale Hub](./user/cloudflare-tailscale-hub.md) | Expose a single public Hub via Cloudflare Tunnel while keeping compute nodes private on Tailscale (Chinese). |
| [Upgrade & Release Management](./user/upgrade-management.md) ([中文](./user/upgrade-management.zh-CN.md)) | Authoritative release upgrade guide: preflight, canary rollout, Hub cache, offline bootstrap, verification, and Watchdog recovery. |
| [CLI Reference](./user/cli-reference.md) ([中文](./user/cli-reference.zh-CN.md)) | Full `kdk` / `kestreldock` command groups and examples. |
| [Configuration Reference](./user/configuration.md) ([中文](./user/configuration.zh-CN.md)) | Directory layout, environment variables, credentials, and workspace boundaries. |
| [Troubleshooting](./user/troubleshooting.md) ([中文](./user/troubleshooting.zh-CN.md)) | Symptom-based diagnosis for 3-tier health, sandboxes, rate limits, Worker modes, federation, and upgrades. |

### 2. Engineering & Architecture Design (`docs/dev/`)

| Document | Description |
| --- | --- |
| [Engineering Module & Bug-Hunting Index](./dev/README.md) | Master map linking every feature area and bug symptom to its design doc and exact source files. |
| [System Architecture](./dev/architecture.md) | Authoritative `v0.9.6` architecture: Core/Backends/Pro boundaries, editions, 4 pluggable layers, and security invariants. |
| [Dispatcher, Policy, MCP & Gateway](./dev/dispatcher-and-security.md) | Admission control, role layers, scheduler, frozen prefix, MCP server/tool groups, OAuth 2.1 gateway, SQLite state & recovery. |
| [Workers, Model Routing & Layered Readiness](./dev/worker-routing-and-readiness.md) | Multi-key `ResilientBackendRouter`, `ModelProber`, loopback proxy, CLI/ACP adapters, inference modes, P27 routing/degradation, and P29 3-tier readiness. |
| [Agent Runtime & Registry](./dev/agent-runtime-and-registry.md) | Versioned Agent Registry V2, capability profiles, P14 TaskContract, budgets, delegation guard, verification, and quality metrics. |
| [Workflow Platform & Bundles](./dev/workflow-platform-design.md) | P11.4 ephemeral DAG convergence, P15 versioned workflow engine, quality gates, P21 `.kdkwf` bundles, and P24 adaptive placement & tool sync. |
| [Federation & Fleet Deployment](./dev/federation-and-deployment.md) | Star-topology federation, capability matching, P13.8/P26 `DeploymentCore`, `active-release.json` Watchdog, and signed Hub release cache. |
| [Sandboxes & Cross-Platform Providers](./dev/sandboxes-and-platforms.md) | macOS Seatbelt, Linux unprivileged `bwrap` + inference broker, Windows `windows_restricted` Job Objects, Docker fail-closed, and path hardening. |
| [Observability, Assets, Lifecycle & Web UI](./dev/observability-assets-and-lifecycle.md) | Tracing, metrics, incidents, guarded ops runbooks, Run Data Assets, retention/backup, and modular Dashboard v2 architecture. |
| [Development & Release Guide](./dev/development.md) ([中文](./dev/development.zh-CN.md)) | Local build, test suites, security gates, and maintainer release flow. |
| [Unified Development Roadmap](./dev/roadmap.md) | Complete milestone history and remaining open-work inventory. |
| [Low-level Deploy Scripts](../scripts/deploy/README.md) | Artifact build, verify, and install script reference. |

### 3. External AI Host Integration (`docs/integrations/`)

| Document | Description |
| --- | --- |
| [AGENT_SKILL.md](./integrations/AGENT_SKILL.md) | Orchestration skill mounted by external primary agents (Claude, Gemini, Antigravity, Cursor, Codex). |

### 4. Historical Archive (`docs/archive/`)

Point-in-time historical records kept for traceability; not active operator guides.

- [PHASE0_BASELINE.md](./archive/PHASE0_BASELINE.md) — Phase 0 calibration baseline
- [RELEASE_NOTES_v0.5.0.md](./archive/RELEASE_NOTES_v0.5.0.md) · [RELEASE_NOTES_v0.4.0.md](./archive/RELEASE_NOTES_v0.4.0.md) — Early release notes
- [superpowers/](./archive/superpowers/) — Historical point-in-time specs and execution plans

---

## 中文

KestrelDock（`kdk` / `kestreldock`）文档按**受众与用途**分为四层，方便终端用户快速上手、运维人员排障升级、开发者按模块快速定位设计原理与修复 Bug。

### 一、真实用户与运维手册（`docs/user/`）

| 文档 | 说明 |
| --- | --- |
| [快速开始](./user/getting-started.zh-CN.md)（[EN](./user/getting-started.md)） | 安装 CLI、首次运行体检、接入本地 MCP 客户端。 |
| [Web Dashboard 使用指南](./user/dashboard-guide.zh-CN.md)（[EN](./user/dashboard-guide.md)） | 控制平面界面全览：会话中心、角色/Agent 工作室、工作流工作室、节点巡检、模型与 Worker 配置、在线升级。 |
| [模型后端与外部 Worker 指南](./user/models-and-workers.zh-CN.md)（[EN](./user/models-and-workers.md)） | 配置本地/云端多 Key 模型池、挂载外部 CLI/ACP 工具、推理模式选择与三层健康（`Node/Tool/Worker Ready`）。 |
| [角色与工作流实战手册](./user/roles-and-workflows.zh-CN.md)（[EN](./user/roles-and-workflows.md)） | 7 组 18 个内置角色选型、自定义角色覆盖、Writer 审批流、DAG 编排、`.kdkwf` 分享包与工具同步。 |
| [多节点联邦部署](./user/multi-node-federation.zh-CN.md)（[EN](./user/multi-node-federation.md)） | 跨 macOS / Linux / Windows 节点组网、注册、路由与安全边界。 |
| [Cloudflare + Tailscale 公网 Hub 部署](./user/cloudflare-tailscale-hub.md) | 单公网入口（Cloudflare Tunnel）+ 私有算力内网（Tailscale）完整实战部署。 |
| [系统升级与发布管理](./user/upgrade-management.zh-CN.md)（[EN](./user/upgrade-management.md)） | 升级权威手册：升级前检查、金丝雀滚动、Hub 缓存内网分发、离线引导与 Watchdog 自愈回滚。 |
| [CLI 命令参考](./user/cli-reference.zh-CN.md)（[EN](./user/cli-reference.md)） | `kdk` / `kestreldock` 完整命令分组与常用操作。 |
| [配置说明](./user/configuration.zh-CN.md)（[EN](./user/configuration.md)） | 目录结构、环境变量、密钥管理与工作区边界。 |
| [故障排查手册](./user/troubleshooting.zh-CN.md)（[EN](./user/troubleshooting.md)） | 按现象索引排障：三层健康告警、沙箱报错、429/鉴权失败、推理模式冲突、升级回滚与联邦连通性。 |

### 二、研发设计与架构文档（`docs/dev/`）

| 文档 | 说明 |
| --- | --- |
| [研发模块设计总索引 & Bug 定位表](./dev/README.md) | **修 Bug 入口**：按症状/模块秒查对应设计文档与核心源码文件（覆盖全部 135 个 `.ts` 文件）。 |
| [系统架构总览](./dev/architecture.md) | 对齐 `v0.9.6` 的现行架构：Core/Backends/Pro 边界、多版型、四层抽象与核心安全不变量。 |
| [调度核心、安全策略、MCP 与网关](./dev/dispatcher-and-security.md) | Dispatcher 准入与状态机、Role/Policy 边界、调度器、冻结前缀、MCP 分组、OAuth 2.1 网关与 SQLite 持久化。 |
| [Worker、模型路由与三层就绪体系](./dev/worker-routing-and-readiness.md) | 多 Key 路由、Nonce 推理探活、环回代理、CLI/ACP 执行、推理模式、P27 能力路由/显式降级与 P29 三层健康。 |
| [Agent 运行时与注册表设计](./dev/agent-runtime-and-registry.md) | Agent Registry V2、能力画像、P14 TaskContract、预算/检查点、受限委派、结果校验与质量指标。 |
| [工作流平台与便携包设计](./dev/workflow-platform-design.md) | P11.4 临时 DAG 收敛、P15 版本化工作流引擎、质量门禁、P21 `.kdkwf` 沙箱导入与 P24 异构调度/工具协同。 |
| [节点联邦与集群托管升级设计](./dev/federation-and-deployment.md) | 星型联邦鉴权、能力匹配、P13.8/P26 `DeploymentCore`、`active-release.json` Watchdog 与签名 Hub 缓存分发。 |
| [跨平台沙箱与 OS 抽象设计](./dev/sandboxes-and-platforms.md) | macOS Seatbelt、Linux 非特权 `bwrap` + 推理代理、Windows Job Object、Docker fail-closed 与路径/软链防逃逸。 |
| [可观测性、数据资产、生命周期与 Web UI](./dev/observability-assets-and-lifecycle.md) | 链路追踪、统一指标、事件告警与受控运维、数据资产、保留隔离/备份与零构建 Dashboard 架构。 |
| [本地开发与发布指南](./dev/development.zh-CN.md)（[EN](./dev/development.md)） | 开发构建、全量与安全回归门禁、`ship` / `release` 发版流程。 |
| [统一研发路线图](./dev/roadmap.md) | 完整阶段演进记录与待开发项清单。 |
| [底层部署工件脚本说明](../scripts/deploy/README.md) | 工件构建、校验与底层安装辅助脚本参考。 |

### 三、外部 AI 宿主集成（`docs/integrations/`）

| 文档 | 说明 |
| --- | --- |
| [AGENT_SKILL.md](./integrations/AGENT_SKILL.md) | 供 Claude / Gemini / Antigravity / Cursor 等主 Agent 挂载的 KestrelDock 编排 Skill。 |

### 四、历史归档（`docs/archive/`）

以下文件记录历史版本或单次开发过程，不再作为当前使用手册或现行设计参考：
- [PHASE0_BASELINE.md](./archive/PHASE0_BASELINE.md) — Phase 0 校准基线
- [RELEASE_NOTES_v0.5.0.md](./archive/RELEASE_NOTES_v0.5.0.md) · [RELEASE_NOTES_v0.4.0.md](./archive/RELEASE_NOTES_v0.4.0.md) — 早期历史发布说明
- [superpowers/](./archive/superpowers/) — 各期临时设计草案与执行计划归档
