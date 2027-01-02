# KestrelDock 研发设计总索引与排障定位表（v0.16.1+）

> **目标**：帮助开发者和 AI 协作者在 **30 秒内** 从任意“故障症状 / 错误码 / 功能需求”精确定位到设计原理文档与真实源码文件。
> 当前 `v0.16.1+` 主干下 `dispatcher/` 共 **250** 个 `.ts` 源码文件（含 P57 模块化拆分子域、P58 流式输出/回滚/远程运维、P59 `.kdk/` 扩展、P60 开箱引导与 `kdk update` 命令），最新一页纸目录导览请优先查看 [`architecture-map.md`](./architecture-map.md)。下方第 3 节保留各专题的历史基线归属导航以便追溯。v3 前端源码位于 `web/src/`（Vite + Preact + TypeScript，构建产物在 `dist/web/`）。

---

## 1. 设计文档地图（8 份核心工程文档）

| 专题文档 | 覆盖范围 | 对应子树规模（约） |
| :--- | :--- | :---: |
| [系统总架构设计](./architecture.md) | 四层可插拔抽象、Core/Backends/Pro/Web 分层、发行版分级、端到端派发流与核心安全红线（含会话归属与领域协作权限不变量） | 总览（195 文件） |
| [调度器、安全边界与入口层设计](./dispatcher-and-security.md) | `KestrelDockDispatcher` 与模块化服务拆分、SQLite 仓储分层（`core/store/*`）、权限与路径门禁、角色/共享 Skill、并发调度、MCP / Remote OAuth、Worktree 与会话清理 | core 子集 |
| [模型后端、Worker 路由与三层就绪设计](./worker-routing-and-readiness.md) | `oMLX`/`OpenAI-compat`、多 Key 弹性路由、`ModelProber`、`LoopbackProxy`、Worker 推理模式强校验、P29 三层就绪、内置/外部适配器 | backends+adapters 16 |
| [Agent 运行时、多 Agent 协作与常驻调度设计](./agent-runtime-and-registry.md) | Agent Registry V2、Agent 级 MCP、能力画像与路由、P14 `dispatcher/pro/` 执行编排、P35–P40 常驻定时与多 Agent 协作/记忆、P44 运维管家、**P45 领域专属助手同会话转交标准接入规范** | 核心 Agent 模块群 |
| [工作流平台、审批门禁与弹性调度设计](./workflow-platform-design.md) | P11.4/P15 DAG 引擎、版本管理、质量门禁、三门禁审批、原生 `team` 阶段、P21 `.kdkwf` 便携包、P24 工具同步、`v0.11.0` 硬件波次调度与低配 VPS 并发节流 | 13 |
| [多节点联邦、能力匹配与 Hub 托管发布设计](./federation-and-deployment.md) | 多节点联邦与能力信封、宿主机能力探测与匹配、P26 `DeploymentCore` / Watchdog / 滚动升级、签名发布包缓存 | 26 |
| [跨平台沙箱与操作系统抽象设计](./sandboxes-and-platforms.md) | Linux (`bwrap` + `LinuxInferenceBroker`)、macOS (`sandbox-exec`)、Windows (`windows_restricted`)、Docker、路径逃逸防御与清理 | 9 |
| [可观测性、数据资产、生命周期与 Web Dashboard 设计](./observability-assets-and-lifecycle.md) | 日志/指标/诊断、事件→事故→提案→Runbook 闭环、Run Data Assets 与签名下载、磁盘压力生命周期治理、模块化 Web Dashboard（10 路由 + 17 视图 + Command Center） | 58 |

配套工程文档：
- [模块架构与目录导览图（v0.16.1+ 一页速查）](./architecture-map.md)
- [开发与测试指南](./development.zh-CN.md)（[English](./development.md)）
- [提示词编写规范与 SOUL.md 指南](./prompt-engineering-guidelines.md)
- [权限档位（Permission Profile）与分层职责设计](./permission-profiles-design.md)
- [P48 工程严谨度、实证验证与多模型治理增强设计](./p48-rigor-verification-and-governance.md)
- [现行研发路线图（精简版）](./roadmap.md)（历史逐项清单与完整变更日志见 [`docs/archive/roadmap-history-2026-12.md`](../archive/roadmap-history-2026-12.md)）
- [Bug 与修复跟踪记录](./bug-tracker.md)

---

## 2. 排障快速定位表（按症状 / 错误码反查源码）

| 常见症状 / 错误码 | 对应设计文档 | 首查源码文件 |
| :--- | :--- | :--- |
| `PolicyViolationError` / 权限或工具被拒 | [调度器与安全边界](./dispatcher-and-security.md) | `dispatcher/core/policy.ts`, `dispatcher/core/tenant-scope.ts` |
| 路径越界 / `SandboxPathValidationError` / NTFS Junction 失败 | [跨平台沙箱](./sandboxes-and-platforms.md) | `dispatcher/platforms/sandbox-paths.ts`, `dispatcher/core/policy.ts` |
| `tool_sandbox_unavailable` / `Tool Ready = unavailable` | [跨平台沙箱](./sandboxes-and-platforms.md) / [三层就绪](./worker-routing-and-readiness.md) | `dispatcher/core/tool-readiness-prober.ts`, `dispatcher/platforms/{linux,macos,windows,docker}.ts` |
| `bound_model_inference_failed` / `429` 未回退 / `<think>` 截断 | [模型后端与三层就绪](./worker-routing-and-readiness.md) | `dispatcher/backends/resilient-router.ts`, `openai-compat.ts`, `model-prober.ts` |
| `invalid_worker_inference` / 外部 Worker 推理模式冲突 | [模型后端与三层就绪](./worker-routing-and-readiness.md) | `dispatcher/core/worker-inference.ts`, `dispatcher/backends/loopback-proxy.ts` |
| 降级结果未标注或零模型降级行为异常 | [模型后端与三层就绪](./worker-routing-and-readiness.md) | `dispatcher/core/zero-model-fallback.ts`, `post-pipeline.ts` |
| `coding/writer` 补丁审批冲突或孤儿 worktree 残留 | [调度器与安全边界](./dispatcher-and-security.md) | `dispatcher/core/project-manager.ts`, `task-recovery.ts` |
| 远端 MCP / OAuth 返回 `401` 或 Refresh Token 失效 | [调度器与安全边界](./dispatcher-and-security.md) | `dispatcher/core/remote-server.ts`, `secret-hygiene.ts` |
| Agent 委派环路 / 契约或结果校验失败 | [Agent 运行时与协作调度](./agent-runtime-and-registry.md) | `dispatcher/pro/{delegation-guard,task-contract,result-verifier,agent-execution-fabric}.ts` |
| Agent 共享技能加载失败 / MCP 工具预算超限 / 持久化记忆越权 | [调度器与安全边界](./dispatcher-and-security.md) / [Agent 运行时](./agent-runtime-and-registry.md) | `dispatcher/core/skills.ts`, `agent-memory-consolidator.ts`, `dispatcher/core/store/team-repository.ts` |
| 多 Agent 协作/竞争（Team/Compete）或常驻定时任务未触发 | [Agent 运行时与协作调度](./agent-runtime-and-registry.md) | `dispatcher/core/{agent-team-service,agent-scheduler,cron-parser}.ts`, `dispatcher/core/store/schedule-repository.ts` |
| 工作流低配 VPS 超时 / 节点扎堆 / 审批上下文或 `team` 递归环路 | [工作流平台设计](./workflow-platform-design.md) | `dispatcher/pro/workflow-definition.ts`, `dispatcher/core/workflow-coordinator.ts`, `workflow-template.ts` |
| 工作流报 `no_eligible_candidate` 或工具不同步 | [工作流平台设计](./workflow-platform-design.md) | `dispatcher/core/workflow-coordinator.ts`, `node-capability-matching.ts`, `custom-tools.ts` |
| `.kdkwf` 导入导出校验失败或被安全清洗拦截 | [工作流平台设计](./workflow-platform-design.md) | `dispatcher/pro/workflow-bundle.ts`, `dispatcher/web/routes/workflows.ts` |
| 节点 `deployment_runtime.managed = false` 或托管升级失败 | [多节点联邦与发布](./federation-and-deployment.md) | `dispatcher/core/deployment-{core,profile,migration,rollout}.ts`, `dispatcher/core/dispatcher/fleet-deployment-service.ts` |
| 内网节点从 Hub 拉取缓存发布包报 `403`/超时 | [多节点联邦与发布](./federation-and-deployment.md) | `dispatcher/core/release-download-grant.ts`, `release-updater.ts` |
| 产物下载失败 / 会话清理拒绝 / 磁盘高水位未回收 | [可观测性与生命周期](./observability-assets-and-lifecycle.md) | `dispatcher/core/{run-asset-registry,artifact-download-token,lifecycle-manager,session-deletion-service}.ts` |
| Web Dashboard / Command Center 视图或 API 路由报错 | [可观测性与生命周期](./observability-assets-and-lifecycle.md) | `dispatcher/web/server.ts`, `dispatcher/web/routes/*.ts`, `web/src/App.tsx`, `web/src/features/`（各工作台 Preact 面板） |
| 运维问题未转交运维管家 / 专家追问意外新开对话 / 会话删除 409 | [Agent 运行时与协作](./agent-runtime-and-registry.md#25-领域专属助手协作与通用助手转交标准模式) | `dispatcher/core/ops-consult.ts`, `dispatcher/core/agent-team-service.ts`, `dispatcher/core/store/team-repository.ts`, `dispatcher/core/chat-session-sync.ts` |
| 工作流卡片串入空对话、工作流无会话归属或删除后残留 `workflow_runs` | [工作流平台设计](./workflow-platform-design.md) / [Agent 运行时 §2.5.4](./agent-runtime-and-registry.md) | `dispatcher/core/workflow-coordinator.ts` (`resolveSessionForNewRun`), `dispatcher/core/store/workflow-repository.ts`, `dispatcher/core/session-deletion-service.ts`, `web/src/lib/chat-workflow-scope.ts` |
| 托管快照把非托管开发机误报为 `managed=true` | [多节点联邦与发布](./federation-and-deployment.md) | `dispatcher/core/ops-fleet-service.ts` (`resolveNodeDeploymentInfo` — 检查是否命中 `not-configured` 占位档案未回退探针 `deployment_runtime.managed`) |
| 首次安装假就绪 / `kdk setup` / 向导配通失败 / `.kdk/` 未生效 | [模块架构导览图](./architecture-map.md) | `dispatcher/core/onboarding-service.ts`, `dispatcher/cli/onboarding-commands.ts`, `dispatcher/core/project-extensions.ts`, `web/src/hooks/useOnboarding.ts` |
| 流式正文卡住、工作区 Diff/回滚 409 或冲突 | [模块架构导览图](./architecture-map.md) | `dispatcher/core/live-text-stream.ts`, `dispatcher/core/run-file-journal.ts`, `dispatcher/web/sse.ts`, `dispatcher/web/routes/tasks-traces.ts` |

---

## 3. 源码文件归属索引（按目录字母序）

各子树在 `v0.14.0` 的精确 `.ts` 文件计数如下（合计 **195**，与 `architecture.md` §2 一致）：

| 子树 | 文件数 | 备注 |
| :--- | :---: | :--- |
| `dispatcher/cli/` + `dispatcher/runtime.ts` | 2 | 1 个 CLI 入口 + 1 个运行时组装 |
| `dispatcher/config/` | 1 | `ops-workflows-definitions.ts` 内置运维工作流定义 |
| `dispatcher/core/`（含 `core/dispatcher/` 8 个、`core/store/` 14 个） | 137 | 顶层 `core/` 115 个（含 `ops-consult.ts`、`ops-*`、`chat-session-sync.ts` 等） |
| `dispatcher/backends/` | 6 | 推理后端与弹性路由 |
| `dispatcher/adapters/` | 10 | Worker 适配器与确定性工具 |
| `dispatcher/platforms/` | 9 | 沙箱平台抽象 |
| `dispatcher/pro/` | 14 | Agent / Workflow Execution Fabric |
| `dispatcher/web/`（含 `routes/` 11 个） | 16 | 顶层 5 个 + 11 个 REST 路由模块（旧 `web/ui*` TypeScript 视图已删除，前端在 `web/src/`） |
| **合计** | **195** | |

### 3.1 `dispatcher/` 根入口与 `dispatcher/cli/`（2 文件）
- `dispatcher/runtime.ts` → [调度器、安全边界与入口层](./dispatcher-and-security.md)
- `dispatcher/cli/index.ts` → [调度器、安全边界与入口层](./dispatcher-and-security.md)

### 3.2 `dispatcher/adapters/`（当前 10 文件；下方列主要文件）
全部归属 → [模型后端、Worker 路由与三层就绪](./worker-routing-and-readiness.md)：
- `dispatcher/adapters/cli-worker.ts`
- `dispatcher/adapters/generic-agent.ts`
- `dispatcher/adapters/hybrid-two-stage.ts`
- `dispatcher/adapters/index.ts`
- `dispatcher/adapters/office-ooxml.ts`
- `dispatcher/adapters/ops-deployment-tools.ts`
- `dispatcher/adapters/pi-worker.ts`
- `dispatcher/adapters/tool-worker.ts`
- `dispatcher/adapters/workspace-tools.ts`

### 3.3 `dispatcher/backends/`（6 文件）
全部归属 → [模型后端、Worker 路由与三层就绪](./worker-routing-and-readiness.md)：
- `dispatcher/backends/index.ts`
- `dispatcher/backends/loopback-proxy.ts`
- `dispatcher/backends/model-prober.ts`
- `dispatcher/backends/omlx.ts`
- `dispatcher/backends/openai-compat.ts`
- `dispatcher/backends/resilient-router.ts`

### 3.4 `dispatcher/platforms/`（9 文件）
全部归属 → [跨平台沙箱与操作系统抽象](./sandboxes-and-platforms.md)：
- `dispatcher/platforms/docker.ts`
- `dispatcher/platforms/generic.ts`
- `dispatcher/platforms/index.ts`
- `dispatcher/platforms/linux-inference-broker.ts`
- `dispatcher/platforms/linux.ts`
- `dispatcher/platforms/macos.ts`
- `dispatcher/platforms/sandbox-cleanup.ts`
- `dispatcher/platforms/sandbox-paths.ts`
- `dispatcher/platforms/windows.ts`

### 3.5 `dispatcher/pro/`（14 文件）
- **Agent Execution Fabric（7 文件）** → [Agent 运行时、注册表与 Execution Fabric](./agent-runtime-and-registry.md)：
  - `dispatcher/pro/index.ts`
  - `dispatcher/pro/agent-execution-fabric.ts`
  - `dispatcher/pro/agent-runtime-state.ts`
  - `dispatcher/pro/context-assembler.ts`
  - `dispatcher/pro/delegation-guard.ts`
  - `dispatcher/pro/result-verifier.ts`
  - `dispatcher/pro/task-contract.ts`
- **Workflow Platform Engine（7 文件）** → [工作流平台、版本化与跨节点协同](./workflow-platform-design.md)：
  - `dispatcher/pro/artifact-lineage.ts`
  - `dispatcher/pro/quality-gates.ts`
  - `dispatcher/pro/workflow-bundle.ts`
  - `dispatcher/pro/workflow-definition.ts`
  - `dispatcher/pro/workflow-platform-engine.ts`
  - `dispatcher/pro/workflow-runtime-policy.ts`
  - `dispatcher/pro/workflow-versioning.ts`

### 3.6 `dispatcher/web/`（当前 16 文件：5 顶层 + 11 路由）+ 前端 Preact 源码 `web/src/`

`dispatcher/web/` 下现有 **15 个 TypeScript 文件**，全部归属 → [可观测性、数据资产、生命周期与 Web Dashboard](./observability-assets-and-lifecycle.md)：
- **核心 HTTP / 鉴权 / SSE / 静态托管（5 文件）**：`dispatcher/web/auth.ts`, `dispatcher/web/http.ts`, `dispatcher/web/server.ts`, `dispatcher/web/sse.ts`, `dispatcher/web/static-assets.ts`
- **模块化 REST 路由（`dispatcher/web/routes/` — 10 文件）**：`dispatcher/web/routes/agents.ts`, `dispatcher/web/routes/gateway-projects-sessions.ts`, `dispatcher/web/routes/nodes.ts`, `dispatcher/web/routes/observability.ts`, `dispatcher/web/routes/roles-workers.ts`, `dispatcher/web/routes/schedules.ts`, `dispatcher/web/routes/system-fleet.ts`, `dispatcher/web/routes/tasks-traces.ts`, `dispatcher/web/routes/teams.ts`, `dispatcher/web/routes/workflows.ts`

Dashboard v3 前端源码位于 `web/src/`（Vite + Preact + TypeScript，构建输出到 `dist/web/` 由 `server.ts` 托管；旧 `dispatcher/web/ui.ts` 与 `dispatcher/web/ui/` 已在 Phase 4B 删除）。

### 3.7 `dispatcher/core/`（当前 137 文件：顶层 115 + `dispatcher/` 8 + `store/` 14；下方为主要分组代表清单，新增分组见专题文档 §1）

- **调度器、安全、入口与 SQLite 仓储分层（37 文件）** → [调度器、安全边界与入口层](./dispatcher-and-security.md)：
  - 顶层（24）：`dispatcher/core/config.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/edition-profile.ts`, `dispatcher/core/installer.ts`, `dispatcher/core/mcp-client-pool.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/core/mcp-tool-groups.ts`, `dispatcher/core/policy.ts`, `dispatcher/core/prefix.ts`, `dispatcher/core/project-manager.ts`, `dispatcher/core/registry.ts`, `dispatcher/core/remote-server.ts`, `dispatcher/core/role-layers.ts`, `dispatcher/core/role-manager.ts`, `dispatcher/core/scheduler.ts`, `dispatcher/core/schema-validator.ts`, `dispatcher/core/secret-hygiene.ts`, `dispatcher/core/session-deletion-service.ts`, `dispatcher/core/skills.ts`, `dispatcher/core/state-store.ts`, `dispatcher/core/task-recovery.ts`, `dispatcher/core/tenant-scope.ts`, `dispatcher/core/types.ts`, `dispatcher/core/version.ts`
  - 调度子服务（2）：`dispatcher/core/dispatcher/task-execution-engine.ts`, `dispatcher/core/dispatcher/worktree-approval-service.ts`
  - SQLite 仓储分层（11）：`dispatcher/core/store/agent-workflow-repository.ts`, `dispatcher/core/store/artifact-store.ts`, `dispatcher/core/store/metrics-repository.ts`, `dispatcher/core/store/operations-repository.ts`, `dispatcher/core/store/schedule-repository.ts`, `dispatcher/core/store/schema.ts`, `dispatcher/core/store/session-repository.ts`, `dispatcher/core/store/sqlite-helpers.ts`, `dispatcher/core/store/task-repository.ts`, `dispatcher/core/store/team-repository.ts`, `dispatcher/core/store/workflow-repository.ts`
- **模型池、Worker 路由与三层健康（10 文件）** → [模型后端、Worker 路由与三层就绪](./worker-routing-and-readiness.md)：
  - `dispatcher/core/backend-store.ts`, `dispatcher/core/post-pipeline.ts`, `dispatcher/core/role-fallback-plans.ts`, `dispatcher/core/tool-readiness-prober.ts`, `dispatcher/core/worker-candidates.ts`, `dispatcher/core/worker-health.ts`, `dispatcher/core/worker-inference.ts`, `dispatcher/core/worker-log.ts`, `dispatcher/core/worker-registry.ts`, `dispatcher/core/zero-model-fallback.ts`
- **Agent 注册表、多 Agent 协作、常驻调度与质量指标（11 文件）** → [Agent 运行时、多 Agent 协作与常驻调度](./agent-runtime-and-registry.md)：
  - 顶层（9）：`dispatcher/core/agent-capability-profile.ts`, `dispatcher/core/agent-memory-consolidator.ts`, `dispatcher/core/agent-quality-metrics.ts`, `dispatcher/core/agent-registry.ts`, `dispatcher/core/agent-routing.ts`, `dispatcher/core/agent-scheduler.ts`, `dispatcher/core/agent-team-service.ts`, `dispatcher/core/cron-parser.ts`, `dispatcher/core/execution-fabric-hook.ts`
  - 调度子服务（2）：`dispatcher/core/dispatcher/agent-operations-service.ts`, `dispatcher/core/dispatcher/execution-fabric-service.ts`
- **工作流协调、模板渲染与自定义工具（6 文件）** → [工作流平台、审批门禁与弹性调度](./workflow-platform-design.md)：
  - 顶层（5）：`dispatcher/core/agent-workflow.ts`, `dispatcher/core/custom-tools.ts`, `dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/workflow-platform-hook.ts`, `dispatcher/core/workflow-template.ts`
  - 调度子服务（1）：`dispatcher/core/dispatcher/agent-workflow-runner.ts`
- **联邦、能力匹配与托管部署（26 文件）** → [多节点联邦、能力匹配与 Hub 托管发布](./federation-and-deployment.md)：
  - 顶层（25）：`dispatcher/core/agent-deployment-handler.ts`, `dispatcher/core/deployment-adapters.ts`, `dispatcher/core/deployment-core.ts`, `dispatcher/core/deployment-drivers.ts`, `dispatcher/core/deployment-migration.ts`, `dispatcher/core/deployment-profile.ts`, `dispatcher/core/deployment-rollout.ts`, `dispatcher/core/deployment-strategy.ts`, `dispatcher/core/deployment-transport.ts`, `dispatcher/core/device-identity.ts`, `dispatcher/core/federation-capability-envelope.ts`, `dispatcher/core/federation-principal.ts`, `dispatcher/core/fleet-ops.ts`, `dispatcher/core/fleet-rollout-scheduler.ts`, `dispatcher/core/node-capabilities.ts`, `dispatcher/core/node-capability-matching.ts`, `dispatcher/core/node-capability-probes.ts`, `dispatcher/core/node-capability-query.ts`, `dispatcher/core/node-capability-requirements.ts`, `dispatcher/core/node-capability-sources.ts`, `dispatcher/core/node-federation.ts`, `dispatcher/core/release-download-grant.ts`, `dispatcher/core/release-pointer.ts`, `dispatcher/core/release-updater.ts`, `dispatcher/core/resource-profile.ts`
  - 调度子服务（1）：`dispatcher/core/dispatcher/fleet-deployment-service.ts`
- **可观测性、数据资产与生命周期治理（22 文件）** → [可观测性、数据资产、生命周期与 Web Dashboard](./observability-assets-and-lifecycle.md)：
  - 顶层（21）：`dispatcher/core/artifact-download-token.ts`, `dispatcher/core/backup-manager.ts`, `dispatcher/core/benchmark.ts`, `dispatcher/core/diagnostics.ts`, `dispatcher/core/lifecycle-fleet-manager.ts`, `dispatcher/core/lifecycle-manager.ts`, `dispatcher/core/lifecycle-policy.ts`, `dispatcher/core/log-manager.ts`, `dispatcher/core/metrics.ts`, `dispatcher/core/operation-proposal-policy.ts`, `dispatcher/core/operation-proposals.ts`, `dispatcher/core/operation-runbooks.ts`, `dispatcher/core/operations-events.ts`, `dispatcher/core/operations-incidents.ts`, `dispatcher/core/run-asset-registry.ts`, `dispatcher/core/runtime-hygiene.ts`, `dispatcher/core/scaling-recommendations.ts`, `dispatcher/core/storage-alert-manager.ts`, `dispatcher/core/storage-fleet-growth.ts`, `dispatcher/core/storage-forecast.ts`, `dispatcher/core/storage-snapshot.ts`
  - 调度子服务（1）：`dispatcher/core/dispatcher/observability-service.ts`
