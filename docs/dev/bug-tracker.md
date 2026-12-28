# KestrelDock Bug 与修复跟踪文档

> - **维护目的**：集中登记全库代码审查、自动化回归与现网运行态巡检中发现的缺陷、安全隐患与架构债务，跟踪修复分支、根因与验证证据。
> - **首次审查基线**：`v0.9.6` / `main@e19da1e`（2026-12-25，审查节点：`kdk-hub`）
> - **当前跟踪基线**：`main`（已推送 GitHub 并发布 `v0.14.0` 标签提交 `4d13685`；Hub 与 4 台在线托管 VPS 已统一升级至 `v0.14.0`）
> - **开放跟踪项**：BUG-020（大文件架构拆分，Tracked）；其余 BUG-001–BUG-019、BUG-021–BUG-048 均已 Fixed/Closed（`P44.5` 多跳 `X-KestrelDock-Via`/`Hop` 硬化作为独立路线图跟进项）。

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
| **BUG-020** | P2 | 架构债务 | 核心模块单文件复杂度回升（`workflow-coordinator.ts` 4.9k、`mcp-server.ts` 3.3k、`task-execution-engine.ts` 3.3k），需在后续独立重构窗口拆分 | **Tracked** | `dispatcher/core/workflow-coordinator.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/core/dispatcher/task-execution-engine.ts` |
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

### BUG-020：超大核心文件复杂度债务（P2 · Tracked）

- **发现位置**：`dispatcher/core/workflow-coordinator.ts`（4,902 行）、`dispatcher/core/mcp-server.ts`（3,336 行）、`dispatcher/core/dispatcher/task-execution-engine.ts`（3,332 行）
- **规划**：在后续独立重构窗口将 `workflow-coordinator.ts` 阶段执行器与 `mcp-server.ts` 工具注册按领域拆分，避免与功能修复混杂。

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

---

## 3. 验证记录

| 日期 | 分支 / 提交 | 执行命令 | 结果摘要 |
| :--- | :--- | :--- | :--- |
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
