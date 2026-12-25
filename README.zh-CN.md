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
[![Protocol](https://img.shields.io/badge/protocol-MCP%20stdio%20%2B%20Streamable%20HTTP-purple)](./docs/dev/architecture.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen)](./package.json)

## KestrelDock 是什么？

**KestrelDock（`kdk`）** 是一个跨平台多 Agent 控制平面与 MCP 任务调度器。它连接云端主 Agent（Claude、Gemini、ChatGPT、Antigravity、Cursor、Codex 等）与你本地及跨网算力机器：云端负责规划和派发任务，KestrelDock 在本机强制执行角色权限、工作区边界、系统级沙箱与人工审批策略。

- **Kestrel（执行层）**：按照本地配置的角色、模型后端、外部 CLI/ACP Agent 或确定性工具，在受控边界内执行任务。
- **Dock（控制平面）**：统一管理客户端接入、会话、项目、角色、工作流、多节点联邦、凭据、集群升级与全链路可观测性。

## 核心能力

| 领域 | 你能用它做什么 |
| --- | --- |
| **内置与自定义角色** | 内置 7 大领域 18 个开箱角色（`coding`、`copywriting`、`data-analysis`、`general`、`office`、`ops`、`video`），支持在 `~/.kestreldock/roles/` 扩展自定义角色。每个角色独立锁定工具白名单、权限等级、沙箱档位与 `local_only` / `cloud_allowed` 数据策略。 |
| **多 Key 模型池与外部 CLI/ACP Worker** | 统一接入本地引擎（`oMLX`、`vLLM`、`llama.cpp`、`Ollama`）和云端 API（NVIDIA NIM、Groq、OpenAI 兼容接口），支持多 Key 轮换冷却、有序兜底回退链与省配额推理验真；同时可挂载外部 CLI/ACP 工具（Claude Code、Codex、Kimi、Hermes、Gemini CLI）。 |
| **可视化工作流与便携分享** | 在 Workflow Studio 编排多阶段版本化 DAG 工作流，支持 SVG 拓扑预览、质量门禁、人工审批、按节点能力自动调度、防泄密脱敏 `.kdkwf` 工作流包导出导入，以及 Hub↔节点自定义工具双向同步（`sync-tools` / `pull-tool`）。 |
| **Web Dashboard 控制平面** | 零前端构建依赖的双语看板（`kdk web`，`http://127.0.0.1:8787`），涵盖会话中心、角色/Agent 工作室、工作流工作室、节点运维（`Node / Tool / Worker` 三层健康状态）、模型与 API Key 管理、外部 Worker 检测与一键在线升级。 |
| **多节点联邦与安全集群升级** | 通过 Tailscale/内网联邦 macOS、Linux、Windows 算力节点，支持并发批量扇出、签名工件流式下载、Hub 缓存内网分发升级以及崩溃时本地 Watchdog 自动回滚。 |
| **跨平台沙箱与安全红线** | 原生支持 macOS Seatbelt、Linux 非特权 `bwrap` + 推理代理、Windows Job Object `windows_restricted` 与严格 fail-closed Docker。代码写入类任务（Writer）强制运行在隔离 Git worktree，审查通过并人工批准后才合入主工作区。 |

## 快速安装

**环境要求：** Node.js **22.5.0+**（依赖内置 `node:sqlite`）。

### 一键托管安装（推荐）

默认安装为托管发布布局（`releases/<TAG>` + 原子 `active-release.json` + Watchdog 启动器 + `kdk` 命令垫片），强制校验 SHA-256 并拒绝软链/重解析点，无需 `sudo` 或管理员权限。

**Linux / macOS**（默认 `~/.local/share/kestreldock`）：

```bash
curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash
```

**Windows（PowerShell 5.1 / 7+）**（默认 `%LOCALAPPDATA%\KestrelDock`）：

```powershell
irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1 | iex
```

> 如需作为算力节点常驻运行，可附带 `--install-service`（Linux/macOS）或 `-InstallService`（Windows）；默认不开放 `8790` 端口。离线目录（`--from-dir`）、国内镜像（`KDK_GH_PROXY`）、npm 与源码安装请见 [快速开始](./docs/user/getting-started.zh-CN.md)。

### 常用起步命令

```bash
kdk status          # 查看本机硬件画像、模型后端与三层健康状态
kdk install mcp     # 一键接入本地 stdio MCP 客户端（antigravity / claude / gemini / cursor / kimi）
kdk web             # 启动本地 Web Dashboard 控制平面（http://127.0.0.1:8787）
kdk serve           # 启动远程 Streamable HTTP MCP 网关（127.0.0.1:8790）
kdk fleet verify    # 巡检全网联邦节点在线状态、版本与三层就绪度
```

## 文档导航

完整目录：**[文档总索引（`docs/README.md`）](./docs/README.md)**

### 真实用户与运维手册（[`docs/user/`](./docs/README.md#一真实用户与运维手册)）
- [快速开始](./docs/user/getting-started.zh-CN.md) — 安装、首次启动与接入 MCP 客户端
- [Web Dashboard 使用指南](./docs/user/dashboard-guide.zh-CN.md) — 会话管理、角色/工作流工作室、节点巡检与在线升级
- [模型后端与外部 Worker 指南](./docs/user/models-and-workers.zh-CN.md) — 多 Key 模型池、CLI/ACP 接入、推理模式与三层健康状态
- [角色与工作流实战手册](./docs/user/roles-and-workflows.zh-CN.md) — 内置角色、Writer 审批流、DAG 编排与 `.kdkwf` 分享
- [多节点联邦部署](./docs/user/multi-node-federation.zh-CN.md) — Hub/节点拓扑、Tailscale 与 [Cloudflare/Tailscale 公网 Hub 指南](./docs/user/cloudflare-tailscale-hub.md)
- [系统升级与发布管理](./docs/user/upgrade-management.zh-CN.md) — 升级前检查、金丝雀滚动、Hub 缓存内网升级与回滚恢复
- [CLI 命令参考](./docs/user/cli-reference.zh-CN.md) · [配置说明](./docs/user/configuration.zh-CN.md) · [故障排查手册](./docs/user/troubleshooting.zh-CN.md)

### 研发设计与架构文档（[`docs/dev/`](./docs/dev/README.md)）
- [研发模块设计总索引](./docs/dev/README.md) — 按模块快速定位设计原理、源码入口与 Bug 排查路径（覆盖全部 135 个源码模块）
- [系统架构设计](./docs/dev/architecture.md) — 分层架构、单代码库多版型、安全边界与任务生命周期
- [本地开发与发布流程](./docs/dev/development.zh-CN.md) — 构建、测试矩阵、安全门禁与发版规范
- [统一研发路线图](./docs/dev/roadmap.md) — 已完成里程碑与待开发清单
- [外部 AI 宿主集成 Skill（`AGENT_SKILL.md`）](./docs/integrations/AGENT_SKILL.md) — 供主 Agent 挂载的调度规范
