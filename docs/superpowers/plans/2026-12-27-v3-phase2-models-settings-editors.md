# V3 Phase 2 模型与设置完整编辑器 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 v3 `SettingsWorkbench` 中原生实现完整 Backends（Key 池/探测/模型目录/能力绑定）、Workers（CRUD/auth_check/分级测试/批量绑定）与 MCP（预设/启停/工具缓存/完整表单）管理，使功能与字段对齐 v2，同时零静默丢密钥、零误清绑定。

**Architecture:** Preact 原生函数组件放在 `web/src/features/settings/{models,workers,mcp}/`，所有表单转换、校验、payload 合并逻辑放进零运行时 import 的纯 TS 模型文件（`import type` only），用 `ts.transpileModule` + `vm` 单测覆盖；HTTP 调用统一走 `web/src/lib/api.ts` 的 `api` 对象。`SettingsWorkbench` 负责标签路由、数据加载与弹窗编排，保留 `projects` tab 与全部旧版跳转链接至 Phase 4B。

**Tech Stack:** TypeScript, Preact 10 hooks, Vite, Node `node:test` + `ts.transpileModule` + `vm`。禁止新增任何 npm 依赖。

**Spec:** `docs/superpowers/specs/2026-12-27-v3-full-parity-replace-v2-design.md`（§2.5 Backends/Workers/MCP、§3 决策 2–5、§4 Phase 2 P2-A/P2-B/P2-C；其中 §2.5 行 217 的“Escape-hatch links stay until P4B”明确覆盖行 130 的提前删链接措辞，本计划遵循行 217）。

## Global Constraints

- 纯模型文件（`backend-form-model.ts`、`worker-form-model.ts`、`mcp-server-form-model.ts`、`api-error.ts`）**禁止任何运行时 `import`**，只允许 `import type`；单测通过 `require` 抛错的 `vm` 沙箱加载以强制保证。
- 新单测统一写入 `tests/unit/dashboard-v3-phase2-models.test.ts`，并在 Task 1 将其编译后路径 `'unit/dashboard-v3-phase2-models.test.js'` 加入 `scripts/run-tests.mjs` 的 `SECURITY_TEST_FILES`（紧跟 `'unit/dashboard-v3-phase1-models.test.js'` 后），确保普通与 `--security` 套件都执行。
- **不新增 npm 依赖**；沿用 `web/src/styles/shell.css` 与 `tokens.css` 既有类（`inline-card`、`entity-card`、`grid-cards`、`field-group/field-label/field-input/field-select/field-textarea`、`agent-form-grid`、`pill-btn`、`status-chip`、`kdk-modal-backdrop`、`kdk-modal-card`、`mono`）。
- **Escape-hatch links 保留到 Phase 4B**：不删除 `SettingsWorkbench` 顶栏 `高级编辑 (旧版) ↗`、projects tab 内 `管理 Token / 配对 ↗`、Fleet 或顶栏 `/legacy` 链接；`projects` tab 保持可用。`SettingsTab` 仍为 `'models' | 'workers' | 'mcp' | 'projects'`。
- `SettingsWorkbenchProps` 保持现有 props 签名不变（`lang, mcpServers, projects, onRefresh, requestedTab?: { tab: SettingsTab; nonce: number; highlightCapability?: string }`），不破坏 `App.tsx` 挂载。
- 后端契约已核实（实现时不得偏离）：
  - `PUT /api/backends/:name` 与 `POST /api/backends` 都进 `backendStore.saveBackend`；`is_local` 非 boolean 落 `false`（**永远传 boolean**）；`api_key_env` 非 string 不写入（**永远传 string，`''` 表示清除**）；`api_key` 空/缺省保留原密钥、`clear_api_key: true` 才清除；`api_keys` 数组按 `id` 匹配 `existingUser.api_keys` 保留密钥；`models` 不传时保留原 `models`（传 `[]` 会清空）；`PUT /api/backends/config` 的 `fallbacks: []` 清空回退、省略 `fallbacks` 保留原值，`role_policy_overrides` 省略则保留。
  - `GET /api/backends` 不带 `probe=1` 时 `backend.health` 恒为 `null`；发现模型来源是 `backend.models[].id` ∪ `backend.health.models`（仅 `?probe=1`）∪ `/test` 返回的 `models: string[]` ∪ `pool_health.models[].model_id`。
  - Worker `PUT /api/workers/:id` 字段名为 `timeout_seconds`（非 `timeout`）、`model_id`（非 `model`）；`backend`/`model_id` 传 `null` 才清除（省略则 `?? existing` 保留旧值）；`env` 传 `{}` 才清空（省略则 `existing` 保留）；`auth_check` 全空时传 `null` 清空；`inference_mode` schema 枚举仅 `'kdk_backend' | 'local_backend' | 'self_managed_cloud'`，编辑 `unclassified_legacy` 时不发送 `inference_mode` 键。
  - 后端 `test` 类接口在探测失败时返回 **HTTP 400 + `{ ok: false, error: string, latencyMs?, models?, ... }`**；需通过 `apiJsonResult` 透传给调用方读取（而非抛出丢失 `models`/`latencyMs` 的 Error）。
- 每个 Task 提交前必须通过 `npm run typecheck`（含 `tsc --noEmit -p web/tsconfig.json`；`npm run build` 不做前端 typecheck）与该 Task 单测。
- 测试辅助约定：新表单/卡片根节点带 `data-*` 属性（`data-backend-editor`、`data-backend-card`、`data-capability-bindings-panel`、`data-capability-row={cap}`、`data-model-catalog`、`data-worker-editor`、`data-worker-card`、`data-worker-bind`、`data-mcp-manager`），弹窗用根级 `kdk-modal-backdrop` 模式。

## Review Focus

1. **已存后端留空密钥保存导致丢密钥/丢 env 绑定/清空模型列表**：用户只改 `base_url` 或开关 Key 行时，`api_key` 绝不预填或提交 `api_key_masked`，`api_key_env` 原样提交，`api_keys` 保留原 `id` 且空 `api_key` 不提交明文/掩码，`is_local` 保持原值，`models` 不出现在保存 body 中（Task 2 单测钉死）。
2. **能力绑定保存误删其它槽位、fallbacks 或 `role_policy_overrides`，或空槽位触发后端 `model_id min(1)` 报错**：`buildBindingsSavePayload` 跳过 `backend` 或 `model_id` 为空的草稿行、不发送 `role_policy_overrides`、对非空行完整保留 fallbacks；`bindModelToCapability` 从传入的最新 bindings 合并并保留被覆盖槽位原有的 `reasoning_mode` 与 `fallbacks`（Task 2 单测钉死；Task 3 组件在快速绑定前先 `await api.getBackends()` 拉最新快照再合并）。
3. **Worker 切换 `inference_mode` 或清空 env/auth_check 后残留旧配置导致后端 400 或静默回滚**：从 `local_backend` 切到 `kdk_backend`/`self_managed_cloud` 时 body 必带 `backend: null, model_id: null`，`kdk_backend` 强制 `use_node_backend_proxy: true` 且不带 `backend` 字符串，`local_backend` 强制 `network_policy: 'local_only'` 且要求 `backend`+`modelId` 非空；`envText` 清空时 `body.env` 为 `{}`；`auth_check` 全字段空时 `body.auth_check` 为 `null`（Task 4 单测钉死）。
4. **后端/Worker/MCP 连接测试失败（HTTP 400 且 `error` 为字符串）时 UI 只显示笼统错误或误报成功**：`shouldReturnProbeBody` 让带 `ok: boolean` 的探测响应透传，卡片结果横幅明确按 `ok === true`（Worker L3 还需 `liveOk !== false`）判定成功并展示 `latencyMs` / `models.length` / `error`（Task 1 单测钉死 `shouldReturnProbeBody`）。
5. **MCP 数值框被清空或从预设新建时参数丢失/串默认值**：清空 `idle_ttl_seconds` 落 `600`（而非 `0`），清空 `max_concurrency`/`tool_timeout_seconds` 落 `2`/`180`，用户显式填 `0` 的 `idle_ttl_seconds` 仍保留 `0`；预设 `args` 含空格元素完整往返（Task 6 单测钉死）。

---

### Task 1: `api.ts` 类型扩展、REST 封装与 `apiJsonResult` 探测透传

**Files:**
- Modify: `web/src/lib/api-error.ts`
- Modify: `web/src/lib/api.ts`（`BackendSummary` 74–84、`WorkerSummary` 86–97、`McpServerSummary` 210–230、`saveMcpServer`/`getMcpServers` 784–797、`getBackends`/`testBackend`/`probeBackendModels`/`getWorkers`/`testWorker`/`testMcpServer` 972–999 区域）
- Modify: `scripts/run-tests.mjs:18`（`SECURITY_TEST_FILES` 中 `'unit/dashboard-v3-phase1-models.test.js'` 后插入一行）
- Test: `tests/unit/dashboard-v3-phase2-models.test.ts`（新建，含 Phase 1 同款 `loadPureTsModule` 辅助函数）

**Interfaces:**
- Consumes: 现有 `apiJson`、`buildApiError`、`api.getRoleGroups()`。
- Produces（后续 Task 全部依赖这些精确签名）:
  - `shouldReturnProbeBody(parsed: unknown, status: number): boolean`（在 `api-error.ts`）— 当 `status >= 400 && parsed !== null && typeof parsed === 'object' && typeof (parsed as {ok?:unknown}).ok === 'boolean'` 时返回 `true`。
  - `api-error.ts` 导出 `ApiProbeResult` 或在 `api.ts` 定义 `export interface BackendTestResult { ok?: boolean; backend?: string; driver?: string; baseUrl?: string; latencyMs?: number; models?: string[]; error?: string; [key: string]: unknown }`。
  - 新增导出类型（字段全部可选除非注明必填）：
    - `BackendModelEntrySummary { id: string; label?: string; enabled?: boolean; priority?: number; supports_tools?: boolean; max_context_tokens?: number; max_output_tokens?: number }`
    - `BackendApiKeyView { id: string; label?: string; enabled?: boolean; has_api_key?: boolean; api_key_masked?: string; api_key_env?: string | null; api_key_env_set?: boolean; rpm_limit?: number | null }`
    - `BackendHealthInfo { ok?: boolean; backend?: string; driver?: string; baseUrl?: string; latencyMs?: number; models?: string[]; error?: string }`
    - `BackendProbeConfigView { enabled?: boolean; interval_seconds?: number; skip_if_recently_used_sec?: number; check_tool_calling?: boolean; timeout_ms?: number }`
    - `ModelHealthSnapshotView { backend: string; model_id: string; enabled?: boolean; status?: string; latency_ms?: number | null; supports_tools?: boolean | null; circuit_state?: string; error?: string | null; verification_state?: string }`
    - `KeyHealthSnapshotView { backend: string; key_id: string; label?: string; enabled?: boolean; status?: string; cooldown_until?: string | null; consecutive_failures?: number; last_error?: string | null }`
    - `CapabilityFallbackView { backend: string; model_id: string; reasoning_mode?: string; thinking_budget?: number; max_context_tokens?: number; max_output_tokens?: number }`
    - `CapabilityBindingView { backend: string; model_id: string; reasoning_mode?: string; max_context_tokens?: number; max_output_tokens?: number; thinking_budget?: number; fallbacks?: CapabilityFallbackView[] }`
    - `McpServerPresetSummary { id: string; title?: string; category?: string; description?: string; envHints?: string[]; config?: Record<string, unknown> }`
    - `WorkerPresetSummary { id: string; title?: string; description?: string; envHints?: string[]; config?: Record<string, unknown> }`
  - 扩展 `BackendSummary`：保留原有可选键，将 `models?: string[]` 改为 `models?: BackendModelEntrySummary[]`（已 grep 确认 `web/src` 无人把 `bk.models` 当 `string[]` 用），新增 `health_check?: string; api_key_env?: string | null; api_key_env_set?: boolean; api_keys?: BackendApiKeyView[]; key_strategy?: 'round_robin' | 'failover' | string; compat?: { send_chat_template_kwargs?: boolean; send_response_format?: boolean }; probe?: BackendProbeConfigView; source?: 'profile' | 'user' | 'override' | string; health?: BackendHealthInfo | null; capabilities?: Record<string, unknown>`。
  - 扩展 `WorkerSummary`：新增 `description?: string; command?: string; args?: string[]; prompt_mode?: 'arg' | 'stdin' | string; output_mode?: 'text' | 'claude_json' | 'codex_jsonl' | string; env?: Record<string, string>; auth_check?: { acp_args?: string[]; acp_timeout_ms?: number; env_any?: string[]; files_any?: string[]; status_command?: string[]; cache_ttl_ms?: number; auth_hint?: string } | null; backend?: string | null; model_id?: string | null; use_node_backend_proxy?: boolean; network_policy?: string; use_os_sandbox?: boolean; fallback_to_builtin?: boolean; fallback_on_error?: boolean; timeout_seconds?: number; available?: boolean; resolved_path?: string | null; requires_backend?: boolean; execution_verified_at?: string; execution_verification_state?: string; acp_default_model?: string`。
  - 扩展 `McpServerSummary`：新增 `in_flight?: number; last_tested_at?: string`。
  - `getBackends` 签名改为 `(probe?: boolean)` → 请求 `probe ? '/api/backends?probe=1' : '/api/backends'`，返回 `{ backends?: BackendSummary[]; capability_bindings?: Record<string, CapabilityBindingView>; allow_cloud_for_builtin_roles?: boolean; role_policy_overrides?: Record<string, string>; available_drivers?: string[]; config_path?: string; pool_health?: { keys?: KeyHealthSnapshotView[]; models?: ModelHealthSnapshotView[] }; builtin_roles?: Array<{ id: string; name?: string; capability?: string | null; data_policy?: string }> }`。`RolesPanel.tsx` 无参调用仍兼容。
  - 新增/更新 `api` 方法（全部用 `encodeURIComponent` 编码路径参数）：
    - `createBackend: (body: Record<string, unknown>) => apiJson(...('/api/backends', { method: 'POST', body: JSON.stringify(body) }))`（返回 `{ backend?: BackendSummary; snapshot?: Record<string, unknown> }` 类型可泛写 `Record<string, unknown>`）
    - `saveBackend: (name: string, body: Record<string, unknown>) => ...`（`PUT /api/backends/${name}`）
    - `deleteBackend: (name: string)`（`DELETE`，返回 `apiJson<{ removed?: boolean; fell_back_to_profile?: boolean; error?: { message?: string } }>`）
    - `testBackend` 改为走 `apiJsonResult`（HTTP 400 且 `ok:false` 时不抛错，返回 `BackendTestResult`），返回类型 `Promise<BackendTestResult>`（仍传 `{}` body，`POST /api/backends/:name/test`）
    - `testBackendDraft: (body: Record<string, unknown>) => apiJsonResult<BackendTestResult>('/api/backends/test', { method: 'POST', body: JSON.stringify(body) })`
    - `probeBackendModels: (name: string, modelId?: string)` — `modelId` 非空时 body `{ model_id: modelId, force: true, check_tools: true }`，否则 `{ force: true, check_tools: true }`；`POST /api/backends/:name/models/probe`，返回 `apiJson<{ summary?: { probed?: number; results?: Array<{ model_id?: string; status?: string; latency_ms?: number | null }> }; pool_health?: { models?: ModelHealthSnapshotView[]; keys?: KeyHealthSnapshotView[] } }>`
    - `setBackendModelEnabled: (name: string, modelId: string, enabled: boolean)` — `PATCH /api/backends/${name}/models/${encodeURIComponent(modelId)}` body `{ enabled }`（注意 URL 段 `models/` 后 modelId 整体 `encodeURIComponent`，后端 `([^/]+)` 捕获 name、`(.+)` 捕获 modelId 且 `safeDecodePathSegment` 解码）
    - `setBackendKeyEnabled: (name: string, keyId: string, enabled: boolean)` — `PATCH /api/backends/:name/keys/:keyId` body `{ enabled }`
    - `saveBackendConfig: (body: { allow_cloud_for_builtin_roles?: boolean; capability_bindings?: Record<string, unknown> })` — `PUT /api/backends/config`
    - `saveWorker: (id: string, body: Record<string, unknown>)` — `PUT /api/workers/:id`
    - `patchWorkerEnabled: (id: string, enabled: boolean)` — `PATCH /api/workers/:id`
    - `deleteWorker: (id: string)` — `DELETE /api/workers/:id`
    - `bindWorker: (id: string, body: { groups: string[]; roles: string[]; set_default: boolean; unbind: boolean })` — `POST /api/workers/:id/bind`，返回 `apiJson<{ updated_groups?: Array<{ id: string }>; updated_roles?: Array<{ id: string }> }>`
    - `getWorkers: ()` 返回类型扩为 `apiJson<{ workers?: WorkerSummary[]; pi?: Record<string, unknown>; presets?: WorkerPresetSummary[]; config_path?: string }>`
    - `testWorker` 改为 `apiJsonResult<Record<string, unknown>>`（保留 `(id, options?: { live?: boolean })` 签名与 `{ live: true }` / `{}` body 规则）
    - `getMcpServers: ()` 返回类型扩为 `apiJson<{ servers?: McpServerSummary[]; presets?: McpServerPresetSummary[]; config_path?: string }>`
    - `testMcpServer` 改为 `apiJsonResult<Record<string, unknown>>`（`POST /api/mcp-servers/:id/test` body `{}`）

- [ ] **Step 1: 写失败单测并注册测试文件**

在 `tests/unit/dashboard-v3-phase2-models.test.ts` 写入 `loadPureTsModule`（复制 `tests/unit/dashboard-v3-phase1-models.test.ts:13-31` 实现）与首个测试：

```ts
test('shouldReturnProbeBody passes ok-flagged failure bodies without swallowing real HTTP errors', () => {
  const { shouldReturnProbeBody } = loadPureTsModule('web/src/lib/api-error.ts');
  assert.equal(shouldReturnProbeBody({ ok: false, error: 'timeout', latencyMs: 120 }, 400), true);
  assert.equal(shouldReturnProbeBody({ ok: true }, 200), false);
  assert.equal(shouldReturnProbeBody({ error: { message: 'bad name' } }, 400), false);
  assert.equal(shouldReturnProbeBody(null, 500), false);
});
```

在 `scripts/run-tests.mjs` 的 `'unit/dashboard-v3-phase1-models.test.js',` 下一行加入 `'unit/dashboard-v3-phase2-models.test.js',`。

- [ ] **Step 2: 跑单测确认 RED**

Run: `npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase2-models.test.js`
Expected: FAIL（`shouldReturnProbeBody is not a function`）

- [ ] **Step 3: 实现 `shouldReturnProbeBody`、`apiJsonResult` 与 `api` 类型/方法**

在 `web/src/lib/api-error.ts` 追加 `shouldReturnProbeBody`。在 `web/src/lib/api.ts` 添加内部函数 `apiJsonResult<T>(url: string, init?: RequestInit): Promise<T>`：与 `apiJson` 相同 fetch 逻辑，解析 JSON 后若 `res.ok || shouldReturnProbeBody(parsed, res.status)` 返回 `parsed as T`，否则 `throw buildApiError(parsed, res.status)`（从 `./api-error` 一并 import `shouldReturnProbeBody`）。按 Interfaces 修改类型与方法。不要改动现有 `apiJson` 行为。检查 `RolesPanel.tsx` 等 `getBackends` 调用点类型不受影响。

- [ ] **Step 4: 验证 GREEN 与前端 typecheck**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase2-models.test.js dist/tests/unit/dashboard-v3-phase1-models.test.js`
Expected: 全部 PASS，typecheck 退出码 0。

- [ ] **Step 5: Commit**

```bash
git add web/src/lib/api-error.ts web/src/lib/api.ts scripts/run-tests.mjs tests/unit/dashboard-v3-phase2-models.test.ts
git commit -m "feat(web): add backend/worker/mcp api wrappers and typed views"
```

---

### Task 2: Backend 纯表单模型与能力绑定/模型目录纯函数

**Files:**
- Create: `web/src/features/settings/models/backend-form-model.ts`
- Test: `tests/unit/dashboard-v3-phase2-models.test.ts`（追加测试）

**Interfaces:**
- Consumes: `import type { BackendSummary, CapabilityBindingView, CapabilityFallbackView, ModelHealthSnapshotView } from '../../../lib/api';`（仅 type import）。
- Produces:
  - `export const BACKEND_NAME_RE: RegExp`（`/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/`）、`KEY_ID_RE`、`ENV_VAR_NAME_RE`、`DEFAULT_BACKEND_DRIVERS: string[]`（`['openai_compat','llamacpp_openai','omlx_openai','vllm_openai','sglang_openai']`）
  - `export interface BackendPreset { name: string; label: string; driver: string; base_url: string; health_check: string; api_key_env: string; is_local: boolean }`
  - `export const BACKEND_PRESETS: BackendPreset[]` — 精确抄 v2 `views/backends.ts:46-52` 七项（`nvidia_nim` `https://integrate.api.nvidia.com/v1` `NVIDIA_API_KEY`、`groq` `https://api.groq.com/openai/v1` `GROQ_API_KEY`、`openai` `https://api.openai.com/v1` `OPENAI_API_KEY`、`deepseek` `https://api.deepseek.com/v1` `DEEPSEEK_API_KEY`、`gemini_cloud` `https://generativelanguage.googleapis.com/v1beta/openai` `GEMINI_API_KEY`、`openrouter` `https://openrouter.ai/api/v1` `OPENROUTER_API_KEY`、`local_openai` `http://127.0.0.1:8080/v1` `''` `is_local: true`），前六项 `is_local: false`，`health_check` 均为 `'/v1/models'`。
  - `export const KNOWN_CAPABILITY_SLOTS: string[]`（`['coding_fast', 'coding_deep', 'general_research', 'vision_inspect']`）
  - `export interface BackendApiKeyFormRow { id: string; label: string; enabled: boolean; apiKey: string; apiKeyEnv: string; clearApiKey: boolean; existingMask: string }`
  - `export interface BackendFormState { name: string; driver: string; baseUrl: string; healthCheck: string; isLocal: boolean; apiKey: string; apiKeyEnv: string; clearApiKey: boolean; existingKeyMask: string; keyStrategy: 'round_robin' | 'failover'; apiKeys: BackendApiKeyFormRow[]; sendChatTemplateKwargs: boolean; sendResponseFormat: boolean; probeEnabled: boolean; probeIntervalSeconds: number | ''; probeSkipRecentlyUsedSec: number | ''; probeCheckToolCalling: boolean; probeTimeoutMs: number | '' }`
  - `backendToFormState(existing?: Partial<BackendSummary> | null, preset?: Partial<BackendPreset> | null): BackendFormState` — 无 `existing` 时用 `preset` 预填（`apiKey: ''`、`apiKeyEnv: preset.api_key_env ?? ''` 等），有 `existing` 时按后端字段预填且 `apiKey` 恒为 `''`，probe 默认值 `enabled:false, interval_seconds:600, skip_if_recently_used_sec:300, check_tool_calling:true, timeout_ms:10000`。
  - `validateBackendFormState(s: BackendFormState): string | null` — 校验 name 正则、`baseUrl` 非空、`apiKeyEnv` 非空时匹配 env 变量名、pool 每行 `KEY_ID_RE` 且不重复、每行 `apiKeyEnv` 合法、probe 数值为正整数（`skip_if_recently_used_sec` 可 ≥0），失败返回中文错误文案，通过返回 `null`。
  - `buildBackendSavePayload(s: BackendFormState): Record<string, unknown>` — 返回 `{ name, driver, base_url, health_check: s.healthCheck.trim() || '/v1/models', is_local: Boolean(s.isLocal), api_key_env: s.apiKeyEnv.trim(), key_strategy, api_keys: [...], compat: { send_chat_template_kwargs, send_response_format }, probe: { enabled, interval_seconds, skip_if_recently_used_sec, check_tool_calling, timeout_ms } }`，外加仅当 `s.apiKey.trim()` 非空且 `!s.clearApiKey` 时的 `api_key`、仅当 `s.clearApiKey` 时的 `clear_api_key: true`。**绝不包含 `models` 键，绝不把 `existingKeyMask`/`existingMask` 放进任何 `api_key`**。每行 pool key 输出 `{ id, label: label||id, enabled, api_key_env: row.apiKeyEnv.trim(), ...(row.apiKey.trim() && !row.clearApiKey ? { api_key: row.apiKey.trim() } : {}), ...(row.clearApiKey ? { clear_api_key: true } : {}) }`。
  - `export type ReasoningModeValue = 'off' | 'low' | 'medium' | 'high'`
  - `export interface CapabilityBindingDraft { backend: string; model_id: string; reasoning_mode: ReasoningModeValue; fallbacksText: string; max_context_tokens?: number; max_output_tokens?: number; thinking_budget?: number }`
  - `capabilitySlots(capabilityBindings?: Record<string, CapabilityBindingView>, extra?: string[]): string[]` — `KNOWN_CAPABILITY_SLOTS` ∪ `Object.keys(capabilityBindings ?? {})` ∪ `extra`，去重且稳定排序（先 `KNOWN_CAPABILITY_SLOTS` 顺序，再其余按字母序）。
  - `bindingsToDraftMap(bindings?: Record<string, CapabilityBindingView>, extraSlots?: string[]): Record<string, CapabilityBindingDraft>` — 为所有 `capabilitySlots` 生成草稿；无绑定的槽位生成 `{ backend: '', model_id: '', reasoning_mode: 'off', fallbacksText: '' }`；有绑定的保留 `max_context_tokens/max_output_tokens/thinking_budget` 及 `fallbacksText`（每行 `${fb.backend} :: ${fb.model_id}`）。`reasoning_mode` 非四值时归 `'off'`。
  - `parseFallbacksText(text: string, prevFallbacks?: CapabilityFallbackView[]): CapabilityFallbackView[]` — 每行按第一个 `::` 分割为 `backend`/`model_id`（也容忍 `::` 两侧无空格），忽略空行与 `backend` 或 `model_id` 为空的行；若 `prevFallbacks` 中存在同 `backend`+`model_id` 项则保留其 `reasoning_mode/thinking_budget/max_context_tokens/max_output_tokens` 可选字段；上限 16 条（后端 zod `.max(16)`）。
  - `buildBindingsSavePayload(drafts: Record<string, CapabilityBindingDraft>, allowCloudForBuiltinRoles: boolean): { allow_cloud_for_builtin_roles: boolean; capability_bindings: Record<string, { backend: string; model_id: string; reasoning_mode: ReasoningModeValue; max_context_tokens?: number; max_output_tokens?: number; fallbacks?: CapabilityFallbackView[] }> }` — **跳过 `backend.trim()` 或 `model_id.trim()` 为空的行**；非空行始终带 `reasoning_mode` 与 `fallbacks: parseFallbacksText(...)`（`fallbacks: []` 用于显式清空），有正数 `max_context_tokens/max_output_tokens` 时带上；**绝不包含 `role_policy_overrides`**。
  - `bindModelToCapability(currentBindings: Record<string, CapabilityBindingView> | undefined, capability: string, backend: string, modelId: string): Record<string, unknown>` — 返回 `{ capability_bindings: {...} }`：先把 `currentBindings` 中每个 `backend && model_id` 非空的槽位转为 wire 形状（保留 `reasoning_mode`（合法四值时）、`max_context_tokens`/`max_output_tokens`、`fallbacks`（仅非空时）），再覆盖目标 `capability` 为 `{ backend: backend.trim(), model_id: modelId.trim(), ...(prev?.reasoning_mode 合法 ? { reasoning_mode: prev.reasoning_mode } : {}), ...(prev?.max_context_tokens ? ... : {}), ...(prev?.max_output_tokens ? ... : {}), ...(prev?.fallbacks?.length ? { fallbacks: prev.fallbacks } : {}) }`（注意不沿用旧 `model_id`）。
  - `export interface ModelCatalogRow { id: string; enabled: boolean; priority?: number; supportsTools?: boolean | null; status?: string; latencyMs?: number | null; circuitState?: string }`
  - `mergeModelRows(backend: Partial<BackendSummary> | undefined, poolModels: ModelHealthSnapshotView[] | undefined, extraModelIds?: string[], filterText?: string): ModelCatalogRow[]` — 合并 `backend.models[].id`、`backend.health?.models ?? []`、`extraModelIds ?? []`、过滤 `m.backend === backend.name` 后的 `poolModels[].model_id`，去重排序；每行 `enabled` 取 configured `enabled !== false`（无 configured 时取 health snapshot `enabled !== false` 默认 true），`supportsTools` 优先 health snapshot `supports_tools` 其次 configured `supports_tools`，`status`/`latencyMs`/`circuitState` 取自 health snapshot；按 `filterText.trim().toLowerCase()` 对 id 做不区分大小写子串过滤。

- [ ] **Step 1: 追加失败单测（覆盖 Review Focus 1、2）**

在 `tests/unit/dashboard-v3-phase2-models.test.ts` 追加至少 5 个 `test(...)`：
1. `BACKEND_PRESETS` 七项 base_url/env/is_local 精确匹配 v2（至少断言 `gemini_cloud` 的 base_url 含 `/v1beta/openai`、`local_openai` `is_local===true` 且 `api_key_env===''`、`BACKEND_PRESETS.length===7`）。
2. `backendToFormState` + `buildBackendSavePayload` 在留空密钥编辑时不丢密钥/不丢 env/不改 `is_local`/不碰 `models`：输入 `existing` 含 `is_local: true, api_key_env: 'MY_KEY_ENV', api_key_masked: 'abcd****wxyz', models: [{id:'m1',enabled:true}], api_keys: [{id:'k1',label:'K1',enabled:true,has_api_key:true,api_key_masked:'1111****2222',api_key_env:null}], key_strategy: 'failover'`；断言表单 `apiKey === ''`、保存 body `is_local === true`、`api_key_env === 'MY_KEY_ENV'`、`!('api_key' in body)`、`!('clear_api_key' in body)`、`!('models' in body)`、`body.api_keys[0]` 不含 `api_key` 键且 `id==='k1'`、序列化后的 JSON 字符串不包含 `'abcd****wxyz'` 或 `'1111****2222'`。再验证：填新 `apiKey='sk-new'` 时 `body.api_key==='sk-new'`，`clearApiKey=true` 时 `clear_api_key===true` 且无 `api_key`；清空 `apiKeyEnv` 为 `'   '` 时 `body.api_key_env === ''`；删掉 pool 某行后保存数组只剩保留行。
3. `validateBackendFormState` 拒绝坏 name（`1bad`、超长）、空 `base_url`、坏 env 名（`1FOO`）、重复 key id，接受合法预设表单。
4. `bindingsToDraftMap` + `buildBindingsSavePayload`：输入 bindings 含 `coding_fast`（带 `fallbacks` 含 `reasoning_mode:'low'`、`max_context_tokens:65536`）与自定义键 `custom_cap`；断言草稿包含 `KNOWN_CAPABILITY_SLOTS` 与 `custom_cap`；把某未知空槽位 `model_id` 留空时保存 payload 的 `capability_bindings` 不含该键；编辑 `coding_fast` 的 `fallbacksText` 为 `' bk2 :: m2 '` 后保存 `fallbacks` 为 `[{backend:'bk2',model_id:'m2'}]`，清空 `fallbacksText` 为 `''` 时 `fallbacks` 深等于 `[]`；payload 不含 `role_policy_overrides`，`allow_cloud_for_builtin_roles` 布尔透传；`max_context_tokens` 保留。另测 `parseFallbacksText` 对 `prevFallbacks` 匹配项保留 `reasoning_mode`。
5. `bindModelToCapability`：原 bindings 有 `capA`（`b1/m1` + fallbacks）和目标 `capB`（`b2/oldM` + `reasoning_mode:'high'` + `fallbacks`）；绑定 `capB` → `b3/newM` 后结果中 `capA` 原样保留，`capB` 为 `b3/newM` 且保留 `reasoning_mode:'high'` 与 `fallbacks`，不残留 `oldM`。
6. `mergeModelRows`：configured（含禁用模型 `mOff`）、health.models、`poolModels`、extra ids 合并去重且按 `filterText` 过滤，禁用模型 `enabled===false`，`supports_tools`/`status`/`latency_ms` 正确带出。

- [ ] **Step 2: 跑测试确认 RED**

Run: `npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase2-models.test.js`
Expected: FAIL（找不到 `backend-form-model.ts`）

- [ ] **Step 3: 实现 `backend-form-model.ts`**

按 Produces 精确实现。数值转换用辅助 `toIntOr(raw: number | '', fallback: number, min: number): number`（`raw === ''` 或 `!Number.isFinite(Number(raw))` 时用 `fallback`，否则 `Math.max(min, Math.round(Number(raw)))`）。`probe` 的 `max` 不需要。注意纯模块只用 `import type`。

- [ ] **Step 4: 验证 GREEN 与 typecheck**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase2-models.test.js`
Expected: 全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add web/src/features/settings/models/backend-form-model.ts tests/unit/dashboard-v3-phase2-models.test.ts
git commit -m "feat(web): add backend form, bindings and model catalog pure models"
```

---

### Task 3: Backends UI（编辑弹窗、Key 池、模型目录、能力绑定编辑器与聚焦跳转）

**Files:**
- Create: `web/src/features/settings/models/BackendEditorModal.tsx`
- Create: `web/src/features/settings/models/ModelsSettingsPanel.tsx`
- Modify: `web/src/features/settings/SettingsWorkbench.tsx`（用 `<ModelsSettingsPanel>` 替换 `tab === 'models'` 旧卡片网格及相关死代码）

**Interfaces:**
- Consumes: Task 1 `api` 方法与类型、Task 2 全部纯函数；`Lang` from `'../../../lib/i18n'`（在 `models/` 下为 `../../../lib/i18n`）。
- Produces:
  - `export function BackendEditorModal(props: { zh: boolean; backend?: BackendSummary | null; preset?: BackendPreset | null; drivers: string[]; onClose: () => void; onSaved: () => void | Promise<void> }): JSX.Element` — 根 `.kdk-modal-backdrop > .kdk-modal-card` 带 `data-backend-editor`；`isEdit = Boolean(backend?.name)`，编辑时 `name` input `disabled`。包含全部 `BackendFormState` 字段控件：`apiKey` 为 `type="password"` 且 `value={form.apiKey}`（**永远不回填 mask**），placeholder 为 `form.existingKeyMask ? \`留空保留当前密钥 (${form.existingKeyMask})\` : '输入 API Key（可选）'`，辅助文案说明留空保留；`apiKeyEnv` 普通文本框带 label 说明留空清除 env 绑定；`clearApiKey` checkbox。Key 池区域：每行 `data-key-row={idx}` 含 `id`、`label`、`apiKey`（password，placeholder 用 `row.existingMask` 提示留空保留）、`apiKeyEnv`、`enabled` checkbox、`清除密钥` checkbox、`移除` 按钮，`+ 添加 Key` 按钮新增 `{ id: '', label: '', enabled: true, apiKey: '', apiKeyEnv: '', clearApiKey: false, existingMask: '' }`（自动生成建议 id 如 `key_${form.apiKeys.length+1}` 仅在输入框 placeholder 提示，或按钮直接填入不冲突的 `key_<n>` —— 选择按钮生成不冲突默认 id `key1`/`key2` 减少用户输入），`keyStrategy` select。`compat.sendChatTemplateKwargs` 与 `sendResponseFormat` checkbox；probe 5 个字段控件。按钮：`测试草稿`（调 `api.testBackendDraft` 传 `{ name: form.name.trim() || 'draft', driver: form.driver, base_url: form.baseUrl.trim(), health_check: form.healthCheck.trim() || '/v1/models', api_key: form.apiKey.trim() || undefined, api_key_env: form.apiKeyEnv.trim(), clear_api_key: form.clearApiKey, is_local: form.isLocal }`，结果内联显示：成功显示 `OK · latencyMs ms · models N 个` 及前几个模型名，失败显示 `res.error || '测试失败'`；`res.ok === false` 用 warn/err chip 且不关闭弹窗）、`保存`（先 `validateBackendFormState`，有错显示 error banner 不发请求；`isEdit` 调 `api.saveBackend(form.name.trim(), body)`，新建调 `api.createBackend(body)`，成功后 `await onSaved(); onClose();`，失败把 `err.message` 原文显示在弹窗 error banner）。卡片加 `data-backend-save` 属性给保存按钮方便 E2E。
  - `export function ModelsSettingsPanel(props: { lang: Lang; highlightCapability?: string; onNotify?: (tone: 'ok' | 'err' | 'accent', text: string) => void }): JSX.Element` — 内部状态：`backends`、`capabilityBindings`、`allowCloud`、`drivers`、`poolModels`、`poolKeys`、`configPath`、`loading`、`drafts`（`Record<string, CapabilityBindingDraft>`）、`allowCloudDraft`（boolean）、`selectedCatalogBackend`（string）、`modelFilter`（string）、`discoveredExtra`（`Record<string, string[]>`，存 `/test` 与 `?probe=1` 发现的模型 id）、`busyKey`（string|null）、`localNotice`（`{tone,text}|null`）、`editing`（`{ backend?: BackendSummary | null; preset?: BackendPreset | null } | null`）。
    - `loadAll(probe?: boolean)` 调 `api.getBackends(probe)`，设置上述状态并 `setDrafts(bindingsToDraftMap(res.capability_bindings))` 和 `setAllowCloudDraft(res.allow_cloud_for_builtin_roles === true)`；`?probe=1` 或普通返回中若有 `b.health?.models` 或 `pool_health.models` 也并入 `discoveredExtra`（可选合并，不覆盖已有）。挂载时 `useEffect(() => { void loadAll(); }, [])`。
    - `highlightCapability` 变化或 `drafts` 首次就绪时：若 `highlightCapability` 非空，在 `useEffect` 中用 `document.querySelector('[data-capability-row="' + CSS.escape(highlightCapability) + '"]')`（若无 `CSS.escape` 则用属性选择器双引号包裹并对 `"` 转义）`scrollIntoView({ behavior: 'smooth', block: 'center' })`；该行渲染 `style` 高亮边框/背景且加 `data-highlighted={highlightCapability === cap ? 'true' : undefined}`，同时自动把 `selectedCatalogBackend` 设为该绑定的 backend（若存在）。在能力面板标题旁显示目标 chip（保留 `data-highlight-capability={highlightCapability}` 兼容 Phase 1 选择器）。
    - 顶栏按钮：`+ 新增后端`（`setEditing({ backend: null })`）、预设条渲染 `BACKEND_PRESETS` 按钮 `+ {p.label}`（点击 `setEditing({ backend: null, preset: p })`）、`全部探测 (Probe All)`（`loadAll(true)`，`busyKey==='probe-all'` 时 disabled 并显示进行中）、`刷新`（`loadAll(false)`），右侧/底部显示 `config_path`（`配置文件: {configPath}`）。
    - 后端卡片 `data-backend-card={bk.name}`：名称、`source` badge（`profile`/`override`/`user`）、`local/cloud` + `driver`、`base_url`、`health_check`、Key 信息（`api_key_env` 及 env set/unset badge，或 `api_key_masked`/`has_api_key`，`key_strategy`）、Key 池摘要（`api_keys.length` 及前几个 key 的 `poolKeys`（过滤 `k.backend === bk.name && k.key_id === row.id`）`status` badge）、probe 开启状态与周期。操作按钮：`测试连接`（调 `api.testBackend(bk.name)`，把返回 `models` 写入 `discoveredExtra[bk.name]`，结果展示在卡片内联区域 `data-backend-test-result={bk.name}`；`ok===true` 绿色显示延迟和模型数，`ok!==true` 显示 `error`）、`编辑`（`setEditing({ backend: bk })`）、`删除`/`恢复 Profile 默认`（`bk.source === 'profile'` 时按钮 disabled 且 `title` 提示内置 Profile 不可直接删除只能覆盖；`override` 显示 `恢复 Profile 默认`；其余 `删除`；点击先 `window.confirm` 再 `api.deleteBackend(bk.name)`，成功 `res.fell_back_to_profile` 时提示已回退到 Profile 默认，否则提示已删除，然后 `loadAll(false)`；捕获 400 错误原样展示 `err.message` 不吞）。
    - 能力绑定面板 `data-capability-bindings-panel`：标题、`allowCloudDraft` checkbox（label 含 `allow_cloud_for_builtin_roles`）、`保存能力绑定` 主按钮（调 `api.saveBackendConfig(buildBindingsSavePayload(drafts, allowCloudDraft))`，成功提示并 `loadAll(false)` 刷新服务端归一化结果，失败原样显示 `err.message`）。每行 `data-capability-row={cap}` 内含 capability 名、backend `<select>`（选项 `''` + 全部 `backends.map(b=>b.name)`，若当前 draft.backend 不在列表也追加一项）、model `<input>` + `<datalist id={...}>`（选项为该 backend 的 `mergeModelRows` ids）、`reasoning_mode` `<select>`（`off/low/medium/high`）、fallbacks `<textarea rows={2}>`（placeholder `backend :: model_id` 每行一条）。
    - 模型目录区 `data-model-catalog`：backend 选择 `<select value={selectedCatalogBackend}>`、搜索框 `<input type="search">`（placeholder 过滤模型）、`探测全部已启用模型` 按钮（`api.probeBackendModels(selectedCatalogBackend)` → 提示 `summary.probed` 数量并 `loadAll(false)` 及刷新返回 `pool_health`）。表格/行渲染 `mergeModelRows(currentBackend, poolModels, discoveredExtra[selectedCatalogBackend], modelFilter)`：启用 checkbox（`api.setBackendModelEnabled(bkName, row.id, !row.enabled)` 后 `loadAll(false)`）、model id、`status` + `latencyMs` + `supportsTools === true ? 'tools✓' : supportsTools === false ? 'tools✗' : ''` badge、`探测` 按钮（`api.probeBackendModels(bkName, row.id)`，从返回 `summary.results[0]` 展示单次探测状态或 `loadAll(false)`）、快速绑定 `<select>`（选项来自当前 `capabilitySlots(capabilityBindings)`）+ `绑定到能力` 按钮 —— **点击时先 `const fresh = await api.getBackends();` 再用 `fresh.capability_bindings` 调 `bindModelToCapability` 得到 `{ capability_bindings }`，调 `api.saveBackendConfig({ ...body, allow_cloud_for_builtin_roles: fresh.allow_cloud_for_builtin_roles === true })`，随后 `loadAll(false)`**（禁止直接用闭包里的旧 `capabilityBindings` 合并）。
  - `SettingsWorkbench.tsx` 修改：
    - `SettingsWorkbench` 可删除仅旧 models 卡片使用的 `handleTestBackend`、`handleProbeModels` 与 `backends` 本地计数若不再需要；**注意**标签按钮文案当前用 `backends.length`（`模型池 (${backends.length})`）：`ModelsSettingsPanel` 内自加载数据，因此让 `SettingsWorkbench` 保留 `loadSettingsData()` 里的 `api.getBackends()` 仅用于 tab 计数（或把 tab 标签改为静态 `模型后端`/`模型池` 不依赖计数 —— 选保留现有 `loadSettingsData` 取计数以免标签跳动过大，简单保留 `backends` state 与 `loadSettingsData`，仅删旧 models JSX 与 `handleTestBackend`/`handleProbeModels` 死函数）。`tab === 'models'` 渲染 `<ModelsSettingsPanel lang={lang} highlightCapability={highlightCapability} onNotify={(tone, text) => setNotice({ tone, text })} />`。`data-highlight-capability` chip 可移除（因为面板内已渲染同属性 chip，**避免页面上出现两个相同 `data-highlight-capability` 元素**导致选择器歧义 —— 确认 Phase 1 无测试 grep 该属性，只 Phase 1 实机验证脚本用过）。**`高级编辑 (旧版) ↗` 链接与 `projects` tab 原样保留。**

- [ ] **Step 1: 写失败测试/类型守卫**

本任务以 Preact 组件为主，纯逻辑已在 Task 2 覆盖。先在 `tests/unit/dashboard-v3-phase2-models.test.ts` 加一个轻量断言测试 `ModelsSettingsPanel module exports pure data wiring helpers or keeps settings workbench legacy links`? —— **不写脆弱的源码字符串断言**。本任务验证步骤使用 `npm run typecheck` 编译组件 + 现有 Phase 1 单测全绿 + Task 8 实机浏览器 E2E 验证交互。将 Task 3 的组件契约验证放在 `npm run typecheck` 与构建检查。

- [ ] **Step 2: 确认基线测试通过**

Run: `npm run typecheck`
Expected: PASS（改动前基线绿）

- [ ] **Step 3: 实现 `BackendEditorModal.tsx` 与 `ModelsSettingsPanel.tsx` 并接入 `SettingsWorkbench.tsx`**

按 Interfaces 实现。注意 Preact 受控 `<select>` 用 `value` + `onChange`；数字输入 `onInput` 里 `e.currentTarget.value === '' ? '' : Number(e.currentTarget.value)`；`datalist` 的 `id` 对 capability 名中的特殊字符替换为非字母数字 `-` 保证合法 HTML id；弹窗 `useState` 初始值用函数惰性初始化 `useState(() => backendToFormState(backend, preset))`；当 `editing` 状态切换不同对象时用 `key={editing.backend?.name ?? editing.preset?.name ?? '__new__'}` 挂在 `<BackendEditorModal>` 上强制重置内部 state（关键，防止连续点不同预设/后端时残留上一个表单）。

- [ ] **Step 4: 跑 typecheck、build 与 Phase 1/2 单测**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js dist/tests/unit/dashboard-v3-phase2-models.test.js`
Expected: 全部通过。

- [ ] **Step 5: Commit**

```bash
git add web/src/features/settings/models/BackendEditorModal.tsx web/src/features/settings/models/ModelsSettingsPanel.tsx web/src/features/settings/SettingsWorkbench.tsx
git commit -m "feat(web): implement native v3 model backends and capability bindings editors"
```

---

### Task 4: Worker 纯表单模型（推理模式耦合、env/auth_check 往返、绑定 payload）

**Files:**
- Create: `web/src/features/settings/workers/worker-form-model.ts`
- Test: `tests/unit/dashboard-v3-phase2-models.test.ts`（追加测试）

**Interfaces:**
- Consumes: `import type { RoleGroupSummary, WorkerSummary } from '../../../lib/api';`（仅 type import）。
- Produces:
  - `export const WORKER_ID_RE: RegExp`（`/^[a-z][a-z0-9_-]{0,47}$/`）
  - `export type WorkerInferenceModeChoice = '' | 'kdk_backend' | 'local_backend' | 'self_managed_cloud' | 'unclassified_legacy'`
  - `export interface WorkerFormState { id: string; title: string; description: string; command: string; argsText: string; enabled: boolean; protocol: 'cli' | 'acp'; promptMode: 'arg' | 'stdin'; outputMode: 'text' | 'claude_json' | 'codex_jsonl'; inferenceMode: WorkerInferenceModeChoice; backend: string; modelId: string; useNodeBackendProxy: boolean; networkPolicy: 'local_only' | 'allow_egress'; useOsSandbox: boolean; fallbackToBuiltin: boolean; fallbackOnError: boolean; timeoutSeconds: number | ''; envText: string; acpArgsText: string; acpTimeoutMs: number | ''; envAnyText: string; filesAnyText: string; statusCommandText: string; cacheTtlMs: number | ''; authHint: string }`
  - `workerToFormState(existing?: Partial<WorkerSummary> | null, presetConfig?: Record<string, unknown> | null): WorkerFormState` — 有 `existing` 从 `existing` 预填（`title: existing.title ?? existing.name ?? existing.id ?? ''`，`argsText: (existing.args ?? []).join(', ')`，`inferenceMode` 若为合法四选一之一（含 `unclassified_legacy`）用之否则 `''`，`backend: existing.backend ?? ''`，`modelId: existing.model_id ?? ''`，所有 `auth_check` 字段从 `existing.auth_check` 预填并格式化为逗号分隔字符串，数值缺省 `acpTimeoutMs: ''`、`cacheTtlMs: ''`，`timeoutSeconds: existing.timeout_seconds ?? 300`，`fallbackToBuiltin: existing.fallback_to_builtin ?? true`，`networkPolicy: existing.network_policy === 'local_only' ? 'local_only' : 'allow_egress'`）；无 `existing` 且给 `presetConfig` 时从 `presetConfig` 预填（同样支持 `auth_check`、`env` 对象转 `KEY=VALUE\n` 文本、`args` 数组、`inference_mode` 等），默认 `id: ''`（`id` 由弹窗从 preset.id 单独预填或调用方覆盖 —— 让 `workerToFormState` 支持 `presetConfig` 中可选 `id` 字符串作为 `id`）。两者皆无时返回安全默认（`promptMode:'arg'`, `outputMode:'text'`, `protocol:'cli'`, `enabled:true`, `timeoutSeconds:300`, `fallbackToBuiltin:true`, `networkPolicy:'allow_egress'`, `inferenceMode:''` 新建必选）。
  - `parseWorkerArgsText(text: string): string[]` — `text.split(/[,\n]/).map(s => s.trim()).filter(Boolean)`。
  - `applyWorkerInferenceModeChange(s: WorkerFormState, mode: WorkerInferenceModeChoice): WorkerFormState` — 返回新 state：切到 `kdk_backend` 时 `{ ...s, inferenceMode: mode, useNodeBackendProxy: true, backend: '', modelId: '' }`；切到 `local_backend` 时 `{ ...s, inferenceMode: mode, networkPolicy: 'local_only' }`；切到 `self_managed_cloud` 时 `{ ...s, inferenceMode: mode, networkPolicy: 'allow_egress', backend: '', modelId: '' }`；其它 mode 原样改 `inferenceMode`。
  - `validateWorkerFormState(s: WorkerFormState, opts: { isNew: boolean }): string | null` — 校验 `WORKER_ID_RE`、`command.trim()` 非空、`timeoutSeconds` 整数 ≥1；`isNew && s.inferenceMode === ''` 报错 `'新建 Worker 必须选择推理模式'`；`inferenceMode === 'local_backend'` 时 `backend.trim()` 与 `modelId.trim()` 均非空否则报错；`isNew && s.inferenceMode === 'unclassified_legacy'` 报错。
  - `buildWorkerSavePayload(s: WorkerFormState): Record<string, unknown>`：
    - 基础字段：`title: s.title.trim() || s.id.trim()`、`enabled: s.enabled`、`description: s.description.trim()`、`command: s.command.trim()`、`args: parseWorkerArgsText(s.argsText)`、`protocol`、`prompt_mode`、`output_mode`、`timeout_seconds: s.timeoutSeconds === '' ? 300 : Math.max(1, Math.round(Number(s.timeoutSeconds) || 300))`、`use_node_backend_proxy`、`network_policy`、`use_os_sandbox`、`fallback_to_builtin`、`fallback_on_error`、`env: kvToObjOrEmpty(s.envText)`（**空 env 返回 `{}` 而非 undefined**，确保后端清空旧 env；每行按第一个 `=` 分割、跳过空行与 `#` 开头行、trim key/value）。
    - `inference_mode` 与耦合字段：`inferenceMode` 为三个合法枚举之一时带 `inference_mode`；`'unclassified_legacy'` 或 `''` 时**不带** `inference_mode` 键。`local_backend`：`{ backend: s.backend.trim(), model_id: s.modelId.trim(), network_policy: 'local_only' }`；`kdk_backend`：`{ backend: null, model_id: null, use_node_backend_proxy: true }`（`network_policy` 保留用户所选）；`self_managed_cloud`：`{ backend: null, model_id: null, network_policy: 'allow_egress' }`；`unclassified_legacy`/`''`：`{ backend: s.backend.trim() || null, model_id: s.modelId.trim() || null }`。
    - `auth_check`：`acp_args`（逗号分隔非空数组时）、`acp_timeout_ms`（数值 ≥500 时）、`env_any`、`files_any`、`status_command`（逗号分隔非空时）、`cache_ttl_ms`（数值 ≥1000 时）、`auth_hint`（`trim()` 非空时）；对象非空则发送该对象，**全空时发送 `auth_check: null`**。
  - `collectWorkerBindings(workerId: string, groups?: Array<{ id: string; default_allowed_workers?: string[] | null; roles?: Array<{ id: string; allowed_workers?: string[] | null }> }>): { groups: string[]; roles: string[]; defaultGroups: string[]; defaultRoles: string[] }` — 返回包含该 workerId（`arr.includes(workerId)`）的 group id 列表与 role `r.id` 列表；`defaultGroups`/`defaultRoles` 额外区分 group 的 `default_allowed_workers` 含该 workerId 的组（用于 UI 标记默认绑定徽标）。为简单清晰也可只返回 `{ boundGroups: string[]; defaultGroups: string[]; boundRoles: string[] }` —— **最终确定为返回 `{ boundGroups: string[]; defaultGroups: string[]; boundRoles: string[] }`**。
  - `buildWorkerBindPayload(groups: string[], roles: string[], setDefault: boolean, unbind: boolean): { groups: string[]; roles: string[]; set_default: boolean; unbind: boolean }` — 数组 trim 去空去重，`set_default`/`unbind` 布尔化。

- [ ] **Step 1: 追加失败单测（覆盖 Review Focus 3）**

在 `tests/unit/dashboard-v3-phase2-models.test.ts` 追加至少 5 个测试：
1. `workerToFormState` 完整预填 `auth_check`（`acp_args:['acp','--x']`, `acp_timeout_ms:8000`, `env_any:['TOKEN_A','TOKEN_B']`, `files_any:['~/.cfg']`, `status_command:['auth','status']`, `cache_ttl_ms:120000`, `auth_hint:'run login'`）、`env`、`args` 含空格元素 `['-p','hello world']`，保存 body 中 `auth_check` 与 `env` 完全往返不丢字段，`timeout_seconds` 数字保留。
2. `applyWorkerInferenceModeChange` + `buildWorkerSavePayload` 从 `local_backend`（`backend:'lb', modelId:'m', networkPolicy:'local_only'`）切到 `kdk_backend`：body `inference_mode==='kdk_backend'`、`use_node_backend_proxy===true`、`backend===null`、`model_id===null`；切到 `self_managed_cloud`：`network_policy==='allow_egress'`、`backend===null`；切到 `local_backend` 并填 `b`/`m` 但表单 `networkPolicy` 原为 `allow_egress` 时 builder 强制 `network_policy==='local_only'`。验证 `unclassified_legacy` 编辑时 body 无 `inference_mode` 键。
3. `validateWorkerFormState`：新建未选 `inferenceMode` 报错；`local_backend` 缺 model 报错；坏 id（大写开头/下划线开头）报错；空 command 报错。
4. 清空 `envText=''` 与全部 auth 字段后 `buildWorkerSavePayload` 返回 `env` 深等于 `{}` 且 `auth_check === null`（不是 undefined）；非空 `auth_check` 过滤掉低于 500 的 `acp_timeout_ms` 和低于 1000 的 `cache_ttl_ms`。
5. `collectWorkerBindings` 与 `buildWorkerBindPayload`：给定 groups（`default_allowed_workers` 和 roles `allowed_workers`）正确返回 `{ boundGroups, defaultGroups, boundRoles }`；`buildWorkerBindPayload(['g1','g1',' '], ['r1'], true, false)` 输出 `{ groups:['g1'], roles:['r1'], set_default:true, unbind:false }`。

- [ ] **Step 2: 跑测试确认 RED**

Run: `npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase2-models.test.js`
Expected: FAIL（找不到 `worker-form-model.ts`）

- [ ] **Step 3: 实现 `worker-form-model.ts`**

按 Produces 精确实现，纯函数无运行时 import。`presetConfig` 预填复用与 `existing` 相同的字段映射（可先写一个内部 `fromPartial` 辅助处理公共字段）。

- [ ] **Step 4: 验证 GREEN 与 typecheck**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase2-models.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add web/src/features/settings/workers/worker-form-model.ts tests/unit/dashboard-v3-phase2-models.test.ts
git commit -m "feat(web): add worker form inference and binding pure models"
```

---

### Task 5: Workers UI（完整 CRUD 弹窗、auth_check 子表单、批量绑定、L1/L2 与 L3 分级测试）

**Files:**
- Create: `web/src/features/settings/workers/WorkerEditorModal.tsx`
- Create: `web/src/features/settings/workers/WorkerBindModal.tsx`
- Create: `web/src/features/settings/workers/WorkersSettingsPanel.tsx`
- Modify: `web/src/features/settings/SettingsWorkbench.tsx`（替换 `tab === 'workers'` 渲染并清理不再使用的 `handleTestWorker`）

**Interfaces:**
- Consumes: Task 1 `api`（`getWorkers, getBackends, getRoleGroups, saveWorker, patchWorkerEnabled, deleteWorker, bindWorker, testWorker`）、Task 4 纯函数、`RoleGroupSummary`/`WorkerSummary`/`WorkerPresetSummary` 类型。
- Produces:
  - `export function WorkerEditorModal(props: { zh: boolean; worker?: WorkerSummary | null; preset?: WorkerPresetSummary | null; backends: BackendSummary[]; onClose: () => void; onSaved: () => void | Promise<void> }): JSX.Element`
    - 根 `.kdk-modal-card` 带 `data-worker-editor`。`isEdit = Boolean(worker?.id)`；`form` 初始：有 `worker` → `workerToFormState(worker)`；有 `preset` → `{ ...workerToFormState(null, preset.config), id: preset.id }`；否则 `workerToFormState()`。
    - 字段：`id`（编辑时 disabled，mono，提示小写正则）、`title`、`description`、`enabled` checkbox、`command`、`argsText`（label 说明逗号或换行分隔，`{prompt}`/`{system_prompt}` 占位符提示）、`timeoutSeconds` number input（label `timeout_seconds`）、`protocol` select (`cli|acp`)、`promptMode` select (`arg|stdin`)、`outputMode` select (`text|claude_json|codex_jsonl`)。
    - 推理模式区：`inferenceMode` select 选项：`''`（`请选择推理模式（新建必选）`）、`kdk_backend`（KDK 托管模型/Role 绑定）、`local_backend`（CLI + 本地 Backend）、`self_managed_cloud`（CLI 自有云端账号/订阅），仅当 `form.inferenceMode === 'unclassified_legacy'` 时追加该选项。`onChange` 调 `setForm(prev => applyWorkerInferenceModeChange(prev, val))`。当 `form.inferenceMode === 'local_backend'` 时显示 `backend` select（选项为 `backends.filter(b => b.is_local)` 加当前 `form.backend` 若不在列表）与 `modelId` input + `<datalist>`（该 backend 启用 `models[].id` ∪ `health?.models` 并保留当前 `form.modelId`）。当 `form.inferenceMode !== 'local_backend'` 时 `useNodeBackendProxy` checkbox（`kdk_backend` 时 disabled 且 checked=true，附说明）。
    - `networkPolicy` select (`local_only|allow_egress`)、`useOsSandbox`/`fallbackToBuiltin`/`fallbackOnError` checkbox、`envText` textarea（每行 `KEY=VALUE`）。
    - `auth_check` 子区块标题 `认证探测 auth_check（可选，留空不限制）`：7 个字段对应 `acpArgsText`（逗号分隔，如 `acp`）、`acpTimeoutMs`（number，提示默认 5000，≥500ms）、`envAnyText`（逗号分隔环境变量名）、`filesAnyText`（逗号分隔文件路径，支持 `~/`）、`statusCommandText`（逗号分隔只读命令参数，如 `auth, status`）、`cacheTtlMs`（number，≥1000ms）、`authHint`（文本）。
    - 底部按钮：`保存`（`validateWorkerFormState(form, { isNew: !isEdit })` 有错显示 banner；调 `api.saveWorker(form.id.trim(), buildWorkerSavePayload(form))`，PUT 幂等创建/更新；成功后 `await onSaved(); onClose();`），错误原文显示。`data-worker-save` 加在保存按钮上。
  - `export function WorkerBindModal(props: { zh: boolean; worker: WorkerSummary; groups: RoleGroupSummary[]; onClose: () => void; onSaved: () => void | Promise<void> }): JSX.Element`
    - 根卡片 `data-worker-bind`。顶部只读显示当前绑定摘要：`collectWorkerBindings(worker.id, groups)` 的 `boundGroups`（其中在 `defaultGroups` 的加 `默认` 后缀 badge）与 `boundRoles` chips（为空显示“当前未绑定到任何组/角色”）。
    - 可勾选目标（**与 v2 一致初始均不勾选**，label 上对已绑定的显示 `✓` 标记）：Group checkbox 列表（label `${g.id}`）、Role checkbox 列表（`groups.flatMap(g => (g.roles||[]).map(r => ({ id: r.id, label: r.name || r.id })))` 或显示 `${r.id}`，checkbox value 用 `r.id`；支持按勾选 group 过滤显示与否可选，非必需），`setDefault` checkbox（label 说明设为默认 worker）。
    - 两个操作按钮：`绑定所选`（`unbind=false`）与 `解绑所选`（`unbind=true`）：点击时若所选 groups 与 roles 均空则本地显示错误提示不发请求；否则 `api.bindWorker(worker.id, buildWorkerBindPayload(selGroups, selRoles, setDefault, unbind))`，成功提示更新数量（`updated_groups.length + updated_roles.length`）并 `await onSaved()` 后关闭（或保持打开刷新 —— 选择 `await onSaved(); onClose();`），失败 `err.message` 原文展示。
  - `export function WorkersSettingsPanel(props: { lang: Lang; onNotify?: (tone: 'ok'|'err'|'accent', text: string) => void }): JSX.Element`
    - 挂载加载 `api.getWorkers()` 与 `api.getBackends()`（`useState` 存 `workers, presets, pi, configPath, backends, groups`；`groups` 通过 `api.getRoleGroups()` 加载）。每次操作后 `loadAll()` 重新拉 workers 与 groups（绑定徽标依赖 groups）。
    - 顶栏：`+ 新增 Worker`、预设按钮条（来自 `GET /api/workers` 的 `presets` 数组渲染 `+ {p.title || p.id}`，点击 `setEditing({ preset: p })`；若某 preset 已被同名 id 占用仍允许打开预填由用户改 id），`刷新`。
    - Worker 卡片 `data-worker-card={w.id}`：显示 `title || id`、`id` mono、`enabled` checkbox（label `启用`，切换调 `api.patchWorkerEnabled(w.id, !w.enabled)` 后 `loadAll()`）、`state` badge（`ready` ok / `unavailable`/`auth_failed`/`binary_missing`/`auth_missing` err / 其它 warn）、`protocol`、`inference_mode`（含 `requires_backend` 提示）、`command` + 前几个 `args`、`backend`/`model_id`（若有）、`resolved_path` 或 `available` 状态、Key 无关；`auth_hint` 非空时显示 warn 文本行；`circuit_expires_at` 非空时显示熔断到期时间行；`execution_verified_at`/`execution_verification_state` 有值时显示验证 badge。
    - 绑定摘要行：直接调 `collectWorkerBindings(w.id, groups)` 显示已绑定组数/角色数（如 `绑定: 2 组 · 3 角色`）。
    - 操作按钮：`编辑`（`setEditing({ worker: w })`）、`绑定/解绑`（`setBindingWorker(w)`）、`L1/L2 配置与命令检查`（`api.testWorker(w.id)` → body `{}`）、`L3 真实冒烟测试`（`api.testWorker(w.id, { live: true })` → body `{ live: true }`）、`删除`（confirm 后 `api.deleteWorker(w.id)`，`loadAll()`）。两个测试按钮各自独立 busy key（`wk-l12:${id}` vs `wk-l3:${id}`，busy 时禁用两按钮并在被点按钮上显示 `…`），结果展示在卡片内联 `data-worker-test-result={w.id}`：`res.ok === true && (!live || res.liveOk !== false)` 为成功 —— L1/L2 显示 `resolvedPath`、`versionOutput` 或 `command`；L3 显示 `liveLatencyMs` 与 `liveOutputPreview`；失败显示 `[state] error || auth_hint`（注意 `testWorker` 已改为 `apiJsonResult` 返回 body 不抛错，错误文本读取 `String(res['error'] ?? res['authHint'] ?? '测试失败')`）。
    - 底部显示 `配置文件: {configPath}`（若有）。`editing` modal 用 `key` 隔离；`bindingWorker` 非空时渲染 `<WorkerBindModal>`（每次打开用 `key={bindingWorker.id + nonce}` 或直接条件渲染保证每次全新 state）。
    - `SettingsWorkbench.tsx`：`tab === 'workers'` 渲染 `<WorkersSettingsPanel lang={lang} onNotify={(tone, text) => setNotice({ tone, text })} />`；清理旧 workers JSX 与 `handleTestWorker`；`workers` state 若仅供 tab 计数可保留（沿用 `loadSettingsData`）。

- [ ] **Step 1: 基线 typecheck 检查**

Run: `npm run typecheck`
Expected: PASS。

- [ ] **Step 2: 实现 `WorkerEditorModal.tsx`、`WorkerBindModal.tsx`、`WorkersSettingsPanel.tsx` 并接入 `SettingsWorkbench`**

按 Interfaces 实现。所有 `auth_check` 文本字段 `onInput` 直接更新对应 string state（不要用 `Number()` 把空串变 0）。`<datalist>` id 用稳定不冲突字符串（如 `'worker-model-options'` 因弹窗全局唯一）。注意 `WorkerBindModal` 内 checkbox 用 `checked={selectedGroups.includes(g.id)}` + `onChange` 更新 Set/数组 state。

- [ ] **Step 3: 验证 typecheck、build 与单测**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase2-models.test.js dist/tests/unit/dashboard-v3-phase1-models.test.js`
Expected: PASS。

- [ ] **Step 4: Commit**

```bash
git add web/src/features/settings/workers/WorkerEditorModal.tsx web/src/features/settings/workers/WorkerBindModal.tsx web/src/features/settings/workers/WorkersSettingsPanel.tsx web/src/features/settings/SettingsWorkbench.tsx
git commit -m "feat(web): implement native v3 external worker management and bulk binding"
```

---

### Task 6: MCP 完整管理迁入 Settings、预设新建、cached_tools 与数值空值一致性修复

**Files:**
- Modify: `web/src/features/agents/mcp-server-form-model.ts`
- Modify: `web/src/features/agents/McpServerFormModal.tsx`
- Create: `web/src/features/settings/mcp/McpServersManager.tsx`
- Modify: `web/src/features/settings/SettingsWorkbench.tsx`（`tab === 'mcp'` 换用 `<McpServersManager>`，清理旧 `handleTestMcp` 与不再使用的 import；注意 `mcpServers` prop 仍需传给 manager 或 manager 自加载 —— **选择 manager 自加载 `api.getMcpServers()` 获取 `presets`/`config_path`/`servers`**，成功后调 `onRefresh()` 同步 App 顶层 `mcpServers`）

**Interfaces:**
- Consumes: `api.getMcpServers()`（含 `presets` 与 `config_path`）、`api.saveMcpServer`、`api.patchMcpServerEnabled`、`api.deleteMcpServer`、`api.testMcpServer`（已走 `apiJsonResult`）。
- Produces:
  - `mcp-server-form-model.ts` 修改（**保持 Phase 1 已有测试 100% 通过**）：
    - `McpServerFormState` 的 `maxConcurrency`、`toolTimeoutSeconds`、`idleTtlSeconds` 类型改为 `number | ''`（默认值仍为 `2`、`180`、`600`）。
    - `buildMcpServerSaveBody`：`max_concurrency` 当 `s.maxConcurrency === ''` 或 `!Number.isFinite(Number(s.maxConcurrency))` 或 `<=0` 时用 `2`，否则 `Math.max(1, Math.round(Number(s.maxConcurrency)))`；`tool_timeout_seconds` 同理默认 `180`（`>=1`）；`idle_ttl_seconds` 当 `s.idleTtlSeconds === ''` 或 `!Number.isFinite(Number(s.idleTtlSeconds))` 或 `<0` 时默认 `600`，否则 `Math.max(0, Math.round(Number(s.idleTtlSeconds)))`（**显式 `0` 仍为 `0`，空串 `''` 为 `600`**）。
    - `parseArgsText` 改为 `text.split(/[,\n]/).map(s => s.trim()).filter(Boolean)`（同时支持逗号与换行，含空格元素不拆）。
    - 新增 `export interface McpPresetLike { id: string; title?: string; description?: string; config?: Record<string, unknown> }` 与 `export function mcpFormStateFromPreset(preset: McpPresetLike): McpServerFormState`：从 `preset.config` 提取 `transport`（`'streamable_http'` 否则 `'stdio'`）、`command`、`args`（数组 → `.join(', ')`）、`cwd`、`env`（对象 → `formatKvLines`）、`url`、`headers`（`formatKvLines`）、`network_policy`（`'allow_egress'` 否则 `'local_only'`）、`description`（优先 `config.description` 字符串，其次 `preset.description`）、`enabled`（`config.enabled !== false`）、`max_concurrency/tool_timeout_seconds/idle_ttl_seconds`（config 数字否则默认 `2/180/600`）以及 `id: preset.id`。
  - `McpServerFormModal.tsx`：
    - Props 增加可选 `preset?: McpPresetLike | null`（向后兼容，Agent 表单不传 preset 行为完全不变）。`useState` 初始：`serverId ? mcpServerToFormState(existing) : preset ? mcpFormStateFromPreset(preset) : mcpServerToFormState()`。卡片根 div 加 `data-mcp-form` 属性。
    - 三个数值 input 的 `onInput` 改为 `const v = e.currentTarget.value; patch({ maxConcurrency: v === '' ? '' : Number(v) })`（其它两个同理），消除清空时 `Number('')===0` 的 bug。
  - `export function McpServersManager(props: { lang: Lang; onRefresh: () => void }): JSX.Element`
    - 内部加载 `servers, presets, configPath`（`api.getMcpServers()`），本地 `notice`（`{tone:'ok'|'err'|'accent', text}`）、`busyKey`、`modal`（`{ serverId?: string; preset?: McpPresetLike | null; key: number } | null`）、`expandedTools`（`Record<string, boolean>`）、`testResults`（`Record<string, { ok: boolean; text: string }>`）。
    - `reload()` 重新 `api.getMcpServers()` 更新本地并调用 `props.onRefresh()`（同步 App 顶层 `mcpServers` 供 tab 计数与 Agent 表单使用）。
    - 根容器 `data-mcp-manager`。顶栏 `+ 新增 MCP Server`（`setModal({ key: Date.now() })`）、预设按钮区按 `category` 分组或平铺 chips `+ {p.title || p.id}`（title 属性放 `p.description`；点击 `setModal({ preset: p, key: Date.now() })`），`刷新` 按钮。说明文字提示：`network_policy` 为 `allow_egress` 的 server 需要 Role `data_policy=cloud_allowed` 才能绑定（防止 Phase 1 策略报错困惑）。
    - Server 卡片 `data-mcp-card={s.id}`：`name || id`、`id` mono、`transport` badge、`enabled` checkbox（label 启用，`api.patchMcpServerEnabled(s.id, !s.enabled)` 后 `reload()`）、`network_policy` badge（`allow_egress` accent/warn，`local_only` 普通）、`connected` 状态点（`已连接`/`未连接`）与 `in_flight`（若有）、endpoint 摘要（stdio: `command + ' ' + (args||[]).join(' ')`；http: `url`）、`cwd`（若有）、并发与超时摘要（`并发 {max_concurrency ?? 2} · 超时 {tool_timeout_seconds ?? 180}s · 空闲 {idle_ttl_seconds ?? 600}s`）、发现工具计数 `discovered_tool_count ?? cached_tools?.length ?? 0` 与 `查看工具 (N)` 展开按钮（展开显示 `cached_tools` 每行 `name` + `description` 摘要，无 `cached_tools` 时提示测试连接后刷新）。
    - 卡片按钮：`测试`（`api.testMcpServer(s.id)` → 返回体 `res.ok === true` 时显示 `连接成功 · tools={tools.length 或 discovered_tool_count} · {latencyMs}ms` 并 `await reload()` 更新 `cached_tools`；失败显示 `res.error || '测试失败'`）、`编辑`（`setModal({ serverId: s.id, key: Date.now() })`）、`删除`（`window.confirm` 后 `api.deleteMcpServer(s.id)`，`reload()`）。
    - 底部 `配置文件: {configPath}`（`data-mcp-config-path`）。
    - 弹窗渲染：`modal && <McpServerFormModal key={modal.key} zh={lang === 'zh'} serverId={modal.serverId} preset={modal.preset ?? null} mcpServers={servers} onClose={() => setModal(null)} onSaved={() => { void reload(); }} />`。
  - `SettingsWorkbench.tsx`：`tab === 'mcp'` 渲染 `<McpServersManager lang={lang} onRefresh={onRefresh} />`；移除旧 MCP 网格与 `handleTestMcp`（确认 `mcpServers` prop 仍用于 tab 标签计数 `MCP (${mcpServers.length})` 与类型定义）。`高级编辑 (旧版) ↗` 与 `projects` tab 保持不变。

- [ ] **Step 1: 追加 MCP 失败单测（覆盖 Review Focus 5 且不破坏 Phase 1 测试）**

在 `tests/unit/dashboard-v3-phase2-models.test.ts` 追加至少 3 个测试：
1. `mcp idle_ttl blank resets to 600 while explicit 0 stays 0 and other blanks reset to defaults`：`mcpServerToFormState({id:'x', transport:'stdio', command:'node'} as any)` 后设 `maxConcurrency=''`、`toolTimeoutSeconds=''`、`idleTtlSeconds=''` → body 分别为 `2, 180, 600`；设 `idleTtlSeconds=0` → `idle_ttl_seconds===0`；设 `idleTtlSeconds=-5` → `600` 或 `0`（实现选 `<0` 落 `600`，测试断言 `600`）。
2. `mcp preset prefill and args newline/comma parsing preserve exact tokens and http transport strips stdio fields`：构造 `McpPresetLike`（`id:'blender_x', config:{ transport:'stdio', command:'uvx', args:['--from', 'blender mcp pkg', 'blender-mcp'], network_policy:'local_only', max_concurrency:1, tool_timeout_seconds:300, idle_ttl_seconds:900, description:'local blender' }`）→ `mcpFormStateFromPreset` 的 `argsText` 经 `buildMcpServerSaveBody` 后 `args` 深等于原数组；`parseArgsText('--foo, bar baz\nqux')` 深等于 `['--foo','bar baz','qux']`；把 transport 切为 `streamable_http`、填 `url` 后 body 的 `command/cwd` 为 `undefined`、`env` 为 `undefined`、`url` 正确；`envText=''` 时 `env` 为 `undefined`（MCP 后端 `parseStringRecord` 对 `{}` 返回 undefined 亦清空，符合既有行为）。

- [ ] **Step 2: 跑测试确认 RED**

Run: `npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase2-models.test.js`
Expected: FAIL（新断言未实现，如 `mcpFormStateFromPreset` 未导出或 idle blank 当前为 0）。

- [ ] **Step 3: 实现模型修改、`McpServerFormModal` 增强与 `McpServersManager.tsx`，接入 `SettingsWorkbench`**

按 Interfaces 实现。修改 `McpServerFormModal` 后检查 `RolesPanel`/`AgentConfigForm` 调用 `<McpServerFormModal>` 处 props 类型仍通过（新增 `preset` 可选不影响）。

- [ ] **Step 4: 验证 GREEN、Phase 1 回归与 typecheck**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js dist/tests/unit/dashboard-v3-phase2-models.test.js`
Expected: 全部 PASS（Phase 1 的 MCP roundtrip 测试也必须保持绿）。

- [ ] **Step 5: Commit**

```bash
git add web/src/features/agents/mcp-server-form-model.ts web/src/features/agents/McpServerFormModal.tsx web/src/features/settings/mcp/McpServersManager.tsx web/src/features/settings/SettingsWorkbench.tsx tests/unit/dashboard-v3-phase2-models.test.ts
git commit -m "feat(web): full mcp management in settings with presets and tool cache"
```

---

### Task 7: Bug 跟踪与路线图更新、全量回归

**Files:**
- Modify: `docs/dev/bug-tracker.md`（先 Read 文件尾部确认下一个 BUG 编号与表格/条目格式 —— 预期从 **BUG-041** 开始；把 Phase 2 修的典型问题记入：Worker `inference_mode` 切换省略 `backend/model_id` 导致旧绑定残留 400、`api_key_env` 非字符串丢 env 绑定与 `models` 误传清空风险防护、MCP `idle_ttl_seconds` 清空落 `0` 不一致修复、Worker/MCP 测试失败 400 字符串 `error` 显示笼统问题修复；编号按实际下一个递增）
- Modify: `docs/dev/roadmap.md`（先 Grep `P3` / `Dashboard` / `v3` / `Phase` 定位 Phase 1 之后记录的 v3 替代 v2 路线图条目，将 Phase 2「模型与设置完整编辑器（Backends Key 池/模型目录/能力绑定、Workers CRUD/auth_check/批量绑定、MCP 管理）」标记为已完成或按文件既有格式补充进度说明；**不要**把 Phase 3/4 标成完成）

- [ ] **Step 1: 运行完整 typecheck、普通全量测试与 security 全量测试**

Run（在 worktree 根目录）:
`npm run typecheck && npm test && npm run test:security`
Expected: `typecheck` 0 退出；`npm test` 与 `test:security` 均 `fail 0`（Phase 1 基线为 `npm test` 1157 pass / 6 skipped，`test:security` 896 pass / 5 skipped；本阶段新增单测后通过数应相应增加，跳过数为平台条件预期跳过，失败必须为 0）。若 `npm test` 内已有 `build`，无需重复单独 build。

- [ ] **Step 2: 更新 `docs/dev/bug-tracker.md` 与 `docs/dev/roadmap.md` 并核对无意外文件**

Run: `git status --short`
Expected: 仅预期的文档与代码改动（worktree 内不应出现 `.superpowers/` 之外的临时文件，`.superpowers/` 不提交）。文档中 Phase 1 验证记录如提及其他阶段遗留 Deferred minors 保持原样。

- [ ] **Step 3: Commit**

```bash
git add docs/dev/bug-tracker.md docs/dev/roadmap.md
git commit -m "docs: record v3 phase 2 settings parity fixes and roadmap progress"
```

---

### Task 8: 独立整分支审查、修复、合并本地 main 与实机浏览器验证

> 本任务按既定 Native 节奏执行（使用 `requesting-code-review` / `executing-plans` 约定与 `review-package` 脚本），不使用 `window.confirm` 绕过真实浏览器确认之外的假数据污染。

- [ ] **Step 1: 生成审查包并派发独立审查子代理**

在 worktree 跑 `review-package`（脚本路径 `/Users/zhangxiaotian/.kimi-code/plugins/managed/superpowers/skills/subagent-driven-development/scripts/review-package <PLAN> <MERGE_BASE> HEAD`），用 `Agent(subagent_type="coder", model="kimi-code/kimi-for-coding")` 套 `requesting-code-review/code-reviewer.md` 做只读审查，重点检查：密钥掩码泄露或误提交、`api_key_env`/`is_local`/`models`/`role_policy_overrides` 静默丢失、`inference_mode` 切换残留、Worker `auth_check`/`env` 清空语义、`SettingsWorkbench` 旧版链接与 `projects` tab 是否保留、`highlightCapability` 选择器是否唯一、Preact 受控输入/闭包陈旧状态、纯模块是否有运行时 import。

- [ ] **Step 2: 一轮修复 Critical / Important（每项 RED→GREEN）**

对审查发现的 Critical/Important 逐条写失败测试（纯逻辑问题）→ 复现失败 → 修复 → 测试转绿。Minor 记台账延后，审查方 `Declined to judge` 的条目以 `Final: Ruling: ... — 代价` 记入 `.superpowers/sdd/` 台账并在最终汇报列出。修复后重跑：

Run: `npm run typecheck && npm test && npm run test:security`
Expected: 全部 0 fail。提交修复 commit。

- [ ] **Step 3: 合并到本地 `main` 并重新构建、重启本机 `kdk web`**

在主仓库 `/Users/zhangxiaotian/Workspace/CodeWorks/KestrelDock` 确认 `git status --short` 仅 `?? outputs/` 后合并分支（`git merge --no-ff feat/v3-phase2-models-settings` 或 ff，保持线性可读即可，不 `git push`）。在主仓库执行 `npm run build` 与 `npm run typecheck`。用 `lsof -nP -iTCP:8787 -sTCP:LISTEN` 找到**真实监听 PID**，`kill <PID>` 后带完整 PATH（含 `/opt/homebrew/bin` 与 `.omlx/bin`）后台启动 `nohup node /opt/homebrew/bin/kdk web > /tmp/kdk-web-p2.log 2>&1 &`，验证 `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/api/status` 返回 `200`，且首页加载的 `dist/web/assets/app-*.js` hash 已更新。

- [ ] **Step 4: 实机浏览器 E2E 验证（零依赖 CDP 驱动独立临时 Chrome profile）**

环境无 Playwright/Puppeteer，不安装依赖：用 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new --remote-debugging-port=9335 --user-data-dir=/tmp/kdk-p2-chrome ...` + Node 内置 `WebSocket`/`fetch` 通过 CDP `Runtime.evaluate` 与 `Page.captureScreenshot` 验证。若本地回环需要登录 token，先检查 `/api/status` 与页面 `/auth/session` 状态（Phase 1 实测本机回环免认证；若 `/auth/session` 显示需 token 则从本机配置只读取入内存注入 `Authorization`/session，绝不写入仓库或截图）。

验证项（**全部用一次性 `e2e_v3_p2_` 前缀 fixture，测完彻底清理**）：
1. 记录测试前基线快照（只读 API）：现有后端名称与每个后端的 `api_key_masked`/`api_key_env`/`is_local`/`models`、`capability_bindings` 全量 JSON、`allow_cloud_for_builtin_roles`、Worker id 列表、MCP `context7` 与 `fetch` 配置（`command/args/url/env/network_policy/enabled` 等）与 `cached_tools` 数量、工作流目录条数、用户会话 `chat_my5of3xo_c5bb3442` 存在。
2. **Backends**：
   - 打开 `模型与设置` → `模型池` tab，验证预设条 7 个按钮渲染；点击 `+ DeepSeek` 预设，验证 `BackendEditorModal` 预填 `base_url=https://api.deepseek.com/v1`、`api_key_env=DEEPSEEK_API_KEY`、`is_local=false`，`apiKey` 密码框值为 `''`。
   - 改成一次性名称 `e2e_v3_p2_bk`（`is_local` 勾选保持 true 或 false 按测试目标 —— 改为勾选 `is_local=true` 验证非默认布尔保存），填入假 key `e2e-secret-key-12345678` 与 `api_key_env`（如留空先测 key，再补测 `E2E_P2_FAKE_ENV` env 名保存不被剥），添加一行 pool key `k1`（填 secret），保存后卡片出现。
   - 重新打开 `e2e_v3_p2_bk` 编辑：断言 `apiKey` 输入框值仍为 `''`（mask 只在 placeholder）、pool `k1` 的 `apiKey` 也为 `''`；不改密钥直接保存；从后端只读检查配置文件（或 `/api/backends` 的 `has_api_key`/`api_key_masked` 与 `api_keys`）确认密钥 mask 未变、pool key 未丢、`is_local` 保持 true、未意外创建 `models` 清空。再 `DELETE` 前先验证若被 capability 引用时后端 400 原文展示：临时把某测试自定义 capability 槽位（不要动用户现有 capability 槽位！用 `e2e_v3_p2_cap` 自定义槽位绑定到 `e2e_v3_p2_bk :: fake-model`）通过能力绑定行保存（验证 `PUT /api/backends/config` 后原有其它 bindings 与 `role_policy_overrides` 未变），然后点删除该后端确认弹窗显示引用错误文案或先在 UI 清掉 `e2e_v3_p2_cap` 行再删除成功。**注意 `e2e_v3_p2_cap` 保存进 `capability_bindings` 后即使后端删了绑定仍在 —— 收尾清理：后端 `saveBindingsAndPolicy` 只增改不删键，无法通过 API 删除单个 capability key！因此 E2E 不要往 `capability_bindings` 写入新的持久 capability 键名！**
     - **纠正方案（必须遵守）**：测试 capability 绑定编辑与快速绑定时，只读验证表单草稿状态变化（例如在某未占用槽位草稿输入 model 但不点保存，或点击某模型行的快速绑定下拉选择但用 `window.fetch` 包装拦截 `PUT /api/backends/config` 检查请求 body 是否完整包含其它 bindings 与目标槽位新值后返回 mock 200，不真实落盘）；`PUT /api/backends/config` 的真实落盘验证只允许在隔离临时配置环境（或仅验证 `allow_cloud_for_builtin_roles` 保存前后布尔值再恢复原值 —— 若原值为 false 改 true 保存后再改回 false 即可完全复原，且不动任何 `capability_bindings` 键值！）。**绝不向真实 `users backends yaml` 添加不可删除的新 capability 键。**
   - 在 `e2e_v3_p2_bk` 模型目录区验证空目录提示、手动绑定选择交互正常，随后删除 `e2e_v3_p2_bk`（不引用任何真实 capability）确认卡片消失。
3. **Workers**：在 Settings `外部 Worker` tab 点预设 `+ Claude Code`（或 `+ 新增 Worker`）打开编辑器，改 id 为 `e2e_v3_p2_wk`，command 用本地真实存在的 `node`，args 填 `-e, process.exit(0)`（或 L1 检查只检查可执行文件不执行 prompt，用 `node` 最稳），`inference_mode` 选 `self_managed_cloud`（`network_policy` 自动 `allow_egress`），`auth_check` 填 `env_any: E2E_NONEXISTENT_VAR` 或留空先测保存 → 卡片出现且 `auth_check` 预填往返不丢（编辑后再打开验证 `title`/`command`/`args` 正确）；切换 `inference_mode` 到 `kdk_backend` 保存成功（验证 `backend/model_id` 被清 null 不触发 400）并观察 `use_node_backend_proxy` 自动 true；点 `L1/L2 配置与命令检查`（可拦截 fetch 确认 body 为 `{}`）与 `L3 真实冒烟测试`（拦截确认 body `{live:true}` 或真实运行对 `node` 无害短命令 —— 用 fetch 拦截 mock 返回避免 L3 产生模型调用费用/超时）；打开绑定弹窗选择目标但不真改用户角色绑定（拦截 `POST /api/workers/e2e_v3_p2_wk/bind` 检查 body `groups/roles/set_default/unbind` 结构）后关闭；PATCH 启停切换一次确认生效；最后 `DELETE` 删除 `e2e_v3_p2_wk` 确认卡片消失。
4. **MCP**：在 Settings `MCP` tab 验证 `context7` 与 `fetch` 卡片显示 `cached_tools` 计数、`查看工具` 展开出现工具名（如 `resolve-library-id`）、底部显示 `配置文件:` 路径。点预设 `+ Blender`（或任一 stdio 预设）打开弹窗确认 `args`/`command` 预填，改 id 为 `e2e_v3_p2_mcp` 保存，卡片出现；用 PATCH 启停开关切换一次；再打开编辑验证 `max_concurrency`/`tool_timeout_seconds`/`idle_ttl_seconds` 值未被改动、清空 `idle_ttl_seconds` 保存后落 `600`；删除 `e2e_v3_p2_mcp` 确认消失。
5. **收尾断言与清理**：核对步骤 1 的所有基线（原有后端密钥 mask/env/is_local 完全一致、`capability_bindings` 与 `allow_cloud_for_builtin_roles` 恢复原值、原 Worker 列表一致、`context7` 与 `fetch` 配置及 `cached_tools` 数未减少、会话 `chat_my5of3xo_c5bb3442` 仍存在、无 `e2e_v3_p2_*` 残留后端/Worker/MCP）。用 `ReadMediaFile` 查看关键截图（后端卡片+绑定面板、Worker 编辑器、MCP 管理）确认排版无破版。杀掉临时 Chrome 进程，删除临时 profile 目录。
6. 验证证据追加到 `docs/dev/bug-tracker.md` 或按仓库 Phase 1 惯例的验证记录位置（参考 Phase 1 提交 `82e5755` 改动的文件，先 `git show --stat 82e5755` 查看惯例位置），提交文档 commit 到本地 `main`（不 push）。

- [ ] **Step 5: 清理 worktree 并汇报**

先 `rm /tmp/kdk-p2/node_modules`（删除符号链接本身，绝不 `rm -rf` 跟随链接），再 `git worktree remove /tmp/kdk-p2`、`git branch -d feat/v3-phase2-models-settings`。确认 `git status --short` 仅 `?? outputs/`，向用户汇报 Phase 2 交付内容、审查 Rulings 与 Deferred minors、实机验证结果与本地 `main` 未推送提交数。
