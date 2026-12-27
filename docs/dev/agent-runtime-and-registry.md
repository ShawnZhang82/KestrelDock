# Agent 运行时、多 Agent 协作与常驻调度设计

> **适用场景**：排查 Agent 注册与能力画像失配、Agent 级 MCP 绑定与预算超限、多 Agent 协作/竞争（Team / Compete）与跨节点黑板同步、常驻 Agent 定时任务未触发、持久化记忆越权、或 Pro Execution Fabric 运行状态机异常。
> 本文完整覆盖至 `v0.11.0`（含 P11、P14 Execution Fabric、P33 Agent 级 MCP、P35–P39 常驻定时/协作/记忆与 P40 双向协同）。

---

## 1. 模块边界与源码清单（18 个文件）

### 1.1 Core 层注册、协作、常驻调度、记忆与子服务（`dispatcher/core/` — 11 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/core/agent-registry.ts` | Agent Registry V2：维护本地与联邦 Agent 目录、Role 绑定、Agent 级 `soul` / `extra_skills` / `mcp_tools` / `allowed_workflows` / `memory_namespace` 配置 |
| `dispatcher/core/agent-capability-profile.ts` | 声明式能力画像（能力标签、输入/输出契约、上下文预算、是否支持工具/视觉/隔离写） |
| `dispatcher/core/agent-routing.ts` | 基于能力画像、健康度、负载与质量分数的多维 Agent 路由决策器 |
| `dispatcher/core/agent-quality-metrics.ts` | Agent 质量指标体系：成功率、首通率、Schema 合规率、平均延迟、重试/降级占比与滑动窗口统计 |
| `dispatcher/core/agent-team-service.ts` | **P36/P37 多 Agent 协作与竞争编排**：支持 `sequential`、`parallel`、`debate`、`compete`（多团队择优评测），管理团队会话与共享 Blackboard |
| `dispatcher/core/agent-scheduler.ts` | **P35 常驻 Agent 定时调度器**：支持 Cron / 固定间隔 / 单次触发，具备防重入锁、离线恢复与租户边界隔离 |
| `dispatcher/core/cron-parser.ts` | 轻量零依赖 5 字段 Cron 表达式解析与下次触发时间计算器 |
| `dispatcher/core/agent-memory-consolidator.ts` | **P39/P40 持久化记忆与跨节点黑板合并**：从对话/任务/工作流产物中抽取并巩固 `episodic`/`semantic`/`procedural` 记忆，实现跨节点 Blackboard 快照注入与 Hub CAS 乐观锁合并 |
| `dispatcher/core/execution-fabric-hook.ts` | Core ↔ Pro 解耦 Hook：在任务执行前后将控制权交接给 Pro `AgentExecutionFabric`（未激活 Pro 时安全退化） |
| `dispatcher/core/dispatcher/agent-operations-service.ts` | Dispatcher 拆分的 Agent 管理与对话线程操作服务（CRUD、记忆读写、工作流白名单触发与内联审批元数据） |
| `dispatcher/core/dispatcher/execution-fabric-service.ts` | Dispatcher 拆分的 Execution Fabric 编排桥接服务 |

### 1.2 Pro 层 Agent Execution Fabric（`dispatcher/pro/` — 7 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/pro/index.ts` | `PRO_MODULE_CONTRACT` 统一导出面，聚合 Core 兼容导出与 Pro 运行时模块 |
| `dispatcher/pro/agent-execution-fabric.ts` | P14 执行编排核心：串联 Contract → Context → Delegation Guard → Worker Execution → Result Verifier → Runtime State |
| `dispatcher/pro/task-contract.ts` | 强类型任务契约（目标、约束、输出 Schema、验收标准、预算上限与截止时间） |
| `dispatcher/pro/context-assembler.ts` | 结构化上下文装配器：按 Token 预算裁剪项目摘要、历史产物引用、技能片段与上游交接数据 |
| `dispatcher/pro/delegation-guard.ts` | 多 Agent 委派守卫：限制最大委派深度、检测循环委派（A → B → A）、限制总扇出预算 |
| `dispatcher/pro/result-verifier.ts` | 独立结果校验器：执行 Schema 验证、必填字段/产物存在性检查与履约质量打分 |
| `dispatcher/pro/agent-runtime-state.ts` | Agent 运行态状态机持久化（`pending` / `preparing` / `running` / `verifying` / `completed` / `failed` / `cancelled`） |

---

## 2. 核心设计原理

### 2.1 Registry V2 与 Capability Profile

传统角色定义仅描述提示词与基础权限；随着外部 Worker、多模态模型与跨节点能力增多，KestrelDock 引入 **Agent Registry V2 + Capability Profile** 双层建模：

1. **静态声明（角色/Worker 侧）**：声明所需逻辑能力（`reasoning` / `fast_coding` / `vision` / `tool_only`）、允许工具集、沙箱级别、输出 Schema。
2. **动态画像（运行时侧）**：结合 `worker-health.ts` 的三层就绪状态（`Node` / `Tool` / `Worker`）以及 `agent-quality-metrics.ts` 的近期质量分数，生成实时可路由的 `AgentCatalogEntryView`。

### 2.2 Agent 路由打分与质量反馈闭环

`agent-routing.ts` 与 `agent-quality-metrics.ts` 形成闭环：
- **硬过滤**：淘汰不满足权限、租户隔离、工具集或三层健康前置条件的候选。
- **软打分**：综合历史成功率、首通率、延迟分位（P50/P95）、当前排队负载与回退成本，选出最优执行者。
- **实时回写**：每次任务完成或失败后，由 `dispatcher.ts` 回调更新 `agent-quality-metrics.ts`，自动压低连续出错或频繁触发降级的候选权重。

### 2.3 P14 Agent Execution Fabric 执行管线

```mermaid
flowchart LR
    Dispatch["Dispatcher 派发"] --> Hook["execution-fabric-hook.ts"]
    Hook --> Contract["task-contract.ts<br/>冻结输入与验收契约"]
    Contract --> Guard["delegation-guard.ts<br/>防环路/深度/扇出检查"]
    Guard --> Context["context-assembler.ts<br/>按预算装配上下文"]
    Context --> State["agent-runtime-state.ts<br/>状态流转记录"]
    State --> Exec["WorkerAdapter 执行"]
    Exec --> Verify["result-verifier.ts<br/>Schema 与产物验收"]
    Verify --> Metrics["agent-quality-metrics.ts<br/>质量指标回写"]
```

核心不变量：
- **契约先行**：任务进入执行前即生成不可变 `TaskContract`，确保后续重试和审计有据可查。
- **防无限递归委派**：`delegation-guard.ts` 强制维护调用链祖先集合与最大深度上限；任何环路或超额扇出立即拒绝，避免失控 Token 消耗。
- **验证与执行分离**：由 `result-verifier.ts` 依据契约独立判定通过与否，避免 Worker 自报“成功”掩盖空输出或缺失产物。

### 2.4 P33 / P35–P40 多 Agent 协作、常驻定时与双向协同

1. **Agent 级 MCP 绑定与调用预算（P33）**：外部 MCP Server 工具从 Role 解耦并上移至 Agent 层（`agents.yaml` `mcp_tools`），内置单次运行调用次数硬预算，避免同一底层 Role 在不同场景下频繁触发 MCP 限流。
2. **多 Agent 协作/竞争与跨节点黑板（P36–P40）**：`AgentTeamService` 支持 `sequential` / `parallel` / `debate` / `compete` 模式；远端联邦执行时通过 `agent-memory-consolidator.ts` 注入只读 Blackboard 快照并在回传后于 Hub 执行 CAS 合并，同时将 Agent 记忆按 `(tenant_scope, namespace, entry_key)` 分区隔离（`BUG-011`）。
3. **常驻 Agent 定时任务（P35）**：`AgentScheduleService` + `cron-parser.ts` 支持日常巡检与周期报告，结果自动写回持久化记忆与事件流。
4. **Agent 触发工作流与防递归守卫（P40.2 / `BUG-012`）**：Agent 仅可调用 `allowed_workflows` 白名单内的已发布工作流，全链路传递 `workflowNestingDepth` 与 `workflowCallStack` 阻断 `Agent → Workflow → team → Agent` 递归环路。

---

## 3. 高频 Bug 定位速查表

| 现象 / 报错 | 首查源码文件 | 排查方向 |
| :--- | :--- | :--- |
| Agent 在 Dashboard Catalog 中不显示或标为不可用 | `dispatcher/core/agent-registry.ts`, `agent-capability-profile.ts` | 检查角色加载是否报错、对应后端/ToolWorker 三层健康状态是否为 `unavailable` |
| 路由总是选中错误节点或性能较差的候选 | `dispatcher/core/agent-routing.ts`, `agent-quality-metrics.ts` | 查看滑动窗口质量分是否被历史异常拉低，或候选过滤条件是否过窄 |
| 子任务委派被拒绝（depth / cycle / budget） | `dispatcher/pro/delegation-guard.ts` | 检查调用链祖先列表、最大委派深度配置及预算配额 |
| 输出正常但被 `ResultVerifier` 判失败 | `dispatcher/pro/result-verifier.ts`, `task-contract.ts`, `dispatcher/core/schema-validator.ts` | 检查返回 JSON 是否严格匹配 `output_schema` 以及声明的产物文件是否真实写入 |
| Pro 功能未触发或退化为普通执行 | `dispatcher/core/execution-fabric-hook.ts`, `edition-profile.ts`, `dispatcher/runtime.ts` | 核对当前 `edition` 是否为 `pro` 且 `runtime.ts` 是否已注册 Fabric Hook |
