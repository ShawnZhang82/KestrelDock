# 工作流平台、审批门禁与弹性调度设计

> **适用场景**：排查工作流 DAG 校验失败、阶段卡死或产物交接丢失、质量门禁与三门禁人工审批异常、原生 `team` 阶段防递归环路、`.kdkwf` 导入导出错误、低配 VPS 超时/节点扎堆、或自定义工具同步失败。
> 本文完整覆盖 P11.4、P15、P21、P24、P28、P34（三门禁标杆工作流）、P40（`team` 阶段与黑板协同）及 **`v0.11.0` 低配 VPS 弹性调度优化**。

---

## 1. 模块边界与源码清单（13 个文件）

### 1.1 Core 层工作流协调、模板渲染、运行器与自定义工具（`dispatcher/core/` — 6 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/core/agent-workflow.ts` | 基础工作流模型、阶段拓扑排序、内置预设工作流与基础执行兼容层（P11.4） |
| `dispatcher/core/workflow-coordinator.ts` | `WorkflowPlatformCoordinator`（P24/P28/P34/P40/`v0.11.0`）：统一编排工作流目录、运行入口、审批上下文捕获与 `redo_stages` 返工、原生 `team` 阶段调用、低配节点单机并发节流、排队感知超时与 `validating` 尾段宽限、超时自动取消远端任务、幂等角色安全 Failover，以及 `sync-tools` / `pull-tool` |
| `dispatcher/core/workflow-platform-hook.ts` | Core ↔ Pro 工作流 Hook（P28 收敛）：统一将 CLI / MCP / Web Dashboard 的工作流调用收敛到 Pro 引擎 |
| `dispatcher/core/workflow-template.ts` | 声明式阶段入参/提示词模板插值解析与上下文注入 |
| `dispatcher/core/custom-tools.ts` | 自定义工具注册、SHA-256 摘要校验、安全脚本加载与跨节点工具清单管理 |
| `dispatcher/core/dispatcher/agent-workflow-runner.ts` | Dispatcher 拆分的 P11.4 临时 Agent 工作流执行子服务 |

### 1.2 Pro 层工作流平台引擎（`dispatcher/pro/` — 7 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/pro/workflow-definition.ts` | 声明式工作流 Schema 解析与静态 DAG 校验（无环检测、阶段依赖引用检查、能力需求校验） |
| `dispatcher/pro/workflow-versioning.ts` | 工作流语义化版本管理（草稿 / 已发布 / 归档、版本不可变快照与回滚） |
| `dispatcher/pro/workflow-platform-engine.ts` | DAG 状态机执行引擎：并行可执行阶段调度、失败重试、条件分支、阶段覆盖执行器（`WorkflowStageExecutorOverride`）与运行持久化 |
| `dispatcher/pro/workflow-runtime-policy.ts` | 阶段级超时、最大重试次数、并发上限、失败降级与审批暂停策略 |
| `dispatcher/pro/artifact-lineage.ts` | 产物血缘追踪（DAG 级输入→阶段→输出产物哈希与上下游依赖图） |
| `dispatcher/pro/quality-gates.ts` | 阶段质量门禁（Schema 门禁、审查角色复核门禁、确定性断言门禁） |
| `dispatcher/pro/workflow-bundle.ts` | **P21 `.kdkwf` 便携包**：打包/解包工作流定义、版本元数据、引用自定义工具脚本与完整性校验和 |

---

## 2. 核心设计原理

### 2.1 P28 Hook 收敛与统一控制面

早期 CLI、MCP 与 Web Dashboard 对工作流存在双路径调用风险。P28 通过 `workflow-platform-hook.ts` + `WorkflowPlatformCoordinator` 将全部入口统一收敛：
- 所有目录查询、校验、发布、启动、状态查看、`.kdkwf` 导入导出以及工具同步都经过 `WorkflowPlatformCoordinator`。
- 运行中每个阶段仍通过回调委托 `KestrelDockDispatcher` 执行真实任务，从而天然复用策略门禁（`policy.ts`）、三层健康度（`worker-health.ts`）与联邦路由（`node-federation.ts`）。

### 2.2 P24 跨节点自适应调度与自定义工具协同

工作流阶段不再强制硬编码 `allowedNodes: ["kdk-hub"]`：

1. **按角色就绪 + 宿主机能力动态匹配**：
   - 推理阶段只声明目标角色与最小推理要求，只要目标节点该角色满足 `Worker Ready`，即可承接（不再因为节点上另一个无关后端离线导致整机 `degraded` 而被拦截）。
   - 渲染/音视频/文档工具阶段声明所需宿主机能力（如 `ffmpeg`、`ffprobe`、`soffice`、`pdftoppm`、`font.cjk`、最小内存等），通过 `node-capability-matching.ts` 匹配同时满足 `Tool Ready` 与宿主机能力要求的在线节点。
   - 启动前 `WorkflowPlatformCoordinator` 可输出 `WorkflowFleetReadinessReport`，逐节点列出通过/淘汰原因。
2. **自定义工作流工具跨节点同步（`custom-tools.ts` + `workflow-coordinator.ts`）**：
   - 当 Hub 上开发或更新了工作流依赖的自定义工具脚本，系统计算工具内容摘要（SHA-256）并登记在工作流清单中。
   - 支持两种协同方式：Hub 侧主动推送 `kdk workflow sync-tools <workflow_id>`，或工作节点按需拉取 `kdk workflow pull-tool <tool_name>`，确保工作流升级后全网节点的工具版本一致。

### 2.3 `.kdkwf` 便携工作流包（P21 — `workflow-bundle.ts`）

`.kdkwf` 包将可迁移工作流所需全部要素打包为自包含归档：
- `manifest.json`（格式版本、工作流 ID、版本号、依赖自定义工具清单与 SHA-256 校验和）
- 工作流定义文件（YAML/JSON）
- 引用的自定义工具定义与脚本

导入时强制执行路径穿越校验、校验和比对及版本冲突检查，禁止覆盖未授权的系统内置工具。

### 2.4 产物血缘与质量门禁（`artifact-lineage.ts` + `quality-gates.ts`）

- 每个阶段产出的文件均登记到 `RunAssetRegistry` 并写入 `ArtifactLineage` 边关系，支持从最终交付物逆向追溯到具体生成阶段、输入参数与节点。
- 阶段完成后必须通过配置的 `QualityGate`（例如 JSON Schema 校验或 `slide_reviewer` / `frame_reviewer` 复核）才会解锁下游阶段；未通过则按 `workflow-runtime-policy.ts` 触发重试或中止。

### 2.5 P34 / P40 三门禁审批、`team` 阶段与 `v0.11.0` 低配 VPS 弹性调度

1. **三门禁审批与云端上下文推送（P34）**：审批阶段在暂停时自动冻结并产出结构化 `approvalContext`（含上游摘要、质检结果、产物句柄、允许的 `redoCandidateStages` 与 `allowedInputOverrideKeys`），可通过 MCP `get_workflow_approval_context` / `approve_workflow_stage` 或 Command Center 内联审批卡片完成批准、驳回、指定阶段返工（`redo_stages`）与参数覆盖（`input_overrides`）。
2. **原生 `team` 阶段（P40.3）**：工作流节点支持 `kind: 'team'`，直接调用 `AgentTeamService` 并执行权限上限防越权检查与调用栈环路拦截（`BUG-012`）。
3. **`v0.11.0` 硬件/波次感知调度与低配 VPS 容错**：
   - **能力感知 + DAG 波次负载打散**（`workflow-definition.ts`）：对 `per_stage`/`multi_node` 的重型 LLM 阶段（`agent`/`compete`/`team`），在未指定或打平 `softPreferences` 时读取真实节点能力（`gpu.present`、`worker.slots.model.limit/active`、`worker.queue.depth`、`memory.total_bytes`、`cpu.logical_cores`），优先选择空闲且硬件更强的节点，并按波次将并行重型任务分摊至不同节点，避免字母序偏置导致单台 1GB VPS 被扎堆打爆。
   - **低配节点单机并发节流**（`workflow-coordinator.ts`）：实机执行默认限制单节点同时并发最多 `2` 个重型 LLM 阶段（带 `high_concurrency` 标签为 `4`）。
   - **排队感知超时 + `validating` 尾段宽限 + 自动取消**：远端 `queued` 排队时间不消耗执行预算；进入 `validating`（`extract_markdown` 结构化提取）自动给予最长 `min(120s, timeoutSeconds)` 尾段宽限；真正超时立即 best-effort 调用 `cancelTask` 释放远端槽位。
   - **零副作用幂等角色安全 Failover**：对无外部 `mcp_tools` 且为纯只读（`write_access: 'none'`）或显式声明 `idempotent: true` 的隔离产物角色（`write_access: 'artifacts_only'`），允许超时后安全切换至空闲节点重试；涉及工作区写入或外部工具的角色仍严格 `fail-closed`。

---

## 3. 高频 Bug 定位速查表

| 现象 / 报错 | 首查源码文件 | 排查方向 |
| :--- | :--- | :--- |
| 阶段调度报 `no_eligible_candidate` | `dispatcher/core/workflow-coordinator.ts`, `node-capability-matching.ts`, `worker-health.ts` | 查看 `WorkflowFleetReadinessReport` 中的逐节点拒绝原因：是缺宿主机工具、缺字体、`Tool Ready` 失败还是 `Worker Ready` 失败 |
| 工作流定义校验报环路或未知依赖 | `dispatcher/pro/workflow-definition.ts` | 检查 `depends_on` 字段拼写及是否存在环形依赖 |
| 上游产物未传递到下游阶段 | `dispatcher/pro/workflow-platform-engine.ts`, `artifact-lineage.ts` | 检查上游阶段输出键名与下游模板引用路径、以及产物是否成功登记到 `RunAssetRegistry` |
| 质量门禁反复失败导致整个工作流卡住 | `dispatcher/pro/quality-gates.ts`, `workflow-runtime-policy.ts` | 检查门禁断言阈值、审查角色输出格式及 `max_retries` / `timeout_ms` 配置 |
| `.kdkwf` 导入报校验失败或拒绝安装 | `dispatcher/pro/workflow-bundle.ts`, `dispatcher/core/custom-tools.ts` | 核对清单 SHA-256、工具路径安全性及是否存在同名版本冲突 |
| 节点端自定义工具版本落后于 Hub | `dispatcher/core/workflow-coordinator.ts`, `custom-tools.ts` | 执行 `sync-tools` / `pull-tool` 并核对工具摘要是否更新 |
