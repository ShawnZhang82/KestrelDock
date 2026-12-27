# Web Dashboard 控制平面使用指南

[English](./dashboard-guide.md) | [简体中文](./dashboard-guide.zh-CN.md) · [← 文档总索引](../README.md)

KestrelDock Web Dashboard 是内置的零构建双语控制平面，用于一站式管理会话、角色与 Agent、工作流、模型与 API Key、外部 Worker、联邦节点巡检和集群在线升级。

## 1. 启动与访问

```bash
# 默认绑定本机回环地址（个人使用推荐）
kdk web

# 指定端口
kdk web --port 8787
```

在浏览器打开 `http://127.0.0.1:8787`，可通过顶部语言切换按钮实时切换 **简体中文 / English**。

> **安全提示：** 建议保持 `kdk web` 监听在 `127.0.0.1`，访问远端 Hub 时使用 SSH 端口转发（`ssh -L 8787:127.0.0.1:8787 user@hub`）或受控隧道。若显式开启远程访问（`allowRemote=true`），所有 `/api/*` 接口将强制校验 Bearer 鉴权与平台管理员权限。

## 2. 顶部栏与 Hub 节点切换器

- **节点切换器（Hub Node Switcher）**：在「全网总览」与任意已注册节点（`kdk-hub`、Linux VPS、Windows、macOS 节点）间快速切换，查看实时健康、能力快照、指标与日志。切换节点仅改变视图上下文，不会扩大任何权限。
- **新版本提示徽标**：检测到 GitHub 新 Release 时自动在顶部提示。

## 3. 核心功能区一览

### 指挥中心（`Command Center`）
- 与自定义 Agent 进行多轮对话式任务指派（租户隔离的对话线程，对话结束后自动归纳沉淀持久化记忆）。
- 一键编排 **多 Agent 协作团队（Team：`sequential` / `parallel` / `debate`）** 或发起 **多团队竞争择优（`compete`）**，通过跨节点共享 **Blackboard（黑板）** 协同收敛结果。
- 当 Agent 在对话中触发白名单内的已发布工作流时，可直接在对话流中查看运行进展并点击 **内联审批（通过 / 驳回）**。

### 会话中心（`Sessions`）
- 按 **置顶（Pinned）**、**日常会话（Daily）**、**项目会话（Project）**、**已归档（Archived）** 分组管理任务历史。
- 点击任意会话可查看完整任务时间线、完成度徽标（`complete` / `partial` / `context_only`）与产物预览。
- 支持在会话内直接追加派发任务（`Continue`），或一键 **升级为项目（Promote to Project）**，将日常会话固化到 `~/.kestreldock/projects/`。
- **删除并清理文件**会删除会话，并将运行文件、产物、输出镜像、日志和对话记录移入隔离区，同时保留解除关联的任务与事件记录。**彻底删除**还会删除会话拥有的数据库记录，这些数据库记录不可恢复。
- 两种模式都会预检任务数、文件数和字节数，拒绝包含活跃或待审批任务的会话，并保护项目源码及被 Workflow 引用的产物。文件在 Lifecycle 配置的保留期内可恢复，到期后才清除。对于绑定其他节点的会话，文件清理会返回冲突，不会声称已删除远端文件。

### 角色、Agent 工作室与定时调度（`Agent Studio` & `Schedules`）
- **Role 优先视图**：默认展示 7 大内置领域分组（18 个角色）、标准化共享技能库（`roles/_skills/`）及 `~/.kestreldock/roles/` 自定义角色，一眼查看权限等级、沙箱档位、`data_policy` 及允许的 Worker 列表。
- **全栈自定义 Agent**：可将任意 Role 提升或新建为受控 Agent，独立配置 **Soul 提示词**、额外共享技能、**Agent 级 MCP 绑定与调用预算**、**持久化记忆（`episodic`/`semantic`/`procedural` 查看与编辑）** 以及 **允许触发的工作流白名单（`allowed_workflows`）**。
- **常驻定时任务（`Schedules`）**：配置 Cron / 固定间隔 / 单次触发的常驻 Agent 日常巡检与周期任务，支持手动立即触发与历史追踪。
- **治理面板（可折叠）**：管理自定义 Agent 的版本发布（`register` / `activate` / `rollback` / `deprecate`）、灰度策略，并使用 **路由模拟器（Route Simulator）** 提前测试路由命中结果。

### 工作流工作室（`Workflow Studio`）
- 浏览内置模板与已发布工作流，可视化编排与编辑包含 `agent`、`worker_tool`、`team`（原生多 Agent 协作）、`quality_gate` 与 `approval` 节点的多阶段 DAG。
- 内置自动布局 **SVG 拓扑图**、实时契约校验以及 `draft → publish → rollback` 版本生命周期控制。
- **集群就绪与工具协同**：查看各节点缺失依赖（`binary.*`、`tool.custom.*`、`font.cjk`、Worker 就绪状态），一键将 Hub 自定义工具增量同步到节点（`sync-tools`），或把节点开发的新工具回流到 Hub（`pull-tool`）。
- **`.kdkwf` 分享与隔离导入**：导出自动脱敏的工作流包，并通过三步隔离审核向导（源码检查 → 外网访问检查 → 依赖预检）安全导入他人分享的工作流。
- **运行控制台与三门禁审批**：提交参数化运行（内置硬件/波次感知调度与低配 VPS 并发节流）、查看各阶段实际执行节点与完成度、追踪工件血缘，并基于结构化 `approvalContext` 预览审批材料，支持 **通过**、**驳回**、指定阶段返工（`redo_stages`）及参数覆盖（`input_overrides`）。

### 节点运维与升级（`Node Ops`）
1. **健康与熔断器（Health & Circuits）**：展示每个节点的在线状态、版本漂移、熔断状态以及 **三层健康徽标**：
   - **Node**：`就绪` / `降级` / `离线`
   - **Tool**：`已验活` / `降级` / `繁忙` / `不可用` / `未测`
   - **Worker**：`推理已验真` / `仅连通未验真` / `部分可用` / `不可用` / `无需模型`
   - 节点触发熔断时可一键点击 **「复位熔断器并重测」**。
2. **发布升级（Release Upgrade）**：检测 GitHub 最新版本、演练升级计划（查看哪些节点走 `federation_agent` 托管升级、哪些开发节点被保护跳过），确认后触发金丝雀与全网滚动升级。
3. **能力快照与匹配器**：查看各节点实时探针数据，使用交互式 **能力匹配器** 验证任意硬约束/软偏好会命中哪些节点。

### 模型与外部 Worker
- **Models & API Keys**：可视化编辑 `~/.kestreldock/backends.yaml`（`0600` 权限），配置多 Key 轮换池（内置 NVIDIA NIM、Groq 预设，也支持 oMLX/vLLM/Ollama/OpenAI 兼容接口）、单模型启停开关、回退链与手动触发推理验真探活。
- **External Workers**：管理 Claude Code、Codex、Kimi、Hermes、Gemini CLI 等外部 CLI/ACP Worker，配置推理模式（`kdk_backend` / `local_backend` / `self_managed_cloud`）、查看 L1/L2/ACP 鉴权状态与冷却倒计时，并可按需点击 **L3 实测冒烟（Live Smoke Test）**。

### 任务、代码审批与运维事件
- **Writer 审批流**：查看隔离 Git worktree 产出的 `patch.diff`，审核无误后再点击 **批准合并**。
- **事件与告警中心**：查看去重后的运维事件、结构化日志、监控指标和受控运维建议。

## 相关指南

- [快速开始](./getting-started.zh-CN.md)
- [模型后端与外部 Worker 指南](./models-and-workers.zh-CN.md)
- [角色与工作流实战手册](./roles-and-workflows.zh-CN.md)
- [系统升级与发布管理](./upgrade-management.zh-CN.md)
- [故障排查手册](./troubleshooting.zh-CN.md)
