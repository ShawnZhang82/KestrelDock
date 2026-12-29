# Agent 基础配置与拟人化配置分离 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 Agent 配置拆分为「基础配置」与「人设与能力（拟人化）」两个独立视图与保存通道，落地昵称/头像持久化、会话内统一昵称头像展示、技能与工具安全上限内选配及远端 Soul 同步。

**Architecture:** 昵称/头像作为展示身份存于 `agent-overlays.yaml`（含 `local_registry` 的受限双键覆盖），不进 SemVer release；`tools` 作为可选显式内置工具集进 `AgentDefinition` / overlay；新增 `PATCH /api/agents/:id/persona` 原子预检更新人设与身份字段；运行时 `resolveEffectiveAgentRuntime` 通过 `strictCapabilityCeiling` 区分「默认 legacy 零漂移」与「保存 strict 收窄」；前端 `AgentConfigForm` 拆成基础 / 人设两个子组件并共享草稿。

**Tech Stack:** Node.js >=22.5（ESM、node:test、zod v4）、TypeScript 5.8（NodeNext，`noUncheckedIndexedAccess`）、Preact 11 + Vite 8（前端无 React）。

**Spec:** `docs/superpowers/specs/2026-12-29-agent-persona-config-design.md`

## Global Constraints

- **不自动执行 `git commit` / `git add`**（环境规则要求仅在用户明确要求时提交）。每个任务以「全绿验证检查点」收尾；如用户授权提交，由用户或明确指令触发。
- 禁止新增任何 npm 依赖；头像首版仅支持 `preset:<id>`、Emoji 短串、`http(s)` URL，不内嵌 base64/SVG 字符串，不用 `dangerouslySetInnerHTML`。
- `AgentDefinitionSchema` 新增字段仅限 `tools`；**绝不**把 `nickname`、`avatar` 加入 `AgentDefinitionSchema`（避免破坏 `version-governance-model.ts` 与 release schema）。
- 前端 `web/src/lib/domain-normalizers.ts` 与 `web/src/features/agents/agent-form-payload.ts` 被测试中的单文件 `ts.transpileModule` + `vm` 加载（`require` 抛错），因此这两个文件**只能有 `import type`，不得新增任何运行时 import**（工具常量本地定义）。
- `resolveEffectiveAgentRuntime` 缺省 `strictCapabilityCeiling` 必须为 `false`（严格 legacy 运行时语义），保证未编辑的存量助手零行为漂移、`reload()` 不丢 Agent。
- 所有路由在 `AgentRegistry` 层修改 YAML 前必须完成预检；测试产生的临时目录写入 `os.tmpdir()` 并在 `finally` 清理。
- 计划中的命令默认在项目根目录 `/Users/zhangxiaotian/Workspace/CodeWorks/KestrelDock` 执行；单测先跑 `npx tsc -p tsconfig.json`（产出 `dist/tests`）再 `node --test dist/tests/unit/<name>.test.js`，涉及 web 静态断言或 `npm run typecheck` 时同时跑 `npm run typecheck:web`。

## Review Focus

1. **历史配置漂移 / 启动丢 Agent**：存量独立助手技能扩权或超 Role `mcp_tools` 在升级后未编辑时仍原样运行并正常加载 → 由 Task 3 `agent-capability-ceiling.test.ts` 覆盖。
2. **改昵称副作用**：给 `local_registry` 或 `builtin:` Agent 仅改昵称/头像后，SemVer release、rollout、owner 不变，`has_local_override` 仍为 `false` → 由 Task 2 `agent-persona-identity.test.ts` 覆盖。
3. **空数组误清空**：表单 `custom` MCP 模式行被删空时保存不能把 `mcp_tools: []` 静默写进去禁用全部 MCP；`tools_mode: 'inherit'` 与显式 `tools: []` 在往返后严格区分 → 由 Task 7 `agent-persona-payload.test.ts` 覆盖。
4. **部分更新误删人设**：基础配置 Tab 保存时 body 不含 `soul`/`skills`/`mcp_tools`/`tools`/`description` 等键，后端因 `undefined` 保留原值 → 由 Task 7 表单模型测试与 Task 4 PATCH 测试覆盖。
5. **头像 XSS 与图片失效**：`avatar` 含 `<svg onload=...>` 或超长字符串时按 Emoji 规则校验拒绝或安全文本渲染，外部图片加载失败回退默认 Emoji → 由 Task 1 校验测试与 Task 6 `AgentAvatar` 渲染规格测试覆盖。

---

### Task 1: 后端显示/头像纯函数模块与 Schema 扩展

**Files:**
- Create: `dispatcher/core/agent-display.ts`
- Test: `tests/unit/agent-display.test.ts`
- Modify: `dispatcher/core/agent-registry.ts`（Schema 定义约 `:112-210`）
- Modify: `scripts/run-tests.mjs`（`SECURITY_TEST_FILES` 数组末尾添加 `'unit/agent-display.test.js'`）

**Interfaces:**
- Consumes: 无（纯 TypeScript + zod 仅用于 Schema 校验函数时可 import；`agent-display.ts` 建议零 import 纯函数，zod 正则写在 `agent-registry.ts`）。
- Produces:
  - `export const AGENT_NICKNAME_MAX = 32;` / `export const AGENT_AVATAR_MAX = 512;`
  - `export function validateNickname(raw: unknown): string | undefined`（`undefined | null | '' | 纯空白` 返回 `undefined`；非 string、trim 后 >32 字、含控制字符或换行则 `throw new Error('Invalid agent nickname: ...')`）
  - `export function validateAvatarValue(raw: unknown): string | undefined`（`null/undefined/trim 空` 返回 `undefined`；`preset:` 匹配 `/^preset:[a-z0-9_-]{1,32}$/`；`http://`/`https://` 通过 `new URL()` 且总长 ≤512；其余按 Emoji/短符号处理：`[...s].length <= 16`、无换行与控制字符、不含 `<`/`>`，否则 throw）
  - `export function computeAgentDisplayName(input: { id: string; nickname?: string | null; description?: string | null; chat_exposure?: 'assistant' | 'subagent' }): string` → `nickname?.trim() || (input.chat_exposure === 'assistant' ? input.description?.trim() || input.id : input.id)`
  - `export function defaultAvatarForAgent(id: string): string` → `general-assistant` 为 `'✦'`、`ops-assistant` 为 `'🛡'`、其他 `'🤖'`
  - `export function hasRuntimeOverlayFields(ov: Record<string, unknown> | undefined): boolean` → 存在任一不属于 `{ 'hidden', 'nickname', 'avatar' }` 的 key 即为 `true`

- [ ] **Step 1: 写失败测试 `tests/unit/agent-display.test.ts`**
  - 用 `node:test` + `assert/strict`，导入 `../../dispatcher/core/agent-display.js`。
  - 断言用例：
    - `validateNickname(' 小 K ') === '小 K'`；`validateNickname('   ') === undefined`；`assert.throws(() => validateNickname('a'.repeat(33)))`；`assert.throws(() => validateNickname('小K\n'))`。
    - `validateAvatarValue('preset:owl') === 'preset:owl'`；`validateAvatarValue('https://example.com/a.png')` 原样返回；`validateAvatarValue('🦊') === '🦊'`；`assert.throws(() => validateAvatarValue('<svg onload=1>'))`；`assert.throws(() => validateAvatarValue('a'.repeat(513)))`；`validateAvatarValue('') === undefined`。
    - `computeAgentDisplayName({ id: 'a1', chat_exposure: 'assistant', description: '我的助手', nickname: '阿 K' }) === '阿 K'`；无 nickname 时返回 `'我的助手'`；subagent 且无 nickname 时即使 description 非空也返回 id。
    - `defaultAvatarForAgent('general-assistant') === '✦'`，未知 id 为 `'🤖'`。
    - `hasRuntimeOverlayFields({ nickname: 'x' }) === false`；`hasRuntimeOverlayFields({ nickname: 'x', soul: 'y' }) === true`。
    - 在测试文件同时导入 `AgentDefinitionSchema`（从 `agent-registry.js` 导出——当前未 export，实施时在 `agent-registry.ts` 为 `export const AgentDefinitionSchema` 补 `export`）断言 `AgentDefinitionSchema.safeParse({ ...baseDef, tools: ['read', 'office_read'] }).success === true`，而 `nickname` 放入 `AgentDefinitionSchema` 会被 strict 拒绝（`success === false`）。

- [ ] **Step 2: 运行测试确认失败**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-display.test.js`
  - Expected: 编译或运行失败（`agent-display.js` 不存在）。

- [ ] **Step 3: 实现 `dispatcher/core/agent-display.ts` 与 Schema 扩展**
  - 按 Interfaces 实现 5 个纯函数（`validateAvatarValue` 中的 URL 判断用 `startsWith('https://') || startsWith('http://')`，其余一律走 Emoji 短符号分支，`<`/`>` 拒绝即可防注入标签）。
  - 在 `dispatcher/core/agent-registry.ts`：
    - `AgentDefinitionSchema` 增加 `tools: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).max(64).optional()`（放在 `extra_tools` 下方，并在注释中注明 `tools` 显式存在时忽略 `extra_tools`）；导出 `export const AgentDefinitionSchema`。
    - `AgentOverlayEntrySchema` 增加 `nickname: z.string().trim().min(1).max(32).optional()`、`avatar: z.string().trim().min(1).max(512).optional()`、`tools`（同定义 schema）。
    - `AgentOverlayPatchSchema` 增加 `nickname: z.string().trim().max(32).nullable().optional()`、`avatar: z.string().max(512).nullable().optional()`、`tools: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).max(64).nullable().optional()`。
  - 将 `'unit/agent-display.test.js'` 加入 `scripts/run-tests.mjs` 的 `SECURITY_TEST_FILES`（注意数组去重测试要求不重复）。

- [ ] **Step 4: 验证通过**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-display.test.js && node --test scripts/run-tests.test.mjs`
  - Expected: 全部 PASS（`agent-registry` 既有行为未改，现有编译不报错）。

---

### Task 2: Registry 身份覆盖层（nickname/avatar 隔离持久化与 entry 展示字段）

**Files:**
- Modify: `dispatcher/core/agent-registry.ts`（`AgentRegistryEntry` 接口约 `:347`、`buildEntry` `:530-565`、`upsertAgentOverlay` `:924`、`reload` `:697-748`、`upsertAgent` `:1046-1238`）
- Test: `tests/unit/agent-persona-identity.test.ts`
- Modify: `scripts/run-tests.mjs`（`SECURITY_TEST_FILES` 加 `'unit/agent-persona-identity.test.js'`）

**Interfaces:**
- Consumes: Task 1 `computeAgentDisplayName`、`defaultAvatarForAgent`（本任务无需默认头像入 entry，默认头像留给 UI）、`hasRuntimeOverlayFields`、`validateNickname`、`validateAvatarValue`。
- Produces:
  - `AgentRegistryEntry` 新增字段：`nickname?: string; avatar?: string; name: string; display_name: string;`（`tools` 已通过 `...definition` 自动携带，接口 `AgentRegistryEntry extends AgentDefinition` 自动继承）。
  - `AgentRegistry.updateAgentIdentity(id: string, patch: { nickname?: string | null; avatar?: string | null }): AgentRegistryEntry`
    - 要求 `this.getAgent(id)` 存在（不存在 throw `Agent '<id>' not found`）。
    - 用 `validateNickname` / `validateAvatarValue` 校验；`null`/`undefined`/空串 表示清除该键（`undefined` 入参表示不修改该键）。
    - 在内存复制 `overlays` 更新对应条目（空对象则 delete 该 id），**先完成 `overlays` 写入，再一次 `this.reload()`**；绝不触碰 `agents.yaml` catalog。
    - 返回 `this.getAgent(id)!`。
  - `AgentRegistry.buildEntry` 行为变更：返回对象额外含 `display_name`（由 `computeAgentDisplayName` 计算，`chat_exposure` 使用归一化后的值）、`name`（恒等于 `display_name`），以及 `metadata.nickname`/`metadata.avatar` 非空时的 `nickname`/`avatar`。
  - `AgentRegistry.upsertAgent` 入参类型增加 `nickname?: string | null; avatar?: string | null; tools?: string[] | null;`：
    - 主流程 `tools` 像 `extra_tools` 一样合并（`null` → `undefined` 删除键；数组去重，非空写入定义，空数组 `[]` 是合法显式禁用所以 `tools !== undefined` 就写入 `[...]`，**不要**写 `skills && skills.length > 0` 那种把 `[]` 吞掉的逻辑）；`AgentDefinitionSchema.parse` 构造对象中写 `...(tools !== undefined ? { tools } : {})`。
    - 主流程完成后若 `input.nickname !== undefined || input.avatar !== undefined`，调用 `this.updateAgentIdentity(input.id, { nickname: input.nickname, avatar: input.avatar })` 并返回其结果（保证 PUT 一次性提交基础+人设身份也能落盘，而单独改身份仍无版本副作用）。

- [ ] **Step 1: 写失败测试 `tests/unit/agent-persona-identity.test.ts`**
  - 复用 `tests/unit/agent-overlay-and-hierarchy.test.ts:17-35` 的 `setup()` 模式（临时 `agents.yaml`、`agent-overlays.yaml`、`RoleRegistry.load(PROJECT_ROOT, ...)`）。
  - 测试 1 `local_registry identity update never touches release, rollout, or owner`：
    - `registry.upsertAgent({ id: 'my_helper', role: 'general/researcher', chat_exposure: 'assistant', soul: '自定义 Soul', description: '职责简介' })`；用 `setAgentRolloutPolicy` 设置一个合法灰度策略（如 percentage 50、candidate_version 需先 `registerAgentVersion` 注册 1.1.0，或直接只断言 `rollout` 与 `releases` 对象 JSON 前后相等——更简单：测试先调用一次普通 `upsertAgent` 建立 1.0.0 release，读取 `fs.readFileSync(agentPath, 'utf8')` 快照）。
    - 调用 `registry.updateAgentIdentity('my_helper', { nickname: '小 K', avatar: 'preset:fox' })`。
    - 断言：`getAgent('my_helper')` 的 `nickname === '小 K'`、`avatar === 'preset:fox'`、`display_name === '小 K'`、`name === '小 K'`、`soul === '自定义 Soul'`；`fs.readFileSync(agentPath, 'utf8')` 与调用前**逐字节相等**；`has_local_override` 为 `false`；新建 `AgentRegistry` reload 后昵称仍在。
    - 再调用 `updateAgentIdentity('my_helper', { nickname: null, avatar: null })` → `nickname`/`avatar` 为 `undefined`，`display_name` 回退为 `'职责简介'`。
  - 测试 2 `builtin subagent nickname overlay does not flip has_local_override or independent runtime`：
    - `registry.updateAgentIdentity('builtin:coding/scout', { nickname: '侦察喵' })` → entry `has_local_override` 为 `false`，`display_name === '侦察喵'`，`chat_exposure` 保持 `'subagent'`。
  - 测试 3 `upsertAgent with tools and nickname persists explicit tools and identity separately`：
    - `registry.upsertAgent({ id: 'tools_agent', role: 'general/researcher', chat_exposure: 'assistant', tools: [] })` → `getAgent('tools_agent')?.tools` 为 `[]`（不是 undefined）；`upsertAgent({ id: 'tools_agent', nickname: '工具人' })` 后 `tools` 仍为 `[]`，`nickname === '工具人'`，`agents.yaml` 内容不变（第二次只改身份）。
  - 测试 4 `local overlay rejects runtime keys and hidden tombstone`：
    - 直接写 `overlays` 文件或通过 `assert.throws(() => registry.upsertAgentOverlay('my_helper', { soul: 'x' } as never), /local Agent|identity|nickname/i)` 断言 local Agent 不能通过 `upsertAgentOverlay` 写运行配置或 `hidden`。

- [ ] **Step 2: 运行测试确认失败**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-identity.test.js`
  - Expected: FAIL（`updateAgentIdentity` 不存在 / 类型编译报错）。

- [ ] **Step 3: 实现 Registry 身份层与 `buildEntry` 合并**
  - `upsertAgentOverlay(id, patch)` 改造入口守卫：若 `!isSystemOverlayAgentId(id)`，仅当 `Object.keys(cleanPatch).every(k => k === 'nickname' || k === 'avatar')` 且 `cleanPatch.hidden !== true` 时允许继续走 overlay 写入（local 身份 patch 跳过第 959–970 行的 runtime 重校验；清空后 `nextEntry` 只剩合法键）；若含其他键抛错 `Local Agent '${id}' overlay only supports nickname and avatar`。
  - 由于 local overlay 会存入 `agent-overlays.yaml`，给 `local_registry` 的 patch 写入前用 `validateNickname` / `validateAvatarValue` 归一（把 `''` 在 schema parse 前转成 `null` 或直接走 `AgentOverlayPatchSchema` 的 max 允许空串后在第 946 行清理循环中把 `k === 'nickname' || k === 'avatar'` 也加入 `v === ''` 删除分支）。
  - `reload()`：
    - 第 699 行 `hasLocalOverride: applied && Boolean(ov && hasRuntimeOverlayFields(ov))`。
    - 第 730 行系统助手 `sysApplied` 仅在 `hasRuntimeOverlayFields(sysOv)` 为真时计入 `hasLocalOverride`（把 `sysApplied` 拆成 `sysOverlayLoaded` 与 `sysRuntimeOverride` 两个布尔，避免只改昵称的 `general-assistant` overlay 把 `has_local_override` 置 true——虽然 `chat_exposure==='assistant'` 本来就 `independent`，保持一致最干净）。
    - 第 733–748 行 local catalog 循环：读取 `const idOv = overlays[id];`，传 `metadata` 给 `buildEntry(active, 'local_registry', { activeVersion, rollout, nickname: idOv?.nickname, avatar: idOv?.avatar })`。
  - 系统/builtin 循环（第 697、728 行）也把 `ov?.nickname` / `ov?.avatar`（sysOv 同理）传给 `buildEntry` 的 metadata，并在 `mergeOverlayFields` 中跳过 `nickname` 和 `avatar`（它们不是 `AgentDefinition` 字段，merge 进去会被 `.strict()` 的 `AgentDefinitionSchema.parse` 拒绝！这是关键防踩点）。
  - `AgentRegistryEntry` 接口补 `nickname?: string; avatar?: string; name: string; display_name: string;`。`buildEntry` 先算 `const chatExposure = definition.chat_exposure ?? (source === 'local_registry' ? 'assistant' : 'subagent');`，再算 `const displayName = computeAgentDisplayName({ id: definition.id, nickname: metadata.nickname ?? null, description: definition.description, chat_exposure: chatExposure });`，返回对象中 `chat_exposure: chatExposure`、`display_name: displayName`、`name: displayName`，并在 `metadata.nickname`/`metadata.avatar` 非空时带上 `nickname`/`avatar`。

- [ ] **Step 4: 验证通过并跑相关回归**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-identity.test.js dist/tests/unit/agent-overlay-and-hierarchy.test.js dist/tests/unit/agent-registry.test.js dist/tests/unit/agent-display.test.js`
  - Expected: 全部 PASS。

---

### Task 3: 运行时工具/技能/MCP 安全上限双模式与 `effective` 预览

**Files:**
- Modify: `dispatcher/core/agent-effective-config.ts`（全文件）
- Modify: `dispatcher/core/agent-registry.ts`（`registerAgent` `:897`、`upsertAgentOverlay` `:962`、`upsertAgent` `:1208`、`registerAgentVersion` `:1287`）
- Test: `tests/unit/agent-capability-ceiling.test.ts`
- Modify: `tests/unit/agent-overlay-and-hierarchy.test.ts`（更新显式超 Role MCP 绑定断言，见 Step 3）
- Modify: `scripts/run-tests.mjs`（`SECURITY_TEST_FILES` 加 `'unit/agent-capability-ceiling.test.js'`）

**Interfaces:**
- Consumes: `applyPermissionProfileEnvelope`（`./permission-profile.js`）、`AGENT_WORKSPACE_EXTRA_TOOLS`、Task 2 的 `tools` 字段。
- Produces（供 Task 4 与运行时调用）：
  - `export const AGENT_WRITE_CAPABLE_TOOLS: ReadonlySet<string>` = `new Set(['write', 'edit', 'office_create_docx', 'office_create_xlsx', 'office_create_pptx'])`（`extra_tools` 中其余为只读/附加工具；若 Role `tools` 自带 `fs_write` 等 Role 原工具，仅由 `permission_tier`/`write_access` envelope 判定是否可写——明确规则：`role.write_access === 'none' || role.permission_tier === 'read'` 时把 `AGENT_WRITE_CAPABLE_TOOLS` 从可选上限剔除，并在 `tools` 显式列表包含它们时于 strict 模式拒绝）。
  - `export function getAgentBuiltinToolCeiling(role: RoleDefinition): Array<{ id: string; allowed: boolean; reason?: string }>`：
    - 候选池为 `[...new Set([...role.tools, ...AGENT_WORKSPACE_EXTRA_TOOLS])]`；当 `role.write_access === 'none' || role.permission_tier === 'read'` 时 `AGENT_WRITE_CAPABLE_TOOLS` 中项 `allowed: false` 且 `reason` 说明写权限受限；其余 `allowed: true`。
  - `resolveEffectiveAgentRuntime` 参数扩展：
    - `agent` 的 `Pick` 增加 `'tools' | 'permission_profile'`（若调用方传的普通对象没有 `permission_profile` 也兼容，因为 Pick 的键需标可选或在 `args` 上用交叉类型：`agent: Pick<AgentDefinition, ...既有键> & Partial<Pick<AgentDefinition, 'tools' | 'permission_profile'>>`，避免破坏现有测试里手写 agent 对象字面量）。
    - 新增可选 `strictCapabilityCeiling?: boolean`（默认 `false`）、`relaxedFields?: ReadonlyArray<'skills' | 'mcp_tools' | 'extra_tools'>`。
  - `export interface AgentEffectivePreview` 与 `export function buildAgentEffectivePreview(args: Parameters<typeof resolveEffectiveAgentRuntime>[0]): AgentEffectivePreview`：
    - `interface AgentEffectivePreview { display_name: string; avatar?: string; soul_source: 'custom' | 'role_default' | 'system_default'; soul: string; builtin_tools: string[]; skills: Array<{ id: string; name?: string; source: 'role' | 'agent' }>; mcp_tools: Array<{ server: string; allow: string[] }>; warnings: string[]; tool_ceiling: Array<{ id: string; allowed: boolean; reason?: string }> }`
    - 实现：`display_name` 用 `computeAgentDisplayName`；`builtin_tools/skills/mcp_tools/soul` 取自 `strictCapabilityCeiling: false`（legacy 运行态）的真实返回；`tool_ceiling` 用 `getAgentBuiltinToolCeiling(applyPermissionProfileEnvelope(role, agent.permission_profile))`；再用 `strictCapabilityCeiling: true` 试跑一次，把抛出的错误 message push 进 `warnings`（有显式 `tools` 被 envelope 过滤时同样记录 warning）。

- [ ] **Step 1: 写失败测试 `tests/unit/agent-capability-ceiling.test.ts`**
  - 复用 `RoleRegistry.load` + 临时目录模式。
  - 测试 1 `explicit tools list narrows final builtin tools and survives save/load`：
    - `tools: ['read', 'grep']`（属 `general/researcher` role.tools）保存成功，`buildAgentEffectivePreview` 的 `builtin_tools` 恰为 `['read', 'grep']`；`tools: []` 显式空数组时 strict 运行结果 `tools` 为 `[]`。
  - 测试 2 `unknown or non-ceiling builtin tool rejected in strict mode`：
    - `upsertAgent({ id: 'bad_tools', role: 'general/researcher', tools: ['rm_rf_root'] })` → `assert.throws(..., /not authorized|cannot widen|tools/i)`。
  - 测试 3 `skills cannot auto-grant required_tools in strict save but legacy runtime is unchanged`：
    - 找一个内置 Skill `office/word-docs`（先读 `roles/_skills` 或 `api.getSkills` 对应目录确认其 `required_tools` 具体值，选一个 `required_tools` 含非 `general/researcher` 基础 `tools` 的 skill，或在测试中向 `role.skillContents` 构造 mock `roleRegistry` 桩对象——**推荐直接用真实 RoleRegistry 构造最小 fake roleRegistry**：`{ ...registry, resolveSkillsForRole: registry.resolveSkillsForRole.bind(registry), resolveSkillsIndependent: registry.resolveSkillsIndependent.bind(registry) }` 或直接测真实 skill）。
    - strict 保存（`upsertAgent`）该技能在未配所需工具时应抛错；而在 `strictCapabilityCeiling: false` 直接调用 `resolveEffectiveAgentRuntime` 且 `independent: true` 时仍返回包含 `required_tools` 的 legacy `tools`（证明默认运行态零漂移）。
  - 测试 4 `explicit mcp_tools outside role allowlist rejected on strict save`：
    - `upsertAgent({ id: 'mcp_strict', role: 'general/researcher', chat_exposure: 'assistant', mcp_tools: [{ server: 'ctx7', allow: ['*'] }] })` → 抛 `/cannot widen mcp_tools/`。
  - 测试 5 `legacy config in YAML with out-of-role MCP survives reload when untouched`：
    - 先用宽松运行时或直接往临时 `agents.yaml` 手写 v2 release（`mcp_tools: [{ server: 'ctx7', allow: ['*'] }]`，role `general/researcher`，`chat_exposure: 'assistant'`）写入磁盘后 `new AgentRegistry(...)` → `getAgent('legacy_agent')` 存在且 `.mcp_tools` 仍为 ctx7（`strict` 缺省 false，reload 不抛）。
  - 测试 6 `read_only write_access filters write extra_tools in ceiling preview`：
    - `buildAgentEffectivePreview` 传入 `permission_profile: 'read_only'` → `tool_ceiling` 中 `write`、`edit` 的 `allowed === false`。

- [ ] **Step 2: 运行测试确认失败**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-capability-ceiling.test.js`
  - Expected: FAIL（`buildAgentEffectivePreview` 未导出 / 未拒绝超上限）。

- [ ] **Step 3: 实现 `agent-effective-config.ts` 与 Registry strict 预检接入，并迁移旧断言**
  - `resolveEffectiveAgentRuntime` 内：
    - 先算 `roleEnvelope = applyPermissionProfileEnvelope(role, agent.permission_profile)`，`dataPolicy` 仍 `agent.data_policy ?? role.data_policy`（保留现有优先级）。
    - 若 `agent.tools !== undefined`（无论 strict 与否）：校验每个工具都在 `getAgentBuiltinToolCeiling(roleEnvelope)` 候选池且（在 strict 模式时）`allowed === true`（非 strict 模式下对 `write` 类也按 `roleEnvelope.write_access === 'none'` 过滤或信任 envelope 后续拦截——为统一安全，显式 `tools` 中的写工具若被 `roleEnvelope.write_access === 'none'` 禁止则直接剔除并放入 preview warning）；运行时返回值 `tools` 即为该显式集合（不再叠加 `extra_tools`）。
    - 若 `agent.tools === undefined` 且 `!strictCapabilityCeiling`：**逐行保留当前 legacy 分支**（independent `resolveSkillsIndependent` + `extra_tools`，非独立 `resolveSkillsForRole` 与 `role.tools`），`mcpTools` 也完全走当前分支。
    - 若 `strictCapabilityCeiling` 为真：
      - `tools` 未显式给出时：`base = independent ? [...roleEnvelope.tools, ...(agent.extra_tools ?? [])] : [...roleEnvelope.tools]` 去重，并按 `getAgentBuiltinToolCeiling(roleEnvelope)` 的 `allowed` 过滤掉写工具（若本次 patch 显式传了 `extra_tools` 且含被禁写工具，strict 抛错；未传则由 `relaxedFields` 不含 extra 控制或只过滤——简单实现：strict 下 `extra_tools` 含禁用写工具且 `relaxedFields` 未标则抛错，基础配置保存从不传 `extra_tools` 故不会误伤）。
      - `mcpTools`：`relaxedFields?.includes('mcp_tools') ? 旧分支合并方式（independent 直通或 narrow） : narrowMcpSubset(role.mcp_tools, agent.mcp_tools, subjectId)`。
      - `skills`：合并去重 `role.skillContents` 与 Agent `skills`；当 `!relaxedFields?.includes('skills')` 时校验每个 skill `required_tools ⊆ tools`（工具集合在第 2 步结果上查，不自动扩充），缺失抛 `Skill '<id>' requires tool(s) not selected in agent tools: ...`；字节预算检查复用 `resolveSkillsForRole` 或合并后预算常量。
  - `AgentRegistry` 4 处预检传参：
    - `readLocalCatalogs`（`:469`）与 `reload` 内 overlay/local 校验（`:682`、`:713`）：**不传 `strictCapabilityCeiling`**（保持 false），确保 legacy 不丢 Agent；同时把校验后的合并 overlay 里的 nickname/avatar 已剔除再 parse definition。
    - `registerAgent`（`:897`）：传 `strictCapabilityCeiling: true`（注意 `:901` 原来硬编码 `independent: true`，保持该入参或按 `chat_exposure` 推导——保持现有 `independent` 传值以免改变 chatExposure 既有语义，strict 收窄函数内部统一按 `narrowMcpSubset` 与显式工具集判断即可）。
    - `upsertAgentOverlay`（`:962`）：传 `strictCapabilityCeiling: true`，`relaxedFields` 为 `[...('mcp_tools' in cleanPatch ? [] : ['mcp_tools']), ...('skills' in cleanPatch ? [] : ['skills']), ...('extra_tools' in cleanPatch || 'tools' in cleanPatch ? [] : ['extra_tools' as never])]`——为避免类型过宽，把 `relaxedFields` 类型定义为 `ReadonlyArray<'skills' | 'mcp_tools' | 'extra_tools'>`。若用户**只改 `persona_overlay`/`reasoning_style`/`focus_bias`/`soul`** 且合并后 `agent.tools === undefined`，历史 `mcp_tools`/`skills` 都在 `relaxedFields` 中不会报错。身份-only patch（仅 nickname/avatar）在第 958 行直接跳过 runtime 预检。
    - `upsertAgent`（`:1208`）：同样传 `strictCapabilityCeiling: true` 与按 `input` 中键是否为 `undefined` 计算的 `relaxedFields`。
    - `registerAgentVersion`（`:1298` 后）：补一次 `resolveEffectiveAgentRuntime({ role, agent: definition, chatExposure: definition.chat_exposure ?? 'subagent', independent: true, subjectId: definition.id, roleRegistry: this.roleRegistry, strictCapabilityCeiling: true, validateMcpBindings: this.runtime.validateMcpBindings })`，让新版本注册也受 strict 上限约束。
  - 迁移 `tests/unit/agent-overlay-and-hierarchy.test.ts` 的旧扩权断言（这些测试显式依赖了已被用户确认废弃的“独立模式 MCP 直通 Role 外 Server”）：
    - 在 `setup()` 的 `userRolesDir` 下创建一个自定义用户 Role `custom/mcp_host`（目录 `user-roles/custom/mcp_host/`，写 `role.yaml` 与 `SOUL.md`，内容参照 `roles/general/researcher/role.yaml` 必填字段：`name: mcp_host`、`description`、`adapter: generic_agent`、`capability: general_research`、`data_policy: cloud_allowed`、`soul: SOUL.md`、`tools: [read]`、`mcp_tools: [{ server: ctx7, allow: ['*'] }, { server: local-rag, allow: ['*'] }]`、`sandbox_profile: readonly_local_only`、`write_access: none`、`permission_tier: read`、`skill_mode: explicit_only`、`skills: []`）。注意 `RoleRegistry.load` 缓存：`freshRoles()` 每次重新 load，先创建目录再 `makeRegistry(freshRoles())`。
    - 测试 1（原 `:50-58`）：`audit_sub` 绑定 `ctx7` 到 `coding/scout` 现在改为 `assert.throws(..., /cannot widen mcp_tools/)`；正例把 `role` 改为 `'custom/mcp_host'` 再绑 `ctx7` 成功。
    - 测试 2（原 `:90-98`）：`mcp_local` 的 `role` 改用 `'custom/mcp_host'`（`data_policy: cloud_allowed` 显式传入保持），reload 后仍读到 `ctx7`。
    - 测试 `:225`（reload 容错测试）：`builtin:coding/scout` 改用 `upsertAgentOverlay('builtin:custom/mcp_host', ...)` 或直接写入临时 `agent-overlays.yaml` 后实例化 `r1` 再 reload——**最小改动**：把第 225 行改为向临时 `overlays` 写文件不便时用 `upsertAgent({ id: 'builtin:custom/mcp_host', mcp_tools: ... })` 或保持 `upsertAgentOverlay` 但目标换成 `builtin:general/researcher`？它同样无 ctx7 上限。最干净是第 225 行直接预写 `overlaysPath` JSON/YAML（`stringify({ version: 1, overlays: { 'builtin:coding/scout': { description: '临时定制', mcp_tools: [{ server: 'ctx7', allow: ['*'] }] } } })`），再构造 `r1` 验证该 legacy overlay 在运行态加载，随后用 `rejectCtx7` 重新实例化验证“坏 overlay 被跳过、好 local agent 存活”——原测试意图完整保留且不依赖被禁的写路径。

- [ ] **Step 4: 验证通过并跑全部 Agent 相关单测**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-capability-ceiling.test.js dist/tests/unit/agent-overlay-and-hierarchy.test.js dist/tests/unit/agent-registry.test.js dist/tests/unit/p36-agent-profiles-and-compete.test.js dist/tests/unit/general-assistant-enhancement.test.js dist/tests/unit/assistant-subagent-delegation.test.js`
  - Expected: 全部 PASS；若其他既有测试断言了旧 `upsertAgent` 超 Role MCP 直通，按同一原则（断言拒绝或迁移到带 `mcp_tools` 的测试 Role）在本任务内一并修正并记录。

---

### Task 4: `updateAgentPersona` 原子更新、`getAgentConfigView` 增强与 HTTP PATCH 接口

**Files:**
- Modify: `dispatcher/core/agent-registry.ts`（`updateAgentIdentity` 附近新增 `updateAgentPersona` 与共用落盘辅助）
- Modify: `dispatcher/core/dispatcher/agent-operations-service.ts`（`:525-594`）
- Modify: `dispatcher/core/dispatcher.ts`（`upsertAgent` 代理附近 `:2139-2152`）
- Modify: `dispatcher/web/routes/agents.ts`（`PUT /api/agents/:id` 附近 `:254-431`）
- Test: `tests/unit/agent-persona-update.test.ts`
- Modify: `scripts/run-tests.mjs`（`SECURITY_TEST_FILES` 加 `'unit/agent-persona-update.test.js'`）

**Interfaces:**
- Consumes: Task 1 `validateNickname`/`validateAvatarValue`；Task 3 `buildAgentEffectivePreview` 与 strict 预检。
- Produces:
  - `AgentRegistry.updateAgentPersona(id: string, patch: Record<string, unknown>): AgentRegistryEntry`
    - 允许键白名单：`nickname`、`avatar`、`description`、`soul`、`persona_overlay`、`skills`、`tools`、`extra_tools`、`mcp_tools`、`reasoning_style`、`model_tier`、`focus_bias`。出现其他键立即 throw `Unknown persona field '<key>'`。
    - `nickname`/`avatar` 经 `validateNickname`/`validateAvatarValue` 归一（`null` 或 trim 空 → 从 overlay 删除对应键）。
    - 执行人设字段合并规则（与 `upsertAgent` 的 `null` 清除语义一致）：
      - `local_registry`：以 `catalogs.get(id)` 的 `active_version` release 为底构造 `candidate`，覆盖本次出现的执行人设键（`null` 或空串清除 → `undefined`；`skills`/`focus_bias`/`extra_tools` 空数组按原字段惯例处理：`skills: []` 在原 `upsertAgent` 表示省略键即继承，保持该惯例；`tools: []` 显式保留空数组）；`description` 允许设 `''`（`AgentDefinitionSchema` 允许 `max(512)` 空串）；`version`、`owner`、`role`、`enabled`、`rollout` 保持原值不动。`AgentDefinitionSchema.parse` 校验候选并跑 strict 预检（`relaxedFields` 为本次未提供的 `skills`/`mcp_tools`/`extra_tools`）+ `validateMcpBindings`。
      - 系统/`builtin:`/`role:` 前缀：从 `readOverlays()` 取出 `overlays[id]`，把执行人设 patch（`null`/`''` → 从 overlay 删键）与归一后的 `nickname`/`avatar` 合并进 `nextOv`；用 `mergeOverlayFields(base.definition, 去掉 nickname/avatar 后的 nextOv)` 得到候选 definition 并做同样的 strict 预检（带 `relaxedFields`）。
    - **落盘顺序**：先在内存算好 `nextOverlays` 和 `nextCatalogs` 并完成全部预检，然后 `this.writeOverlays(nextOverlays)` → 若有 catalog 变更再 `this.commitCatalogs(nextCatalogs)`（内部会 reload 读到已写入的新 overlay）→ 若仅 overlay 变更则 `this.reload()`。避免两次 `reload()` 和任何预检前写盘。
  - `AgentOperationsService.updateAgentPersona(id: string, patch: Record<string, unknown>): { agent: Record<string, unknown> }` → 调用 `this.agentRegistry.updateAgentPersona(id, patch)` 后返回 `this.getAgentConfigView(id)!`。
  - `AgentOperationsService.getAgentConfigView(id)` 的 `agent` 对象增加：
    - `...(d.tools !== undefined ? { tools: [...d.tools] } : {})`
    - 从 `this.agentRegistry.getAgent(id)` 取 `nickname`/`avatar`/`display_name`/`name`（或从 `d` 不可见则从 entry 取）并原样输出（`...(entry.nickname ? { nickname: entry.nickname } : {})` 等，`display_name` 与 `name` 恒输出）。
    - `effective: buildAgentEffectivePreview({ role: role!, agent: d, chatExposure, independent, subjectId: id, roleRegistry: this.getRegistry(), validateMcpBindings: undefined })`（`independent` 按 `task-execution-engine` 公式 `full.source === 'local_registry' || chatExposure === 'assistant' || full.has_local_override`；`role` 为空时不应发生因为 Agent 定义已保证 role 存在）。
  - `Dispatcher.updateAgentPersona(id: string, patch: Record<string, unknown>)` 公共代理方法（委托 `getAgentOperationsService().updateAgentPersona`）。
  - 路由 `PATCH /api/agents/:id/persona`：先 `if (!dispatcher.getAgentConfig(agentId))` 返回 404 `{ error: { code: 'agent_not_found', ... } }`；再调 `await dispatcher.updateAgentPersona(agentId, body)`，`try/catch` 中预检/Zod/未知字段错误返回 `400 { error: { code: 'invalid_agent_persona', message } }`；成功返回 `sendJson(res, 200, result)`。
  - 路由 `PUT /api/agents/:id` 在传给 `dispatcher.upsertAgent` 的对象中补：`...('tools' in body ? { tools: body['tools'] as string[] | null } : {})`、`...('nickname' in body ? { nickname: body['nickname'] as string | null } : {})`、`...('avatar' in body ? { avatar: body['avatar'] as string | null } : {})`（仅数组或 null 时传数组，类型不对时抛 400；`PUT` 分支 `systemTarget` 与非系统返回逻辑保持现状）。

- [ ] **Step 1: 写失败测试 `tests/unit/agent-persona-update.test.ts`**
  - 用 `agent-hierarchy-routes.test.ts:17-32` 的 `routeContext` 模式构造真实 HTTP `req`/`res` mock 调用 `handleAgentsRoutes`，fake dispatcher 委托真实 `AgentRegistry` + 包装 `updateAgentPersona` / `getAgentConfig`（`getAgentConfig` 的 `agent` 子集满足测试断言即可，或直接用真实 `AgentOperationsService` 过重，直接用 registry 模拟 `getAgentConfig` 返回 `{ agent: { id } }` 用于 404 判定，`updateAgentPersona` 调 `registry.updateAgentPersona` 并返回 `{ agent: ... }`）。
  - 测试 1 `PATCH persona updates nickname/avatar/soul atomically and preserves rollout`：
    - 准备 local Agent `pa1` 并 `registerAgentVersion` 注册 `1.1.0` + 设置 rollout（或直接断言 catalog `rollout` 字段：用 `setAgentRolloutPolicy` 需 candidate != active，流程为 upsert 1.0.0 → `registerAgentVersion` 1.1.0 → `setAgentRolloutPolicy('pa1', { strategy: 'percentage', candidate_version: '1.1.0', percentage: 25, salt: 'salt123456' })`）。
    - PATCH `{ nickname: '阿 Pa', avatar: '🐼', soul: '新 Soul' }` → status 200；断言 entry `nickname === '阿 Pa'`、`soul === '新 Soul'`，catalog `rollout` 非 null 且 `percentage === 25`，`active_version` 未变。
  - 测试 2 `invalid tools rejects entire patch including nickname`：
    - 记录 `agents.yaml` 与 `agent-overlays.yaml` 文本快照；PATCH `{ nickname: '不该落盘', tools: ['forbidden_tool_xyz'] }` → status 400；两文件内容与快照完全一致。
  - 测试 3 `unknown persona field rejected with 400 and missing agent returns 404`：
    - PATCH `{ nick_name: '拼写错误' }` → 400 且错误消息含 `nick_name`；对 `no_such_agent` PATCH → 404。
  - 测试 4 `persona values survive registry reload`：重建 `new AgentRegistry` 后昵称、头像、soul、`tools` 显式数组（含 `tools: []`）均正确恢复。

- [ ] **Step 2: 运行测试确认失败**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-update.test.js`
  - Expected: FAIL（PATCH 未匹配路由返回 false 或方法不存在）。

- [ ] **Step 3: 实现上述方法、详情字段与路由**
  - 按 Interfaces 实现；注意 `readJsonBody` 返回类型若可能是数组/非对象，在路由开头校验 `body && typeof body === 'object' && !Array.isArray(body)`，否则抛 400。
  - 在 `AgentOperationsService.getAgentConfigView` 里确认 `entry` 取法：`const entry = this.agentRegistry.getAgent(id);`（`full.definition` 不含 nickname，entry 含）。`effective.skills` 的 `source` 标记：id 在 `role.skillContents` 中为 `'role'`，其余为 `'agent'`。

- [ ] **Step 4: 验证通过并跑路由相关测试**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-update.test.js dist/tests/unit/agent-hierarchy-routes.test.js dist/tests/unit/agent-persona-identity.test.js dist/tests/unit/agent-capability-ceiling.test.js && node --test scripts/run-tests.test.mjs`
  - Expected: 全部 PASS。

---

### Task 5: 会话消息标签/头像元数据、群默认称谓与远端 Soul 透传

**Files:**
- Modify: `dispatcher/core/agent-team-service.ts`（`AgentTeamServiceDeps.resolveAgentTarget` `:59-70`、`:1477-1490`、`:1606-1625`、`:1625-1640` ops 转交气泡）
- Modify: `dispatcher/core/dispatcher.ts`（两处 `resolveAgentTarget` `:687-701` 与 `:731-749`）
- Modify: `dispatcher/core/group-chat-orchestrator.ts`（成员回复 bubble metadata，约 `:153-173` 调用 `bubble(...)` 处或 `bubble` 函数 `:253`）
- Modify: `dispatcher/core/dispatcher/task-execution-engine.ts`（远端 overlay `:855-906`）
- Test: `tests/unit/agent-persona-chat-labels.test.ts`
- Modify: `scripts/run-tests.mjs`（`SECURITY_TEST_FILES` 加 `'unit/agent-persona-chat-labels.test.js'`）

**Interfaces:**
- Consumes: Task 2 `AgentRegistryEntry.display_name` 与 `avatar`。
- Produces:
  - `AgentTeamServiceDeps.resolveAgentTarget` 返回类型增加 `displayName?: string; avatar?: string;`；`dispatcher.ts` 两处实现返回 `{ ..., displayName: entry.display_name, ...(entry.avatar ? { avatar: entry.avatar } : {}) }`。
  - `AgentTeamService` 内提取私有 helper `private resolveSpeakerMeta(resolved: { agentId?: string; roleId: string; displayName?: string; avatar?: string }, fallbackId: string): { senderLabel: string; meta: { agentId: string; senderAvatar?: string } }`：
    - `senderLabel = resolved.displayName?.trim() || resolved.agentId || resolved.roleId || fallbackId`
    - `meta = { agentId: resolved.agentId ?? fallbackId, ...(resolved.avatar ? { senderAvatar: resolved.avatar } : {}) }`
  - 单聊 assistant 消息三处（pending `:1477`、正常完成 `:1606`、ops-assistant 气泡 `:1633` 附近）以及后台 pending 完成回写 `reconcilePendingChatMessages`（`:1194` 附近调用 `updateChatMessageContent` 处）统一使用该 `senderLabel` 并在 `metadata` 中合入 `...meta`（保留原有 `taskRunId`、`status`、`childRuns` 等键）。`ops-assistant` 转交气泡若未走 `resolveAgentTarget`，通过 `this.deps.resolveAgentTarget('ops-assistant')` 或 `stateStore` 无关——直接用 `resolveAgentTarget('ops-assistant').displayName`（fallback `'ops-assistant'`）与 avatar。
  - 群聊 `group-chat-orchestrator.ts` 在写入成员发言 `metadata` 时带上 `agentId: member.agentId`（在 `runTurn` 中调用 `bubble(..., extra)` 时于 `extra` 传 `{ agentId: member.agentId ?? undefined }` 或直接传 `member` 的 agentId——若 `undefined` 则不在对象里放该键，避免 `JSON.stringify` 忽略差异测试报错）。coordinator 同理带 `coordinator.agentId`。
  - `task-execution-engine.ts` 远端分支：在 `if (selectedAgent) {` 块内、`buildAgentProfileOverlayText` 之前加入：
    - 若 `selectedAgent.soul?.trim()` 非空：`overlaySections.push(['## Agent Soul（个人人格设定）', selectedAgent.soul.trim().slice(0, 12000)].join('\n'))`（确认远端函数内 `selectedAgent` 的类型包含 `soul?: string`——若其 `Pick` 类型未含 `soul`，把 `'soul'` 加进该类型 `Pick`）。

- [ ] **Step 1: 写失败测试 `tests/unit/agent-persona-chat-labels.test.ts`**
  - 测试 A（`AgentTeamService` 单聊气泡标签与元数据）：参照 `tests/unit/agent-chat-tree.test.ts` 或 `general-assistant-chat.test.ts` 中构造 `AgentTeamService` 的最小 deps（`stateStore` 用真实 `StateStore` 临时 sqlite 或现有 mock；`resolveAgentTarget` stub 返回 `{ roleId: 'general/researcher', agentId: 'helper_x', displayName: '小 A', avatar: '🦊', chatExposure: 'assistant', delegationEnabled: false }`；`dispatchTask` stub 返回 succeeded 任务 `{ run_id: 'run_1', status: 'succeeded', summary: '你好', result: { answer: '你好' } }`，`getTaskAsync` 同）。调用 `sendChatMessage`（先读 `agent-team-service.ts` 该方法公开签名确认参数名）后读取 `listChatMessages`，断言 assistant 消息 `senderLabel === '小 A'`，`metadata.agentId === 'helper_x'`，`metadata.senderAvatar === '🦊'`。
  - 测试 B（远端 Soul 注入）：构造或调用包含 `buildRemotePayload` 逻辑的最小上下文——若该逻辑是私有方法不易单测，可通过检查 `task-execution-engine.ts` 源文本断言 `overlaySections.push` 包含 `'## Agent Soul'` 且位于 `profileBlock` 之前，并验证 `12000` 截断常量在源码中存在（项目已有大量此类源码静态断言测试）；若能方便实例化私有方法（`as any` 调用原型方法）则优先真实调用并断言 `remotePayload.task` 包含自定义 Soul 且不含 `'## Agent Soul'`（当 `soul` 为空时）。

- [ ] **Step 2: 运行测试确认失败**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-chat-labels.test.js`
  - Expected: FAIL（`senderLabel` 仍是 `helper_x` 或源码无 Soul 块）。

- [ ] **Step 3: 实现标签元数据、群成员 metadata 与远端 Soul**
  - 先 Grep 或 Read 确认 `sendChatMessage` 参数签名与 `reconcilePendingChatMessages` 的 `updateChatMessageContent` 调用点，确保 `metadata` 合并原字段不丢 `pendingTaskCompletion: false` 等既有标记。

- [ ] **Step 4: 验证通过并跑群聊/转交回归**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-chat-labels.test.js dist/tests/unit/group-chat-orchestrator.test.js dist/tests/unit/group-chat-store.test.js dist/tests/unit/chat-ops-consult-messages.test.js dist/tests/unit/agent-chat-tree.test.js`
  - Expected: 全部 PASS。

---

### Task 6: 前端 API 类型、`AgentAvatar` 组件与全部会话展示点统一

**Files:**
- Modify: `web/src/lib/api.ts`（`AgentSummary` `:275-311`、`AgentConfigDetail` `:425-463`、`api` 方法 `:1312` 附近）
- Modify: `web/src/lib/domain-normalizers.ts`（`agentDisplayName` `:198`、新增导出纯函数、`chatAgentLabel`/`chatAgentCompactLabel` `:261-270`、`normalizeChatMessages` `:23-40`）
- Create: `web/src/components/AgentAvatar.tsx`
- Modify: `web/src/lib/chat-tree-model.ts`（`:126-128`）
- Modify: `web/src/features/chat/AgentChatTree.tsx`（`:46-50`、`:170`）
- Modify: `web/src/features/chat/AgentChatHeader.tsx`（`:26-36`）
- Modify: `web/src/components/ConversationStage.tsx`（`:295-301`）
- Modify: `web/src/features/chat/CreateGroupModal.tsx`（`:42-49`、`:57-58`、`:67-72`）
- Modify: `web/src/features/chat/GroupMembersModal.tsx`（如添加成员时也有 label 默认值则同步使用 `agentDisplayName`）
- Modify: `web/src/styles/shell.css`（追加头像尺寸与图片样式）
- Modify: `tests/unit/daily-chat-domain.test.ts`（更新 compact label 断言以匹配“不再退回原始 ID”新规则）
- Test: `tests/unit/agent-persona-display.test.ts`（前端纯函数测试，沿用 `daily-chat-domain.test.ts` 的单文件 `loadPureTsModule` 或 `agent-chat-tree.test.ts` 的多模块加载器）

**Interfaces:**
- Consumes: Task 4 后端返回的 `display_name`/`name`/`nickname`/`avatar`，Task 5 消息 `metadata.agentId`/`metadata.senderAvatar`。
- Produces（全部在 `domain-normalizers.ts` 导出，零运行时 import）：
  - `defaultAvatarForAgent(id: string): string`（`✦`/`🛡`/`🤖` 规则同后端）。
  - `agentDisplayName(agent: Pick<AgentSummary, 'id'> & Partial<AgentSummary>): string` → 新公式：`agent.nickname?.trim() || agent.display_name?.trim() || (custom 或 assistant 时 description) || text(agent.name) || agent.id`（保留旧 `agentDisplayName` 对 `custom` 的判断放在 `display_name` 之后作为兼容兜底）。
  - `chatAgentLabel(agent: AgentSummary): string` → `agent.nickname?.trim() ? agent.nickname.trim() : (agent.id === 'general-assistant' ? '通用助手（日常对话）' : agentDisplayName(agent))`（有 nickname 时彻底覆盖 general-assistant 特判）。
  - `chatAgentCompactLabel(agent: AgentSummary): string` → `base = agent.nickname?.trim() || (agent.id === 'general-assistant' ? '通用助手' : (agent.display_name?.trim() || agentDisplayName(agent)))`；若 `base.length > 24` 返回 `` `${base.slice(0, 23)}…` ``（树与头部同源使用 `display_name`/`nickname`，仅超长截断，不再退回原始 ID）。
  - `resolveAvatarRenderSpec(avatar: string | null | undefined, agentId: string): { kind: 'emoji' | 'image' | 'preset'; value: string; fallbackEmoji: string }`
    - `avatar?.startsWith('preset:')` → `{ kind: 'preset', value: avatar.slice(7), fallbackEmoji: defaultAvatarForAgent(agentId) }`
    - `avatar` 以 `https://` 或 `http://` 开头 → `{ kind: 'image', value: avatar, fallbackEmoji: defaultAvatarForAgent(agentId) }`
    - 其他非空 `avatar` → `{ kind: 'emoji', value: avatar, fallbackEmoji: defaultAvatarForAgent(agentId) }`
    - 空 → `{ kind: 'emoji', value: defaultAvatarForAgent(agentId), fallbackEmoji: defaultAvatarForAgent(agentId) }`
  - `resolveBubbleSenderDisplay(m: { senderLabel?: string; targetId?: string; metadata?: Record<string, unknown> }, agents: readonly AgentSummary[]): { label: string; avatar?: string | null; agentId?: string }`：
    - 从 `m.metadata?.agentId`（string）或（非群聊时的 `m.targetId`）或 `m.metadata?.speakerAgentId` 解析 `agentId`；若能在 `agents` 找到且（`m.metadata?.speakerMemberId` 不存在，即非群成员称谓气泡）→ 返回 `{ label: agentDisplayName(targetAgent), avatar: targetAgent.avatar, agentId }`（单聊历史 ID 气泡与新昵称同步刷新）。
    - 群聊消息（`speakerMemberId` 或 `metadata.groupTurnId` 存在）：保留 `m.senderLabel` 作为群内称谓 label；若通过 `metadata.agentId` 找到 Agent 则返回其 `avatar` 供头像展示；找不到时用 `m.metadata?.senderAvatar` 或 `m.avatar`（如有）。
    - 找不到 Agent 时：`{ label: m.senderLabel || m.targetId || 'Agent', avatar: typeof m.metadata?.senderAvatar === 'string' ? m.metadata.senderAvatar : undefined }`。
  - `AgentAvatar.tsx` 导出 `export function AgentAvatar(props: { avatar?: string | null; agentId?: string; size?: 'sm' | 'md' | 'lg'; className?: string }): preact.JSX.Element`：内部 `useState` 记录图片加载失败 URL（URL 变化或失败时回退渲染 `fallbackEmoji`），preset 通过本地 12 项预设映射表 `{ emoji, bg }` 渲染（如 `owl` 🦉、`fox` 🦊、`sparkles` ✨、`shield` 🛡️、`robot` 🤖、`cat` 🐱、`dog` 🐶、`panda` 🐼、`rocket` 🚀、`bulb` 💡、`book` 📚、`compass` 🧭），未知 preset key 回退 `fallbackEmoji`；`<img>` 带 `alt=""` 与 `referrerPolicy="no-referrer"`。CSS 类：`.agent-avatar`、`.agent-avatar-sm`（20px）、`.agent-avatar-md`（28px）、`.agent-avatar-lg`（36px）、`.agent-avatar-img`（`object-fit: cover; width:100%; height:100%; border-radius:inherit`）、`.agent-avatar-preset`（圆角浅色底 + flex 居中）。保留原有 `.agent-chat-avatar` 外层容器类名兼容现有 CSS（把 `AgentAvatar` 放进其中或直接替换类名并给 `.agent-avatar-lg` 匹配原 36px 样式）。

- [ ] **Step 1: 写失败测试 `tests/unit/agent-persona-display.test.ts` 并更新 `daily-chat-domain.test.ts`**
  - 用 `agent-chat-tree.test.ts` 的 `loadFrontendModule` 多模块加载器（支持 `import type` 与相对 import），加载 `web/src/lib/domain-normalizers.ts` 与 `web/src/lib/chat-tree-model.ts`。
  - 断言：
    - `agentDisplayName({ id: 'x', nickname: '昵称喵', display_name: '显示名', description: '简介', chat_exposure: 'assistant' }) === '昵称喵'`。
    - `chatAgentLabel({ id: 'general-assistant', nickname: '小助手', chat_exposure: 'assistant' } as never) === '小助手'`。
    - `chatAgentCompactLabel({ id: 'kimi_code_assistant', display_name: '直接调用本机 Kimi 的助手', name: '直接调用本机 Kimi 的助手', description: '直接调用本机 Kimi 的助手' } as never) === '直接调用本机 Kimi 的助手'`（树不再退回英文 ID）。
    - `resolveAvatarRenderSpec('https://a.com/1.png', 'x').kind === 'image'`；`resolveAvatarRenderSpec('preset:owl', 'x')` → `kind: 'preset', value: 'owl'`；`resolveAvatarRenderSpec(undefined, 'ops-assistant').value === '🛡'`。
    - `resolveBubbleSenderDisplay`：历史消息 `{ senderLabel: 'my_agent', targetId: 'my_agent', role: 'assistant' }` 在 agents 含 `{ id: 'my_agent', nickname: '新昵称', avatar: '🦊' }` 时返回 `label: '新昵称', avatar: '🦊'`；带 `metadata.speakerMemberId` 的群聊消息保留原 `senderLabel: '群昵称'`。
  - 同步更新 `daily-chat-domain.test.ts:56-65`：`chatAgentCompactLabel({ id: 'kimi_code_assistant', description: '直接调用本机 kimi_code ACP Worker 回复的对话助手', display_name: '直接调用本机 kimi_code ACP Worker 回复的对话助手' })` 断言等于截断后的前 24 字符格式（`length <= 24` 且不是 `'kimi_code_assistant'`），并新增一条 `nickname: '小K'` 时优先返回 `'小K'` 的断言。

- [ ] **Step 2: 运行测试确认失败**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-display.test.js`
  - Expected: FAIL（新导出函数不存在）。

- [ ] **Step 3: 实现类型、纯函数、`AgentAvatar` 与组件接线**
  - `api.ts`：`AgentSummary` 加 `nickname?: string; avatar?: string | null; display_name?: string; tools?: string[];`；导出 `AgentEffectivePreview` interface（字段与 Task 3 一致）；`AgentConfigDetail` 加 `nickname?: string; avatar?: string | null; display_name?: string; name?: string; tools?: string[]; effective?: AgentEffectivePreview;`；`api` 对象在 `upsertAgent` 下新增：
    ```ts
    updateAgentPersona: (agentId: string, body: Record<string, unknown>) =>
      apiJson<{ agent: AgentConfigDetail }>(`/api/agents/${encodeURIComponent(agentId)}/persona`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    ```
  - `domain-normalizers.ts` 按 Interfaces 修改（保持文件内除 `import type` 外无 import）。
  - 接线 `AgentChatTree`（`node.agent.avatar`、`<AgentAvatar avatar={node.agent.avatar} agentId={node.id} size="md" />`，删除本地 `agentIcon` 函数；CSS 中 `.tree-node-icon` 若原为纯文字宽度，给 `AgentAvatar` 外层套原 `<span class="tree-node-icon">` 或补 CSS 确保 flex 对齐）、`AgentChatHeader`（`icon` 变量删除，换成 `<AgentAvatar avatar={agent?.avatar} agentId={id} size="lg" />`）、`ConversationStage.tsx` 气泡 meta 行（`const sender = m.role === 'user' ? null : resolveBubbleSenderDisplay(m, agents);`：user 气泡保持原样，assistant 气泡在 `<strong>` 前渲染 `{sender && <AgentAvatar avatar={sender.avatar} agentId={sender.agentId ?? m.targetId} size="sm" />}` 并将 `<strong>` 文案改为 `{sender?.label}`）。检查 `ConversationStage.tsx` 内 `m.metadata` 的类型名（`domain-normalizers.ts` `ChatMessageItem` 类型）确保 TS 通过，必要时用局部 `metaObj`（组件中已存在 `metaObj` 变量）传参。
  - `CreateGroupModal.tsx`：初始 label 与 `addAgent` 的 `baseLabel` 改为：`agent.id === 'general-assistant' && !agent.nickname ? (zh ? '通用助手' : 'Assistant') : agent.id === 'ops-assistant' && !agent.nickname ? (zh ? '运维管家' : 'Ops') : agentDisplayName(agent)`；搜索 haystack 加 `${a.nickname ?? ''} ${a.display_name ?? ''}`。检查 `GroupMembersModal.tsx` 是否有同类 `agent.name || agent.id` 默认值，一并改为 `agentDisplayName(agent)`。

- [ ] **Step 4: 验证通过**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-display.test.js dist/tests/unit/daily-chat-domain.test.js dist/tests/unit/agent-chat-tree.test.js dist/tests/unit/team-chat-navigation-model.test.js && npm run typecheck:web`
  - Expected: 测试全 PASS，`typecheck:web` 无错误。

---

### Task 7: 前端表单模型（身份/tools/description/双 Tab payload 构造函数）

**Files:**
- Modify: `web/src/features/agents/agent-form-payload.ts`
- Modify: `web/src/features/agents/version-governance-model.ts`（`buildRegisterVersionPayload` `:44-130`）
- Modify: `web/src/features/agents/AgentVersionPanel.tsx`（仅当其构造 `buildFormValues` 类型报错或需透传 `tools_mode` 时最小修改）
- Test: `tests/unit/agent-persona-payload.test.ts`
- Modify: `scripts/run-tests.mjs`（`SECURITY_TEST_FILES` 加 `'unit/agent-persona-payload.test.js'`）

**Interfaces:**
- Consumes: Task 6 `api.ts` 中 `AgentConfigDetail.tools`、`nickname`、`avatar`。
- Produces（全部自包含在 `agent-form-payload.ts`，无运行时 import）：
  - `AgentFormSubmitValues` 新增必填字段：`nickname: string; avatar: string; tools: string[]; tools_mode: 'inherit' | 'custom';`
  - `agentDetailToFormValues(detail, mode)` 新默认值：
    - `nickname: detail.nickname ?? ''`
    - `avatar: detail.avatar ?? ''`
    - `tools: Array.isArray(detail.tools) ? [...detail.tools] : []`
    - `tools_mode: Array.isArray(detail.tools) ? 'custom' : 'inherit'`
  - `export function personaValuesToPatchBody(v: AgentFormSubmitValues): Record<string, unknown>`：
    - 本地校验：`v.mcp_tools_mode === 'custom'` 且过滤空 allow 后的 `mcpTools` 为空数组时 `throw new Error('自定义 MCP 模式下至少配置一个 Server；如需禁用全部请选择 none，如需跟随 Role 请选择 inherit')`（防 `[]` 误清空 MCP）。
    - 校验 `model_backend` 不涉及（不在 persona body 内）；返回对象：
      - `nickname: v.nickname.trim() || null`
      - `avatar: v.avatar.trim() || null`
      - `description: v.description.trim()`
      - `soul: v.soul.trim() ? v.soul.trim() : null`
      - `persona_overlay: v.persona_overlay.trim() ? v.persona_overlay.trim() : null`
      - `skills: Array.from(new Set(v.skills))`
      - `tools: v.tools_mode === 'inherit' ? null : Array.from(new Set(v.tools))`
      - `extra_tools: Array.isArray(v.extra_tools) ? [...v.extra_tools] : []`（当 `tools_mode === 'custom'` 时仍发 `extra_tools: []` 清掉旧叠加残留，避免 UI 与运行时不一致——后端 `resolveEffectiveAgentRuntime` 在 `tools !== undefined` 时本就忽略 `extra_tools`，发 `[]` 保持数据干净）
      - `mcp_tools`：`inherit` → `null`，`none` → `[]`，`custom` → 过滤空 `allow` 后的 `mcpTools`
      - `reasoning_style: v.reasoning_style || null`（`model_tier` 属于基础 Tab，仅由 `basicValuesToUpsertBody` 发送，persona body 不包含它）
      - `focus_bias: Array.from(new Set(v.focus_bias.map((s) => s.trim()).filter(Boolean)))`
  - `export function basicValuesToUpsertBody(v: AgentFormSubmitValues, isEdit: boolean): Record<string, unknown>`：
    - 复用现有 `formValuesToUpsertBody` 的基础校验（`model_backend`/`model_id` 成对、`max_turns` 1–40 整数，抛相同中文错误）。
    - **只**返回基础键：`role`、`enabled`、`chat_exposure`、`version: v.version.trim() || '1.0.0'`、`owner: v.owner.trim() || 'local'`、`compatibility`、`memory_namespace: v.memory_namespace.trim()`、`data_policy`、`permission_profile: v.permission_profile === 'inherit' ? null : v.permission_profile`、`max_turns`、`subagent_policy`、`delegation_enabled`、`allowed_workflows`；并包含 `allowed_subagents`（同原函数）、`preferred_worker`（有值传 string，isEdit 且为空传 `''` 由后端省略清除）、`network_scope`（`null` 清除同原逻辑）、`model_tier`（`v.model_tier || null`，仅属基础 Tab，persona body 不发它）、`model_backend`/`model_id`（成对提交或 isEdit 时 `null` 清除同原逻辑）。
    - **绝不包含**：`soul`、`persona_overlay`、`skills`、`mcp_tools`、`tools`、`extra_tools`、`description`、`nickname`、`avatar`、`focus_bias`、`reasoning_style`。
  - `formValuesToUpsertBody(v, isEdit)`（全量创建/兼容旧测试保留）：在原有返回 `body` 基础上追加 `nickname: v.nickname.trim() || null`、`avatar: v.avatar.trim() || null`；`tools` 为 `v.tools_mode === 'custom' ? Array.from(new Set(v.tools)) : (isEdit ? null : undefined)`（create 且 inherit 时不写 `tools` 键，edit 且 inherit 时写 `tools: null`）。原有全部键与校验逻辑保持不变（`subagent-policy-config.test.ts` 等旧测试继续通过）。
  - `version-governance-model.ts` `buildRegisterVersionPayload`：在 `if (skills.length > 0) body['skills'] = skills;` 附近加 `if (v.tools_mode === 'custom') body['tools'] = Array.from(new Set(v.tools));`（inherit 时省略 `tools` 键；**不要**写入 `nickname`/`avatar`，因为 release Schema 不含它们）。

- [ ] **Step 1: 写失败测试 `tests/unit/agent-persona-payload.test.ts`**
  - 用 `loadPureTsModule`（vm 单文件加载）加载 `web/src/features/agents/agent-form-payload.ts`。
  - 测试 1 `detail roundtrip preserves tools tri-state and identity`：`tools: []` → form `tools_mode === 'custom' && tools.length === 0`；无 `tools` → `tools_mode === 'inherit'`。
  - 测试 2 `basicValuesToUpsertBody never carries persona keys`：断言 `'soul' in body === false`、`'skills' in body === false`、`'mcp_tools' in body === false`、`'tools' in body === false`、`'description' in body === false`、`'nickname' in body === false`、`'focus_bias' in body === false`，且 `body.role`/`body.permission_profile` 正确。
  - 测试 3 `personaValuesToPatchBody sends null for clear and [] for explicit empty tools`：`tools_mode: 'inherit'` → `body.tools === null`；`tools_mode: 'custom'` 且 `tools: []` → `body.tools` 深等于 `[]`；空 `soul` → `body.soul === null`；`mcp_tools_mode: 'none'` → `body.mcp_tools` 为 `[]`；`'inherit'` → `null`；不含 `model_tier` 键。
  - 测试 4 `personaValuesToPatchBody rejects empty custom MCP`：`mcp_tools_mode: 'custom'`、`mcp_tools: []` → `assert.throws(..., /自定义 MCP/)`。
  - 测试 5 `formValuesToUpsertBody full body includes nickname/avatar and buildRegisterVersionPayload includes custom tools`：用多模块加载器加载 `version-governance-model.ts` 验证 `tools_mode: 'custom', tools: ['read']` 时注册体 `tools` 为 `['read']` 且无 `nickname`。

- [ ] **Step 2: 运行测试确认失败**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-payload.test.js`
  - Expected: FAIL（`personaValuesToPatchBody` 不存在 / `nickname` 为 undefined）。

- [ ] **Step 3: 实现 payload 函数与版本注册 payload**
  - 注意 `agentDetailToFormValues` 里 `data_policy` 默认逻辑保持原样；`extra_tools` 在 `agentDetailToFormValues` 保持从 `detail.extra_tools` 初始化（兼容尚未显式定制 `tools` 的旧助手，用户切到 `tools_mode: 'custom'` 时 UI 初始勾选集合应为 `[...role.tools 默认, ...v.extra_tools]`——该 UI 初始化逻辑放 Task 8 `PersonaConfigSection` 切换事件里处理，payload 函数只按 `tools` 数组发送）。

- [ ] **Step 4: 验证通过并跑旧表单模型测试**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-payload.test.js dist/tests/unit/subagent-policy-config.test.js dist/tests/unit/dashboard-v3-phase1-models.test.js dist/tests/unit/dashboard-v3-phase3-governance.test.js dist/tests/unit/agent-workbench-domain.test.js && npm run typecheck:web`
  - Expected: 全部 PASS（若 `dashboard-v3-phase3-governance.test.ts` 对 `AgentFormSubmitValues` 手造字面量因新增必填字段报 TS 编译错，在测试 helper 构造处补默认 `nickname: '', avatar: '', tools: [], tools_mode: 'inherit'` 或将这 4 个字段在 `AgentFormSubmitValues` 中保持必填并由测试 helper 统一补齐——优先补齐测试 fixture，保持生产类型严格）。

---

### Task 8: `AgentConfigForm` 三分区重构、子组件拆分与 3 个消费方接线

**Files:**
- Create: `web/src/features/agents/PersonaConfigSection.tsx`
- Create: `web/src/features/agents/BasicConfigSection.tsx`
- Modify: `web/src/features/agents/AgentConfigForm.tsx`（重构容器，控制在 ~260 行）
- Modify: `web/src/features/chat/QuickAgentModal.tsx`（`handleSubmit` `:74-88` 及 props）
- Modify: `web/src/features/agents/AssistantsPanel.tsx`（`handleSubmit`/`performSubmit` `:100-129` 及 `<AgentConfigForm>` 调用 `:230` 附近）
- Modify: `web/src/features/agents/SubagentsPanel.tsx`（`handleSubmit`/`performSubmit` `:85-112` 及 `<AgentConfigForm>` 调用 `:174` 附近）
- Modify: `web/src/styles/shell.css`（人设预览卡、工具分组勾选、头像选择网格样式）
- Modify: `tests/unit/dashboard-v3-phase3-governance.test.ts`（`:55`、`:87` 对 `AgentConfigForm.tsx` 的源码正则断言改为拼接读取 3 个文件）
- Test: `tests/unit/agent-persona-form-structure.test.ts`（源码结构与提交分派纯函数测试，进 `scripts/run-tests.mjs` 默认扫描即可，也加入 `SECURITY_TEST_FILES` 可选）

**Interfaces:**
- Consumes: Task 7 `basicValuesToUpsertBody`、`personaValuesToPatchBody`、`formValuesToUpsertBody`；Task 6 `api.updateAgentPersona`、`AgentAvatar`。
- Produces:
  - `AgentConfigForm` props 变更：
    - `onSubmit: (values: AgentFormSubmitValues, scope: 'basic' | 'persona' | 'all') => void`
    - 新增可选 `defaultTab?: 'persona' | 'basic'`（未传时 `mode === 'subagent' ? 'basic' : 'persona'`）。
    - 移除不再需要的 `onCatalogsChanged`？**保留** `onCatalogsChanged` 供 Skill/MCP 弹窗保存后刷新目录，签名不变。
  - 外层 Tab 值改为 `'persona' | 'basic' | 'versions'`（`data-agent-inner-tab` 值同步为 `"persona"`、`"basic"`、`"versions"`，文案依次为 `人设与能力`、`基础配置`、`版本治理`）。
  - 顶部工具栏（仅编辑且非新建显示）：右侧「记忆」按钮打开现有记忆弹窗（不再在表单内嵌整块 `MemoryPanel`，记忆命名空间输入移到基础 Tab）。
  - 底部保存栏逻辑（统一由 `AgentConfigForm` 渲染，子组件纯渲染字段不各自放保存按钮）：
    - `innerTab === 'versions'` 时隐藏底部主保存按钮（版本操作在 `AgentVersionPanel` 内完成）。
    - `!initialId`（新建）：主按钮文案「创建 Agent」，点击执行 `submitCurrent('all')`。
    - `initialId` 且 `innerTab === 'persona'`：主按钮文案「保存人设与能力」，点击 `submitCurrent('persona')`。
    - `initialId` 且 `innerTab === 'basic'`：主按钮文案「保存基础配置」，点击 `submitCurrent('basic')`。
    - `submitCurrent(scope)`：先跑 `buildCurrentFormValues()`（从 `v`、`mcpDraft`、`focusText` 合成完整 `AgentFormSubmitValues`），若 `scope === 'persona'` 先用 `personaValuesToPatchBody(next)` 做一次本地预检（捕获 `custom MCP 为空` 等本地错误并用页面内 `localError` 红字 banner 展示，不调用 `onSubmit`），`scope === 'basic'` 同理用 `basicValuesToUpsertBody(next, Boolean(initialId))` 预检模型对/max_turns；预检通过才调用 `onSubmit(next, scope)`。新建时把 `tools_mode: 'custom'` 下若用户选了 skills 但未配工具交给后端 strict 预检返回友好错误（通过 props `submitError?: string | null` 或父组件现有 error 展示；`AgentConfigForm` 在 `QuickAgentModal` 内错误由 Modal `error` 显示，工作台在 `formError` 显示——同时为 `AgentConfigForm` 增加可选 prop `externalError?: string | null` 可不必，保持现状即可，预检本地错误放 `localNotice` 旁边新增 `localError` 状态红字显示）。
  - `BasicConfigSection` props：`{ v: AgentFormSubmitValues; patch: (p: Partial<AgentFormSubmitValues>) => void; initialId?: string; initial?: Partial<AgentConfigDetail> | null; mode: 'assistant' | 'subagent'; sysOverlay: boolean; lockRole?: boolean; roleOptions: Array<{ id: string; description?: string; soulContent?: string }>; zh: boolean; subagentOptions: Array<{ id: string; description?: string }>; onLoadMemory: (ns: string) => void }`（若记忆改为弹窗则由父组件管，`onLoadMemory` 回调触发父组件打开 `MemoryPanel` 弹窗，基础 Tab 只放 `memory_namespace` 输入框与「查看记忆」按钮）。渲染内容从旧 `AgentConfigForm` 原样迁移：ID 只读输入（新建可填）、`chat_exposure`（非 `sysOverlay` 且 `!lockRole`）、绑定 Role、权限卡片（permission_profile + data_policy + enabled + network_scope）、`memory_namespace` 输入、assistant 委派 details（`delegation_enabled`/`subagent_policy`/白名单）、高级执行参数（`preferred_worker`、`model_backend`/`model_id`、`max_turns`、`model_tier`、`compatibility`、`allowed_workflows`）。**版本号与 owner 改为只读文本展示**（如 `版本 v1.0.0 · 归属 local（新版本请在「版本治理」注册）`），不再提供 `version` 可编辑 input 以免误导。模型绑定后端列表 `modelBackends` 移入 `BasicConfigSection` 内用 `useEffect` 自行加载（或从父组件 prop 传入，选后者减少请求：`modelBackends` 留在父组件传入 prop `modelBackends: BackendSummary[]`）。
  - `PersonaConfigSection` props：`{ v: AgentFormSubmitValues; patch: (p: Partial<AgentFormSubmitValues>) => void; mode: 'assistant' | 'subagent'; initial?: Partial<AgentConfigDetail> | null; currentRoleSoul: string; skills: SharedSkillSummary[]; mcpServers: McpServerSummary[]; roleBuiltinTools: string[]; mcpDraft: Array<{ server: string; allowText: string }>; setMcpDraft: (next: Array<{ server: string; allowText: string }>) => void; focusText: string; setFocusText: (s: string) => void; onOpenSkillEditor: (skillId?: string) => void; onOpenMcpEditor: (serverId?: string) => void; zh: boolean }`（`roleBuiltinTools` 由父组件计算：`roles.flatMap((g) => g.roles ?? []).find((r) => r.id === v.role)?.tools ?? []`——已确认 `RoleSummaryInGroup.tools?: string[]` 在 `api.ts:481` 存在）。
    - 本地 UI state：`skillQuery`、`mcpDiscovered`（`Record<serverId, string[]>`）、`avatarError`（头像输入校验提示）。
    - 区块顺序与交互：
      1. **身份卡预览**：`<AgentAvatar avatar={v.avatar || undefined} agentId={v.id || 'agent'} size="lg" />` + 显示名（`v.nickname.trim() || (v.id === 'general-assistant' ? '通用助手' : v.description.trim() || v.id || '未命名 Agent')`）+ `v.description` 简介；子 Agent 模式小标题注明用于子 Agent 列表与群成员展示。下方头像输入行（Emoji/预设/URL 一个输入框 + 12 个预设按钮网格一键填入 `preset:xxx` + 常用 Emoji 快捷按钮 `🦊 🐼 🦉 🤖 ✨ 🛡️ 🚀 📚`）+ `nickname` 输入（maxLength 32）+ `description` 输入（标签「职责简介（擅长做什么）」）。
      2. **Soul**：标签 `Soul 人格指令`，来源 chip（`v.soul.trim() ? '个人自定义（替代 Role SOUL）' : '继承 Role SOUL'`），按钮「从当前 Role SOUL 导入」（`patch({ soul: currentRoleSoul })`）、「清空恢复继承」（`patch({ soul: '' })`），textarea rows=7 maxLength=12000 + 字数。
      3. **语气与表达**：`persona_overlay`（标签「语气与表达补充（persona_overlay）」说明“在 Soul 之上补充口吻、风格与偏好，不会扩大权限”）、`reasoning_style`（select 四档 + 默认，移到这里）、`focus_bias`（`focusText` input 逗号分隔）。
      4. **个人技能 Skills**：搜索 input（`skillQuery` 过滤 `s.id` + `s.description`）、已选 chips、列表 checkbox（上限 12 逻辑保留），每行显示技能 `required_tools`（`SharedSkillSummary.required_tools?: string[]` 已确认存在于 `api.ts:513`），「新建/管理 Skill」按钮调 `onOpenSkillEditor()`。底部小字提示：“保存时会校验技能所需工具已包含在个人工具或 Role 工具中，不会自动扩权。”
      5. **个人工具 Tools**：
         - 模式 select：`tools_mode === 'inherit'`（「跟随 Role 默认工具集（推荐）」）/ `'custom'`（「自定义工具子集」）。从 inherit 切到 custom 时执行 `patch({ tools_mode: 'custom', tools: Array.from(new Set([...roleBuiltinTools, ...v.extra_tools])) })`——直接初始化为当前默认生效集（`roleBuiltinTools + v.extra_tools` 去重），让用户在现有基础上增删而不是面对空列表。
         - custom 模式下分组渲染 checkbox：角色基础工具（`roleBuiltinTools`）+ 工作区工具（`AGENT_WORKSPACE_EXTRA_TOOLS` 本地 10 项列表，其中写类 `write`/`edit`/`office_create_docx`/`office_create_xlsx`/`office_create_pptx` 当 `v.permission_profile === 'read_only'` 时置灰并标注「read_only 权限下不可用」）。勾选/取消直接更新 `v.tools`。
         - 固定提示：「跨节点远端执行时，工具挂载与写权限以目标节点的 Role / 沙箱策略为准。」
      6. **MCP 工具**：`mcp_tools_mode` 三态 select（文案精简为「继承 Role MCP」「自定义子集」「禁用全部 MCP」）；custom 模式每行 server 名称 + `allowText` 输入 + 「发现工具」按钮（点击调用已有的 `api.testMcpServer(serverId)`——已确认在 `api.ts:1794` 存在，返回体 `{ ok?: boolean; tools?: Array<string | { name?: string }> }`，把工具名列表展示为「填入全部」按钮拼进该行 `allowText`，同时保留手动输入与「Server配置」按钮）、添加 server 下拉、`local_only` 下外网 MCP 红字警告（逻辑从旧表单迁移）。超 Role MCP 白名单的后端错误由保存预检返回并显示。
      7. **生效预览**：若 `initial?.effective` 存在，用折叠 `<details>` 展示只读「上次保存的生效配置」摘要（Soul 来源、内置工具数与列表、MCP 数、`warnings` 黄色提示列表）；草稿实时变化由表单控件自身反映，不额外发明草稿预览 API。
  - 父组件 3 处 `onSubmit` 实现：
    - 新建辅助函数到 `agent-form-payload.ts`（纯函数，方便单测）：
      `export function buildAgentSaveRequest(values: AgentFormSubmitValues, scope: 'basic' | 'persona' | 'all', isEdit: boolean): { method: 'PUT' | 'PATCH'; body: Record<string, unknown> }` —— `scope === 'persona' && isEdit` → `{ method: 'PATCH', body: personaValuesToPatchBody(values) }`；`scope === 'basic' && isEdit` → `{ method: 'PUT', body: 附默认 memory_namespace 后的 basicValuesToUpsertBody(values, true) }`；其余（新建或 all）→ `{ method: 'PUT', body: formValuesToUpsertBody(values, isEdit) }`（新建若 `!body.memory_namespace` 补 `agent:<id>`；基础 PUT 若 `!values.memory_namespace.trim()` 补 `agent:${values.id}` 保持旧行为）。
    - `QuickAgentModal.tsx` `handleSubmit(values, scope)`：用 `buildAgentSaveRequest(values, scope, isEdit)`；`method === 'PATCH'` → `await api.updateAgentPersona(values.id, req.body)`，否则 `await api.upsertAgent(values.id, req.body)`；成功后 `onSaved` + `onClose` 逻辑不变；新建默认 `memory_namespace` 逻辑已由 helper 处理，删掉原手动 patch 重复行。
    - `AssistantsPanel.tsx` / `SubagentsPanel.tsx`：`handleSubmit(values, scope = 'all')` 只在 `scope !== 'persona'` 时检查 `chat_exposure` 切换确认弹窗；`performSubmit` 调 `buildAgentSaveRequest(values, scope, isEdit)` 分发 `api.updateAgentPersona` 或 `api.upsertAgent`（其中 `values.id` 编辑时后端忽略 URL 不一致风险——统一用 `const targetId = editing?.initialId ?? values.id;` 调接口更稳妥），成功提示语按 `scope` 区分（人设已保存 / 基础配置已保存），其余 `onRefresh`、关闭编辑逻辑不变。
  - `dashboard-v3-phase3-governance.test.ts` 源码断言更新：定义 `const agentForm = ['AgentConfigForm.tsx', 'BasicConfigSection.tsx', 'PersonaConfigSection.tsx'].map(f => fs.readFileSync(path.join(root, 'web/src/features/agents', f), 'utf8')).join('\n');` 后原有针对字段存在性的断言照常跑；检查其中若断言外层 tab 文案 `'基本配置'` 则更新为新文案 `'基础配置'`（先读该测试 55、87 行上下文按实际断言调整）。

- [ ] **Step 1: 写失败测试 `tests/unit/agent-persona-form-structure.test.ts` 并更新旧源码断言**
  - 测试 1：用 vm 加载 `agent-form-payload.ts`，断言 `buildAgentSaveRequest(vals, 'persona', true)` 返回 `method: 'PATCH'` 且 `body` 无 `role` 无 `model_backend`；`('basic', true)` 返回 `method: 'PUT'` 且 body 无 `soul` 无 `skills` 且含 `role`；`('all', false)` 返回 `method: 'PUT'` 且同时含 `role` 和 `skills`。
  - 测试 2（源码结构断言）：
    - `PersonaConfigSection.tsx` 含 `nickname`、`avatar`、`soul`、`persona_overlay`、`skills`、`tools_mode`、`mcp_tools_mode` 字段控件与 `AgentAvatar` 引用，且**不含** `permission_profile` 或 `model_backend`。
    - `BasicConfigSection.tsx` 含 `permission_profile`、`data_policy`、`model_backend` 控件，且**不含** `persona_overlay` 或 `v.soul` 的 textarea。
    - `AgentConfigForm.tsx` 含 `'persona' | 'basic' | 'versions'` tab 类型、`data-agent-inner-tab="persona"`、底部保存按 scope 分发；保留 `data-permission-profile`、`data-field="model-backend"`、`data-field="mcp-tools-mode"`、`data-subagent-policy`、`data-extra-tool`（若 `data-extra-tool` 在 Persona 自定义工具区保留同名属性则旧测试全兼容）等现有测试依赖的 DOM 标记。
  - 同步更新 `dashboard-v3-phase3-governance.test.ts` 的 `agentForm` 读取为 3 文件拼接（先 Read 该文件 50-95 行确认具体正则再精准调整）。

- [ ] **Step 2: 运行测试确认失败**
  - Run: `npx tsc -p tsconfig.json && node --test dist/tests/unit/agent-persona-form-structure.test.js`
  - Expected: FAIL（`buildAgentSaveRequest` 未导出、新 section 文件不存在）。

- [ ] **Step 3: 实现两个 Section、重构容器并接线 3 个消费方**
  - 父组件计算 `roleBuiltinTools` 传给 `PersonaConfigSection`；确认 `mcp_tools_mode` 的 select 保留 `data-field="mcp-tools-mode"` 属性供既有源码断言匹配。
  - 迁移旧 `AgentConfigForm.tsx` JSX 到两个新组件时保持原有 class 名（`field-group`、`field-label`、`field-input`、`skill-pick-list`、`mcp-binding-row` 等）与 data 属性，保证既有 UI 样式和测试钩子不破。
  - 注意 `data-permission-profile-card` 与 `data-extra-tool` 在 `dashboard-v3-phase3-governance.test.ts` 中的具体断言以源码拼接结果验证。

- [ ] **Step 4: 全量类型检查、相关测试与构建验证**
  - Run: `npm run typecheck && npm run build && node --test dist/tests/unit/agent-persona-*.test.js dist/tests/unit/agent-display.test.js dist/tests/unit/dashboard-v3-phase3-governance.test.js dist/tests/unit/modal-dialog-forms.test.js dist/tests/unit/agent-overlay-and-hierarchy.test.js dist/tests/unit/agent-hierarchy-routes.test.js dist/tests/unit/daily-chat-domain.test.js dist/tests/unit/agent-chat-tree.test.js`
  - Expected: typecheck 0 error，build 成功，全部测试 PASS。

---

### Task 9: 文档同步、全量测试门禁与实机重启验收

**Files:**
- Modify: `docs/dev/agent-runtime-and-registry.md`（在 §2.1 后新增小节说明昵称/头像 overlay 隔离、`tools` 三态与 strict 保存上限、远端 Soul 注入）
- Modify: `docs/user/dashboard-guide.zh-CN.md` 与 `docs/user/dashboard-guide.md`（补充会话树按 Agent 组织、配置弹窗「人设与能力 / 基础配置 / 版本治理」三 Tab 说明，中英文各自语言）
- Modify: `scripts/run-tests.mjs`（核对本计划新增的所有测试文件都已进入 `dist/tests/unit/` 自动发现，安全相关文件已在 `SECURITY_TEST_FILES` 且不重复）

- [ ] **Step 1: 更新三份文档**
  - 在 `agent-runtime-and-registry.md` 写清：
    - 展示身份（`nickname`/`avatar`）存 `agent-overlays.yaml`，不进 SemVer release、不影响 `has_local_override`；`name`/`display_name` 在 `AgentRegistryEntry` 输出。
    - `AgentDefinition.tools` 三态（缺省继承、`[]` 显式清空、非空显式集合且忽略 `extra_tools`）；`strictCapabilityCeiling` 运行时默认 `false` 保持 legacy，保存预检为 `true`（未改动的历史超上限 `mcp_tools`/`skills` 走 `relaxedFields` 不阻塞）；`PATCH /api/agents/:id/persona` 契约。
    - 远端执行仍由目标节点本地 Role 决定工具与沙箱，Hub 会下发自定义 Soul 文本块。

- [ ] **Step 2: 跑全量构建、安全门禁与全量测试**
  - Run: `npm run typecheck && npm test && npm run test:security`
  - Expected: `npm test` 与 `test:security` 均 0 fail（若环境存在与本次无关的既有失败，先用 `git stash` 前后对比法确认并单独记录，不在本任务顺手改无关代码；非既有失败必须修到全绿）。

- [ ] **Step 3: 重启本机服务并做端到端 API 冒烟**
  - Run（与当前机器部署方式一致）：
    1. `launchctl kickstart -k gui/$(id -u)/com.kestreldock.serve`
    2. 重启 `kdk web`：找到旧 PID（`pgrep -f "kdk web"`）kill，然后从仓库根目录 `nohup /opt/homebrew/bin/node /opt/homebrew/bin/kdk web > /tmp/kestreldock-web.log 2>&1 < /dev/null &`
    3. 等 3 秒后执行冒烟：
       - `curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8787/` → `200`
       - 用临时昵称给测试助手或新建临时 Agent 发 PATCH（注意不要改用户现有的 `kimi_code_assistant` 昵称）：
         创建一个 `persona_smoke_<suffix>` 助手 → `PATCH /api/agents/persona_smoke_<suffix>/persona` 传 `{"nickname":"冒烟小K","avatar":"preset:fox","soul":"你是冒烟测试助手"}` → 检查 `GET /api/agents` 中该项 `display_name === '冒烟小K'`、`avatar === 'preset:fox'`、`nickname === '冒烟小K'`，且 `~/.kestreldock/agents.yaml` 中该 Agent release 未被身份更新改写（改完昵称再查一次确认）。
         再 PATCH 一个超 Role 上限的 `tools: ["not_a_real_tool"]` → HTTP 400 且昵称仍为「冒烟小K」。
         完成后 `DELETE /api/agents/persona_smoke_<suffix>` 清理测试 Agent（并检查无残留 tombstone 或清理对应临时配置）。
  - 向用户汇报时附上实测状态码与昵称回读结果，并提醒刷新浏览器页面（Cmd+Shift+R 硬刷新）加载新版前端资源。
