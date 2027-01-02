# KestrelDock 模块架构与目录导览图（v0.16.1+）

> 面向开发者与 AI 协作者的 1 页纸目录地图：30 秒定位任意核心模块及其依赖边界（当前 `dispatcher/` 共 **250** 个 `.ts` 文件，安全回归门禁 **265** 个测试文件）。
> 自动化边界与行数守卫定义于 [`tests/unit/module-boundaries.test.ts`](../../tests/unit/module-boundaries.test.ts)（纳入 `SECURITY_TEST_FILES`）；前端零依赖组件行为契约测试框架位于 [`tests/helpers/web-test-harness.ts`](../../tests/helpers/web-test-harness.ts)。

---

## 1. 顶层分层与依赖方向

```text
dispatcher/
├── cli/                        # CLI 入口（index.ts + onboarding-commands.ts + update-command.ts：kdk setup / doctor / update / serve / web --open ...）
├── runtime.ts                  # 运行时装配（Core + Backends + Pro 可选注入）
├── config/                     # 内置运维工作流定义（ops.*）
├── platforms/                  # 跨平台沙箱抽象（Linux bwrap / macOS / Windows / Docker）
├── backends/                   # 模型后端、弹性多 Key 路由、探活与 Loopback Proxy
├── adapters/                   # Worker 适配器（generic-agent / cli-worker / pi-worker / tool-worker / workspace-tools / office-ooxml）
├── pro/                        # P14/P15 Execution Fabric & Workflow Engine（仅依赖 core/backends）
├── web/                        # Web Dashboard HTTP/SSE 托管 + 12 个 REST 路由模块（routes/*.ts）
└── core/                       # 核心控制平面（零反向依赖 backends/pro）
    ├── dispatcher.ts           # 控制平面门面
    ├── dispatcher/             # 调度器子服务（agent-operations / execution-fabric / fleet-deployment / observability / worktree-approval ...）
    │   ├── task-execution-engine.ts        # 任务派发门面（<= 1,150 行）
    │   └── execution/                      # 单向无环执行子域
    │       ├── types-and-helpers.ts        # 纯叶子契约、审计归一化、资源/并发/提案辅助
    │       ├── dispatch-planner.ts         # 路由规划、Agent/Worker 选路、远端派单与多跳 Failover
    │       └── task-lifecycle-runner.ts    # 本地生命周期、校验/后处理、子代理委派与退避重试
    ├── workflow-coordinator.ts             # 工作流编排门面与 DAG 调度器（<= 1,600 行）
    ├── workflow/                           # 单向无环工作流子域
    │   ├── types.ts                        # 纯叶子契约与降级策略
    │   ├── catalog-service.ts              # 目录校验、绑定预检与版本治理
    │   ├── fleet-bundle-service.ts         # .kdkwf Bundle、舰队就绪矩阵与联邦工具同步
    │   ├── approval-artifact-service.ts    # 审批上下文、交互式 redo、产物血缘与传输授权
    │   └── stage-executors.ts              # single/compete/team/子工作流阶段执行与 Blackboard CAS
    ├── mcp-server.ts                       # MCP Server 薄门面（<= 200 行，注入动态 instructions）
    ├── mcp-tool-groups.ts                  # 86 个 MCP 工具的 core/workflow/ops 权威分组（含 run_node_shell / bootstrap_vps_node，P59.1 已清理旧 agent_workflow 工具）
    ├── mcp/                                # 四域 1:1 对称 MCP 子域
    │   ├── context.ts                      # 纯叶子选项、租户/Trace 守卫、序列化与审计辅助
    │   ├── instructions.ts                 # 纯叶子动态 MCP initialize.instructions 构建器
    │   ├── definitions/{index,core-tasks,agents-schedules,workflows,ops-telemetry}.ts
    │   └── handlers/{index,core-tasks,agents-schedules,workflows,ops-telemetry}.ts
    ├── live-text-stream.ts                 # P58.1b Token 级纯内存实时流式增量总线（含防泄漏定时清理）
    ├── run-file-journal.ts                 # P58.2b 写前快照日志、changes.diff 自动归档与冲突检测安全回滚
    ├── project-extensions.ts               # P59.2 只读声明式 .kdk/ 项目扩展加载器（禁软链/零代码执行/租户隔离）
    ├── onboarding-service.ts               # P60.1 本地推理回环探测、真实就绪判定与 1-Step 原子配通服务
    ├── node-ops-shell.ts                   # 零模型节点运维执行底座（agent + ops_ssh 白名单 + sudo -S 密码拦截）
    ├── node-bootstrap.ts                   # 新裸机 VPS 全自动装机与纳管服务（公钥 + 一次性密码双模式）
    ├── store/                              # SQLite 13 个领域仓储（task / session / team / schedule / workflow / operations / artifact ...）
    ├── group-chat-orchestrator.ts          # 多 Agent 群聊调度、Mid-Flight Steering、预算早停
    ├── group-artifact-flow.ts              # 群聊交付物验收、远端拉回与 v1/v2 快照链
    ├── deliverable-verifiers.ts            # 确定性交付物校验矩阵（引用/HTML/JSON/密钥/.kdk/verification.yaml）
    ├── golden-eval-harness.ts              # Golden Eval 离线回归评测与 A/B 对比
    ├── agent-workflow-distiller.ts         # 对话/群聊轨迹一键提炼 Workflow DAG 草案
    ├── trace-cost-analytics.ts             # Trace Timeline 与返工损耗成本账本
    ├── node-federation.ts                  # 联邦客户端、SSE 任务流订阅与防环路头
    ├── federation-quality-routing.ts       # NodeQualityLedger 质量打分、熔断与原子落盘
    └── remote-server.ts                    # Remote MCP / OAuth / Federation Peer HTTP 服务

web/src/                        # Dashboard v3（Preact + TypeScript + Vite）
├── App.tsx                     # 顶层壳层布局、懒加载工作台与弹窗宿主（<= 1,550 行）
├── hooks/                      # 顶层状态与副作用 Hooks（无反向依赖 App.tsx）
│   ├── useDashboardCatalogs.ts # 鉴权、16 接口轮询、/api/stream SSE 与线程分页
│   ├── useChatTreeActions.ts   # 侧栏对话树展开、节点切换与菜单动作
│   ├── useThreadDialogs.ts     # 删除会话/关联项目弹窗状态机
│   ├── useSubagentProposals.ts # 子代理提案轮询、会话免问与审批
│   ├── useHashRouteSync.ts     # Hash 路由双向同步与抽屉工作流轮询
│   ├── useWorkingProgress.ts   # 发送中活跃任务进度、Token 级流式预览与后台消息补偿轮询
│   └── useOnboarding.ts        # P60 首次配置向导、上手清单、页面聚光灯导览与概念速查状态机
├── components/                 # 通用壳层组件（ConversationStage / InspectorDrawer / SetupWizardModal / GuidedTourOverlay / ThreadDialogs ...）
├── features/                   # 按工作台划分的业务模块（chat / agents / workflows / work / fleet / ops / settings）
└── lib/                        # 纯数据归一化、API 客户端、i18n、Hash 路由、chat-error-recovery 与 command-actions
```

---

## 2. 强制架构不变量（由 `module-boundaries.test.ts` CI 门禁守护）

1. **`dispatcher/core/` 绝不反向导入 `dispatcher/backends/` 或 `dispatcher/pro/`**；`dispatcher/backends/` 绝不依赖 `dispatcher/pro/`；`dispatcher/pro/` 绝不依赖 `cli/web/platforms`。
2. **四大拆分域严格无环**：
   - `workflow/*` 绝不反向导入 `workflow-coordinator.ts`；`workflow/types.ts` 为纯叶子；`approval-artifact-service.ts` 与 `stage-executors.ts` 互不依赖。
   - `mcp/*` 绝不反向导入 `mcp-server.ts`；`mcp/context.ts` 为纯叶子；`mcp/definitions/` 与 `mcp/handlers/` 双向解耦且文件名 1:1 对称。
   - `dispatcher/execution/*` 绝不反向导入 `task-execution-engine.ts`；`types-and-helpers.ts` 为纯叶子；`dispatch-planner.ts` 与 `task-lifecycle-runner.ts` 互不依赖。
   - `web/src/hooks/*`、`ThreadDialogs.tsx`、`command-actions.ts` 绝不反向导入 `web/src/App.tsx`。
3. **入口文件行数天花板**：`workflow-coordinator.ts <= 1,600`、`mcp-server.ts <= 200`、`task-execution-engine.ts <= 1,150`、`web/src/App.tsx <= 1,550`。
