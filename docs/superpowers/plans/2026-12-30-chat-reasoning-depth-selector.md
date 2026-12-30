# Chat Reasoning Depth Selector Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让用户在聊天输入框按消息选择思考深度（默认/关闭/轻量/均衡/深度），底层真实传递 `reasoning_effort` 给本地 omlx 模型、保护输出 token 预算并让提案 LLM 汇总继承该档位。

**Architecture:** 复用现有 `ReasoningMode` 枚举与 `DispatchRequest` 顶层字段，`policy.ts` 白名单校验后随请求透传至 `executeTaskLifecycle`，在 `execCtx.capability` 做纯函数覆盖；`OmlxBackend` 补发 `reasoning_effort`；前端 `OmniComposer` 下拉通过 `/api/agent-chat/send` 传递并用 localStorage 记忆，助手气泡显示档位徽标。

**Tech Stack:** TypeScript (`node:sqlite` 无关)、Node `node:test`、Preact (`web/`)、Vite。

**Spec:** `docs/superpowers/specs/2026-12-30-chat-reasoning-depth-selector-design.md`

## Global Constraints

- **提交与推送已获用户明确授权**：全部任务完成且完整 `npm test` 通过（退出码 0）、真实 API 验收通过、服务重启验证后，执行一次 `git add` + `git commit`（不得绕过 pre-commit）+ `git push origin main`。中途任务步骤不做 commit。
- 不修改全局默认 `~/.kestreldock/backends.yaml`（默认档保持 `'off'`，向后兼容）；不新增 npm 依赖。
- TypeScript `strict: true` + `noUncheckedIndexedAccess: true`：索引访问用可选链/`??` 兜底。
- 本地命令管道若接 `tail`/`grep`，必须 `set -o pipefail`；Edit 与依赖该 Edit 的构建/测试 Bash 分开执行。
- 使用现有 `ReasoningMode`（`dispatcher/core/types.ts:31`，值为 `'off' | 'low' | 'medium' | 'high'`），不重复定义 union。

## Review Focus

1. **非法 `reasoning_mode`（如 `'ultra'` 或非字符串）**：HTTP `/api/agent-chat/send` 返回 400；底层 `validateDispatchRequest` 抛 `PolicyViolationError`，不静默透传给模型 → Task 1、Task 3 测试。
2. **`reasoning_mode: 'off'` 与未指定（默认）**：都必须保持原 `max_output_tokens` 不变且 `OmlxBackend` 发 `enable_thinking: false`（`off`）/不发 `reasoning_effort`（未指定）→ Task 1、Task 2 测试。
3. **小上下文模型的非 off 档位**：`max_context_tokens` 较小（如 32768）时输出预算提升不能超过上下文 75%，且绝不把原有更大的 `max_output_tokens` 调小 → Task 2 `applyReasoningModeOverride` 测试。
4. **无委派工具参与或非子任务汇总场景**：提案 direct_write 确定性回复仍不调用 LLM 汇总；LLM 汇总（`inline` 或非 direct 通道）继承父请求 `reasoning_mode`，父请求缺失时正常不带 → Task 2 测试。
5. **前端刷新/换助手后的默认状态**：localStorage 无值或存了非法字符串时安全回退为 `''`（跟随默认），不带着脏值发请求 → Task 4 纯函数测试。

---

### Task 1: `reasoning_mode` 字段校验与 OmlxBackend `reasoning_effort` 透传

**Files:**
- Modify: `dispatcher/core/types.ts`（`DispatchRequest` 行 725-755）
- Modify: `dispatcher/core/policy.ts`（`ALLOWED_TOP_LEVEL_FIELDS` 行 234-251、`validateDispatchRequest` 校验与返回 `request` 行 794-815）
- Modify: `dispatcher/backends/omlx.ts`（`translateReasoningParams`）
- Test: `tests/unit/reasoning-mode-dispatch.test.ts`（新建）

**Interfaces:**
- Produces: `DispatchRequest.reasoning_mode?: ReasoningMode`；`OmlxBackend` 对 `'low'|'medium'|'high'` 返回 `{ reasoning_effort: reasoningMode, chat_template_kwargs: { enable_thinking: true, reasoning_effort: reasoningMode } }`，对 `'off'` 返回 `{ chat_template_kwargs: { enable_thinking: false } }`，未指定返回 `{}`。

- [ ] **Step 1: 写失败测试**
在 `tests/unit/reasoning-mode-dispatch.test.ts`：
- `validateDispatchRequest({ role: role.id, task: 't', reasoning_mode: 'high' }, role, { defaultWorkspace: tmpDir, maxWaitSeconds: 25 })` → `request.reasoning_mode === 'high'`；对 `'off'|'low'|'medium'` 同样断言通过。
- `reasoning_mode: 'ultra'` 或 `123` → `assert.throws(..., PolicyViolationError)`（code `'invalid_request'`）；不传时 `request.reasoning_mode === undefined`。
- 子类实例化 `class TestOmlx extends OmlxBackend { public expose(m?: ReasoningMode) { return this.translateReasoningParams(m); } }`（`BackendConfig` 最小字段 `{ driver: 'omlx_openai', base_url: 'http://127.0.0.1:8800', ... }` 参照 `tests/unit/` 现有 backend 测试）→ 断言 `'off'` 为 `{ chat_template_kwargs: { enable_thinking: false } }`，`'high'` 含顶层 `reasoning_effort === 'high'` 且 `chat_template_kwargs.reasoning_effort === 'high'`、`enable_thinking === true`。

- [ ] **Step 2: 跑测试确认 RED**
Run: `npx tsc -p tsconfig.json`（预期编译失败：`reasoning_mode` 不在 `DispatchRequest` 上）。

- [ ] **Step 3: 最小实现**
- `types.ts` `DispatchRequest` 加 `reasoning_mode?: ReasoningMode;`（`ReasoningMode` 已在同文件定义）。
- `policy.ts` `ALLOWED_TOP_LEVEL_FIELDS` 加 `'reasoning_mode'`；在 `timeout_seconds` 校验前加枚举校验（非法抛 `PolicyViolationError('invalid_request', '"reasoning_mode" must be one of off, low, medium, high')`）；`const request: DispatchRequest = { ... }` 中加 `...(record['reasoning_mode'] !== undefined ? { reasoning_mode: record['reasoning_mode'] as ReasoningMode } : {})`（`ReasoningMode` type import 若未有则补入 policy 类型导入）。
- `omlx.ts` 按接口实现 `reasoning_effort` 透传（不再忽略推理档位；`_thinkingBudget` 保持不用，因为本地实测 `reasoning_effort` 有效）。

- [ ] **Step 4: 跑测试确认 GREEN**
Run: `set -o pipefail; npm run build > /tmp/kdk-r1.log 2>&1 && node --test dist/tests/unit/reasoning-mode-dispatch.test.js dist/tests/role-policy/policy.test.js 2>&1 | tail -12`
Expected: 全 PASS，退出码 0。

---

### Task 2: 执行层 `applyReasoningModeOverride` 与提案汇总继承

**Files:**
- Create: `dispatcher/core/reasoning-override.ts`
- Modify: `dispatcher/core/dispatcher/task-execution-engine.ts`（`executeTaskLifecycle` 的 `execCtx` 构造前，行 2589 附近 `capability,` 改为覆盖值）
- Modify: `dispatcher/core/subagent-proposal-service.ts`（`executeApproved` 的 LLM 汇总 `dispatchTask` 请求构造处，行 401-419 附近）
- Test: `tests/unit/reasoning-override.test.ts`（新建）

**Interfaces:**
- Produces: `export function applyReasoningModeOverride(capability: CapabilityBinding | undefined, reasoningMode: ReasoningMode | undefined): CapabilityBinding | undefined`（`CapabilityBinding` 来自 `./types.js`）。
- 规则：`reasoningMode === undefined || !capability` 原样返回 `capability`；否则返回新对象 `{ ...capability, reasoning_mode: reasoningMode, ...(reasoningMode !== 'off' ? { max_output_tokens: Math.max(capability.max_output_tokens, Math.min(32768, Math.floor(capability.max_context_tokens * 0.75))) } : {}) }`（此公式保证绝不缩小原预算，又不超过上下文 75%；Spec §4.3 的微调决定记台账）。

- [ ] **Step 1: 写失败测试**
`tests/unit/reasoning-override.test.ts`：
- 纯函数测试：base `{ max_output_tokens: 16384, max_context_tokens: 65536, reasoning_mode: 'off' }` → `'high'` 得 `{ reasoning_mode: 'high', max_output_tokens: 32768 }`；`'off'` 得 `max_output_tokens: 16384`；未传 `reasoningMode` 返回同一引用；小上下文 `max_context_tokens: 24000` 时 `max_output_tokens === 18000`（`floor(24000*0.75)` 且 `> base` 的情况另测：base `20000` 时不被缩成 18000）。
- 提案汇总继承测试（在 `subagent-file-channel-execution.test.ts` 追加一条测试，复用其 `setup(t)` 夹具）：建一个 `selectionMode: 'multi'` 普通提案（避免走 direct_write 确定性分支，或选 `kimi_code_write` 项），在 fake store 里让 `getTask(proposal.parentRunId)` 返回 `requestJson: JSON.stringify({ reasoning_mode: 'high' })`（在现有测试里给 `fakeStore` 增加 `getTask` 对 `parentRunId` 的父任务映射支持或在新测试内构造最小 fake store）；批准 `kimi_code_write` 子项后断言 `synthCall.req.reasoning_mode === 'high'`。
- 用 `executeTaskLifecycle` 不可直调（私有），所以 `task-execution-engine.ts` 接入用源码断言（读源码确认 `applyReasoningModeOverride` 在 `execCtx` 的 `capability` 处被调用）+ 本计划 Task 4 真实 API 验收兜底。

- [ ] **Step 2: 跑测试确认 RED**
Run: `set -o pipefail; npx tsc -p tsconfig.json && node --test dist/tests/unit/reasoning-override.test.js dist/tests/unit/subagent-file-channel-execution.test.js 2>&1 | grep -E "✔|✖|ℹ (pass|fail)"`
Expected: 新测试 FAIL（模块不存在或 `req.reasoning_mode` 为 undefined）。

- [ ] **Step 3: 最小实现**
- 新建 `dispatcher/core/reasoning-override.ts` 实现上述纯函数。
- `task-execution-engine.ts` 导入该函数，在 `const execCtx: WorkerExecutionContext = {` 前计算 `const effectiveExecCapability = applyReasoningModeOverride(capability, request.reasoning_mode);` 并把 `execCtx` 中的 `capability,` 改为 `capability: effectiveExecCapability,`（确认后续使用 `capability` 给 adapter 的只有 `execCtx`；若有同函数内 `capability!` 非空断言处保持一致——检查 `task-execution-engine.ts` 中 `execCtx` 之后对 `capability` 的引用，若 `postPipeline` 等使用同一值无副作用则不改它们，因为这里主要供 adapter 的 LLM 调用）。
- `subagent-proposal-service.ts` 的汇总 `dispatchTask({ role: proposal.parentRole, ..., task: synthPrompt, ... })` 中加：
  `...(() => { const raw = this.deps.stateStore.getTask(proposal.parentRunId)?.requestJson; const rm = raw ? (JSON.parse(raw) as Record<string, unknown>)['reasoning_mode'] : undefined; return rm === 'off' || rm === 'low' || rm === 'medium' || rm === 'high' ? { reasoning_mode: rm } : {}; })()`（包在 try/catch 小 helper 函数里，避免 JSON.parse 抛错）。

- [ ] **Step 4: 跑测试确认 GREEN**
Run: `set -o pipefail; npm run build > /tmp/kdk-r2.log 2>&1 && node --test dist/tests/unit/reasoning-override.test.js dist/tests/unit/subagent-file-channel-execution.test.js 2>&1 | tail -12`
Expected: 全 PASS。

---

### Task 3: `/api/agent-chat/send` 与 `sendChatMessage` 透传与气泡元数据

**Files:**
- Modify: `dispatcher/web/routes/teams.ts`（`POST /api/agent-chat/send` 行 498-532）
- Modify: `dispatcher/core/agent-team-service.ts`（`dispatchAndAwaitMember` 行 511-571、`sendChatMessage` 行 1388-1494、助手回复 `metadata` 行 1640-1655）
- Test: `tests/unit/reasoning-mode-chat-api.test.ts`（新建，参照 `tests/unit/chat-file-attachments.test.ts` 中 mock `WebRouteContext` 调真实路由的做法）

**Interfaces:**
- `sendChatMessage` 入参新增可选 `reasoningMode?: ReasoningMode`；HTTP body 字段名 `reasoning_mode`。

- [ ] **Step 1: 写失败测试**
`tests/unit/reasoning-mode-chat-api.test.ts`：构造 `ctx`（`req.method='POST'`、`url` 与 `pathname='/api/agent-chat/send'`、mock `readJsonBody` 需要的流——参照 `chat-file-attachments.test.ts` 用 `Readable.from([Buffer.from(JSON.stringify(body))])` 作 `req`），`dispatcher.agentTeams.sendChatMessage` 用假函数记录入参并返回 `{ threadId: 't1', userMessage: {}, assistantMessage: {} }`：
- body `reasoning_mode: 'high'` → 路由返回 200，`sendChatMessage` 收到 `input.reasoningMode === 'high'`。
- body `reasoning_mode: 'ultra'` → 路由返回 400（状态码断言 `payload.status === 400`），且 `sendChatMessage` 未被调用。
- 不传 `reasoning_mode` → 正常 200 且不传非法值。
- 气泡 metadata：源码断言或最小调用验证 `agent-team-service.ts` 中 `metadata` 写入包含 `reasoningMode: input.reasoningMode`（读源码断言字符串 `...(input.reasoningMode ? { reasoningMode: input.reasoningMode } : {})`）。

- [ ] **Step 2: 跑测试确认 RED**
Run: `set -o pipefail; npx tsc -p tsconfig.json && node --test dist/tests/unit/reasoning-mode-chat-api.test.js 2>&1 | grep -E "✔|✖|ℹ (pass|fail)"`
Expected: FAIL（`sendChatMessage` 未收到 `reasoningMode` / `'ultra'` 未被 400 拦截）。

- [ ] **Step 3: 最小实现**
- `teams.ts` 在 `sendChatMessage({...})` 前校验：`const rm = body['reasoning_mode']; if (rm !== undefined && rm !== 'off' && rm !== 'low' && rm !== 'medium' && rm !== 'high') { sendJson(res, 400, { error: { code: 'invalid_request', message: 'reasoning_mode must be off, low, medium, or high' } }); return true; }`，并在调用参数中加 `...(rm ? { reasoningMode: rm } : {})`。
- `agent-team-service.ts`：`dispatchAndAwaitMember` `params` 加 `reasoningMode?: ReasoningMode`；`dispatchTask` 请求对象加 `...(params.reasoningMode ? { reasoning_mode: params.reasoningMode } : {})`；`sendChatMessage` 入参加 `reasoningMode?: ReasoningMode` 并在调用 `dispatchAndAwaitMember` 时传 `...(input.reasoningMode ? { reasoningMode: input.reasoningMode } : {})`；主回复 `metadata` 加 `...(input.reasoningMode ? { reasoningMode: input.reasoningMode } : {})`（若团队路径也调用 `dispatchAndAwaitMember` 不传即默认不受影响）。

- [ ] **Step 4: 跑测试确认 GREEN**
Run: `set -o pipefail; npm run build > /tmp/kdk-r3.log 2>&1 && node --test dist/tests/unit/reasoning-mode-chat-api.test.js 2>&1 | tail -10`
Expected: 全 PASS。

---

### Task 4: 前端下拉框、气泡徽标、全量回归、重启与真实 E2E 验收 + Git 固化推送

**Files:**
- Modify: `web/src/features/chat/OmniComposer.tsx`（`OmniSubmitPayload`、state、下拉 UI）
- Modify: `web/src/App.tsx`（`handleOmniSubmit` agent 分支 `api.sendChatMessage` 调用）
- Modify: `web/src/lib/api.ts`（`sendChatMessage` payload 类型加 `reasoning_mode`）
- Modify: `web/src/lib/subagent-cards.ts`（纯函数 `normalizeReasoningModeSetting` 与 `reasoningModeBadgeLabel`）
- Modify: `web/src/components/ConversationStage.tsx`（气泡头部 `groupBadge` 旁渲染档位徽标）
- Test: `tests/unit/reasoning-mode-selector-ui.test.ts`（新建，用 VM `loadPure` 测纯函数 + 组件源码断言）

**Interfaces:**
- `OmniSubmitPayload` 新增 `reasoningMode?: ReasoningModeValue`（`web` 侧导出 `export type ReasoningModeOption = '' | 'off' | 'low' | 'medium' | 'high'` 或在 `OmniComposer` 内用联合类型）。
- `subagent-cards.ts` 纯函数（无运行时 import）：
  - `export function normalizeReasoningModeSetting(raw: string | null | undefined): '' | 'off' | 'low' | 'medium' | 'high'`（仅 `'off'|'low'|'medium'|'high'` 原样返回，其余包括 `null`/`undefined`/`'ultra'` 返回 `''`）。
  - `export function reasoningModeBadgeLabel(mode: unknown, lang: string): string`（`'off'` → `'思考：关闭'`，`'low'` → `'思考：轻量'`，`'medium'` → `'思考：均衡'`，`'high'` → `'思考：深度'`，其余/英文对应标签，空或未知返回 `''`）。

- [ ] **Step 1: 写失败测试**
`tests/unit/reasoning-mode-selector-ui.test.ts`：VM `loadPure('web/src/lib/subagent-cards.ts')` 断言上述两个纯函数全部边界值；读源码断言：
- `OmniComposer.tsx` 含 `data-reasoning-mode-select`、`localStorage`、`reasoningMode:` 字段；
- `App.tsx` 中 `sendChatMessage` payload 拼接包含 `reasoning_mode`；
- `ConversationStage.tsx` 调用 `reasoningModeBadgeLabel`；
- `api.ts` `sendChatMessage` 类型含 `reasoning_mode`。

- [ ] **Step 2: 跑测试确认 RED**
Run: `set -o pipefail; npx tsc -p tsconfig.json && node --test dist/tests/unit/reasoning-mode-selector-ui.test.js 2>&1 | grep -E "✔|✖|ℹ (pass|fail)"`
Expected: FAIL。

- [ ] **Step 3: 最小实现**
- `subagent-cards.ts` 追加两个纯函数。
- `OmniComposer.tsx`：
  - `OmniSubmitPayload` 加 `reasoningMode?: 'off' | 'low' | 'medium' | 'high'`；从 `subagent-cards` 导入 `normalizeReasoningModeSetting`（它是纯函数，但组件打包用 Vite 无限制）。
  - state：`const [reasoningSetting, setReasoningSetting] = useState<string>(() => normalizeReasoningModeSetting(typeof localStorage !== 'undefined' ? localStorage.getItem('kdk_composer_reasoning_mode') : null));`
  - `handleSend` 的 `onSubmit` 中加 `...(reasoningSetting ? { reasoningMode: reasoningSetting as 'off' | 'low' | 'medium' | 'high' } : {})`。
  - 在 `{effectiveMode === 'agent' && (允许委派 label)}` 之后渲染 `<select class="compact-select" data-reasoning-mode-select title={zh ? '选择本次消息的思考深度（主要作用于本地推理模型）' : 'Reasoning depth for this message (local reasoning models)'} value={reasoningSetting} onChange={(e) => { const v = normalizeReasoningModeSetting((e.currentTarget as HTMLSelectElement).value); setReasoningSetting(v); try { localStorage.setItem('kdk_composer_reasoning_mode', v); } catch {} }}>`，选项 `''`(思考：默认)/`'off'`/`'low'`/`'medium'`/`'high'` 按 Spec §4.1 文案。
- `App.tsx` `handleOmniSubmit` agent 分支（找到 `allow_runtime_delegation` 那一行所在的 `api.sendChatMessage` 调用）加 `...(payload.reasoningMode ? { reasoning_mode: payload.reasoningMode } : {})`。
- `web/src/lib/api.ts` `sendChatMessage` payload 加 `reasoning_mode?: 'off' | 'low' | 'medium' | 'high';`。
- `web/src/components/ConversationStage.tsx` 在气泡头部 `{groupBadge && ...}` 附近加 `{m.role !== 'user' && reasoningModeBadgeLabel(metaObj['reasoningMode'], lang) && (<span class="status-chip" data-reasoning-badge>{reasoningModeBadgeLabel(metaObj['reasoningMode'], lang)}</span>)}`（并导入该函数）。

- [ ] **Step 4: 全量类型检查、测试与构建确认全绿**
Run: `npm run typecheck && npm test`
Expected: 退出码 0（与上次一样 0 失败）。

- [ ] **Step 5: 重启服务与真实 API 验收**
- 重启 `com.kestreldock.serve`（launchctl kickstart）与 `kdk web`（kill 旧 PID + `nohup /opt/homebrew/bin/node /opt/homebrew/bin/kdk web` 按原 cwd 与 `/private/tmp/kestreldock-web.log` 重启）。
- 通过 `POST http://127.0.0.1:8787/api/agent-chat/send` 发一条小测试消息给 `general-assistant`（`message: '简单回答：9.11 和 9.9 哪个大？只给结论。'`、`reasoning_mode: 'high'`、`allow_runtime_delegation: true`），断言：
  - HTTP 200；对应子任务 `request.json`（或 DB `request_json`）含 `reasoning_mode: 'high'`；
  - `~/.kestreldock/runs/<taskRunId>/worker.log` 含 `reasoning=` 且数值 > 0（或 finish 正常），证明真实思考已开启；
  - 助手回复 `metadata.reasoningMode === 'high'`。
- 验证一次非法值 `reasoning_mode: 'bogus'` POST 返回 HTTP 400。

- [ ] **Step 6: Git commit 与 push（用户已明确授权）**
- 确认 `git status --short` 只有本次预期文件（含新 spec 与 plan 文档）。
- `git add` 相关文件 → `git commit`（conventional message `feat(chat): add per-message reasoning depth selector with real omlx reasoning_effort`，让 pre-commit 的 typecheck+build 自然跑过）→ `git push origin main` → 再次核对 `git status --short --branch` 与 `origin/main` 同步。
