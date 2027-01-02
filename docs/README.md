# KestrelDock Documentation Index / 文档总索引

[English](#english) | [中文](#中文)

---

## English

KestrelDock (`kdk` / `kestreldock`) documentation is organized by audience so users, operators, and developers can jump straight to what they need.

### 1. User & Operator Guides (`docs/user/`)

| Document | Description |
| --- | --- |
| [Getting Started](./user/getting-started.md) ([中文](./user/getting-started.zh-CN.md)) | Install KestrelDock, verify local health, and connect your first MCP client. |
| [Web Dashboard Guide](./user/dashboard-guide.md) ([中文](./user/dashboard-guide.zh-CN.md)) | Use the v3 Control Plane UI across its 6 workspaces, including general↔ops in-thread collaboration, live workflow cards/drawer, and 3-mode chat deletion. |
| [Models & External Workers](./user/models-and-workers.md) ([中文](./user/models-and-workers.zh-CN.md)) | Configure local/cloud multi-key model pools, external CLI/ACP agents, inference modes, and 3-tier `Node/Tool/Worker` readiness. |
| [Roles & Workflows](./user/roles-and-workflows.md) ([中文](./user/roles-and-workflows.zh-CN.md)) | 7 role groups / 19 built-in roles, General↔Ops Specialist collaboration, shared skills, custom Agents, teams, Writer approval, and workflow session ownership. |
| [Multi-Node Federation](./user/multi-node-federation.md) ([中文](./user/multi-node-federation.zh-CN.md)) | Connect macOS, Linux, and Windows compute nodes over Tailscale/LAN. |
| [Cloudflare & Tailscale Hub](./user/cloudflare-tailscale-hub.md) | Expose a single public Hub via Cloudflare Tunnel while keeping compute nodes private on Tailscale (Chinese). |
| [Upgrade & Release Management](./user/upgrade-management.md) ([中文](./user/upgrade-management.zh-CN.md)) | Authoritative release upgrade guide: preflight, canary rollout, Hub cache, offline bootstrap, verification, and Watchdog recovery. |
| [CLI Reference](./user/cli-reference.md) ([中文](./user/cli-reference.zh-CN.md)) | Full `kdk` / `kestreldock` command groups and examples. |
| [Configuration Reference](./user/configuration.md) ([中文](./user/configuration.zh-CN.md)) | Directory layout, environment variables, credentials, and workspace boundaries. |
| [Troubleshooting](./user/troubleshooting.md) ([中文](./user/troubleshooting.zh-CN.md)) | Symptom-based diagnosis for 3-tier health, sandboxes, rate limits, Worker modes, federation, and upgrades. |

### 2. Engineering & Architecture Design (`docs/dev/`)

| Document | Description |
| --- | --- |
| [One-Page Architecture Map](./dev/architecture-map.md) | `v0.16.1+` 1-page module map, dependency boundaries, and CI line-count invariants across `dispatcher/` (250 `.ts` files) and `web/src/`. |
| [Engineering Module & Bug-Hunting Index](./dev/README.md) | Master map linking feature areas and bug symptoms to design docs and source files (see `architecture-map.md` for latest `v0.16.1+` module layout). |
| [System Architecture](./dev/architecture.md) | Authoritative system architecture: Core/Backends/Pro/Web boundaries, editions, 4 pluggable layers, session ownership and domain-collaboration security invariants. |
| [Dispatcher, Policy, MCP & Gateway](./dev/dispatcher-and-security.md) | Admission control, decomposed dispatcher services, SQLite repositories, role/skill layers, scheduler, frozen prefix, MCP server/tool groups, OAuth 2.1 gateway & recovery. |
| [Workers, Model Routing & Layered Readiness](./dev/worker-routing-and-readiness.md) | Multi-key `ResilientBackendRouter`, `ModelProber`, loopback proxy, CLI/ACP adapters, inference modes, P27 routing/degradation, and P29 3-tier readiness. |
| [Agent Runtime, Teams, Schedules & Registry](./dev/agent-runtime-and-registry.md) | Agent Registry V2, P14 Execution Fabric, teams/schedules/memory, ops-assistant, General→Domain Specialist in-thread collaboration pattern & checklist for future specialists. |
| [Workflow Platform, Approvals & Fleet Scheduling](./dev/workflow-platform-design.md) | P11.4/P15 DAG engine, 3-gate approvals & `team` stages, P21 `.kdkwf` bundles, P24 adaptive placement/tool sync, and `v0.11.0` hardware/wave spreading & low-spec VPS pacing. |
| [Federation & Fleet Deployment](./dev/federation-and-deployment.md) | Star-topology federation, capability matching, P13.8/P26 `DeploymentCore`, `active-release.json` Watchdog, and signed Hub release cache. |
| [Sandboxes & Cross-Platform Providers](./dev/sandboxes-and-platforms.md) | macOS Seatbelt, Linux unprivileged `bwrap` + inference broker, Windows `windows_restricted` Job Objects, Docker fail-closed, and path hardening. |
| [Observability, Assets, Lifecycle & Web UI](./dev/observability-assets-and-lifecycle.md) | Tracing, metrics, incidents, guarded ops runbooks, Run Data Assets, retention/backup, and Dashboard v3 static serving + modular REST routers (`web/src` Preact frontend). |
| [Prompt Engineering Guidelines](./dev/prompt-engineering-guidelines.md) | Design rules for `roles/*/SOUL.md`, shared skills, and custom Agent prompts (Chinese). |
| [Development & Release Guide](./dev/development.md) ([中文](./dev/development.zh-CN.md)) | Local build, test suites, 265-file security gate allowlist, and maintainer release flow. |
| [Unified Development Roadmap](./dev/roadmap.md) | Concise active roadmap: product direction, normative rules, P0–P60 milestone status summary, and open/deferred inventory (full historical specs/changelog in [archive](./archive/roadmap-history-2026-12.md)). |
| [Bug & Fix Tracker](./dev/bug-tracker.md) | Tracked codebase & live E2E audit findings (`BUG-001`–`BUG-151`) and regression verification log. |
| [Low-level Deploy Scripts](../scripts/deploy/README.md) | Artifact build, verify, and install script reference. |

### 3. External AI Host Integration (`docs/integrations/`)

| Document | Description |
| --- | --- |
| [AGENT_SKILL.md](./integrations/AGENT_SKILL.md) | Orchestration skill mounted by external primary agents (Claude, Gemini, Antigravity, Cursor, Codex). |

### 4. Historical Archive (`docs/archive/`)

Point-in-time historical records kept for traceability; not active operator guides. All completed one-off task plans, migration checklists, and oversized historical changelogs live here (never mixed into `docs/user/` or `docs/dev/`):

- [roadmap-history-2026-12.md](./archive/roadmap-history-2026-12.md) — Full pre-restructure roadmap snapshot (2564 lines: per-item checklists and complete changelog through P45)
- [V3_V2_PARITY_CHECKLIST.md](./archive/V3_V2_PARITY_CHECKLIST.md) — Completed v3↔v2 parity checklist (kept after v2 retirement)
- [PHASE0_BASELINE.md](./archive/PHASE0_BASELINE.md) — Phase 0 calibration baseline
- [RELEASE_NOTES_v0.5.0.md](./archive/RELEASE_NOTES_v0.5.0.md) · [RELEASE_NOTES_v0.4.0.md](./archive/RELEASE_NOTES_v0.4.0.md) — Early release notes
- [superpowers/plans/](./archive/superpowers/plans/) & [superpowers/specs/](./archive/superpowers/specs/) — 45 completed SDD execution plans and design specs (2026-12-23 to 2026-12-28, all shipped in `main`/`v0.14.0`)

---

## 中文

KestrelDock（`kdk` / `kestreldock`）文档按**受众与用途**分为四层，方便终端用户快速上手、运维人员排障升级、开发者按模块快速定位设计原理与修复 Bug。

### 一、真实用户与运维手册（`docs/user/`）

| 文档 | 说明 |
| --- | --- |
| [快速开始](./user/getting-started.zh-CN.md)（[EN](./user/getting-started.md)） | 安装 CLI、首次运行体检、接入本地 MCP 客户端。 |
| [Web Dashboard 使用指南](./user/dashboard-guide.zh-CN.md)（[EN](./user/dashboard-guide.md)） | v3 控制平面全览：六大工作区、通用助手↔运维管家同会话协作、实时工作流卡片/抽屉、实时进度提示、三档对话删除与分页交互。 |
| [模型后端与外部 Worker 指南](./user/models-and-workers.zh-CN.md)（[EN](./user/models-and-workers.md)） | 配置本地/云端多 Key 模型池、挂载外部 CLI/ACP 工具、推理模式选择与三层健康（`Node/Tool/Worker Ready`）。 |
| [角色与工作流实战手册](./user/roles-and-workflows.zh-CN.md)（[EN](./user/roles-and-workflows.md)） | 7 组 19 个内置角色、通用助手↔领域专属助手协作模式、工作流会话归属与级联清理、共享技能库、自定义 Agent、Writer 审批流与 DAG 编排。 |
| [多节点联邦部署](./user/multi-node-federation.zh-CN.md)（[EN](./user/multi-node-federation.md)） | 跨 macOS / Linux / Windows 节点组网、注册、路由与安全边界。 |
| [Cloudflare + Tailscale 公网 Hub 部署](./user/cloudflare-tailscale-hub.md) | 单公网入口（Cloudflare Tunnel）+ 私有算力内网（Tailscale）完整实战部署。 |
| [系统升级与发布管理](./user/upgrade-management.zh-CN.md)（[EN](./user/upgrade-management.md)） | 升级权威手册：升级前检查、金丝雀滚动、Hub 缓存内网分发、离线引导与 Watchdog 自愈回滚。 |
| [CLI 命令参考](./user/cli-reference.zh-CN.md)（[EN](./user/cli-reference.md)） | `kdk` / `kestreldock` 完整命令分组与常用操作。 |
| [配置说明](./user/configuration.zh-CN.md)（[EN](./user/configuration.md)） | 目录结构、环境变量、密钥管理与工作区边界。 |
| [故障排查手册](./user/troubleshooting.zh-CN.md)（[EN](./user/troubleshooting.md)） | 按现象索引排障：三层健康告警、沙箱报错、429/鉴权失败、推理模式冲突、升级回滚与联邦连通性。 |

### 二、研发设计与架构文档（`docs/dev/`）

| 文档 | 说明 |
| --- | --- |
| [模块架构与目录导览图（v0.16.1+ 一页速查）](./dev/architecture-map.md) | 现行一页纸模块地图：覆盖 `dispatcher/` 250 个 `.ts` 文件（含 P57 拆分域、P58 流式/回滚、P59 `.kdk/` 扩展、P60 新手引导与 `kdk update`）与 `web/src/` 前端边界。 |
| [研发模块设计总索引 & Bug 定位表](./dev/README.md) | **修 Bug 入口**：按症状/模块秒查对应设计文档与核心源码文件（最新模块布局配合 `architecture-map.md` 使用）。 |
| [系统架构总览](./dev/architecture.md) | 现行架构：Core/Backends/Pro/Web 边界、多版型、四层抽象、会话归属与领域协作安全不变量。 |
| [调度核心、安全策略、MCP 与网关](./dev/dispatcher-and-security.md) | Dispatcher 模块化服务与状态机、SQLite 仓储分层、Role/Skill 体系、调度器、冻结前缀、MCP 分组与 OAuth 2.1 网关。 |
| [Worker、模型路由与三层就绪体系](./dev/worker-routing-and-readiness.md) | 多 Key 路由、Nonce 推理探活、环回代理、CLI/ACP 执行、推理模式、P27 能力路由/显式降级与 P29 三层健康。 |
| [Agent 运行时、多 Agent 协作与常驻调度](./dev/agent-runtime-and-registry.md) | Agent Registry V2、P14 Execution Fabric、常驻定时与协作记忆、运维管家、通用助手→领域专属助手同会话转交模式与未来新增领域 Agent 标准接入清单。 |
| [工作流平台、审批门禁与弹性调度](./dev/workflow-platform-design.md) | P11.4/P15 工作流引擎、三门禁审批与 `team` 阶段、P21 `.kdkwf`、P24 工具协同及 `v0.11.0` 硬件波次调度/低配 VPS 并发节流。 |
| [节点联邦与集群托管升级设计](./dev/federation-and-deployment.md) | 星型联邦鉴权、能力匹配、P13.8/P26 `DeploymentCore`、`active-release.json` Watchdog 与签名 Hub 缓存分发。 |
| [跨平台沙箱与 OS 抽象设计](./dev/sandboxes-and-platforms.md) | macOS Seatbelt、Linux 非特权 `bwrap` + 推理代理、Windows Job Object、Docker fail-closed 与路径/软链防逃逸。 |
| [可观测性、数据资产、生命周期与 Web UI](./dev/observability-assets-and-lifecycle.md) | 链路追踪、统一指标、事件告警与受控运维、数据资产、保留隔离/备份与 Dashboard v3 静态服务（10 个 REST 路由模块 + `web/src` Preact 工作台前端）。 |
| [提示词编写规范与 SOUL.md 指南](./dev/prompt-engineering-guidelines.md) | Google 2026 提示词工程原则在 KestrelDock 内置 Role 与自定义 Agent 中的落地规范。 |
| [本地开发与发布指南](./dev/development.zh-CN.md)（[EN](./dev/development.md)） | 开发构建、全量与 265 个安全回归测试文件门禁、`ship` / `release` 发版流程。 |
| [统一研发路线图](./dev/roadmap.md) | 精简现行路线图：产品方向、规范规则、P0–P60 里程碑状态总表与待开发/暂缓清单（完整历史逐项记录见[归档快照](./archive/roadmap-history-2026-12.md)）。 |
| [Bug 与修复跟踪清单](./dev/bug-tracker.md) | 历次代码审计与实机验收缺陷（`BUG-001`–`BUG-151`）根因、修复与安全回归闭环记录。 |
| [底层部署工件脚本说明](../scripts/deploy/README.md) | 工件构建、校验与底层安装辅助脚本参考。 |

### 三、外部 AI 宿主集成（`docs/integrations/`）

| 文档 | 说明 |
| --- | --- |
| [AGENT_SKILL.md](./integrations/AGENT_SKILL.md) | 供 Claude / Gemini / Antigravity / Cursor 等主 Agent 挂载的 KestrelDock 编排 Skill。 |

### 四、历史归档（`docs/archive/`）

以下文件记录历史版本或单次开发过程，不再作为当前使用手册或现行设计参考。**已完成的一次性任务书、迁移核对单与超大历史变更表统一放在这里，不混入 `docs/user/` 或 `docs/dev/`**：
- [roadmap-history-2026-12.md](./archive/roadmap-history-2026-12.md) — 重构前完整路线图快照（2564 行，含 P13–P45 逐项验收清单与完整变更日志）
- [V3_V2_PARITY_CHECKLIST.md](./archive/V3_V2_PARITY_CHECKLIST.md) — 已完成的 v3↔v2 对齐核对单（v2 退役后留存备查）
- [PHASE0_BASELINE.md](./archive/PHASE0_BASELINE.md) — Phase 0 校准基线
- [RELEASE_NOTES_v0.5.0.md](./archive/RELEASE_NOTES_v0.5.0.md) · [RELEASE_NOTES_v0.4.0.md](./archive/RELEASE_NOTES_v0.4.0.md) — 早期历史发布说明
- [superpowers/plans/](./archive/superpowers/plans/) 与 [superpowers/specs/](./archive/superpowers/specs/) — 45 份已完成并随 `main` / `v0.14.0` 发布的 SDD 执行计划与设计稿（2026-12-23 至 2026-12-28）
