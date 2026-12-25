# KestrelDock Bug 与修复跟踪文档

> - **维护目的**：集中登记全库代码审查、自动化回归与现网运行态巡检中发现的缺陷、安全隐患与架构债务，跟踪修复分支、根因与验证证据。
> - **首次审查基线**：`v0.9.6` / `main@e19da1e`（2026-12-25，审查节点：`kdk-hub`）
> - **当前修复分支**：`fix/p0-review-bugs`

---

## 1. 状态总览

| Bug ID | 级别 | 类别 | 简要描述 | 状态 | 修复分支 / 关联文件 |
| :--- | :---: | :--- | :--- | :---: | :--- |
| **BUG-001** | P0 | 功能回归 | `installer.ts` 仍指向已迁走的 `docs/AGENT_SKILL.md`，破坏 Antigravity 插件安装与集成测试 | **Fixed** | `fix/p0-review-bugs` · `dispatcher/core/installer.ts` |
| **BUG-002** | P0 | 测试卫生 | `scripts/run-tests.mjs` 将 `TMPDIR` 指回仓库根目录且缺少信号清理，导致临时目录持续泄漏 | **Fixed** | `fix/p0-review-bugs` · `scripts/run-tests.mjs`, `scripts/run-tests.test.mjs`, `.gitignore` |
| **BUG-003** | P0 | 安全边界 | `remote-server.ts` 无条件信任 `X-Forwarded-*` 且 CORS 预检返回 `*`；`web/server.ts` 反代 HTTPS 漏发 `Secure` Cookie | **Fixed** | `fix/p0-review-bugs` · `dispatcher/core/remote-server.ts`, `dispatcher/web/server.ts` |
| **BUG-004** | P0 | 前端安全 | Dashboard 详情页直接赋值 `a.href` 并在 `previewAgentApiJson` 直接 `fetch(url)`，缺少协议与同源校验 | **Fixed** | `fix/p0-review-bugs` · `dispatcher/web/ui/shared-client.ts`, `dispatcher/web/ui.ts` |
| **BUG-005** | P0 | 稳定性 | Web Dashboard SSE 仅监听 `req.once('close')`，且 `handleGlobalSse` 缺少异步 `inFlight` 互斥锁 | **Fixed** | `fix/p0-review-bugs` · `dispatcher/web/server.ts` |
| **BUG-006** | P0 | 沙箱 / Linux | `linux-inference-broker.ts` 未校验 `AF_UNIX` 108 字节 `sun_path` 上限，在深层目录或隔离 `TMPDIR` 下触发 `EADDRINUSE` | **Fixed** | `fix/p0-review-bugs` · `dispatcher/platforms/linux-inference-broker.ts` |
| **BUG-007** | P1 | 文档漂移 | `docs/dev/roadmap.md` 参考路径残留旧版文档路径且顶部基线停留在 `v0.9.3` | **In Progress** | `fix/p0-review-bugs` 已修第 15 节路径，顶部基线与历史记录待下次 Roadmap 审计统一刷新 |
| **BUG-008** | P1 | 架构债务 | 核心模块单文件过度膨胀（前 9 文件占 ~40% 代码）、前端存在静默空 `catch {}`、全量测试串行耗时较长 | **Open** | 建议纳入 P1 专项重构与 runner 并发提速 |
| **BUG-009** | P1 | 现网运维 | 集群节点版本三代共存（0.9.4/0.9.5/0.9.6）、`mac-m5` 未托管、Linux 节点 `pi_worker` 降级、残留测试角色 `fair_queue_test/priority_worker` | **Open** | 建议通过 P26.7/P26.8 滚动升级与节点配置治理收敛 |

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

### BUG-007：`docs/dev/roadmap.md` 旧文档路径与基线漂移（P1 · In Progress）

- **发现位置**：`docs/dev/roadmap.md`
- **现象**：顶部基线停留在 `v0.9.3 / 5799de8`（当前已至 `v0.9.6 / e19da1e`），第 15 节及若干历史条目仍指向已迁移的旧路径（`docs/ARCHITECTURE.md`、`docs/AGENT_SKILL.md` 等）。
- **当前进展**：`fix/p0-review-bugs` 已修正第 15 节规范参考路径并在 `docs/dev/README.md` 挂载本跟踪文档；顶部基线与历史里程碑状态待下次 Roadmap 正式审计时同步刷新。

---

### BUG-008：巨型单文件架构债务、前端静默吞错与串行测试耗时（P1 · Open）

- **发现位置**：
  - `dispatcher/web/ui.ts`（9,036 行，含多处空 `catch {}`）
  - `dispatcher/core/dispatcher.ts`（7,870 行）
  - `dispatcher/core/state-store.ts`（4,588 行）
  - `dispatcher/web/server.ts`（3,945 行）
  - `scripts/run-tests.mjs`（153 个编译测试文件全串行执行，2 核 VPS 约耗时 4+ 分钟）
- **建议方案**：
  1. 延续 P18 模块化方向，将 `ui.ts` 剩余视图迁入 `dispatcher/web/ui/views/`，将 `web/server.ts` 拆分为 `auth.ts` + 领域路由模块。
  2. 将 `state-store.ts` 按表域拆为 Repository 模块，将 `dispatcher.ts` 剥离路由决策与审批协调器。
  3. 在 BUG-002 完成 `TMPDIR` 独立隔离的基础上，为 `scripts/run-tests.mjs` 增加可控文件级并发参数（如 `--jobs=2..4`）。

---

### BUG-009：现网集群版本分裂与运行态配置卫生（P1 · Open）

- **发现来源**：2026-12-25 `list_nodes(refresh=true, verbose=true)` 实时探针
- **现象**：
  1. 集群存在 3 个版本并存：`kdk-hub` / `nanjing-vps` / `shanghai-vps` 为 `0.9.6`，`gcp-us` / `tokyo-vps` 为 `0.9.5`，`mac-m5` 为 `0.9.4` 且 `deployment_runtime.managed = false`。
  2. Linux 节点（`kdk-hub`、`nanjing-vps`、`shanghai-vps`、`gcp-us`、`tokyo-vps`）的 `pi_worker` 均处于 `degraded_fallback`（`available: false`）。
  3. `kdk-hub` 与 `mac-m5` 存在测试残留角色 `fair_queue_test/priority_worker`；`kdk-hub` 主目录下存在停留在初始提交 `65741cc` 的废弃克隆 `/home/ubuntu/dailyworks/KestrelDock`。
- **建议方案**：推进 `gcp-us`/`tokyo-vps` 升至 `v0.9.6`，推进 `mac-m5` 托管化改造（P26.8）并接入 `fleet-rollout-scheduler.ts`（P26.7），清理测试残留角色与废弃目录。

---

## 3. 验证记录

| 日期 | 分支 / 提交 | 执行命令 | 结果摘要 |
| :--- | :--- | :--- | :--- |
| 2026-12-25 | `main@e19da1e`（修复前基线） | `npm run typecheck` + `npm test` + `npm run deploy:test` | `typecheck` 通过；`deploy:test` 71/71 通过；`npm test` 捕获 `installer.test.js` 1 项失败（BUG-001）；仓库根残留 19 个临时目录（BUG-002） |
| 2026-12-25 | `fix/p0-review-bugs`（初次全量回归） | `npm run typecheck` + `npm test` + `npm run deploy:test` + 临时目录审计 | `typecheck` 通过；`npm test` 926/935 通过（3 fail 暴露 BUG-006 Linux `AF_UNIX` 108B 截断，6 platform-skipped）；`deploy:test` 71/71 通过；`leaked_temp_dirs = 0` |
| 2026-12-25 | `fix/p0-review-bugs`（最终全绿验证） | `npm run typecheck` + `npm test` + `npm run deploy:test` + 临时目录审计（`run_my2ec600_5371eb23`，255.0s） | `typecheck` 通过；`npm test` 154 个测试文件 **929 pass / 0 fail / 6 skipped**（含 `scripts/run-tests.test.mjs` 14/14 与 `p0-review-hardening.test.ts` 3/3）；`deploy:test` **71/71 pass**；`leaked_temp_dirs = 0` |
