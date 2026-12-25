# Agent 运行时、注册表与 Execution Fabric 设计

> **适用场景**：排查 Agent 注册与能力画像失配、Agent 路由打分异常、质量指标统计偏差、任务契约校验失败、子任务委派环路拦截、或 Pro Execution Fabric 运行状态机异常。
> 本文合并并升级了原 `AGENT_REGISTRY.md` 与 `AGENT_QUALITY_METRICS.md` 的设计内容，完整覆盖至 `v0.9.6`（含 P11 系列与 P14 Execution Fabric）。

---

## 1. 模块边界与源码清单（12 个文件）

### 1.1 Core 层注册、画像、路由、质量指标与 Hook（`dispatcher/core/` — 5 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/core/agent-registry.ts` | Agent Registry V2：维护本地与联邦 Agent 目录、角色绑定、模型/工具依赖声明与可用性快照 |
| `dispatcher/core/agent-capability-profile.ts` | 声明式能力画像（能力标签、输入/输出契约、上下文预算、是否支持工具/视觉/隔离写） |
| `dispatcher/core/agent-routing.ts` | 基于能力画像、健康度、负载与质量分数的多维 Agent 路由决策器 |
| `dispatcher/core/agent-quality-metrics.ts` | Agent 质量指标体系：成功率、首通率、Schema 合规率、平均延迟、重试/降级占比与滑动窗口统计 |
| `dispatcher/core/execution-fabric-hook.ts` | Core ↔ Pro 解耦 Hook：在任务执行前后将控制权交接给 Pro `AgentExecutionFabric`（未激活 Pro 时安全退化） |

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

---

## 3. 高频 Bug 定位速查表

| 现象 / 报错 | 首查源码文件 | 排查方向 |
| :--- | :--- | :--- |
| Agent 在 Dashboard Catalog 中不显示或标为不可用 | `dispatcher/core/agent-registry.ts`, `agent-capability-profile.ts` | 检查角色加载是否报错、对应后端/ToolWorker 三层健康状态是否为 `unavailable` |
| 路由总是选中错误节点或性能较差的候选 | `dispatcher/core/agent-routing.ts`, `agent-quality-metrics.ts` | 查看滑动窗口质量分是否被历史异常拉低，或候选过滤条件是否过窄 |
| 子任务委派被拒绝（depth / cycle / budget） | `dispatcher/pro/delegation-guard.ts` | 检查调用链祖先列表、最大委派深度配置及预算配额 |
| 输出正常但被 `ResultVerifier` 判失败 | `dispatcher/pro/result-verifier.ts`, `task-contract.ts`, `dispatcher/core/schema-validator.ts` | 检查返回 JSON 是否严格匹配 `output_schema` 以及声明的产物文件是否真实写入 |
| Pro 功能未触发或退化为普通执行 | `dispatcher/core/execution-fabric-hook.ts`, `edition-profile.ts`, `dispatcher/runtime.ts` | 核对当前 `edition` 是否为 `pro` 且 `runtime.ts` 是否已注册 Fabric Hook |
