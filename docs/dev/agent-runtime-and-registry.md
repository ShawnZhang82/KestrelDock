# Agent 运行时、多 Agent 协作与常驻调度设计

> **适用场景**：排查 Agent 注册与能力画像失配、Agent 级 MCP 绑定与预算超限、多 Agent 协作/竞争（Team / Compete）与跨节点黑板同步、常驻 Agent 定时任务未触发、持久化记忆越权、或 Pro Execution Fabric 运行状态机异常。
> 本文完整覆盖至 `v0.14.0`（含 P11、P14 Execution Fabric、P33 Agent 级 MCP、P35–P40 常驻/协作/记忆/双向协同、P42 动态子代理、P43 对话↔会话 1:1 绑定、P44 运维专属 Agent 与运维工作流，以及 P45 工作流会话归属与通用助手→领域专属助手同会话转交）。

---

## 1. 模块边界与源码清单（19 个文件）

### 1.1 Core 层注册、协作、常驻调度、记忆与子服务（`dispatcher/core/` — 12 文件）

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/core/agent-registry.ts` | Agent Registry V2：维护本地与联邦 Agent 目录、Role 绑定、Agent 级 `soul` / `extra_skills` / `mcp_tools` / `allowed_workflows` / `memory_namespace` 配置 |
| `dispatcher/core/agent-capability-profile.ts` | 声明式能力画像（能力标签、输入/输出契约、上下文预算、是否支持工具/视觉/隔离写） |
| `dispatcher/core/agent-routing.ts` | 基于能力画像、健康度、负载与质量分数的多维 Agent 路由决策器 |
| `dispatcher/core/agent-quality-metrics.ts` | Agent 质量指标体系：成功率、首通率、Schema 合规率、平均延迟、重试/降级占比与滑动窗口统计 |
| `dispatcher/core/agent-team-service.ts` | **P36/P37 多 Agent 协作与竞争编排、对话控制台与领域转交**：支持团队编排、团队/对话消息、工作流会话内启动（`startChatWorkflow`）、`invoke_workflow_request` 校验触发与通用助手转交后的多气泡消息写入 |
| `dispatcher/core/ops-consult.ts` | **P45 领域转交执行核心**：`runOpsAssistantConsult` 将运维问题连同当前线程精简上下文派发为 `ops-assistant` 子任务、携带相同 `chatThreadId`/`parentRunId`、轮询至终态并向父任务事件流写入 `ops_assistant_consulted` |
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

### 2.1.1 基础配置与拟人化配置分离（`nickname`/`avatar` 身份层与 `tools` 上限）

- **展示身份层（不进 SemVer release）**：`nickname`（≤32 字，禁控制字符）与 `avatar`（`preset:<id>`、`http(s)` URL、短 Emoji，禁止 `<`/`>` 与控制字符）存储于 `agent-overlays.yaml` 的对应条目；`local_registry` Agent 也仅允许这两键写入 overlay（`upsertAgentOverlay` 对 local 拒绝运行键与 `hidden`）。纯身份覆盖不计入 `hasLocalOverride`（含 `general-assistant`/`ops-assistant` 分支），绝不翻转 `independent` 分支、不改写 `agents.yaml`、不清空 `rollout`。`AgentRegistryEntry` 与 `GET /api/agents*` 平铺输出 `nickname`、`avatar`、`display_name` 与 `name`（`display_name = nickname || (assistant ? description || id : id)`）。
- **内置工具 `tools` 三态**：`AgentDefinition.tools` 为可选字符串数组（≤64）。缺省（`undefined`）保持 legacy 合并行为；显式数组（含 `[]` 显式全禁）指定最终内置工具集并忽略 `extra_tools`；PATCH/overlay 传 `null` 恢复缺省。写工具上限与 `workspace-tools.ts` 实际拦截对齐：`write`/`edit` 需 `write_access` 为 `workspace_direct`/`isolated_worktree`，`office_create_*` 需非 `none` 的 `write_access`。
- **双模式运行时合成**：`resolveEffectiveAgentRuntime` 的 `strictCapabilityCeiling` 默认 `false`（严格 legacy 分支：独立助手技能 `required_tools` 可自动并入工具集、独立 MCP 直通原逻辑），保证未编辑的存量配置升级后零漂移且 `reload()` 不丢 Agent；保存/注册/新版本预检传 `true`（技能 `required_tools` 必须 ⊆ 最终工具集、自定义 MCP 必须 ⊆ Role `mcp_tools` 白名单），对未在本次修改的存量超上限字段通过 `relaxedFields` 容错（只记 warning 不阻塞无关修改）。
- **人设局部更新接口**：`PATCH /api/agents/:id/persona` 仅接受 `nickname`、`avatar`、`description` 以及 `soul`、`persona_overlay`、`skills`、`tools`、`extra_tools`、`mcp_tools`、`reasoning_style`、`focus_bias` 字段（`model_tier` 属基础配置，仅由基础 PUT 提交，persona PATCH 不接收）。先在内存合并候选定义并完成 strict 预检，全部通过后再一次性落盘 overlays/catalogs；`local_registry` 原地更新当前激活 release 并保留 `rollout`、`active_version`、`owner`。`GET /api/agents/:id` 额外返回 `tools` 原始三态与 `effective`（`buildAgentEffectivePreview`）只读预览。
- **会话与远端一致性**：单聊 assistant 气泡 `senderLabel` 写入 `display_name` 并在 `metadata` 记录 `agentId`/`senderAvatar`（后台 pending 回写保留 metadata），群聊气泡 `metadata` 写入成员 `agentId` 使前端可解析最新头像并保留群内称谓；远端派发在 `overlaySections` 最前部注入自定义 `soul`（`## Agent Soul`，≤12000 字），工具与沙箱仍由目标节点本地 Role 策略执行。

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

### 2.5 领域专属助手协作与通用助手转交标准模式

这是 KestrelDock **新增领域专属 Agent 的标准产品范式**：用户日常只面对通用助手 `general-assistant` 即可，领域专属助手负责特定领域专业工作，在**同一会话、同一个 `cht_` 执行会话**里以独立气泡亲自回复。首个参考实现是通用助手 `general-assistant` 与运维管家 `ops-assistant` 的协作（v0.14.0 随 `3c73f82` 发布）。

#### 2.5.1 为什么不能直接套用 `delegate_subtask` 或直接挂载领域工具

- `ops-assistant` 等日常助手声明为 `chat_exposure: 'assistant'`（面向用户对话、拥有独立 Soul/记忆/工作流白名单），而通用助手的委派模式固定为 `subagents_only`，候选池和 `delegate_subtask` 守卫只接受 `chat_exposure: 'subagent'`（`delegation-runtime.ts`）。直接委派给 `ops-assistant` 会被 `delegation_target_invalid` 拒绝。
- 领域只读工具按角色硬隔离：`shouldEnableOpsQueryForRole(roleId)` 只对 `ops/operator` 返回 `true`（`ops-query-tools.ts`）。给通用助手直接挂 `ops_*` 工具会破坏最小权限与提示词边界（属于明确禁止的设计偏差）。
- 用 `ops-assistant` 本体作为被调起者而非普通 `builtin:ops/operator` 角色子代理的优势：完整继承它自己的 `memory_namespace`（`ops_assistant`）、`allowed_workflows`（5 个 `ops.*` 工作流）、Agent 定义和工具循环参数。

#### 2.5.2 运行时数据流（参考实现：`consult_ops_assistant`）

```mermaid
sequenceDiagram
    participant User as 用户
    participant GA as general-assistant（主任务 runId=P）
    participant Tool as consult_ops_assistant（generic-agent）
    participant OC as ops-consult.ts (runOpsAssistantConsult)
    participant Ops as ops-assistant（子任务 runId=C）

    User->>GA: 在对话 T（cht_ 会话 S）提问运维问题
    GA->>Tool: 工具调用 consult_ops_assistant(question)
    Tool->>OC: 执行领域转交（每轮上限 3 次）
    OC->>Ops: dispatchTask(role=ops/operator, agent_id=ops-assistant)<br/>auditContext={ chatThreadId: T, parentRunId: P }<br/>prompt=最近线程片段 + question
    Note over Ops: 挂载 ops_* 只读工具、ops_assistant 记忆、ops.* 工作流白名单<br/>自动绑定同一 cht_ 会话；invoke_workflow 带同一 chatThreadId
    Ops-->>OC: 子任务进入终态（succeeded / failed）
    OC->>GA: appendEvent(P, ops_assistant_consulted, { childRunId, summary, status })
    OC-->>Tool: 返回 { ok, answer, child_run_id }
    GA-->>User: AgentTeamService 在对话 T 连续写入两条 assistant 消息：<br/>① general-assistant 固定短交接句（含 childRuns 子代理标记）<br/>② ops-assistant 独立气泡（原始完整答案 + linkedWorkflows 实时卡片）
```

关键源码挂接点与不变量：
1. **工具挂载范围**：`task-execution-engine.ts` 仅在 `execAgent?.id === 'general-assistant'` 时把 `opsConsult` 写入 `WorkerExecutionContext`；`generic-agent.ts` 依据 `ctx.opsConsult` 注入 `consult_ops_assistant` 工具定义、系统提示段（要求调用后不重复复述全文）和单次运行计数上限（`MAX_OPS_CONSULT_PER_RUN = 3`）。
2. **同会话与上下文隔离**：`runOpsAssistantConsult`（`ops-consult.ts`）把 `chatThreadId` 与 `parentRunId` 写入子任务 `auditContext`；`task-execution-engine.ts` 看到 `chatThreadId` 自动通过 `ensureChatThreadSession` 绑定到同一 `cht_` 会话。子任务上下文是独立窗口，只带最近 10 条精简对话片段（上限 3600 字符）与当前问题，不把通用助手主上下文完整复制过去，也不把子任务中间过程灌回通用助手历史。
3. **一次完整回答只出现一次**：`AgentTeamService.sendChatMessage` 在父任务完成后扫描父事件流中的 `ops_assistant_consulted` 事件：将通用助手的 `replyText` 覆盖为固定一句交接文案（避免模型啰嗦转述或产生与原文冲突的第二版答案），然后为每个转交项追加一条 `senderLabel: 'ops-assistant'`、`targetId: 'ops-assistant'` 的独立 assistant 消息，并通过 `collectLinkedWorkflowsForRun(childRunId)` 把子任务触发的工作流实时卡片（`linkedWorkflows`）挂在该专家气泡上，同时用 `consolidateAgentMemory` 巩固 `ops_assistant` 记忆。
4. **会话固定目标不漂移（BUG-050）**：`team-repository.ts` `mapThreadRow` 以**首条用户消息**的 `target_kind` / `target_id` 作为会话 `targetKind` / `targetId`，而不是最后一条消息。否则专家气泡会把 `targetId` 改成 `ops-assistant`，用户切回通用助手追问时 `resolveAppendableThreadId` 会误判并新开对话。这条规则对所有未来领域专家通用。
5. **失败闭环**：若转交子任务失败，运维气泡展示失败摘要；若是输入框工作流参数错误，`startChatWorkflow` 在会话中写入失败原因回复并把 `chatThreadId` 附在错误响应中，前端切入该线程展示原因而不是留下不可见线程。

#### 2.5.3 未来新增领域专属助手的标准接入清单（必须遵守）

当要新增例如「财务管家（`finance-assistant`）」「内容管家（`content-assistant`）」等领域助手时，按以下 8 步接入，保持同一用户体验：

1. **建领域 Role（权限上限在 Role）**：在 `roles/<group>/<role>/` 定义领域 Role（工具白名单、沙箱、`data_policy`、默认 Worker），写清 `SOUL.md`。只读工具、写工具、外部 MCP 严格分开；变更类动作通过 `approval` 门禁或自治策略保护。领域专属工具挂载用显式角色白名单（类似 `shouldEnableOpsQueryForRole`），**绝不为了通用助手能看到就放宽到通用 Role**。
2. **注册对话型领域助手**：在 `agent-registry.ts` `computeBaseSystemDefinition` 中注册 `<domain>-assistant`：`chat_exposure: 'assistant'`、`role: '<group>/<role>'`、独立 `memory_namespace`、精确 `allowed_workflows`（按需）、`delegation_enabled: false`（叶子专家默认不再向下委派，需要嵌套时显式评审），并在 `isProtectedSystemAssistantId` 加入 ID（不可被用户误删，仅可配置 overlay/恢复默认）。
3. **加窄范围协作工具（不挂 `delegate_subtask` 给 assistant）**：新增 `consult_<domain>_assistant`（参考 `ops-consult.ts` 与 `generic-agent.ts` `opsConsult` 分支），**目标 `agent_id` 硬编码为该领域助手**（不接受模型传任意 `target_agent_id`），每次主任务设次数上限（建议 3 次），并在 `task-execution-engine.ts` 只对 `general-assistant`（或显式配置的顶层助手白名单）挂载。
4. **同会话派发与上下文传递**：子任务 `dispatchTask` 的 `auditContext` 必须携带当前 `chatThreadId`、`parentRunId`、原 `tenantId` 与最小权限标志；`task` 提示里拼接精简的当前线程上下文片段，保证跨专家追问连贯且不串租户。
5. **完成后写独立专家气泡**：复用「父任务事件标记 + `AgentTeamService.sendChatMessage` 扫描事件写多条消息」模式（建议把 `OPS_CONSULT_EVENT` 泛化为统一 `SPECIALIST_CONSULT_EVENT` 常量表或按事件名注册表扩展，避免复制粘贴大段逻辑）；通用助手气泡固定为短交接句，专家气泡 `targetId`/`senderLabel` 用该领域助手 ID 并附带子任务 `linkedWorkflows` / `childRuns`。
6. **记忆写回与边界**：子任务本身通过 `dispatchTask` 运行时不会自动走 `sendChatMessage` 的记忆归纳，必须由宿主消息层为该领域助手的 `memory_namespace` 显式调用 `consolidateAgentMemory`（参考 `ops_assistant` 处理）。
7. **测试门禁**：新增纯函数单测（转交派发参数、轮询、超时/失败不挂起）、消息拆分单测（独立气泡、不重复原文、`linkedWorkflows` 归属正确、首条用户消息 `targetId` 稳定）及集成测试（同会话多轮后无新增线程、`cleanup`/`all` 删除级联清理专家子任务），全部加入 `scripts/run-tests.mjs` 的 `SECURITY_TEST_FILES`。
8. **实机验收与文档同步**：用 Computer Use 在真实 Dashboard 验证「通用助手提问 → 专家同会话回复 → 同会话追问/工作流 → 会话删除清理」全链路；同步更新 `README*.md`、本文件、`roles-and-workflows` 与 `dashboard-guide`（中英双语）。

#### 2.5.4 工作流会话归属与删除安全不变量（P45）

- `workflow_runs.session_id` 与 `workflow_runs.chat_thread_id`：带 `chatThreadId` 的运行先通过 `getChatThread` / `isChatThreadDeleted` 校验并复用 `ensureChatThreadSession` 绑定的 `cht_` 会话；独立运行先用 `wfs_<sha256(runId)>` 创建 `clientId: 'workflow_run'` 专属会话再写 `runRecord`。子工作流继承父 run 的 `sessionId` / `chatThreadId`。
- 阶段 `worker_tool` 与 `agent` 的 `dispatchTask` 均传 `sessionId` 与 `auditContext.chatThreadId`；`invoke_workflow` 与 `invoke_workflow_request` 两条链路均透传 `chatThreadId`。
- 会话删除（含对话删除 `cleanup`/`all` 与 `SessionDeletionService`）对非终态 `workflow_runs` 抛出 `session_has_blockers`（HTTP 409）；`chat_only` 与 `/cancel-tasks` 会先取消非终态工作流。`mode=all` 事务内删除 `workflow_run_events` 与 `workflow_runs` 并隔离文件；`mode=cleanup` 分离 `session_id`（与对话解绑时置空 `chat_thread_id`）保留审计行、隔离文件。
- 对话输入框「工作流」模式调用 `POST /api/agent-chat/workflow-runs`（`isTenantScopedApiPath` 白名单允许 POST），在当前对话内运行或自动新建对话，不生成脱离对话的独立 `wfs_` 会话。

---

## 3. 高频 Bug 定位速查表

| 现象 / 报错 | 首查源码文件 | 排查方向 |
| :--- | :--- | :--- |
| Agent 在 Dashboard Catalog 中不显示或标为不可用 | `dispatcher/core/agent-registry.ts`, `agent-capability-profile.ts` | 检查角色加载是否报错、对应后端/ToolWorker 三层健康状态是否为 `unavailable` |
| 路由总是选中错误节点或性能较差的候选 | `dispatcher/core/agent-routing.ts`, `agent-quality-metrics.ts` | 查看滑动窗口质量分是否被历史异常拉低，或候选过滤条件是否过窄 |
| 子任务委派被拒绝（depth / cycle / budget） | `dispatcher/pro/delegation-guard.ts` | 检查调用链祖先列表、最大委派深度配置及预算配额 |
| 输出正常但被 `ResultVerifier` 判失败 | `dispatcher/pro/result-verifier.ts`, `task-contract.ts`, `dispatcher/core/schema-validator.ts` | 检查返回 JSON 是否严格匹配 `output_schema` 以及声明的产物文件是否真实写入 |
| Pro 功能未触发或退化为普通执行 | `dispatcher/core/execution-fabric-hook.ts`, `edition-profile.ts`, `dispatcher/runtime.ts` | 核对当前 `edition` 是否为 `pro` 且 `runtime.ts` 是否已注册 Fabric Hook |
| 通用助手未调用领域专家或调用被拒 | `dispatcher/core/ops-consult.ts`, `dispatcher/adapters/generic-agent.ts`, `dispatcher/core/dispatcher/task-execution-engine.ts` | 确认当前助手是否为 `general-assistant`（`opsConsult` 只对该 ID 挂载）、`question` 非空、未超每轮 3 次上限；查看父任务 `worker_log` 是否出现 `consult_ops_assistant` 工具调用 |
| 领域专家回复后，切回通用助手追问却新开了一个对话 | `dispatcher/core/store/team-repository.ts` (`mapThreadRow`), `web/src/lib/domain-normalizers.ts` (`resolveAppendableThreadId`) | 检查线程 `targetId` 是否被最后一条专家消息覆盖——必须以首条用户消息目标为准（BUG-050） |
| 会话删除返回 `409 session_has_blockers` | `dispatcher/core/chat-session-sync.ts`, `dispatcher/core/session-deletion-service.ts` | 有未结束任务、待审批项或 `queued/running/awaiting_approval` 的工作流；先调用 `/cancel-tasks` 取消或等待终态后再删（这是预期保护行为，不是接口故障） |
| 独立工作流不在左侧对话列表里 | `dispatcher/core/workflow-coordinator.ts` (`resolveSessionForNewRun`) | 独立运行按设计归属 `wfs_` 会话，在「任务与工作 → 会话管理」查看；只有带 `chatThreadId` 的对话内工作流才绑定聊天线程 |
