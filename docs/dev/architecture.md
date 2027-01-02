# KestrelDock 系统总架构设计（v0.16.2+）

> **定位**：面向 KestrelDock 研发与维护者的总览架构文档。需要按模块或错误码直接定位最新 `v0.16.2+`（250 个 `.ts` 源码文件）结构时，请优先配合查阅 [一页架构导览图](./architecture-map.md) 与 [研发设计总索引与排障定位表](./README.md)。

---

## 1. 设计目标与四层可插拔抽象（Four-Layer Pluggable Abstraction）

KestrelDock 是一个面向多端、多节点、多模型后端的受控 AI 任务调度与 Agent/Workflow 执行平台。整个系统建立在清晰的 **four-layer pluggable abstraction**（四层可插拔抽象）之上，确保上层业务角色、推理后端、操作系统沙箱与执行器之间完全解耦：

1. **InferenceBackend 层（推理后端抽象）** — `dispatcher/backends/*`
   - 统一封装 `oMLX`、标准 `OpenAI-compatible`（Ollama / vLLM / LM Studio / NVIDIA NIM / OpenRouter / 云端兼容接口），并通过 `ResilientBackendRouter`、`ModelProber` 与 `LoopbackProxy` 提供多 Key/多模型自动切换、实时探活、`<think>` 推理截断检测以及面向外部 Worker 的本机回环代理。
2. **Logical Capability 层（逻辑能力与角色注册抽象）** — `dispatcher/core/{role-manager,role-layers,registry,agent-registry,agent-capability-profile}.ts`
   - 上层调用方与工作流只声明逻辑能力（`reasoning` / `fast_coding` / `vision` / `tool_only`）和业务角色（7 组 18 角色），不直接耦合某个节点的物理模型名或硬件型号。
3. **PlatformProvider 层（跨平台操作系统沙箱抽象）** — `dispatcher/platforms/*`
   - 统一屏蔽 Linux（`bwrap` + `LinuxInferenceBroker` / `docker`）、macOS（`sandbox-exec`）、Windows（`windows_restricted` Job Objects）以及通用降级模式（`generic`）的进程隔离、文件系统边界和清理差异。
4. **WorkerAdapter 层（任务执行器抽象）** — `dispatcher/adapters/*`
   - 统一调度内置 `ToolWorker`（确定性工具 / 零模型执行）、`GenericAgentAdapter`、`HybridTwoStageAdapter`、`PiWorkerAdapter`、`CliWorkerAdapter`，以及 `OfficeOOXML`、`WorkspaceTools`、`OpsDeploymentTools` 等专业能力适配器。

---

## 2. 总体分层与代码目录边界（Core / Backends / Pro / Web）

KestrelDock（截至 `v0.16.2` 主干 `dispatcher/` 共 **250** 个 TypeScript 源码文件；下图标注为 `v0.14.0` 架构基线分布，P57–P60 新增子域与模块边界详见 [`architecture-map.md`](./architecture-map.md)）按职责划分为核心编排、模型后端、执行适配器、跨平台沙箱、Pro 引擎与 Web 控制台等边界（旧版 TypeScript 内嵌视图已随 v2 退役删除，前端为独立 `web/src/` 下 Vite + Preact 静态工程，REST 路由模块在 `dispatcher/web/routes/`）：

```mermaid
flowchart TD
    Entry["入口层: CLI / MCP Server / Remote HTTPS+OAuth / Web Dashboard"] --> Core["核心编排层: dispatcher/core/ (137 files: 115 core + 8 services + 14 store repos) + runtime.ts"]
    Core --> Backends["推理路由层: dispatcher/backends/ (6 files)"]
    Core --> Adapters["执行器层: dispatcher/adapters/ (10 files)"]
    Core --> Platforms["跨平台沙箱层: dispatcher/platforms/ (9 files)"]
    Core --> Pro["Pro 引擎层: dispatcher/pro/ (14 files)"]
    Entry --> Web["Web 控制台层: dispatcher/web/ (16 files: 5 core + 11 REST routes) + web/src Preact 前端"]
    Core <--> Federation["多节点联邦 / 能力匹配 / Hub 缓存托管升级"]
```

| 目录 | 文件数 | 核心职责 | 对应的详细设计文档 |
| :--- | :---: | :--- | :--- |
| `dispatcher/cli/` + `runtime.ts` + `dispatcher/config/` | 3 | CLI 子命令路由（含 `kdk ops` 等）、统一运行时组装与内置运维工作流定义 | [调度器、安全边界与入口层](./dispatcher-and-security.md) |
| `dispatcher/core/`（含 `dispatcher/`、`store/`） | 137 | 调度器子服务、SQLite 仓储分层、策略门禁、角色/共享 Skill、Agent 协作/领域转交与常驻定时、对话↔会话归属、工作流协调、三层健康、联邦、部署编排、可观测与生命周期 | 按专题拆入 5 份子系统设计文档（见 [总索引](./README.md)） |
| `dispatcher/backends/` | 6 | 推理协议适配器、弹性多模型路由、主动探活、本机回环代理 | [模型后端、Worker 路由与三层就绪](./worker-routing-and-readiness.md) |
| `dispatcher/adapters/` | 10 | 内置/外部 Worker 适配器与确定性工具集（Workspace / OOXML / Ops） | [模型后端、Worker 路由与三层就绪](./worker-routing-and-readiness.md) |
| `dispatcher/platforms/` | 9 | Linux/macOS/Windows/Docker 沙箱提供器、路径穿越防御、沙箱清理 | [跨平台沙箱与操作系统抽象](./sandboxes-and-platforms.md) |
| `dispatcher/pro/` | 14 | Agent Execution Fabric（P14）与 Workflow Platform Engine（P15/P21/P40） | [Agent 运行时与协作调度](./agent-runtime-and-registry.md)、[工作流平台设计](./workflow-platform-design.md) |
| `dispatcher/web/`（含 `routes/`，另前端 `web/src/`） | 16 | 模块化 Web HTTP 服务与 11 个 REST 路由模块；前端为 `web/src/` 下 Vite + Preact 编译的 6 工作区静态控制平面 | [可观测性、数据资产与生命周期](./observability-assets-and-lifecycle.md) |

---

## 3. 版本分级（Edition Profile）与钩子解耦机制

KestrelDock 通过 `dispatcher/core/edition-profile.ts` 定义三个发行分级（`lite` / `standard` / `pro`），并保持 Core 与 Pro 的单向依赖约束：

- **`lite`**：基础本地调度、基础角色、安全策略门禁、最小资源占用（适合边缘轻量节点）。
- **`standard`**：完整本地与多节点联邦、弹性模型路由、基础工作流、运维控制面。
- **`pro`**：激活 `dispatcher/pro/` 中的 Agent Execution Fabric（任务契约、上下文装配、委派守卫、结果校验、运行态快照）与 Workflow Platform Engine（版本控制、运行时策略、产物血缘、质量门禁、`.kdkwf` 便携打包）。

Core 层绝不硬编码依赖 Pro 实现细节，而是通过两处标准 Hook 注册点接入：
- `dispatcher/core/execution-fabric-hook.ts` — 挂载 `dispatcher/pro/agent-execution-fabric.ts`
- `dispatcher/core/workflow-platform-hook.ts` — 挂载 `dispatcher/pro/workflow-platform-engine.ts`

当运行在非 Pro 配置或单元测试精简模式下，Hook 优雅退化而不破坏主调度链路。

---

## 4. 一次任务派发的完整端到端生命周期

```mermaid
sequenceDiagram
    participant Caller as 调用方 (CLI / MCP / Remote / Web)
    participant Policy as Policy & Security (policy.ts)
    participant Disp as KestrelDockDispatcher (dispatcher.ts)
    participant Route as 候选评估 / 联邦匹配
    participant Exec as WorkerAdapter + PlatformProvider
    participant Post as PostPipeline & AssetRegistry

    Caller->>Disp: dispatch(role, project, prompt, options)
    Disp->>Policy: validateDispatchRequest + assertWorkspaceAllowed + assertDataPolicyCompliance
    Disp->>Route: 结合 3 层健康状态 (Node/Tool/Worker) + Role 候选评估
    alt 命中远端联邦节点
        Route->>Exec: node-federation HTTP/Envelope 转发 (dispatch_batch 按节点并发扇出)
    else 本机执行
        Disp->>Exec: ExecutionFabricHook -> Scheduler 排队 -> Sandbox + WorkerAdapter
        Exec-->>Disp: 调用 ResilientBackendRouter / ToolWorker (失败触发回退或 ZeroModelFallback)
    end
    Exec->>Post: 结果校验 / Diff 收集 / RunAssetRegistry 登记 / 指标与事件落盘
    Post-->>Caller: 返回结构化结果、Fulfillment 状态与 Artifact 句柄
```

关键语义保证（P27 / P29）：
- **显式履约语义（Fulfillment Semantics）**：任何降级（例如零模型降级 `zero-model-fallback.ts` 或只读降级）都会在返回结构中显式标注，禁止把未满足要求的降级结果伪装成完整推理成功。
- **三层健康解耦**：`Node Ready`（在线/心跳/协议）、`Tool Ready`（真实沙箱工具探活）、`Worker Ready`（端到端模型推理探活与结果校验）彼此独立，保证无模型节点仍可承接工具任务，且单后端故障不误杀整机。

---

## 5. 架构安全红线（不可破坏的不变量）

修改任何核心模块前，必须确保以下 7 条安全不变量不被破坏（详见 `policy.ts`、`secret-hygiene.ts`、`sandbox-paths.ts`、`tenant-scope.ts`）：

1. **禁止未授权越权覆盖（`assertNoForbiddenOverrides`）**：调用方不得通过请求参数覆写 `permission_level`、沙箱模式或绕过角色允许工具白名单。
2. **工作区路径真实解析（`resolveRealPathOrAncestor` + `sandbox-paths.ts`）**：所有文件读写与工作区挂载必须做 `realpath` 解析，抵御符号链接穿越、Windows NTFS Junction 逃逸与 `..` 路径拼接。
3. **写操作隔离（`coding/writer` Worktree 强隔离）**：默认不直接修改用户当前分支，必须经独立 `git worktree` + 补丁审批（`diff` / `review-patch` / `approve`）。
4. **敏感凭据脱敏（`secret-hygiene.ts`）**：API Key、Bearer Token、OAuth 凭据严禁明文写入日志、错误回包、状态文件或事件流。
5. **租户与联邦最小权限（`tenant-scope.ts` + `federation-capability-envelope.ts`）**：多租户与跨节点调用必须受限在签发的能力信封与主体权限内。
6. **外部 Worker 推理模式强校验（`worker-inference.ts`）**：`kdk_backend`、`local_backend`、`self_managed_cloud` 三种模式互斥且强制校验网络策略与代理配置，防止隐式云端泄漏。
7. **会话归属与领域协作权限隔离（`workflow-coordinator.ts`、`session-deletion-service.ts`、`ops-query-tools.ts`、`ops-consult.ts`）**：
   - 对话线程与其专属 `cht_` 执行会话 1:1 绑定（线程固定 `targetId` 取首条用户消息）；所有对话内任务、工作流、专家转交子任务与工作流必须继承 `chatThreadId` / `sessionId`，禁止落回无归属按天桶。
   - 领域只读运维工具只对 `ops/operator` 角色开放；通用助手不得直接挂载领域运维工具，只能通过目标硬编码、限次的协作工具（`consult_ops_assistant`）调用对应的对话型领域专家，且专家子任务不会反向调回通用助手形成循环。
   - 会话清理/永久删除在任何文件操作前检查非终态任务、待审批项与非终态 `workflow_runs`（`session_has_blockers` 硬阻断），删除文件一律先移入可恢复隔离区而非直接物理删除。

---

## 6. 各子系统详细设计文档导航

- [模块架构与目录导览图（v0.16.2+ 一页速查）](./architecture-map.md)
- [研发设计总索引与排障定位表](./README.md)
- [调度器、安全边界与入口层设计](./dispatcher-and-security.md)
- [模型后端、Worker 路由与三层就绪设计](./worker-routing-and-readiness.md)
- [Agent 运行时、注册表与 Execution Fabric 设计](./agent-runtime-and-registry.md)
- [工作流平台、版本化与跨节点协同设计](./workflow-platform-design.md)
- [多节点联邦、能力匹配与 Hub 托管发布设计](./federation-and-deployment.md)
- [跨平台沙箱与操作系统抽象设计](./sandboxes-and-platforms.md)
- [可观测性、数据资产、生命周期与 Web Dashboard 设计](./observability-assets-and-lifecycle.md)
- [开发与测试指南](./development.zh-CN.md) | [开发路线图](./roadmap.md)
