# KestrelDock Bug 与修复跟踪文档

> - **维护目的**：集中登记全库代码审查、自动化回归与现网运行态巡检中发现的缺陷、安全隐患与架构债务，跟踪修复分支、根因与验证证据。
> - **首次审查基线**：`v0.9.6` / `main@e19da1e`（2026-12-25，审查节点：`kdk-hub`）
> - **当前跟踪基线**：`main`（`v0.15.1` + `4f8aef6` + `BUG-138`–`BUG-151` 全量修复与安全回归）
> - **开放跟踪项**：**无**（`BUG-001`–`BUG-151` 共 151 项已全部 Fixed/Closed）。

---

## 1. 状态总览

| Bug ID | 级别 | 类别 | 简要描述 | 状态 | 修复分支 / 关联文件 |
| :--- | :---: | :--- | :--- | :---: | :--- |
| **BUG-001** | P0 | 功能回归 | `installer.ts` 仍指向已迁走的 `docs/AGENT_SKILL.md`，破坏 Antigravity 插件安装与集成测试 | **Fixed** | `fix/p0-review-bugs` (`a8bd03e`) · `dispatcher/core/installer.ts` |
| **BUG-002** | P0 | 测试卫生 | `scripts/run-tests.mjs` 将 `TMPDIR` 指回仓库根目录且缺少信号清理，导致临时目录持续泄漏 | **Fixed** | `fix/p0-review-bugs` (`a8bd03e`) · `scripts/run-tests.mjs`, `scripts/run-tests.test.mjs`, `.gitignore` |
| **BUG-003** | P0 | 安全边界 | `remote-server.ts` 无条件信任 `X-Forwarded-*` 且 CORS 预检返回 `*`；`web/server.ts` 反代 HTTPS 漏发 `Secure` Cookie | **Fixed** | `fix/p0-review-bugs` (`a8bd03e`) · `dispatcher/core/remote-server.ts`, `dispatcher/web/server.ts` |
| **BUG-004** | P0 | 前端安全 | Dashboard 详情页直接赋值 `a.href` 并在 `previewAgentApiJson` 直接 `fetch(url)`，缺少协议与同源校验 | **Fixed** | `fix/p0-review-bugs` (`a8bd03e`) · `dispatcher/web/ui/shared-client.ts`, `dispatcher/web/ui.ts` |
| **BUG-005** | P0 | 稳定性 | Web Dashboard SSE 仅监听 `req.once('close')`，且 `handleGlobalSse` 缺少异步 `inFlight` 互斥锁 | **Fixed** | `fix/p0-review-bugs` (`a8bd03e`) · `dispatcher/web/server.ts` |
| **BUG-006** | P0 | 沙箱 / Linux | `linux-inference-broker.ts` 未校验 `AF_UNIX` 108 字节 `sun_path` 上限，在深层目录或隔离 `TMPDIR` 下触发 `EADDRINUSE` | **Fixed** | `fix/p0-review-bugs` (`a8bd03e`) · `dispatcher/platforms/linux-inference-broker.ts` |
| **BUG-007** | P1 | 文档漂移 | `docs/dev/roadmap.md` 参考路径残留旧版文档路径且顶部基线停留在 `v0.9.3` | **Fixed** | `fix/p0-review-bugs` + `fix/p1-review-hardening` · `docs/dev/roadmap.md`, `docs/dev/README.md` |
| **BUG-008** | P1 | 架构债务 | 核心模块单文件过度膨胀（前 9 文件占 ~40% 代码）、前端业务静默空 `catch {}`、全量测试串行耗时较长 | **Fixed** | `fix/p1-review-hardening` 完成测试并发与前端静默 `catch` 治理；`web/server.ts`（3,968→178 行，-95.5%）、`web/ui.ts`（9,050→1,275 行，-85.9%）、`state-store.ts`（4,588→535 行，-88.3%）与 `dispatcher.ts`（7,870→1,955 行，-75.2%）四大核心模块全部完成模块化拆分并合入 `main` |
| **BUG-009** | P1 | 现网运维 | 集群节点版本三代共存（0.9.4/0.9.5/0.9.6）、`mac-m5` 未托管、Linux 节点 `pi_worker` 降级、残留测试角色 `fair_queue_test/priority_worker` | **Closed** | 2026-12-25 用户确认版本与宿主机清理完成；`mac-m5` 非托管及默认不安装 `pi` 均为既定策略 |
| **BUG-010** | P1 | 测试隔离 | `tests/integration/web.test.ts` 未隔离 `userRolesDir` 及配置环境变量，单跑测试会向真实 `~/.kestreldock/roles/` 写入 `fair_queue_test/priority_worker` | **Fixed** | `fix/p1-review-hardening` · `tests/integration/web.test.ts` |
| **BUG-011** | P0 | 安全 / 多租户 | `agent_memory_entries` 主键缺失租户维度，多租户模式存在跨租户覆盖、窃权与 LRU 驱逐 | **Fixed** | `dispatcher/core/store/schema.ts`, `dispatcher/core/store/schedule-repository.ts`, `tests/unit/p40-review-bugfixes.test.ts` |
| **BUG-012** | P0 | 安全 / 防递归 | Workflow `kind: 'team'` 阶段未透传 `workflowNestingDepth` / `workflowCallStack`，可绕过 P40.2 嵌套深度与循环防呆 | **Fixed** | `dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/agent-team-service.ts`, `tests/unit/p40-review-bugfixes.test.ts` |
| **BUG-013** | P0 | 安全 / 多租户 | `agent_chat_messages` 未校验自定义 `thread_id` 格式与租户归属，存在跨租户线程 ID 碰撞与串扰风险 | **Fixed** | `dispatcher/core/store/team-repository.ts`, `tests/unit/p40-review-bugfixes.test.ts` |
| **BUG-014** | P1 | 功能缺陷 | `buildConversationContext()` 调用 `ORDER BY id ASC LIMIT 20` 后 `.slice(-6)`，导致超过 20 条消息的长对话上下文永久卡死在第 15–20 条 | **Fixed** | `dispatcher/core/store/team-repository.ts`, `dispatcher/core/state-store.ts`, `dispatcher/core/agent-team-service.ts` |
| **BUG-015** | P1 | 功能缺陷 | `POST /api/dispatch` 与 `POST /api/sessions/:id/dispatch` 在本地/平台模式漏传 `tenantId: null` 与 `platformOperator: true`，导致任务误入合成租户读不到本地持久记忆 | **Fixed** | `dispatcher/web/routes/agents.ts`, `dispatcher/web/routes/gateway-projects-sessions.ts`, `dispatcher/core/dispatcher.ts` |
| **BUG-016** | P1 | 跨节点稳定性 | `AgentScheduleService.executeDefaultPreflight` 未固定 `target_node: 'local'` 却硬传 Hub 本地 `workspace`，卸载到异构节点时触发路径拒收 | **Fixed** | `dispatcher/core/agent-scheduler.ts`, `tests/unit/p40-review-bugfixes.test.ts` |
| **BUG-017** | P1 | 前端正确性 | Command Center 内联审批与刷新按钮直接 `fetch()` 未校验 `res.ok`，失败时 UI 仍乐观置绿 | **Fixed** | `dispatcher/web/ui/views/command-center.ts`, `tests/unit/p40-review-bugfixes.test.ts` |
| **BUG-018** | P2 | 运维存储 | P35/P38 新增 SQLite 表（`agent_schedule_runs`、`agent_team_runs`、`agent_memory_entries` 过期行）缺少周期性自动清理 | **Fixed** | `dispatcher/core/store/schedule-repository.ts`, `dispatcher/core/store/team-repository.ts`, `dispatcher/core/state-store.ts`, `dispatcher/core/agent-scheduler.ts` |
| **BUG-019** | P2 | 发布校验 | Workflow `kind: 'team'` 仅在运行时校验 Team 存在性与权限上限，发布期（`publishWorkflowVersion`）未提前阻断 | **Fixed** | `dispatcher/core/workflow-coordinator.ts`, `tests/unit/p40-agent-workflow-synergy.test.ts` |
| **BUG-020** | P2 | 架构债务 | 核心模块单文件复杂度回升（`workflow-coordinator.ts` 5,518→1,466、`mcp-server.ts` 3,618→128、`task-execution-engine.ts` 3,716→1,042、`web/src/App.tsx` 2,328→1,497 全部完成无环拆分与边界守卫） | **Fixed** | `dispatcher/core/workflow/*`, `dispatcher/core/mcp/*`, `dispatcher/core/dispatcher/execution/*`, `web/src/hooks/*`, `web/src/components/ThreadDialogs.tsx`, `web/src/lib/command-actions.ts`, `tests/unit/module-boundaries.test.ts` |
| **BUG-021** | P1 | 构建 / 安装 | 锁文件固定 113 个不可解析的腾讯云镜像 URL，标准 `npm ci` 全新安装失败 | **Fixed** | `fix/install-security-extraction` · `package-lock.json` |
| **BUG-022** | P1 | 依赖安全 | Zod、Hono 与 Dashboard 构建链存在 8 个 npm audit 受影响包（3 高危、4 中危、1 低危） | **Fixed** | `fix/install-security-extraction` · `package.json`, `package-lock.json`, Zod Schema 迁移 |
| **BUG-023** | P2 | 结果正确性 | 中文 Worker 报告经二次结构化提取可能变为英文，Schema 修复重试丢失原报告上下文 | **Fixed** | `fix/install-security-extraction` · `dispatcher/core/schema-validator.ts` |
| **BUG-024** | P1 | Dashboard / Fleet | 本地节点 `node_id` 被误读为 `id`，名称和版本为 `—`，探活请求指向 `/api/nodes/undefined/test` | **Fixed** | `fix/dashboard-v3-functional` · `web/src/lib/dashboard-data.ts`, `web/src/App.tsx` |
| **BUG-025** | P1 | Dashboard / Storage | 存储接口 `filesystem`/`roots` 字段与 UI `disk`/`totals` 读取不一致，全部数值显示 `-` | **Fixed** | `fix/dashboard-v3-functional` · `web/src/lib/dashboard-data.ts`, `FleetWorkbench.tsx` |
| **BUG-026** | P1 | Dashboard / Telemetry | readiness `state` 与 scheduler 活动字段映射错误，三层健康和工具槽位指标失真 | **Fixed** | `fix/dashboard-v3-functional` · `web/src/lib/dashboard-data.ts`, `FleetHealthPopover.tsx` |
| **BUG-027** | P1 | Dashboard / Agent | 内建 Agent 与禁用 Agent 的生命周期状态未约束编辑、删除和对话入口 | **Fixed** | `fix/dashboard-v3-functional` · `web/src/features/agents/agent-lifecycle.ts`, `AgentsWorkbench.tsx`, `OmniComposer.tsx` |
| **BUG-028** | P1 | Dashboard / 删除安全 | 自定义 Agent 删除未二次确认，点击后直接调用删除 API | **Fixed** | `fix/dashboard-v3-functional` · `agent-lifecycle.ts`, `AgentsWorkbench.tsx` |
| **BUG-029** | P1 | Dashboard / 会话状态 | `senderRole` 未映射导致用户消息显示为 assistant；跨 Agent 发起对话继承旧线程 | **Fixed** | `domain-normalizers.ts`, `App.tsx`, `ConversationStage.tsx` |
| **BUG-030** | P1 | Agent / 上下文与名称 | 自定义显示名称 `name` 被后端忽略；`pi_worker` 不消费 `assembledContextText` 导致 Persona/记忆未注入 | **Fixed** | `domain-normalizers.ts`, `AgentsWorkbench.tsx`, `pi-worker.ts` |
| **BUG-031** | P1 | Dashboard / 团队映射 | 团队 `teamId/coordinationMode` 被误读为 `id/mode`，团队选择、删除和 Arena 值失效 | **Fixed** | `domain-normalizers.ts`, `AgentsWorkbench.tsx` |
| **BUG-032** | P1 | Workflow / 生命周期 | 校验响应解包错误、发布跳过版本 validate、目录误读 `latestPublishedVersion` 导致选择 draft 并运行失败 | **Fixed** | `workflow-actions.ts`, `WorkflowsWorkbench.tsx`, `api.ts` |
| **BUG-033** | P2 | Workflow / Bundle 与 Inbox | 导出包装不能直接导入；审批后抽屉仍保留静态待审批卡片；运行版本显示 `latest` | **Fixed** | `workflow-actions.ts`, `App.tsx`, `InspectorDrawer.tsx` |
| **BUG-034** | P2 | Dashboard / 功能缺口 | 新版无从零新建 Workflow 入口；团队/定时选择含禁用项；定时卡片缺少运行状态和下次触发信息 | **Fixed** | `domain-normalizers.ts`, `WorkflowsWorkbench.tsx`, `AgentsWorkbench.tsx` |
| **BUG-035** | P1 | 会话反馈 | 发送问题后缺少即时“消息已发送 / Agent 正在工作”反馈，用户无法确认是否发出 | **Fixed** | `ConversationStage.tsx`, `chat-status.ts`, `shell.css` |
| **BUG-036** | P1 | Agent / 产品定位 | 内建角色子 Agent 出现在日常对话并作为默认目标，可直接发起会话 | **Fixed** | `agent-registry.ts`, `agent-team-service.ts`, `domain-normalizers.ts`, `App.tsx` |
| **BUG-037** | P1 | Agent 分层 / 工作台 | Role 蓝图只读不可管理、内建子 Agent 不可覆盖/删除、自定义助手无独立 Soul/MCP/Skill 且日常聊天不能委派子 Agent | **Fixed** | `agent-registry.ts`, `agent-effective-config.ts`, `delegation-runtime.ts`, `role-manager.ts`, `user-skill-store.ts`, `AgentsWorkbench.tsx` |
| **BUG-038** | P1 | Workflow / v3 工作台与删除 | v3 缺工作流删除接口、版本历史/元数据/Schema/多类型节点编辑、运行控制台与模板运维功能不全且节点绑定未适配新子 Agent 结构 | **Fixed** | `workflow-repository.ts`, `workflow-coordinator.ts`, `workflow-binding-preflight.ts`, `routes/workflows.ts`, `WorkflowStudio.tsx`, `WorkflowRunDetailModal.tsx`, `WorkflowsWorkbench.tsx` |
| **BUG-039** | P1 | Dashboard / 权限保留 | v3 编辑 Role / MCP / Agent 配置时静默放宽权限或清空已有字段 | **Fixed** | `7fdefeb` 等（Phase 1）· `agent-registry.ts`, `role-form-model.ts`, `mcp-server-form-model.ts` |
| **BUG-040** | P1 | Dashboard / 团队编辑 | v3 TeamsPanel 团队运行字段错配导致结果列不渲染，团队/擂台/定时缺少核心编辑能力 | **Fixed** | Phase 1 合入 `main` · `TeamsPanel.tsx`, `SchedulesPanel.tsx` |
| **BUG-041** | P1 | Dashboard / 配置编辑 | v3 模型与设置缺少完整编辑器，存在配置与密钥静默丢失风险 | **Fixed** | Phase 2 `89376ee` 合入 `main` · `ModelsSettingsPanel.tsx`, `BackendEditorModal.tsx`, `WorkerEditorModal.tsx` |
| **BUG-042** | P1 | Dashboard / 版本治理 | v2/v3 路由演练字段名错必 400；v3 缺 Agent 版本治理与运行质量面板 | **Fixed** | Phase 3 `f13ecbc` 合入 `main` · `AgentsWorkbench.tsx`, `AgentOpsPanel.tsx` |
| **BUG-043** | P1 | Dashboard / 数据契约 | 活跃告警因响应结构错配恒为 0、版本检查未解包、能力匹配器字段/单位/运算符错位 | **Fixed** | Phase 4A `099ee1e` 合入 `main` · `dashboard-data.ts`, `fleet-models.ts`, `App.tsx` |
| **BUG-044** | P2 | Dashboard / 旧版退役 | v3 缺 Vite 产物时回退旧 HTML，界面残留旧版跳转入口 | **Fixed** | Phase 4B `7fdefeb` 合入 `main`（v2 源码已删，`/legacy` 302 跳 `/`）· `static-assets.ts`, `server.ts` |
| **BUG-045** | P1 | 项目工作区 | 对话选择项目后发送消息报项目路径不存在 | **Fixed** | `domain-normalizers.ts` / `App.tsx` 工作区透传修复（见 §2 明细） |
| **BUG-046** | P1 | 子代理并发 / 生命周期 | 短生命周期 `kdk` CLI 子进程实例化 `Dispatcher` 时，构造函数把同库其他存活进程正在执行的 `running` 子代理提案误标为“重启中断”，导致子任务完成后静默跳过汇总与回复 | **Fixed** | `subagent-proposal-service.ts`, `dispatcher.ts`, `subagent-proposal-repository.ts`, `schema.ts`, `state-store.ts` |
| **BUG-047** | P2 | 拓扑标签 / 误导性输出 | 非 Hub 节点执行 `kdk fleet status` / `kdk fleet verify` 时本地节点硬编码 `${localNodeId} (Hub)` 标签，误导模型把普通节点当成 Hub | **Fixed** | `dispatcher/core/fleet-ops.ts` |
| **BUG-048** | P1 | 构建 / CLI 可执行权限 | `tsc` 输出 `dist/dispatcher/cli/index.js` 默认 `0644` 且 `build` 脚本未补 `chmod +x`，开发机软链接 `/opt/homebrew/bin/kdk` 直接执行报 `Permission denied`（exit 126） | **Fixed** | `package.json`, `dispatcher/cli/index.ts` |
| **BUG-049** | P1 | 工作流归属 / 前端卡片 | `workflow_runs` 无会话归属导致子任务落 `auto_day` 桶且删除会话不级联；空对话欢迎页误渲染全局最近工作流；输入框工作流模式不建会话；工作流详情抽屉与内联卡片状态静态不刷新 | **Fixed** | `9042ac3`、`fcf7fc9`（随 `v0.14.0` 发布）· `workflow-coordinator.ts`, `schema.ts`, `session-repository.ts`, `session-deletion-service.ts`, `agent-team-service.ts`, `teams.ts`, `App.tsx`, `InspectorDrawer.tsx`, `InlineChatCards.tsx` |
| **BUG-050** | P1 | 会话目标漂移 | 运维专家独立气泡发出后，`mapThreadRow` 以最后一条消息 `target_id` 作为会话目标，导致切回通用助手继续追问被误判为新目标而新开对话线程 | **Fixed** | `3c73f82`（随 `v0.14.0` 发布）· `team-repository.ts` |
| **BUG-051** | P2 | 运维口径 / 链路归属 | 占位部署档案（`service_name: not-configured`）使 `mac-m5` 被错误报告为 `managed=true`；`invoke_workflow_request` 回退路径漏传 `chatThreadId` 丢失对话归属 | **Fixed** | `fcf7fc9`（随 `v0.14.0` 发布）· `ops-fleet-service.ts`, `agent-team-service.ts` |
| **BUG-052** | P0 | 子进程稳定性 | `runBoundedSubprocess` 未监听 `child.stdin` `error`，子进程提前退出时写入 stdin 触发未捕获 `EPIPE` 直接杀死 Node 进程；入口已 `aborted` 的 `AbortSignal` 仍照常执行子进程 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/custom-tools.ts` |
| **BUG-053** | P0 | 凭证存储并发 | `gateway.yaml` 直接截断覆盖写且无跨进程锁，并发读到空文件时误重新生成 `master_token` 并清空全部令牌；单次鉴权重复同步读盘解析多次 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/remote-server.ts` |
| **BUG-054** | P1 | 任务状态机 | `transitionStatus` 无终态保护且事务外读旧状态，已 `cancelled`/`timed_out` 任务可被迟到的 `succeeded`/`failed` 覆盖并刷新 `finished_at` | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/store/task-repository.ts`, `dispatcher/core/dispatcher/task-execution-engine.ts` |
| **BUG-055** | P1 | 沙箱清理安全 | `activeRunIds` 通过 `listTasks({limit:500})` 获取但被仓储上限 200 截断，队列积压超 200 时较老活跃任务沙箱可能被卫生/自动运维清理误删 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/dispatcher.ts`, `dispatcher/core/ops-host-adapter.ts`, `dispatcher/core/store/task-repository.ts` |
| **BUG-056** | P1 | 对话消息分页 | `listChatMessages` 用 `ORDER BY id ASC LIMIT ?` 取最旧 100/200 条，长对话超过 200 条后新消息与回复在 Dashboard 刷新/发送后不可见 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/store/team-repository.ts`, `dispatcher/core/agent-team-service.ts`, `dispatcher/web/routes/teams.ts` |
| **BUG-057** | P1 | 长任务对话链路 | 对话轮询超 10 分钟把 `finished with status 'running'` 当最终回复永久入库且无完成回写；请求体沿用 64KB 上限致粘贴长日志 413；前端长请求失败后无后台结果恢复 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/agent-team-service.ts`, `dispatcher/web/routes/teams.ts`, `dispatcher/core/store/team-repository.ts`, `web/src/App.tsx` |
| **BUG-058** | P1 | 删除/取消存在性判断 | 工作流整删/版本删除、会话删除阻断与取消检查用 `limit:500/200` 列表后过滤判断活跃运行，历史运行超限或跨租户占满后漏检正在运行的 workflow | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/session-deletion-service.ts`, `dispatcher/core/chat-session-sync.ts`, `dispatcher/core/store/workflow-repository.ts` |
| **BUG-059** | P1 | 下载安全 / SSRF | 升级 tarball/manifest/校验和下载使用默认 `redirect:'follow'` 跟随后才检查 `res.url`（SSRF 请求已发出），且 `arrayBuffer()` 无字节上限整包读入内存 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/release-updater.ts` |
| **BUG-060** | P1 | MCP 安全与连接池 | stdio MCP 子进程隐式继承全部 `process.env` 泄露宿主密钥；`ensureConnected` 先 `await closeServer` 再查 `connecting` 产生并发孤儿连接；`closeAll` 漏关在途连接；空闲定时器 `void closeServer` 未兜底 rejection | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/mcp-client-pool.ts` |
| **BUG-061** | P1 | OAuth / 认证边界 | `/oauth/register` DCR 客户端只存无界内存 Map 不持久化（重启后 `redirect_uri` 校验失效、内存可刷爆）；`pendingAuthCodes` 过期项无清理；`refresh_token` grant 在客户端省略 `client_id` 时跳过机密客户端校验；认证表单 `JSON.parse` 异常返回 500 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/remote-server.ts` |
| **BUG-062** | P1 | 内存泄漏与未处理 Promise | `WorkflowCoordinator.runOptionsByRunId`/`cancelledRuns` 只增不减；多处 `void promise.finally(...)` 与 fire-and-forget Promise 无 rejection 兜底（unhandledRejection 崩溃风险）；`shutdown()` 未等待 `mcpPool.closeAll()` 即关 SQLite | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/dispatcher/agent-workflow-runner.ts`, `dispatcher/core/subagent-proposal-service.ts`, `dispatcher/core/dispatcher.ts` |
| **BUG-063** | P1 | Agent 工作流取消 | `executeAgentWorkflow` 内部 `for` 派发循环不在每次派发前检查取消，且 `persist()` 无条件回写 `'running'` 覆盖已取消状态，取消快照与并发派发产生孤儿运行子任务 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/dispatcher/agent-workflow-runner.ts` |
| **BUG-064** | P2 | 项目配置存储 | `ProjectManager.saveFile` 直接非原子覆盖写 YAML 且读-改-写无串行锁，并发创建/归档互相覆盖丢项目，同步读取读到半截 YAML 触发 500 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/project-manager.ts` |
| **BUG-065** | P2 | 运维协作工具 | 本轮存在运维咨询结果时通用助手自己的回复被硬编码中文整段覆盖；`OPS_CONSULT_EVENT` 从最早 300 条事件查起易漏；父任务取消或咨询超时不取消运维子任务 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/agent-team-service.ts`, `dispatcher/core/ops-consult.ts`, `dispatcher/core/dispatcher/task-execution-engine.ts` |
| **BUG-066** | P2 | SSE 流与日志帧 | SSE 写入忽略背压无高水位保护，慢客户端缓冲无限增长；`...event.payload` 在 `ts`/`event` 之后展开覆盖信封字段；`worker_log` 256KB 硬切分损坏跨块 UTF-8 字符和整行 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/web/sse.ts` |
| **BUG-067** | P2 | 重试定时器 | `tryScheduleRetry` 的退避 `setTimeout` 未 `unref()`，短生命周期 CLI/MCP 调用在退避窗口内（最长 5 分钟）无法退出 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/dispatcher/task-execution-engine.ts` |
| **BUG-068** | P2 | Linux 工作树依赖 | 隔离工作树复制 `node_modules` 超时仅 20s 且失败静默吞掉，遗留半拷贝目录使后续构建/测试因依赖残缺异常失败 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/platforms/linux.ts` |
| **BUG-069** | P2 | 分页参数健壮性 | 多个仓储 `limit` 用 `Math.floor` 未防 `NaN`（`?limit=abc` 触发 node:sqlite `datatype mismatch` 500），`offset` 等数值参数缺乏有限性归一 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/store/session-repository.ts`, `dispatcher/core/store/team-repository.ts`, `dispatcher/core/store/schedule-repository.ts`, `dispatcher/core/store/workflow-repository.ts`, `dispatcher/core/store/task-repository.ts` |
| **BUG-070** | P2 | 前端对话状态正确性 | 乐观用户气泡发送失败不回滚；全局 `tasks` 仅 40/100 条导致待审批角标闪烁与「正在工作」进度丢失；工作流启动/审批回调缺当前线程守卫导致跨会话串消息 | **Fixed** |  `main` 本地工作树修复 · `web/src/App.tsx`, `web/src/lib/api.ts`, `dispatcher/web/routes/tasks-traces.ts`, `dispatcher/core/store/task-repository.ts` |
| **BUG-071** | P2 | 会话列表性能与分页 | 侧边栏会话最多加载 200 个且无后端分页/加载更多入口；`mapThreadRow` 每个会话额外执行 2 次 SQL（N+1），发送期每 2.5s 全量拉取放大主进程同步 DB 压力 | **Fixed** |  `main` 本地工作树修复 · `dispatcher/core/store/team-repository.ts`, `dispatcher/web/routes/teams.ts`, `web/src/App.tsx`, `web/src/lib/api.ts` |
| **BUG-072** | P3 | 文案与错误响应收口 | 任务详情取消确认弹窗硬编码中文未随语言切换；Web/Gateway 500 响应直接回传内部异常原文泄露本地路径等细节 | **Fixed** |  `main` 本地工作树修复 · `web/src/features/work/TaskDetailModal.tsx`, `dispatcher/web/server.ts`, `dispatcher/core/remote-server.ts` |
| **BUG-073** | P1 | 审批合并安全 | 隔离工作树已被清理的历史 `pending_approval` 任务仍允许通过 `approveAndMerge` 回退读取残留 `patch.diff` 对源仓库执行 `git apply`，误点批准会把过期补丁打进当前源码 | **Fixed** | `main` 本地工作树修复 · `dispatcher/core/dispatcher/worktree-approval-service.ts`, `dispatcher/web/routes/tasks-traces.ts` |
| **BUG-074** | P1 | 副作用重放 / 超时倒挂 | `ops_remediate`/`ops_execute_action` 在 `idempotent: true` 的 `tool_runner` 角色下超时会被自动重试重放；本地调 Hub 修复超时写死 20s 小于服务端重启预算（90s waitForOnline），客户端放弃后服务端仍在执行 | **Fixed** | `dispatcher/core/task-recovery.ts`, `dispatcher/core/dispatcher/task-execution-engine.ts`, `dispatcher/core/ops-tool-runtime.ts`, `dispatcher/core/ops-hub-client.ts` |
| **BUG-075** | P1 | 重启投递报错晦涩 | 对网络不可达节点调用 HTTP `/ops/restart` 必然失败，`restartNode` 默认 10s `controller.abort()` 抛出未翻译的 `This operation was aborted`，经 `ops_action_failed`/`hub_mcp_tool_error` 多层 JSON 包装难以阅读 | **Fixed** | `dispatcher/core/node-federation.ts`, `dispatcher/core/ops-remediate-executor.ts`, `dispatcher/core/ops-hub-client.ts` |
| **BUG-076** | P1 | 快照离线统计失真 | 机群快照离线时长/连续探测失败次数只读 `ops-preflight-state.json`（Hub 上未生成该文件），导致已离线超时节点两项统计恒为 0、策略误判 `anomaly_threshold_not_met` | **Fixed** | `dispatcher/core/ops-fleet-service.ts` |
| **BUG-077** | P1 | 巡检修复容错与快照串行慢探测 | `ops.fleet-patrol` 对未达阈值的离线建议仍推入人工重启审批，或批准后目标 HTTP 不可达导致整段巡检以晦涩错误 `failed`；快照串行探测多节点耗时接近 20s 客户端超时线 | **Fixed** | `dispatcher/core/ops-tool-runtime.ts`, `dispatcher/core/ops-fleet-service.ts`, `dispatcher/adapters/ops-fleet-tools.ts` |
| **BUG-078** | P1 | Hub 缓存预热漏写边车清单 | `warmHubReleaseCache` 校验了官方 manifest 但只落 `.tar.gz` 不写 `<archive>.manifest.json` 边车，而 `auditHubReleaseCache` 审计缺边车即判 invalid，导致缓存预热后永远无法通过健康审计、预热下载元数据还存在跟随重定向风险 | **Fixed** | `dispatcher/core/ops-host-adapter.ts` |
| **BUG-079** | P1 | Hub 自升级目录错配与缺非 git 安装路径 | `resolveProjectRoot` 优先取 `process.cwd()`，Hub Web 服务工作目录指向独立 git 克隆 `/home/ubuntu/codeworks/KestrelDock` 时，Hub 自升级更新并编译该克隆后重启 systemd，但实际运行二进制位于 `~/.local/lib/node_modules/kestreldock`（非 git 包目录），出现“显示升级成功但进程版本不变”；且自升级只支持 `git checkout --detach`，不支持非 git 包目录的原子发布包替换 | **Fixed** | `dispatcher/core/release-updater.ts` |
| **BUG-080** | P1 | Dashboard 升级假运行与节点/Hub 升级策略不一致 | SSE 每 1.5s 触发 `App` 重渲染生成新 `onRefresh` 引用，`FleetWorkbench` 轮询 `useEffect` 依赖 `onRefresh` 导致 3s `setInterval` 被不断清除而饿死（实测 8s 内 0 请求），页面永久停在 `running/backing_up_hub` 而吞掉错误；后端任务仅存内存且 Hub 重启后清空为 `idle`、无取消/超时/历史接口；Hub 自升级重启即写 `succeeded` 无重启后健康核验与自动回滚，git 构建失败无回滚，非 Hub 节点误把本机 git 仓库当 Hub | **Fixed** | `web/src/features/fleet/FleetWorkbench.tsx`, `web/src/features/fleet/ops/UpgradeSyncSection.tsx`, `web/src/features/fleet/upgrade-job-model.ts`, `web/src/lib/api.ts`, `dispatcher/core/release-updater.ts`, `dispatcher/core/hub-self-update-verifier.ts`, `scripts/deploy/verify-hub-self-update.mjs`, `dispatcher/core/dispatcher.ts`, `dispatcher/web/routes/system-fleet.ts` |
| **BUG-081** | P1 | 非 Hub 升级向导语义冲突与 Hub 8790 缺升级接口 | 非 Hub 节点提示“去 Hub Dashboard 升级”，但范围下拉仍有 `Hub 与全部托管节点` 且未说明后端只是本地跳过；`升级完成后重启 Hub 服务` 复选框在 `scope=nodes` 下无效却仍默认可勾选；Hub `8790`（`kdk serve`）未挂载升级 REST 接口，而 Hub Web（`8787`）仅监听 loopback，非 Hub Dashboard 无法直接委托 Hub 升级 | **Fixed** | `dispatcher/core/release-upgrade-http.ts`, `dispatcher/core/remote-server.ts`, `dispatcher/web/routes/system-fleet.ts`, `web/src/features/fleet/FleetWorkbench.tsx`, `web/src/features/fleet/ops/UpgradeSyncSection.tsx`, `web/src/features/fleet/upgrade-job-model.ts` |
| **BUG-082** | P1 | ACP 输出混入思考过程与非消息块 | `cli-worker.ts` 真实任务执行与 `worker-registry.ts` L3 冒烟在处理 ACP `session/update` 时未检查 `update.sessionUpdate` 类型，把 `agent_thought_chunk`（模型思考过程）、`user_message_chunk` 等文本拼接进最终答案，导致 Kimi Code ACP 输出出现“思考文字 + OK”混杂内容 | **Fixed** | `dispatcher/core/acp-utils.ts`, `dispatcher/adapters/cli-worker.ts`, `dispatcher/core/worker-registry.ts` |
| **BUG-083** | P0 | 安全 / SSRF 与凭据外泄 | `POST /api/ops/hub-connection/test` 缺 `assertSafeNodeUrl` 校验且在 `token` 留空时将已保存的生产 Hub Bearer Token 发往任意草稿 `hub_url`；`hubUrlAllowsPrivateHttp` 用 `fc`/`fd` 前缀误将公网域名判为 IPv6 ULA 放行明文 HTTP | **Fixed** | `dispatcher/core/ops-hub-config.ts`, `dispatcher/web/routes/ops-autonomy.ts` |
| **BUG-084** | P0 | 安全 / P46 权限红线 | `shouldAutoExecuteUnderPolicy('auto_all')` 直接返回 `true` 绕过 `admin`/`deploy` 高危红线；`delegation-runtime.ts` 与 `subagent-proposal-service.ts` 未对子 Agent 套用 `applyPermissionProfileEnvelope` 导致提权子 Agent 被误判为只读分析 | **Fixed** | `dispatcher/core/subagent-instance.ts`, `dispatcher/core/dispatcher/delegation-runtime.ts`, `dispatcher/core/subagent-proposal-service.ts`, `dispatcher/core/dispatcher.ts` |
| **BUG-085** | P0 | 多租户隔离与路由权限 | 群聊回复气泡漏传 `tenantId`、`getGroupTurn`/`cancelGroupTurn`/`getGroupConfig`/`saveGroupConfig` 与 `clearSessionApprovalGrants`/`deleteByThread` 缺少租户校验；`isTenantScopedApiPath` 遗漏全部 P42/P46/群聊/会话操作新接口致远端多租户 403 | **Fixed** | `dispatcher/core/store/schema.ts`, `dispatcher/core/store/team-repository.ts`, `dispatcher/core/store/subagent-proposal-repository.ts`, `dispatcher/core/state-store.ts`, `dispatcher/core/group-chat-orchestrator.ts`, `dispatcher/core/agent-team-service.ts`, `dispatcher/web/routes/teams.ts`, `dispatcher/web/auth.ts` |
| **BUG-086** | P1 | 群聊生命周期与正确性 | 群聊取消不终止在途子任务且 `cancelledTurnIds` 无限增长；删除/取消会话未调用 `cancelGroupTurnByThread` 且未清理 `agent_chat_group_members`/`agent_chat_group_turns`；返工循环末尾硬编码 `break` 导致 `maxReworkRounds=2` 无法复审返工 | **Fixed** | `dispatcher/core/group-chat-orchestrator.ts`, `dispatcher/core/agent-team-service.ts`, `dispatcher/core/chat-session-sync.ts`, `dispatcher/core/store/team-repository.ts`, `dispatcher/core/dispatcher.ts` |
| **BUG-087** | P1 | 运维卫生 / 磁盘与内存 | Hub 归档自升级与回滚遗留的 `*.prev-*` / `*.failed-*` 完整包副本无自动保留裁剪，低盘 VPS 易满盘；`stageVerifiedPackageDir` 整包 `readFile` 读入堆内存算 SHA-256 | **Fixed** | `dispatcher/core/release-updater.ts`, `dispatcher/core/hub-self-update-verifier.ts` |
| **BUG-088** | P2 | Web 静态服务一致性 | `/v3/*` 静态路由漏传 `dashboardDistDir` 且 `/v3*`/`/favicon.svg` 不支持 `HEAD`；哈希构建产物每次同步 `readFileSync` 阻塞事件循环 | **Fixed** | `dispatcher/web/server.ts`, `dispatcher/web/static-assets.ts` |
| **BUG-089** | P2 | 安全边界 / API 一致性 | `user-skill-store.ts` 未对根目录及 `SKILL.md` 做 `lstatSync` 符号链接防护；`POST /api/agents` 不接受 `permission_profile: null`（与 `PUT` 语义不一致） | **Fixed** | `dispatcher/core/user-skill-store.ts`, `dispatcher/web/routes/agents.ts` |
| **BUG-090** | P2 | 前端性能与 UX | Dashboard v3 全部 6 个工作台打进单一 `745.57 kB` JS bundle 触发 Vite 分包告警；`OpsAutonomyPanel.toggleSchedule` 失败静默吞错；`markdown-ast.ts` 冗余死分支 | **Fixed** | `web/src/App.tsx`, `web/src/features/ops/OpsAutonomyPanel.tsx`, `web/src/lib/markdown-ast.ts` |
| **BUG-091** | P0 | 安全 / 浏览器校验可靠性 | `html-artifact-verifier.ts` 无网络出站拦截致不可信 HTML 可 SSRF 本地服务（`8787`/`8790`/元数据）；深 `TMPDIR` 下 Chrome `SingletonSocket` 超 Linux `AF_UNIX` 108B 上限 `SIGABRT`；CDP 断连挂起、`json/list` 无重试且 Linux 漏扫 Playwright Chromium | **Fixed** | `dispatcher/core/html-artifact-verifier.ts`, `tests/unit/review-v014-p51-hardening.test.ts` |
| **BUG-092** | P1 | 安全 / 悬空符号链接越界 | `project-verification.ts` 用 `existsSync` 检查后再 `realpathSync`，悬空符号链接（`.kdk` 或 `.kdk/verification.yaml`）逃过校验导致 `saveProjectVerificationSpec` 越界写盘 | **Fixed** | `dispatcher/core/project-verification.ts`, `tests/unit/review-v014-p51-hardening.test.ts` |
| **BUG-093** | P1 | 安全 / 租户权限与资源边界 | `/api/federation/agent-directory?refresh=1` 允许非平台租户触发全网节点 RPC 扇出；`/api/agent-chat/threads/:id/artifact-file` 漏处理 `HEAD` 且未拦截反斜杠/NUL；`snapshotTargetVersion` 无常规文件与大小上限校验 | **Fixed** | `dispatcher/web/routes/teams.ts`, `dispatcher/core/group-artifact-store.ts`, `tests/unit/review-v014-p51-hardening.test.ts` |
| **BUG-094** | P1 | 联邦目录元数据失真 | `getLocalFederationAgentDirectory` 在 Agent 显式配置 `model_backend` 时跳过 `backends.get()` 导致 `isLocal` 恒为 `null`，并残留未使用死字段 `localAgentDirMemo` | **Fixed** | `dispatcher/core/dispatcher.ts`, `tests/unit/review-v014-p51-hardening.test.ts` |
| **BUG-095** | P2 | 前端性能 / 首屏包回归 | `App.tsx` 与 `GroupChatBar.tsx` 同步静态导入 `TaskDetailModal`/`WorkflowRunDetailModal`/`ArenaRunDetailModal`/`GroupMembersModal`，首屏入口包由 `232.91 kB` 回涨至 `329.60 kB`（gzip `104.28 kB`） | **Fixed** | `web/src/App.tsx`, `web/src/features/chat/GroupChatBar.tsx` |
| **BUG-096** | P2 | 前端异步竞态与过期错误滞留 | `ProjectVerificationSection` 切换 `projectId` 无序号守卫；`ScheduleTaskOutputPanel` 切 `runId` 不清空旧 `error`/`artifact` 且连点产物存在竞态；`WorkflowsWorkbench.loadVersions` 缺请求序号守卫且多处操作提示硬编码中文 | **Fixed** | `web/src/features/work/ProjectVerificationSection.tsx`, `web/src/features/agents/SchedulesPanel.tsx`, `web/src/features/workflows/WorkflowsWorkbench.tsx` |
| **BUG-097** | P2 | 前端弹窗交互一致性 | `ArenaRunDetailModal` 缺 `runId` 竞态守卫、未接入 `ModalDialog` 顶部固定 `error` 槽且删除用内联确认块并残留未用 `showToast`；`GroupMembersModal` 错误条随滚动丢失且另存跨节点模板时未提示远程绑定范围 | **Fixed** | `web/src/components/ArenaRunDetailModal.tsx`, `web/src/features/chat/GroupMembersModal.tsx` |
| **BUG-098** | P1 | 测试隔离 / 生产节点误派发 | `scripts/run-tests.mjs` 的 `createFileEnv` 漏隔离 `KESTRELDOCK_NODES_FILE`，`subagent-proposal-contract-inheritance.test.ts` 未覆盖 `nodesFile`，在 Hub 宿主机跑单测会读取真实 `~/.kestreldock/nodes.yaml` 并向线上节点（如 `mac-m5`）真实派发测试任务 | **Fixed** | `scripts/run-tests.mjs`, `scripts/run-tests.test.mjs`, `tests/unit/subagent-proposal-contract-inheritance.test.ts` |
| **BUG-099..110** | P0–P3 | P52–P55 硬化与网关缓存 | 多租户 Eval 隔离、`distill` 校验通过率、重复失败记账、`decodeURIComponent` 容错、SSE 超时/心跳/CRLF、FTS5 同步、跨轮 Token 汇总、Steer 目标、local failover、时间线排序与 `GatewayAuthStore` 纳秒级 stat 防竞态 | **Fixed** | `dispatcher/core/*`, `dispatcher/web/routes/p55-eval-distill.ts`, `tests/unit/review-v014-p55-hardening.test.ts` |
| **BUG-111** | P1 | 安全 / 纵深鉴权与联邦任务接口一致 | `/api/tasks/:runId/review|approve|reject` 路由层未做 `auth.getAuthorizedTask` 纵深校验；`/api/tasks/:runId` 与 `/events` 仅查本地任务不支持联邦远程运行 | **Fixed** | `dispatcher/web/routes/tasks-traces.ts`, `tests/unit/bug-hardening-111-119.test.ts` |
| **BUG-112** | P0 | 安全 / 工作区白名单绕过与磁盘探测 | `POST /api/evals/suites` 与 `/run` 将未校验的 `workspaceFixture` 直接传入 `runDeliverableVerification`（`catch` 仍透传）致跨目录文件存在性/密钥探测；`workflow-coordinator` 的 `deliverable_deterministic_check` 漏校验 `inputs.workspace` 白名单 | **Fixed** | `dispatcher/web/routes/p55-eval-distill.ts`, `dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/dispatcher.ts`, `tests/unit/bug-hardening-111-119.test.ts` |
| **BUG-113** | P1 | API 容错与多租户边界 | `POST /api/evals/suites/:id/run` 非法 `suiteId` 未捕获抛出 500；`/api/tasks/:id/timeline` 漏透传 `auditContext` 且未拦截缺 `tenantId` 的非平台主体；部分 GET 路由漏支持 `HEAD` | **Fixed** | `dispatcher/web/routes/p55-eval-distill.ts`, `tests/unit/bug-hardening-111-119.test.ts` |
| **BUG-114** | P1 | 联邦群聊返工与增量修改同步 | 远端节点返工（`rework`）及交付后增量修改（`artifact_crud`）完成后未回拉远端更新文件，导致 Hub 复验与快照仍读取返工前旧副本 | **Fixed** | `dispatcher/core/group-artifact-flow.ts`, `tests/unit/bug-hardening-111-119.test.ts` |
| **BUG-115** | P1 | 团队评测 Token 统计失真 | `POST /api/evals/suites/:id/run` 执行 `targetKind='team'` 用例硬编码 `tokensUsed: 0`，导致 `maxTokens` 断言失效与 A/B 成本对比恒为 0 | **Fixed** | `dispatcher/web/routes/p55-eval-distill.ts`, `tests/unit/bug-hardening-111-119.test.ts` |
| **BUG-116** | P2 | 单聊工作流提炼丢失 Agent 绑定 | `distillThreadToWorkflowDraft` 单聊分支硬编码 `roleId: 'general/researcher'`，丢失实际会话的 `agentId`（如 `ops-agent`/自定义助手） | **Fixed** | `dispatcher/core/agent-workflow-distiller.ts`, `tests/unit/bug-hardening-111-119.test.ts` |
| **BUG-117** | P2 | 节点质量账本角色熔断漏报与临时文件 | `NodeQualityLedger` 仅在通配 `*` 熔断时触发 `onCircuitOpened` 漏报单角色熔断事件；`persistToDisk` 重命名失败时残留 `.tmp.*` 文件 | **Fixed** | `dispatcher/core/federation-quality-routing.ts`, `tests/unit/bug-hardening-111-119.test.ts` |
| **BUG-118** | P2 | 前端 Eval 与 MemoryPanel 竞态与陈旧状态 | `GoldenEvalSection` 切套件缺请求序号守卫、运行中未禁用下拉框、清空列表不重置选中且吞掉 `loadRuns` 错误；`MemoryPanel` 删除条目未同步移除 `searchHits` 且切类型筛选丢失检索命中 | **Fixed** | `web/src/features/agents/ops/GoldenEvalSection.tsx`, `web/src/features/agents/MemoryPanel.tsx` |
| **BUG-119** | P2 | 规则建议重复刷屏与降级风险 | `proposeAgentRuleMemory` 省略 `entryKey` 时每次生成随机键导致相同纠偏/提炼规则重复堆积，且可能将已确认 `active` 规则覆盖回 `proposed` | **Fixed** | `dispatcher/core/store/schedule-repository.ts`, `tests/unit/bug-hardening-111-119.test.ts` |
| **BUG-120** | P0 | 安全 / 事件调度跨租户广播越权 | `AgentScheduler.emitEvent` 在平台事件（`tenantId` 为 `null`/`undefined`）下调用 `listSchedules` 未限定 `tenant_id IS NULL`，导致平台级 `workflow.*` 与 `node.circuit_opened` 事件误触发所有租户的事件调度并泄漏平台元数据 | **Fixed** | `dispatcher/core/store/schedule-repository.ts`, `dispatcher/core/agent-scheduler.ts`, `dispatcher/core/dispatcher.ts`, `tests/unit/bug-hardening-120-125.test.ts` |
| **BUG-121** | P1 | 安全 / 联邦 SSE 无界缓冲 DoS 与帧截断 | `subscribeRemoteTaskStream` 未设缓冲区上限易被恶意/异常节点 OOM 撑爆，且 `\r\n` 跨 TCP 分片拆裂无法归一、EOF 末尾残帧丢弃、未对齐 `max_seconds` | **Fixed** | `dispatcher/core/node-federation.ts`, `tests/unit/bug-hardening-120-125.test.ts` |
| **BUG-122** | P1 | 稳定性 / 联邦文件阻塞读与终态事件截断 | `/federation/task-file` 使用同步 `fs.readFileSync` 整块读入最高 50MB 阻塞事件循环；`/federation/tasks/:runId/stream` 缺 SSE 背压上限，且已终态任务超过 200 条事件时只推前 200 条即关闭截断 | **Fixed** | `dispatcher/core/remote-server.ts`, `tests/unit/bug-hardening-120-125.test.ts` |
| **BUG-123** | P0 | 安全 / 联邦客户端重定向 SSRF 与凭据泄漏 | `node-federation.ts` 中 `openRemoteArtifactStream`、`restartNode`、`probeNode` 的 `fetch` 调用缺少 `redirect: 'manual'`，恶意/异常节点可借 302 重定向诱导 SSRF 或泄漏凭据；`probeNode` 异常体读取无上限 | **Fixed** | `dispatcher/core/node-federation.ts`, `tests/unit/bug-hardening-120-125.test.ts` |
| **BUG-124** | P1 | 高可用 / 自动故障转移单跳即弃 | `task-execution-engine.ts` 的 P54.3 故障转移仅尝试 1 个备选节点即抛错，在多节点集群同时宕机 2 个节点时无法继续切往健康节点或本地节点 | **Fixed** | `dispatcher/core/dispatcher/task-execution-engine.ts`, `tests/unit/bug-hardening-120-125.test.ts` |
| **BUG-125** | P2 | 可靠性 / 事件调度串行异常中断 | `AgentScheduler.emitEvent` 遍历触发监听同一事件的多个调度时未对单个调度做异常隔离，首个调度抛出异常会直接中止后续同事件调度 | **Fixed** | `dispatcher/core/agent-scheduler.ts`, `tests/unit/bug-hardening-120-125.test.ts` |
| **BUG-126** | P0 | 安全 / 会话跨租户绑定他人项目 | `POST /api/sessions` 与 `PATCH /api/sessions/:id` 接受任意 `project_id` 未校验租户归属，租户 B 可将会话绑定至租户 A 的项目 | **Fixed** | `dispatcher/web/routes/gateway-projects-sessions.ts`, `tests/unit/bug-hardening-126-130.test.ts` |
| **BUG-127** | P1 | 安全 / 项目路径存在性探测 | `POST /api/projects`（`action='add'`）在调用 `assertWorkspaceAllowed` 之前先执行 `fs.existsSync`/`statSync`，暴露白名单外宿主机目录存在性 | **Fixed** | `dispatcher/web/routes/gateway-projects-sessions.ts`, `tests/unit/bug-hardening-126-130.test.ts` |
| **BUG-128** | P1 | 安全与容错 / 跨租户聊天补齐与脏 JSON 崩坏 | `GET /api/agent-chat/threads/:id` 调用 `reconcilePendingChatMessages` 未传 `tenantId` 致跨租户触发远端 RPC 与更新；`local.resultJson` 裸 `JSON.parse` 异常会中止其余补齐 | **Fixed** | `dispatcher/core/agent-team-service.ts`, `dispatcher/web/routes/teams.ts`, `tests/unit/bug-hardening-126-130.test.ts` |
| **BUG-129** | P0 | 安全与性能 / 产物下载符号链接逃逸与同步阻塞读 | `/api/tasks/:runId/artifacts/:name/download` 仅做词法路径校验未防符号链接逃逸、缺 50MB 上限与安全头；三处下载接口均用 `fs.readFileSync` 同步读入最高 50MB 阻塞事件循环 | **Fixed** | `dispatcher/web/routes/tasks-traces.ts`, `dispatcher/web/routes/teams.ts`, `tests/unit/bug-hardening-126-130.test.ts` |
| **BUG-130** | P0 | 安全 / `ArtifactStore.readArtifactChunk` 符号链接逃逸 | `readArtifactChunk`（供 MCP `get_artifact` 与 `/api/tasks/:id/artifacts/:name` 调用）未执行 `lstat` 拒绝符号链接及 `realpath` 目录边界校验，运行目录内符号链接可越界读取宿主机文件 | **Fixed** | `dispatcher/core/store/artifact-store.ts`, `tests/unit/bug-hardening-126-130.test.ts` |
| **BUG-131** | P0 | 安全 / 只读 MCP 网关 `/mcp/ro` 13 个变更工具漏拦 | `mcp-server.ts` 中 `upsert_agent`/`register|activate|rollback|deprecate_agent_version`/`set_agent_rollout_policy`/`create|resume|cancel_agent_workflow`/`manage_schedule`/`trigger_schedule`/`put_agent_memory`/`cancel_task` 漏检 `options.readOnly`，只读令牌可执行写与触发操作 | **Fixed** | `dispatcher/core/mcp-server.ts`, `tests/unit/bug-hardening-131-134.test.ts` |
| **BUG-132** | P0 | 安全 / 跨租户工作流审计泄漏与 `list_tasks` 分页饿死 | `manage_workflow_version(list_versions)` 在租户无权版本时仍返回 `getWorkflowCatalogEvents`；`list_tasks` 先 SQLite `LIMIT` 后按租户过滤导致多租户分页饿死；`create_artifact_download_link` 校验漏传 `auditContext`/`tenantId` | **Fixed** | `dispatcher/core/mcp-server.ts`, `tests/unit/bug-hardening-131-134.test.ts` |
| **BUG-133** | P0 | 安全与原子性 / `CustomToolRegistry` `entry` 穿越与非原子覆盖 | `custom-tools.ts` 未校验 `manifest.entry` 路径穿越与符号链接逃逸，且更新已有工具时先覆盖脚本再语法校验导致语法错误直接损毁原可用工具 | **Fixed** | `dispatcher/core/custom-tools.ts`, `tests/unit/bug-hardening-131-134.test.ts` |
| **BUG-134** | P1 | 一致性 / MCP `validate_workflow` 漏传租户与记忆 `rule` 筛选缺失 | `mcp-server.ts` 的 `validate_workflow` 未透传 `tenantId`；`get_agent_memory` 列表过滤不支持 P53.4 的 `kind='rule'` | **Fixed** | `dispatcher/core/mcp-server.ts`, `tests/unit/bug-hardening-131-134.test.ts` |
| **BUG-135** | P0 | 安全 / OOXML ZIP 炸弹伪造头绕过与无界文件读取 | `office-ooxml.ts` 的 `readZipEntries` 仅累加不可信 ZIP 中央目录头 `uncompressedSize`，伪造为 1 字节可绕过 50 MiB 上限膨胀至数 GB；`extractOfficeFile` 缺输入文件大小上限 | **Fixed** | `dispatcher/adapters/office-ooxml.ts`, `dispatcher/adapters/workspace-tools.ts`, `tests/unit/bug-hardening-135-137.test.ts` |
| **BUG-136** | P1 | 安全与 DoS / `workspace-tools` 环境变量泄漏与无界读写/递归 | `runGrepTool` 启动 `rg` 继承完整宿主 `process.env`；`runReadTool`/`runEditTool` 缺 10 MiB 文件大小上限；`runFindTool`/`runGrepFallbackJs` 缺目录深度限制且未跳过符号链接 | **Fixed** | `dispatcher/adapters/workspace-tools.ts`, `tests/unit/bug-hardening-135-137.test.ts` |
| **BUG-137** | P0 | 安全 / `ProjectManager` 删盘与镜像产物符号链接逃逸 | `deleteProject(deleteFiles)` 仅做词法 `startsWith` 校验未防符号链接目录逃逸；`mirrorCompletedTaskToProject` 镜像产物与日志未检验 `lstat`/`realpath` 致符号链接可外泄宿主机文件或越界写入 | **Fixed** | `dispatcher/core/project-manager.ts`, `tests/unit/bug-hardening-135-137.test.ts` |
| **BUG-138** | P0 | 安全 / 多租户 | 租户 MCP 可见并可调用 `run_node_shell` 与 `list_nodes`，可走 Hub `ops_ssh`；`bootstrap_vps_node` 与 REST `/api/nodes` 已是平台专属 | **Fixed** | `dispatcher/core/mcp/context.ts`, `tests/unit/bug-hardening-138-151.test.ts` |
| **BUG-139** | P1 | 安全 / 只读探查 | `assertReadOnlyInspectCommand` 黑名单可被 `python3 -c` / `node -e` 写文件绕过，`ops.host-change` inspect/verify 声称只读 | **Fixed** | `4f8aef6` · `dispatcher/core/node-ops-shell.ts`, `tests/unit/mcp-remote-shell-and-instructions.test.ts` |
| **BUG-140** | P1 | 安全 / 节点策略 | `allow_remote_shell=false` / `readonly_only` 在 `requireReadOnlyCommand` 路径被跳过，inspect 仍可 SSH；`dispatch_task` `shell_exec` 同命令会被拦截 | **Fixed** | `dispatcher/core/node-ops-shell.ts`, `tests/unit/bug-hardening-138-151.test.ts` |
| **BUG-141** | P1 | Workflow / 取消 | P15 `cancelWorkflowRun` 依赖已持久化的 `taskRunId`/`childWorkflowRunId`，阶段执行中这些 ID 尚未落库，取消后子任务/子工作流继续跑 | **Fixed** | `dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/workflow/stage-executors.ts`, `tests/unit/bug-hardening-138-151.test.ts` |
| **BUG-142** | P1 | Workflow / 审批范围 | `ops.host-change` 审批冻结展示 `channel`/`verify_command`，apply 只核对 `target_node`+`apply_command`；`input_overrides` 改 `apply_command` 会在批准后因范围锁失败 | **Fixed** | `4f8aef6` + `dispatcher/core/ops-tool-runtime.ts`, `dispatcher/core/workflow/approval-artifact-service.ts`, `tests/unit/bug-hardening-138-151.test.ts` |
| **BUG-143** | P2 | 装机契约 | `bootstrap-new-node.sh` 在 `awaiting_tailscale_auth` 时 `exit 0` 且 JSON `ok:false`，`bootstrapVpsNode` 按退出码当成功返回 | **Fixed** | `dispatcher/core/node-bootstrap.ts`, `dispatcher/core/mcp/handlers/core-tasks.ts`, `tests/unit/bug-hardening-138-151.test.ts` |
| **BUG-144** | P2 | SSE 协议 | 本地 `worker_log` 把含 `\r` 的日志行原样写入 `data:`；联邦中继把远端 `event` 名直接拼进 SSE 帧 | **Fixed** | `dispatcher/web/sse.ts`, `dispatcher/core/node-federation.ts`, `tests/unit/bug-hardening-138-151.test.ts` |
| **BUG-145** | P2 | 子进程稳定性 | `runBoundedSshCommand` 写 SSH stdin 未监听 `error`，对端提前关闭时可触发未捕获 `EPIPE` | **Fixed** | `4f8aef6` · `dispatcher/core/node-ops-shell.ts` |
| **BUG-146** | P2 | 容错 | `formatTaskView` 对 `artifactsJson`/`auditJson`/`resultJson`/`metricsJson` 裸 `JSON.parse`，脏数据会让任务视图接口抛错 | **Fixed** | `dispatcher/core/dispatcher/task-execution-engine.ts`, `tests/unit/bug-hardening-138-151.test.ts` |
| **BUG-147** | P2 | Dashboard / 产物 | 本地任务 HTML 产物“在浏览器打开”走 `inline=1`，下载接口未把 `.html` 列入 MIME 且仅图片/视频允许 inline，浏览器收到附件下载 | **Fixed** | `dispatcher/core/chat-file-attachments.ts`, `dispatcher/web/routes/tasks-traces.ts`, `tests/unit/bug-hardening-138-151.test.ts` |
| **BUG-148** | P2 | Workflow / 状态机 | `updateWorkflowRun` 无终态保护，取消与执行循环之间存在把 `cancelled` 写回 `running`/`succeeded` 的窗口 | **Fixed** | `dispatcher/core/store/workflow-repository.ts`, `tests/unit/bug-hardening-138-151.test.ts` |
| **BUG-149** | P2 | 会话时间线 | `getSessionTimeline` 固定 `listTasksForSession(..., 100)`，Dashboard 会话详情超过 100 轮后只显示最早 100 条且无分页 | **Fixed** | `dispatcher/core/store/session-repository.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/web/routes/gateway-projects-sessions.ts`, `web/src/features/work/SessionDetailPanel.tsx`, `tests/unit/bug-hardening-138-151.test.ts` |
| **BUG-150** | P3 | HTTP 契约 | 租户鉴权允许任务产物下载 `HEAD`，路由只处理 `GET`，`HEAD` 落到 404 | **Fixed** | `dispatcher/web/routes/tasks-traces.ts`, `tests/unit/bug-hardening-138-151.test.ts` |
| **BUG-151** | P3 | Agent Workflow 恢复 | 恢复子任务 `listTasks({ limit: 100 })`，意图事件 `getAgentWorkflowEvents(..., 501)`，超限后漏恢复或误判未派发 | **Fixed** | `dispatcher/core/store/task-repository.ts`, `dispatcher/core/dispatcher/agent-workflow-runner.ts`, `tests/unit/bug-hardening-138-151.test.ts` |

---

## 2. 缺陷明细与修复记录

### BUG-001：`installer.ts` 引用已迁走的 `docs/AGENT_SKILL.md`（P0 · Fixed）

- **发现位置**：`dispatcher/core/installer.ts:163`
- **现象与复现**：运行 `tests/integration/installer.test.ts` 中 `installs and uninstalls Antigravity native plugin bundle cleanly` 失败（`assert.ok(skillText.includes('name: kestreldock'))` 为 `false`）。
- **根因**：提交 `e19da1e` 将 `docs/AGENT_SKILL.md` 重构迁至 `docs/integrations/AGENT_SKILL.md`，并更新了 `package.json` 与 `phase4-cross-platform.test.ts`，但遗漏了 `installer.ts`，导致 `fs.existsSync(sourceSkillPath)` 返回 `false` 并静默回退到无 YAML frontmatter 的占位文本。
- **修复方案**：改为按优先级探测 `['docs/integrations/AGENT_SKILL.md', 'docs/AGENT_SKILL.md']`，优先读取规范路径并保留旧路径兜底。
- **验证证据**：`dist/tests/integration/installer.test.js` 3/3 通过。

---

### BUG-002：测试运行器将 `TMPDIR` 指回仓库根目录导致临时目录泄漏（P0 · Fixed）

- **发现位置**：`scripts/run-tests.mjs:177-235`
- **现象与复现**：在 `kdk-hub` 仓库根目录观察到 16 个残留 `kestreldock-int-*` 目录与 3 个 `.kestreldock-test-env-*` 目录，且未在 `.gitignore` 中忽略。
- **根因**：`createFileEnv(safeTmpBase)` 虽然为每个测试文件创建了隔离目录 `root = .kestreldock-test-env-XXXXXX`，却把子进程 `TMPDIR`/`TMP`/`TEMP` 直接指向父目录 `safeTmpBase`（默认即仓库根目录），导致调用 `os.tmpdir()` 的测试在仓库根直接建目录；此外进程中断（`SIGINT`/`SIGTERM`）时无清理钩子。
- **修复方案**：
  1. 在 `createFileEnv` 中创建 `path.join(root, 'tmp')` 并赋给 `TMPDIR`/`TMP`/`TEMP`。
  2. 为 `cleanupFileEnv` 增加 `maxRetries: 5, retryDelay: 50` 容错，并在 `runTestFiles` 注册 `SIGINT`/`SIGTERM` 钩子清理当前活动 `root`。
  3. 同步更新 `scripts/run-tests.test.mjs` 断言，并在 `.gitignore` 补充 `.kestreldock-test-env-*/` 与 `kestreldock-int-*/`。
  4. 清理 `kdk-hub` 仓库根目录历史残留临时目录。
- **验证证据**：`scripts/run-tests.test.mjs` 14/14 通过；全量测试执行后仓库根 `kestreldock-int-*` 与 `.kestreldock-test-env-*` 残留数为 `0`。

---

### BUG-003：`X-Forwarded-*` 信任边界缺失、CORS 预检过宽与反代 Secure Cookie 漏发（P0 · Fixed）

- **发现位置**：
  - `dispatcher/core/remote-server.ts:1059-1071, 1241-1252`
  - `dispatcher/web/server.ts:101-123`
- **根因**：
  1. `resolvePublicOrigin` 无条件采信任意连接来源传入的 `X-Forwarded-Proto` 与 `X-Forwarded-Host`，且未校验 Host/Proto 格式，存在 Host Header 伪造和 OAuth discovery metadata 污染风险。
  2. `OPTIONS` 预检无条件返回 `Access-Control-Allow-Origin: *`，对远端控制面端点过宽。
  3. `web/server.ts` 的 `shouldUseSecureCookie` 仅检查 `socket.encrypted` 与 `Origin` 头，在 Cloudflare Tunnel / Nginx 终止 TLS 且请求未携带 `Origin` 时可能签发缺少 `Secure` 属性的会话 Cookie。
- **修复方案**：
  1. 在 `remote-server.ts` 导出 `normalizeRemoteIp()` 与 `isTrustedProxyRequest()`；默认仅信任 loopback 代理（支持 `RemoteServerOptions.trustedProxies` 与 `KDK_TRUSTED_PROXIES` 扩展）。
  2. `resolvePublicOrigin` 仅对受信任代理采信 `X-Forwarded-*`，并对协议（仅 `http`/`https`）和主机名（正则校验）严格过滤，非法时安全回退。
  3. `OPTIONS` 预检改为仅对同源或显式白名单（`corsAllowedOrigins` / `KDK_CORS_ALLOWED_ORIGINS`）返回 `Access-Control-Allow-Origin`，并添加 `Vary: Origin`。
  4. `web/server.ts` 的 `shouldUseSecureCookie` 复用 `isTrustedProxyRequest` 对受信任代理的 `X-Forwarded-Proto: https` 正确签发 `Secure`。
- **验证证据**：新增 `tests/unit/p0-review-hardening.test.ts` 覆盖受信任代理 IP 归一化、CORS 白名单隔离、合法/恶意 `X-Forwarded-*` 处理，并验证既有 `remote-federation.test.js`（7/7）与 `web.test.js`（3/3）无回归。

---

### BUG-004：Dashboard 链接与内联预览 URL 缺少协议与同源校验（P0 · Fixed）

- **发现位置**：`dispatcher/web/ui.ts:5063-5077, 5349-5377`、`dispatcher/web/ui/shared-client.ts`
- **根因**：`traceA.href = detail.links.trace_timeline` 与 `qA.href = detail.links.quality_report` 直接将服务端/远端返回字段写入 `href`，`previewAgentApiJson` 也直接对传入 `url` 执行 `fetch(url)`，若遇到异常或恶意数据可能注入 `javascript:`、`data:` 或协议相对 URL（`//evil.example`）。
- **修复方案**：
  1. 在 `dispatcher/web/ui/shared-client.ts` 新增 `kdkSafeHref()`（仅允许单斜杠站内路径 `/` 或显式 `http:`/`https:` URL，拒绝 `//`、`\\`、`javascript:`、`data:`）与 `kdkSafeSameOriginApiUrl()`（仅允许 `/api/` 同源路径）。
  2. 在 `dispatcher/web/ui.ts` 中对 `previewAgentApiJson` 及 `traceA` / `qA` 链接统一套用上述守卫。
- **验证证据**：`tests/unit/p0-review-hardening.test.ts` 在 `vm` 沙箱中实测阻断 `javascript:`、`JavaScript:`、`data:`、`//evil.example` 与跨源 API URL。

---

### BUG-005：Web Dashboard SSE 断连监听与异步轮询重叠加固（P0 · Fixed）

- **发现位置**：`dispatcher/web/server.ts:3795-3835, 3926-3946`
- **根因**：
  1. `handleGlobalSse` 与 `handleTaskStreamSse` 仅监听 `req.once('close', cleanup)`，在 Node 22 下长连接关闭应同时以 `res.once('close', cleanup)` + `req.once('aborted', cleanup)` 为准。
  2. `handleGlobalSse` 的异步 `pushSnapshot` 缺少 `inFlight` 互斥标记，远端节点探针阻塞超过 `sseIntervalMs` 时会并发堆叠 `getStatus()` 调用。
- **修复方案**：为 `handleGlobalSse` 添加 `inFlight` 锁与 `!res.writableEnded` 检查；两处 SSE 统一改用 `res.once('close', cleanup)` 与 `req.once('aborted', cleanup)`。
- **验证证据**：`dist/tests/integration/web.test.js` 3/3 通过。

---

### BUG-006：Linux Inference Broker 未校验 `AF_UNIX` 108 字节 `sun_path` 上限导致 `EADDRINUSE`（P0 · Fixed）

- **发现位置**：`dispatcher/platforms/linux-inference-broker.ts:163-167`
- **现象与复现**：在隔离 `TMPDIR`（或深层 worktree/项目目录）下运行 `tests/unit/linux-sandbox-broker.test.ts` 时，3 个子测试均报 `listen EADDRINUSE: address already in use .../.kestreldock-test-env-XXXXXX/tmp/kdk-linux-p13-1-XXXXXX/kdk-broker-XXXXXX/inference.sock`。
- **根因**：Linux 内核 `sockaddr_un.sun_path` 长度硬限制为 108 字节（含末尾 NUL，可用 107 字节）。`startLinuxInferenceBroker` 直接在 `options.socketParentDir ?? os.tmpdir()` 下拼接 `kdk-broker-XXXXXX/inference.sock`，当总路径超过 107 字节时 libuv 发生路径截断并撞上已有父目录，抛出误导性的 `EADDRINUSE`。
- **修复方案**：新增 `createBrokerSocketDir()` 助手函数，强制约束 `MAX_UNIX_SOCKET_PATH_BYTES = 104`，依次尝试请求目录标准命名 → 请求目录短命名（`kb-XXXXXX/i.sock`）→ 更短的 `os.tmpdir()` / `/tmp` 兜底，若均不可用则抛出明确的 `AF_UNIX` 路径长度错误。
- **验证证据**：在 `run-tests.mjs` 隔离环境下 `dist/tests/unit/linux-sandbox-broker.test.js` 4/4 通过（含真实 Linux `bwrap` 隔离测试）。

---

### BUG-007：`docs/dev/roadmap.md` 旧文档路径与基线漂移（P1 · Fixed）

- **发现位置**：`docs/dev/roadmap.md`
- **现象**：顶部基线停留在 `v0.9.3 / 5799de8`（实际已至 `v0.9.6`），第 15 节及正文若干条目仍指向已迁移的旧路径（`docs/ARCHITECTURE.md`、`docs/AGENT_SKILL.md`、`docs/DATA_ASSETS.md`、`docs/MULTI_NODE_FEDERATION.md`、`docs/GETTING_STARTED.md`、`docs/KDK_DEVELOPMENT_ROADMAP.md`）。
- **修复方案**：
  1. `fix/p0-review-bugs`（`a8bd03e`）修正了第 15 节规范参考路径并在 `docs/dev/README.md` 挂载本跟踪文档。
  2. `fix/p1-review-hardening` 将顶部基线刷新至 `v0.9.6 / a8bd03e`（2026-12-25，含集群实时节点版本基线），并批量修正第 104、268、1629、1630 行残留的旧版文档路径。
- **验证证据**：Markdown 相对链接与活跃路径检查均无失效引用。

---

### BUG-008：巨型单文件架构债务、前端静默吞错与串行测试耗时（P1 · Fixed）

- **发现位置**：
  - `dispatcher/web/ui.ts`（9,036 行，含 3 处业务静默空 `catch {}`）
  - `dispatcher/core/dispatcher.ts`（7,870 行）
  - `dispatcher/core/state-store.ts`（4,588 行）
  - `dispatcher/web/server.ts`（3,945 行）
  - `scripts/run-tests.mjs`（153 个编译测试文件全串行执行，2 核 VPS 约耗时 4+ 分钟）
- **修复落地全览（`fix/p1-review-hardening` + `web/server.ts` + `web/ui.ts` + `state-store.ts` + `dispatcher.ts` 全量模块化）**：
  1. **测试并发提速与安全门禁扩充**：在 `scripts/run-tests.mjs` 实现 `parseJobsOption()`（支持 `--jobs=N` / `-j N` / `KDK_TEST_JOBS=N`，默认 `min(availableParallelism, 4)`，1–16 范围 fail-closed 校验）与 `runTestFilesConcurrent()`（文件级并发 + 独立 `TMPDIR` 隔离 + 按文件原子缓冲 stdout/stderr 防 TAP 交错 + `SIGINT`/`SIGTERM` 全子进程终止与临时目录清理）；同时将 `unit/p0-review-hardening.test.js` 纳入 `SECURITY_TEST_FILES` 白名单并补充 `scripts/run-tests.test.mjs` 单测。在 2 核 `kdk-hub` 上同口径全量耗时由 **255.0s** 降至 **169.7s**（提速约 **33.5%**）。
  2. **前端静默吞错治理**：逐一审计 `dispatcher/web/ui.ts` 全部 12 处空 `catch {}`，保留 9 处合理的 `localStorage` / `history.replaceState` 兜底，将 3 处业务错误路径（`task_event` SSE、`snapshot` SSE、`fetchFleetContext`）改为显式 `console.warn('[kdk-dashboard] ...', err)`。
  3. **`dispatcher/web/server.ts` 全量模块化（Phase 1 + Phase 2）**：
     - Phase 1（`f3d6a91`）：抽离 `dispatcher/web/http.ts`、`dispatcher/web/auth.ts`（`DashboardAuthManager` + Cookie/CSRF/反代 `Secure`/Tenant 纯函数）、`dispatcher/web/sse.ts`（`SseStreamManager`）及首批 4 个领域路由模块（`routes/system-fleet.ts`、`routes/gateway-projects-sessions.ts`、`routes/nodes.ts`、`routes/tasks-traces.ts`），新增 `tests/unit/web-auth-and-http.test.ts`（7 个单元测试）。
     - Phase 2：抽离剩余 4 个领域路由模块（`routes/observability.ts` 409 行、`routes/workflows.ts` 754 行、`routes/agents.ts` 297 行、`routes/roles-workers.ts` 888 行），并在 `http.ts` 的 `WebRouteContext` 注入 `scalingRecommendationManager`；`dispatcher/web/server.ts` 最终由 **3,968 行精简至 178 行薄壳入口（-95.5%）**，以有序管线 `WEB_API_ROUTE_HANDLERS` 完整保持原有路由优先级与对外契约。
  4. **`dispatcher/web/ui.ts` 全量模块化（Batch 1–3，`refactor/web-ui-modularization`）**：
     - Batch 1（`6aff02b`）：按 P18 双导出约定抽离 6 个独立配置/治理视图模块（`views/projects.ts` 393 行、`views/roles.ts` 575 行、`views/mcp.ts` 364 行、`views/workers.ts` 683 行、`views/backends.ts` 893 行、`views/storage.ts` 832 行），`ui.ts` 降至 5,393 行（-40.4%）。
     - Batch 2 + Batch 3：抽离剩余 5 个运行态视图模块（`views/tasks.ts` 766 行、`views/nodes.ts` 516 行、`views/agents.ts` 515 行、`views/incidents.ts` 143 行、`views/metrics.ts` 135 行）以及基础样式与双语字典（`ui/base-styles.ts` 1,020 行、`ui/i18n.ts` 1,108 行），补齐 Batch 1 视图闭合 `</main>` 标签；`dispatcher/web/ui.ts` 最终从 **9,050 行收敛至 1,275 行外壳组装层（-85.9%）**，扩充 `tests/unit/web-ui-modularization.test.ts`（3 个用例，校验全 11 个抽离视图自闭合 `<main>`、`base-styles`/`i18n` 沙箱执行、全页 13 对 `<main>` 平衡及全量内联 `<script>` `vm.Script` 零语法错误）。
  5. **`dispatcher/core/state-store.ts` 全量领域 Repository 拆分（Batch 1–2，`refactor/state-store-repositories` + `refactor/state-store-batch2`）**：
     - Batch 1（`d60829d`）：采用 Facade 门面委托模式，抽离 `dispatcher/core/store/sqlite-helpers.ts`（`withImmediateTransaction` / `withSavepoint` 原语与 `mapTaskRow`）、`dispatcher/core/store/schema.ts`（17 表 DDL/触发器/索引/迁移）、`MetricsRepository`、`AgentWorkflowRepository`、`WorkflowRepository` 与 `SessionRepository`，`state-store.ts` 降至 2,663 行（-42.0%）。
     - Batch 2（`refactor/state-store-batch2`）：抽离剩余 3 个核心仓储（`OperationsRepository` 895 行、`ArtifactStore` 600 行、`TaskRepository` 918 行），并通过门面回调透传保持对运行期 `StateStore` 方法 monkey-patch 与 `eventMirrorMaxFileBytes >= 1` 校验的 100% 兼容；`dispatcher/core/state-store.ts` 最终从 **4,588 行收敛至 535 行薄壳门面（-88.3%）**，扩充 `tests/unit/state-store-repositories.test.ts`（9 个单元测试全覆盖 7 个仓储与事务原语）。
  6. **`dispatcher/core/dispatcher.ts` 全量模块化（Batch 1–3，`refactor/dispatcher-modularization` + `refactor/dispatcher-batch2` + `refactor/dispatcher-batch3`）**：
     - Batch 1（`da005a9`）：按低耦合业务域抽离 4 个服务模块至 `dispatcher/core/dispatcher/`（`FleetDeploymentService` 562 行、`AgentOperationsService` 953 行、`AgentWorkflowRunner` 541 行、`WorktreeApprovalService` 236 行），并通过惰性服务 getter 兼容 `Object.create(KestrelDockDispatcher.prototype)` 桩测试；`dispatcher.ts` 降至 6,091 行（-22.6%）。
     - Batch 2（`ca93996`）：抽离 `ExecutionFabricService`（634 行，本地执行计划/子任务委派/作用域上下文/验证与恢复规划）与 `ObservabilityService`（1,138 行，本地与联邦指标/Trace 时间线与事件/诊断包/`getStatus`/节点能力快照与匹配），并通过共享 `backendHealthStates` 引用保持对集成测试清缓存语义的 100% 兼容；`dispatcher.ts` 降至 4,658 行（-40.8%）。
     - Batch 3（`refactor/dispatcher-batch3`）：抽离 `TaskExecutionEngine`（2,969 行，涵盖任务视图投影、调度计划、本地/远程派发、批量调度、等待/取消/产物读取、完整任务生命周期与重试调度）及内部存储/资源/并发/审计归一化辅助函数，通过惰性 `getTaskExecutionEngine()` 与共享 `retryTimers`/`closed` 生命周期状态保持 100% 兼容；`dispatcher/core/dispatcher.ts` 最终从 **7,870 行收敛至 1,955 行薄壳门面（-75.2%）**，扩充 `tests/unit/dispatcher-modularization.test.ts`（7 个单元测试全覆盖全部 7 个抽离服务模块）。

---

### BUG-009：现网集群版本分裂与运行态配置卫生（P1 · Closed）

- **发现来源**：2026-12-25 `list_nodes(refresh=true, verbose=true)` 实时探针与 `kdk-hub` 宿主机巡检
- **原始现象与诊断结论**：
  1. 集群存在 3 个版本并存：`kdk-hub` / `nanjing-vps` / `shanghai-vps` 为 `0.9.6`，`gcp-us` / `tokyo-vps` 为 `0.9.5`，`mac-m5` 为 `0.9.4` 且 `deployment_runtime.managed = false`。
  2. Linux 节点（`kdk-hub`、`nanjing-vps`、`shanghai-vps`、`gcp-us`、`tokyo-vps`）的 `pi_worker` 均处于 `degraded_fallback`（`available: false`）——实测确认 `kdk-hub` 宿主机 `PATH` 与 `/opt`、`/usr/local`、`~/.local` 下未安装 `pi` / `pi-coding-agent` 二进制。
  3. `kdk-hub` 与 `mac-m5` 存在测试残留角色 `fair_queue_test/priority_worker`（代码污染源头已通过 BUG-010 根治）；`kdk-hub` 主目录下存在停留在初始提交 `65741cc` 的废弃克隆 `/home/ubuntu/dailyworks/KestrelDock`。
- **关闭结论（2026-12-25，用户确认）**：
  1. 集群节点版本已统一，`fair_queue_test/priority_worker` 测试角色、旧版本及废弃内容均已清理。
  2. `mac-m5` 是开发节点，继续保持非托管布局及 `deploy_enabled=false`，禁止 Hub 自动部署；这是明确的节点策略，不属于待修复问题。
  3. `pi_worker` 是可选执行器，默认不安装 `pi`。未安装时使用现有降级执行路径属于预期行为；用户需要原生 `pi_worker` 时，可通过 KDK 自主安装并启用。
- **最终状态**：所有子项均已解决或确认为既定设计，无剩余修复工作。

---

### BUG-010：`tests/integration/web.test.ts` 未隔离 `userRolesDir` 导致污染宿主机 `~/.kestreldock/roles/`（P1 · Fixed）

- **发现位置**：`tests/integration/web.test.ts:18-30, 43, 99, 968`
- **现象与复现**：直接运行 `node --test dist/tests/integration/web.test.js`（绕过 `scripts/run-tests.mjs` 环境变量包装）时，用例向 `/api/groups` 与 `/api/roles` 发起 `POST/PUT` 创建 `fair_queue_test/priority_worker`，文件被直接写入真实宿主机 `~/.kestreldock/roles/fair_queue_test/`。
- **根因**：全库排查所有调用角色写接口的测试后，仅 `web.test.ts` 在 `config.paths` 中覆盖了 `userDataDir: tmpDir` 却遗漏了 `userRolesDir`，且未在 `beforeEach`/`afterEach` 中隔离 `KESTRELDOCK_USER_ROLES_DIR` 等配置环境变量。
- **修复方案**：在 `tests/integration/web.test.ts` 的 `beforeEach`/`afterEach` 中保存、覆写并还原 `KESTRELDOCK_USER_ROLES_DIR`、`KESTRELDOCK_AGENTS_FILE`、`KESTRELDOCK_MCP_SERVERS_FILE`、`KESTRELDOCK_BACKENDS_FILE`，并在全部 3 处 `config.paths` 显式注入 `userRolesDir: path.join(tmpDir, 'roles')`。
- **验证证据**：全量 `npm test` 与 `npm run test:security` 通过，隔离目录随 `afterEach` 完整清理。

---

### BUG-011：`agent_memory_entries` 主键缺失租户维度，多租户模式存在跨租户覆盖、窃权与 LRU 驱逐（P0 · Fixed）

- **发现位置**：`dispatcher/core/store/schema.ts:482-492`、`dispatcher/core/store/schedule-repository.ts:809-856`
- **根因**：`agent_memory_entries` 主键为 `(namespace, entry_key)`，未纳入 `tenant_id`；`ON CONFLICT(namespace, entry_key) DO UPDATE` 与 200 条上限 LRU 驱逐均未按租户隔离，租户 B 可覆盖、篡改并驱逐租户 A 在同名命名空间下的记忆条目。
- **修复方案**：引入非空规范租户键 `tenant_scope TEXT NOT NULL DEFAULT ''` 并通过前向兼容事务迁移将主键升级为 `(tenant_scope, namespace, entry_key)`；所有读写、计数上限与 LRU 驱逐严格按 `tenant_scope` 隔离。
- **验证证据**：`tests/unit/p40-review-bugfixes.test.ts` 验证旧表无缝迁移、跨租户同名键共存与 205 条写入零跨租户驱逐。

---

### BUG-012：Workflow `kind: 'team'` 阶段未透传嵌套深度与调用栈，可绕过 P40.2 防递归门禁（P0 · Fixed）

- **发现位置**：`dispatcher/core/workflow-coordinator.ts:3197-3218`、`dispatcher/core/agent-team-service.ts:114-120, 457-484`
- **根因**：`executeTeamStage()` 调用 `runTeamTask()` 时未传入 `depth` 与 `workflowCallStack`，导致 Team 成员派发任务时 `workflowNestingDepth` 重置为 `0`、`workflowCallStack` 为空，携带 `allowed_workflows` 的成员 Agent 可触发无限递归调用。
- **修复方案**：在 `runTeamTask` / `executeSingleTeam` / `dispatchAndAwaitMember` 增加受信任参数 `workflowNestingDepth` / `workflowCallStack`，并由 `executeTeamStage` 透传当前深度与调用栈。
- **验证证据**：`tests/unit/p40-review-bugfixes.test.ts` 验证 `team` 阶段成员任务 `auditContext` 完整继承 `workflowNestingDepth` 与 `workflowCallStack`。

---

### BUG-013：`agent_chat_messages` 未校验自定义 `thread_id` 格式与租户归属（P0 · Fixed）

- **发现位置**：`dispatcher/core/agent-team-service.ts:769-795`、`dispatcher/core/store/team-repository.ts:565-600`
- **根因**：`sendChatMessage()` 直接向调用方传入的 `thread_id` 写入消息，未校验 `thread_id` 格式及该线程是否已归属其他租户，存在跨租户线程 ID 碰撞与平台视图聚合串扰风险。
- **修复方案**：在 `TeamRepository.appendChatMessage` 中校验 `thread_id` 格式（`^[a-zA-Z0-9._:-]{1,96}$`），并在写入前 fail-closed 校验已有线程的 `tenant_id` 归属一致性。
- **验证证据**：`tests/unit/p40-review-bugfixes.test.ts` 验证非法 `thread_id` 与跨租户追加均被拒绝。

---

### BUG-014：长对话（>20 条消息）历史上下文永久卡死在第 15–20 条（P1 · Fixed）

- **发现位置**：`dispatcher/core/agent-team-service.ts:727-737`、`dispatcher/core/store/team-repository.ts:602-621`
- **根因**：`buildConversationContext()` 调用 `listChatMessages(..., { limit: 20 })`（`ORDER BY id ASC LIMIT 20`）再 `.slice(-6)`，导致消息总数超过 20 后永远无法读取最新对话。
- **修复方案**：在 `TeamRepository` / `StateStore` 新增 `listRecentChatMessages()`（子查询 `ORDER BY id DESC LIMIT ?` 再外层升序），供 `buildConversationContext()` 始终提取最新 6 条消息。
- **验证证据**：`tests/unit/p40-review-bugfixes.test.ts` 验证 26 条消息会话准确注入第 21–26 条且不含第 15 条旧消息。

---

### BUG-015：`POST /api/dispatch` 与 `POST /api/sessions/:id/dispatch` 漏传 `tenantId: null` 导致读不到本地 Agent 持久记忆（P1 · Fixed）

- **发现位置**：`dispatcher/web/routes/agents.ts:360-368`、`dispatcher/web/routes/gateway-projects-sessions.ts:317-322`、`dispatcher/core/dispatcher.ts:1117-1160`
- **根因**：本地/平台态传入 `initiatorId: 'local-dashboard'` / `'local'` 且 `tenantId: undefined`，触发 `normalizeTaskAuditContext` 推导出合成租户 `tenant:local-dashboard` / `tenant:local`，无法命中 `tenant_id IS NULL` 的本地记忆条目。
- **修复方案**：在 `agents.ts`、`gateway-projects-sessions.ts` 及 `KestrelDockDispatcher.dispatchInSession()` 统一按平台态显式传入 `tenantId: null` 与 `platformOperator: true`。
- **验证证据**：`tests/unit/p40-review-bugfixes.test.ts` 实测 `POST /api/dispatch` 与 `POST /api/sessions/:id/dispatch` 均输出 `tenantId: null, platformOperator: true`。

---

### BUG-016：常驻调度器零 Token Preflight 强传 Hub 本地 `workspace` 路径未固定本地节点（P1 · Fixed）

- **发现位置**：`dispatcher/core/agent-scheduler.ts:599-611`
- **根因**：`executeDefaultPreflight` 派发 `general/tool_runner` 时未设置 `target_node: 'local'`，但注入了 Hub 本地路径 `this.deps.defaultWorkspace()`，卸载到异构节点时触发路径拒收并误触熔断。
- **修复方案**：在 `executeDefaultPreflight` 中显式固定 `target_node: 'local'`。
- **验证证据**：`tests/unit/p40-review-bugfixes.test.ts` 验证 Preflight 请求携带 `target_node: 'local'`。

---

### BUG-017：Command Center 内联审批按钮未校验 HTTP 响应状态码（P1 · Fixed）

- **发现位置**：`dispatcher/web/ui/views/command-center.ts:517-555`
- **根因**：直接使用 `fetch(...)` 且未检查 `res.ok`，审批接口返回 `409`/`403`/`500` 时仍乐观置绿。
- **修复方案**：将内联审批与工作流状态刷新均改为 `kdkFetch(...)`，错误时显式展示错误横幅且不篡改卡片状态。
- **验证证据**：`tests/unit/p40-review-bugfixes.test.ts` 与 `web-ui-modularization.test.js`（4/4）通过。

---

### BUG-018：P35/P38 新增 SQLite 表缺少周期性自动清理（P2 · Fixed）

- **发现位置**：`dispatcher/core/store/schedule-repository.ts`、`dispatcher/core/store/team-repository.ts`、`dispatcher/core/agent-scheduler.ts`
- **根因**：`agent_schedule_runs`、`agent_team_runs` 无保留期裁剪，`pruneExpiredAgentMemory()` 仅在写操作时被动触发。
- **修复方案**：新增 `pruneOldScheduleRuns()`（30 天 + 单 schedule 200 条上限）与 `pruneOldTeamRuns()`（30 天非运行中记录），并在 `AgentScheduleService.tick()` 接入每小时节流维护清理过期记忆与历史运行表。
- **验证证据**：`tests/unit/p40-review-bugfixes.test.ts` 验证过期记忆与超期 schedule/team 运行记录自动裁剪。

---

### BUG-019：Workflow `kind: 'team'` 仅在运行时校验 Team 存在性与权限上限，发布期未提前阻断（P2 · Fixed）

- **发现位置**：`dispatcher/core/workflow-coordinator.ts:675-755`
- **根因**：`validateWorkflowVersion()` / `publishWorkflowVersion()` 仅调用静态 `validateDefinition()`，未预检 `kind: 'team'` 指向的 Team 是否存在、租户一致且所有成员角色权限不超过 `maxTier`。
- **修复方案**：新增 `assertWorkflowTeamStagesValid()`，在 `validateWorkflowVersion()` 与 `publishWorkflowVersion()` 提前 fail-closed 校验，同时保留运行时 `executeTeamStage()` 二次校验防发布后 Team 变更提权。
- **验证证据**：`tests/unit/p40-agent-workflow-synergy.test.ts` 同时验证发布前阻断与发布后篡改 Team 时的运行时防御。

---

### BUG-020：超大核心文件复杂度债务（P2 · Fixed）

- **发现位置**：`dispatcher/core/workflow-coordinator.ts`（曾达 5,518 行）、`dispatcher/core/mcp-server.ts`（3,618 行）、`dispatcher/core/dispatcher/task-execution-engine.ts`（3,716 行）、`web/src/App.tsx`（2,328 行）
- **修复完成（P57 Wave 1–3c · 2026-12-31）**：
  - `workflow-coordinator.ts`：由 **5,518 → 1,466 行（-73.4%）**，拆为 `dispatcher/core/workflow/` 5 个单向无环子模块，`module-boundaries.test.ts` 锁定 `<= 1,600` 行上限。
  - `mcp-server.ts`：由 **3,618 → 128 行（-96.5%）**，拆为 `dispatcher/core/mcp/`（`context.ts` + `definitions/` 与 `handlers/` 1:1 四域对称目录），`module-boundaries.test.ts` 锁定无环、对称与 `<= 200` 行上限。
  - `task-execution-engine.ts`：由 **3,716 → 1,042 行（-72.0%）**，拆为 `dispatcher/core/dispatcher/execution/` 3 个无环子模块（`types-and-helpers.ts`、`dispatch-planner.ts`、`task-lifecycle-runner.ts`），`module-boundaries.test.ts` 锁定无环、解耦与 `<= 1,150` 行上限。
  - `web/src/App.tsx`：由 **2,328 → 1,497 行（-35.7%）**，拆出 `web/src/hooks/` 6 个自定义 Hooks、`web/src/components/ThreadDialogs.tsx` 与 `web/src/lib/command-actions.ts`，`module-boundaries.test.ts` 锁定无反向依赖与 `<= 1,550` 行上限。

---

### BUG-021：锁文件镜像地址导致标准全新安装失败（P1 · Fixed）

- **发现位置**：`package-lock.json` 中 113 个 `resolved` 地址。
- **根因**：依赖地址固定为 `http://mirrors.tencentyun.com/npm/...`，mac-m5 无法解析该主机；仅替换主机还会残留镜像专用 `/npm/` 路径并产生 404。
- **修复方案**：将完整镜像前缀统一恢复为 `https://registry.npmjs.org/`，通过 npm 标准解析器重新生成锁文件，不增加仓库内安装绕过脚本。
- **聚焦验证**：不带 registry 替换参数的 `npm ci` 成功；锁文件不再包含腾讯云镜像地址。

---

### BUG-022：直接与传递依赖安全公告（P1 · Fixed）

- **发现位置**：`zod@3.25.76`、`hono@4.13.24` 及 `@preact/preset-vite` 经 `vite-prerender-plugin` 引入的 HTML/CSS 解析链。
- **根因**：直接运行时依赖和前端构建依赖停留在受影响版本；审计共报告 8 个受影响包，包含超大集合校验内存耗尽及深层文档 CPU/调用栈耗尽风险。
- **修复方案**：升级 `@modelcontextprotocol/sdk@1.32.3`、`zod@4.6.7`，精确覆盖 `hono@4.13.26` 与 `node-html-parser@9.0.23`；对象默认值迁移至 Zod 4 `.prefault({})`，`z.record()` 显式声明键 Schema。
- **聚焦验证**：`npm audit --json` 为 0 漏洞；类型检查、Vite 构建及 76 项配置/注册表/部署/MCP/Dashboard/Role/零模型测试通过。

---

### BUG-023：结构化提取语言漂移与修复重试上下文丢失（P2 · Fixed）

- **发现位置**：`dispatcher/core/schema-validator.ts` 的提取系统提示词和 Schema 修复请求。
- **根因**：提取器未约束保留原报告语言；首次修复重试仅携带错误、旧 JSON 和 Schema，未携带原始 Worker 报告。
- **修复方案**：要求所有人类可读值保留原报告语言和技术标识，并在修复请求中重新附上原始报告。
- **聚焦验证**：新增首次中文提取与两次 Schema 修复回归，均先复现英文漂移再转为通过；真实零模型 UI Inspector 结果同时通过 `UIInspectorResult` Schema 校验，`detected_text` 保持字符串数组。

---

### BUG-024：Dashboard 本地节点身份映射导致探活失效（P1 · Fixed）

- **发现位置**：`web/src/lib/api.ts` 的 `NodeSummary`、`web/src/App.tsx` 节点装载与 `FleetWorkbench` 操作按钮。
- **根因**：`/api/nodes` 的本地节点使用 `node_id`，新版 UI 只读取 `id`，导致节点身份为空并拼接 `/api/nodes/undefined/test`。
- **修复方案**：在前端数据边界归一化 `node_id`/`id`，保留远端节点既有 `id`，不改变 REST 响应。
- **验证**：真实 mac-m5 payload 单测及完整测试通过；真实 Chrome 探活结果在第 3 节记录。

### BUG-025：Dashboard 存储指标字段漂移（P1 · Fixed）

- **发现位置**：`web/src/lib/api.ts` 的 `StorageStatusSummary` 与 `FleetWorkbench` 存储卡片。
- **根因**：接口返回 `filesystem.usedPercent/freeBytes/level` 和 `roots.*.bytes`，UI 却读取不存在的 `disk`/`totals` 字段。
- **修复方案**：归一化磁盘占用、剩余空间、压力级别，并汇总 runs/outputs/conversations 字节数；无测量数据时继续显示空值。
- **验证**：47.2% 占用、非零可用空间及 319,410,937 运行字节 fixture 通过，完整测试通过。

### BUG-026：Dashboard 三层健康与调度指标失真（P1 · Fixed）

- **发现位置**：`StatusSnapshot`、`FleetHealthPopover` 与 Fleet 三层健康矩阵。
- **根因**：实际 readiness 位于 `worker_health.readiness_layers` 且字段为 `state`；调度活动字段为 `activeModel/activeTool/activeToolLimit`，与 UI 命名不一致。
- **修复方案**：将 readiness 归一化为 `status` 并附加到本地节点；将调度字段归一化为 UI 既有字段，保留其他 camelCase 变体。
- **验证**：verified/reachable_unverified readiness 与 `0/6` 工具槽位 fixture 通过，完整测试通过。

### BUG-027：Agent 生命周期状态未约束 Dashboard 操作（P1 · Fixed）

- **发现位置**：`AgentSummary`、`AgentsWorkbench`、`App` 与 `OmniComposer`。
- **根因**：UI 忽略 `source` 和 `effective_enabled`，导致内建 Agent 可编辑/删除、禁用 Agent 可选择对话。
- **修复方案**：集中实现 `getAgentActionPolicy`，内建配置只读，禁用角色在列表、工作台、快捷提及和发送路径均禁止对话，并显示原因。
- **验证**：内建只读、禁用角色拒绝对话及普通自定义 Agent 兼容测试通过；真实 Chrome 控件状态在第 3 节记录。

### BUG-028：自定义 Agent 删除缺少确认（P1 · Fixed）

- **发现位置**：`AgentsWorkbench.handleDeleteAgent`。
- **根因**：点击删除后直接调用 `api.deleteAgent`，没有确认或内建保护。
- **修复方案**：使用 `requestAgentDeletion` 统一检查操作策略，弹出包含精确 Agent ID 的确认框，确认后仅调用一次 API；取消或内建对象均为零调用。
- **验证**：取消、接受、内建拒绝三条路径的精确调用次数测试通过，并纳入 `SECURITY_TEST_FILES`。

---

### BUG-029：会话消息角色与跨 Agent 线程隔离（P1 · Fixed）
- **根因**：消息类型只读取 `role`，后端提供 `senderRole`；选择线程不更新目标 Agent；`onChatWithAgent` 未清空旧线程状态。
- **修复**：新增 `normalizeChatMessages` 与 `resetForAgentChat`，消息样式和标签使用 `role/senderLabel`，选线程同步 Agent，跨 Agent 发起新会话清空旧状态。

### BUG-030：自定义 Agent 显示名称与 `pi_worker` 上下文注入（P1 · Fixed）
- **根因**：后端使用 `description` 字段保存描述而 UI 发送 `name`；`assembledContextText` 只在 `generic_agent` 被消费。
- **修复**：自定义显示名映射到 `description`；`pi_worker` 主提示词和优雅停止合成提示词均接入 `assembledContextText`。fake-pi 实测两处 marker 各出现一次。

### BUG-031：团队 API 字段映射（P1 · Fixed）
- **根因**：后端字段为 `teamId/coordinationMode/roleId`，前端类型和组件使用 `id/mode/role`。
- **修复**：在 App 边界统一 `normalizeTeamSummaries`，使团队会话选择、删除、Arena 和成员显示使用真实 ID。

### BUG-032：Workflow 校验、发布与版本选择（P1 · Fixed）
- **根因**：校验接口返回嵌套 `validation`，发布前未执行版本 validate，目录无 `latestPublishedVersion` 而回退到 draft `latestVersion`。
- **修复**：`saveAndPublishWorkflowDraft` 按新增 create 或已有 draft PUT 更新后执行 validate 再 publish；失败校验和已存在非 draft 版本绝不调用 publish；版本优先选择 published 的 `activeVersion`。

### BUG-033：Bundle 往返与动态 Action Inbox（P2 · Fixed）
- **修复**：导出链接使用 `?download=1` 原始 bundle，导入兼容解包外层；错误文本包含后端 issues；抽屉每次渲染从当前审批状态派生 Inbox 内容；运行详情使用 `pinnedVersion`。

### BUG-034：新建入口、禁用项与定时可见性（P2 · Fixed）
- **修复**：新增从零创建 draft 并打开 Studio 的表单；团队/定时目标过滤禁用 Agent；定时卡片显示 Cron、启停状态、下次触发和最近运行状态。

### BUG-035：发送后缺少即时工作状态反馈（P1 · Fixed）
- **根因**：`sending` 状态只禁用发送按钮，消息区未渲染任何进度指示。
- **修复**：发送后立即显示用户消息及 `role=status`、`aria-live=polite` 的工作气泡（“消息已发送 · 正在处理”）、CSS spinner 和减少动画支持；成功或失败后自动消失，失败保留错误提示。

### BUG-036：内建子 Agent 混入日常对话且成为默认目标（P1 · Fixed）
- **根因**：目录将所有角色派生 Agent 和用户自定义 Agent 混入同一聊天选择器，默认取列表第一个 `builtin:` Agent。
- **修复**：引入有效 `chat_exposure`（内建角色默认 `subagent`，本地助手默认 `assistant`），新增专用 `general-assistant`（`general/researcher`）作为默认通用助手；日常选择器仅显示启用的 `assistant`；直接对话后端在写消息前拒绝子 Agent；团队/Workflow 子 Agent 调用保持不变。

### BUG-037：智能体与团队缺少两层治理、专属配置与子 Agent 委派（P1 · Fixed）
- **根因**：Role 蓝图仅在 Dashboard 展示只读卡片；`builtin:`/`role:` 子 Agent 被硬编码禁止修改/删除；`general-assistant` 硬编码锁定；自定义 Agent 只有 2000 字 `persona_overlay` 且 MCP/Skill 受 Role 上限收窄；日常聊天未给助手注入子 Agent 委派工具（`delegate_subtask` 仅 supervisor lead 且仅 Pro Fabric 支持）。
- **修复**：引入 `chat_exposure` 分层 + `agent-overlays.yaml` 覆盖/墓碑存储（内置子 Agent 可改可删可恢复，`general-assistant` 可改可恢复不可删）；Role/Group 完整 CRUD + 墓碑删除/恢复 + `role_in_use` 409 引用保护；Agent 新增 `soul`/`data_policy`/`delegation_enabled`/`allowed_subagents` 字段与独立 MCP/Skill 合成；新增用户 Skill PUT/DELETE API 与前端编辑器；日常对话为助手开启白名单约束的 `delegate_subtask`（限 `subagent` 目标、深度≤2/子任务≤6，含非 Pro Core 兜底和 `pi_worker`→`generic_agent` 回退）并展示 `child_runs` 标签；工作台重构为 5 标签（日常 Agent / 子 Agent / Role 蓝图 / 团队 / 定时任务）。

### BUG-038：工作流页 v3 能力残缺、无删除接口且未适配子 Agent 分层（P1 · Fixed）
- **根因**：后端完全没有 workflow 目录 `DELETE` 路由/仓储方法；v3 Studio 只改少量节点字段且只写 `roleId`（丢失 v2 的 Agent 选择），无版本历史/回滚/弃用/归档/元数据与 Schema 编辑、原生 JSON 模式、运行 Resume/Cancel/事件/血缘/协作和完整审批参数；模板与 Bundle 向导功能缺失；`importWorkflowBundle` 错发 `confirm_install_tools`（后端读 `install_tools`）且 `publishWorkflowVersion` 硬编码 `allow_breaking_upgrade: true`；schema 校验不检查 `agentId`/`roleId` 是否真实存在/启用。
- **修复**：全链路新增硬删除目录接口（active 版本、非终态运行含 `partial`、入站 `subworkflow` 引用 409 保护 + 租户隔离，保留历史运行快照与 `version_deleted` 审计事件）；协调器统一执行器绑定预检（`agentId` 限存在/启用/`subagent`，`roleId` 存在/启用，`subworkflowId` 存在，`compete` 候选/裁判同规则；草稿保存放行、validate 返回 `ok:false`、publish 422/409 拒绝，覆盖 HTTP/MCP/CLI）；v3 原生 Preact 四标签工作台（目录与编辑 + 全功能 Studio、运行与审批控制台 + 完整审批表单与根级运行详情模态框、模板与 JSON/3 步 Bundle 导入向导、集群 Fleet 表格与 dry-run 同步/拉取），Inbox/Drawer 可一键打开运行控制台，移除工作流页旧版跳转链接。

### BUG-039：v3 编辑 Role / MCP / Agent 配置时静默放宽权限或清空已有字段（P1 · Fixed）
- **根因**：(1) `RolesPanel` 把 `mcp_tools` 简化为 server 逗号文本并在每次保存时统一写成 `allow: ['*']`，覆盖原有按工具白名单并放宽权限；(2) `McpServerFormModal` 不传 `cwd`，而后端 `saveServer` 对 `cwd` 无 `existing` 回退，点“保存”或“测试连接”（内部先 persist）都会把 stdio MCP 的 `cwd` 清空；同时弹窗未暴露并发/超时字段；(3) `PUT /api/agents/:id` 的详情接口 `getAgentConfigView` 未返回 `compatibility`，而 v3 表单总是发送 `compatibility` 对象，编辑任意自定义 Agent 描述都会清空其平台/架构限制（独立审查发现，Phase 1 新增代码前已写入 `compatibility` 发送逻辑）；(4) Role 表单未暴露 `queue_priority` / `max_concurrent_tasks`，Agent 表单未暴露 `owner` / `version` / `compatibility` 且固定 `chat_exposure` 不可切换。
- **修复**：抽出纯模型 `role-form-model.ts`、`mcp-server-form-model.ts` 并单测锁定（非 `*` allow 原样保留、空 allow 按后端 `parseMcpToolsField` 规则省略而不放大；MCP `cwd` 与并发/超时全部随保存与测试发送，args 改为 v2 逗号分隔保护含空格参数）；新增 `RoleMcpBindingsEditor` 支持从 `cached_tools` 勾选与自定义工具；后端 `getAgentConfigView` 补返回 `compatibility` 并配真实 `AgentOperationsService.getAgentConfigView` + `upsertAgent` 往返测试；补齐 Agent `owner`/`version`/`compatibility` 与带确认的 `chat_exposure` 层级切换；Settings Worker 测试拆分为真实 L1/L2（`{}`）与 L3 冒烟（`{ live: true }`），消除假 L3 标签误导。

### BUG-040：v3 TeamsPanel 团队运行字段错配导致结果列不渲染，且团队/擂台/定时缺少 v2 核心编辑能力（P1 · Fixed）
- **根因**：`GET /api/team-runs` 返回原始 `AgentTeamRunRecord[]`（`teamRunId`、`results` 为按 teamId 键控的对象字典），而前端 `TeamRunSummary` 类型与 `TeamsPanel` 却按 `runId` 和数组 `results` 读取，导致列表 key 与详情入口为 `undefined`、结果列永不渲染；同时团队不能 PUT 编辑/配置组长与共享纪律，Arena 不能指定裁判与 rubric，定时任务无编辑弹窗与 interval/event 触发，对话缺运行时委派开关与内嵌审批/竞技场卡片。
- **修复**：在 `domain-normalizers.ts` 增加 `normalizeTeamRunSummary` / `normalizeTeamRunSummaries` 并在 `api.getTeamRuns`/`getTeamRun` 边界归一化；重写 `TeamsPanel` 支持完整创建/编辑（含 Agent 或 Role 成员、组长、sharedInstructions、label/responsibility/personaHint、排序）、Arena 裁判与 rubric、单团队任务运行；新增 `ArenaRunDetailModal`（裁判评语/分数/成员轨迹/原始输出/人工选优胜备注）；重写 `SchedulesPanel` 支持完整创建与 PATCH 编辑、cron 校验、interval/event、重置熔断、运行记录摘要与记忆查看；对话新增 `allow_runtime_delegation` 与内嵌审批/竞技场卡片及共享详情弹窗。

### BUG-041：v3 模型与设置缺少 Backends/Workers/MCP 完整编辑器，且存在配置与密钥静默丢失风险（P1 · Fixed）
- **根因**：v3 `SettingsWorkbench` 原先仅有后端测试/探活、Worker 测试与 MCP 测试按钮，不能原生创建/编辑/删除后端、管理 Key 池与模型目录/能力绑定、编辑 Worker `auth_check` 或批量绑定角色、启停 MCP 与查看工具缓存，用户被迫跳回 `/legacy`；旧版 v2 式参数拼接还存在隐患：Worker 切换 `inference_mode` 若省略 `backend`/`model_id` 会被后端 `?? existing` 保留旧绑定触发 `invalid_worker_inference` 400；`PUT /api/backends` 非字符串 `api_key_env` 会丢 env 绑定、误传 `models` 数组会覆盖模型列表、Key 池 `api_key` 留空需靠匹配 `id` 保留原密钥；探测类接口失败返回 HTTP 400 + 字符串 `error`，普通 `apiJson` 抛错会丢失 `latencyMs`/`models` 上下文；MCP `idle_ttl_seconds` 数值框清空时 `Number('')=0` 落为 `0` 而其它超时空值落默认值；含逗号的 `args` 元素用纯逗号切分会拆碎参数。
- **修复**：在 `web/src/features/settings/{models,workers,mcp}/` 落地原生 Preact 完整编辑器（7 个后端预设、Key 池与启停、模型目录合并/过滤/启停/单模型与批量探活/快速能力绑定（先拉最新 `/api/backends` 再合并）、完整能力绑定与 `allow_cloud_for_builtin_roles` 编辑并支持 `highlightCapability` 滚动高亮聚焦；Worker 完整表单、`inference_mode` 联动 `network_policy`/`use_node_backend_proxy` 与 `backend:null` 清除、`env:{}` 清空语义、`auth_check` 完整预填与 `null` 清空、批量绑定/解绑弹窗、L1/L2 与 L3 独立按钮与结果横幅；MCP 迁入 Settings 完整管理，预设预填、PATCH 启停、`cached_tools` 展开查看、`config_path` 展示，`McpServerFormModal` 支持可选 `preset` 继续复用于 Agent 表单）。抽取纯模型 `backend-form-model.ts`、`worker-form-model.ts` 与升级 `mcp-server-form-model.ts`（`idle_ttl_seconds` 空值统一回落 `600` 且数值按后端 zod 边界 10–86400 收敛、含逗号参数自动换行/JSON 序列化往返）并配 18 个新单测全部纳入 `SECURITY_TEST_FILES`；`api.ts` 新增 `apiJsonResult` + 纯函数 `shouldReturnProbeBody` 透传带 `ok` 字段的失败探测响应体。按批准设计保留 `高级编辑 (旧版) ↗` 与 `projects` tab 至 Phase 4B 统一清理。

### BUG-042：v2/v3 路由演练发送错误字段名必 400，v3 缺 Agent 版本治理与运行质量面板（P1 · Fixed）
- **根因**：(1) v2 `agent-studio.ts` 路由演练发送 `{ role, maxPermissionTier, backend, model_id, requiredTools }`，而后端 `AgentRoutingRequirementsSchema`（`dispatcher/core/agent-routing.ts:7-18`）是 `.strict()` 且要求必填 `task_class`、`required_tools`，导致 v2 路由模拟器每次提交都返回 400 `Agent routing requirements failed schema validation`；v3 若照抄 v2 表单字段同样必败。(2) `GET /api/agents/:id/versions` 原只返回 `version/role/active/deprecated/enabled/compatible` 等视图字段，不含 `owner` 与 `deprecation_note`，也不返回当前 `rollout` 策略对象（无法只读还原已有灰度设置）。(3) v3 `AgentsWorkbench` 缺 Agent 版本治理视图（版本列表、激活/回滚/废弃、注册不可变版本、灰度策略、审计事件）与 `运行与质量` 子标签（Agent Runs 列表详情、Catalog 实时就绪校验、质量报告、路由模拟器），普通 Save 无覆盖当前版本号/重置灰度的提示。
- **修复**：后端纯增量扩展 `AgentVersionView`（`owner`、`deprecation_note`）与 `GET /versions` 响应（`rollout: dispatcher.agentRegistry.getAgentRolloutPolicy(agentId) ?? null`）；新增严格对齐 22 键 `AgentDefinitionSchema` 的纯模型 `version-governance-model.ts`（单测直接调用真实 `AgentDefinitionSchema.safeParse` 验证零额外键、可选空字符串省略不发 `null`、MCP 空 `allow` 行过滤、`owner` 锁定 active release owner、SemVer 校验；rollout body 剥离 `salt` 并包装 `{ policy }`、allowlist 去重与 `INITIATOR_ID_RE` 校验；activate/rollback/deprecate 的 `reason/note` 本地 3–512 字校验），以及 `ops-model.ts`（Runs 查询参数与 1–200 limit 校验、Quality 严格按 `days 1–365 / min_sample_size 5–100 / limit 100–5000` schema 边界本地校验、路由按真实 Schema 发送 `task_class`/`required_tools` 且绝不带 `role/maxPermissionTier/requiredTools`，纯模块不依赖 `URLSearchParams` 宿主全局）。UI 新增 `AgentVersionPanel`（行内动作确认表单支持 `allow_deprecated`、注册新版本不自动激活并高亮提示手动激活、Rollout 编辑与事件分页）并嵌入 `AgentConfigForm` 内部 `基本配置/版本治理` 视图切换（组件不卸载，未保存草稿往返不丢；新建显示禁用 tooltip、系统 overlay 隐藏；基本表单加覆盖版本/重置灰度提示）；新增 `运行与质量` 四分区（Runs 筛选表与详情弹窗含契约/计划/检查点/子运行点击跳转与返回父运行/产物下载链接/验证与恢复 JSON；Catalog `verify=true` 实时校验、`查看 Runs` 联动过滤、`质量报告` 使用 `links.quality_report`、`能力画像` 弹窗；Quality 指标卡与 cohort 表格+原始 JSON；Route Simulator 真实角色组/角色 datalist 与候选 matched/missing/reasons 展示）。

### BUG-043：活跃告警因响应结构错配恒为 0、版本检查未解包，以及 v2 能力匹配器字段名/单位/运算符三重错位（P1 · Fixed）
- **根因**：(1) `/api/incidents` 返回 `{ items: [{ id, incident }], nextAfterId, hasMore }`，而 v3 `api.getOpenIncidents` 按 `{ incidents }` 解析且 `App.tsx` 读 `inc.value.incidents ?? []`，导致顶层“待审批”相关计数与 Fleet 页活跃告警概览**永远显示 0 条**（误报“全网无未处理告警”）。(2) `/api/system/release/check` 返回 `{ release }`，而 `api.checkLatestRelease` 未解包，导致 Fleet 升级向导中 `latest_tag` 恒取不到、检查最新版本不预填目标版本。(3) 既有 Settings 快速注册项目调用 `api.createProject({ name })` 而后端 `POST /api/projects` 只读 `body['title']`，导致项目 title 字段错位。(4) v2 Placement Matcher（`node-ops.ts:442-456`）请求体发 `{ requirements: ... }`（后端 `POST /api/capabilities/match` 只接受 `{ requirement_set, limit }` 且拒绝额外键）、条件 `unit` 硬编码 `'none'`（而 `cpu.logical_cores` 为 `cores`、`worker.slots.*` 为 `count` 等 canonical unit）、operator 用 `'gte'/'in'`（后端合法值为 `'greater_than_or_equal'` 等 7 个完整词），三重不匹配导致 v2 放置匹配诊断**每次提交必返回 400**。(5) 节点编辑若提交 `token: ''` 会触发后端 `saveNode` 清空 token（只有省略键才保留原 token）。(6) v2 顶栏 Hub 节点上下文切换器（`/api/fleet/context` 驱动会话与 Agent Runs 按节点过滤）在 v3 缺失。
- **修复**：纯函数 `normalizeOpenIncidentSummaries` 与 `normalizeReleaseCheckPayload`（含纯模型单测）分别解包修复 `getOpenIncidents` 和 `checkLatestRelease`；`createProject` 同步带上 `title`；v3 新增 `fleet-models.ts` 纯能力键注册表元数据解析（unit/valueType 精确匹配 60+ 内置能力键模式）与 `buildCapabilityMatchBody` 输出 `{ requirement_set, limit }`（单测直接用后端真实 `validateNodeCapabilityRequirementSetV1` 验证全部类型/运算符案例为 true）；`buildNodeSaveBody` 空 token/keep allow_private_http/空可选字段一律省略；并在 v3 原生实现 `任务与工作`（任务监控五标签详情与 Diff 审批、会话两档安全删除预览与标题确认、项目完整 CRUD）与 `节点与运维` 四标签（节点 CRUD/Gateway 配对与 OAuth、升级 scope/force/确认门控与能力匹配、只读事件详情、SVG 指标折线与存储全区块），Hub 节点上下文跨会话/Agent Runs 自动过滤联动。旧版文件、`/legacy` 链接与 Settings `projects` tab 按 spec 保留到 Phase 4B（人工验收后）统一清理。

---

### BUG-044：Dashboard v3 缺 Vite 产物时回退旧版 HTML 且界面残留旧版跳转入口（P2 · Fixed，Phase 4B 退役闭环）
- **根因**：P41 期间为渐进迁移保留的兼容兜底在 v3 全量对齐后成为隐患与不一致来源——(1) `server.ts` 在 `dist/web/` 缺失时以 `renderDashboardHtml()` 返回内联脚本旧版 HTML（与 v3 严格 `script-src 'self'` CSP 策略不一致）；(2) 顶栏、Settings、Fleet 仍保留 `/legacy` 跳转链接，Settings 保留重复的旧 `projects` tab（其内 Gateway 信息只读展示且链接跳旧版页），容易让用户误用已冻结的 v2 表单。
- **修复**：`server.ts` 彻底断开 `./ui.js` 依赖，将 `KESTRELDOCK_FAVICON_SVG` 迁至 `static-assets.ts`；`/legacy` 与 `/legacy/` 仅返回 `302 Location: /`，缺 Vite 产物时 `/` 与 `/index.html` 返回 `503` + 严格 CSP + 纯文本构建提示（`HEAD` 空体）；删除 `dispatcher/web/ui.ts` 与 `dispatcher/web/ui/` 全部 22 个文件；前端清除全部 `/legacy` 链接与 Settings `projects` tab（项目统一在 `任务与工作 → 项目` 选项卡页，Gateway/OAuth 统一在 `节点与运维 → 节点与网关`），清理未用 i18n 键并把导航标签统一为 `节点与运维`。相关前端编辑安全缺陷（Role `mcp_tools` 放宽、MCP `cwd` 清空、假 L3 标签）已在 **BUG-039** 修复并纳入安全回归，本阶段通过 `dashboard-v3-retire-legacy.test.ts` 与现有安全清单继续锁定。

---

### BUG-045：对话选择项目后发送消息报项目路径不存在（P1 · Fixed）
- **根因**：`ProjectManager.listProjects` 摘要只返回 `root_path` 与 `title`（无 `path`/`name` 字段），而前端 `OmniComposer` 的项目下拉、`#` 项目提及与选中标签三处仍读旧字段 `p.path`/`p.name`：`<option value={undefined}>` 在浏览器里回退用选项文本（如 `"# hikyuu-strategy"`）作 value，提交 `workspace: "# hikyuu-strategy"`（或 `"null"`），后端 `validateDispatchRequest` 按目录路径 `path.resolve` 解析并报 `invalid_workspace: Workspace path does not exist or is not a directory`。
- **修复**：在 `domain-normalizers.ts` 新增纯函数 `projectWorkspacePath`（`root_path` 优先、`path` 回退并去空白）、`normalizeProjectSummary`/`normalizeProjectSummaries`（补齐一致的 `root_path`/`path` 与 `name`）与 `buildComposerProjectOptions`（只输出非空真实绝对路径、标签取 `title || name || id`，过滤归档与无路径项目）；`api.listProjects`/`api.getProject` 统一归一化并把 `ProjectSummary.path` 类型修正为可选；`OmniComposer` 下拉、`#` 提及与选中芯片全部改用 `buildComposerProjectOptions`，保证发送的 `workspace` 永远是真实项目根目录。新增 `tests/unit/chat-project-workspace.test.ts`（VM 纯模型测试）并纳入 `SECURITY_TEST_FILES`。

---

### BUG-046：CLI 子进程实例化 Dispatcher 误杀正在运行的子代理提案（P1 · Fixed）
- **根因**：`KestrelDockDispatcher` 构造函数内实例化 `SubagentProposalService` 时立即执行 `recoverInterruptedProposals()`，不加区分地把共享 SQLite（`~/.kestreldock/runs/state.sqlite`）里所有 `status='running'` 的提案标记为 `failed`（`interrupted by a dispatcher restart`）。当用户批准提案后，`tool_runner` 子任务内一执行 `kdk` 命令（`cli/index.ts:1603` 在任何子命令分支前调用 `createRuntimeDispatcher`），短命 CLI 进程就立即把父进程正在执行的提案改成 `failed`（实测提案在批准后 279ms 被标失败，而两个子任务继续跑到成功结束）。随后 `executeApproved` 检查到 `latestProposal.status !== 'running'` 直接静默 `return`，既不跑 `[SubagentSynthesis]` 也不向会话追加结果或报错消息。之前未暴露是因为 `kdk` 权限为 0644 在 5ms 内退出，从未走到构造 Dispatcher 一步（BUG-048 修好后被触发）。
- **修复**：从 `SubagentProposalService` 构造函数移除自动恢复；`recoverInterruptedProposals()` 改为显式公开方法，只在 `dispatcher.init()` 的 `shouldRecover` 分支（受 `recoverOrphaned !== false` 与 `.dispatcher.pid` 存活互斥保护）调用。`subagent_proposals` 新增幂等迁移列 `owner_pid`（认领为 `running` 时默认写入 `process.pid`），恢复时通过 `isPidAlive`（`process.kill(pid, 0)`，`EPERM` 视为存活）跳过属主进程仍存活的提案，只回收属主已死或遗留无 `owner_pid` 的提案。

### BUG-047：非 Hub 节点本地摘要硬编码 `(Hub)` 标签（P2 · Fixed）
- **根因**：`buildHubFleetContextView` 与 `buildFleetHealthVerification` 中本地节点 label 写死为 `` `${localNodeId} (Hub)` ``，即使本机 `nodes.yaml` 为空、非控制平面也输出 `"mac-m5 (Hub)"`。
- **修复**：本地节点 `label` 统一输出纯 `localNodeId`（与远端节点 label 不附加角色后缀保持一致），拓扑分类由已有 `kind: 'local'` 字段表达。新增 `tests/unit/fleet-local-label.test.ts` 锁定。

### BUG-048：`tsc` 构建产物 CLI 入口缺少可执行权限（P1 · Fixed）
- **根因**：`package.json` 的 `bin` 指向 `./dist/dispatcher/cli/index.js`，而 `tsc` 默认按 `0644` 写出且 `build` 脚本无补权限步骤；开发机通过 `npm link` 软链接 `/opt/homebrew/bin/kdk` 直接执行产物时报 `bash: /opt/homebrew/bin/kdk: Permission denied`（exit 126）。官方 `install.sh` 有 `chmod 0755` 故托管节点不受影响。
- **修复**：`build` 脚本末尾追加跨平台 `node -e "require('node:fs').chmodSync('dist/dispatcher/cli/index.js', 0o755)"`；源文件 `dispatcher/cli/index.ts` 权限改为 `0755`（Git 模式 `100644 → 100755`）。

### BUG-049：工作流无会话归属、卡片串入空对话与状态不刷新（P1 · Fixed）
- **根因**：① `workflow_runs` 表缺少 `session_id` / `chat_thread_id` 列，`WorkflowCoordinator` 派发阶段子任务不传 `sessionId`，全部落入 `auto_day_..._workflow-*` 桶且会话删除不清理工作流记录；② 空对话欢迎页渲染全局 `recentRuns` 未按当前线程过滤；③ 输入框「工作流」选项卡只调 `/api/workflows/:id/runs` 且不传 `chat_thread_id`、不创建/切换会话；④ `InspectorDrawer` 只在打开时拉取一次快照不轮询 `getWorkflowRun`，内联卡片显示静态 `metadata.linkedWorkflows`。
- **修复**：`workflow_runs` 增加两列与索引，`resolveSessionForNewRun` 对带 `chatThreadId` 的运行复用 `cht_` 会话（校验未删除线程）、独立运行先建 `wfs_` 会话；子任务与 `subworkflow` 继承会话归属；`SessionDeletionService` 增加 `active_workflow` 阻断和事务内级联清理/`cleanup` 分离；新增 `POST /api/agent-chat/workflow-runs` 与 `AgentTeamService.startChatWorkflow` 记录启动/失败消息并绑定会话；前端 `chat-workflow-scope.ts` 过滤当前线程卡片、输入框工作流走新接口，抽屉 2s 轮询、内联卡片 2.5s 自轮询并支持内联审批。

### BUG-050：专家气泡改写会话 `targetId` 导致追问新开对话（P1 · Fixed）
- **根因**：`team-repository.ts` 的 `mapThreadRow` 用最后一条消息的 `target_kind` / `target_id` 作为线程摘要目标；运维管家独立回复气泡排在最后，线程 `targetId` 变成 `ops-assistant`，用户切回通用助手发送下一轮时 `resolveAppendableThreadId` 判定目标不一致而新建会话。
- **修复**：`mapThreadRow` 改为查询该线程**首条 `sender_role = 'user'` 消息**的 `target_kind` / `target_id` 作为固定会话目标（无用户消息时才回退最后一条消息）。同会话内无论插入了多少专家气泡，切回原助手追问都留在原线程。

### BUG-051：占位档案误标托管与 `invoke_workflow_request` 丢会话归属（P2 · Fixed）
- **根因**：① `ops-fleet-service.ts` 的 `resolveNodeDeploymentInfo` 只要 `DeploymentProfileStore` 存在 profile 就返回 `managed: true`，忽略了 Hub 上 `mac-m5` 的占位档案（`service_name: not-configured`、`install_root: /not-configured`、`deploy_enabled: false`），而没读节点探针 `deployment_runtime.managed`；② 远端/无本地工具 worker 通过 JSON 返回 `invoke_workflow_request` 时，`agent-team-service.ts` 手工构造的 `auditContext` 漏传 `chatThreadId: threadId`。
- **修复**：识别 `not-configured` 占位档案：档案只提供 `purpose` / `deploy_enabled` 提示，`managed` 回退取节点探针 `deployment_runtime.managed`（配置完整档案仍保持 `managed: true` 不变）；`invoke_workflow_request` 的 `auditContext` 补上 `chatThreadId: threadId`。升级至 `v0.14.0` 后在 Hub 实测快照 `mac-m5 managed=False`、4 台 VPS `managed=True`。


### BUG-052：子进程稳定性 — `runBoundedSubprocess` 未监听 `child.stdin` `error`，子进程提前退出时写入 stdin 触发未捕获 `EPIPE` 直接杀死 Node 进程；入口已 `aborted` 的 `AbortSignal` 仍照常执行子进程（P0 · Fixed）
- **位置**：`dispatcher/core/custom-tools.ts`
- **修复**：入口检查 `params.signal?.aborted` 直接返回未启动取消结果；给 `child.stdin` 挂载 `error` 监听（EPIPE 由子进程退出码决定结果）并加写保护；`onAbort` 注册后再做一次 abort 复查。
- **验证**：`tests/unit/review-batch1-safety.test.ts`：在无 `uncaughtException` 兜底的真实子进程里以 5MB stdin 跑提前退出的子进程，进程正常退出（修复前必现未捕获 EPIPE 崩溃）；预中止信号 0ms 返回且不创建子进程标记文件。

### BUG-053：凭证存储并发 — `gateway.yaml` 直接截断覆盖写且无跨进程锁，并发读到空文件时误重新生成 `master_token` 并清空全部令牌；单次鉴权重复同步读盘解析多次（P0 · Fixed）
- **位置**：`dispatcher/core/remote-server.ts`
- **修复**：`GatewayAuthStore` 改为「临时文件 `wx` 写入 + `renameSync` 原子替换」；新增跨进程排他锁文件（`wx` + 超时 + 30s 陈腐锁回收）保护全部读-改-写事务；`mutateData` 在锁内重读最新磁盘数据并单次落盘（`refreshAccessToken` 合并为单次原子轮换）；空文件/损坏 YAML fail-closed 抛错，绝不重新生成 `master_token` 覆盖；基于 `stat` 的缓存消除单次请求多次同步读盘解析；`writeSyncUnlocked` 改为保留全部字段的展开合并，修复原白名单丢 `release_download_base_url`/`release_download_hosts`/`require_hub_cache` 的擦除问题；`writeGatewayAllowedWorkspaces` 统一走 `setAllowedWorkspaces` 受锁写入。
- **验证**：`review-batch1-safety.test.ts` 覆盖双实例交错签发 40 个令牌零丢失、hub cache 三字段写入后保留、空/损坏 YAML 不覆盖、4 个独立 Node 子进程并发签发 100 个令牌 100% 可验证且主令牌不变、无残留 `.tmp`/`.lock`。

### BUG-054：任务状态机 — `transitionStatus` 无终态保护且事务外读旧状态，已 `cancelled`/`timed_out` 任务可被迟到的 `succeeded`/`failed` 覆盖并刷新 `finished_at`（P1 · Fixed）
- **位置**：`dispatcher/core/store/task-repository.ts`, `dispatcher/core/dispatcher/task-execution-engine.ts`
- **修复**：`transitionStatus` 将状态读取移入 `BEGIN IMMEDIATE` 事务内，并实施三态规则：终态→不同终态（仅允许显式重开到 `queued`/`retry_wait`）一律忽略直接返回原记录；同状态补丁更新字段但不移动 `finished_at`、不重复追加 `status_changed`/`task_outcome`；重开为非终态时清空 `finished_at`。`executeTaskLifecycle` 启动时若发现任务已是终态直接返回不执行。
- **验证**：`review-batch1-safety.test.ts` 验证 `cancelled` 后迟到写 `succeeded` 被忽略、`finishedAt` 不变、`task_outcome` 仅一条；`bugfix-audit-regression.test.ts` 调整为真实恢复路径 `failed → retry_wait → succeeded` 验证清理错误码；`p27-degradation`、`session-deletion-service` 全绿。

### BUG-055：沙箱清理安全 — `activeRunIds` 通过 `listTasks({limit:500})` 获取但被仓储上限 200 截断，队列积压超 200 时较老活跃任务沙箱可能被卫生/自动运维清理误删（P1 · Fixed）
- **位置**：`dispatcher/core/dispatcher.ts`, `dispatcher/core/ops-host-adapter.ts`, `dispatcher/core/store/task-repository.ts`
- **修复**：新增 `TaskRepository.listProtectedSandboxRunIds()`（SQL 直接按活跃状态及待审批 worktree 条件全量查 `run_id`，不经分页上限），`runRuntimeHygiene` 与运维 `listActiveRunIds`（服务自动清理、隔离清理与运维工具）统一改用它；同时把 `listTasks` 上限放宽到 1000 并支持 `approvalStatus` 过滤。
- **验证**：`review-batch1-safety.test.ts` 插入 230 个 `queued` 与 215 个 `succeeded + pending_approval + worktree` 任务（均超旧 200 上限），`listProtectedSandboxRunIds` 全部命中无遗漏。

### BUG-056：对话消息分页 — `listChatMessages` 用 `ORDER BY id ASC LIMIT ?` 取最旧 100/200 条，长对话超过 200 条后新消息与回复在 Dashboard 刷新/发送后不可见（P1 · Fixed）
- **位置**：`dispatcher/core/store/team-repository.ts`, `dispatcher/core/agent-team-service.ts`, `dispatcher/web/routes/teams.ts`
- **修复**：`listChatMessages` 改为 `ORDER BY id DESC LIMIT ?` 子查询再按 `id ASC` 输出的「最近 N 条」语义，新增 `beforeId` 游标参数；`GET /api/agent-chat/threads/:id` 支持 `limit`/`before_id` 并返回 `hasMore`、`nextBeforeId`；前端 `getChatMessages` 透传分页参数，对话顶部新增「加载更早消息」按钮（去重前插，加载历史不触发自动滚底），运维上下文 `listThreadMessages(limit: 12)` 也自动变为最近 12 条。
- **验证**：`review-batch2-chat-and-workflows.test.ts` 写入 250 条消息，验证仓储与真实 HTTP 路由第一页返回 `msg 51..msg 250`（`hasMore: true`），`before_id` 第二页精确返回 `msg 1..msg 50`（`hasMore: false`）。

### BUG-057：长任务对话链路 — 对话轮询超 10 分钟把 `finished with status 'running'` 当最终回复永久入库且无完成回写；请求体沿用 64KB 上限致粘贴长日志 413；前端长请求失败后无后台结果恢复（P1 · Fixed）
- **位置**：`dispatcher/core/agent-team-service.ts`, `dispatcher/web/routes/teams.ts`, `dispatcher/core/store/team-repository.ts`, `web/src/App.tsx`
- **修复**：`/api/agent-chat/send` 与 `/api/agent-chat/workflow-runs` 请求体上限提升至 4MB；`AgentTeamService` 轮询超时不再写 `finished with status 'running'`，改写带 `metadata.pendingTaskCompletion: true` 的占位气泡；新增 `reconcilePendingChatMessages`（写库标记驱动、重启可恢复、单飞防重入），在后台 10s 未 `unref` 定时器（已 unref 不阻塞 CLI）与读取对话接口时自动协调终态并原地回填完整结果、触发 `onParentTurnCompleted`；前端检测到待回填消息时每 3s 轮询直至拿到最终结果；`memberPollTimeoutMs` 支持注入测试。
- **验证**：`review-batch2-chat-and-workflows.test.ts` 验证 90KB 消息体 HTTP 200 正常处理、读取对话触发 reconcile；30ms 注入超时产生占位气泡且不含误导性 finished 文案，任务转 `succeeded` 后 reconcile 原地回填「最终完整分析报告已完成」且幂等不重复更新。

### BUG-058：删除/取消存在性判断 — 工作流整删/版本删除、会话删除阻断与取消检查用 `limit:500/200` 列表后过滤判断活跃运行，历史运行超限或跨租户占满后漏检正在运行的 workflow（P1 · Fixed）
- **位置**：`dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/session-deletion-service.ts`, `dispatcher/core/chat-session-sync.ts`, `dispatcher/core/store/workflow-repository.ts`
- **修复**：`WorkflowRepository` 新增 `listWorkflowRunIdsByStatus`（SQL 内 `WHERE status IN (...) AND workflow_id/session_id/chat_thread_id/pinned_version/tenant_id = ?`，无 LIMIT、租户在 SQL 内过滤）与 `countWorkflowRuns`；替换工作流整删/版本删除、会话删除预览阻断与 `chat-session-sync` 预览/取消中的 `LIMIT 500/200` 列表过滤。
- **验证**：`review-batch2-chat-and-workflows.test.ts` 写入 506 个同会话运行（含第 506 条 `running`）与跨租户 510 条运行，验证 `SessionDeletionService.preview` 正确报 `deletable=false` 并命中 `active_workflow` 阻断、`workflowRunCount=506`，跨租户查询只返回本租户活跃 run；既有 `workflow-hard-delete` 测试通过。

### BUG-059：下载安全 / SSRF — 升级 tarball/manifest/校验和下载使用默认 `redirect:'follow'` 跟随后才检查 `res.url`（SSRF 请求已发出），且 `arrayBuffer()` 无字节上限整包读入内存（P1 · Fixed）
- **位置**：`dispatcher/core/release-updater.ts`
- **修复**：新增导出函数 `fetchAllowedReleaseAsset`：强制 `redirect: 'manual'`，逐跳解析 `Location` 并在**发起请求前**校验 `https:` 和 `ALLOWED_DOWNLOAD_HOSTS`，最多 6 跳；`readBodyWithLimit` 结合 `Content-Length` 预检与流式累计字节超限中止读取（tarball 上限 512MB，文本 manifest/校验和 16MB）。`downloadReleaseAsset`、`downloadReleaseText`、`verifyAndCacheReleaseTarball` 三处全部改用它。
- **验证**：`review-batch3-services.test.ts` 用 mock fetch 验证 302 跳 `http://169.254.169.254/...` 立即拒绝且目标 URL **从未被请求**（`callCount === 1`）、合法跳转到 `objects.githubusercontent.com` 正常成功、超字节上限拒绝、缓存入口 307 跳内网同样拦截。

### BUG-060：MCP 安全与连接池 — stdio MCP 子进程隐式继承全部 `process.env` 泄露宿主密钥；`ensureConnected` 先 `await closeServer` 再查 `connecting` 产生并发孤儿连接；`closeAll` 漏关在途连接；空闲定时器 `void closeServer` 未兜底 rejection（P1 · Fixed）
- **位置**：`dispatcher/core/mcp-client-pool.ts`
- **修复**：stdio MCP 子进程环境改为 `getDefaultEnvironment()` + 基础系统变量（TMPDIR/LANG 等）+ **显式配置** `customEnv`，不再隐式拷贝全部 `process.env`；新增按 server id 串行的 `runExclusive` Promise 链，`ensureConnected` 与 `closeServer` 均在链内串行执行（内部用 `closeServerInternal` 防重入死锁），`closeAll` 收集 `connections` 与 `serverOps` 的并集逐个关闭；空闲定时器 `closeServer` 补 `.catch`。
- **验证**：`review-batch3-services.test.ts` 启动真实 stdio MCP 子进程探针：宿主注入的 `KDK_TEST_AMBIENT_SECRET` 在子进程读为 `unset`（不泄漏），配置里显式 `${...}` 插值的 token 正常收到；并发 `testAndDiscover` 与 `closeAll` 交错后连接池 `size=0` 无孤儿连接。

### BUG-061：OAuth / 认证边界 — `/oauth/register` DCR 客户端只存无界内存 Map 不持久化（重启后 `redirect_uri` 校验失效、内存可刷爆）；`pendingAuthCodes` 过期项无清理；`refresh_token` grant 在客户端省略 `client_id` 时跳过机密客户端校验；认证表单 `JSON.parse` 异常返回 500（P1 · Fixed）
- **位置**：`dispatcher/core/remote-server.ts`
- **修复**：`gateway.yaml` 新增 `registered_clients` 字段持久化 DCR 客户端（`registerPublicOAuthClient` 上限 512、URI 去重与长度限制、写锁保护），`/oauth/authorize` 改查 `authStore.getRegisteredPublicClient`（重启/跨进程一致）；`pendingAuthCodes` 写入前清理过期项并限制最多 4096 条；`refresh_token` grant 改用 `rotateRefreshTokenForGrant` 单次受锁轮换，机密客户端（在 `oauth_clients` 中）强制校验匹配 `client_id` + `client_secret` 且失败不消耗刷新令牌，公共 PKCE 客户端行为保持兼容；授权码兑换强制精确匹配 `redirect_uri`；四处 JSON body 解析失败返回 400 而非 500。
- **验证**：`tests/integration/review-oauth-gateway.test.ts` 通过真实 `KestrelDockRemoteServer` HTTP 验证：DCR 跨实例持久化与重定向，错误 `redirect_uri` 400；机密客户端无密钥刷新返回 401 且原 refresh_token 未被消耗，带正确密钥刷新成功，旧令牌重放 400；4 个端点畸形 JSON 均返回 400。

### BUG-062：内存泄漏与未处理 Promise — `WorkflowCoordinator.runOptionsByRunId`/`cancelledRuns` 只增不减；多处 `void promise.finally(...)` 与 fire-and-forget Promise 无 rejection 兜底（unhandledRejection 崩溃风险）；`shutdown()` 未等待 `mcpPool.closeAll()` 即关 SQLite（P1 · Fixed）
- **位置**：`dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/dispatcher/agent-workflow-runner.ts`, `dispatcher/core/subagent-proposal-service.ts`, `dispatcher/core/dispatcher.ts`
- **修复**：`WorkflowCoordinator` `runOptionsByRunId` 增加 500 条 LRU 容量上限并在运行终态时删除、`cancelledRuns` 仅对活跃执行添加并在收尾清除；`workflow-coordinator`、`agent-workflow-runner`、`subagent-proposal-service` 的失败 `.catch` 内部加 try/catch 防二次抛出，将 `void promise.finally()` 改为非拒绝的 `void promise.then(cleanup, cleanup)`；`SubagentProposalService.waitForIdle` 竞速定时器完成后立即清理并 `unref`；`Scheduler.pump` 调用与 `launch` settle 链补异常兜底；`dispatcher.shutdown` 的 `mcpPool.closeAll()` 补 `.catch`。
- **验证**：`review-batch3-services.test.ts` 模拟 DB 读写持续抛错触发失败处理器再抛错的极端场景，全局监听 `unhandledRejection` 捕获数为 **0**，`activeRuns`/`runOptionsByRunId`/`cancelledAgentWorkflows` 均归零。

### BUG-063：Agent 工作流取消 — `executeAgentWorkflow` 内部 `for` 派发循环不在每次派发前检查取消，且 `persist()` 无条件回写 `'running'` 覆盖已取消状态，取消快照与并发派发产生孤儿运行子任务（P1 · Fixed）
- **位置**：`dispatcher/core/dispatcher/agent-workflow-runner.ts`
- **修复**：拆出内部 `cancelAgentWorkflowInternal`（直接进入 `'cancelled'` 状态与事件，取消首批活跃子任务后二次重读 DB 清扫并发新提交的子任务，合并最新节点状态后统一落盘），`persist()` 永不把 `'cancelled'` 回退写成 `'running'`；主 `while` 循环后、`for` 每个节点开头、`waitForTasksFn` 后、`dispatchTaskFn` 前及收尾处均检查取消标志，若 `dispatchTaskFn` 返回时取消已生效且子任务非终态立即调用 `cancelTaskFn` 补偿取消。
- **验证**：`review-batch3-services.test.ts` 构造 `max_parallel: 3` 四独立节点，在第一个子任务 `dispatchTaskFn` 仍在 await（120ms）时发起取消：最终总派发次数严格等于 **1**（修复前会继续派发后续节点），`cancelTaskFn` 收到在途子任务取消，DB 最终状态保持 `'cancelled'`。

### BUG-064：项目配置存储 — `ProjectManager.saveFile` 直接非原子覆盖写 YAML 且读-改-写无串行锁，并发创建/归档互相覆盖丢项目，同步读取读到半截 YAML 触发 500（P2 · Fixed）
- **位置**：`dispatcher/core/project-manager.ts`
- **修复**：`ProjectManager.saveFile` 内部改为同步执行（`mkdirSync` + 临时文件 `'wx'` + `renameSync`），消除 `await` 交错的读-改-写窗口；新增 `updateMapSync` 在同步临界区内重读最新磁盘映射后原子落盘，`createProject`（并发重复 id 仍抛 `project_already_exists`）、`attachProject`、`deleteProject` 及 `last_active_at` 触点全部改走 `updateMapSync`，去掉无兜底的 `void this.saveFile` 浮空 Promise。
- **验证**：`review-batch3-services.test.ts` 并发 `Promise.all` 创建 15 个项目再并发归档/改名/改描述，15 个项目全部存在且三项并发修改全部保留，磁盘 YAML 解析正确、无任何 `.tmp` 残留。

### BUG-065：运维协作工具 — 本轮存在运维咨询结果时通用助手自己的回复被硬编码中文整段覆盖；`OPS_CONSULT_EVENT` 从最早 300 条事件查起易漏；父任务取消或咨询超时不取消运维子任务（P2 · Fixed）
- **位置**：`dispatcher/core/agent-team-service.ts`, `dispatcher/core/ops-consult.ts`, `dispatcher/core/dispatcher/task-execution-engine.ts`
- **修复**：运维交接短气泡按用户消息是否含中文切换中英文文案（中文对话保持原文案不变），通用助手原综合结论保留在 `metadata.generalSummary` 不丢失；`OPS_CONSULT_EVENT` 改为基于 `afterId` 游标的分页循环读取（最多 20×500 条），不再只看最早 300 条；`OpsConsultDeps` 新增 `cancelTask` 并在父任务 signal abort 或咨询超时时主动取消运维子任务，执行引擎注入真实 `this.cancelTask`。
- **验证**：`review-batch2-chat-and-workflows.test.ts` 验证英文消息输出英文交接语且 `generalSummary` 保留原文、第 321 条事件中的运维结果仍能检索到；超时与 abort 两条路径均调用 `cancelTask` 传入对应子任务 ID，既有 `ops-consult` 与 `chat-ops-consult-messages` 测试全通过。

### BUG-066：SSE 流与日志帧 — SSE 写入忽略背压无高水位保护，慢客户端缓冲无限增长；`...event.payload` 在 `ts`/`event` 之后展开覆盖信封字段；`worker_log` 256KB 硬切分损坏跨块 UTF-8 字符和整行（P2 · Fixed）
- **位置**：`dispatcher/web/sse.ts`
- **修复**：`sse.ts` 增加软水位（默认 2MB）与硬水位（默认 16MB）控制：超软水位暂停读取且不推进 `eventCursor`/`logOffset`，客户端排空后无损续传；超硬水位或流已销毁直接关闭连接回收资源；全局快照同样受水位保护；`task_event` JSON 改为先展开 `event.payload` 后写 `ts`/`event` 防字段覆盖；日志字节流改用 `StringDecoder('utf8')` 跨块缓存残缺多字节序列，并维护跨轮询的行尾余量缓冲只发送完整行（带单行 256KB 防暴涨上限），日志轮转后偏移清零。
- **验证**：`review-batch4-sse.test.ts` 用 EventEmitter 模拟连接：把「中」字 3 字节拆在两次 append 之间写入，验证最终重组日志与原文逐字相等、无 U+FFFD 与多余换行，`task_event` 信封未被 payload 的 `ts`/`event` 覆盖；软水位下暂停推送、排空后补发不丢日志、超硬水位自动关闭流。

### BUG-067：重试定时器 — `tryScheduleRetry` 的退避 `setTimeout` 未 `unref()`，短生命周期 CLI/MCP 调用在退避窗口内（最长 5 分钟）无法退出（P2 · Fixed）
- **位置**：`dispatcher/core/dispatcher/task-execution-engine.ts`
- **修复**：`tryScheduleRetry` 的退避 `setTimeout` 增加 `timer.unref()`。
- **验证**：`review-batch1-safety.test.ts` 调用 `tryScheduleRetry` 后断言 `retryTimers.get(runId).hasRef() === false` 并手动清理定时器。

### BUG-068：Linux 工作树依赖 — 隔离工作树复制 `node_modules` 超时仅 20s 且失败静默吞掉，遗留半拷贝目录使后续构建/测试因依赖残缺异常失败（P2 · Fixed）
- **位置**：`dispatcher/platforms/linux.ts`
- **修复**：`LinuxReflinkWorkspaceProvider` 复制 `node_modules`/`venv` 时先拷入工作区内独立暂存目录（超时放宽至 120s），全部成功后才 `fsp.rename` 原子改名为目标目录；失败/超时清理暂存目录，绝不留半拷贝 `node_modules`。
- **验证**：`review-batch3-services.test.ts` 在临时 git 仓库带 `node_modules/pkg/index.js` 下运行 `prepare`，验证无任何 `.staging-*` 残留目录，且目标 `node_modules` 若存在则为完整拷贝。

### BUG-069：分页参数健壮性 — 多个仓储 `limit` 用 `Math.floor` 未防 `NaN`（`?limit=abc` 触发 node:sqlite `datatype mismatch` 500），`offset` 等数值参数缺乏有限性归一（P2 · Fixed）
- **位置**：`dispatcher/core/store/session-repository.ts`, `dispatcher/core/store/team-repository.ts`, `dispatcher/core/store/schedule-repository.ts`, `dispatcher/core/store/workflow-repository.ts`, `dispatcher/core/store/task-repository.ts`
- **修复**：`sqlite-helpers.ts` 新增共享 `normalizeLimit`/`normalizeOffset`（非有限值回落默认安全值并夹取区间），应用到 `task`、`session`、`team`、`schedule`、`workflow`、`subagent-proposal`、`subagent-instance` 仓储及 `workflow-coordinator` 的所有 `limit` 计算点。
- **验证**：`review-batch1-safety.test.ts` 向 `listTasks`/`listSessions`/`listWorkflowRuns`/`listSchedules`/`listChatThreads` 传 `limit: NaN` 均不抛错（修复前抛 `datatype mismatch`）。

### BUG-070：前端对话状态正确性 — 乐观用户气泡发送失败不回滚；全局 `tasks` 仅 40/100 条导致待审批角标闪烁与「正在工作」进度丢失；工作流启动/审批回调缺当前线程守卫导致跨会话串消息（P2 · Fixed）
- **位置**：`web/src/App.tsx`, `web/src/lib/api.ts`, `dispatcher/web/routes/tasks-traces.ts`, `dispatcher/core/store/task-repository.ts`
- **修复**：`App.tsx` 用独立的 `pendingWriterTasks` 状态取代由全局 40/100 条任务切片派生的 `useMemo`：通过 `/api/tasks?approval_status=pending_approval&limit=200`（路由新增 `approval_status` 参数）拉取并在 `refreshAll` 与 SSE 8s 节流块同步刷新，消除审批角标闪烁；「正在工作」进度查询改用 `limit: 200` 并复用 `threadsRef`（去掉每 2.5s 一次的全量会话列表请求）；乐观用户气泡携带 `local_` 临时 ID，发送失败先按 ID 移除再回读服务端真实消息校准；工作流模式加载/失败分支与 `handleChatStageDecision` 均补上 `activeThreadIdRef.current` 守卫。
- **验证**：前后端 `npm run typecheck` 通过；`/api/tasks` 支持 `approval_status` 过滤的查询接口与既有任务列表测试全绿；全量 `npm test` 覆盖前端契约测试通过。

### BUG-071：会话列表性能与分页 — 侧边栏会话最多加载 200 个且无后端分页/加载更多入口；`mapThreadRow` 每个会话额外执行 2 次 SQL（N+1），发送期每 2.5s 全量拉取放大主进程同步 DB 压力（P2 · Fixed）
- **位置**：`dispatcher/core/store/team-repository.ts`, `dispatcher/web/routes/teams.ts`, `web/src/App.tsx`, `web/src/lib/api.ts`
- **修复**：`listChatThreads` 内部 SQL 改为一次 `GROUP BY` 计算 `first_user_id` 并 `LEFT JOIN` 首末消息行，彻底消除 `mapThreadRow` 每会话 2 次额外 SQL 的 N+1（200 会话由 400+ 次查询降为 1 次），并支持 `offset`；`AgentTeamService`、`GET /api/agent-chat/threads` 支持 `limit`/`offset`；前端侧边栏在列表满 200 整数倍且无本地过滤词时显示「加载更多会话」按钮，按 `offset` 拉下一页并按 `threadId` 去重追加（不改动 `.rail-threads` 的 CSS 滚动约束）。
- **验证**：`review-batch2-chat-and-workflows.test.ts` 验证 6 个含运维气泡的会话 `targetId` 仍锁定首条用户消息目标、`lastMessagePreview` 取末条内容，`limit:2 + offset:0/2/4` 三页无重叠无遗漏。

### BUG-072：文案与错误响应收口 — 任务详情取消确认弹窗硬编码中文未随语言切换；Web/Gateway 500 响应直接回传内部异常原文泄露本地路径等细节（P3 · Fixed）
- **位置**：`web/src/features/work/TaskDetailModal.tsx`, `dispatcher/web/server.ts`, `dispatcher/core/remote-server.ts`
- **修复**：`TaskDetailModal.tsx` 取消确认按 `zh` 属性输出中文或英文提示；`web/server.ts` 与 `remote-server.ts` 兜底 500 不再把内部异常原文（可能含文件路径/SQL 细节）回传客户端，改为通用 `Internal server error` 并将脱敏详情写入服务端日志；`remote-server` 请求体超限在兜底中正确返回 HTTP 413。
- **验证**：`review-oauth-gateway.test.ts` 验证 4MB 超限请求体返回 413；`review-batch4-sse.test.ts` 锁定双语确认文案；既有 Web/远程鉴权测试全绿。

### BUG-073：工作树已清理的过期任务仍可误合并 `patch.diff`（P1 · Fixed）
- **位置**：`dispatcher/core/dispatcher/worktree-approval-service.ts`, `dispatcher/web/routes/tasks-traces.ts`
- **根因**：`approveAndMerge` 只检查 `status === 'succeeded'` 与 `approval_status === 'pending_approval'`，随后 `getPatchPreview` 直接读取 `artifacts/patch.diff`。当隔离工作树目录已被清理后，点「批准」仍会把 10 天前的旧补丁应用到当前 `sourceWorkspace`（实测本机 34 条历史僵尸审批中 19 条仍保留非空 `patch.diff`）。
- **修复**：`approveAndMerge` 在 `task.worktreePath` 非空但磁盘目录已不存在时直接拒绝合并，抛出以 `worktree_missing:` 开头的明确错误；HTTP 批准接口对此返回 `code: 'worktree_missing'`（其余失败仍为 `approval_failed`），引导用户改用「拒绝」关闭过期审批。`rejectPatch` 不触碰源文件，安全用于批量关闭。
- **验证**：新增 `tests/unit/writer-approval-guard.test.ts`（纳入 `SECURITY_TEST_FILES`）：验证即使 `patch.diff` 可干净应用，工作树缺失时也拒绝且源文件字节不变，随后 `rejectPatch` 正常关闭；存在的工作树仍正常 `git apply` 合并。全量 `npm test` **1494 pass / 0 fail**，安全门禁 `npm run test:security` **1231 pass / 0 fail**（202 文件），`npm run typecheck` 退出码 0。
- **实机闭环**：重启本机 `8790`/`8787` 后，线上对 `run_mxua5x0s_c96ec58b` 调用 `/approve` 返回 HTTP 400 `code=worktree_missing` 拦截且状态不变；随后通过线上 `/reject` 接口将 34 条过期记录全部以「过期清理：隔离工作树已不存在，关闭僵尸审批」批量关闭，34/34 返回 200 且 `approval_status=rejected`、任务仍保留 `succeeded`、`worktree_path` 清空，`pending_approval` 剩余数为 **0**，源码仓库 HEAD 与非清单文件 `git diff` 字节完全一致。

### BUG-074：副作用运维工具被自动重放与 Hub 修复超时倒挂（P1 · Fixed）
- **根因**：`ops.fleet-patrol` 失败子任务 `run_my82fodt_6d11fed6` 事件流实测执行了两次 `ops_remediate`（第一次 20s 本地超时后进入 `retry_wait` 并 `retry_scheduled` 1.5s 后重试）。`roles/general/tool_runner` 一刀切 `idempotent: true`，`task-execution-engine` 未按工具区分副作用；同时 `ops-tool-runtime.ts` `executeRemediate` 的 `withHubClient` fetch 超时与 MCP `callTool` 超时都锁死 `HUB_CALL_TIMEOUT_MS = 20_000`，远小于服务端重启预算（前置检查 + 10s 投递 + `waitTimeoutMs: 90_000`）。
- **修复**：`task-recovery.ts` 新增 `NON_REPLAYABLE_TOOL_NAMES`（`ops_remediate`、`ops_execute_action`）与 `isTaskRetryIdempotent`，任务失败分类与 `tryScheduleRetry` 双重检查拒绝自动进入 `retry_wait`；`remediateMcpTimeoutMs` 按动作预算分配超时（重启 150s、rollout 480s、其余修复 120s、dry-run 预览 30s），`withHubClient` 支持按调用传入同一 `timeoutMs` 同步作用于 fetch `AbortSignal.timeout` 和 MCP `callTool` 超时；`OpsHubClient` 超时错误码保持 `hub_unreachable` 但附清晰超时预算与「结果不确定、未自动重试」说明。
- **验证**：`tests/unit/ops-restart-hardening.test.ts` A1/A2 用例通过。

### BUG-075：不可达节点重启投递失败信息晦涩（P1 · Fixed）
- **根因**：Hub 账本 `ops_autonomy_ledger` 记录 `allen-laptop` 的 `restartNode` 从 `02:07:38.642` 到 `02:07:48.644` 恰好 10.002s 失败为 `{"error":"This operation was aborted"}`（`node-federation.ts` 默认 `timeoutMs: 10_000` 的 `controller.abort()` 默认消息）；实测 `allen-laptop` 地址 `http://100.95.61.92:8790/health` 从 Hub 连接 8s 超时。`runRestartManagedNode` 未显式传 `timeoutMs`，错误经多层 JSON 包装。
- **修复**：`restartNode` 捕获超时中止与网络 `fetch failed` 错误，转换为 `PolicyViolationError('restart_node_unreachable', <含目标、地址、超时秒数与 HTTP 自愈前提的中文说明>)`；`runRestartManagedNode` 显式传 `timeoutMs: 12_000` 并将原始 `AbortError` 兜底转为 `restart_node_unreachable`（账本落 `failed` 并记录中文错误）；`OpsHubClient` 解析 Hub `errorResult` JSON 信封直接抛出内部 `error.code` 与 `error.message`，不再嵌套 JSON 文本。
- **验证**：`ops-restart-hardening.test.ts` B1（真实本地 HTTP 挂起服务超时 + 真实关闭端口拒连）、B2（真实 SQLite 账本落失败 + 错误码文案断言）通过。

### BUG-076：快照离线统计全为 0（P1 · Fixed）
- **根因**：`snapshotNodeEntry` 的 `offline_seconds` 与 `consecutive_probe_failures` 仅来自 `ops-preflight-state.json`（由独立 `ops_fleet_preflight` 工具写入，`ops.fleet-patrol` 只调用 `ops_fleet_snapshot`，Hub 实测无该文件），导致 `online: false`、`latency_ms: 4001` 的节点报告 `offline_seconds: 0, consecutive_probe_failures: 0`。
- **修复**：`snapshotNodeEntry` 在无 preflight 记录时回退读取 `probe.circuit.consecutiveFailures` 与 `probe.health.last_seen_at`（且本快照刚探测失败，`consecutive_probe_failures` 最小为 1，绝不为 0）；`suggested_remediation` 附带 `channel: 'http_self_restart'` 和中文 `hint`（说明 HTTP 自愈重启要求目标 HTTP 可达，低于自治阈值时提示谨慎批准）。
- **验证**：`ops-restart-hardening.test.ts` C 用例（无 preflight 文件时 circuit 计数与 `last_seen_at` 正确填充）及原 `ops-execute-core` 有 preflight 文件用例全部通过。

### BUG-077：`ops.fleet-patrol` 修复分支容错收尾与快照串行探测慢（P1 · Fixed）
- **根因**：第二次实跑 `ops.fleet-patrol`（`wfr_my82yxm0_91a94270`）已生效「不自动重试」（`attempts=1`），但在 10:23 批准后对 HTTP 不可达的 `allen-laptop` 走 Hub 旧逻辑 4s dry-run 探活 + 4s 反抖动探活 + 10s `restartNode` 超时中止（共 ~21s）后失败，`exec_rem_manual` 直接炸掉整段已成功的巡检。此外 `buildHubAuthoritativeFleetSnapshot` 串行逐个 `await` 探测各节点，单次慢节点 4s 超时叠加后接近客户端 20s 读取超时线。
- **修复**：
  1. 快照 `suggested_remediation.params` 增加 `suggestion_source: 'fleet_patrol_snapshot'` 来源标记；`ops_policy_evaluate` 工具新增 `applyPatrolAdvisoryFilter` 只对巡检来源且 `anomaly_threshold_not_met` 的建议置 `empty: true` 路由到 `cond_rem_noop`（保留策略达阈值 `auto` 自动修复分支，`ops-workflows-engine` W1 测试全绿；`ops.node-remediate` 无来源标记不受影响）。
  2. `executeRemediate` 外层容错包装：仅对带 `suggestion_source: 'fleet_patrol_snapshot'` 的巡检来源重启遇到 `restart_node_unreachable` 时返回非抛错的「未投递重启、目标 HTTP 不可达」结构化修复建议（`advisory_only: true`、中文 `summary`、归档进报告），让巡检整体以 `succeeded` 收尾；显式运维调用与非不可达类错误仍严格抛错。
  3. 快照多节点探测改为 `Promise.all` 并行执行（排序仍按 id 确定性输出），耗时从多节点串行叠加降到单节点最大值。
- **验证**：`ops-restart-hardening.test.ts` 新增 3 个用例（策略分流不影响 auto/显式、并行快照耗时与来源字段、`executeRemediate` 对巡检不可达容错与显式/其他错误响亮失败）；全量 `npm test` **1516 pass / 0 fail**、`test:security` **1253 pass / 0 fail**。
- **Computer Use 实机验证（本机 `8787` + 更新后的 Hub）**：① 通过页面原生点击启动 `ops.fleet-patrol`（`wfr_my83ke5n_8f6c8ab8`），点击「批准」后 `exec_rem_manual` 捕获 Hub 返回的 `restart_node_unreachable` 并转为非抛错建议报告，`exec_rem_manual`/`rem_manual_report`/整段运行均为 **`succeeded`**；② 非 `auto` 决策（实测触发 `circuit_open`，因实机验证后将过滤条件从单一 `anomaly_threshold_not_met` 扩展为所有 `decision !== 'auto'` 的非自动巡检建议）再启动一次（`wfr_my83ntmc_1a27872e`），`empty: true` 直接分流到 `rem_noop_report`，`rem_human_gate`/`exec_rem_manual` 自动 `skipped`，无需审批直接 **`succeeded`**；③ 随后用新增的行内「删除 → 确认删除」按钮在页面将这两条测试运行记录删除，接口查询均返回 404、列表与计数恢复，用户原有 2 条历史运行未动。

### BUG-078：Hub 缓存预热漏写边车 manifest 导致健康审计永不通过（P1 · Fixed）
- **根因**：`warmHubReleaseCache` 下载并核对了官方 `<asset>.manifest.json` 与 `SHA256SUMS` 后调用 `verifyAndCacheReleaseTarball` 落盘 `.tar.gz`，但未写入审计读取的 `${cachedPath}.manifest.json` 边车文件；`auditHubReleaseCache` 将缺边车的归档一律归入 `invalid_archives`。实机 Hub 缓存目录恰有 3 个无 `.manifest.json` 边车的缓存包，`cache_healthy` 恒为 `false`。同文件 `downloadReleaseText` 亦存在先跟随重定向再检查 `res.url` 的旧问题。
- **修复**：新增导出函数 `writeVerifiedCacheManifestSidecar`（写前强校验 manifest `sha256` 与包体 sha256 一致，拒绝不一致清单，临时文件 + rename 原子落盘），`warmHubReleaseCache` 在校验包体 sha 后写入官方 `manifest` 边车（已存在缓存包的 `from_cache` 场景同样补齐边车）；`downloadReleaseText` 改用 `fetchAllowedReleaseAsset`（`redirect: 'manual'` 逐跳域名校验 + 16MB 上限）。
- **Hub 实机缓存修复**：对 Hub 现有 `v0.13.0`/`v0.14.0`/`v0.14.1` 三个缓存包，从 GitHub Releases 拉取对应官方 `.manifest.json` 并逐一核对本地包体 SHA-256 **全部一致**（缓存包未被篡改），仅在校验通过后原子补齐边车。修复后 Hub `ops_hub_cache_audit` 返回 **`cache_healthy: true, invalid_archives: []`**。
- **验证**：新增 `tests/unit/hub-cache-warm-manifest.test.ts`（纳入 `SECURITY_TEST_FILES`）；全量 `npm test` **1517 pass / 0 fail**，`test:security` **1254 pass / 0 fail**。

### BUG-079：Hub 自升级更新了错误的源码目录且不支持非 git 运行包目录（P1 · Fixed）
- **根因**：① `config.ts` 的 `resolveProjectRoot` 在模块自身路径之前优先选择 `process.cwd()`，Hub `kdk-web.service` 的 `WorkingDirectory=/home/ubuntu/codeworks/KestrelDock` 使升级器把该独立 git 克隆当成 Hub 运行源码，但 systemd `ExecStart` 实际执行的是 `/home/ubuntu/.local/bin/kdk` → `~/.local/lib/node_modules/kestreldock/dist/dispatcher/cli/index.js`；② Hub 自升级仅有 `git checkout --detach` + `npm run build` 分支，面对无 `.git` 的实际运行包目录既无法升级又可能误伤工作目录克隆（在本机 `mac-m5` 上点击 `scope=all` 即误把本机开发仓库当 Hub 执行 dirty 检查）。
- **修复**：
  1. 新增 `resolveRuntimePackageRoot(moduleUrl = import.meta.url)`：从当前执行模块位置向上查找 `package.json` 且 `name === 'kestreldock'` 的包根目录，与 `cwd` / `projectRoot` 解耦；新增可注入依赖 `hubRuntimeRoot` 便于测试与受控覆盖。
  2. 新增 `resolveHubSelfUpdateTarget(hubRuntimeRoot)`（`realpath` 解析软链接后按 `.git` 是否存在分派 `git` / `archive` 模式），`runUpgradeJob` 两种模式都只在 `hubTarget.rootDir`（真实运行包目录）内操作，绝不触碰无关的 `projectRoot` git 工作树。
  3. 非 git `archive` 模式复用 `resolveDeployArchiveForAgentUpgrade`（校验 `SHA256SUMS`、官方 manifest `sha256`/`version`/`gitCommit`、包体 sha256 并落缓存），新增 `installArchiveIntoPackageRoot`：二次校验包体 sha256、解包校验 `package/` 目录、`dist/dispatcher/cli/index.js` 入口与版本元数据，然后在同一父目录下用 `rename` 原子切换到真实运行目录（旧目录保留为同级 `*.prev-<pid>-<ts>` 回滚目录，失败自动回滚），重启沿用既有 `getHubRestartCommand()`。
  4. `resolveDeployArchiveForAgentUpgrade` 缓存归档时同步原子写入 `${cachedPath}.manifest.json` 边车，确保 Hub 缓存健康审计持续通过；`filterUpgradeDirtyStatus` 同时忽略运行时产物目录 `outputs/`（仍拦截真实源码改动）。
- **验证**：新增 `tests/unit/hub-self-update-runtime.test.ts`（6 例，已纳入 `SECURITY_TEST_FILES`），覆盖模块定位不受 cwd 劫持、软链接 realpath 分派、原子替换保留回滚副本且不碰同级包、sha/入口/非 kestreldock 拒绝保护、端到端非 git 自升级不触碰脏 `projectRoot` 且边车落盘；同步更新既有 `release-updater.test.ts` 显式传 `hubRuntimeRoot`。全量 `npm run typecheck` 通过，`npm test` **1523 pass / 0 fail**（退出码 0），`npm run test:security` **1260 pass / 0 fail**（退出码 0）。
---

### BUG-080：Dashboard 升级任务假运行与节点/Hub 升级策略不一致（P1 · Fixed）
- **根因**：
  1. `App.tsx` 每 1.5s 收到 SSE 快照即 `setStatus`（`mergeStatusSnapshot` 每次生成新对象）重渲染，并内联传入新引用 `onRefresh={() => void refreshAll()}`；`FleetWorkbench` 轮询 `useEffect` 依赖 `onRefresh` 且内部 `setInterval(3000)` 每 1.5s 被清理重建而永久饿死（实机 CU 用 `PerformanceObserver` 实测 8s 内 0 次 `upgrade/status` 请求，DOM 停在 `running / backing_up_hub`），同时 `.catch(() => {})` 静默吞错、`fetch` 无超时、不渲染 `job.error`。
  2. 后端 `ReleaseUpgradeManager.status` 仅存单进程内存且只有 1 条，Hub 重启 `kdk-web` 后清空为 `idle`；无取消接口、无总超时预算、无历史查询；Hub 自升级 `spawn` 重启后立即写 `succeeded`，无重启后健康检查与自动回滚；git 模式 `npm run build` 失败会把目录留在目标 detached HEAD；非 Hub 节点（`mac-m5`）点击 `scope=all` 会把本机 git 仓库当 Hub 检查/检出。
- **修复**：
  - **前端**：自调度 `setTimeout`（上一轮 settle 后再排下一轮，8s `AbortSignal.timeout`）+ `refreshRef` 隔离 `onRefresh` 依赖 + 固定按 `job_id` 请求；轮询错误显示警告横幅（5s 退避恢复）不清空进度；返回空记录/ID 不匹配时提示跟踪断开并解除按钮锁定；失败/中断/取消展示中文状态横幅、`job.error` 与 `hub_result` 详情及自动换行日志尾部；新增协作式取消按钮与确认弹窗、分页升级历史表（默认 10 条/页，支持按 ID 续查历史）；非 Hub 节点禁用 `scope=hub` 并显示提示。
  - **后端任务治理**：任务原子持久化到 `<userDataDir>/upgrade-jobs/<job_id>.json`（保留 50 条，`updated_at` 心跳）；启动恢复将无存活外部核验器租约的 `running` 任务标记为 `interrupted` 并释放锁（外部核验租约有效则保留 `running` 并持续从磁盘读取核验器进度）；新增 `getJob`/`listJobs`/`cancelUpgrade` 及 `GET /status?job_id=`、`GET /jobs`、`POST /cancel` 路由（默认平台 operator 权限）；支持 `maxJobDurationMs`（默认 30min）安全检查点超时终止；非 Hub 节点拒绝 `scope=hub`、`scope=all` 跳过 Hub 自升级。
  - **Hub 自升级与外部核验**：支持 `git`（构建失败自动 checkout 回旧 commit 并重建恢复、刷新 `build-info.json`）、`archive`（原子目录替换保留回滚目录）、`pointer`（解包到 `releases/` + `stagePendingRelease`）三种布局；需要重启时由独立 `verify-hub-self-update.mjs`（Linux 优先 `systemd-run --user --collect` 脱离 cgroup）执行重启并轮询 `/health`（version+git_commit）与 `/api/status`（version）最长 120s，通过后落盘终态、失败/超时自动回滚并重启恢复旧版；交接前 flush 落盘，交接后管理器不再覆写该任务文件。
  - **开发期兼容约束**：Hub 当前同时承担开发任务时，若运行于源码 checkout 则走 `git` 模式（不会破坏用户工作区，脏源码拒绝并保护 `outputs/`），运行于发布包目录则走 `archive` 模式，未来迁移到 `active-release.json` 托管布局则自动走 `pointer` 模式，开发工作区路径与 `--allow-workspace` 不受影响。
- **验证**：新增 `tests/unit/upgrade-job-lifecycle.test.ts`（12 例，含真实外部子进程核验端到端闭环、核验失败自动目录回滚、租约保护、重启中断恢复、取消/超时/非 Hub 守卫与 HTTP 路由）与 `tests/unit/upgrade-job-ui-model.test.ts`（6 例纯模型与前端防回归守卫），均纳入 `SECURITY_TEST_FILES`。

---

### BUG-081：非 Hub 升级向导选项/复选框语义矛盾与 Hub 8790 升级入口缺失（P1 · Fixed）
- **根因**：BUG-080 只给非 Hub 后端加了跳过 Hub 自升级的守卫，但前端 `仅 Hub 控制节点` 禁用而 `Hub 与全部托管节点` 仍可选（标签承诺升级 Hub 但实际只本地跳过）；`restart_hub_services` 只在 Hub 自升级分支生效，却在所有 scope 下显示为可勾选状态。且 Hub 的 Web 升级接口只挂在 `kdk web`（Hub 上仅监听 `127.0.0.1:8787`），公网/内网 `8790`（`kdk serve`）没有升级 REST 路由，非 Hub Dashboard 无法直接委托 Hub 执行。
- **修复**：
  1. `remote-server.ts` 在 `8790` 挂载 `/api/system/upgrade`（POST 含 dry_run/正式）、`/status`（含 `job_id`）、`/jobs`、`/cancel`，强制 Bearer 鉴权且要求 `platformOperator=true` 且非 `readOnly`。
  2. 抽出共享 `release-upgrade-http.ts`：本机非 Hub 且配置了 `ops-hub.yaml` 时进入 `hub_proxy` 模式，将上述升级接口经服务端代理转发到 `hub_url`（仅转发固定白名单路径与白名单请求字段、禁止跟随重定向、token 只在服务端发送、Hub 不可达返回 502 绝不回退到本机执行）；无 `ops-hub.yaml` 的非 Hub 节点返回 `local_non_hub` 本地受限模式。Hub 本机返回 `local_hub`。
  3. 前端按 `upgrade_mode` 渲染：在 `hub_proxy` 模式（如 `mac-m5` 已配 Hub 连接）三个范围选项全部可用且**真实含义就是在 Hub 上执行**，显示委托提示横幅；`restart_hub_services` 复选框更名为「升级 Hub 后重启服务并核验健康」，选择 `仅远端托管节点` 时禁用并取消勾选（范围切回含 Hub 自动恢复），明确说明重启 Hub 服务不等于升级 Hub 代码；确认弹窗列出执行位置与该选项实际布尔值。
- **验证**：新增 `tests/integration/release-upgrade-proxy.test.ts`（4 例，覆盖 8790 接口 401/403/operator 权限、代理转发鉴权与白名单字段剥离、Hub 不可达 502 不回退本地）及前端模式/复选框策略测试。

---

### BUG-082：ACP 协议 session/update 未过滤思考块导致最终答案混入思考过程（P1 · Fixed）
- **根因**：`cli-worker.ts` 的 `extractUpdateText` 与 `liveSmokeTestWorker` 对任何 `session/update` 的 `content.text` 直接累加，不检查 ACP 协议字段 `update.sessionUpdate`。实测 `kimi 2.10.2`（`kimi acp`）每次回答会先发 `agent_thought_chunk`（内部推理文字）再发 `agent_message_chunk`（最终答案），导致 L3 预览与真实任务输出都混入思考文本。
- **修复**：新增共享 `dispatcher/core/acp-utils.ts` 导出 `extractAcpSessionUpdateText`：当 `sessionUpdate` 为字符串时仅接受 `'agent_message_chunk'`，忽略 `agent_thought_chunk`、`user_message_chunk`、`tool_call` 等；对未提供 `sessionUpdate` 字段的旧 mock 保持兼容。两处执行/冒烟代码统一调用该函数。
- **验证**：新增 `tests/unit/acp-output-filter.test.ts`（2 例，纳入 `SECURITY_TEST_FILES`），P25 ACP 原有 11 例全过；本机 `mac-m5` 通过 Dashboard 实测：`kimi_code` 切换 `protocol: acp` 后 L1/L2（零 token ACP 握手，返回默认模型 `kimi-code/k3.2-flash`）通过，L3 冒烟修复前返回思考+OK 混杂文本、修复后 `preview='OK'`（约 2.4s）；通过 Dashboard `POST /api/dispatch` 指定 `constraints.worker=kimi_code` 派发真实任务 `run_my8772i7_cbd93472`，状态 `succeeded`、结果 `summary='ACP链路正常'`，事件 `cli_worker_start` 证据 `protocol='acp'`、`acpMode='auto'`、`sandboxType='external_acp_worker:kimi_code'`。

---

### BUG-083：`POST /api/ops/hub-connection/test` 跨源凭据外泄 + SSRF 与 `fc*`/`fd*` 公网域名误判（P0 · Fixed）
- **根因**：① `POST /api/ops/hub-connection/test` 仅调用 `new URL(draftUrl)` 未经 `assertSafeNodeUrl` 校验，且在请求体省略 `token` 时无条件回退读取本地 `savedCfg` 生产 Hub Bearer Token 并向任意草稿 URL 发送认证头；② `hubUrlAllowsPrivateHttp()` 使用 `host.startsWith('fd') || host.startsWith('fc')` 判断 IPv6 ULA，未校验 `net.isIP(host) === 6`，导致 `fc*`/`fd*` 开头的公网域名被误判为私网而放宽明文 HTTP 限制。
- **修复**：`ops-hub-config.ts` 新增并导出 `assertSafeOpsHubUrl()`（拒绝内嵌凭据、调用 `assertSafeNodeUrl`、IPv6 ULA 收紧为 `net.isIP(host) === 6 && /^f[cd][0-9a-f]{2}:/i.test(host)`）；`ops-autonomy.ts` 测试接口强制校验 `assertSafeOpsHubUrl(draftUrl)`，仅在 `draftParsed.origin === savedOrigin` 严格同源时允许复用已保存 Token，跨源测试缺省 Token 返回 `400 hub_token_required` 且零外发请求。
- **验证**：`tests/unit/review-v014-p46-hardening.test.ts`（纳入 `SECURITY_TEST_FILES`）启动真实本地监听服务验证跨源测试 0 次命中且返回 400，元数据 SSRF、`fc*`/`fd*` 公网 HTTP 与内嵌凭据 URL 全部拒绝。

### BUG-084：`auto_all` 绕过 `admin`/`deploy` 红线且子代理委派与免问分类忽略子 Agent `permission_profile`（P0 · Fixed）
- **根因**：① `shouldAutoExecuteUnderPolicy()` 在第一行即 `if (args.policy === 'auto_all') return true;`，漏检 `admin`/`deploy` 高危权限层级；② `delegation-runtime.ts` 与 `subagent-proposal-service.ts` 直接将原始基础角色传入 `shouldAutoExecuteUnderPolicy()` 和 `resolveSubagentSessionGrantCategory()`，忽略了子 Agent 显式配置的 `permission_profile`（例如只读基础角色叠加 `trusted_auto` 时被误判为只读分析并免问放行）。
- **修复**：`shouldAutoExecuteUnderPolicy()` 最前增加 `admin`/`deploy` 硬排除；`delegation-runtime.ts` 与 `subagent-proposal-service.ts` 统一先经 `applyPermissionProfileEnvelope(childRole, permissionProfile)` 计算有效角色后再做自动执行与会话免问分类，并在 `dispatcher.ts` 注入 `getAgentPermissionProfile`。
- **验证**：`tests/unit/review-v014-p46-hardening.test.ts` 验证 `auto_all` 拒绝 `admin`/`deploy`，以及只读基线 + `trusted_auto` 子 Agent 在 `auto_review` 下必须弹提案且 `remember_session` 写入 `subagent_workspace_write` 而非 `subagent_local_analysis`。

### BUG-085：群聊与会话免问授权缺失多租户隔离且远端多租户路由白名单遗漏新增接口（P0 · Fixed）
- **根因**：`GroupChatOrchestrator.writeBubble()` 未传 `tenantId` 致群聊气泡全写 `tenant_id=NULL`；`agent_chat_group_turns` 缺 `tenant_id` 列；`getGroupTurn`/`cancelGroupTurn`/`getGroupConfig`/`saveGroupConfig`/`startGroupTurn` 与 `clearSessionApprovalGrants`/`deleteByThread` 缺少租户校验；`isTenantScopedApiPath()` 漏录全部 P42/P46/群聊/会话编辑与团队运行归档删除路由。
- **修复**：给 `agent_chat_group_turns` 增补 `tenant_id` 列与平滑迁移；`GroupChatOrchestrator` 全量透传 `tenantId`；`AgentTeamService` 与 `teams.ts` 为所有群聊与免问授权读写/取消/清除接口补齐租户归属校验；`SubagentProposalRepository.clearSessionGrants`/`deleteByThread` 按 `tenant_id` 精确删除；在隔离闭环后将缺失的租户域路由补入 `isTenantScopedApiPath()`。
- **验证**：`tests/unit/review-v014-p46-hardening.test.ts` 验证跨租户读/改/取消群聊与清免问授权均被拦截且气泡严格按租户隔离。

### BUG-086：群聊取消未中断子任务、删除会话遗留群聊状态与返工循环硬编码 `break`（P1 · Fixed）
- **根因**：`cancelGroupTurnByThread()` 无调用方；`deleteChatThread` 与 `ChatSessionSyncService` 未取消活跃群聊轮次、未清理 `agent_chat_group_members`/`agent_chat_group_turns`；`GroupChatOrchestrator.cancelTurn()` 未取消在途 `taskRunId` 且 `cancelledTurnIds` 只增不删；返工 `while` 循环末尾硬编码 `break;` 致 `maxReworkRounds=2` 无法复审返工。
- **修复**：`GroupChatOrchestrator` 跟踪在途 `taskRunId` 并在取消时主动调用 `cancelTask`，在 `runTurn` `finally` 清理 `cancelledTurnIds`/`activeTasksByTurn`；`dispatchAndAwaitMember` 轮询期间响应取消立即中断并取消子任务；`ChatSessionSyncService.cancelThreadTasks`/`previewThreadDelete` 与 `deleteChatThread` 联动取消并清理群聊表；返工循环在 `round < maxRework` 时执行真实复审再决定是否进入下一轮返工。
- **验证**：`tests/unit/review-v014-p46-hardening.test.ts` 验证 2 轮复审返工、取消中断在途子任务、`cancelThreadTasks` 联动取消群聊与删会话清理两张群聊表。

### BUG-087：Hub 归档自升级旧副本无自动裁剪与整包校验内存峰值（P1 · Fixed）
- **根因**：`installArchiveIntoPackageRoot` / `performHubSelfUpdateRollback` 遗留的 `*.prev-*`/`*.failed-*` 目录含完整 `node_modules` 且从不裁剪；`stageVerifiedPackageDir` 用 `fsp.readFile` 将整包读入内存算 SHA-256。
- **修复**：新增流式 `hashFileStreaming` 替换整包 `readFile`；新增 `prunePreviousHubPackageDirs(parentDir, baseName, 2)` 并在 `hub-self-update-verifier.ts` 核验通过后自动保留最近 2 份 `.prev-*` 并清理更旧 `.prev-*` 与全部 `.failed-*` 副本（跳过符号链接）。
- **验证**：`tests/unit/review-v014-p46-hardening.test.ts` 验证保留最新 2 份、删除旧副本与失败目录、不触碰无关同级包。

### BUG-088：`/v3/*` 静态路由漏传 `dashboardDistDir`、缺 `HEAD` 与同步阻塞读盘（P2 · Fixed）
- **根因**：`server.ts` `/v3/*` 分支漏传 `this.dashboardDistDir` 且未处理 `HEAD`；`static-assets.ts` 对哈希构建产物每次同步 `readFileSync`。
- **修复**：`/v3`、`/v3/*`、`/favicon.svg` 补齐 `HEAD` 与 `this.dashboardDistDir` 透传；`static-assets.ts` 为哈希 `assets/*` 增加按 `mtimeMs+size` 校验的有界内存缓存（上限 64 条）并输出 `Content-Length`、`HEAD` 空体返回。
- **验证**：`tests/unit/review-v014-p46-hardening.test.ts` 验证自定义 `explicitDistDir` 下 `/v3/index.html` 的 `HEAD` 响应与空体。

### BUG-089：`user-skill-store.ts` 符号链接检查边界与 `POST /api/agents` `permission_profile: null` 兼容（P2 · Fixed）
- **根因**：`user-skill-store.ts` 未检查根目录及目标 `SKILL.md` 非符号链接；`POST /api/agents` 未像 `PUT` 一样将 `permission_profile: null | ''` 归一为省略。
- **修复**：`user-skill-store.ts` 新增 `assertNotSymlinkIfPresent` 覆盖根目录、域目录、技能目录与 `SKILL.md`；`agents.ts` `POST /api/agents` 对 `null`/`''` 做一致归一。
- **验证**：`tests/unit/review-v014-p46-hardening.test.ts` 验证符号链接 `SKILL.md` 在写入与删除时均被拒绝且目标文件原样无损。

### BUG-090：Dashboard v3 单包体积超限、`OpsAutonomyPanel` 静默吞错与死分支（P2 · Fixed）
- **根因**：6 大工作台同步打入单一 `745.57 kB` JS bundle 触发 Vite `>500 kB` 告警；`OpsAutonomyPanel.toggleSchedule` 失败空 `catch {}` 无反馈；`markdown-ast.ts:76` 存在恒真三元死分支。
- **修复**：`App.tsx` 使用 `preact/compat` `lazy` + `Suspense` 按需懒加载 5 个非首屏工作台，首屏主包由 **`745.57 kB`（gzip `203.24 kB`）降至 `232.91 kB`（gzip `74.09 kB`，-68.8%）** 且零 Vite 体积告警；`OpsAutonomyPanel.toggleSchedule` 失败改为写入错误提示；清理 `markdown-ast.ts` 死分支。
- **验证**：`npm run build:web` 零分包告警、`tests/unit/review-v014-p46-hardening.test.ts` 锁定回归。

### BUG-091：`html-artifact-verifier.ts` 无网络出站拦截（SSRF）、Linux `AF_UNIX` 崩盘与 CDP 稳定性缺陷（P0 · Fixed）
- **根因**：无头 Chrome 打开不可信模型生成 HTML 时未拦截页面 `http/https/ws/wss` 出站请求，可访问本地 `8787`/`8790` 或云元数据；`TMPDIR` 为深路径时 Chrome `SingletonSocket` 超过 Linux 108B `sun_path` 上限直接 `SIGABRT`；CDP `connectCdp` 缺 `close`/`error` 清理致断连后挂起 15s，`/json/list` 仅查一次无重试，Linux 漏扫 `~/.cache/ms-playwright` Chromium。
- **修复**：启用 CDP `Fetch.enable` 对 `http://*`、`https://*`、`ws://*`、`wss://*` 一律 `Fetch.failRequest('BlockedByClient')` 并记录 `blockedRequests`；深路径 `TMPDIR` 自动回落 `/tmp` 并加 `--disable-dev-shm-usage`；`connectCdp` 在 `close`/`error` 立即拒绝所有在途请求；`/json/list` 增加 5s 重试轮询；Linux 补齐 Playwright Chromium 缓存自动发现。
- **验证**：`tests/unit/review-v014-p51-hardening.test.ts` 真实本地 HTTP 探针确认 0 命中且 `blockedRequests >= 1`；`html-artifact-verifier.test.ts` 实机 Chrome 2/2 通过。

### BUG-092：`project-verification.ts` 悬空符号链接逃逸校验（P1 · Fixed）
- **根因**：`resolveVerificationFilePath` 仅对 `fs.existsSync` 返回 `true` 的路径做 `realpathSync`，悬空符号链接（`.kdk` 或 `.kdk/verification.yaml` 指向项目外不存在目标）被放行导致 `saveProjectVerificationSpec` 越界创建文件。
- **修复**：新增 `assertNotSymlinkIfPresent` 使用 `fs.lstatSync` 在读写前无条件拒绝 `.kdk` 与 `verification.yaml` 为符号链接（含悬空链接）。
- **验证**：`tests/unit/review-v014-p51-hardening.test.ts` 验证悬空文件与悬空 `.kdk` 目录链接均抛错且项目外目标未被创建。

### BUG-093：联邦目录租户扇出越权、产物 `HEAD`/路径边界与快照文件无上限（P1 · Fixed）
- **根因**：`GET /api/federation/agent-directory` 允许非平台租户通过 `?refresh=1` 强制全网节点 RPC 扇出；`/api/agent-chat/threads/:id/artifact-file` 仅匹配 `GET`（与 `isTenantScopedApiPath` 允许 `HEAD` 不一致）且未拒 `\`/`\0`；`snapshotTargetVersion` 直接 `readFileSync` 未校验常规文件与大小上限。
- **修复**：`forceRefresh` 仅在 `apiPrincipal?.platformWide !== false` 时生效；`artifact-file` 支持 `HEAD` 返回零字节响应体 + `Content-Length` 并拦截 `\`/`\0`；`snapshotTargetVersion` 校验 `st.isFile()` 与 `MAX_ARTIFACT_SNAPSHOT_BYTES`（25 MiB）。
- **验证**：`tests/unit/review-v014-p51-hardening.test.ts` 逐项验证租户忽略 `forceRefresh`、`HEAD` 200 空体、反斜杠 400、目录与超 25 MiB 文件被拒。

### BUG-094：联邦本地 Agent 目录丢失显式模型后端 `isLocal` 与死字段残留（P1 · Fixed）
- **根因**：`dispatcher.ts` `getLocalFederationAgentDirectory` 在 `agent.model_backend` 非空时置 `capName = undefined`，导致未查询 `this.backends.get(agent.model_backend)` 使 `isLocal` 恒为 `null`；同时残留未使用的 `localAgentDirMemo`。
- **修复**：通过 `const backendName = agent.model_backend || binding?.backend` 统一解析后端并移除死字段。
- **验证**：`tests/unit/review-v014-p51-hardening.test.ts` 回归锁定。

### BUG-095：Web Dashboard 首屏入口包因同步导入重弹窗回涨至 `329.60 kB`（P2 · Fixed）
- **根因**：`App.tsx` 同步静态导入 `TaskDetailModal`、`WorkflowRunDetailModal`、`ArenaRunDetailModal`，`GroupChatBar.tsx` 同步导入 `GroupMembersModal`，使首屏入口包相对 `BUG-090` 回涨 41.5%。
- **修复**：全部 4 个重弹窗改为 `preact/compat` `lazy()` + `<Suspense fallback={null}>` 按需懒加载，入口包由 **`329.60 kB`（gzip `104.28 kB`）降至 `275.63 kB`（gzip `88.62 kB`，-16.4% / -53.97 kB）**。
- **验证**：`npm run build:web` 实测分包体积与 `tests/unit/review-v014-p51-hardening.test.ts` 断言通过。

### BUG-096：Dashboard 三个工作台面板的异步状态竞态与过期错误滞留（P2 · Fixed）
- **根因**：`ProjectVerificationSection` 切换 `projectId` 无序号守卫；`ScheduleTaskOutputPanel` 在 `runId` 变化时未重置旧 `error`/`task`/`activeArtifact`，前一次错误会永久遮挡新任务输出，且连点不同产物存在竞态；`WorkflowsWorkbench.loadVersions` 无序号守卫且部分操作提示硬编码中文。
- **修复**：为三处异步拉取补齐单调请求序号守卫，`ScheduleTaskOutputPanel` 在 `runId` 变化时完整重置状态，`WorkflowsWorkbench` 补齐中英双语提示。
- **验证**：`npm run typecheck:web` + `tests/unit/review-v014-p51-hardening.test.ts` 通过。

### BUG-097：`ArenaRunDetailModal` 与 `GroupMembersModal` 弹窗错误展示与交互一致性缺陷（P2 · Fixed）
- **根因**：`ArenaRunDetailModal` 缺 `runId` 竞态守卫、未接入 `ModalDialog` 顶部固定 `error` 槽、删除使用内联确认卡片而非统一 `confirmAction`，且存在未使用导入 `showToast`；`GroupMembersModal` 错误条位于滚动区内导致底部操作时不可见，另存含跨节点成员的模板时未提示节点绑定不进入模板。
- **修复**：两弹窗统一接入 `ModalDialog` `error={error}` 固定错误槽；`ArenaRunDetailModal` 补齐 `reqSeqRef`、统一使用 `confirmAction` 与 `showToast` 反馈；`GroupMembersModal` 另存含跨节点成员的模板时在通知中明确说明范围。
- **验证**：`tests/unit/team-chat-navigation-model.test.ts`、`tests/unit/review-v014-p51-hardening.test.ts` 通过。

### BUG-098：测试运行器与 `subagent-proposal-contract-inheritance` 漏隔离 `nodes.yaml` 致向生产节点误派发（P1 · Fixed）
- **根因**：`scripts/run-tests.mjs` 的 `createFileEnv` 隔离了 roles/skills/mcp/agents/backends 但遗漏 `KESTRELDOCK_NODES_FILE`，`subagent-proposal-contract-inheritance.test.ts` 也未覆盖 `config.paths.nodesFile`，导致在配置了线上集群的 Hub 宿主机跑测试时会加载 `~/.kestreldock/nodes.yaml` 并向真实远端节点（`mac-m5`）派发测试任务。
- **修复**：`createFileEnv` 增加 `KESTRELDOCK_NODES_FILE: path.join(root, 'nodes.yaml')` 并纳入 `scripts/run-tests.test.mjs` `ISOLATED_KEYS`；`subagent-proposal-contract-inheritance.test.ts` 显式覆盖 `nodesFile`。
- **验证**：`npm run test:runner` 16/16 通过，`subagent-proposal-contract-inheritance.test.js` 在 Hub 宿主机 1.2s 内全绿（3/3 pass）且零外网派发。

### BUG-099：P55.1 Golden Eval Suites 缺少多租户隔离导致跨租户读写覆盖（P0 · Fixed）
- **根因**：`auth.ts` 将 `/api/evals/suites`、`/api/evals/suites/:suiteId/capture-thread` 和 `/api/evals/compare` 放行给租户密钥，但 `p55-eval-distill.ts` 将所有 Suite 扁平存在 `<userDataDir>/evals/<suiteId>.json` 中，未按 `tenantId` 隔离。
- **修复**：`GoldenEvalStore` 支持 `tenantScope` 参数并按目录隔离（平台级 `evals/*.json`，租户级 `evals/tenants/<safeSegment>/*.json`，非常规租户名做 SHA-256 哈希防路径穿越），`p55-eval-distill.ts` 强制透传 `tenantId`。
- **验证**：`tests/unit/review-v014-p55-hardening.test.ts` 验证平台与多租户之间读写完全隔离且恶意租户名不可穿越目录。

### BUG-100：P55.2 对话提炼工作流草稿多处违反 `WorkflowDefinition` 校验规则且前端吞错（P1 · Fixed）
- **根因**：`distillThreadToWorkflowDraft` 同时输出 `agentId` 与 `roleId`（违反三选一选择器）、输出空 `qualityGateValidatorIds: []` 与未定义策略字段 `requireNonEmpty`、`sanitizeWorkflowId` 允许数字开头及超 64 字符、未对重复节点 ID 和环路依赖去重；此外 `p55-eval-distill.ts` 重复提炼同线程会因 `0.1.0` 已存在失败且 `App.tsx` 仍弹绿色成功 Toast。
- **修复**：`agent-workflow-distiller.ts` 严格输出 `agentId` XOR `roleId`、合法非空 `qualityGateValidatorIds` 与真实 `qualityGatePolicy`、`workflowId` 严格满足 `/^[a-z][a-z0-9._:-]{0,63}$/`，并对节点 ID 去重与依赖破环；`p55-eval-distill.ts` 未指定版本时自动递增 patch 版本号（`0.1.0`→`0.1.1`）；`App.tsx` 保存失败时弹错误 Toast 展示真实原因。
- **验证**：`tests/unit/review-v014-p55-hardening.test.ts` 直接调用 `ProWorkflowPlatformEngine.validateDefinition` 实测校验 `ok === true` 且 `issues.length === 0`。

### BUG-101：P54.2 `callRemoteMcpTool` 远端错误触发质量熔断器双倍计数（P1 · Fixed）
- **根因**：`node-federation.ts` 在 `raw.isError` 无 `errObj.code` 分支先调用 `qualityLedger.recordOutcome(nodeId, false)`，随即抛出 `Error` 落入 `catch` 又调用第二次 `recordOutcome(nodeId, false)`，导致 2 次失败即提前触发 3 次熔断。
- **修复**：移除 `if (raw.isError)` 内的重复计数，统一由 `catch` 单次记账。
- **验证**：`tests/unit/review-v014-p55-hardening.test.ts` 回归锁定。

### BUG-102：P52.1 `extractWorkspaceCitations` 对含裸 `%` 的 `file://` URL 抛未捕获 `URIError`（P1 · Fixed）
- **根因**：`deliverable-verifiers.ts` 未对 `decodeURIComponent` 做 `try/catch`，当模型回复中含 `file:///tmp/progress_100%.html` 时会抛出 `URIError` 打崩整轮群聊汇总。
- **修复**：对 `decodeURIComponent` 包裹容错回落原串。
- **验证**：`tests/unit/review-v014-p55-hardening.test.ts` 验证裸 `%` URL 正常校验不抛异常。

### BUG-103：P54.1 联邦 SSE 接口缺 URL 解码保护、最大存活上限与保活心跳（P1 · Fixed）
- **根因**：`remote-server.ts` `/federation/tasks/:runId/stream` 直接 `decodeURIComponent` 遇畸形 `%` 抛 500，且 400ms 轮询无最大存活时长与 `: ping\n\n` 心跳，经反向代理易断流或半开连接持续轮询 SQLite。
- **修复**：`decodeURIComponent` 异常返回 400 `invalid_run_id`；增加 `max_seconds`（默认/上限 1800s）超时关闭事件与 15s 空闲 `: ping\n\n` 心跳帧。
- **验证**：`tests/unit/review-v014-p55-hardening.test.ts` 实测畸形路径返回 400。

### BUG-104：P53.4 SQLite FTS5 过期清理/LRU 淘汰残留孤立行与旧库未回填（P2 · Fixed）
- **根因**：`pruneExpiredAgentMemory` 与 `putAgentMemoryEntry` LRU 淘汰只删主表未同步删 `agent_memory_fts`；旧库升级建 FTS5 表后存量记忆未回填导致被新记录掩盖漏检。
- **修复**：过期清理与 LRU 淘汰先查待删键并同步删除 `agent_memory_fts`；新增幂等 `ensureMemoryFtsBackfilled()` 在首次 FTS5 检索前自动回填缺失行。
- **验证**：`tests/unit/review-v014-p55-hardening.test.ts` 实测过期后 FTS5 残留 0 行、存量直插行自动回填可检索。

### BUG-105：P55.3 `computeReworkCostLedger` 多轮群聊 Token 取 `max` 而非累加（P2 · Fixed）
- **根因**：对无 `taskTokensByRunId` 覆盖的多轮 `turnBudget`，原逻辑 `if (tbTokens > totalTokens) totalTokens = tbTokens` 仅取单轮最大值导致低估总消耗、虚高返工浪费率。
- **修复**：分别累计 `runTokensSum` 与跨轮次 `turnBudgetTokensSum`，最终取两者最大值。
- **验证**：`tests/unit/review-v014-p55-hardening.test.ts` 验证双轮 12,000 + 8,000 准确统计为 20,000。

### BUG-106：P53.3 `steerTurn` 气泡 `targetId` 写错且 `all_discuss` 返工/总结漏注纠偏（P2 · Fixed）
- **根因**：`steerTurn` 写入系统气泡 `targetId` 填了 `cur.threadId` 而非团队 `teamId`；`group-artifact-flow.ts` 在 `verifyAndReworkTargetIfNeeded` 与 `runDirectDeliverWithSpec` 汇总阶段未注入 `ctx.getSteeringBlock()`。
- **修复**：`GroupChatOrchestrator` 按轮次跟踪 `targetIdByTurn` 写入正确 `teamId`；补齐 `group-artifact-flow.ts` 返工与汇总阶段的纠偏块注入。
- **验证**：`tests/unit/review-v014-p55-hardening.test.ts` 验证纠偏气泡 `targetId` 精确等于 `teamId`。

### BUG-107：P54.3 远端自动故障转移不支持回退到 `local` 节点（P2 · Fixed）
- **根因**：`dispatchRemotePlannedItem` 在 `fallback.target === 'local'` 时直接重抛错误，导致「本地 + 1 台远端」双机部署中远端瞬断时无法回退本地执行。
- **修复**：在只读/幂等自动路由计划中附带 `localFallbackPlan`，当备选路由选中 `'local'` 时直接走 `executeLocalPlannedDispatch` 完成本地降级执行。
- **验证**：`tests/unit/review-v014-p55-hardening.test.ts` 回归锁定。

### BUG-108：P55.3 `TaskDetailModal` 前端 Trace Timeline 未按时间戳排序（P3 · Fixed）
- **根因**：`TaskDetailModal.tsx` 直接以 `allEvents` 数组顺序计算 `minTs`/`maxTs` 与条形偏移，未按 `tsMs` 升序排序。
- **修复**：增加 `.sort((a, b) => a.tsMs - b.tsMs)`。
- **验证**：`npm run typecheck:web` + `npm run build:web` 与单测源码断言通过。

### BUG-109：P54.1 `subscribeRemoteTaskStream` 仅按 `\n\n` 切分 SSE 帧（P3 · Fixed）
- **根因**：`node-federation.ts` 未兼容反向代理改写后的 `\r\n\r\n` 帧分隔符。
- **修复**：解码增量块时先将 `\r\n` 归一为 `\n` 再按 `\n\n` 切分。
- **验证**：`tests/unit/review-v014-p55-hardening.test.ts` 实测 CRLF SSE 流正常解析完成。

### BUG-110：`GatewayAuthStore` 粗粒度 `mtimeMs` 缓存致同毫秒改写 `gateway.yaml` 命中过期凭据（P2 · Fixed）
- **根因**：`remote-server.ts` 的 `GatewayAuthStore.statKey()` 仅用毫秒 `mtimeMs:ctimeMs:size` 判断缓存失效；在 Linux 4ms 粗粒度时钟滴答下，若同长度替换（如撤销/过期时间改写）发生在同一 tick 内，会命中旧内存缓存继续接受已过期/已吊销 Token。
- **修复**：改用 `fs.statSync(..., { bigint: true })`（`mtimeNs:ctimeNs:size:ino`）并增加 racy-stat 窗口守卫（`mtime` 距今 `< 100ms` 时强制回源重读磁盘，同时覆盖 `readDiskData` 与 `ensureInitialized`）。
- **验证**：`npm run typecheck && npm run build` + `remote-federation.test.js` 连续 5 轮复测全部 7/7 通过。

### BUG-111：`/review|approve|reject` 缺路由层纵深鉴权与联邦 `/tasks/:id(/events)` 不一致（P1 · Fixed）
- **根因**：`tasks-traces.ts` 的 `POST /api/tasks/:runId/review|approve|reject` 未调用 `auth.getAuthorizedTask` 做租户归属纵深检查；且 `GET /api/tasks/:runId` 与 `/events` 仅查询本地任务，与已支持联邦任务的 `/stream`、`/timeline` 不一致。
- **修复**：为三处变更端点补齐 `auth.getAuthorizedTask` 门禁（未授权返回 404）；为 `GET /api/tasks/:runId` 与 `/events` 补齐联邦任务解析与严格租户隔离（并透传 `auditContext`）。
- **验证**：`tests/unit/bug-hardening-111-119.test.ts`。

### BUG-112：Golden Eval `workspaceFixture` 与 Workflow `deliverable_deterministic_check` 绕过 `allowedWorkspaces` 白名单（P0 · Fixed）
- **根因**：`POST /api/evals/suites` 与 `/run` 未对 `evalCase.workspaceFixture` 调用 `assertWorkspaceAllowed`，且 `catch` 分支仍将未校验的 `workspaceFixture` 传给 `evaluateGoldenCase → runDeliverableVerification`（会读取/探测本地文件），在启用 `allowed_workspaces` 时构成磁盘探测越权；`workflow-coordinator.ts` 的 `deliverable_deterministic_check` 桥接同样未校验 `run.inputs.workspace`。
- **修复**：在 `p55-eval-distill.ts` 保存与运行两端强制 `assertWorkspaceAllowed` 校验（失败时 `workspaceDir: null`，绝不向验证器传入越权路径）；向 `WorkflowPlatformCoordinator` 注入有效 `allowedWorkspaces` 并在 `deliverable_deterministic_check` 中拦截越权 `workspace`。
- **验证**：`tests/unit/bug-hardening-111-119.test.ts`。

### BUG-113：Eval `suiteId` 异常 500 与 `/timeline` 租户主体边界收紧（P1 · Fixed）
- **根因**：`POST /api/evals/suites/:suiteId/run` 中 `evalStore.getSuite(suiteId)` 在 `try/catch` 外部调用，非法 ID 抛出 500；`/api/tasks/:runId/timeline` 未拦截 `apiPrincipal && !platformWide && !tenantId` 的空租户主体且漏透传 `auditContext` 至 `getTaskEvents`。
- **修复**：包裹 `getSuite` 返回 400 `invalid_eval_suite_id`；收紧 `/timeline` 租户主体判断并透传 `auditContext`；补齐 `HEAD` 支持。
- **验证**：`tests/unit/bug-hardening-111-119.test.ts`。

### BUG-114：联邦群聊返工（`rework`）与增量修改（`artifact_crud`）未回拉更新后的远端文件（P1 · Fixed）
- **根因**：`group-artifact-flow.ts` 仅在首次交付后调用 `pullRemoteTargetIntoWorkspaceIfNeeded`，当远端成员执行 `rework` 或交付后增量 CRUD 修改后，Hub 本地工作区仍保留返工前的旧文件，导致 `v2` 验收与版本快照始终使用旧副本。
- **修复**：在 `verifyAndReworkTargetIfNeeded` 的 `reworkRes` 完成后及 `artifact_crud` 增量修改分支中检测联邦 `taskRunId`，先回拉远端更新后的文件再执行复验与快照。
- **验证**：`tests/unit/bug-hardening-111-119.test.ts`。

### BUG-115：团队回归评测（`targetKind='team'`）硬编码 `tokensUsed: 0`（P1 · Fixed）
- **根因**：`p55-eval-distill.ts` 运行团队用例时未聚合 `outcome.memberResults[*].runId` 关联任务的 Token 指标，导致 `maxTokens` 断言失效与 A/B 成本对比失真。
- **修复**：遍历去重后的成员 `runId` 汇总本地及联邦任务 Token 指标写入 `tokensUsed`。
- **验证**：`tests/unit/bug-hardening-111-119.test.ts`。

### BUG-116：单聊工作流提炼丢失实际 Agent 绑定（P2 · Fixed）
- **根因**：`agent-workflow-distiller.ts` 的 `single_agent` 回退分支硬编码 `roleId: 'general/researcher'`，未保留线程中实际对话的 `targetId`（如 `ops-agent` 或自定义助手）。
- **修复**：提取并校验合法 `agentId` 写入提炼节点（保持 `agentId` 与 `roleId` 互斥），无合法 `agentId` 时再回退 `general/researcher`。
- **验证**：`tests/unit/bug-hardening-111-119.test.ts`（含 `ProWorkflowPlatformEngine.validateDefinition` 校验）。

### BUG-117：`NodeQualityLedger` 角色级熔断漏发事件与落盘临时文件清理（P2 · Fixed）
- **根因**：当同一节点其他角色穿插成功重置 `*` 连续失败计数时，某单一角色达到阈值熔断后不会触发 `onCircuitOpened`；`persistToDisk` 重命名失败时遗留 `.tmp.*` 文件。
- **修复**：若本次调用中 `*` 未触发熔断而角色桶新开启熔断，则补发角色级 `onCircuitOpened`（避免重复触发）；`persistToDisk` 失败路径清理临时文件。
- **验证**：`tests/unit/bug-hardening-111-119.test.ts`。

### BUG-118：Dashboard `GoldenEvalSection` 与 `MemoryPanel` 异步竞态与陈旧状态（P2 · Fixed）
- **根因**：`GoldenEvalSection` 快速切换套件无请求序号守卫、评测运行期间下拉框未禁用、套件清空不重置选中且吞掉 `loadRuns` 错误；`MemoryPanel` 删除条目未同步更新 `searchHits`，且服务端按当前 `kindFilter` 检索导致切换类型 Tab 时命中丢失。
- **修复**：引入单调递增 `runsReqIdRef` 守卫、运行期禁用 `<select>`、显式展示 `loadRuns` 错误并重置空选中；`MemoryPanel` 改为检索全类型由前端按 `kindFilter` 过滤并在删除时同步清理 `searchHits`。
- **验证**：`npm run typecheck && npm run build`。

### BUG-119：`proposeAgentRuleMemory` 重复规则刷屏与覆盖已确认规则风险（P2 · Fixed）
- **根因**：群聊中途纠偏与记忆沉淀多次提议相同规则时，省略 `entryKey` 每次生成随机键造成大量重复 `proposed` 规则。
- **修复**：缺省 `entryKey` 改为基于归一化文本 SHA-256 的确定性键 `rule:h_<hash12>` 实现幂等去重，且若同键规则已为 `active` 状态则绝不降级回 `proposed`。
- **验证**：`tests/unit/bug-hardening-111-119.test.ts`。

### BUG-120：`AgentScheduler.emitEvent` 平台事件跨租户广播越权与信息泄漏（P0 · Fixed）
- **根因**：`ScheduleRepository.listSchedules` 不支持区分 `tenantId === null`（平台级）与 `undefined`（全量）；当平台工作流结束或节点熔断触发 `emitEvent(type, payload, undefined)` 时，会查询并触发所有租户的事件调度，将平台 `runId`/`workflowId`/`nodeId` 注入租户调度上下文。
- **修复**：`listSchedules` 支持 `tenantId: null`（`WHERE tenant_id IS NULL`）；`emitEvent` 默认与平台调用强制收口到 `tenantId ?? null`，仅匹配对应租户或平台自有调度。
- **验证**：`tests/unit/bug-hardening-120-125.test.ts`。

### BUG-121：`subscribeRemoteTaskStream` 无界 SSE 缓冲 DoS、跨分片 CRLF 失配与 EOF 残帧丢失（P1 · Fixed）
- **根因**：`node-federation.ts` 读取远端 SSE 流时未对 `buffer` 设上限；先 `replace(/\r\n/g, '\n')` 再拼接 `buffer` 导致 `\r` 与 `\n` 跨 TCP 分片时无法识别分隔符；流结束时丢弃 `decoder.decode()` 残帧。
- **修复**：强制 2 MiB 缓冲上限超限立即取消流并报错；拼接后统一归一 `\r\n`；EOF 冲刷解析末帧；透传与 `timeoutMs` 对齐的 `max_seconds` 并在异常路径取消 `reader`。
- **验证**：`tests/unit/bug-hardening-120-125.test.ts`。

### BUG-122：`/federation/task-file` 同步整块读阻塞与 `/federation/tasks/:runId/stream` 终态截断/缺背压（P1 · Fixed）
- **根因**：`remote-server.ts` `/federation/task-file` 用 `fs.readFileSync` 同步读入最高 50 MiB 文件阻塞事件循环；`/federation/tasks/:runId/stream` 对已终态任务仅拉取前 200 条事件即发 `done` 关闭，且轮询推送未检 `res.writableLength` 背压。
- **修复**：`/federation/task-file` 改用 `pipeline(fs.createReadStream(...), res)` 流式传输；peer SSE 补齐 2 MiB/16 MiB 软硬背压守卫并在终态关闭前分批排空历史事件（上限 5,000 条）。
- **验证**：`tests/unit/bug-hardening-120-125.test.ts`。

### BUG-123：`node-federation.ts` 联邦 `fetch` 漏配 `redirect: 'manual'` 致 SSRF 与凭据泄漏（P0 · Fixed）
- **根因**：`openRemoteArtifactStream`、`restartNode`、`probeNode` 携带认证头发起 `fetch` 时未设置 `redirect: 'manual'`，恶意或异常节点可通过 302 重定向诱导 SSRF 或泄漏凭据；`probeNode` 错误分支 `res.text()` 无大小上限。
- **修复**：三处全部强制 `redirect: 'manual'`，且 `probeNode` 改用 `readBoundedResponseText(res, 16 * 1024)`。
- **验证**：`tests/unit/bug-hardening-120-125.test.ts`。

### BUG-124：P54.3 自动故障转移仅单跳即放弃（P1 · Fixed）
- **根因**：`task-execution-engine.ts` `dispatchRemotePlannedItem` 在主节点失败后仅尝试 1 个备选节点，当集群同时有 2 个不可用节点时无法继续切到第 3 个健康节点或本地节点。
- **修复**：改为最多 2 跳的累积 `excludedNodes` 故障转移循环（策略错误立即终止，不静默转移；支持回落 `local`）。
- **验证**：`tests/unit/bug-hardening-120-125.test.ts`。

### BUG-125：`AgentScheduler.emitEvent` 单个异常调度阻断同事件其余调度（P2 · Fixed）
- **根因**：`emitEvent` 循环 `await this.executeSchedule(...)` 未包裹异常隔离，首个监听者抛错会中止后续监听同一事件的调度。
- **修复**：为每个监听调度增加独立 `try/catch` 故障隔离。
- **验证**：`tests/unit/bug-hardening-120-125.test.ts`。

### BUG-126：`POST /api/sessions` 与 `PATCH /api/sessions/:id` 跨租户绑定他人项目（P0 · Fixed）
- **根因**：`gateway-projects-sessions.ts` 创建和更新会话时未校验 `project_id` 是否属于当前租户。
- **修复**：非平台租户传入非空 `project_id` 时强制调用 `projectManager.getProject(projectId, { tenantId })` 鉴权，不存在或越权返回 404 `project_not_found`。
- **验证**：`tests/unit/bug-hardening-126-130.test.ts`。

### BUG-127：`POST /api/projects`（`action='add'`）在白名单校验前探测宿主机目录（P1 · Fixed）
- **根因**：`gateway-projects-sessions.ts` 先执行 `fs.existsSync(expandedLocalPath) && fs.statSync(expandedLocalPath).isDirectory()` 决定走 `attach` 还是 `create`，再进入下游校验，构成白名单外目录存在性 Oracle。
- **修复**：在任何 `fs.existsSync`/`statSync` 探测前先执行 `assertWorkspaceAllowed(expandedLocalPath, allowed)`。
- **验证**：`tests/unit/bug-hardening-126-130.test.ts`。

### BUG-128：`reconcilePendingChatMessages` 跨租户触发与脏 `resultJson` 异常中止（P1 · Fixed）
- **根因**：`GET /api/agent-chat/threads/:id` 无条件调用 `reconcilePendingChatMessages(threadId)` 未限定 `tenantId`，且 `JSON.parse(local.resultJson)` 无异常捕获。
- **修复**：为 `reconcilePendingChatMessages(threadId, tenantId)` 增加租户过滤并透传调用方 `tenantId`，安全包裹 `JSON.parse`。
- **验证**：`tests/unit/bug-hardening-126-130.test.ts`。

### BUG-129：`/api/tasks/:runId/artifacts/:name/download` 符号链接逃逸、缺大小/安全头与三处同步 50MB 阻塞读（P0 · Fixed）
- **根因**：`tasks-traces.ts` 本地产物下载仅用 `path.resolve` + `fs.existsSync`，放行指向运行目录外的符号链接且缺 `isFile()`、50 MiB 上限与 `nosniff`/`sandbox` 响应头；且 `/artifacts/:name/download`、`/workspace-file/download` 与 `teams.ts` `/artifact-file` 均使用同步 `fs.readFileSync` 阻塞事件循环。
- **修复**：补齐 `lstatSync` 拒符号链接、`realpathSync` 边界核验、`isFile()`、50 MiB 上限及安全头，三处下载端点统一改为 `pipeline(fs.createReadStream(...), res)` 流式传输。
- **验证**：`tests/unit/bug-hardening-126-130.test.ts`。

### BUG-130：`ArtifactStore.readArtifactChunk` 符号链接逃逸（P0 · Fixed）
- **根因**：`artifact-store.ts` `readArtifactChunk`（供 MCP `get_artifact` 及 `/api/tasks/:id/artifacts/:name` 调用）仅做词法 `startsWith` 校验后即调用跟随符号链接的 `fsp.stat`/`fsp.readFile`/`fsp.open`，运行目录内符号链接可越界读取宿主机任意文件。
- **修复**：严格拒绝含路径分隔符/NUL/`..` 的名称，执行 `fsp.lstat` 拒绝符号链接与非普通文件，并校验 `fsp.realpath` 严格位于目标目录内。
- **验证**：`tests/unit/bug-hardening-126-130.test.ts`。

### BUG-131：只读 MCP 网关 `/mcp/ro` 13 个变更工具漏拦（P0 · Fixed）
- **根因**：`mcp-server.ts` 仅对部分工作流/项目/运维工具检查 `options.readOnly`，遗漏了 Agent 注册表 6 个变更工具、Agent Workflow 3 个变更工具、`manage_schedule`（除 `runs`）、`trigger_schedule`、`put_agent_memory` 及 `cancel_task`。
- **修复**：为上述全部 13 个工具补齐 `if (options.readOnly) return errorResult('readonly_endpoint_violation', ...)` 拦截。
- **验证**：`tests/unit/bug-hardening-131-134.test.ts`。

### BUG-132：MCP 跨租户工作流目录事件泄漏、`list_tasks` 租户分页饿死与下载校验漏上下文（P0 · Fixed）
- **根因**：`manage_workflow_version(list_versions)` 在租户无版本时仍返回 `getWorkflowCatalogEvents`；`list_tasks` 未将 `tenantId` 下推至 SQLite 查询导致他租户大量任务挤空当前租户 `LIMIT` 页；`create_artifact_download_link` 校验阶段漏传 `auditContext`/`tenantId`。
- **修复**：无权版本直接返回 `not_found` 不查目录事件；`list_tasks` 下推 `tenantId` 至 `dispatcher.listTasks`；下载链接校验透传 `auditContext` 与 `tenantId`。
- **验证**：`tests/unit/bug-hardening-131-134.test.ts`。

### BUG-133：`CustomToolRegistry` `manifest.entry` 路径穿越、符号链接逃逸与非原子覆写（P0 · Fixed）
- **根因**：`custom-tools.ts` 直接 `path.join(dir, raw.entry)` 读/执行脚本未校验文件名及符号链接；`createTool` 更新已有工具时先覆盖原脚本再跑语法检查，语法报错会直接破坏原可用工具。
- **修复**：新增 `resolveSafeToolScriptPath` 严格限制裸文件名、`lstatSync` 拒绝符号链接与 `realpathSync` 目录边界；`createTool` 改为先落临时文件语法校验通过后再原子 `rename`。
- **验证**：`tests/unit/bug-hardening-131-134.test.ts`。

### BUG-134：MCP `validate_workflow` 漏传租户且 `get_agent_memory` 不支持 `kind='rule'`（P1 · Fixed）
- **根因**：`mcp-server.ts` 的 `validate_workflow` 未传入 `tenantId`；`get_agent_memory` 类型白名单遗漏 P53.4 新增的 `rule`。
- **修复**：透传 `tenantId` 至 `validateWorkflowDefinition` 并在 `get_agent_memory` 放行 `kind='rule'`。
- **验证**：`tests/unit/bug-hardening-131-134.test.ts`。

### BUG-135：OOXML `readZipEntries` 伪造头 ZIP 炸弹绕过与 `extractOfficeFile` 无界读盘（P0 · Fixed）
- **根因**：`office-ooxml.ts` `readZipEntries` 仅用不可信的 ZIP 中央目录头 `uncompressedSize` 累加总字节数，攻击者将 500 个条目头伪造为 `1` 字节即可绕过 50 MiB 总上限并实际解压至 10 GB；`extractOfficeFile` 在 `fsp.readFile` 前缺少输入文件大小上限。
- **修复**：改为按剩余总预算约束每次 `zlib.inflateRawSync({ maxOutputLength })` 与存储条目，并按实际解压字节 `data.byteLength` 累加；`extractOfficeFile` 强制 50 MiB 输入上限；`runOfficeReadTool` 限制 `max_rows_per_sheet` 为 `1..5000`。
- **验证**：`tests/unit/bug-hardening-135-137.test.ts`。

### BUG-136：`workspace-tools` `rg` 泄漏宿主环境、无界 `read`/`edit` 与无深度限制遍历（P1 · Fixed）
- **根因**：`runGrepTool` 未传清洗环境导致 `rg` 继承完整 `process.env`；`runReadTool`/`runEditTool` 缺少文件大小上限；`runFindTool`/`runGrepFallbackJs` 无遍历深度上限且不跳过符号链接。
- **修复**：`rg` 传入 `buildSafeSubprocessEnv()`；`read`/`edit` 强制 10 MiB 文本文件上限；目录遍历加 `MAX_WALK_DEPTH = 16`、跳过符号链接并保护正则编译异常。
- **验证**：`tests/unit/bug-hardening-135-137.test.ts`。

### BUG-137：`ProjectManager` `deleteProject` 删盘与 `mirrorCompletedTaskToProject` 符号链接逃逸（P0 · Fixed）
- **根因**：`deleteProject(deleteFiles)` 仅做词法 `startsWith` 判断；`mirrorCompletedTaskToProject` 直接复制 `<runDir>/<relativePath>` 至 `<project>/outputs/` 未校验源和目标的 `lstat`/`realpath`，运行目录内符号链接可把宿主机文件外泄进项目输出目录。
- **修复**：`deleteProject` 通过 `lstatSync` + `realpathSync` 确认非符号链接目录严格位于 `projectsDir` 内再递归删除；`mirrorCompletedTaskToProject` 对 `project.root_path`、`outputsDir`、`convDayDir`、源产物与目标路径全面执行符号链接拒绝与 `realpathSync` 边界校验。
- **验证**：`tests/unit/bug-hardening-135-137.test.ts`。

### BUG-138：租户 MCP 可调用 `run_node_shell` / `list_nodes`（P0 · Fixed）
- **发现位置**：`dispatcher/core/mcp/context.ts:47-56`，`dispatcher/core/mcp-server.ts:73-85`，`dispatcher/core/mcp/handlers/core-tasks.ts:95-103,200-219`，`dispatcher/web/auth.ts`（REST `GET /api/nodes` 对租户关闭）
- **现象与复现**：以 `auditContext.tenantId='tenant_a'` 创建 MCP Server 后，`tools/list` 含 `run_node_shell` 与 `list_nodes`，不含 `bootstrap_vps_node`。租户调用 `run_node_shell({ target_node:'tokyo-vps', command:'id', channel:'agent' })` 返回成功并派发 `general/tool_runner` + `shell_exec`。`channel:'ssh'` 会使用 Hub 持有的 `ops_ssh` 私钥。
- **根因**：`PLATFORM_OPERATIONS_ONLY_TOOLS` 已把装机与运维遥测标为平台专属，但 P58 新增的舰队 Shell / 节点列表未加入该集合。租户 REST 看不到 `/api/nodes`，MCP 却能列节点并执行远程 Shell。租户 `dispatch_task` 到计算节点是既有联邦能力；本条针对的是 Hub 运维 Shell 与 `ops_ssh` 通道未按同一平台边界收口。
- **修复方案**：将 `run_node_shell`（以及若节点清单仅服务平台运维，则 `list_nodes`）纳入平台专属工具；租户调用返回 `platform_operator_required`。补租户 `tools/list` 与 `tools/call` 回归。
- **验证证据**：2027-01-01 对 `dist/` 实测：租户可见 `run_node_shell`/`list_nodes`，`bootstrap_vps_node` 被隐藏；租户 `run_node_shell` `isError=false` 且 `dispatchTask` 收到 `target_node=tokyo-vps`、`tool=shell_exec`。现有单测只覆盖租户拦截 `bootstrap_vps_node`。

### BUG-139：只读 inspect 黑名单可被解释器写文件绕过（P1 · Fixed）
- **发现位置**：`dispatcher/core/node-ops-shell.ts:96-129`
- **现象与复现**：`assertReadOnlyInspectCommand('python3 -c "open(\\'/tmp/kdk-inspect-bypass\\',\\'w\\').write(\\'x\\')"')` 与 `node -e "require('fs').writeFileSync(...)"` 均放行；同路径下 `touch /tmp/...` 被 `readonly_inspect_violation` 拦截。`ops.host-change` 的 inspect/verify 走 `requireReadOnlyCommand`，因此审批前探查与审批后校验都可落盘。
- **根因**：只读守卫是命令名/重定向黑名单，未限制解释器 `-c`/`-e` 以及其它可写文件的通用执行器。文档与工作流描述均要求 inspect/verify 只读、禁止写操作。
- **修复方案**：inspect/verify 改为允许列表（只读诊断命令），或至少拦截解释器内联脚本、`dd`/`install` 等写路径；补 `python3 -c` / `node -e` 回归。
- **验证证据**：2027-01-01 对 `dist/dispatcher/core/node-ops-shell.js` 实测上述三条命令，前两条 `INSPECT_ALLOWED`，`touch` 被拦截。现有单测只覆盖重定向、`systemctl restart`、`sed -i`。

### BUG-140：`allow_remote_shell=false` 拦不住只读 inspect SSH（P1 · Fixed）
- **发现位置**：`dispatcher/core/node-ops-shell.ts:289-299`，对照 `dispatcher/core/dispatcher/execution/dispatch-planner.ts:103-109`
- **现象与复现**：节点 `allow_remote_shell=false` 且 `ops_ssh.enabled=true` 时，普通 `run_node_shell`/`dispatch_task` `shell_exec id` 返回 `remote_shell_disabled`；同一节点 `executeNodeOpsShell({ channel:'ssh', command:'id', requireReadOnlyCommand:true })` 仍发起 SSH 并成功。`readonly_only` 节点同样跳过这两项检查。
- **根因**：`requireReadOnlyCommand` 分支整段跳过 `readonly_only` 与 `allow_remote_shell`。用户文档写明这两个开关用于关闭远程 Shell；`list_nodes` 在 `allow_remote_shell=false` 时把 `ops_ssh_enabled` 报成 `false`，但 inspect SSH 仍读取配置里的 `ops_ssh.enabled`。代码里的跳过是显式分支，与对外契约和 `dispatch_task` 行为不一致，按缺陷立案。
- **修复方案**：inspect/verify 仍遵守 `allow_remote_shell`/`readonly_only`；若产品要保留“只读探查例外”，必须改文档、`list_nodes` 与测试，并禁止在 `ops_ssh_enabled=false` 时走 SSH。
- **验证证据**：2027-01-01 实测 `INSPECT_SSH_BYPASS succeeded ssh`，同节点变更型 SSH 返回 `remote_shell_disabled`。现有单测覆盖变更型 `run_node_shell` 与 `dispatch_task` 拦截，未覆盖 inspect 例外。

### BUG-141：P15 工作流取消停不掉进行中的阶段任务（P1 · Fixed）
- **发现位置**：`dispatcher/core/workflow-coordinator.ts:897-933,1194-1200`，`dispatcher/core/workflow/stage-executors.ts:76-80,452-491,530-549`
- **现象与复现**：启动含 `agent`/`worker_tool`/`subworkflow` 的平台工作流，在阶段仍执行时调用 `cancelWorkflowRun`。运行记录变为 `cancelled`，但已派发的子任务或子工作流继续执行。Agent Workflow 取消曾由 `BUG-063` 修过，P15 路径仍弱。
- **根因**：`executeSingleStage` 只在内存把阶段标为 `running`；`taskRunId` 在阶段返回后才写入，`childWorkflowRunId` 在 `waitForWorkflowRun` 结束后才写入。取消循环只对已持久化且 `status==='running'` 的 ID 调用 `cancelTask` / 递归取消。批次 `Promise.all` 结束后若发现已取消会直接 `return`，不会补取消仍在跑的子执行。
- **修复方案**：阶段一开始就把 `running` 与子 `taskRunId`/`childWorkflowRunId` 落库；取消时扫描内存中的活跃阶段；取消后的迟到完成不得把运行写回非取消终态。
- **验证证据**：静态路径核对：取消读取的是持久化 `run.stages`；子工作流要等 child 结束后才写 `childWorkflowRunId`。Dashboard 取消入口为 `DELETE/POST` 工作流运行取消 API。

### BUG-142：`ops.host-change` 审批范围锁与 `input_overrides` 不一致（P1 · Fixed）
- **发现位置**：`dispatcher/core/ops-tool-runtime.ts:574-579`，`dispatcher/core/ops-host-adapter.ts:571-585`，`dispatcher/core/workflow/approval-artifact-service.ts:160-196,263-269,337-341`，`dispatcher/config/ops-workflows-definitions.ts:1221-1255`
- **现象与复现**：审批上下文冻结并展示 `target_node`、`channel`、`apply_command`、`verify_command`、`rollback_command`。apply 只断言冻结的 `target_node` 与 `apply_command`。批准时若 `input_overrides` 改写 `apply_command`，live 命令与冻结 `reviewInputs` 不一致，apply 以 `ops_approval_scope_mismatch` 失败。若改写 `verify_command` 或 `channel`，apply 使用新值；verify 跟随 live `primary.channel`。默认 `channel=auto` 且默认 inspect 含 `sudo -n`，探查可走 SSH，批准后的 apply 通道仍可被覆盖。
- **根因**：`AGENT_SKILL.md` 把范围锁写成 `target_node` + `apply_command`，实现与该句一致。工作流审批节点同时把通道、校验、回滚列入人工核对字段；通用审批又允许按 schema 覆盖全部输入键。范围锁、审批展示字段、`input_overrides` 三者未对齐，导致“改已锁定命令会失败、改未锁定但已展示的校验/通道会生效”。
- **修复方案**：apply/verify 同时核对冻结的 `channel` 与 `verify_command`；`ops.host-change` 禁止覆盖已展示的执行字段，或覆盖后重新进入审批。`allowedInputOverrideKeys` 对该工作流去掉锁定键。
- **验证证据**：代码路径确认 apply 比较的是 live `args.command` 与冻结 `reviewInputs.apply_command`；verify 读取 live `args.verify_command`。`input_overrides` 作为通用审批能力保留，本条只立案 `ops.host-change` 锁定范围与覆盖键冲突。

### BUG-143：`bootstrap_vps_node` 把 `ok:false` 的部分完成当成工具成功（P2 · Fixed）
- **发现位置**：`scripts/linux/bootstrap-new-node.sh:226-238`，`dispatcher/core/node-bootstrap.ts:262-279`
- **现象与复现**：未提供 Tailscale auth key 且节点尚无 Tailscale IP 时，脚本打印 `{"ok":false,"status":"awaiting_tailscale_auth",...}` 并 `exit 0`。`bootstrapVpsNode` 只在 `exitCode !== 0` 时抛错，于是 MCP 工具成功返回该 JSON。
- **根因**：脚本把“公钥已装、等待 Tailscale 入网”设计成可重试的部分完成，因此用 0 退出。TypeScript 层按退出码判断成功，没有把 `ok:false` 提升为工具错误或明确的 partial 状态。云端自动化容易把装机当成已完成。
- **修复方案**：`ok !== true` 时抛出带 `status` 的策略错误，或 MCP 结果标记 `isError`/`partial`；文档写明该可重试状态。脚本 `exit 0` 可保留给人工重跑。
- **验证证据**：2027-01-01 用 `scriptRunner` 返回 `exitCode:0` 与 `ok:false` JSON，`bootstrapVpsNode` 原样返回该对象且未抛错。

### BUG-144：SSE `worker_log` 与联邦事件名未按帧边界消毒（P2 · Fixed）
- **发现位置**：`dispatcher/web/sse.ts:160-162,198-201,272-281`，`dispatcher/core/node-federation.ts:1679-1690`
- **现象与复现**：Worker 日志按 `\n` 切行后写入 `event: worker_log\ndata: ${clean}\n\n`，只剥行尾一个 `\r`。行内 `\r` 会截断 SSE 字段。联邦中继对非 `task_event` 帧执行 ``res.write(`event: ${frame.event}\ndata: ...`)``，远端 `event:` 行可带入换行以外的控制内容。Dashboard `TaskDetailModal` 用 `EventSource` 监听 `worker_log`。
- **根因**：本地日志把原始文本直接放进 `data:`，没有按 SSE 规范处理 CR；联邦转发信任远端事件名。同类 SSE 帧问题曾以 `BUG-066` 立案。
- **修复方案**：`data:` 按行拆分或把 CR/LF 转义；事件名限制为 `[A-Za-z0-9_]+`；联邦解析拒绝含 CR/LF 的 `event`。
- **验证证据**：源码核对：`split('\n')` 后 `emitLogLine` 仅 `endsWith('\r')` 切片；联邦 `onFrame` 未校验 `frame.event`。

### BUG-145：`ops_ssh` 写 stdin 未处理 `EPIPE`（P2 · Fixed）
- **发现位置**：`dispatcher/core/node-ops-shell.ts:203-206`
- **现象与复现**：`run_node_shell` `channel=ssh` 且传入 `stdin` 时，若 ssh 进程在写入前退出，`child.stdin.write`/`end` 的异步 `EPIPE` 没有 `error` 监听，可能打到未捕获异常。`try/catch` 只能接住同步抛错。
- **根因**：与已修复的 `BUG-052`（`runBoundedSubprocess` stdin `error`）同类，新 SSH 执行器未复用该防护。
- **修复方案**：对 `child.stdin` 监听 `error` 并忽略 `EPIPE`；写入失败时仍等待 `close` 收集退出码。
- **验证证据**：源码核对：`stdio: ['pipe','pipe','pipe']`，stdin 仅 try/catch 包裹 write/end，无 `stdin.on('error')`。

### BUG-146：`formatTaskView` 裸 `JSON.parse` 遇脏数据即失败（P2 · Fixed）
- **发现位置**：`dispatcher/core/dispatcher/task-execution-engine.ts:152-224`
- **现象与复现**：任务行 `artifacts_json` / `audit_json` / `result_json` / `metrics_json` 若不是合法 JSON，`get_task` / 列表视图会抛错，整页失败。会话时间线对 `artifactsJson` 已有 try/catch 回退。
- **根因**：正常路径由 store `JSON.stringify` 写入，损坏只出现在手工改库或截断写入。`BUG-128` 已把同类裸解析视为缺陷。
- **修复方案**：解析失败时回退空数组/`null` 并打日志，避免单条脏行拖垮视图。
- **验证证据**：源码核对四处 `JSON.parse` 无 try/catch；`dispatcher.ts` 会话时间线对 artifacts 已做防护。

### BUG-147：本地 HTML 产物“在浏览器打开”实际触发下载（P2 · Fixed）
- **发现位置**：`web/src/features/artifacts/ArtifactPreviewDrawer.tsx:53-54,100-103`，`dispatcher/web/routes/tasks-traces.ts:352-385`，对照 `dispatcher/core/chat-file-attachments.ts:275-283`
- **现象与复现**：产物抽屉对 HTML 显示“在浏览器打开”，链接为下载 URL 加 `inline=1`。本地 `/api/tasks/:id/artifacts/:name/download` 的 MIME 表无 `.html`，且 `isInline` 只对 image/video 为真，响应为 `application/octet-stream` + `Content-Disposition: attachment`。工作区/联邦下载已用 `getWorkspaceFileResponseHeaders` 对 HTML 做 sandbox inline。
- **根因**：本地任务产物下载仍用旧 MIME 表，未复用已支持 HTML inline 的响应头助手。
- **修复方案**：本地产物下载改走 `getWorkspaceFileResponseHeaders(name, inline)`，HTML 使用 `text/html` + sandbox CSP。
- **验证证据**：源码核对本地分支与联邦/工作区分支的响应头差异；抽屉对 HTML 固定请求 `inline=1`。

### BUG-148：`updateWorkflowRun` 缺少终态保护（P2 · Fixed）
- **发现位置**：`dispatcher/core/store/workflow-repository.ts:407-464`，`dispatcher/core/workflow-coordinator.ts:1024-1029,1198-1251,1261-1350`
- **现象与复现**：取消把运行标为 `cancelled` 后，执行循环若在重读之前已进入 `updateWorkflowRun({ status:'running' })` 或批次合并，可以把终态写回。任务状态机 `BUG-054` 已加终态保护，工作流仓储没有对等守卫。
- **根因**：`updateWorkflowRun` 按 patch 直接覆盖 `status`。协调器多处先读后写，取消与启动/合并之间没有 CAS。批次结束后虽有 `latestRun.status === 'cancelled'` 早退，启动时 `queued/cancelled` 检查与随后写 `running` 仍非原子。
- **修复方案**：仓储拒绝从 `succeeded|failed|cancelled` 迁出；协调器更新带上期望旧状态。
- **验证证据**：源码核对 `UPDATE workflow_runs SET status = ? ... WHERE run_id = ?` 无旧状态条件；`executeWorkflowRun` 在检查取消后立刻写 `running`。

### BUG-149：会话时间线固定只返回最早 100 轮（P2 · Fixed）
- **发现位置**：`dispatcher/core/dispatcher.ts:1467`，`dispatcher/core/store/session-repository.ts:610-627`，`web/src/features/work/SessionDetailPanel.tsx:59-61,329`
- **现象与复现**：同一会话任务超过 100 条时，`GET /api/sessions/:id/timeline` 只返回按 `created_at ASC` 的前 100 条。Dashboard 标题显示“会话时间线 (N turns)”，看不到后续轮次，也没有 `has_more`。
- **根因**：`listTasksForSession` 默认 `limit=100`、上限 200，时间线调用写死 100 且无偏移。与 `BUG-056` 长对话截断同类。
- **修复方案**：时间线改为倒序分页或提高上限并返回游标；前端按页加载。
- **验证证据**：源码核对调用链 `SessionDetailPanel` → `getSessionTimeline` → `listTasksForSession(sessionId, tenantId, 100)`。

### BUG-150：任务产物下载 `HEAD` 被鉴权放行但路由未处理（P3 · Fixed）
- **发现位置**：`dispatcher/web/auth.ts:94-99`，`dispatcher/web/routes/tasks-traces.ts:283-284`
- **现象与复现**：租户矩阵允许 `HEAD /api/tasks/:id/artifacts/:name/download`。处理函数条件是 `method === 'GET'`，`HEAD` 不会进入下载逻辑，最终 404。
- **根因**：鉴权按“可读下载”同时放行 GET/HEAD，路由仍只实现 GET。其它静态资源路径已同时处理 HEAD。
- **修复方案**：下载路由对 HEAD 返回与 GET 相同的状态与头、空 body。
- **验证证据**：源码核对 auth 允许 HEAD，`artDlMatch` 仅 `method === 'GET'`。

### BUG-151：Agent Workflow 恢复扫描存在 100/501 上限（P3 · Fixed）
- **发现位置**：`dispatcher/core/dispatcher/agent-workflow-runner.ts:305-319`，`dispatcher/core/store/agent-workflow-repository.ts:270-276`
- **现象与复现**：进程恢复时用 `listTasks({ batchId, limit: 100 })` 找回已提交子任务；意图事件取最早 501 条。子任务或事件超过上限时，已派发节点可能恢复不到 `runId`，或意图集合不完整，随后被标回 `pending` 或 `workflow_dispatch_outcome_unknown_no_replay`。
- **根因**：恢复路径使用固定上限列表，没有按 `workflowId` 精确查询或分页扫完。
- **修复方案**：按 workflow/batch 分页取全量子任务与事件，或为恢复提供专用查询。
- **验证证据**：源码核对 `limit: 100` 与 `getAgentWorkflowEvents(workflowId, 501, 0)`，仓储把 limit 夹到最大 501。

### 2027-01-01 复核后未立案（设计如此或证据不足）

以下条目在首轮 Review 中出现，对照文档、测试与调用边界后不作为开放缺陷：

| 条目 | 结论 | 依据 |
| :--- | :--- | :--- |
| `list_nodes.ops_ssh_enabled` 与 `allow_remote_shell` 绑定 | 设计如此 | `dispatcher.ts:2676-2677` 显式 AND；`tests/unit/mcp-remote-shell-and-instructions.test.ts` 固定期望 `allow_remote_shell:false` 时 `ops_ssh_enabled:false`。inspect 仍走 SSH 已单独立案为 `BUG-140`。 |
| `ops_ssh.identity_file` / `known_hosts_file` 为任意字符串 | 设计如此 | 与节点 `token` 一样属于操作员写入的 `nodes.yaml` / 平台配置；REST 节点管理对租户关闭。路径约束可作为加固，当前不构成功能或越权缺陷。 |
| HTML 校验 Chrome 继承完整 `process.env` | 设计如此 | Chrome 需要宿主 `HOME`/`PATH`/`DISPLAY` 等环境；与 `BUG-136` 中 `rg` 工作区工具泄漏不是同一暴露面。 |
| `ops.host-change` 默认 inspect 含 `sudo -n -l` | 设计如此 | 用于审批前探测免密 sudo；`sudo -n` 本身被允许。它会推动 `channel=auto` 选择 SSH，该耦合随 `BUG-140`/`BUG-142` 一起修。 |
| 通用审批 `input_overrides` | 设计如此 | 用户文档与 Dashboard 审批表单明确支持该字段。`BUG-142` 只覆盖它与 `ops.host-change` 范围锁冲突的部分。 |
| 租户 `dispatch_task` 指定 `target_node` | 设计如此 | 计算联邦的既有派发能力，受角色与节点策略约束。`BUG-138` 针对 Hub 运维 Shell / `ops_ssh`。 |
| 内置 ops 工作流对租户目录隔离 | 设计如此 | `startWorkflowRun` 要求 active 版本 `tenantId` 与调用方一致；平台种子工作流不会因 `BUG-138` 自动对租户开放。 |
| `remote_target_agent_id` 在 `policy.ts` 的校验位于未知字段拒绝之后 | 非用户面缺陷 | MCP handler 与 `dispatch-planner.ts` 已处理该字段；本地 `validateDispatchRequest` 路径上的后置校验不可达，属于死代码，不影响现行联邦调用。 |
| `listChildTasks` 查询未带租户条件 | 证据不足 | `runId` 全局唯一，调用方先按租户取父任务；`agent-operations-service.ts:486-488` 已对子任务再过滤。保留为纵深加固，不单独立案。 |
| bootstrap 脚本在等待 Tailscale 时 `exit 0` | 脚本层可重试设计 | 部分完成语义由脚本保留；MCP/TS 把 `ok:false` 当成功已立案为 `BUG-143`。 |

---

## 3. 验证记录

| 日期 | 分支 / 提交 | 执行命令 | 结果摘要 |
| :--- | :--- | :--- | :--- |
| 2027-01-02 | `main` 本地工作树（基线 `4f8aef6`，`BUG-138`–`BUG-151` 全量修复与安全门禁验证，待提交） | `npm run typecheck`、`npm run build`、`npm run build:web`、`npm run test:runner`、`node scripts/run-tests.mjs --security --jobs 2`、`git diff --check` | `BUG-138`–`BUG-151` 共 14 项（1 P0 + 4 P1 + 7 P2 + 2 P3）全部 **Fixed**（全库 151 项零开放）。新增 `tests/unit/bug-hardening-138-151.test.ts`（9/9 通过，纳入 `SECURITY_TEST_FILES`）；`typecheck`/`build`/`build:web` 退出码 0；`test:runner` **16/16 pass**；**263 文件全量安全回归门禁全部通过（0 fail）**，`git diff --check` 通过。 |
| 2027-01-01 | `main`（`v0.15.1` / `3105781`）全量 Review 复核，文档立案，未改运行时代码 | 对照 `docs/user/multi-node-federation.md`、`docs/integrations/AGENT_SKILL.md`、审批/`input_overrides` 文档与 `tests/unit/mcp-remote-shell-and-instructions.test.ts`；`npm run typecheck`、`npm run build`；定向单测；对 `dist/` 复现 inspect 绕过、租户 `run_node_shell`、`allow_remote_shell` inspect SSH、bootstrap `ok:false` | 确认 `BUG-138`–`BUG-151` 共 14 项 Open（1 P0 + 4 P1 + 7 P2 + 2 P3）。10 项首轮嫌疑复核为设计如此或证据不足，见 §2 未立案表。inspect 解释器写文件、租户 Shell、只读开关 inspect 例外、bootstrap 部分完成均已实测。本轮只更新本跟踪文档。 |
| 2026-12-31 | `main` 本地工作树（基线 `db67c90`，`P57` Wave 3c / `BUG-020` 收官 `web/src/App.tsx` Hooks 与组件拆分，待提交） | `npm run typecheck`、`npm run build`、前端与边界定向套件（77 例）、`npm run test:runner`、`node scripts/run-tests.mjs --security --jobs 2`、`git diff --check` | `web/src/App.tsx` 由 **2,328 行降至 1,497 行（-35.7%）**，抽出 `web/src/hooks/` 6 个 Hooks、`web/src/components/ThreadDialogs.tsx` 与 `web/src/lib/command-actions.ts`；`module-boundaries.test.ts` 新增前端无环与 `<= 1,550` 行守卫，`BUG-020` 正式 **Fixed**（全库 137 项零开放）。`typecheck`/`build` 退出码 0；定向 **77/77 pass**；`test:runner` **16/16 pass**；260 文件全量安全门禁 **1,517 pass / 0 fail / 5 skipped**，`git diff --check` 通过。 |
| 2026-12-31 | `main`（`db67c90`，`P57` Wave 3b / `BUG-020` `task-execution-engine.ts` 模块化拆分，已推送） | `npm run typecheck`、`npm run build`、任务执行/故障切换/边界定向套件（53 例）、`npm run test:runner`、`node scripts/run-tests.mjs --security --jobs 2`、`git diff --check` | `task-execution-engine.ts` 由 **3,716 行压降至 1,042 行（-72.0%）**，拆为 `dispatcher/core/dispatcher/execution/`（`types-and-helpers.ts`、`dispatch-planner.ts`、`task-lifecycle-runner.ts`），并消除 3 个白盒单测的 `prototype` 反射调用；`module-boundaries.test.ts` 新增无环、解耦与 `<= 1,150` 行守卫。`typecheck`/`build` 退出码 0；定向 **53/53 pass**；`test:runner` **16/16 pass**；260 文件全量安全门禁 **1,516 pass / 0 fail / 5 skipped**，`git diff --check` 通过。 |
| 2026-12-31 | `main`（`b9c8cfa`，`P57` Wave 3a / `BUG-020` `mcp-server.ts` 四域对称目录拆分，已推送） | `npm run typecheck`、`npm run build`、MCP 与边界定向套件（41 例）、`npm run test:runner`、`node scripts/run-tests.mjs --security --jobs 2`、`git diff --check` | `mcp-server.ts` 由 **3,618 行压降至 128 行（-96.5%）**，拆为 `dispatcher/core/mcp/`（`context.ts` + `definitions/` 与 `handlers/` 1:1 四域对称文件）；`module-boundaries.test.ts` 新增无环、对称与 `<= 200` 行守卫。`typecheck`/`build` 退出码 0；MCP 定向 **41/41 pass**；`test:runner` **16/16 pass**；260 文件全量安全门禁 **1,515 pass / 0 fail / 5 skipped**，`git diff --check` 通过。 |
| 2026-12-31 | `main`（`30dbcc9`，`P57` Wave 2 / `BUG-020` `workflow-coordinator.ts` 深度收官拆分，已推送） | `npm run typecheck`、`npm run build`、定向工作流与边界测试（23 例）、P15/P16/ops-workflows 全链路套件（33 例）、`npm run test:runner`、`node scripts/run-tests.mjs --security --jobs 2`、`git diff --check` | `workflow-coordinator.ts` 由 3,450 行进一步压降至 **1,466 行（累计 -73.4%）**，抽出互不耦合的 `workflow/approval-artifact-service.ts`（473 行）与 `workflow/stage-executors.ts`（1,681 行）；`module-boundaries.test.ts` 升级为 5 模块无环 + `<= 1,600` 行天花板。`typecheck`/`build` 退出码 0；定向 **23/23 pass**；P15/P16/ops-workflows **33/33 pass**；`test:runner` **16/16 pass**；260 文件全量安全门禁 **1,514 pass / 0 fail / 5 skipped**，`git diff --check` 通过。 |
| 2026-12-31 | `main`（`b6cf747`，`P57` Wave 1 / `BUG-020` `workflow-coordinator.ts` 首轮模块化拆分，已推送） | `npm run typecheck`、`npm run build`、定向工作流与边界测试（18 例）、`npm run test:runner`、`node scripts/run-tests.mjs --security --jobs 2`、`git diff --check` | `workflow-coordinator.ts` 由 **5,518 行降至 3,450 行（-37.5%）**，抽出无环子模块 `workflow/types.ts`、`workflow/catalog-service.ts`、`workflow/fleet-bundle-service.ts`；`tests/unit/module-boundaries.test.ts` 新增无环与行数天花板守卫。`npm run typecheck` 与 `npm run build` 退出码 0；定向测试 **18/18 pass**；`npm run test:runner` **16/16 pass**；260 文件全量安全门禁 **1,514 pass / 0 fail / 5 skipped**（退出码 0），`git diff --check` 通过。 |
| 2026-12-31 | `main` 本地工作树（基线 `v0.14.6` / `2981776`，`BUG-091`–`BUG-098` 全量 Review 与 Dashboard 优化修复，待提交） | `npm run typecheck`、`npm run build`、`npm run test:runner`、`node scripts/run-tests.mjs --security --jobs 2`、`git diff --check` | `BUG-091`–`BUG-098` 共 8 项（1 P0 + 4 P1 + 3 P2）全部 **Fixed**。新增 `tests/unit/review-v014-p51-hardening.test.ts`（5 例，纳入 `SECURITY_TEST_FILES`），含真实 Playwright Chromium 本地 HTTP 探针 SSRF 拦截实测（0 命中、`blockedRequests >= 1`）、悬空符号链接防越界写入、租户 `?refresh=1` 限权、`HEAD` 零体与目录/25 MiB 截断、`model_backend` 本地性解析与前端分包/竞态守卫。`npm run build:web` 首屏入口包由 **`329.60 kB`（gzip `104.28 kB`）降至 `275.63 kB`（gzip `88.62 kB`，-16.4% / -53.97 kB）**；`npm run typecheck` 退出码 0；`npm run test:runner` **16/16 pass**；全量安全门禁（248 文件）**1,465 pass / 0 fail / 5 skipped**（退出码 0），`git diff --check` 通过。 |
| 2026-12-29 | `main` 本地工作树（基线 `a4fd314`，`BUG-083`–`BUG-090` 全量 Review 修复，待提交） | `npm run typecheck`、`npm run build`、`npm run test:security`、`git diff --check` | `BUG-083`–`BUG-090` 共 8 项全部 **Fixed**。新增 `tests/unit/review-v014-p46-hardening.test.ts`（10 例，纳入 `SECURITY_TEST_FILES`），覆盖跨源 Hub Token 防外泄与 SSRF 拦截、`auto_all` 高危红线与子代理 `permission_profile` 包络、群聊与会话免问授权多租户隔离、群聊取消中断子任务/删会话清表/2 轮复审返工、Hub 历史包副本裁剪、`/v3` `HEAD` 与自定义目录、`user-skill-store` 符号链接防护及前端按需分包。`npm run typecheck` 退出码 0；`npm run build:web` 首屏入口包由 `745.57 kB` 降至 `232.91 kB`（gzip `74.09 kB`，-68.8%，零 Vite 分包告警）；安全门禁 `npm run test:security`（222 文件 + runner 自测 16/16）**1326 pass / 0 fail / 5 skipped**（退出码 0），`git diff --check` 通过。 |
| 2026-12-29 | `main`（`ef7c41b` 全量升级优化 + `042223a` 标签细节，均已推送 GitHub 并部署到本机与 Hub） | TDD RED→GREEN；`npm run typecheck`、`npm test`、`npm run test:security`、`npm run deploy:test`；本机服务重启与 CU 浏览器实机核查；Hub 干净 worktree `deploy:build`/`deploy:verify` 后原子替换部署、实机任务持久化与 `kdk-web` 重启恢复核查 | BUG-080 **Fixed**。全量 `npm test` **1541 pass / 0 fail**（退出码 0）、`test:security` **1278 pass / 0 fail**（退出码 0）、`deploy:test` **71/71 pass**。本机 `mac-m5`：`/health` 为 `0.14.2` 且 `is_hub_node=false`；`scope=hub` 与空节点 `scope=all` 均被 HTTP 400 预拒绝且不触碰本机 git 仓库；CU 刷新用户原卡住标签页后，“有升级任务正在运行…”锁死解除，正确显示非 Hub 提示、`仅 Hub 控制节点` 禁用、中文状态“空闲”与分页升级记录面板。Hub（保留 `/home/ubuntu/codeworks` 开发工作区与 `WorkingDirectory` 对齐运行包目录）：运行 `0.14.2` commit `042223a`，Tailscale `8790` 与 Web `8787` 均健康，`is_hub_node=true`；实跑无副作用 `scope=hub` 任务 `upg_my85vi7g_67642746`（`succeeded`/`hub_result skipped`）并写入 `~/.kestreldock/upgrade-jobs/` 后，**手动重启 `kdk-web.service` 再查 `/status` 仍返回该 `job_id` 与 `succeeded`**（修复前重启即清空为 `idle`），历史列表与 `?job_id=` 精确查询均正常。 |
| 2026-12-29 | `main`（`b514d29` BUG-079 修复提交，已推送 GitHub） | TDD RED→GREEN；`npm run typecheck`、`npm test`、`npm run test:security`；干净 worktree `deploy:build`+`deploy:verify`；Hub 缓存预热、Hub `/api/system/upgrade` `scope=nodes` 托管升级 4 台 VPS；`installArchiveIntoPackageRoot` 实机替换 Hub 非 git 运行目录并重启；Hub MCP `ops_hub_cache_audit` 与全网 dry-run 复查 | BUG-079 **Fixed**（全量 **1523 pass / 0 fail**，安全门禁 **1260 pass / 0 fail**）。用户在本机 Dashboard 误发的 `upg_my84fik6_4ba64816` 0.26s 失败（未触碰任何线上节点或本机 git HEAD）。修复后：Hub 缓存预热 `v0.14.2`（sha256 校验一致、边车齐）；Hub 托管任务 `upg_my84vw0p_c9c9b806` **succeeded**（`gcp-us`/`nanjing-vps`/`shanghai-vps`/`tokyo-vps` 全部经 `hub_cache` 内网升级至 `v0.14.2` commit `14868b9`，各约 8–11s，`mac-m5` 保护跳过、`allen-laptop` 离线跳过）；Hub 自身经 `installArchiveIntoPackageRoot` 原子替换 `~/.local/lib/node_modules/kestreldock`（保留回滚目录 `kestreldock.prev-1108075-1798514264830`）并对齐 systemd `WorkingDirectory`，重启后 `/health` 返回 **`version=0.14.2`、`git_commit=b514d29...`**，Web 200，`ops_hub_cache_audit` **`cache_healthy: true`、`invalid_archives: []`**，对 `v0.14.2` 再预检全部 `already_up_to_date` / `hub_update_needed=false`。 |
| 2026-12-29 | `main`（本地构建部署 Hub + `mac-m5` 重启） | Kimi Computer Use 真实 Chrome 逐个启动内置 ops 工作流实测 | 5/5 内置 ops 工作流均可正常运行：**`ops.fleet-patrol`** `succeeded`（`wfr_my83ke5n`/`wfr_my83ntmc` 两路径）；**`ops.node-remediate`**（`gcp-us` + `diagnose_only`）`succeeded`（`wfr_my841f45_ff0f9742`，`diag`/`suggest_action`/`policy_gate`/`report_noop` succeeded、执行阶段 skipped）；**`ops.release-rollout-supervisor`**（默认输入）`succeeded`（`wfr_my841nh0_b1eb6387`，4 在线 VPS 均已 `v0.14.1` 无 eligible 节点走 `plan_empty_report`，审批/执行阶段全 skipped）；**`ops.hub-guardian`** 修复缓存边车后 `succeeded`（`wfr_my841wte_97609ea2`，`cache_audit: Hub cache audit: healthy`、`ok_report: succeeded`）；**`ops.system-hygiene`** `succeeded`（`wfr_my8425fx_933be883`，候选 0 项走双 noop 报告，未触碰任何文件）。这 4 条新成功记录保留在页面供查看。 |
| 2026-12-29 | `main` 本地工作树（基线 `800968e`，BUG-052–BUG-072 修复，未提交） | `npm run typecheck`、`npm test`、`npm run test:security`、`git diff --check` | BUG-052–BUG-072 共 21 项全部 **Fixed**（`BUG-020` 大文件拆分仍为 `Tracked` 架构项）。新增 5 个专项回归测试文件（`review-batch1-safety`、`review-oauth-gateway`、`review-batch2-chat-and-workflows`、`review-batch3-services`、`review-batch4-sse`）共 30+ 用例全部纳入 `SECURITY_TEST_FILES`，含真实跨进程令牌并发、真实 HTTP OAuth、真实 stdio MCP 进程环境隔离、SSE 字节级分片与背压模拟。`npm run typecheck` 退出码 0；全量 `npm test` **1492 pass / 0 fail**（退出码 0）；安全门禁 `npm run test:security`（201 文件）**1229 pass / 0 fail**（退出码 0）。 |
| 2026-12-28 | `main`（`3c73f82` 功能提交 + `4d13685` `v0.14.0` 发布提交，已推送 GitHub） | `npm run typecheck`、`npm test`、`npm run test:security`、`npm run build`；Kimi Computer Use 真实 Chrome 两轮同会话与删除级联实机验证；GitHub Release `v0.14.0` 与 Hub `/api/system/upgrade` `scope: all` 全网升级后健康核查 | BUG-049、BUG-050、BUG-051 **Fixed**（与 P44 运维管家联动交付）。全量 `npm test` **1456 pass / 0 fail**，安全门禁 **1199 pass / 0 fail**（新增 `chat-workflow-launch-api`、`workflow-session-attribution`、`chat-workflow-card-scope`、`chat-workflow-launch`、`ops-deployment-info`、`ops-consult`、`chat-ops-consult-messages` 等套件均纳入 `SECURITY_TEST_FILES`）。CU 实测：通用助手两轮提问（节点查询 + `ops.node-remediate` `diagnose_only` 工作流）共产生 2 条通用助手交接气泡 + 2 条独立运维管家气泡与 `succeeded` 工作流卡片，**左侧会话数始终不变（单会话）**，工作流归属同一 `cht_` 会话与同一 `chat_thread_id`；`mode=all` 一次删除 7 个父子任务与工作流记录无残留。Hub 托管升级 `v0.14.0` 后 4 台 VPS `managed=true / previous=v0.13.0 / switch=promoted`，最终 dry-run 全部 `already_up_to_date`；占位档案修复在 Hub 实机快照生效（`mac-m5 managed=False`）。 |
| 2026-12-28 | `main` 工作树（`v0.13.0` 基线 `5739a18` + BUG-046/047/048 修复，待提交） | TDD 先 RED（4/4 按预期失败）后 GREEN；`npm run typecheck`、`npm run test:security`、`npm test`、`git diff --check`；本机服务重启与隔离 HOME 跨进程真实 CLI 验证 | BUG-046、BUG-047、BUG-048 **Fixed**。新增 `integration/subagent-proposal-recovery.test.ts`（3 例，含双 `StateStore` 同库实例互不清扫、属主存活 PID 保护 + 死 PID 回收、子任务执行期模拟 CLI 子进程拉起新 Service 后仍完成合成并回写消息）与 `unit/fleet-local-label.test.ts`（1 例），均纳入 `SECURITY_TEST_FILES`。`typecheck`、`test:security`、`npm test` 退出码全部 0（0 fail）；全量 `npm test` 亦会运行 `scripts/run-tests.test.mjs` 校验安全清单。 |
| 2026-12-27 | `phase4b-retire-v2`（提交 `7fdefeb`、`a399941`、`5516392` + 文档收尾，验收批准后从本地 `main@960a28a` 切出并回合本地 `main`） | `npm run clean && npm run build`、`npm run typecheck`、`npm test`、`npm run test:security`；独立只读审查 + 修复；本机重启 `kdk web`(8787) 后零依赖 CDP 真实 Chrome 六大工作区验收 | BUG-044 **Fixed**（BUG-039 三项编辑安全修复持续锁定）。分支全量 **1196 pass / 0 fail / 6 预期跳过**、安全门禁 **939 pass / 0 fail / 5 预期跳过**。迁移完整性审计：15 个集成测试文件 `test/it` 用例数迁移前后**全部零减少**（仅替换内嵌 HTML 断言为 v3/302 断言），仅删 9 个纯旧版脚本字符串/编译单测、2 个 `p27` fake DOM 渲染单测（保留 2 个 `compactTaskView` 后端测试）与纯旧版 `web-ui-modularization.test.ts`（4 个用例）；新增 3 个 P4B 守卫用例（含零 `dangerouslySetInnerHTML`/`innerHTML` 与 `SECURITY_TEST_FILES` 编译文件存在性）。实测 `/legacy` 与 `/legacy/` 302 跳 `/` 不返回旧 HTML、缺 Vite 产物返回 503 构建提示、`/v3` 302 保持，页面零 `/legacy` 链接、Settings 仅 3 标签、工作流与项目为选项卡切换。 |
| 2026-12-27 | `feat/v3-phase4a-work-and-fleet-parity` → 本地 `main`（基线 `main@3fedd42`，功能合入 `099ee1e` 后含并行加载/视觉小修的最新提交） | `npm run typecheck`、`npm test`、`npm run test:security`；独立子代理只读整分支审查 + 一轮修复（含 Minor 按影响重定级修复）；主仓库构建重启 `kdk web`(8787) 后零依赖 CDP 真实 Chrome 验收 | BUG-043 **Fixed**。全量 **1204 pass / 0 fail / 6 预期跳过**，安全门禁 **943 pass / 0 fail / 5 预期跳过**（16 个新测试进安全清单，含真实 `validateNodeCapabilityRequirementSetV1` 校验 8 案例）。审查修复：Hub 摘要改读真实 `total_nodes/online_nodes`（有单测）、真实升级确认弹窗显式 ack 勾选并贯穿 `buildUpgradeBody`、会话卡补 `updatedAt`、Hub 上下文下“查看 Runs”保留 `node_id`、运行中 Worker 日志快照与实时流分段显示不拼接、任务补时间窗筛选。实机 **52 项断言全过**：左侧新工作台进入；任务 `limit=100` 与 5 标签详情切换；快速派单本地拦截与拦截 body；会话真实创建/改名/置顶，删除预览带 `?mode=cleanup` 默认安全，真实 `cleanup` 删除会话 1，`all` 模式必须输入完整标题才启用确认并真实删除会话 2，**原有 37 个用户会话 sessionId 集合完全未变**；`/tmp` 真实目录 attach→改名 PATCH→解绑且磁盘目录仍存在；一次性节点空 token 编辑后 `nodes.yaml` 中假 token 字符串与 `allow_private_http:true` 完整保留后删除；Hub 摘要显示真实计数；配对码生成、轮换弹窗 ack 门控后取消未触发轮换、OAuth 客户端创建显示一次性 secret 并撤销；升级 Dry-Run 表格与真实升级拦截确认（全程拦截真实升级 POST，未触发任何升级）；Placement Matcher 真实 POST 返回 `validationStatus=valid`；活跃告警摘要由 0 恢复为真实 43（与实时 API 一致）且详情弹窗正常；SVG 折线无 NaN；存储告警评估渲染。全部临时数据清理完成，Settings `projects` tab 与全部 `/legacy` 链接确认保留待 P4B。对照清单见 `docs/archive/V3_V2_PARITY_CHECKLIST.md` |
| 2026-12-27 | `feat/v3-phase3-agent-governance-ops` → 本地 `main@f13ecbc`（后续体验修复至最新 `main`，基线 `main@f81af0d`） | `npm run typecheck`、`npm test`、`npm run test:security`；独立子代理只读整分支代码审查 + 一轮 RED→GREEN 修复；主仓库构建重启 `kdk web`(8787) 后零依赖 CDP 真实 Chrome 验收 | BUG-042 **Fixed**。全量 **1188 pass / 0 fail / 6 预期跳过**，安全门禁 **927 pass / 0 fail / 5 预期跳过**（13 个新测试进安全清单，含真实 `AgentDefinitionSchema.safeParse` 严格校验）。审查修复：MCP 显式三态 `mcp_tools_mode`（inherit/custom/none）区分继承 Role 与显式禁用（PUT 继承发 `mcp_tools:null`、注册 POST 省略键，并修复原表单把继承静默写成 `[]` 的隐患）；补齐 arch 正则、`focus_bias` 个数与长度、`skills`/`allowed_workflows` 上限与格式等注册预校验；rollout 草稿在普通刷新/注册新版本/视图往返时不丢（keep-alive 挂载），不兼容候选从灰度下拉剔除。实机 **37 项断言全过**：新建表单版本 tab 禁用提示；`e2e_v3_p3_agent` 1.0.0 激活/废弃保护；草稿跨视图往返不丢；注册 1.1.0 不自动激活且 owner 锁定忽略未保存改动；空 reason 本地拦截、激活/回滚真实切换；灰度 percentage 25% 二次保存（salt 剥离）无 409、allowlist 去重、清除恢复 null；废弃 `deprecation_note` 与审计事件展示；`general-assistant` 无版本 tab 且头部常驻关闭按钮可用；Runs 列表与真实详情弹窗、产物下载链接、非 Agent 父运行（`wfr_`）跳转预检防 404 顶掉详情；Catalog `verify=true` 实时校验、能力画像弹窗、`查看 Runs` 联动过滤、`质量报告` 走 `links.quality_report`、limit=50 本地边界拦截；路由模拟器真实请求 200 且 body 仅含 `task_class`/`required_tools` 等真实 Schema 键。测试 Agent 已删除（404）且无墓碑残留，catalog/backends/workers/会话线程与基线完全一致 |
| 2026-12-27 | `feat/v3-phase2-models-settings` → 本地 `main@89376ee`（后续视觉修复 `main@f09592a`，基线 `main@aa95b2c`） | `npm run typecheck`、`npm test`、`npm run test:security`；独立子代理整分支只读代码审查 + 一轮 RED→GREEN 修复（含 Minor #7 重定级为 Important）；主仓库 `npm run build` 重启 `kdk web`(8787) 后零依赖 CDP 驱动真实 Chrome 验收 | BUG-041 **Fixed**。全量 **1175 pass / 0 fail / 6 预期跳过**，安全门禁 **914 pass / 0 fail / 5 预期跳过**（18 个纯模型测试全部进安全清单）。审查修复：单元素含逗号 `args` 自校验往返（否则回退 JSON 数组）、MCP/Worker 数值按真实后端 zod 边界收敛（`idle_ttl_seconds` 10–86400 空值落 600）、留空已绑定槽位显式警告而非假报解绑、快速绑定后同步更新对应槽草稿防后续保存覆盖。实机 **50 项断言全过**：7 后端预设与 7 DeepSeek 预填；`e2e_v3_p2_bk`（`is_local=true`、主/池密钥、密码框留空再存密钥 mask 与密钥全保留、测试草稿 400 字符串 `error` 原文展示）；能力绑定留空警告与真实 `allow_cloud_for_builtin_roles` 往返不改 bindings；模型目录快速绑定请求体含全部既有槽位（拦截不落地）；`e2e_v3_p2_wk` 从预设创建、`local_backend` 切 `kdk_backend` 真实保存无残留 400、L1/L2 与 L3 请求体精确对应、绑定空选拦截与批量绑定 body 验证、PATCH 启停与删除；`e2e_v3_p2_mcp` 预设创建、启停、清空 `idle_ttl` 落 `600` 与删除；`context7` `cached_tools` 展开。另发现全局 `.kdk-modal-card` 误用未定义 `--bg-panel`（回退白底致暗色字发白）与内联 `var(--border)` 未定义，已修 `shell.css` 与 `--border-default` 并二次截图复核通过。所有 `e2e_v3_p2_*` 已清零，既有 `local_primary`、`kimi_code`、`context7`/`fetch`、bindings 与线程 `chat_my5of3xo_c5bb3442` 逐项与基线一致 |
| 2026-12-27 | `feat/v3-phase1-agents-parity` → 本地 `main@6f17b34`（基线 `main@9c1f2aa`） | `npm run typecheck`、`npm test`、`npm run test:security`；独立子代理整分支代码审查 + RED→GREEN 修复轮；主仓库构建重启 `kdk web`(8787) 后零依赖 CDP 真实 Chrome 全流程验收 | BUG-039、BUG-040 **Fixed**。全量 **1157 pass / 0 fail / 6 预期跳过**，安全门禁 **896 pass / 0 fail / 5 预期跳过**（新增 12 个模型/兼容往返测试全部进安全清单）。实机 32 项断言全过：Role 窄 `mcp_tools`(`allow:[e2e_tool_only]`) 改描述后原样保留、`-5` 优先级与并发 `3` 保留；Skill 预览弹窗非空；能力绑定跳转带 `general_research` 高亮；MCP 弹窗保存后 `cwd=/tmp` 与并发/超时 `5/22/33` 原样保留；Worker L1/L2 请求体 `{}` 与 L3 `{live:true}` 精确对应；子 Agent 创建、`compatibility.platforms` 保存、`chat_exposure` 切为助手（确认弹窗）后 API 一致；团队含 Agent+Role 混合成员/标签/`sharedInstructions` 创建与 PUT 编辑/删除；interval 定时创建、`PATCH` 改名、详情与重置熔断、删除；对话 `allow_runtime_delegation` 真实发送载荷验证（fetch 拦截零服务端副作用）且渲染 mock 回复。测试数据全部清理，用户既有线程 `chat_my5of3xo_c5bb3442` 不变；顺带确认基线工作流目录在阶段开始前即已为空（`kdk.test` 早已不在库中，非本次操作删除）。审查修复轮修复 Critical（`getAgentConfigView` 补 `compatibility`）与 Important（能力跳转参数透传、定时运行 `summary` 摘要展示） |
| 2026-12-27 | `feat/workflow-v3-parity-delete`（基线 `main@46b714d`） | `npm run typecheck`、`npm run build`、`npm test`、`npm run test:security`、`git diff --check`；独立子代理整分支代码审查 + 修复轮；本机部署后 Kimi Computer Use 真实 Chrome 验收 | BUG-038 **Fixed**。全量 **1145 pass / 0 fail / 6 预期跳过**，安全门禁 **884 pass / 0 fail / 5 预期跳过**（4 个新测试套件全部进入安全清单并有测试断言锁定）。实机通过：4 标签且无 `/legacy` 链接；子 Agent(18)/Role(18) optgroup 无 `general-assistant`；JSON 往返；`assistant` 草稿可存、发布被拒 `workflow_agent_not_subagent`、改子 Agent 后发布成功；发布版载入自动分配 `1.0.1` 草稿不篡改 `1.0.0`；发布 `1.0.1` 后回滚 `1.0.0` 生效、active 删除禁用、非 active 删除成功且保留 `version_deleted` 审计；模板库与 JSON 导入发布；运行审批表单提交 note+decisions 后运行 `succeeded` 且输出含自定义 decision；运行中整删 409 列出 runIds、Inbox“详情/控制台”跳转模态框取消运行成功、整删后目录消失而历史 run 200 保留快照；Fleet 表格与 dry-run 同步；Bundle 三步向导 `bump_version`+覆盖 ID 导入成功。全部测试工作流与测试运行已清理，目录恢复仅剩 `kdk.test`、运行数 0 |
| 2026-12-27 | `feat/agent-hierarchy-workbench`（基线 `77f41a3`） | `npm run typecheck`、`npm run build`、`npm test`、`npm run test:security`、`git diff --check`；独立子代理整体代码审查 + 修复轮；本机部署后 Kimi Computer Use 真实 Chrome 全流程验收 | 全量 **1125 pass / 0 fail / 6 预期跳过**，安全门禁 **864 pass / 0 fail / 5 预期跳过**。修复审查 Critical #1（分组删除引用保护 + `reload` 孤儿角色容错且磁盘记录不丢）与 Important #2（Worker 路由传入 `effectiveRole.data_policy`）；实机又修复 `preferred_worker` 空串覆盖拒绝与 MCP 弹窗“先保存再测试连接”。实机通过：5 标签；`general-assistant` Soul 界面保存后对话首句命中“青松暗号8821”与恢复默认；自定义助手白名单创建；子 Agent 无对话入口、直接 POST 403 `agent_is_subagent_only` 且线程数不变；内置子 Agent 移除/恢复；Role 新建/改 SOUL/派生子 Agent/409 `role_in_use`/解除引用后删除；Skill 与 mock MCP 弹窗创建/测试连接/删除；日常对话委派子 Agent 成功且子 run `parentRunId` 与 `agent_id` 精确对应并渲染标签。测试数据全部清理并核对恢复基线 |
| 2026-12-27 | `feat/daily-assistant-working-indicator`（未提交工作树，基线 `dfbd296`） | `npm run typecheck`、`npm run build`、`npm test`、`npm run test:security`、`git diff --check`；Kimi Computer Use 真实 Chrome 验收 | BUG-035–BUG-036 **Fixed**。全量 1093 pass / 0 fail / 6 预期跳过，安全门禁 832 pass / 0 fail / 5 预期跳过；延迟 1.5s 时 180ms 内即渲染用户气泡与 `role="status"` 工作气泡，失败 500ms 内移除并显示错误；日常选择器仅含 `general-assistant`（无 `builtin:`/`role:`）；自定义助手 `custom_daily_regression` 可创建对话，切换为 `subagent` 后从日常选择器隐藏且直接对话返回 HTTP 403 `agent_is_subagent_only`（线程数不变），在 Team 中两个子 Agent 均正常执行；测试线程/团队/助手已全部清理为 0 |
| 2026-12-27 | `fix/dashboard-agent-workflow-e2e`（未提交工作树，基线 `335d096`） | 类型检查、构建、fake-pi 与领域生命周期回归、`npm test`、`npm run test:security`、`git diff --check`；Kimi Computer Use 真实 Chrome 全流程 | BUG-029–BUG-034 **Fixed**。全量 1084 pass / 0 fail / 6 预期跳过，安全门禁 823 pass / 0 fail / 5 预期跳过；用户气泡 `user`/`You` 与助手标签正确、刷新线程目标保持 Scout；跨 Agent 新对话清空旧线程；自定义显示名称写入 `description`；`pi_worker` 直接回答持久记忆 `珊瑚橙 Coral-88`；`pipeline` 团队模式和 `teamId` 选择及团队会话成功；从零新建自动打开 Studio、校验并发布 `1.0.1`、运行审批后动态移除 Inbox 卡片、运行详情显示 `1.0.1`、产物预览与原始 bundle 往返通过；禁用项、定时状态、删除确认取消与接受均通过。测试配置全部清理为 0 |
| 2026-12-27 | `fix/dashboard-v3-functional`（未提交工作树，基线 `ab5a1ca`） | `npm run typecheck`、Vite build、Dashboard 数据/Agent/SSE/探活回归、`npm test`、`npm run test:security`、`git diff --check`；隔离 Chrome 复测 Fleet、探活、Popover 与 Agent 控件 | BUG-024–BUG-028 **Fixed**。全量 1073 pass / 0 fail / 6 预期跳过，安全门禁 807 pass / 0 fail / 5 预期跳过；本地 `mac-m5` 与 v0.11.0 正确显示，三层健康为 ready/verified/reachable_unverified，工具槽位 `0/6`，存储 47.3% / 980.1 GB / 302 MB；本地探活成功且无 HTTP 错误，内建配置只读，禁用 Agent 无对话入口，取消/内建删除均为零 API 调用 |
| 2026-12-27 | `fix/install-security-extraction`（未提交工作树，基线 `0404e0b`） | 标准 `npm ci`、`npm audit`、`npm run typecheck`、`npm test`、`npm run test:security`、`git diff --check`；mac-m5 KDK/Web 健康与静态资源检查；真实中文 Scout `run_my59dk4t_cdaed6f4` | BUG-021–BUG-023 **Fixed**。标准安装与构建通过，`npm audit` 0 漏洞；全量 1066 pass / 0 fail / 6 预期跳过，安全门禁 800 pass / 0 fail / 5 预期跳过；KDK/Web 与哈希前端资源均 HTTP 200；真实 Scout 原始报告及结构化结果均为中文，路径与行号保留 |
| 2026-12-25 | `main@e19da1e`（修复前基线） | `npm run typecheck` + `npm test` + `npm run deploy:test` | `typecheck` 通过；`deploy:test` 71/71 通过；`npm test` 捕获 `installer.test.js` 1 项失败（BUG-001）；仓库根残留 19 个临时目录（BUG-002） |
| 2026-12-25 | `fix/p0-review-bugs`（初次全量回归） | `npm run typecheck` + `npm test` + `npm run deploy:test` + 临时目录审计 | `typecheck` 通过；`npm test` 926/935 通过（3 fail 暴露 BUG-006 Linux `AF_UNIX` 108B 截断，6 platform-skipped）；`deploy:test` 71/71 通过；`leaked_temp_dirs = 0` |
| 2026-12-25 | `fix/p0-review-bugs`（`a8bd03e` 最终全绿验证） | `npm run typecheck` + `npm test` + `npm run deploy:test` + 临时目录审计（`run_my2ec600_5371eb23`，255.0s） | `typecheck` 通过；`npm test` 154 个测试文件 **929 pass / 0 fail / 6 skipped**（含 `scripts/run-tests.test.mjs` 14/14 与 `p0-review-hardening.test.ts` 3/3）；`deploy:test` **71/71 pass**；`leaked_temp_dirs = 0` |
| 2026-12-25 | `fix/p1-review-hardening`（`c50edfa` 并发全量 + 安全回归验证） | `npm run typecheck` (18.5s) + `npm test` (148.4s, `jobs=2`) + `npm run test:security` (130.2s, `jobs=2`) + `npm run deploy:test` (2.8s) + 临时目录审计（`run_my2etxj5_aab1963d`，总计 300.0s） | `typecheck` 通过；`npm test` 154 文件 **931 pass / 0 fail / 6 skipped**；`test:security` 115 文件 **727 pass / 0 fail / 5 skipped**（含 `p0-review-hardening.test.js`）；`deploy:test` **71/71 pass**；`leaked_temp_dirs = 0`；同口径提速 **33.5%**（255.0s → 169.7s） |
| 2026-12-25 | `refactor/web-server-modularization`（`f3d6a91` Phase 1 拆分验证） | `npm run typecheck` (17.1s) + `npm test` (142.7s, `jobs=2`) + `npm run test:security` (129.6s, `jobs=2`) + `npm run deploy:test` (2.8s) + 临时目录审计（`run_my2fe1tw_33145d0d`，总计 292.2s） | `typecheck` 通过；`npm test` 155 文件 **938 pass / 0 fail / 6 skipped**（含新增 `web-auth-and-http.test.ts` 7/7）；`test:security` 115 文件 **727 pass / 0 fail / 5 skipped**；`deploy:test` **71/71 pass**；`leaked_temp_dirs = 0` |
| 2026-12-25 | `refactor/web-server-modularization`（`8a579cb` Phase 2 全量薄壳拆分验证） | `npm run typecheck` (`run_my2fr2ep_d5e33e00`, 27.5s) + `npm test` (215.7s, `jobs=2`) + `npm run test:security` (179.5s, `jobs=2`) + `npm run deploy:test` (2.8s) + 临时目录审计（`run_my2fs3x2_292825e2`，398.1s） | `typecheck` 通过；`npm test` 155 文件 **938 pass / 0 fail / 6 skipped**；`test:security` 115 文件 **727 pass / 0 fail / 5 skipped**；`deploy:test` **71/71 pass**；`leaked_temp_dirs = 0`；`server.ts` 瘦身至 **178 行（-95.5%）** |
| 2026-12-25 | `refactor/web-ui-modularization`（`6aff02b` Batch 1 拆分验证） | `npm run typecheck` + `npm run build` + 定点测试（`run_my2g8ng2_fe2c819c`, 39.2s）+ `npm test` (140.6s, `jobs=2`) + `npm run test:security` (127.9s, `jobs=2`) + `npm run deploy:test` (2.7s) + 临时目录审计（`run_my2gbuqi_9bb4b680`, 271.4s） | `typecheck`/`build` 通过；`npm test` 156 文件 **940 pass / 0 fail / 6 skipped**（含新增 `web-ui-modularization.test.ts` 2/2）；`test:security` 115 文件 **727 pass / 0 fail / 5 skipped**；`deploy:test` **71/71 pass**；`leaked_temp_dirs = 0`；`ui.ts` 瘦身至 **5,393 行（-40.4%）** |
| 2026-12-25 | `refactor/web-ui-modularization`（`649c0ff` Batch 2 + Batch 3 全量外壳拆分验证） | `npm run typecheck` + `npm run build` + 定点测试（`run_my2gn9j1_cac050d1`, 39.1s）+ `npm test` (141.4s, `jobs=2`) + `npm run test:security` (128.8s, `jobs=2`) + `npm run deploy:test` (2.7s) + 临时目录审计（`run_my2gof2r_1c472232`, 273.0s） | `typecheck`/`build` 通过；`npm test` 156 文件 **941 pass / 0 fail / 6 skipped**（含 `web-ui-modularization.test.ts` 3/3）；`test:security` 115 文件 **727 pass / 0 fail / 5 skipped**；`deploy:test` **71/71 pass**；`leaked_temp_dirs = 0`；`ui.ts` 瘦身至 **1,275 行（-85.9%）** |
| 2026-12-25 | `refactor/state-store-repositories`（`d60829d` Batch 1 Repository 拆分验证） | `npm run typecheck` (17.3s) + `npm run build` (21.0s) + 定点测试 (0.7s) + `npm test` (142.8s, `jobs=2`) + `npm run test:security` (129.3s, `jobs=2`) + `npm run deploy:test` (2.6s) + 临时目录审计（`run_my2he80o_6cee8a9d`, 313.8s） | `typecheck`/`build` 通过；定点测试 9/9 通过（含新增 `state-store-repositories.test.ts` 6/6 与 `module-boundaries.test.ts` 3/3）；`npm test` 157 文件 **947 pass / 0 fail / 6 skipped**；`test:security` 115 文件 **727 pass / 0 fail / 5 skipped**；`deploy:test` **71/71 pass**；`leaked_temp_dirs = 0`；`state-store.ts` 瘦身至 **2,663 行（-42.0%）** |
| 2026-12-25 | `refactor/state-store-batch2`（`01f7172` Batch 2 全量薄壳门面验证） | `npm run typecheck` + `npm run build` + 定点测试（`run_my2prdi2_fb07827c`, 69.0s）+ `npm test` (182.8s, `jobs=2`) + `npm run test:security` (131.6s, `jobs=2`) + `npm run deploy:test` (2.9s) + 临时目录审计（`run_my2pt5ep_333edad8`, 317.5s） | `typecheck`/`build` 通过；定点测试（`state-store.test.js` + `state-store-repositories.test.js` 9/9 + `module-boundaries.test.js` 3/3）全部通过；`npm test` 157 文件 **950 pass / 0 fail / 6 skipped**；`test:security` 115 文件 **727 pass / 0 fail / 5 skipped**；`deploy:test` **71/71 pass**；`leaked_temp_dirs = 0`；`state-store.ts` 瘦身至 **535 行（-88.3%）** |
| 2026-12-25 | `refactor/dispatcher-modularization`（`da005a9` Batch 1 服务拆分验证） | `npm run typecheck` + `npm run build` + 定点测试（`run_my2qmort_ac805989`, 41.2s）+ `npm test` (147.6s, `jobs=2`) + `npm run test:security` (132.5s, `jobs=2`) + `npm run deploy:test` (2.8s) + 临时目录审计（`run_my2qnt3w_01e63492`, 282.9s） | `typecheck`/`build` 通过；定点测试 16/16 通过（`agent-capability-profile.test.js` 9/9 + 新增 `dispatcher-modularization.test.js` 4/4 + `module-boundaries.test.js` 3/3）；`npm test` 158 文件 **954 pass / 0 fail / 6 skipped**；`test:security` 115 文件 **727 pass / 0 fail / 5 skipped**；`deploy:test` **71/71 pass**；`leaked_temp_dirs = 0`；`dispatcher.ts` 瘦身至 **6,091 行（-22.6%）** |
| 2026-12-25 | `refactor/dispatcher-batch2`（`ca93996` Batch 2 服务拆分验证） | `npm run typecheck` (17.3s) + `npm run build` (21.8s) + 定点测试 (3.9s) + `npm test` (143.0s, `jobs=2`) + `npm run test:security` (130.5s, `jobs=2`) + `npm run deploy:test` (2.9s) + 临时目录审计（`run_my2ra622_30c83fa0`, 319.5s） | `typecheck`/`build` 通过；定点测试（`dispatcher.test.js` + `dispatcher-modularization.test.js` 6/6 + `module-boundaries.test.js` 3/3）20 pass / 0 fail / 1 skipped；`npm test` 158 文件 **956 pass / 0 fail / 6 skipped**；`test:security` 115 文件 **727 pass / 0 fail / 5 skipped**；`deploy:test` **71/71 pass**；`leaked_temp_dirs = 0`；`dispatcher.ts` 瘦身至 **4,658 行（累计 -40.8%）** |
| 2026-12-25 | `refactor/dispatcher-batch3`（`dispatcher.ts` Batch 3 全量薄壳门面验证 · BUG-008 收官） | `npm run typecheck` (17.5s) + `npm run build` (22.1s) + 定点测试 (3.9s) + `npm test` (147.0s, `jobs=2`) + `npm run test:security` (135.4s, `jobs=2`) + `npm run deploy:test` (2.8s) + 临时目录审计（`run_my2rnhir_42ba95e4`, 328.8s） | `typecheck`/`build` 通过；定点测试（`dispatcher.test.js` + `dispatcher-modularization.test.js` 7/7 + `module-boundaries.test.js` 3/3）21 pass / 0 fail / 1 skipped；`npm test` 158 文件 **957 pass / 0 fail / 6 skipped**；`test:security` 115 文件 **727 pass / 0 fail / 5 skipped**；`deploy:test` **71/71 pass**；`leaked_temp_dirs = 0`；`dispatcher.ts` 瘦身至 **1,955 行（-75.2%）** |
| 2026-12-27 | `main`（P40 + BUG-011–BUG-019 全量安全与稳定性加固） | `npm run typecheck` + `npm run build` + `p40-review-bugfixes` (4/4) + `p40-agent-workflow-synergy` (4/4) + `p40-synergy-api` (1/1) + `web-ui-modularization` (4/4) + `node scripts/run-tests.mjs --security`（128 文件）+ `npm run test:runner`（16/16）+ `git diff --check` | 全部 9 项缺陷（3 P0 + 4 P1 + 2 P2）一次性修复完毕，128 文件安全门禁与新增回归测试全部通过，`BUG-020` 登记为独立架构重构跟踪项 |
