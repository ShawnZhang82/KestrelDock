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

**KestrelDock（kdk）** 是一个跨平台多 Agent 控制平面和 MCP 任务调度器。它连接云端主 Agent 与本地及跨网算力资源：主 Agent 负责规划与发起任务，KestrelDock 则依据本机配置的角色、权限、工作区边界与执行策略受控地完成执行。

云端 Agent 擅长规划，但并不会天然拥有对本地文件、GPU、Office 文档、开发工具链和长时任务的安全访问能力；直接赋予远程 Agent 不受限制的 Shell 权限也不是安全方案。KestrelDock 在规划者与执行机器之间建立一层可审计、受边界约束的执行系统。

项目由两个部分组成：

- **Kestrel**：按照已配置的角色、适配器与工具执行限定任务的本地或远程 Worker。
- **Dock**：统一控制平面，负责客户端、角色、项目、任务派发、工作流编排、节点联邦、凭据与可观测性。

## 主要功能模块

| 模块 | 能力说明 |
| --- | --- |
| **角色包、多 Worker 执行与分层就绪探测（P14 / P20 / P25）** | 内置 7 个领域分组（18 个角色：`coding`、`copywriting`、`data-analysis`、`general`、`office`、`ops`、`video`），支持角色级多 Worker 白名单（`pi_worker`、`generic_agent`、`hybrid_two_stage`、`tool_worker` 及外部 CLI Worker 如 Claude Code、Codex、Kimi、Hermes、Gemini CLI）、统一 `protocol: 'cli' \| 'acp'` stdio JSON-RPC 执行（`plan`/`auto` 模式映射与 `session/cancel`）、零 Token L1/L2/ACP `auth_check` 就绪探测、运行时被动熔断（`auth_failed` / `quota_exceeded`）、可选环回代理路由、网络作用域路由（`local_only` / `any`）、冻结任务契约（P14）以及用户角色覆盖配置（`~/.kestreldock/roles/`）。 |
| **工作流平台、便携包与联邦工具协同（P15 / P21 / P24）** | 可版本化多阶段 DAG 工作流、工件血缘追踪、质量门禁与人工审批、基于角色就绪与绑定后端健康（`backend.summary.active_health` / `node.roleId`）的异构自适应调度、P13.7 `runtimeDependencies` 全网依赖预检（`binary.*`、`tool.custom.*`、`font.cjk`、`network.egress`）、带 SHA-256 校验与防泄密脱敏的 `.kdkwf` 工作流包（`export` / `inspect-bundle` / `install` / `uninstall`）、全集群就绪矩阵（`fleet-readiness`）、Hub→节点 SHA-256 增量工具同步（`sync-tools`）以及节点→Hub 工具回流与版本升级（`pull-tool`）。 |
| **Web Dashboard 控制平面 v2（P18 / P25）** | 模块化 5 域可折叠侧栏看板（`Agent Studio`、`Workflow Studio`、`Node Ops`、`Session Hub`），内置星型 Hub 节点切换器、多 Key 模型池与探活回退编辑器、外部 Worker 分层状态 / `auth_check` / ACP / L3 实测冒烟配置界面、Workflow Studio 集群就绪矩阵与工具双向协同面板，以及 GitHub Release 在线升级界面。 |
| **单代码库多版型与 MCP 接入** | 支持 `lite` / `standard` / `pro` 运行时版型，提供本地 stdio MCP 与远程 Streamable HTTP 网关（`/mcp` 与 `/mcp/ro`），支持 OAuth 2.1、配对码、`trust_mode: personal \| team` 与运行时 MCP 工具组过滤（`core` 15 / `workflow` 34 / `ops` 29）。 |
| **多节点联邦与集群运维** | 跨 macOS、Linux 与 Windows 节点的星型 Hub 联邦，支持 `dispatch_batch` 并发扇出与 `wait_for_tasks` 并行等待、单节点熔断故障转移、`kdk fleet status\|verify\|sync`、统一通用纯 JS 发布包、动态 `--online` 升级以及带签名令牌的工件流式下载。 |
| **模型后端、多 Key 池与跨平台沙箱（P13.1 / P22 / P23）** | 用户级 `~/.kestreldock/backends.yaml`（`0600` 权限），支持多 Key 轮换与冷却（`api_keys[]`）、省配额主动/被动模型探活（含 `supports_tools` 探测）、有序兜底回退链与供 `pi_worker` 使用的 `127.0.0.1` 临时环回代理；自动识别硬件画像（`mac-m5max-128g-omlx`、`linux-nvidia-vllm`、`cross-platform-llamacpp`、`windows-generic`），支持 macOS Seatbelt、Linux 非特权 `bwrap` + `LinuxInferenceBroker`、Windows Job Object `windows_restricted` 与严格 fail-closed `docker`。 |
| **工具、Office、数据资产与生命周期运维** | 零模型 `tool_runner`、可复用本地自定义工具（`kdk tool` / `custom_tool_get`）、内置 DOCX/XLSX/PPTX/CSV 自动化、SQLite WAL 状态与全链路追踪、统一 Run 数据资产索引（`kdk assets`）、保留策略与隔离恢复（`kdk retention`）、沙箱临时目录清理（`kdk hygiene`）以及 SHA-256 在线 `VACUUM INTO` 备份/校验/恢复（`kdk backup`）。 |

## 信任与执行模型

- **本地策略具有最终决定权。** 主 Agent 可以请求执行工作，但角色权限、工具白名单和执行策略严格由本地 KestrelDock 安装实例定义。
- **工作区访问范围受限。** 为任务执行配置明确的工作区根目录；敏感系统目录和凭据目录应位于允许范围之外。
- **只读访问独立控制。** 网关提供受限的只读 MCP 端点（`/mcp/ro`），供不应执行写工作流的客户端使用。
- **代码变更需要审查。** Writer 任务在隔离 Git worktree 中运行；在批准改动（`kdk approve`）进入源工作区前，可先检查 Diff（`kdk diff`）并触发只读审查（`kdk review-patch`）。
- **凭据按运维机密管理。** 网关、节点、MCP Server 和 OAuth 凭据不得进入源码仓库或任务提示词，导出的工作流包会自动执行防泄密扫描。

KestrelDock 负责协调执行，但并不让所有主机能力相同。模型驱动任务取决于目标机器实际具备的模型运行时和 Worker 能力；即使主机没有本地模型后端，确定性本地工具和元数据操作仍可正常运行。

## 安装与使用

**环境要求：** Node.js **22.5.0 或更高版本**（依赖内置 `node:sqlite`），以及 npm。

### 1. 一键自动安装（推荐）

官方安装脚本会自动识别当前操作系统与 CPU 架构、检查或补齐 Node.js 22+、动态获取 GitHub 最新 Release（`universal.tar.gz`）、强制校验 SHA-256 并拒绝软链/重解析点，按托管发布布局（`releases/<TAG>` + 原子 `active-release.json` + Watchdog 启动器）安装，并生成 `kdk` / `kestreldock` 命令垫片，无需 `sudo`/管理员权限或就地 `npm install -g`：

**Linux / macOS**（默认根目录 `~/.local/share/kestreldock`，命令目录 `~/.local/bin`）：

```bash
curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash
```

**Windows（PowerShell 5.1 / 7+）**（默认根目录 `%LOCALAPPDATA%\KestrelDock`，命令目录 `%LOCALAPPDATA%\KestrelDock\bin`）：

```powershell
irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1 | iex
```

常用参数：传入 `--install-service` / `-InstallService` 可同时配置并启动托管后台网关服务（默认不监听 `8790` 端口）、`--version vX.Y.Z` / `-Version vX.Y.Z` 锁定版本、`--install-root <dir>` / `-InstallRoot <dir>` 自定义根目录、`--from-dir <dir>` / `-FromDir <dir>` 离线安装、`--legacy-global` / `-LegacyGlobal` 回退全局 npm、`--force` / `-Force` 强制重装、`--restart` / `-Restart` 重启活跃服务，或设置 `KDK_GH_PROXY` 走国内镜像加速。

### 2. 通过 GitHub Release 直接 npm 安装

如果本机已安装 Node.js 22.5+，可直接从 [GitHub Releases](https://github.com/ShawnZhang82/KestrelDock/releases) 一键安装预编译包：

```bash
npm install -g https://github.com/ShawnZhang82/KestrelDock/releases/download/vX.Y.Z/kestreldock-X.Y.Z.tgz
```

将 `vX.Y.Z` 和 `X.Y.Z` 替换为所选 Release 的标签和版本号。

### 3. 从源码安装

```bash
git clone https://github.com/ShawnZhang82/KestrelDock.git
cd KestrelDock
npm install
npm run build
npm install -g . --omit=dev
```

### 4. 快速上手

```bash
# 检查本地调度器、硬件画像与 Worker 状态
kdk status

# 接入本地 stdio MCP 客户端（antigravity、gemini、claude、cursor、kimi、kimi-code、mcp）
kdk install mcp

# 启动本地 Web Dashboard 控制平面（默认：http://127.0.0.1:8787）
kdk web

# 按需启动远程 Streamable HTTP MCP 网关（默认：127.0.0.1:8790）
kdk serve

# 检查联邦集群在线状态与版本一致性
kdk fleet verify

# 查看外部 Worker 分层就绪状态（L1/L2/ACP）或按需执行 L3 端到端冒烟实测
kdk worker list
kdk worker test <workerId> --live

# 查看工作流全集群就绪矩阵、向节点增量同步自定义工具，或将节点开发的新工具回流到 Hub
kdk workflow fleet-readiness <workflowId>
kdk workflow sync-tools <workflowId> --dry-run
kdk workflow pull-tool <sourceNodeId> <toolName> --dry-run
```

在通过 HTTPS、Cloudflare Tunnel、Tailscale 或局域网反向代理对外暴露 `kdk serve` 前，请先阅读 [多节点联邦](./docs/MULTI_NODE_FEDERATION.zh-CN.md) 与 [Cloudflare / Tailscale Hub 部署指南](./docs/CLOUDFLARE_TAILSCALE_HUB.md)。

## 文档导航

- [文档总目录](./docs/README.md) — 查看所有使用指南与功能文档。
- [快速开始](./docs/GETTING_STARTED.zh-CN.md) — 安装、首次运行与常见问题排查。
- [CLI 命令参考](./docs/CLI_REFERENCE.zh-CN.md) — 完整 `kdk` 命令分组与常用工作流。
- [配置说明](./docs/CONFIGURATION.zh-CN.md) — 配置路径、环境变量与凭据管理。
- [多节点联邦](./docs/MULTI_NODE_FEDERATION.zh-CN.md) — Hub、算力节点、路由与故障恢复。
- [系统升级与发布管理](./docs/UPGRADE_MANAGEMENT.zh-CN.md) — 升级前检查、滚动发布、Hub 缓存、离线引导、验证与恢复。
- [系统架构](./docs/ARCHITECTURE.md) — 系统设计、版型架构与任务生命周期。
- [Agent 工作流](./docs/AGENT_WORKFLOWS.md) — 内置角色、DAG 工作流与便携包模式。
- [数据资产与生命周期](./docs/DATA_ASSETS.md) — 运行资产索引、保留策略与隔离清理（[生命周期说明](./docs/LIFECYCLE.md)）。
- [开发指南与路线图](./docs/DEVELOPMENT.zh-CN.md) — 开发测试、发布流程与 [统一研发路线图](./docs/KDK_DEVELOPMENT_ROADMAP.md)。

## 项目边界

KestrelDock 是 MCP 客户端、本地 Worker 和联邦算力节点周围的编排与受控执行层。它不内置通用模型后端，也不保证每类任务都能在所有主机上运行。节点选择应依据其实际验证过的 Worker、模型、GPU、文件系统、运行时依赖与网络能力。
