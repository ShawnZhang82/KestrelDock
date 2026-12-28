# V3 Phase 3 Agent 版本治理与运行质量面板 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 v3 `AgentsWorkbench` 中补齐自定义 Agent 的版本治理（版本列表、激活/回滚/废弃、注册不可变新版本、灰度策略、审计事件）与 `运行与质量` 子标签（Agent Runs 列表与详情、Catalog 就绪度与实时校验、质量报告、路由模拟器），使用户无需回到 v2。

**Architecture:** 后端只做纯增量字段补充（`AgentVersionView` 增 `owner`/`deprecation_note`，`GET /api/agents/:id/versions` 增返回 `rollout`）；前端所有校验与 payload 组装放在零运行时 import 的纯模型模块，用 `ts.transpileModule` + `vm` 单测。UI 用原生 Preact 组件：`AgentConfigForm` 内部增加 `基本配置 / 版本治理` 两个视图切换（组件不卸载，未保存表单草稿不丢），`AgentsWorkbench` 新增第 6 个子标签 `运行与质量` 承载四个分区。

**Tech Stack:** TypeScript, Preact 10 hooks, Vite, Node `node:test` + `ts.transpileModule` + `vm`。禁止新增任何 npm 依赖。

**Spec:** `docs/superpowers/specs/2026-12-27-v3-full-parity-replace-v2-design.md`（§2.4、§2.5、§3 决策 2/4/5、§4 Phase 3）。

## Global Constraints

- **纯模型零运行时 import**：`version-governance-model.ts` 与 `ops-model.ts` 只允许 `import type`；单测用抛错 `require` 的 `vm` 沙箱加载。
- 新单测统一放 `tests/unit/dashboard-v3-phase3-governance.test.ts`，在 Task 1 将 `'unit/dashboard-v3-phase3-governance.test.js'` 加入 `scripts/run-tests.mjs` 的 `SECURITY_TEST_FILES`（紧跟 `'unit/dashboard-v3-phase2-models.test.js'` 后）。
- 不新增依赖；沿用 `shell.css` 既有类（注意 Phase 2 已修复：边框用 `var(--border-default)`，背景用 `var(--bg-surface)`/`var(--bg-surface-2)`，**不要再用未定义的 `var(--border)`**）。
- **已核实后端契约（不得按 v2 错误表单或猜测字段名偏离）**：
  - `POST /api/agents/:id/versions` 走 `registerAgentVersion`，接收 `AgentDefinitionSchema`（`.strict()`，仅 22 个键：`id, version, owner, role, enabled, description, compatibility, preferred_worker, network_scope, mcp_tools, skills, persona_overlay, reasoning_style, model_tier, focus_bias, memory_namespace, allowed_workflows, chat_exposure, soul, delegation_enabled, allowed_subagents, data_policy`）。`soul`/`persona_overlay`/`preferred_worker`/`memory_namespace` 等可选字符串不接受 `null` 或 `''`，空白时**省略键**；`mcp_tools[].allow` 要求 `min(1)`，空 `allow` 项过滤掉；`owner` 必须等于 active release 的 owner；重复版本 400 且不自动激活（返回 201 `{ release }`）。
  - `POST .../activate` 与 `/rollback` body 为 `{ version, reason, allow_deprecated? }`（`reason.trim().length >= 3` 且 `reason.length <= 512`）；`/deprecate` body 为 `{ version, note }`（同长度规则），不能废弃 `active_version`（前端禁用按钮，后端拒绝抛错）。动作失败返回 409 `{ error: { message: 'Agent version operation was rejected' } }`，400/409 的 `error.message` 原样展示。
  - 灰度接口是 `POST /api/agents/:id/rollout`，body 必须是 `{ policy: policyObjectOrNull }`（route `roles` 无关，见 `routes/agents.ts:163-166` 读 `body['policy']`）。percentage policy 形如 `{ strategy: 'percentage', candidate_version, percentage: 0..100 }` —— **绝不发送 `salt`**（后端 `setAgentRolloutPolicy` 拒绝客户端 salt 并生成 `randomUUID()`，即便 `GET` 返回带 `salt` 也不能回传）；allowlist 为 `{ strategy: 'allowlist', candidate_version, initiator_ids: string[] }`（1–500 个、去重，每个匹配 `/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/`）。candidate 必须非当前 `active_version`、存在、enabled、非 deprecated。
  - `GET /api/agents/:id/version-events?limit=&after_id=` 返回 `{ events, next_after_id, has_more }`，`events` 项为 camelCase `{ id, createdAt, agentId, action, actor, fromVersion, toVersion, reason, payload }`，SQL `ORDER BY id ASC` 按时间正序返回，`limit` 钳制 1–500。
  - `GET /api/agents/runs` 参数：`agent_id, agent_version, status, node_id, since, until, limit`（`status` 限 `queued|preparing|running|validating|retry_wait|succeeded|failed|cancelled|timed_out`；`limit` 整数 1–200 默认 50；`since/until` 可解析 ISO 日期）。列表项 `AgentRunSummaryView` 字段 snake_case：`run_id, agent_id, agent_version, role, status, node_id, trace_id, parent_run_id, created_at, started_at, finished_at, summary, error, stop_reason, turns_used, tool_calls_used, tokens_used, child_runs_count, artifacts_count, verification_outcome`。详情 `GET /api/agents/runs/:runId` 返回 `{ detail }`，`detail` 字段：`run, agent_id, agent_version, role, status, node_id, trace_id, parent_run_id, stop_reason, contract_summary, plan_summary, checkpoint, child_runs[{run_id,agent_id,agent_version,role,status,created_at,finished_at,stop_reason}], artifacts[{name,relativePath,mimeType,sizeBytes}], verification_result, recovery_plan, links{trace_timeline,quality_report,task_events}`。
  - `GET /api/agents/quality` 参数：`days`（int **1–365** 默认 30）、`agent_id`、`task_class`（匹配 `TASK_CLASS_RE`）、`difficulty_band`（`low|medium|high|unclassified`）、`min_sample_size`（int **5–100** 默认 10）、`limit`（int **100–5000** 默认 2000）——注意 **`limit` 最小是 100 不是 1**。返回直接是 report 对象 `{ generated_at, window, minimum_sample_size, scanned_agent_tasks, included_terminal_tasks, samples_truncated, cohorts, evidence_sources, limitations, ... }`。
  - `POST /api/agents/route` 走 `planAgentRoute(body)` → `AgentRoutingRequirementsSchema`（`.strict()`）：**`task_class` 必填**（`/^[a-z][a-z0-9_-]{0,47}(?:\/[a-z][a-z0-9_-]{0,47})?$/`，语义为角色组或角色 ID），其它合法键只有 `required_tools, required_mcp_tools, backend, model_id, min_context_tokens, min_output_tokens, requires_vision, allow_partial, verify`。v2 `agent-studio.ts` 发送的 `role`/`maxPermissionTier`/`requiredTools` 会被 strict schema 直接拒绝（v2 原 bug），v3 必须发送正确的 `task_class` 与 `required_tools`，绝不发送 `maxPermissionTier`。
  - `GET /api/agents/catalog?verify=true` 返回 `{ agents, tombstoned_agent_ids, generated_at }`；`agents` 项含 `id, version, active_version, owner, role, description, source, chat_exposure, enabled, effective_enabled, compatible, compatibility_reason, deprecated, rollout_candidate, versions_count, compatibility, declared_capability, verified_runtime_readiness, links{capabilities,quality_report,versions,runs}`（其中 `links.quality_report` 形如 `/api/agents/quality?agent_id=...`）。
  - 产物下载 URL 复用 `api.ts` 已导出的 `artifactDownloadUrl(taskRunId, name)`（对应 `/api/tasks/:runId/artifacts/:name/download`）。
- `AgentConfigForm` 是普通 `.inline-card` 面板（非模态弹窗），由 `AssistantsPanel` 与 `SubagentsPanel` 条件渲染。新增内部视图切换时 `AgentConfigForm` 组件本身**必须保持挂载**，只用 `{innerTab === 'basic' && (...)}` 条件渲染内部 JSX，使 `v`、`mcpDraft`、`focusText` 等 `useState` 在切换视图后完整保留。
- 不 push GitHub；合并到本地 `main` 后重启本机 `kdk web`(8787) 做真实浏览器验收。

## Review Focus

1. **普通表单 Save 与“注册新版本”混淆导致历史版本被覆盖或灰度被重置**：普通 Save 按钮旁明确提示保存会覆盖当前版本号并清除灰度（`PUT` 现有行为），“注册新版本”只发 `POST /versions` 且**不自动调用 activate**，注册后仅高亮新版本并提示手动点激活；`buildRegisterVersionPayload` 的 `owner` 锁定为 active release owner 而非用户正在编辑但未保存的 `owner` 输入框（Task 2 单测 + Task 3 实现钉死）。
2. **注册新版本 payload 触发 `AgentDefinitionSchema.strict()` 400 但只收到笼统错误**：空白 `soul`/`persona_overlay`/`preferred_worker`/`network_scope`/`reasoning_style`/`model_tier`/`memory_namespace` 一律省略而不是发 `null`/`''`，空 `allow` 的 MCP 行剔除，不含 `whitelistMode`/`active_version`/`source` 等非 schema 键（Task 2 单测钉死，并用真实 `AgentDefinitionSchema` 在后端测试中 `.safeParse` 验证产物通过 strict 校验）。
3. **从带 `salt` 的既有 percentage 灰度策略预填后再保存触发后端拒绝客户端 `salt` 的 409**：`rolloutPolicyToFormState` 不存 `salt`，`buildRolloutPolicyBody` 只输出 `{ policy: { strategy, candidate_version, percentage } }` 或 `{ policy: null }`；allowlist 自动去重且校验 `INITIATOR_ID_RE`（Task 2 单测钉死）。
4. **路由模拟器照抄 v2 错误字段名导致每次请求 400**：`buildRouteSimulatorBody` 必填 `task_class`（角色组或 `group/role`），使用 `required_tools`，绝不发送 `role`/`maxPermissionTier`/`requiredTools`；`task_class` 缺失或含大写/非法字符时本地报错不发请求（Task 4 单测钉死）。
5. **质量报告与 Runs 查询因参数越界返回 400（如 `limit=50` 给 quality、`min_sample_size=1`）**：`buildQualityQuery` 按真实 schema 校验 `days 1–365`、`min_sample_size 5–100`、`limit 100–5000`、`difficulty_band` 枚举，默认空值省略让后端用 schema 默认值；`buildAgentRunsQuery` 校验 `limit 1–200`、合法 `status` 枚举与可解析 `since` 日期并转 ISO（Task 4 单测钉死）。

---

### Task 1: 后端增量 `AgentVersionView` 字段、`/versions` 返回 rollout 与 `api.ts` 封装

**Files:**
- Modify: `dispatcher/core/agent-registry.ts`（`AgentVersionView` 299–310 行、`listAgentVersions` 759–786 行）
- Modify: `dispatcher/web/routes/agents.ts:125-133`（`GET /versions` 响应增加 `rollout`）
- Modify: `web/src/lib/api.ts`（类型定义区与 `getAgentsCatalog` 774 行及 Agent 方法区 893–905 附近）
- Modify: `scripts/run-tests.mjs`（`'unit/dashboard-v3-phase2-models.test.js'` 后加入 `'unit/dashboard-v3-phase3-governance.test.js'`）
- Test: `tests/unit/dashboard-v3-phase3-governance.test.ts`（新建）

**Interfaces:**
- Consumes: `AgentRegistry`（constructor 参考 `tests/unit/dashboard-v3-phase1-models.test.ts:213-222` 的真实实例化方式）、`dispatcher.agentRegistry`（`public readonly`，可直接调 `getAgentRolloutPolicy(agentId)`）。
- Produces:
  - 后端 `AgentVersionView` 新增可选字段 `deprecation_note?: string | null; owner?: string;`，`listAgentVersions` 在 builtin 分支填 `deprecation_note: null, owner: builtin.owner`，在 catalog 分支填 `deprecation_note: release.deprecation_note ?? null, owner: release.owner`。
  - 后端 `GET /api/agents/:id/versions` 返回 `{ versions, rollout: dispatcher.agentRegistry.getAgentRolloutPolicy(agentId) ?? null }`（404 行为不变）。
  - `api.ts` 导出接口（字段类型与 Global Constraints 已核实结构一致）：
    - `AgentVersionItem { agent_id: string; version: string; role: string; active: boolean; deprecated: boolean; enabled: boolean; compatible: boolean; compatibility_reason: string | null; rollout_candidate: boolean; rollout_strategy: 'percentage' | 'allowlist' | null; deprecation_note?: string | null; owner?: string }`
    - `AgentRolloutPolicyInfo = { strategy: 'percentage'; candidate_version: string; percentage: number; salt?: string } | { strategy: 'allowlist'; candidate_version: string; initiator_ids: string[] }`
    - `AgentVersionEventItem { id: number; createdAt: string; agentId: string; action: string; actor: string; fromVersion: string | null; toVersion: string | null; reason: string | null; payload?: Record<string, unknown> }`
    - `AgentRunSummaryItem { run_id: string; agent_id: string | null; agent_version: string | null; role: string; status: string; node_id: string; trace_id: string | null; parent_run_id: string | null; created_at: string; started_at: string | null; finished_at: string | null; summary: string | null; error?: { code: string; message: string } | null; stop_reason: string | null; turns_used: number | null; tool_calls_used: number | null; tokens_used: number | null; child_runs_count: number; artifacts_count: number; verification_outcome?: string | null }`
    - `AgentRunDetailData`（`status?: string; role?: string; agent_id?: string | null; agent_version?: string | null; node_id?: string; trace_id?: string | null; parent_run_id?: string | null; stop_reason?: string | null; run?: Record<string, unknown>; contract_summary?: Record<string, unknown> & { objective?: string | null; acceptance_criteria?: string[] } | null; plan_summary?: Record<string, unknown> | null; checkpoint?: Record<string, unknown> | null; child_runs?: Array<{ run_id: string; agent_id: string | null; agent_version: string | null; role: string; status: string; created_at: string; finished_at: string | null; stop_reason: string | null }>; artifacts?: Array<{ name: string; mimeType?: string; sizeBytes?: number }>; verification_result?: Record<string, unknown> | null; recovery_plan?: Record<string, unknown> | null; links?: { trace_timeline: string | null; quality_report: string; task_events: string }` — 注意花括号配对正确）。
    - `AgentQualityCohortItem`（`cohort: { agent_id: string; agent_version: string; role_id: string; role_group: string; difficulty_band: string }; sample_size: number; completed_tasks: number; status_counts: { succeeded: number; failed: number; timed_out: number; cancelled: number }; success_rate: number | null; failure_rate: number | null; latency_ms?: { total_p50?: number | null; total_p95?: number | null; runtime_p50?: number | null; runtime_p95?: number | null } & Record<string, unknown>`）与 `AgentQualityReportData`（`generated_at?: string; window?: { days: number; since: string; until: string }; minimum_sample_size?: number; scanned_agent_tasks?: number; included_terminal_tasks?: number; samples_truncated?: boolean; cohorts?: AgentQualityCohortItem[]; evidence_sources?: string[]; limitations?: string[]; [key: string]: unknown`）。
    - 扩展 `AgentSummary` 增加可选字段 `version?: string; active_version?: string; owner?: string; enabled?: boolean; compatible?: boolean; compatibility_reason?: string | null; deprecated?: boolean; rollout_candidate?: boolean; versions_count?: number; compatibility?: { platforms?: string[]; architectures?: string[] }; declared_capability?: { backend?: string | null; model_id?: string | null; capability?: string | null; adapter?: string | null; permission_tier?: string } & Record<string, unknown>; verified_runtime_readiness?: { overall_status?: string; verification_requested?: boolean } & Record<string, unknown>; links?: { capabilities: string; quality_report: string; versions: string; runs: string }`。
    - 修改 `getAgentsCatalog: (verify?: boolean)` → 请求 `verify ? '/api/agents/catalog?verify=true' : '/api/agents/catalog'`（返回类型中 `agents?: AgentSummary[]` 保持不变兼容现有调用者）。
  - 新增 `api` 方法（路径参数全部 `encodeURIComponent`）：
    - `getAgentVersions: (id: string) => apiJson<{ versions: AgentVersionItem[]; rollout?: AgentRolloutPolicyInfo | null }>(...'/versions')`
    - `registerAgentVersion: (id: string, body: Record<string, unknown>) => apiJson<{ release?: Record<string, unknown> }>` POST `/versions`（201 属于 res.ok）
    - `activateAgentVersion: (id: string, body: { version: string; reason: string; allow_deprecated?: boolean })` POST `/activate`
    - `rollbackAgentVersion: (id: string, body: { version: string; reason: string; allow_deprecated?: boolean })` POST `/rollback`
    - `deprecateAgentVersion: (id: string, body: { version: string; note: string })` POST `/deprecate`
    - `setAgentRollout: (id: string, policy: Record<string, unknown> | null)` POST `/rollout` body `JSON.stringify({ policy })` 返回 `apiJson<{ policy?: AgentRolloutPolicyInfo | null }>`
    - `getAgentVersionEvents: (id: string, opts?: { limit?: number; after_id?: number })` GET `/version-events`（非空参数拼 `URLSearchParams` 前缀 `?`）返回 `{ events?: AgentVersionEventItem[]; next_after_id?: number; has_more?: boolean }`
    - `getAgentCapabilities: (id: string, opts?: { verify?: boolean; version?: string })` GET `/capabilities`（`verify=true` 或 `version` 非空拼 query）返回 `Record<string, unknown>`
    - `getAgentRuns: (query?: string) => apiJson<{ runs?: AgentRunSummaryItem[]; total?: number }>` 请求 `'/api/agents/runs' + (query ?? '')`（`query` 传带 `?` 前缀的字符串）
    - `getAgentRunDetail: (runId: string) => apiJson<{ detail: AgentRunDetailData }>` GET `/api/agents/runs/:runId`
    - `getAgentQualityReport: (pathOrQuery?: string) => apiJson<AgentQualityReportData>` — 若 `pathOrQuery` 以 `'/api/agents/quality'` 开头直接用它作为 URL，否则拼接 `'/api/agents/quality' + (pathOrQuery || '')`（兼容 Catalog `links.quality_report` 与 query 字符串两种调用）。
    - `planAgentRoute: (body: Record<string, unknown>) => apiJson<Record<string, unknown>>` POST `/api/agents/route`

- [ ] **Step 1: 写后端失败单测并注册测试文件**

在 `tests/unit/dashboard-v3-phase3-governance.test.ts` 写入与 Phase 1 相同的 `loadPureTsModule` 辅助函数和首个真实 `AgentRegistry` 测试（setup 参照 Phase 1 测试 210–225 行：`fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p3-'))`、`loadConfig({ projectRoot: process.cwd() })`、`RoleRegistry.load(...)`、`new AgentRegistry(roles, path.join(tmp, 'agents.yaml'), { overlaysPath: ... })`，测试后 `fs.rmSync(tmp, { recursive: true, force: true })`）：
- 测试名：`listAgentVersions exposes owner and deprecation_note and rollout policy lookup works`
- `registry.upsertAgent({ id: 'ver_meta_a', role: 'general/researcher', version: '1.0.0', owner: 'team-owner' })` → `registerAgentVersion('ver_meta_a', { id: 'ver_meta_a', role: 'general/researcher', version: '1.1.0', owner: 'team-owner' }, 'local_operator')`（`AgentRegistry.registerAgentVersion(id, input)` 为精确 2 参数签名，无 actor 第三参）。
- `registry.deprecateAgentVersion('ver_meta_a', '1.1.0', 'known regression in 1.1.0')`（精确 3 参数签名 `(id, version, note)`）。
- 断言 `listAgentVersions` 找到 `1.1.0` 项 `owner === 'team-owner'`、`deprecation_note === 'known regression in 1.1.0'`，`1.0.0` 项 `active === true` 且 `owner === 'team-owner'`。
- `registry.setAgentRolloutPolicy`（在 deprecate 之前测 rollout policy：注册 `1.2.0` 后设 `{ strategy: 'percentage', candidate_version: '1.2.0', percentage: 25 }`）→ `getAgentRolloutPolicy('ver_meta_a')` 返回 `candidate_version === '1.2.0'` 且带 `salt`（测试确认原始 policy 含 salt，为 Task 2 的剥离 `salt` 测试提供真实数据形状）。
- 将新测试文件加入 `scripts/run-tests.mjs` `SECURITY_TEST_FILES`。

- [ ] **Step 2: 跑测试确认 RED**

Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/dashboard-v3-phase3-governance.test.js`
Expected: FAIL（`owner`/`deprecation_note` 为 undefined）。

- [ ] **Step 3: 实现后端字段与 `api.ts` 类型/方法**

按 Produces 修改 `agent-registry.ts`、`routes/agents.ts`、`api.ts`、`scripts/run-tests.mjs`。已核实的 `AgentRegistry` 方法签名：`registerAgentVersion(id: string, input: unknown)`（2 参）、`deprecateAgentVersion(id: string, version: string, note: string)`（3 参）、`setAgentRolloutPolicy(id: string, rawPolicy: unknown)`（2 参）。

- [ ] **Step 4: 验证 GREEN 与 typecheck**

Run: `npm run typecheck && npx tsc -p tsconfig.json && node --test dist/tests/unit/dashboard-v3-phase3-governance.test.js dist/tests/unit/dashboard-v3-phase2-models.test.js`
Expected: 全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add dispatcher/core/agent-registry.ts dispatcher/web/routes/agents.ts web/src/lib/api.ts scripts/run-tests.mjs tests/unit/dashboard-v3-phase3-governance.test.ts
git commit -m "feat(api): expose agent version owner/deprecation note and rollout with typed web api"
```

---

### Task 2: 版本治理纯模型（严格 schema 注册体、reason 校验、rollout body 剥离 salt）

**Files:**
- Create: `web/src/features/agents/version-governance-model.ts`
- Test: `tests/unit/dashboard-v3-phase3-governance.test.ts`（追加测试；本任务还引入真实后端 `AgentDefinitionSchema` 校验生成的注册 payload）

**Interfaces:**
- Consumes: `import type { AgentFormSubmitValues } from './agent-form-payload';` 与 `import type { AgentRolloutPolicyInfo, AgentVersionItem } from '../../lib/api';`（仅 type import）。
- Produces:
  - `SEMVER_RE: RegExp`（精确复制 `agent-registry.ts:13` 的 SemVer 正则字符串）、`REASON_MIN = 3`、`REASON_MAX = 512`、`INITIATOR_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/`。
  - `validateVersionReason(text: string): string | null` — `text.trim().length < 3 || text.length > 512` 返回中文错误 `'说明长度需为 3–512 个字符'`，否则 `null`。
  - `buildVersionActionBody(action: 'activate' | 'rollback' | 'deprecate', version: string, reasonText: string, allowDeprecated = false): { ok: true; body: Record<string, unknown> } | { ok: false; error: string }` — `deprecate` 返回 `{ version, note: reasonText.trim() }`；`activate/rollback` 返回 `{ version, reason: reasonText.trim(), ...(allowDeprecated ? { allow_deprecated: true } : {}) }`；先校验 `version.trim()` 非空与 `validateVersionReason`。
  - `buildRegisterVersionPayload(v: AgentFormSubmitValues, activeOwner: string, targetVersion: string): { ok: true; body: Record<string, unknown> } | { ok: false; error: string }`：
    - 校验 `SEMVER_RE.test(targetVersion.trim())`（失败返回 `'版本号需符合 SemVer，例如 1.2.0'`）、`v.role` 匹配 `/^[a-z][a-z0-9_-]{0,47}\/[a-z][a-z0-9_-]{0,47}$/`、`v.description.trim().length <= 512`。
    - `owner = activeOwner.trim() || v.owner.trim() || 'local'`。
    - `compatibility` 始终为对象 `{ platforms: [...v.compatibility_platforms], architectures: 逗号拆分去重 }`。
    - 基础键 `id, version, owner, role, enabled, description, compatibility, chat_exposure, delegation_enabled, data_policy, mcp_tools`（`mcp_tools` 为过滤 `allow` 非空且 `server` 非空后的数组 `{ server, allow }`，允许为 `[]`）。`allowed_subagents` 当 `v.whitelistMode === 'selected'` 时带 `v.allowed_subagents ?? []`。
    - 可选非空才带：`preferred_worker`（trim 非空时带，若不符合 `/^(?:builtin:(?:pi|pi_worker|generic_agent|tool_worker|hybrid_two_stage)|[a-z][a-z0-9_-]{0,47})$/` 则返回明确错误）、`network_scope`（`'local_only'|'any'`）、`skills`（长度 >0 时 `slice(0,12)`）、`persona_overlay`（trim 非空）、`reasoning_style`（trim 非空）、`model_tier`（trim 非空）、`focus_bias`（非空数组 `slice(0,8)`）、`memory_namespace`（trim 非空且匹配 `/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,95}$/` 否则报错）、`allowed_workflows`（非空数组时带）、`soul`（`trim()` 非空才带，**绝不带 `soul: null` 或 `soul: ''`**）。**绝不发送 `whitelistMode` 或任何额外键**。
  - `rolloutPolicyToFormState(policy?: AgentRolloutPolicyInfo | null, fallbackCandidate = ''): RolloutFormState`（`RolloutFormState = { strategy: 'none' | 'percentage' | 'allowlist'; candidate_version: string; percentage: number | ''; initiatorIdsText: string }`）— 无 policy → `{ strategy: 'none', candidate_version: fallbackCandidate, percentage: '', initiatorIdsText: '' }`；percentage 预填 `percentage` 数字与 `candidate_version`；allowlist 预填 `initiator_ids.join('\n')`（空数组则 `''`）。
  - `candidateRolloutVersions(versions?: Array<Pick<AgentVersionItem, 'version' | 'active' | 'enabled' | 'deprecated'>>, currentCandidate?: string): string[]` — 返回 `!active && enabled && !deprecated` 的版本升序列表，若 `currentCandidate` 非空且不在列表但存在于 `versions` 中也追加到末尾（保证已有策略预填可选）。
  - `buildRolloutPolicyBody(form: RolloutFormState): { ok: true; body: { policy: Record<string, unknown> | null } } | { ok: false; error: string }`：
    - `strategy === 'none'` → `{ ok: true, body: { policy: null } }`
    - `percentage` → 校验 `candidate_version` SemVer、`percentage` 非 `''` 且整数 0–100 → `{ policy: { strategy: 'percentage', candidate_version, percentage } }`（**绝不带 `salt`**）
    - `allowlist` → `initiatorIdsText` 按换行或逗号拆分、trim、过滤空、**去重**，要求 1–500 个且每个匹配 `INITIATOR_ID_RE` → `{ policy: { strategy: 'allowlist', candidate_version, initiator_ids } }`。

- [ ] **Step 1: 追加失败单测（覆盖 Review Focus 1/2/3，并用真实 `AgentDefinitionSchema` 校验）**

在 `tests/unit/dashboard-v3-phase3-governance.test.ts` 顶部 `import { AgentDefinitionSchema } from '../../dispatcher/core/agent-registry.js';` 并追加至少 5 个测试：
1. `buildRegisterVersionPayload` 产出的 body 被真实 `AgentDefinitionSchema.safeParse(body).success` 判为 **`true`**（输入 `AgentFormSubmitValues` 含空 `soul: ''`、空 `persona_overlay`、空 `preferred_worker`、含空 allow 行的 `mcp_tools`、非空 arch 文本），且 body 无 `whitelistMode`/`active_version`；`soul` 非空时保留 `soul`；`mcp_tools` 空 allow 行被过滤。
2. `owner` 锁定测试：表单 `v.owner = 'attacker_new_owner'`，传 `activeOwner = 'original_owner'` → `body.owner === 'original_owner'`；坏 SemVer（`1.0`、`v1.0.0`）、空 role 或无 `/` 的 role、超长 description 返回 `ok: false`。
3. `validateVersionReason` 拒绝 `'ab'` 和 513 长度字符串，接受 `'合理原因'`；`buildVersionActionBody('deprecate', '1.2.0', '  已弃用原因  ')` 为 `{ version: '1.2.0', note: '已弃用原因' }`；`activate` 带 `allowDeprecated=true` 时 `body.allow_deprecated === true` 且无 `note` 键。
4. Rollout：`rolloutPolicyToFormState` 接收真实带 `salt` 的 percentage policy 对象（从 Task 1 类似结构手写带 `salt` 的对象）→ `buildRolloutPolicyBody` 返回 `{ policy: { strategy: 'percentage', candidate_version, percentage } }`，断言 `!('salt' in policy)` 且 `JSON.stringify(body)` 不含 `salt`；`percentage = 101` 或 `''` 返回 `ok:false`；`strategy: 'none'` 返回 `{ policy: null }`。
5. Rollout allowlist：`initiatorIdsText` 含重复项、空行时输出去重后的 `initiator_ids`，`{ policy: ... }` 外层包装正确；含空格或非法字符（如 `'bad id!'`）的 initiator 返回 `ok:false`；空 `initiatorIdsText` 返回 `ok:false`；`candidateRolloutVersions` 只返回非 active、enabled、非 deprecated 的版本。

- [ ] **Step 2: 跑测试确认 RED**

Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/dashboard-v3-phase3-governance.test.js`
Expected: FAIL（找不到 `version-governance-model.ts`）。

- [ ] **Step 3: 实现 `version-governance-model.ts`**

按 Produces 实现，只用 `import type`，纯函数无副作用。

- [ ] **Step 4: 验证 GREEN 与 typecheck**

Run: `npm run typecheck && npx tsc -p tsconfig.json && node --test dist/tests/unit/dashboard-v3-phase3-governance.test.js`
Expected: 全部 PASS（含真实 `AgentDefinitionSchema.safeParse` 校验）。

- [ ] **Step 5: Commit**

```bash
git add web/src/features/agents/version-governance-model.ts tests/unit/dashboard-v3-phase3-governance.test.ts
git commit -m "feat(web): add agent version governance pure model with strict schema tests"
```

---

### Task 3: `AgentVersionPanel` UI 与 `AgentConfigForm` 内部 `基本配置 / 版本治理` 视图切换

**Files:**
- Create: `web/src/features/agents/AgentVersionPanel.tsx`
- Modify: `web/src/features/agents/AgentConfigForm.tsx`

**Interfaces:**
- Consumes: Task 1 `api` 版本方法、`AgentVersionItem`/`AgentRolloutPolicyInfo`/`AgentVersionEventItem` 类型；Task 2 纯函数；`AgentConfigForm` 的 `v`, `mcpDraft`, `focusText` 与现有 `isSystemOverlayAgentId`。
- Produces:
  - `export function AgentVersionPanel(props: { zh: boolean; agentId: string; activeOwner: string; buildFormValues: () => AgentFormSubmitValues; onChanged?: () => void }): JSX.Element`（`AgentFormSubmitValues` type import 自 `./agent-form-payload`）。
    - 根 `<div class="field-stack" data-version-panel={agentId}>`。
    - 数据加载 `loadAll()`：`api.getAgentVersions(agentId)`（`setVersions(res.versions ?? [])`、`setRolloutForm(rolloutPolicyToFormState(res.rollout ?? null, defaultCandidate))`）与 `api.getAgentVersionEvents(agentId, { limit: 50 })`（`setEvents(res.events ?? [])`、`setEventsMeta({ nextAfterId, hasMore })`）；挂载时 `useEffect` 执行（仅依赖 `agentId`）。`api.getAgentVersions` 404 时（非自定义 catalog）显示温和提示而非白屏错误。
    - 提示条：`localNotice`（`{ tone: 'ok'|'err'|'accent', text: string } | null`），错误/409 显示 `err.message` 原文。
    - 版本表格（或卡片行）：每行 `data-version-row={v.version}` 包含 `version` mono、状态 badges（`active` → ok chip `当前激活`；`deprecated` → warn chip `已废弃` 并在下方显示 `deprecation_note` 文本；`enabled === false` → `已禁用`；`!compatible` → err chip `不兼容: {compatibility_reason}`；`rollout_candidate` → accent chip `灰度候选 ({rollout_strategy})`）、`role`、`owner ?? '—'`。
    - 行操作按钮：
      - `激活`：`disabled={v.active}`（已激活加 `title="当前已是激活版本"`），点击设置 `pendingAction = { kind: 'activate', version: v.version, isDeprecated: v.deprecated }` 并展开行内确认表单。
      - `回滚到此版本`：`!v.active` 时渲染，点击设置 `pendingAction = { kind: 'rollback', ... }`。
      - `废弃`：`disabled={v.active}`（active 时加 `title="当前激活版本不可废弃，请先激活其它版本"`），点击设置 `pendingAction = { kind: 'deprecate', ... }`。
    - 行内动作确认卡片（非 `window.prompt`）`data-version-action-form`：显示动作标题（`激活版本 X` / `回滚到版本 X` / `废弃版本 X`），`reason`/`note` `<textarea rows={2}>`（label 提示 `3–512 个字符`），`activate/rollback` 时显示 `允许激活/回滚已废弃版本 (allow_deprecated)` checkbox（默认勾选当 `pendingAction.isDeprecated` 为 true，否则 false），`确认执行` 与 `取消` 按钮。
      - 确认时 `buildVersionActionBody(kind, version, reasonText, allowDeprecated)`，失败在本地显示 `error` 不发请求；成功调对应 `api.activateAgentVersion`/`rollbackAgentVersion`/`deprecateAgentVersion`，成功提示、`setPendingAction(null)`、清空 reason、`await loadAll()` 并 `onChanged?.()`（通知外层刷新 Agent 列表与 `initial` 相关状态）。失败 `err.message` 原文展示在确认卡片/面板错误条。
    - `注册新版本` 卡片 `data-register-version`：`version` input（placeholder `例如 1.1.0`）+ 按钮 `注册新版本（不切换激活版本）`。点击 `buildRegisterVersionPayload(buildFormValues(), activeOwner, newVersion)` → 校验错误直接显示；成功 `api.registerAgentVersion(agentId, body)`（201），随后 `await loadAll()`、`setHighlightNewVersion(newVersion.trim())`（新版本行边框 accent 高亮），显示绿色提示 `已注册版本 X（未自动激活）。核对无误后点击该行的「激活」按钮完成切换。`，清空输入框。绝不自动调用 activate。
    - `Rollout 灰度策略` 卡片 `data-rollout-card`：当前生效策略摘要文本（`当前灰度：percentage 30% → 1.1.0` / `allowlist (N 人) → 1.1.0` / `无灰度`），策略 select `无灰度 (清除)` | `percentage` | `allowlist`；`candidate_version` `<select>`（选项 `candidateRolloutVersions(versions, form.candidate_version)` 加 `''` 空选项；`strategy !== 'none'` 时显示）；`strategy === 'percentage'` 时显示百分比 number input（`min=0 max=100`）；`strategy === 'allowlist'` 时显示 initiator textarea（每行一个 ID）；`保存灰度策略` 按钮 `data-save-rollout` → `buildRolloutPolicyBody` → `api.setAgentRollout(agentId, res.body.policy)` → `await loadAll()`（重新从服务端 policy 预填）并 `onChanged?.()`，提示保存成功。
    - 审计事件卡片：标题 + `刷新` 按钮 + `has_more` 时的 `加载更多` 按钮（用 `api.getAgentVersionEvents(agentId, { limit: 50, after_id: nextAfterId })` 追加 `events` 并更新 `next_after_id`/`has_more`）。表格每行 `data-event-row={e.id}` 显示 `createdAt`（`new Date(...).toLocaleString()` 或直接 mono 字符串）、`action` chip、`fromVersion → toVersion`（null 显示 `-`）、`actor`、`reason ?? ''`。`events` 按接口返回顺序渲染（时间正序）。
  - `AgentConfigForm.tsx` 修改（保持 `AgentConfigFormProps` 完全不变）：
    - 新增 `const [innerTab, setInnerTab] = useState<'basic' | 'versions'>('basic');`。
    - 计算 `canGovernVersions = Boolean(initialId) && !isSystemOverlayAgentId(initialId ?? '') && initial?.source !== 'builtin_role' && initial?.source !== 'role_alias'`（注意 overlay 隐藏依据 `initialId`，`sysOverlay` 已有逻辑一致）。
    - 抽取 `buildCurrentFormValues(): AgentFormSubmitValues`（把现有 Save onClick 里的 `mcp_tools` 解析、`focus_bias` 解析、`id` trim、`allowed_subagents` 逻辑原样搬进函数），Save onClick 改为 `onSubmit(buildCurrentFormValues())`。
    - 在 `.agent-config-form` 头部下方插入 `mode-tabs` 切换条（仅当 `canGovernVersions || !initialId` 时显示）：
      - `基本配置` 按钮 `data-agent-inner-tab="basic"`。
      - 若 `canGovernVersions`：`版本治理` 按钮 `data-agent-inner-tab="versions"`，`active` 类随 `innerTab` 切换。
      - 若 `!initialId`（新建未保存）：渲染 disabled 的 `版本治理` 按钮（`data-agent-inner-tab="versions"` disabled，`title="先保存创建 Agent"`）。
      - 若系统 overlay / 内建派生：`版本治理` 按钮完全隐藏（符合 spec 最终裁决 `hide for isSystemOverlayAgentId ids`）。
    - 用 `{innerTab === 'basic' && (<div>...原有 localNotice 与 field-stack 全部内容...</div>)}` 包裹原表单主体（`AgentConfigForm` 自身 `useState` 不卸载因此草稿保留），在底部 Save 按钮行上方为自定义非 overlay 编辑（`initialId && !sysOverlay`）加一行小字提示：`'保存会直接写入并覆盖当前版本号 ' + v.version + '（并重置灰度策略）；如需保留历史版本，请到「版本治理」注册新版本'`。
    - 在 `innerTab === 'versions' && canGovernVersions && initialId` 分支渲染 `<AgentVersionPanel zh={zh} agentId={initialId} activeOwner={initial?.owner || v.owner || 'local'} buildFormValues={buildCurrentFormValues} onChanged={onCatalogsChanged} />`（`activeOwner` 取保存详情中的 owner，不用可能被用户改过的未保存 `v.owner`）。
    - 原有 `SkillEditorModal` 与 `McpServerFormModal` 的渲染保留在 `{innerTab === 'basic' ...}` 外层（卡片根部），确保无论从哪个 tab 触发都能正常弹窗。

- [ ] **Step 1: 基线 typecheck 检查**

Run: `npm run typecheck`
Expected: PASS。

- [ ] **Step 2: 实现 `AgentVersionPanel.tsx` 并修改 `AgentConfigForm.tsx`**

按 Interfaces 实现。注意 `onChanged` 触发外层 `AssistantsPanel`/`SubagentsPanel` 的 `onRefresh` 只是刷新 `agents` 列表 props，**不会卸载 `AgentConfigForm`**（父组件 `editing` state 不变），因此激活/回滚后 `AgentConfigForm` 仍保持打开在 `版本治理` 视图 —— 验证时不要误调 `onCancel`/`onClose`。切换 `innerTab` 不重建 `<AgentVersionPanel>` 以外的东西即可。

- [ ] **Step 3: 验证 typecheck、构建与相关单测**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js dist/tests/unit/dashboard-v3-phase2-models.test.js dist/tests/unit/dashboard-v3-phase3-governance.test.js`
Expected: 全部 PASS。

- [ ] **Step 4: Commit**

```bash
git add web/src/features/agents/AgentVersionPanel.tsx web/src/features/agents/AgentConfigForm.tsx
git commit -m "feat(web): add agent version governance panel inside config form"
```

---

### Task 4: 运行与质量纯模型（Runs 查询/归一化、质量查询边界、路由 Schema 对齐）

**Files:**
- Create: `web/src/features/agents/ops/ops-model.ts`
- Test: `tests/unit/dashboard-v3-phase3-governance.test.ts`（追加测试）

**Interfaces:**
- Consumes: `import type { AgentRunSummaryItem } from '../../../lib/api';`（仅 type import）。
- Produces:
  - `RUN_STATUS_OPTIONS: string[]`（9 个合法状态：`'queued','preparing','running','validating','retry_wait','succeeded','failed','cancelled','timed_out'`）。
  - `DIFFICULTY_BANDS: string[]`（`['low', 'medium', 'high', 'unclassified']`）。
  - `buildAgentRunsQuery(f: { agent_id?: string; agent_version?: string; status?: string; node_id?: string; since?: string; limit?: number | '' }): { ok: true; query: string } | { ok: false; error: string }`：
    - 非空字符串字段 `agent_id, agent_version, status, node_id` trim 后 append；`status` 非空但不在 `RUN_STATUS_OPTIONS` 返回 `ok:false`。
    - `since` trim 非空时：`Date.parse(since)` 为 NaN 则返回 `ok:false`（`'since 需为合法日期/ISO 时间'`），否则 append `new Date(parsed).toISOString()`（兼容 `<input type="datetime-local">` 本地时间字符串与完整 ISO 字符串）。
    - `limit` 为 `''`/`undefined` 时不 append（用后端默认 50），否则必须为整数 1–200 否则 `ok:false`。
    - 返回 `{ ok: true, query: '?' + params.toString() }`（无参数时返回 `'?limit=50'` 或 `'?'` —— 统一无参数时返回 `''` 更干净：`params.toString()` 非空则 `'?' + s` 否则 `''`）。
  - `normalizeAgentRunSummary(item: AgentRunSummaryItem)` — 返回 `{ runId, agentId, agentVersion, role, status, nodeId, createdAt, finishedAt, durationMs: number | null, summary, errorText: string | null, childRunsCount, artifactsCount, stopReason }`（`durationMs`：若 `finished_at` 与 `started_at` 均可解析且差 ≥0 用二者差，否则 `null`；`agentId`/`agentVersion` null 时 fallback `'—'` 字符串由 UI 或此处处理 —— 此处返回 `string` 用 `'—'` 兜底，测试明确）。
  - `QualityQueryForm`（`{ agent_id?: string; days?: number | ''; min_sample_size?: number | ''; limit?: number | ''; task_class?: string; difficulty_band?: string }`）与 `buildQualityQuery(f: QualityQueryForm): { ok: true; query: string } | { ok: false; error: string }`：
    - 非空数字字段边界校验：`days` 整数 1–365；`min_sample_size` 整数 **5–100**；`limit` 整数 **100–5000**；空 `''`/undefined 不 append。
    - `agent_id` trim 非空 append；`task_class` trim 非空时校验 `TASK_CLASS_RE` 后 append；`difficulty_band` 非空时校验属于 `DIFFICULTY_BANDS` 后 append。返回 `'?' + params`（无参数为 `''`）。
  - `RouteSimulatorForm`（`{ task_class: string; requiredToolsText?: string; backend?: string; model_id?: string; min_context_tokens?: number | ''; min_output_tokens?: number | ''; requires_vision?: boolean; allow_partial?: boolean; verify?: boolean }`）与 `buildRouteSimulatorBody(form: RouteSimulatorForm): { ok: true; body: Record<string, unknown> } | { ok: false; error: string }`：
    - `task_class` trim 后必填且匹配 `/^[a-z][a-z0-9_-]{0,47}(?:\/[a-z][a-z0-9_-]{0,47})?$/`（如 `coding` 或 `coding/reviewer`），否则 `ok:false`。
    - `required_tools`：`requiredToolsText` 按逗号拆分去空去重 `.slice(0, 32)`，长度 >0 时 append。
    - `backend`、`model_id` trim 非空才带。
    - `min_context_tokens`/`min_output_tokens` 非 `''`/undefined 时必须整数 1–1,000,000，否则 `ok:false`，通过才 append。
    - `requires_vision`/`allow_partial`/`verify` 为 `true` 时带 `true`（为 false 时省略或带 false 均可 —— 统一仅 `true` 时带减少噪音，`allow_partial` 默认 schema 为 false 行为一致）。
    - **绝不出现 `role`、`maxPermissionTier`、`requiredTools`**。
  - `fmtMs(v?: number | null): string`（null/undefined → `'—'`，否则 `${Math.round(v)}ms`）、`fmtPct(v?: number | null): string`（null/undefined → `'—'`，否则 `${(v * 100).toFixed(1)}%` —— 注意 `success_rate` 在 `agent-quality-metrics.ts` 是 0–1 比例，先 grep 确认计算式：`succeeded / sample` 还是百分数，写单测前核实！）。

- [ ] **Step 1: 核实 `success_rate` 数值范围后追加失败单测（覆盖 Review Focus 4/5）**

已核实 `success_rate` 为 **0–1 比例**（`succeeded / completedTasks`，样本不足 `sufficient=false` 时为 `null`），因此 `fmtPct(0.85) === '85.0%'`、`fmtPct(null) === '—'`。追加至少 4 个测试：
1. `buildAgentRunsQuery` 正常拼装（`agent_id`、`status: 'succeeded'`、`since: '2026-12-27T10:00:00.000Z'`、`limit: 20`）生成合法 query（`new URLSearchParams(query)` 各值匹配）；拒绝坏 `status: 'bogus'`、`limit: 500`、不可解析 `since: 'not-a-date'`。`normalizeAgentRunSummary` 计算 `finished - started` duration 正确且 null agent 显示 `'—'`。
2. `buildQualityQuery` 空表单返回 `{ ok: true, query: '' }`（让后端用默认 30/10/2000）；默认表单 `min_sample_size` 若用户填 `1` 或 `2` 返回 `ok:false`（schema 最小 5），填 `limit: 50` 返回 `ok:false`（schema 最小 100）；合法 `days: 7, min_sample_size: 5, limit: 100, difficulty_band: 'medium'` 通过并拼入 query；非法 `difficulty_band: 'hard'` 拒绝。
3. `buildRouteSimulatorBody` 输入 `{ task_class: 'coding/reviewer', requiredToolsText: 'fs_read, git_diff, fs_read', backend: 'bk1', model_id: 'm1', min_context_tokens: 4096, allow_partial: true, verify: true }` → `body` 精确含 `task_class: 'coding/reviewer'`, `required_tools: ['fs_read','git_diff']`, `backend: 'bk1'`, `model_id: 'm1'`, `min_context_tokens: 4096`, `allow_partial: true`, `verify: true`，且 `'role' in body === false`、`'maxPermissionTier' in body === false`、`'requiredTools' in body === false`。
4. `buildRouteSimulatorBody` 拒绝空 `task_class`、大写 `task_class: 'Coding'`、不合法 `task_class: 'a b'`、超界 `min_context_tokens: 0`；接受角色组 `'general'`。

- [ ] **Step 2: 跑测试确认 RED**

Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/dashboard-v3-phase3-governance.test.js`
Expected: FAIL（找不到 `ops-model.ts`）。

- [ ] **Step 3: 实现 `ops-model.ts`**

按 Produces 实现，纯函数零运行时 import。

- [ ] **Step 4: 验证 GREEN 与 typecheck**

Run: `npm run typecheck && npx tsc -p tsconfig.json && node --test dist/tests/unit/dashboard-v3-phase3-governance.test.js`
Expected: 全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add web/src/features/agents/ops/ops-model.ts tests/unit/dashboard-v3-phase3-governance.test.ts
git commit -m "feat(web): add agent ops runs, quality and route pure helpers"
```

---

### Task 5: Agent Runs 列表、筛选与运行详情弹窗（子运行跳转、产物下载、证据区块）

**Files:**
- Create: `web/src/features/agents/ops/AgentRunDetailModal.tsx`
- Create: `web/src/features/agents/ops/AgentRunsSection.tsx`

**Interfaces:**
- Consumes: Task 1 `api.getAgentRuns`, `api.getAgentRunDetail` 与 `artifactDownloadUrl`（均 from `../../../lib/api`）；Task 4 `RUN_STATUS_OPTIONS, buildAgentRunsQuery, normalizeAgentRunSummary, fmtMs`。
- Produces:
  - `export function AgentRunDetailModal(props: { zh: boolean; runId: string; onClose: () => void; onNavigateRun: (runId: string) => void }): JSX.Element`
    - 根 `.kdk-modal-backdrop`（点击遮罩关闭）> `.kdk-modal-card[data-agent-run-detail={runId}]`（`style={{ maxWidth: '980px', width: '95vw', maxHeight: '88vh', overflowY: 'auto', background: 'var(--bg-surface)' }}`）。
    - `useEffect(() => { let alive = true; setLoading(true); setError(null); api.getAgentRunDetail(runId).then(...).catch(...).finally(...); return () => { alive = false; }; }, [runId])`（`runId` 变化自动加载新运行，不重复弹窗）。
    - 头部：`<strong>Agent 运行详情 · {runId}</strong>` + 若 `detail.parent_run_id` 显示 `返回父运行` 按钮（`onClick={() => onNavigateRun(detail.parent_run_id!)}`）+ 关闭 `✕`。
    - 内容（loading / error 有占位，`detail` 渲染时）：
      - 概要 badges：status chip（`succeeded` ok / `failed`/`timed_out` err / 其它 warn 或 accent）、`agent_id @ agent_version`、`role`、`node_id`、`stop_reason`、`trace_id`（mono 小字）。
      - `contract_summary`（存在时 `<details open={false}>` 或展开小节）：`objective` 文本、`acceptance_criteria` 列表、预算与权限 `<pre class="mono">` JSON（用安全 `JSON.stringify(obj, null, 2)` 截断到最多 4000 字符避免超长阻塞）。
      - `plan_summary` 小节：JSON `<pre>`。
      - `checkpoint` 小节：JSON `<pre>`（标注含 checkpoint 预算/用量信息）。
      - `child_runs` 小节：每个子运行一行 `data-child-run={c.run_id}` 显示 `c.agent_id ?? c.role`、status chip、`stop_reason` 与 `查看子运行` 按钮（`onClick={() => onNavigateRun(c.run_id)}`）。
      - `artifacts` 小节：每个产物一行显示 `a.name`、`sizeBytes`（格式化 KB）、`<a class="pill-btn" href={artifactDownloadUrl(runId, a.name)} download={a.name}>下载</a>`（链接带 `data-artifact-download={a.name}` 便于 E2E 校验 href）。
      - `verification_result` 小节：JSON `<pre>`；`recovery_plan` 小节：JSON `<pre>`。
      - `run`（原始任务概要）放 `<details><summary>原始 run 与链接</summary><pre>...JSON...</pre></details>`（links URL 以文本列出）。
  - `export interface AgentRunsFilterState { agent_id: string; agent_version: string; status: string; node_id: string; since: string; limit: number | '' }` 与 `export const DEFAULT_RUNS_FILTER: AgentRunsFilterState`（全空 `''`、`limit: 50`）及 `export function AgentRunsSection(props: { zh: boolean; filter: AgentRunsFilterState; onFilterChange: (f: AgentRunsFilterState) => void }): JSX.Element`（filter 由父级 `AgentOpsPanel` 受控持有，方便 Catalog 行点击“查看 Runs”直接设置 `agent_id` 并切到 Runs 子标签）。
    - 挂载及点击 `查询 / 刷新` 时执行查询（另提供“改筛选即点查询”明确按钮避免每次按键发请求；挂载 `useEffect` 仅在 mount 时查一次，之后 `filter` 变化由外部“查看 Runs”触发 nonce 或通过显式 `查询` 按钮 + 外部设置时自动触发 —— 让 `AgentOpsPanel` 在调用 `onShowRuns(agentId)` 时直接更新 `filter` 并自增 `runsQueryNonce` prop 传给 `AgentRunsSection`；`useEffect` 依赖 `[runsQueryNonce]` 执行加载，简单可控）。
      - 为简化接口签名：`AgentRunsSection(props: { zh: boolean; filter: AgentRunsFilterState; onFilterChange: (f: AgentRunsFilterState) => void; queryNonce: number })`，`useEffect(() => { void runQuery(); }, [queryNonce])`（`runQuery` 用当前 `filter` 调用 `buildAgentRunsQuery`，`ok:false` 显示本地错误 banner 不发请求）。
    - 筛选区 `data-runs-filter`：6 个输入/选择（`agent_id` text、`agent_version` text、`status` select `''` 全部 + 9 状态、`node_id` text、`since` `datetime-local` input、`limit` number min 1 max 200），`查询 / 刷新` 主按钮，`total` 计数显示。
    - 表格行 `data-run-row={run.runId}`：runId（截断/完整 mono 小字）、`agentId`（`@version`）、`role`、status chip、node、创建时间、耗时 `fmtMs(durationMs)`、子运行/产物计数、`详情` 按钮（点行或按钮均可打开）。
    - 打开详情状态由父 `AgentOpsPanel` 持有（`viewingRunId: string | null`），`AgentRunsSection` 通过 `onOpenRun: (runId: string) => void` prop 回调 —— **更新 Produces 签名**：`AgentRunsSection(props: { zh: boolean; filter: AgentRunsFilterState; onFilterChange: (f: AgentRunsFilterState) => void; queryNonce: number; onOpenRun: (runId: string) => void })`。详情弹窗在 `AgentOpsPanel` 根级渲染 `<AgentRunDetailModal runId={viewingRunId} onNavigateRun={(id) => setViewingRunId(id)} onClose={() => setViewingRunId(null)} />`，这样子运行跳转与从 Catalog 跳转共用同一实例。

- [ ] **Step 1: 基线 typecheck**

Run: `npm run typecheck`
Expected: PASS。

- [ ] **Step 2: 实现两个组件**

按 Interfaces 实现，复用既有 CSS 类，JSON `<pre>` 用 `overflowWrap`/`whiteSpace: 'pre-wrap'` 样式避免横向破版。所有可选链安全访问 `detail` 字段。

- [ ] **Step 3: 验证 typecheck、build 与单测**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase3-governance.test.js`
Expected: PASS。

- [ ] **Step 4: Commit**

```bash
git add web/src/features/agents/ops/AgentRunDetailModal.tsx web/src/features/agents/ops/AgentRunsSection.tsx
git commit -m "feat(web): add agent runs explorer and run detail modal"
```

---

### Task 6: Catalog 就绪度、质量报告、路由模拟器与 `AgentsWorkbench` `运行与质量` 接入

**Files:**
- Create: `web/src/features/agents/ops/AgentCatalogSection.tsx`
- Create: `web/src/features/agents/ops/AgentQualitySection.tsx`
- Create: `web/src/features/agents/ops/AgentRouteSection.tsx`
- Create: `web/src/features/agents/ops/AgentOpsPanel.tsx`
- Modify: `web/src/features/agents/AgentsWorkbench.tsx`

**Interfaces:**
- Consumes: Task 1 `api` 方法、Task 4 纯函数、`AgentRunsSection`/`AgentRunDetailModal`/`AgentRunsFilterState`/`DEFAULT_RUNS_FILTER`；`roleGroups`（由 `AgentOpsPanel` 通过 props 从 `AgentsWorkbench` 传入 `roleGroups: RoleGroupSummary[]`，用于 `task_class` 下拉建议与 Route Simulator `role` datalist）以及 `AgentOpsPanel` 内自加载 `api.getBackends()` 供 Route Simulator backend/model 下拉。
- Produces:
  - `export function AgentOpsPanel(props: { lang: Lang; roleGroups: RoleGroupSummary[] }): JSX.Element`
    - 内部子标签 `opsSub: 'runs' | 'catalog' | 'quality' | 'route'`（默认 `'runs'`），`mode-tabs` 四个按钮文本 `Agent 运行 (Runs)` | `目录就绪度 (Catalog)` | `质量报告` | `路由模拟器`（label 与 spec 行 234 对齐；`role="tab"` 便于 E2E 按文本点击）。
    - 受控状态：`runsFilter`（`AgentRunsFilterState` 默认 `DEFAULT_RUNS_FILTER`）、`runsQueryNonce`（number）、`qualityAgentId`（string）、`qualityQueryNonce`（number）、`viewingRunId`（string | null）。
    - 回调：`handleShowRuns(agentId: string)` → `setRunsFilter({ ...DEFAULT_RUNS_FILTER, agent_id: agentId })`、自增 `runsQueryNonce`、`setOpsSub('runs')`；`handleShowQuality(agentId: string, reportUrl?: string)` → `setQualityAgentId(agentId)`、自增 `qualityQueryNonce`、`setOpsSub('quality')`（把 `reportUrl` 存入 `qualityReportUrl` state 传给 `AgentQualitySection` 的 `presetReportUrl` prop —— 若 Catalog 行带 `links.quality_report` 则首次查询直接用该 URL 调 `api.getAgentQualityReport(presetReportUrl)`，用户点手动查询按钮时按表单构建 query，完美落实 spec `agent.links.quality_report` 要求）。
    - 根 `<div data-agent-ops-panel>` 渲染四个 section（条件渲染当前子标签）和根部 `<AgentRunDetailModal>`（当 `viewingRunId` 非空时渲染，`onNavigateRun` 直接切 `setViewingRunId(newId)`）。
  - `AgentCatalogSection(props: { zh: boolean; onShowRuns: (agentId: string) => void; onShowQuality: (agentId: string, reportUrl?: string) => void }): JSX.Element`
    - 挂载自动 `load(verifyState)`，`verify` checkbox（label `实时校验 (verify=true)`）切换时立即重新请求 `api.getAgentsCatalog(nextVerify)`，加载期间显示 `实时校验中…` busy 提示并禁用 checkbox。
    - 显示 `tombstoned_agent_ids`（非空时 muted 行说明已隐藏墓碑 ID 列表）与 `generated_at`。
    - 搜索过滤输入（本地按 `id`/`role` 过滤显示）与行列表 `data-catalog-row={a.id}`：id mono、`version`/`active_version`、`role`、`owner`、状态 badges（`effective_enabled` ? ok `就绪/启用` : warn `未生效`；`!compatible` err `不兼容` + `compatibility_reason`；`deprecated` warn `已废弃`）、`versions_count` 版本数、`declared_capability.backend`/`model_id`（若有）、`verified_runtime_readiness.overall_status`（verify 后若有）。
    - 行按钮：`查看 Runs`（`onShowRuns(a.id)`）、`质量报告`（`onShowQuality(a.id, a.links?.quality_report)`）、`能力画像`（打开行内或根级弹窗 `data-capability-modal={a.id}`，挂载调 `api.getAgentCapabilities(a.id, { verify: true })`，展示 `overall_status` chip、`verification_requested`、`<details open>` 的格式化 JSON `<pre>`，关闭按钮）。
  - `AgentQualitySection(props: { zh: boolean; presetAgentId?: string; presetReportUrl?: string; queryNonce?: number }): JSX.Element`
    - 内部表单 `agentId`（初始 `presetAgentId ?? ''`）、`days`（`''` 默认空 placeholder `30 (1–365)`）、`min_sample_size`（placeholder `10 (5–100)`）、`limit`（placeholder `2000 (100–5000)`）、`task_class`、`difficultyBand` select（`''` 全部 + `DIFFICULTY_BANDS`）。
    - `useEffect`：当 `queryNonce` 变化或首次挂载时自动查询一次（有 `presetReportUrl` 且尚未手动改表单时优先 `api.getAgentQualityReport(presetReportUrl)`，否则 `buildQualityQuery`）；`agentId` 等字段变化不自动发请求，由用户点 `查询` 按钮触发（用户点查询用 `buildQualityQuery` 并调 `api.getAgentQualityReport(res.query)`）。prop `presetAgentId`/`presetReportUrl` 变化时同步到表单 state 的 `useEffect`（依赖 `[presetAgentId, presetReportUrl, queryNonce]`）。
    - 结果展示：指标卡片（窗口天数 `window.days`、扫描任务数 `scanned_agent_tasks`、纳入终态任务 `included_terminal_tasks`、最小样本门槛 `minimum_sample_size`、`samples_truncated` 警告 chip）、`limitations` 列表（若有）、`cohorts` 表格 `data-quality-cohort`（`agent_id@agent_version`、`role_id`、`difficulty_band`、`sample_size`、`status_counts`（成功/失败/超时/取消计数）、`success_rate` 用 `fmtPct`（按 Task 4 核实的比例范围格式化）、延迟 `p50/p95` `fmtMs`），空 `cohorts` 显示“当前筛选窗口内无满足最小样本量的 Agent 统计队列（样本不足时不进入统计属正常保护）”。底部 `<details><summary>原始报告 JSON</summary><pre>...</pre></details>`。
  - `AgentRouteSection(props: { zh: boolean; roleGroups: RoleGroupSummary[] }): JSX.Element`
    - 挂载加载 `api.getBackends()` 存 `backends`。
    - 表单 `data-route-simulator`：`task_class` input + `<datalist>`（选项来自 `roleGroups.map(g => g.id)` 角色组以及所有 `r.id` 角色 ID，方便选 `general` 或 `general/researcher`）必填提示；`requiredToolsText` input（placeholder `fs_read, git_diff（可选，逗号分隔）`）；`backend` select（`''` 不限 + 后端名）；`model_id` input + `<datalist>`（当前选中 backend 的启用模型 `models[].id`）；`min_context_tokens`/`min_output_tokens` number input（placeholder `可选最小 token 数`）；`requires_vision`/`allow_partial`/`verify` 三个 checkbox（`allow_partial` label `允许部分能力降级匹配 (allow_partial)`，`verify` label `执行实时能力探测 (verify)`）；`模拟路由` 主按钮 `data-run-route-sim`。
    - 提交调 `api.planAgentRoute(res.body)`，错误 banner 原样显示 `err.message`（400 时后端返回 `Agent routing requirements failed schema validation` 原文）。
    - 结果展示：状态 chip（`exact` ok / `partial` accent / `unavailable` err / `incompatible` warn）、`selected_agent_id` + `@selected_agent_version`、`selected_role`、`fallback_used` 是否、`required_backend`/`required_model_id`（若有）；`candidates` 候选列表 `data-route-candidate`（每项显示 `agent_id@agent_version`、`role_id`、`status` chip、`score`、`matched` 列表、`missing` warn 列表、`reasons` 列表）；`<details><summary>原始路由计划 JSON</summary><pre>...</pre></details>`。
  - `AgentsWorkbench.tsx`：
    - `AgentsSubTab` union 增加 `'ops'`；`type` import 增加 `RoleGroupSummary`（已有 `RoleGroupSummary` import 直接用）。
    - 顶部 `mode-tabs` 数组末尾加 `['ops', zh ? '运行与质量' : 'Ops & Quality']`（无数量后缀保持简洁，与 spec `运行与质量` 名称一致）。
    - 渲染 `{subTab === 'ops' && <AgentOpsPanel lang={lang} roleGroups={roleGroups} />}`（`AgentsWorkbench` 有 `lang: Lang` prop，直接传；若未解构 `lang` 注意当前 `AgentsWorkbench` 已解构 `lang`）。

- [ ] **Step 1: 基线 typecheck**

Run: `npm run typecheck`
Expected: PASS。

- [ ] **Step 2: 实现四个 ops 组件并接入 `AgentsWorkbench`**

按 Interfaces 实现。`AgentQualitySection` 注意避免 `useEffect` 死循环（只在 `[presetAgentId, presetReportUrl, queryNonce]` 变化时同步并触发查询；手动查询按钮独立函数 `runManualQuery`）。`AgentCatalogSection` 的 `verify` 切换在事件处理器里直接调 `load(nextVerify)`（`onChange` 里先 `setVerifyState(next)` 再 `void load(next)`），避免 effect 重复请求。

- [ ] **Step 3: 验证 typecheck、build 与单测**

Run: `npm run typecheck && npm run build >/dev/null && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js dist/tests/unit/dashboard-v3-phase2-models.test.js dist/tests/unit/dashboard-v3-phase3-governance.test.js`
Expected: 全部 PASS。

- [ ] **Step 4: Commit**

```bash
git add web/src/features/agents/ops/AgentCatalogSection.tsx web/src/features/agents/ops/AgentQualitySection.tsx web/src/features/agents/ops/AgentRouteSection.tsx web/src/features/agents/ops/AgentOpsPanel.tsx web/src/features/agents/AgentsWorkbench.tsx
git commit -m "feat(web): add catalog readiness, quality report and route simulator ops tab"
```

---

### Task 7: 文档更新（BUG-042 记录 v2 路由模拟器坏字段名）与全量回归

**Files:**
- Modify: `docs/dev/bug-tracker.md`（下一个编号 **BUG-042**，格式对齐 BUG-041）
- Modify: `docs/dev/roadmap.md`（§11w 的 v3 全量替代 v2 路线将 Phase 3 勾选为 `[x]`，移除 Open Work Inventory 表中对应 Phase 3 待办措辞改为仅剩 Phase 4A/4B，并在 Change log 顶部加一行 Phase 3 记录）

**Bug 记录要点（BUG-042，P1 · Fixed）：**
- **根因**：(1) v2 `dispatcher/web/ui/views/agent-studio.ts:1038-1044` 路由演练发送 `{ role, maxPermissionTier, backend, model_id, requiredTools }`，而后端 `AgentRoutingRequirementsSchema`（`agent-routing.ts:7-18`）是 `.strict()` 且要求必填 `task_class`、`required_tools`，导致 v2 路由演练表单每次提交都 400 `Agent routing requirements failed schema validation`；v3 若照抄也会必败。(2) v3 `AgentConfigForm` 无版本治理视图，`GET /api/agents/:id/versions` 不返回 `owner`/`deprecation_note`/`rollout`（灰度只允许在 UI 重建，用户无法看到当前灰度完整配置）。(3) v3 `AgentsWorkbench` 缺 `运行与质量`（Runs、Catalog 实时就绪、Quality、Route Simulator），普通 Save 无覆盖当前版本与重置灰度警告。
- **修复**：纯增量在 `AgentVersionView` 补 `owner`/`deprecation_note` 与 `/versions` 返回 `rollout`；`AgentConfigForm` 内嵌 `基本配置/版本治理` 视图（不卸载保草稿）、严格按 22 键 `AgentDefinitionSchema` 组装注册体并过真实 schema 单测、rollout body 剥离 `salt` 并走 `{policy}` 包装、激活/回滚/废弃行内 3–512 字说明校验且两步注册不自动激活；新增 `运行与质量` 四分区（Runs 筛选与详情子运行/产物下载、Catalog `verify=true` 与 `links.quality_report`/能力画像、Quality 严格按 `limit 100–5000` 等 schema 边界、Route Simulator 使用真实 `task_class`/`required_tools` Schema）。质量/Run 列表与路由均只读验证，E2E 用一次性 `e2e_v3_p3_agent` 测试版本生命周期后删除还原。

- [ ] **Step 1: 先改文档中的 Phase 3 状态文字，跑全量验证**

Run（worktree 根目录）:
`npm run typecheck && npm test && npm run test:security`
Expected: 全部 0 fail；跳过数保持 6（普通）与 5（security）。用 awk 汇总 `^ℹ pass`/`^ℹ fail`/`^ℹ skipped` 得到精确 pass 总数并写入 roadmap Change log（或先跑测试拿到数字再写 roadmap 提交，避免写未核实的数字）。

- [ ] **Step 2: Commit**

```bash
git add docs/dev/bug-tracker.md docs/dev/roadmap.md
git commit -m "docs: record phase 3 agent version governance and ops parity progress"
```

---

### Task 8: 独立整分支审查、修复、合并本地 main 与实机浏览器 E2E

- [ ] **Step 1: 生成审查包并派发独立只读审查子代理**

跑 `review-package` 脚本生成 diff，用 `Agent(subagent_type="coder", model="kimi-code/kimi-for-coding")` 套 `requesting-code-review/code-reviewer.md` 做只读审查（重点：严格 `AgentDefinitionSchema` 注册体、owner 锁定、rollout `salt` 剥离与 `{policy}` 包装、`AgentConfigForm` tab 切换是否丢草稿或误触发保存/卸载、路由 `task_class` 契约、quality/runs 查询边界、模态/弹窗 CSS token、是否误改系统 Agent）。

- [ ] **Step 2: 一轮修复 Critical / Important（每条 RED→GREEN）并复跑全量**

每条修复先写失败测试复现 → 修代码转绿。Minor 记台账 `Final: minor (deferred): ...`，`Declined to judge` 全部裁决记 `Final: Ruling: ...`。重跑 `npm run typecheck && npm test && npm run test:security` 确认 0 fail 后提交。同步文档中的测试计数与实际一致。

- [ ] **Step 3: 合并本地 `main`、构建、重启 `kdk web`(8787)**

主仓库确认 `git status --short` 仅 `?? outputs/` → `git merge --ff-only` 合并 → `npm run build` → 用 `lsof -nP -iTCP:8787 -sTCP:LISTEN` 精确找 PID kill → 带完整 PATH 后台重启 `node /opt/homebrew/bin/kdk web` → `/api/status` 200 且新 bundle hash 生效。

- [ ] **Step 4: 实机浏览器 E2E 验证（零依赖 CDP + 独立临时 Chrome profile）**

验证前读取基线：`GET /api/agents/catalog`（记录 `agents` id 集合与 `tombstoned_agent_ids`）、`GET /api/backends`、`GET /api/workers`、会话 `chat_my5of3xo_c5bb3442`。只用一次性自定义 Agent `e2e_v3_p3_agent`（通过 UI 新建或 `POST /api/agents` 创建 `role: 'general/researcher'`, `version: '1.0.0'`, `owner: 'e2e_owner'` —— 用 UI 新建更真实：进入 `智能体与团队` → `日常 Agent` → 新建日常助手填 ID `e2e_v3_p3_agent` 保存；确认 `新建时` 版本治理按钮 disabled 且有 `先保存创建 Agent` tooltip）：
1. **版本治理全流程**（在 `e2e_v3_p3_agent` 的 `AgentConfigForm` 内）：
   - 点击 `版本治理` tab：版本表含 `1.0.0` 且标 `当前激活`；它的 `激活` 按钮 disabled，`废弃` 按钮 disabled（验证 active 保护）。
   - 未保存草稿切换保留验证：切回 `基本配置` 把描述改为 `'e2e v3 phase3 draft desc'`（**不点保存**），再切到 `版本治理` → 点 `从当前表单配置注册` 填 `1.1.0` 注册 → 断言提示包含“未自动激活”且版本表出现 `1.1.0` 而 `1.0.0` 仍为激活；再用 `api.getAgentConfig`（Node 侧 fetch `/api/agents/e2e_v3_p3_agent`）确认 active 版本仍 `1.0.0`（两步不自动激活真实生效）。
   - 切回 `基本配置` 确认未保存的描述 `'e2e v3 phase3 draft desc'` 仍在输入框里（草稿不丢验证）！此时把 `owner` 输入框临时改为别的值（如 `'should_not_win'`）再回 `版本治理` 注册 `1.1.1`（或直接对当前表单注册 `1.1.1` 若支持 —— 测试注册 `1.1.1` 后断言该版本 `owner` 仍是 `'e2e_owner'` 而非 `should_not_win`；随后清理该测试版本或留着回滚测试用 —— 用 `1.1.0` 做激活测试即可，减少冗余版本）。为清晰起见：owner 锁定单独验证 —— 在表单 owner 改为 `'other_owner_unsaved'` 后注册 `1.2.0`，Node 侧读 versions 确认 `1.2.0` 的 owner（通过激活或版本详情/事件或直接 `getAgentVersions` 增加 owner 字段）为 `e2e_owner`。
   - 激活 `1.1.0`：点 `激活` 打开行内表单 → 先直接点确认（reason 空）验证本地拦截不发请求（事件数不增）→ 填 reason `'e2e activate 1.1.0'` 确认 → 版本表 `1.1.0` 出现 `当前激活` 且 `1.0.0` 不再激活（若 `1.1.0` 表单未保存草稿与已存 active 不同不影响激活）。
   - 灰度策略测试：在 `Rollout 灰度策略` 选 `percentage` → `candidate_version` 下拉只含非激活启用非废弃版本（含 `1.0.0`）→ 选 `1.0.0` 填 `25` → 保存 → 断言卡片显示灰度 `25` 与 `1.0.0`；再重新打开面板（切 tab 往返）验证从服务端预填的 `percentage` 为 `25` 再次保存成功（证明 `salt` 被剥离不触发 409！）；切 `allowlist` 填 `user_a\nuser_b\nuser_a`（重复 ID）保存 → 成功无 400（去重生效）且卡片显示 2 个 initiator；最后选 `无灰度 (清除)` 保存 → 策略清空。
   - 回滚与废弃测试：对非激活版本（如 `1.0.0`）执行 `回滚到此版本` reason `'e2e rollback to 1.0.0'` → `1.0.0` 重新激活；然后对非激活的 `1.1.0` 执行 `废弃` note `'e2e deprecate note'` → `1.1.0` 显示 `已废弃` 和 `deprecation_note` 文本 `'e2e deprecate note'`；事件列表行数 >0 且含 `action` 记录。
   - 系统 Agent 与新建表单：打开 `general-assistant`（日常 Agent 系统通用助手编辑）确认无 `版本治理` tab；取消不保存。
2. **运行与质量四分区 E2E**（只读查询，不改用户数据）：
   - 切到顶层 `运行与质量` tab：默认 `Agent 运行 (Runs)` 渲染查询表单与列表。执行一次查询（默认 limit 50）：若有 run 行，点击第一行打开 `AgentRunDetailModal` 确认 `data-agent-run-detail` 出现且包含运行状态/详情，有 `child_runs` 时可点 `查看子运行` 切换 runId 并返回父运行，关闭弹窗。用 Catalog 的 `查看 Runs` 测试自动过滤：切到 `目录就绪度 (Catalog)` 点第一行的 `查看 Runs` → 自动回到 Runs 子标签且 `agent_id` 筛选框值等于该 agent id，并自动发出带 `?agent_id=` 的查询（监听 fetch URL 断言）。
   - Catalog：勾选 `实时校验 (verify=true)` → 显示校验中随后表格更新无错误横幅；点某行 `能力画像` → `data-capability-modal` 出现且非空后关闭；点 `质量报告` 按钮 → 自动切到 `质量报告` 子标签并加载该 agent 的质量报告（URL 含 `agent_id` 或走 `links.quality_report`）。
   - 质量报告：手动把 `limit` 设为 `50` 点查询 → 本地拦截报错不发 400；恢复 `limit` 为空并点查询 → 返回有效 report 对象（`minimum_sample_size` 为数字、`window` 存在）且指标卡片渲染。
   - 路由模拟器：填 `task_class` 为真实存在的角色组（从 `/api/groups` 取第一个 group `id`，如 `general` 或 `coding`），`requiredToolsText` 留空，点 `模拟路由` → 无 400，显示 `data-route-candidate` 或明确的状态结果卡片（`selected_agent_id` 或 `status`）及原始 JSON `<details>`，并用 `window.fetch` 包装断言实际发出的请求体含 `task_class` 键而不含 `maxPermissionTier`/`role`。
3. **清理与基线恢复**：
   - 通过 `DELETE /api/agents/e2e_v3_p3_agent`（Node fetch）删除测试自定义 Agent（自定义 catalog agent 直接删无墓碑），在 UI 关闭编辑器并刷新确认 `e2e_v3_p3_agent` 消失。
   - 断言 `GET /api/agents/catalog` 的 agent id 集合、`tombstoned_agent_ids`、`GET /api/backends` 后端与掩码、`GET /api/workers` 列表、会话线程列表与测试前基线完全一致；`agents.yaml` 内无 `e2e_v3_p3_agent` 残留（API 列表与 `/api/agents/e2e_v3_p3_agent` 404 双重验证）。
   - 截图（版本治理面板、Runs 详情弹窗、Route Simulator 结果）并用 `ReadMediaFile` 检查暗色可读性、无白底字、排版正常；清理临时 Chrome profile 目录。
4. 将验证证据追加到 `docs/dev/bug-tracker.md` §3 验证记录表（按 Phase 2 惯例），提交到本地 `main`（不 push）。

- [ ] **Step 5: 清理 worktree 并汇报**

删 `node_modules` 符号链接、`.superpowers` 台账目录（或先保留汇报要点到上下文）、`git worktree remove` 与 `git branch -d`，汇报 Phase 3 交付、所有 Rulings 与 Deferred minors、E2E 结果、本地 `main` 未推送提交数（提醒 Phase 4A 完成后会有**人工浏览器验收硬卡点**才进 Phase 4B 删除旧版）。
