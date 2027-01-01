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
| **内置角色、共享技能与全栈 Agent 工作室** | 内置 7 大领域 **19** 个开箱角色（`coding`、`copywriting`、`data-analysis`、`general`、`office`、`ops`、`video`）与标准化共享技能库（`roles/_skills/`），支持在 `~/.kestreldock/roles/` 覆盖扩展。可定制持久化 Agent：独立 Soul 提示词、扩展技能、Agent 级 MCP 绑定与调用预算、分层持久化记忆（`episodic`/`semantic`/`procedural`）以及白名单工作流触发能力。 |
| **多 Agent 协作、竞争与常驻定时任务** | 原生支持多 Agent 编排（`sequential` / `parallel` / `debate` / `compete` 竞争择优模式）、跨节点共享 **Blackboard（黑板）** 与 Hub CAS 合并，以及基于 Cron / 间隔 / 单次的常驻 Agent 定时调度（`AgentScheduleService`）。 |
| **通用助手 + 领域专属助手同会话协作** | 日常对话只面对通用助手 `general-assistant`（通用推理、联网搜索、文档工具与子代理委派）。涉及 KDK 节点状态、Hub 缓存、运维事件或 `ops.*` 工作流时，通用助手通过窄权限工具 `consult_ops_assistant` 在同一会话内调起运维管家 `ops-assistant`：运维管家使用自己的只读 `ops_*` 工具、`ops_assistant` 专属记忆与 6 个内置运维工作流（含 100% 零模型人工审批的 `ops.host-change` 系统配置变更工作流）独立处理，并在同一条对话流中以独立助手气泡亲自回复，**不新建会话、不污染通用助手权限边界**。 |
| **多 Key 模型池与外部 CLI/ACP Worker** | 统一接入本地引擎（`oMLX`、`vLLM`、`llama.cpp`、`Ollama`）和云端 API（NVIDIA NIM、Groq、OpenAI 兼容接口），支持多 Key 轮换冷却、有序兜底回退链与省配额推理验真；同时可挂载外部 CLI/ACP 工具（Claude Code、Codex、Kimi、Hermes、Gemini CLI）。 |
| **可视化工作流、三门禁审批与低配 VPS 弹性调度** | 在 Workflow Studio 编排多阶段版本化 DAG 工作流（支持原生 `team` 阶段、质量门禁、带上下文推送的人工审批与 `redo_stages` 返工）；内置硬件与波次感知调度、低配 VPS 并发节流、排队感知超时、`validating` 宽限与自动取消僵尸任务，支持脱敏 `.kdkwf` 分享包与工具同步（`sync-tools` / `pull-tool`）。 |
| **会话与工作流归属、安全清理** | 每个对话线程 1:1 绑定专属 `cht_` 执行会话；在对话中发起的工作流（通用助手/运维管家工具调用或输入框工作流模式）全部归属当前对话与 `cht_` 会话，独立运行的工作流则先建专属 `wfs_` 会话再执行。删除会话会级联清理关联 `workflow_runs`、子任务与事件（文件移入可恢复隔离区），运行中/待审批的工作流触发 `session_has_blockers` 保护；对话支持「仅删聊天记录 / 清理产物保留审计 / 永久删除」三档模式（弹窗确认即可，无需输入完整标题）。 |
| **Web Dashboard 控制平面** | 构建期由 Vite + Preact + TypeScript 编译的静态双语看板（`dist/web/`，由 `kdk web` 托管在 `http://127.0.0.1:8787`，节点运行零构建依赖），包含 **6 个一级工作区**：**对话**（Markdown 表格/代码高亮、实时工具与运维管家进度提示、自轮询工作流卡片与详情抽屉、内联审批、左侧 `⋯` 会话菜单）、**任务与工作**（任务/会话分页表格、两档会话安全删除、项目选项卡）、**工作流**（工作流选项卡、可视化 DAG Studio、运行审批、模板/Bundle、集群同步）、**智能体与团队**（日常助手层/子 Agent 层/Role 蓝图层分层管理）、**模型与设置**（模型池/Key 池、外部 Worker、MCP）与**节点与运维**（三层健康矩阵、节点 CRUD、Gateway/OAuth、升级、告警、指标与存储）。列表默认每页 10 条；旧版 v2 已退役（`/legacy` 302 跳转 `/`）。 |
| **多节点联邦、零模型远程运维与安全集群升级** | 通过 Tailscale/内网联邦 macOS、Linux、Windows 算力节点，内置 MCP 动态 `initialize.instructions` 引导、零模型 `run_node_shell`（`agent` + Hub 专用 `ops_ssh` 密钥白名单双通道，硬拦截明文 `sudo -S` 密码并兼容 `backends_ok=false` 无模型节点）、`bootstrap_vps_node`（支持公钥/一次性密码双模式零到一装机 Tailscale + KDK + 纳管）、并发批量扇出、签名工件流式下载、**Hub Release 缓存 + 内网签名 URL** 分发以及崩溃时 Watchdog 自动回滚。 |
| **跨平台沙箱与安全红线** | 原生支持 macOS Seatbelt、Linux 非特权 `bwrap` + 推理代理、Windows Job Object `windows_restricted` 与严格 fail-closed Docker。代码写入类任务（Writer）强制运行在隔离 Git worktree，审查批准后才合入；多租户 SQLite 与记忆隔离严格执行 fail-closed。 |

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

### 真实用户与运维手册（[`docs/user/`](./docs/README.md#一真实用户与运维手册docsuser)）
- [快速开始](./docs/user/getting-started.zh-CN.md) — 安装、首次启动与接入 MCP 客户端
- [Web Dashboard 使用指南](./docs/user/dashboard-guide.zh-CN.md) — v3 六大工作区全览（对话、任务与工作、工作流、智能体与团队、模型与设置、节点与运维）
- [模型后端与外部 Worker 指南](./docs/user/models-and-workers.zh-CN.md) — 多 Key 模型池、CLI/ACP 接入、推理模式与三层健康状态
- [角色与工作流实战手册](./docs/user/roles-and-workflows.zh-CN.md) — 7 组 19 个内置角色、通用助手/运维管家协作、共享技能、多 Agent 协作、Writer 审批流、DAG 编排与 `.kdkwf` 分享
- [多节点联邦部署](./docs/user/multi-node-federation.zh-CN.md) — Hub/节点拓扑、Tailscale 与 [Cloudflare/Tailscale 公网 Hub 指南](./docs/user/cloudflare-tailscale-hub.md)
- [系统升级与发布管理](./docs/user/upgrade-management.zh-CN.md) — 升级前检查、金丝雀滚动、Hub 缓存内网升级与回滚恢复
- [CLI 命令参考](./docs/user/cli-reference.zh-CN.md) · [配置说明](./docs/user/configuration.zh-CN.md) · [故障排查手册](./docs/user/troubleshooting.zh-CN.md)

### 研发设计与架构文档（[`docs/dev/`](./docs/dev/README.md)）
- [研发模块设计总索引](./docs/dev/README.md) — 按模块快速定位设计原理、源码入口与 Bug 排查路径（对齐 `v0.14.0` 模块分布）
- [系统架构设计](./docs/dev/architecture.md) — 分层架构、单代码库多版型、安全边界与任务生命周期
- [Agent 运行时与协作设计](./docs/dev/agent-runtime-and-registry.md) — 领域专属助手协作范式、未来新增领域 Agent 标准接入规范与会话归属不变量
- [本地开发与发布流程](./docs/dev/development.zh-CN.md) — 构建、测试矩阵、196 项安全回归测试套件门禁与发版规范
- [提示词编写规范](./docs/dev/prompt-engineering-guidelines.md) — `SOUL.md` 与内置角色/Agent 提示词设计原则
- [统一研发路线图](./docs/dev/roadmap.md) · [Bug 跟踪清单](./docs/dev/bug-tracker.md)
- [外部 AI 宿主集成 Skill（`AGENT_SKILL.md`）](./docs/integrations/AGENT_SKILL.md) — 供主 Agent 挂载的调度规范

## 致谢与参考开源项目

KestrelDock 的演进受益于众多优秀的开源社区项目。除核心运行时依赖（Node.js、Preact、Vite、TypeScript、Zod、Model Context Protocol SDK 等）外，我们在此特别向在工程方法论、实证验证与多 Agent 治理架构上为 KestrelDock 提供启发与参考的开源项目致谢，并将持续在此列表中登记未来参考的开源项目：

| 开源项目 | 作者 / 组织 | 许可证 | 在 KestrelDock 中的参考与借鉴方向 |
| :--- | :--- | :--- | :--- |
| **[cursor/plugins — `pstack`](https://github.com/cursor/plugins/tree/main/pstack)** | Lauren Tan (`@poteto`) / Cursor | MIT | 脱盲与跨厂商 Arena 裁判、Pick+Graft 择优嫁接、基于运行实证的对抗审查（`interrogate`）、追加式决策轨迹（Decision Trail）与事件流防造假核查、写者/验证者分离与门禁放宽会签、项目级实证验证契约与 Feature Map、全局推理预算档位、提示词反膨胀审计以及核心并发状态机 TLA+ 形式化规格（P48）。 |
| *（未来参考开源项目预留）* | — | — | 后续研发阶段借鉴架构理念、验证范式或工程实践的开源项目，均将在此表中持续登记来源、许可证与具体借鉴点。 |
