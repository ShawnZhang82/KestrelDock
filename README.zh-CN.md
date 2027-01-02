<p align="center">
  <img src="./assets/kestreldock-icon.svg" alt="KestrelDock" width="88" height="88" />
</p>

<h1 align="center">KestrelDock</h1>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

> **云端规划、本地执行、跨节点联邦的多 Agent 控制平面**
> 60 秒开箱上手 · 内置通用与运维助手 · 实时流式输出与安全回滚 · 多节点联邦运维

[![CI](https://github.com/ShawnZhang82/KestrelDock/actions/workflows/ci.yml/badge.svg)](https://github.com/ShawnZhang82/KestrelDock/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ShawnZhang82/KestrelDock?color=blue)](https://github.com/ShawnZhang82/KestrelDock/releases)
[![Protocol](https://img.shields.io/badge/protocol-MCP%20stdio%20%2B%20Streamable%20HTTP-purple)](./docs/dev/architecture.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen)](./package.json)

## 60 秒上手：你最想怎么用 KestrelDock？

**KestrelDock（`kdk`）** 默认以清爽的 **简洁模式** 开箱即用，随时可一键切换到 **专业模式** 解锁多节点运维与高级编排。按你的使用目的选一条路即可：

| 我想用它做什么？ | 60 秒起步命令 | 立刻获得什么体验？ |
| :--- | :--- | :--- |
| **1. 个人 AI 助手与本地项目工作台（新手推荐）** | 一键安装 → `kdk web --open` | 打开浏览器自动进入 **1 分钟配置向导**（自动扫描本机 Ollama/oMLX 或贴 1 个 DeepSeek/OpenAI/Gemini Key），直接与「通用助手」实时流式对话，支持 `#` 挂本地目录、自动 Diff 与一键安全回滚。 |
| **2. 给 Claude / Cursor / Antigravity 装本地安全手臂** | 一键安装 → `kdk install mcp` | 自动写入本地 stdio MCP 接线，为云端主 Agent 提供系统级沙箱、Worktree 审批、7 大领域内置角色与本地工具。 |
| **3. 一套控制面管多台电脑 / VPS 节点** | 一键安装 → `kdk serve` | 基于 Tailscale/内网组建星型 Hub，支持无模型节点远程运维、一键零到一 VPS 装机与 Hub 缓存全网托管升级。 |

## 快速安装

**环境要求：** Node.js **22.5.0+**（一键安装脚本会自动检测并补齐，无需手动折腾）。

**Linux / macOS**（默认 `~/.local/share/kestreldock`，无需 `sudo`）：

```bash
curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash
```

**Windows（PowerShell 5.1 / 7+）**（默认 `%LOCALAPPDATA%\KestrelDock`）：

```powershell
irm https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.ps1 | iex
```

> 如需常驻后台网关服务，附带 `--install-service` / `-InstallService`（默认不开放 `8790` 端口）。国内镜像加速（`KDK_GH_PROXY`）、离线安装（`--from-dir`）、npm 与源码安装请见 [快速开始](./docs/user/getting-started.zh-CN.md)。

### 常用起步命令

```bash
kdk web --open      # 启动 Web Dashboard 并打开浏览器（内置 1 分钟配置向导与页面导览）
kdk setup           # 或在终端运行 60 秒交互式配置向导，自动探测本机模型/环境变量
kdk doctor          # 一键体检 Node、模型真实连通性、本机工具、端口与 MCP 接线状态
kdk update          # 一键升级 KestrelDock（自动识别 Hub/成员/单机身份，支持交互或 --source hub|github 手动选源）
kdk install mcp     # 一键接入本地 stdio MCP 客户端（antigravity / claude / gemini / cursor / kimi）
kdk serve           # 启动远程 Streamable HTTP MCP 网关（127.0.0.1:8790）
```

## 核心亮点

- **真·开箱即用与新手引导**：自动探测本机已启动的 Ollama / oMLX / LM Studio / llama.cpp / vLLM 与云端环境变量 Key；提供 **1 步原子配通向导**、可折叠 **4 步新手清单**、**30 秒页面聚光灯导览**、**报错场景化自愈卡** 与 **简洁 / 专业双模式**。
- **开箱内置助手、群聊与 Token 级流式输出**：内置「通用助手」与「运维管家」（同会话无感专家协作），支持原生 SSE 逐字流式 Markdown 渲染与实时 Token/费用透出，随时新建专属 Agent 或拉多 Agent 群聊。
- **本地项目安全编辑、一键回滚与 `.kdk/` 扩展**：输入框打 `#` 即可挂载本机项目目录，文件修改自动生成统一 `changes.diff` 并在抽屉内支持 SHA-256 冲突校验的**一键回滚**；项目根目录可选放置声明式 `.kdk/`（指令/技能/工作流），无侵入、零代码执行，并支持在 Dashboard 项目详情页可视化预览与一键生成示例模板。
- **可视化工作流与实证质量门禁**：在 Workflow Studio 编排多阶段版本化 DAG（支持 `team` 阶段、确定性交付校验与人工审批），也可将成功对话一键「提炼」为可复用工作流。
- **多节点联邦与跨平台安全沙箱**：原生支持 macOS Seatbelt、Linux 非特权 `bwrap`、Windows Job Object 隔离；支持零模型远程 Shell 运维（`run_node_shell`、`ops.host-change`、`bootstrap_vps_node`）与 Hub 缓存 Watchdog 自愈升级。

<details>
<summary><strong>完整架构与专业能力清单（点击展开）</strong></summary>

| 领域 | 详细能力 |
| :--- | :--- |
| **内置角色、共享技能与 Agent 工作室** | 7 大领域 19 个内置角色 + 共享技能库（`roles/_skills/`）+ `~/.kestreldock/roles/` 本地覆盖；持久化 Agent 支持独立 Soul、Skills、只收紧 MCP 白名单预算与三层记忆。 |
| **多 Agent 团队、擂台与定时任务** | 原生支持 `sequential` / `parallel` / `debate` / 脱盲跨厂商 `compete` 擂台、跨节点共享黑板 CAS 合并与常驻 Cron/间隔/事件定时任务。 |
| **多 Key 模型池与外部 CLI/ACP Worker** | 本地/云端 OpenAI 兼容后端多 Key 轮换与故障转移；可挂载 Claude Code、Codex、Kimi、Hermes、Gemini CLI 等外部 Worker，支持三层健康（`Node/Tool/Worker`）。 |
| **工作流平台、审批门禁与会话归属** | 版本化 DAG、三门禁审批与 `redo_stages` 返工、`.kdkwf` 脱敏分享包、低配 VPS 弹性调度、对话 `cht_` 与独立 `wfs_` 会话归属及三档安全删除。 |
| **Web Dashboard 控制平面** | Vite + Preact + TS 静态双语产物（`dist/web/`，节点零前端构建依赖），支持简洁/专业双模式、顶部 `? 引导`（向导/导览/概念速查）与六大专业工作区。 |
| **多节点联邦与集群托管升级** | 星型 Hub 联邦、MCP 动态 `initialize.instructions`、Hub 专用 `ops_ssh` 密钥白名单、签名工件流式下载、Hub Release 缓存内网升级与 Watchdog 崩溃回滚。 |

</details>

## 文档导航

完整目录：**[文档总索引（`docs/README.md`）](./docs/README.md)**

### 真实用户与运维手册（[`docs/user/`](./docs/README.md#一真实用户与运维手册docsuser)）
- [快速开始](./docs/user/getting-started.zh-CN.md) — 3 条 5 分钟上手路径、1 分钟模型配置与 `kdk doctor` 体检
- [Web Dashboard 使用指南](./docs/user/dashboard-guide.zh-CN.md) — 简洁/专业双模式、首次配置向导、页面导览、流式输出、改动回滚与六大工作区
- [模型后端与外部 Worker 指南](./docs/user/models-and-workers.zh-CN.md) — 多 Key 模型池、CLI/ACP 接入与三层健康状态
- [角色与工作流实战手册](./docs/user/roles-and-workflows.zh-CN.md) — 内置角色、通用/运维助手协作、群聊团队与 DAG 编排
- [多节点联邦部署](./docs/user/multi-node-federation.zh-CN.md) · [Cloudflare/Tailscale 公网 Hub](./docs/user/cloudflare-tailscale-hub.md) · [系统升级管理](./docs/user/upgrade-management.zh-CN.md)
- [CLI 命令参考](./docs/user/cli-reference.zh-CN.md) · [配置说明](./docs/user/configuration.zh-CN.md) · [故障排查手册](./docs/user/troubleshooting.zh-CN.md)

### 研发设计与架构文档（[`docs/dev/`](./docs/dev/README.md)）
- [研发模块设计总索引](./docs/dev/README.md) · [一页架构导览](./docs/dev/architecture-map.md) · [系统架构设计](./docs/dev/architecture.md)
- [本地开发与发布流程](./docs/dev/development.zh-CN.md) · [统一研发路线图](./docs/dev/roadmap.md) · [Bug 跟踪清单](./docs/dev/bug-tracker.md)
- [外部 AI 宿主集成 Skill（`AGENT_SKILL.md`）](./docs/integrations/AGENT_SKILL.md)

## 致谢与参考开源项目

| 开源项目 | 作者 / 组织 | 许可证 | 在 KestrelDock 中的参考与借鉴方向 |
| :--- | :--- | :--- | :--- |
| **[cursor/plugins — `pstack`](https://github.com/cursor/plugins/tree/main/pstack)** | Lauren Tan (`@poteto`) / Cursor | MIT | 脱盲与跨厂商 Arena 裁判、Pick+Graft 择优嫁接、基于运行实证的对抗审查（`interrogate`）、追加式决策轨迹（Decision Trail）与事件流防造假核查、写者/验证者分离与门禁放宽会签、项目级实证验证契约与 Feature Map、全局推理预算档位、提示词反膨胀审计以及核心并发状态机 TLA+ 形式化规格（P48）。 |
