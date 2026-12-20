<p align="center">
  <img src="./assets/kestreldock-icon.svg" alt="KestrelDock" width="88" height="88" />
</p>

<h1 align="center">KestrelDock</h1>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

> **云端规划、本地执行、跨节点联邦的多 Agent 控制平面**
> 云端主 Agent · 本地策略管控 · 隔离执行 · 多节点算力调度

[![CI](https://github.com/ShawnZhang82/KestrelDock/actions/workflows/ci.yml/badge.svg)](https://github.com/ShawnZhang82/KestrelDock/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ShawnZhang82/KestrelDock?color=blue)](https://github.com/ShawnZhang82/KestrelDock/releases)
[![Protocol](https://img.shields.io/badge/protocol-MCP%20stdio%20%2B%20Streamable%20HTTP-purple)](./docs/ARCHITECTURE.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen)](./package.json)

## KestrelDock 是什么？

**KestrelDock（kdk）** 是一个跨平台多 Agent 控制平面和 MCP 任务调度器。它连接云端主 Agent 与本地算力资源：主 Agent 发起任务请求，KestrelDock 则依据本机配置的角色、权限、工作区边界和执行策略来处理任务。

云端 Agent 擅长规划，但并不会天然拥有对本地文件、GPU、Office 文档、开发工具和长时任务的安全访问能力。直接赋予远程 Agent 不受限制的 Shell 权限，也不是理想方案。KestrelDock 在规划者和实际执行任务的机器之间提供一层受控的执行系统。

项目由两个部分组成：

- **Kestrel**：按照已配置的角色和工具执行限定任务的本地或远程 Worker。
- **Dock**：统一控制平面，负责客户端、角色、项目、任务派发、节点联邦、凭据和可观测性。

## 主要功能模块

| 模块 | 能力说明 |
| --- | --- |
| **角色包、Agent 执行层与工作流平台** | 分组角色与技能、冻结任务契约（P14）、可版本化多阶段工作流（P15）、质量门禁，以及独立于源码维护的用户角色覆盖配置。 |
| **模型后端与云端 API Key 管理** | 用户级 `~/.kestreldock/backends.yaml`（`0600` 权限），支持本地/云端 OpenAI 兼容模型热重载、按需放开云端角色策略、能力槽绑定与 Web 看板可视配置。 |
| **MCP 接入与精简暴露** | 本地 stdio MCP 与远程 Streamable HTTP 网关，支持 OAuth 2.1、配对码、`trust_mode: personal \| team` 与运行时 MCP 工具组过滤（`core` / `workflow` / `ops`）。 |
| **多节点联邦与 Hub 控制平面** | 星型 Hub Dashboard 节点切换器、单节点熔断故障转移、`kdk fleet status\|verify\|sync` 运维工具、异构算力路由与认证工件流式下载。 |
| **任务、工具与 Office 自动化** | 任务派发、等待、日志、取消、轻量 `tool_runner`、自定义本地工具、外部 CLI Worker、隔离工作区及内置 DOCX/XLSX/PPTX/CSV 读写能力。 |
| **可观测性、磁盘清理与在线备份** | SQLite 状态库、全链路追踪、统一指标、进程内存观测、事件中心、自动化沙箱清理（`kdk hygiene`）与 SHA-256 在线备份/校验/恢复（`kdk backup`）。 |

## 信任与执行模型

- **本地策略具有最终决定权。** 主 Agent 可以请求执行工作，但角色权限和执行策略由本地 KestrelDock 安装实例定义。
- **工作区访问范围受限。** 为任务执行配置明确的工作区根目录；敏感系统目录和凭据目录应位于允许范围之外。
- **只读访问独立控制。** 网关提供受限的只读 MCP 端点，供不应执行写工作流的客户端使用。
- **代码变更需要审查。** Writer 任务在隔离 Git worktree 中工作；在批准改动进入源工作区前，先检查 Diff 并执行审查。
- **凭据按运维机密管理。** 网关、节点、MCP Server 和 OAuth 客户端凭据不得进入源码仓库或任务提示词。

KestrelDock 负责协调执行，但并不让所有主机能力相同。模型驱动任务取决于目标机器实际具备的模型运行时和 Worker 能力。即使主机没有本地模型后端，确定性本地工具和元数据操作仍然可以使用。

## 安装与使用

**环境要求：** Node.js **22.5.0 或更高版本**，以及 npm。

### 1. 安装 CLI

从 [v0.5.0 GitHub Release](https://github.com/ShawnZhang82/KestrelDock/releases/tag/v0.5.0)（详见 [v0.5.0 发布说明](./docs/RELEASE_NOTES_v0.5.0.md)）下载安装包 kestreldock-0.5.0.tgz，再从本地文件安装：

    npm install -g ./kestreldock-0.5.0.tgz

安装后可使用 kdk 和 kestreldock 两个命令别名。当前安装包通过 GitHub Releases 分发。

### 2. 检查本地安装

    kdk status

该命令检查本地调度器，并报告当前运行环境和 Worker 状态。

### 3. 接入本地 MCP 客户端

    kdk install mcp

该命令会在受支持的客户端配置中注册 KestrelDock 本地 stdio MCP Server，不会启动网络网关。

支持的客户端目标包括 antigravity、gemini、claude、cursor、kimi 和 mcp。

### 4. 按需启动远程网关

    kdk serve

网关默认监听 127.0.0.1:8790。通过 HTTPS、Cloudflare Tunnel、Tailscale 或其他网络边缘入口对外提供服务前，请先阅读网关部署指南。

### 从源码安装

    git clone https://github.com/ShawnZhang82/KestrelDock.git
    cd KestrelDock
    npm install
    npm run build
    npm link

## 文档导航

- [文档总目录](./docs/README.md) — 查看所有使用指南和功能文档。
- [快速开始](./docs/GETTING_STARTED.zh-CN.md) — 安装、首次运行和常见问题。
- [CLI 命令参考](./docs/CLI_REFERENCE.zh-CN.md) — 命令分组和常见工作流。
- [配置说明](./docs/CONFIGURATION.zh-CN.md) — 配置路径、环境变量和凭据管理。
- [多节点联邦](./docs/MULTI_NODE_FEDERATION.zh-CN.md) — Hub、算力节点、路由与恢复。
- [系统架构](./docs/ARCHITECTURE.md) — 系统设计和任务生命周期。
- [Agent 工作流](./docs/AGENT_WORKFLOWS.md) — 内置角色和工作流模式。
- [开发指南](./docs/DEVELOPMENT.zh-CN.md) — 开发、测试和维护者发布流程。

## 项目边界

KestrelDock 是 MCP 客户端、本地 Worker 和算力节点周围的编排与受控执行层。它不提供通用模型后端，也不保证每类任务都能在所有主机上运行。节点选择应依据其实际 Worker、模型、GPU、文件系统和网络能力。
