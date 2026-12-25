# KestrelDock Bug 与修复跟踪文档

> - **维护目的**：集中登记全库代码审查、自动化回归与现网运行态巡检中发现的缺陷、安全隐患与架构债务，跟踪修复分支、根因与验证证据。
> - **首次审查基线**：`v0.9.6` / `main@e19da1e`（2026-12-25，审查节点：`kdk-hub`）
> - **最新修复分支**：`refactor/dispatcher-batch3`（`dispatcher.ts` Batch 1–3 已全量验证并合入 `main`，**BUG-008 收官关闭**；前序 `fix/p0-review-bugs` 于 `a8bd03e`、`fix/p1-review-hardening` 于 `c50edfa`、`refactor/web-server-modularization` 于 `8a579cb`、`refactor/web-ui-modularization` 于 `649c0ff`、`refactor/state-store-repositories` + `refactor/state-store-batch2` 于 `01f7172`、`refactor/dispatcher-modularization` 于 `da005a9`、`refactor/dispatcher-batch2` 于 `ca93996` 合入 `main`）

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

## 3. 验证记录

| 日期 | 分支 / 提交 | 执行命令 | 结果摘要 |
| :--- | :--- | :--- | :--- |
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
