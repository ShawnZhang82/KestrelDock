# KestrelDock 研发设计总索引与排障定位表（v0.9.6）

> **目标**：帮助开发者和 AI 协作者在 **30 秒内** 从任意“故障症状 / 错误码 / 功能需求”精确定位到设计原理文档与真实源码文件。
> 本索引完整覆盖 `dispatcher/` 下全部 **135 个 TypeScript 源码文件**（100% 映射，无遗漏）。

---

## 1. 设计文档地图（8 份核心工程文档）

| 专题文档 | 覆盖范围 | 源码文件数 |
| :--- | :--- | :---: |
| [系统总架构设计](./architecture.md) | 四层可插拔抽象、Core/Backends/Pro/Web 分层、发行版分级、端到端派发流与 6 条安全红线 | 总览 |
| [调度器、安全边界与入口层设计](./dispatcher-and-security.md) | `KestrelDockDispatcher`、权限与路径门禁、角色三层加载、并发调度、MCP / Remote OAuth、Worktree 与状态恢复 | 24 |
| [模型后端、Worker 路由与三层就绪设计](./worker-routing-and-readiness.md) | `oMLX`/`OpenAI-compat`、多 Key 弹性路由、`ModelProber`、`LoopbackProxy`、Worker 推理模式强校验、P29 三层就绪、内置/外部适配器 | 25 |
| [Agent 运行时、注册表与 Execution Fabric 设计](./agent-runtime-and-registry.md) | Agent Registry V2、能力画像、多维路由与质量指标、P14 `dispatcher/pro/` 执行编排/契约/委派守卫/结果校验 | 12 |
| [工作流平台、版本化与跨节点协同设计](./workflow-platform-design.md) | P11.4/P15 DAG 引擎、版本管理、质量门禁、产物血缘、P21 `.kdkwf` 便携包、P24 自适应调度与自定义工具同步、P28 Hook 收敛 | 11 |
| [多节点联邦、能力匹配与 Hub 托管发布设计](./federation-and-deployment.md) | 多节点联邦与能力信封、宿主机能力探测与匹配、P26 `DeploymentCore` / Watchdog / 滚动升级、v0.9.6 签名发布包缓存 | 25 |
| [跨平台沙箱与操作系统抽象设计](./sandboxes-and-platforms.md) | Linux (`bwrap` + `LinuxInferenceBroker`)、macOS (`sandbox-exec`)、Windows (`windows_restricted`)、Docker、路径逃逸防御与清理 | 9 |
| [可观测性、数据资产、生命周期与 Web Dashboard 设计](./observability-assets-and-lifecycle.md) | 日志/指标/诊断、事件→事故→提案→Runbook 闭环、Run Data Assets 与签名下载、磁盘压力生命周期治理、模块化 Web Dashboard v2 | 29 |

配套工程文档：
- [开发与测试指南](./development.zh-CN.md)（[English](./development.md)）
- [开发路线图](./roadmap.md)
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
| Agent 委派环路 / 契约或结果校验失败 | [Agent 运行时与注册表](./agent-runtime-and-registry.md) | `dispatcher/pro/{delegation-guard,task-contract,result-verifier,agent-execution-fabric}.ts` |
| 工作流报 `no_eligible_candidate` 或工具不同步 | [工作流平台设计](./workflow-platform-design.md) | `dispatcher/core/workflow-coordinator.ts`, `node-capability-matching.ts`, `custom-tools.ts` |
| `.kdkwf` 导入导出校验失败或被安全清洗拦截 | [工作流平台设计](./workflow-platform-design.md) | `dispatcher/pro/workflow-bundle.ts`, `dispatcher/web/server.ts` |
| 节点 `deployment_runtime.managed = false` 或托管升级失败 | [多节点联邦与发布](./federation-and-deployment.md) | `dispatcher/core/deployment-{core,profile,migration,rollout}.ts`, `agent-deployment-handler.ts` |
| 内网节点从 Hub 拉取缓存发布包报 `403`/超时 | [多节点联邦与发布](./federation-and-deployment.md) | `dispatcher/core/release-download-grant.ts`, `release-updater.ts` |
| 产物下载失败 / 磁盘高水位未回收 | [可观测性与生命周期](./observability-assets-and-lifecycle.md) | `dispatcher/core/run-asset-registry.ts`, `artifact-download-token.ts`, `lifecycle-manager.ts` |
| Web Dashboard 某视图异常或接口报错 | [可观测性与生命周期](./observability-assets-and-lifecycle.md) | `dispatcher/web/server.ts`, `dispatcher/web/ui/views/{node-ops,sessions,agent-studio,workflows}.ts` |

---

## 3. 全量 135 个源码文件归属索引（按目录字母序）

### 3.1 `dispatcher/` 根入口与 `dispatcher/cli/`（2 文件）
- `dispatcher/runtime.ts` → [调度器、安全边界与入口层](./dispatcher-and-security.md)
- `dispatcher/cli/index.ts` → [调度器、安全边界与入口层](./dispatcher-and-security.md)

### 3.2 `dispatcher/adapters/`（9 文件）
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

### 3.6 `dispatcher/web/`（8 文件）
全部归属 → [可观测性、数据资产、生命周期与 Web Dashboard](./observability-assets-and-lifecycle.md)：
- `dispatcher/web/server.ts`
- `dispatcher/web/ui.ts`
- `dispatcher/web/ui/shared-client.ts`
- `dispatcher/web/ui/styles.ts`
- `dispatcher/web/ui/views/agent-studio.ts`
- `dispatcher/web/ui/views/node-ops.ts`
- `dispatcher/web/ui/views/sessions.ts`
- `dispatcher/web/ui/views/workflows.ts`

### 3.7 `dispatcher/core/`（87 文件）

- **调度器、安全与入口（22 文件）** → [调度器、安全边界与入口层](./dispatcher-and-security.md)：
  - `dispatcher/core/config.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/edition-profile.ts`, `dispatcher/core/installer.ts`, `dispatcher/core/mcp-client-pool.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/core/mcp-tool-groups.ts`, `dispatcher/core/policy.ts`, `dispatcher/core/prefix.ts`, `dispatcher/core/project-manager.ts`, `dispatcher/core/registry.ts`, `dispatcher/core/remote-server.ts`, `dispatcher/core/role-layers.ts`, `dispatcher/core/role-manager.ts`, `dispatcher/core/scheduler.ts`, `dispatcher/core/schema-validator.ts`, `dispatcher/core/secret-hygiene.ts`, `dispatcher/core/state-store.ts`, `dispatcher/core/task-recovery.ts`, `dispatcher/core/tenant-scope.ts`, `dispatcher/core/types.ts`, `dispatcher/core/version.ts`
- **模型池、Worker 路由与三层健康（10 文件）** → [模型后端、Worker 路由与三层就绪](./worker-routing-and-readiness.md)：
  - `dispatcher/core/backend-store.ts`, `dispatcher/core/post-pipeline.ts`, `dispatcher/core/role-fallback-plans.ts`, `dispatcher/core/tool-readiness-prober.ts`, `dispatcher/core/worker-candidates.ts`, `dispatcher/core/worker-health.ts`, `dispatcher/core/worker-inference.ts`, `dispatcher/core/worker-log.ts`, `dispatcher/core/worker-registry.ts`, `dispatcher/core/zero-model-fallback.ts`
- **Agent 注册表、路由与质量指标（5 文件）** → [Agent 运行时、注册表与 Execution Fabric](./agent-runtime-and-registry.md)：
  - `dispatcher/core/agent-capability-profile.ts`, `dispatcher/core/agent-quality-metrics.ts`, `dispatcher/core/agent-registry.ts`, `dispatcher/core/agent-routing.ts`, `dispatcher/core/execution-fabric-hook.ts`
- **工作流协调与自定义工具（4 文件）** → [工作流平台、版本化与跨节点协同](./workflow-platform-design.md)：
  - `dispatcher/core/agent-workflow.ts`, `dispatcher/core/custom-tools.ts`, `dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/workflow-platform-hook.ts`
- **联邦、能力匹配与托管部署（25 文件）** → [多节点联邦、能力匹配与 Hub 托管发布](./federation-and-deployment.md)：
  - `dispatcher/core/agent-deployment-handler.ts`, `dispatcher/core/deployment-adapters.ts`, `dispatcher/core/deployment-core.ts`, `dispatcher/core/deployment-drivers.ts`, `dispatcher/core/deployment-migration.ts`, `dispatcher/core/deployment-profile.ts`, `dispatcher/core/deployment-rollout.ts`, `dispatcher/core/deployment-strategy.ts`, `dispatcher/core/deployment-transport.ts`, `dispatcher/core/device-identity.ts`, `dispatcher/core/federation-capability-envelope.ts`, `dispatcher/core/federation-principal.ts`, `dispatcher/core/fleet-ops.ts`, `dispatcher/core/fleet-rollout-scheduler.ts`, `dispatcher/core/node-capabilities.ts`, `dispatcher/core/node-capability-matching.ts`, `dispatcher/core/node-capability-probes.ts`, `dispatcher/core/node-capability-query.ts`, `dispatcher/core/node-capability-requirements.ts`, `dispatcher/core/node-capability-sources.ts`, `dispatcher/core/node-federation.ts`, `dispatcher/core/release-download-grant.ts`, `dispatcher/core/release-pointer.ts`, `dispatcher/core/release-updater.ts`, `dispatcher/core/resource-profile.ts`
- **可观测性、数据资产与生命周期治理（21 文件）** → [可观测性、数据资产、生命周期与 Web Dashboard](./observability-assets-and-lifecycle.md)：
  - `dispatcher/core/artifact-download-token.ts`, `dispatcher/core/backup-manager.ts`, `dispatcher/core/benchmark.ts`, `dispatcher/core/diagnostics.ts`, `dispatcher/core/lifecycle-fleet-manager.ts`, `dispatcher/core/lifecycle-manager.ts`, `dispatcher/core/lifecycle-policy.ts`, `dispatcher/core/log-manager.ts`, `dispatcher/core/metrics.ts`, `dispatcher/core/operation-proposal-policy.ts`, `dispatcher/core/operation-proposals.ts`, `dispatcher/core/operation-runbooks.ts`, `dispatcher/core/operations-events.ts`, `dispatcher/core/operations-incidents.ts`, `dispatcher/core/run-asset-registry.ts`, `dispatcher/core/runtime-hygiene.ts`, `dispatcher/core/scaling-recommendations.ts`, `dispatcher/core/storage-alert-manager.ts`, `dispatcher/core/storage-fleet-growth.ts`, `dispatcher/core/storage-forecast.ts`, `dispatcher/core/storage-snapshot.ts`
