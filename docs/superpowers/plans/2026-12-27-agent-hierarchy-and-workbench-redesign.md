# Agent Two-Layer Hierarchy & Workbench Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Split Dashboard 智能体与团队 into an upper layer of independently configurable General/Custom assistants (Soul, Skills, MCP, Memory, subagent delegation) and an internal layer of Role blueprints + 1:N Subagent instances (full CRUD, user-inaccessible for direct chat), with working autonomous subagent delegation in daily chat.

**Architecture:** Keep unified `AgentRegistry` keyed by `chat_exposure` (`assistant` vs `subagent`). Extend `AgentDefinitionSchema` with `soul`, `data_policy`, `delegation_enabled`, `allowed_subagents`; persist system-entry overrides and tombstones in `agent-overlays.yaml` (`~/.kestreldock/`) and Role/Group tombstones in `roles/overrides.yaml` (`deleted: true`). Centralize runtime Soul/MCP/Skill/tool synthesis in `agent-effective-config.ts` used by both registry validation and `task-execution-engine.ts`. Wire daily-chat `allowRuntimeDelegation` through `AgentTeamService` → engine `delegate_subtask` hook with unified Pro/Core budget checks and `generic_agent` fallback from `pi_worker`.

**Tech Stack:** TypeScript (Node 22+, ESM, zod, yaml), Node built-in test runner, Preact + Vite (`web/`), SQLite `StateStore`.

**Spec:** `docs/superpowers/specs/2026-12-27-agent-hierarchy-and-workbench-redesign-design.md`

## Global Constraints

- No `git push` and no GitHub release without explicit user instruction. Leave `outputs/` untracked and untouched; do not touch unrelated worktrees.
- Commit per task on the working feature branch (commit is part of each task's step list). Pre-commit hook runs `typecheck` + `build`, so staged changes must compile cleanly at every commit.
- `general-assistant` ID fixed, `chat_exposure` forced `'assistant'`, never tombstoneable/deletable (`general-assistant` `DELETE` → HTTP 409 `builtin_general_assistant_protected`); configurable via overlay and resettable via restore-default.
- Subagent direct user chat stays forbidden: `AgentTeamService.sendChatMessage` throws `PolicyViolationError('agent_is_subagent_only')` before `appendChatMessage`; HTTP `POST /api/agent-chat/send` returns 403 with `error.code === 'agent_is_subagent_only'`. UI Subagent cards never render a chat action; daily chat selector uses `isDailyChatAgent` only.
- Custom local Agent/Subagent IDs must match `^[a-z][a-z0-9_-]{0,47}$` (never `builtin:` or `role:` prefixes). System entries (`general-assistant`, `builtin:*`, `role:*`) are edited via overlays, never written as local `agents.yaml` releases.
- Independent Soul/Skill/MCP configuration never loosens `sandbox_profile` write protection, `permission_tier`, or `data_policy` (`local_only` effective policy rejects `allow_egress` MCP servers via `McpClientPool.assertRoleBindingsAllowed` and rejects `network_scope: 'any'`). Only enabled Subagents (`chat_exposure === 'subagent'`) can be delegated to in daily chat; never another `assistant`.
- Delegation budgets identical on Pro and Core: `depth ≤ 2` (parent `runId` chain), total children per parent run `≤ 6` (`stateStore.listChildTasks(runId).length`), `maxConcurrentChildren: 4`, per-run `delegate_subtask` tool calls `≤ 6` (existing `MAX_DELEGATIONS_PER_RUN`).
- Any user-facing change persisted to `agents.yaml`, `agent-overlays.yaml`, or `roles/overrides.yaml` MUST survive a fresh `reload()` / `RoleRegistry.load()` without throwing. Invalid stored overlay entries are skipped via `safeParse` with a warning rather than crashing startup; route writes validate strictly and reject 400 before persisting.
- Existing working features must not regress: Teams/Arena, Schedules, BUG-029–BUG-036 fixes (`teamId`/`coordinationMode` normalizers, disabled-agent filtering, schedule status info), `GET /api/agents/quality` routing (must not be swallowed by `GET /api/agents/:id`).
- Test runner convention: `npm run build` compiles `tests/` into `dist/tests/`; run individual suites with `node --test dist/tests/unit/<name>.test.js`. Every new test file must be added to `SECURITY_TEST_FILES` in `scripts/run-tests.mjs` in its owning task.

## Review Focus

1. **Persisted config reload drift** (save allows an independent MCP/Skill or tombstone, then restart `reload()` throws or resurrects item) → Task 1 tests construct a second `AgentRegistry` on the same temp files and assert identical entries/tombstones; Task 3 tests call `roleManager.loadRegistry()` fresh after tombstone.
2. **Delegation bypass via `role` parameter or non-subagent target** (caller passes `role: 'coding/scout'` instead of `agent_id` when `builtin:coding/scout` is tombstoned, or passes `targetAgentId: 'general-assistant'`) → Task 5 tests cover tombstoned `role` shortcut, assistant target rejection, and out-of-whitelist rejection with zero child dispatches.
3. **Non-Pro deployment regression** (`modules.autonomousAgents` false → `executionFabric` undefined → old code threw `pro_feature_required` or had no `taskContract`) → Task 5 unit test builds delegation hook with `executionFabric` absent and verifies child dispatch via `dispatchChildTaskFn` with `parentRunId` and depth/budget caps.
4. **`local_only` data-policy escape via custom MCP or child delegation** (assistant binds `allow_egress` MCP while `data_policy: 'local_only'`, or `local_only` parent delegates to `cloud_allowed` child) → Task 1 tests cover save-time MCP rejection via injected `validateMcpBindings`; Task 5 tests cover child data-policy denial and candidate-list filtering.
5. **UI cross-target thread mixing and route shadowing** (viewing deleted/subagent thread and sending, or `/api/agents/quality` hitting new `GET /api/agents/:id`) → Task 2 test asserts `GET /api/agents/quality` still returns quality report; Task 7 pure tests + Computer Use verify thread isolation and selector contents.

---

## File Structure

Backend:
- `dispatcher/core/agent-effective-config.ts` (new): pure effective delegation/MCP/skill/soul/tool config & validation helpers.
- `dispatcher/core/agent-registry.ts` (modify): new schema fields, `AgentRegistryRuntime` hooks, overlay store + tombstones, merged `reload()`, `upsertAgentOverlay`, `resetAgentOverride`, `getEffectiveAgentDefinition`, updated `upsertAgent`/`deleteAgent`/`registerAgent`/`validateCatalog`.
- `dispatcher/core/registry.ts` (modify): `RoleRegistry.resolveSkillsIndependent`, `OverridesFileSchema` union + `readNormalizedOverrides` helper, Layer 3 tombstone filtering.
- `dispatcher/core/agent-operations-service.ts` path is `dispatcher/core/dispatcher/agent-operations-service.ts` (modify): catalog view fields, `getAgentConfigView`, `tombstonedAgentIds`, pass-through methods.
- `dispatcher/core/dispatcher.ts` (modify): `AgentRegistry` runtime hook injection, facades (`getAgentConfig`, `restoreAgentDefault`), engine `dispatchChildTaskFn` dep, `resolveAgentTarget` delegation fields.
- `dispatcher/web/routes/agents.ts` (modify): `GET /api/agents/:id`, extended `PUT`/`DELETE`/`POST`, `POST /api/agents/:id/restore-default`, catalog `tombstoned_agent_ids`.
- `dispatcher/core/role-manager.ts` (modify): `allow_nested_subagents`, `OverridesData` object/boolean support, tombstone delete + restore methods for Roles/Groups, coded errors.
- `dispatcher/web/routes/roles-workers.ts` (modify): `allow_nested_subagents` + `tombstoned_role_ids`/`tombstoned_group_ids` in `GET /api/groups`, Role/Group restore routes, role-in-use guard, Skills PUT/DELETE.
- `dispatcher/core/user-skill-store.ts` (new): filesystem-safe `upsertUserSkill` and `deleteUserSkill` functions.
- `dispatcher/core/types.ts` (modify): `DelegationRuntimeHook` candidate metadata types on execution context (optional `delegationCandidates`, `delegationSubagentsOnly`).
- `dispatcher/core/dispatcher/task-execution-engine.ts` (modify): `DispatchRuntimeOptions` + `dispatchChildTaskFn` dep, unified delegation closure & Core fallback, `resolveEffectiveAgentRuntime` usage at 3 call sites, adapter ctx candidate fields.
- `dispatcher/core/agent-team-service.ts` (modify): `resolveAgentTarget`/`dispatchTask`/`dispatchAndAwaitMember` types, chat delegation opt-in, `child_runs` in `sendChatMessage` result.
- `dispatcher/adapters/generic-agent.ts` (modify): `subagents_only` tool schema/description, whitelist local check before delegating.
- `dispatcher/adapters/pi-worker.ts` (modify): fall back to `fallbackAdapter` when `ctx.delegation` is set.

Frontend:
- `web/src/lib/api.ts`, `web/src/lib/domain-normalizers.ts`, `web/src/features/agents/agent-lifecycle.ts` (modify).
- New under `web/src/features/agents/`:
  - `AgentConfigForm.tsx` (shared form + `SoulEditor` section inline)
  - `SkillEditorModal.tsx` (create/edit user Skill + list/manage user skills delete)
  - `McpServerFormModal.tsx` (create/edit/test/delete global MCP server)
  - `MemoryPanel.tsx` (extracted memory entries CRUD)
  - `AssistantsPanel.tsx`, `SubagentsPanel.tsx`, `RolesPanel.tsx`
  - `TeamsPanel.tsx`, `SchedulesPanel.tsx` (extracted verbatim logic from `AgentsWorkbench.tsx`)
- `web/src/features/agents/AgentsWorkbench.tsx` (rewritten thin 5-tab shell + shared refresh callback; manage per-panel local form state inside panels so extracting Teams/Schedules is clean — App only passes the existing `AgentsWorkbenchProps` plus optional initial subtab if needed; keep `AgentsWorkbenchProps` signature backward compatible so `App.tsx` `<AgentsWorkbench .../>` call site keeps working without new required props).
- `web/src/App.tsx`, `web/src/components/ConversationStage.tsx`, `web/src/features/chat/OmniComposer.tsx`, `web/src/styles/shell.css` (modify).

Tests:
- `tests/unit/agent-overlay-and-hierarchy.test.ts` (Task 1)
- `tests/unit/agent-hierarchy-routes.test.ts` (Task 2)
- `tests/unit/role-blueprint-crud-and-tombstone.test.ts` (Task 3)
- `tests/unit/skills-crud-api.test.ts` (Task 4)
- `tests/unit/assistant-subagent-delegation.test.ts` (Task 5)
- `tests/unit/agent-workbench-domain.test.ts` (Tasks 6–7)
- Modify `tests/unit/agent-registry.test.ts` (role/agent count expectations if affected), `tests/unit/dashboard-v3-agent-lifecycle.test.ts` (built-in policy now editable/deletable via overlay), and any existing tests found by grep that assert removed error strings.

---

### Task 1: Agent Fields, Effective Config Helper & Registry Overlay Store

**Files:**
- Create: `dispatcher/core/agent-effective-config.ts`
- Modify: `dispatcher/core/agent-registry.ts` (schema `:94-123`, `AgentRegistryRuntime` `:271`, `AgentRegistry` constructor/reload `:291-505`, `validateCatalog`/`readLocalCatalogs` `:305-373`, `registerAgent` `:607`, `upsertAgent` `:643-767`, `deleteAgent` `:768+`)
- Modify: `dispatcher/core/registry.ts` (`RoleRegistry.resolveSkillsForRole` `:685-746` — add sibling method)
- Test: `tests/unit/agent-overlay-and-hierarchy.test.ts` (create)
- Modify: `scripts/run-tests.mjs` (add `tests/unit/agent-overlay-and-hierarchy.test.ts` to `SECURITY_TEST_FILES`, sorted like neighbors)

**Interfaces:**
- Produces:
  - `AgentDefinitionSchema` adds optional `soul` (`z.string().trim().min(1).max(12000)`), `delegation_enabled` (`z.boolean()`), `allowed_subagents` (`z.array(z.string().trim().min(1).max(128)).max(64)`), `data_policy` (`z.enum(['local_only', 'cloud_allowed'])`). `AgentReleaseSchema` inherits them automatically (`.extend`).
  - `AgentRegistryEntry` gains optional `soul`, `delegation_enabled`, `allowed_subagents`, `data_policy`, `has_local_override?: boolean` (always set boolean on entries built by `buildEntry` — add `has_local_override` param to `buildEntry` metadata defaulting `false`).
  - `isSystemOverlayAgentId(id: string): boolean` → `true` iff `id === 'general-assistant'` or `id.startsWith('builtin:')` or `id.startsWith('role:')`.
  - `getEffectiveDelegationConfig(agent: { chat_exposure?: 'assistant'|'subagent'; delegation_enabled?: boolean; allowed_subagents?: string[] }): { enabled: boolean; allowedSubagents?: string[] }` — explicit `delegation_enabled` wins; default `chat_exposure === 'assistant'`; `allowedSubagents` omitted (`undefined`) when `allowed_subagents` not array, else copy of array (preserving `[]`).
  - `resolveEffectiveAgentRuntime(args: { role: RoleDefinition; agent: Pick<AgentDefinition, 'soul'|'mcp_tools'|'skills'|'persona_overlay'|'reasoning_style'|'model_tier'|'focus_bias'|'memory_namespace'|'data_policy'|'network_scope'>; chatExposure: 'assistant'|'subagent'; independent: boolean; subjectId: string; roleRegistry: RoleRegistry; validateMcpBindings?: (subjectId: string, dataPolicy: 'local_only'|'cloud_allowed', bindings: RoleMcpToolBinding[]) => void }): { soulContent: string; dataPolicy: 'local_only'|'cloud_allowed'; networkScope?: 'local_only'|'any'; mcpTools: RoleMcpToolBinding[]; skills: RoleSkillContent[]; tools: string[]; prePipeline: RoleDefinition['pre_pipeline']; resultSchema: string | undefined }`
    - Rules: `dataPolicy = agent.data_policy ?? role.data_policy`; `networkScope` must not be `'any'` when `dataPolicy === 'local_only'` (throw Error mentioning `data_policy`); `mcpTools = agent.mcp_tools !== undefined ? agent.mcp_tools : role.mcp_tools` when `independent`, else `narrowRoleMcpTools(role.mcp_tools, agent.mcp_tools, ...)`; if `validateMcpBindings` present call it with `(agent.id or role.id)` — pass `subjectId` string explicitly in args (`subjectId: string`). `skills` = `independent ? roleRegistry.resolveSkillsIndependent(role.tools, agent.skills ?? [])` else `resolveSkillsForRole(role, agent.skills ?? [])`; `tools` = `independent ? unique([...role.tools, ...grantedTools]) : role.tools`; `prePipeline = chatExposure === 'assistant' && independent ? [] : role.pre_pipeline`; `resultSchema = chatExposure === 'assistant' && independent ? undefined : role.result_schema`; `soulContent = agent.soul?.trim() ? agent.soul.trim() : role.soulContent`.
  - `RoleRegistry.resolveSkillsIndependent(baseTools: readonly string[], skillIds: readonly string[]): { skills: RoleSkillContent[]; grantedTools: string[] }` — starts from `this.skillContents` (role skills), appends each canonical skill from `skillsCatalog` validated by `parseSkillMarkdown` (same as `resolveSkillsForRole` budget check `MAX_ROLE_SKILLS_TOTAL_BYTES`, no `required_tools ⊆ baseTools` rejection), returns `grantedTools = unique([...baseTools, ...allSelectedSkillRequiredTools])`. Deduplicate `skills` by `id` (note: `RoleSkillContent` uses `id` for shared skills and `path` for role skills — mirror `resolveSkillsForRole` `seenIds` set logic, never duplicate same skill ID).
  - `AgentRegistryRuntime` adds `overlaysPath?: string` (default `path.join(path.dirname(configPath), 'agent-overlays.yaml')`) and `validateMcpBindings?: (subjectId: string, dataPolicy: 'local_only'|'cloud_allowed', bindings: RoleMcpToolBinding[]) => void`. Because class stores `Required<AgentRegistryRuntime>`, instead store `private readonly validateMcpBindings?: ...` and `private readonly overlaysPath: string` separately (do NOT put non-default function into `Required<>` without placeholder; widening runtime field type to `{ platform: NodeJS.Platform; architecture: string; overlaysPath: string; validateMcpBindings?: ... }` is cleanest).
  - Overlay file schema (`version: 1`, `overlays: Record<string, { hidden?: boolean } & partialEditableFields>`). `upsertAgentOverlay(id, patch)` validates strict via zod (allowed keys: `hidden`, `enabled`, `description`, `preferred_worker`, `network_scope`, `mcp_tools`, `skills`, `persona_overlay`, `soul`, `reasoning_style`, `model_tier`, `focus_bias`, `memory_namespace`, `allowed_workflows`, `delegation_enabled`, `allowed_subagents`, `data_policy`). Strip/reject `id`, `role`, `chat_exposure`, `owner`, `version`, `compatibility`. `patch` merge semantics: keys present with `null` or (`soul`/`persona_overlay`/`memory_namespace` empty string) delete that field from stored overlay; other keys overwrite. Force `hidden: false` for `general-assistant` and throw coded error `builtin_general_assistant_protected` if `patch.hidden === true`.
  - `deleteAgent(id)` return type `{ deleted: boolean; id: string; tombstoned?: boolean }`: `general-assistant` throws Error with `(err as NodeJS.ErrnoException & { code?: string }).code = 'builtin_general_assistant_protected'`; `builtin:*`/`role:*` writes `hidden: true` overlay and returns `{ deleted: true, id, tombstoned: true }` (even if ID not currently in `entries` — restoring is separate; deleting an unknown non-tombstoned `builtin:` ID still writes tombstone? Only allow if `this.entries.has(id)` OR already tombstoned (`return { deleted: false, id }` if never existed and not tombstoned) — **pin**: if `id` neither in `entries` nor in `tombstonedIds` for a system ID → `{ deleted: false, id }`; if tombstoned already → `{ deleted: true, id, tombstoned: true }`).
  - `upsertAgent` handles `isSystemOverlayAgentId(input.id)` FIRST by delegating to `upsertAgentOverlay` (so callers of `dispatcher.upsertAgent` on `builtin:` work). For local IDs: reject empty `input.role` when no existing (`role: input.role || activeExisting?.role`), support clearing optional fields via `null` or `''` where route sends them (`soul`, `persona_overlay`, `memory_namespace`, `mcp_tools`, `skills` — when `skills !== undefined` pass `skills` even if `[]`, and omit `skills` key from release object when empty array so `buildEntry`/`effective` treats as none), and apply `validateAgentDefinitionConfig` rules via `resolveEffectiveAgentRuntime` (pass `independent: true` for all `local_registry` definitions — both assistant and subagent local Agents use independent validation) before persisting to `catalogs`.
  - `validateCatalog` (`readLocalCatalogs` validation loop ~line 356): replace `narrowRoleMcpTools` check with `resolveEffectiveAgentRuntime` (`independent: true`, `chatExposure: release.chat_exposure ?? 'assistant'`, `roleRegistry: this.roleRegistry`, `validateMcpBindings: this.validateMcpBindings` — wrap MCP hook call safely so bare test registries without hook skip pool checks). This guarantees `reload()` never rejects a locally saved independent config.
  - `getEffectiveAgentDefinition(id: string): { definition: AgentDefinition; source: AgentRegistryEntry['source']; has_local_override: boolean } | null` — returns merged effective definition (with `soul` when set, `chat_exposure` effective, `enabled` etc.) for non-tombstoned entries; `definition.role` for `general-assistant` is its current fallback role; for local returns active release definition. Also `getTombstonedAgentIds(): string[]` sorted.
  - `reload(roleRegistry = this.roleRegistry)` (existing signature `public reload(roleRegistry: RoleRegistry = this.roleRegistry)` — keep): set `this.roleRegistry = roleRegistry` if method already does (check line 446 — preserve its behavior), reset `tombstonedIds`, build implicit role entries applying non-hidden overlays via `buildEntry(mergedDef, source, { ..., hasLocalOverride })`, add `general-assistant` (role fallback: `general/researcher` if enabled & present → else first enabled role in `general` sorted by id → else first enabled role overall) merged with its overlay, then `readLocalCatalogs()` (skip local IDs colliding with system IDs — existing behavior), set `this.entries`.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/agent-overlay-and-hierarchy.test.ts` with a helper creating isolated `RoleRegistry.load(PROJECT_ROOT, base.paths.rolesRegistry, { userRolesDir: tmpRoles })` and `AgentRegistry(roles, path.join(tmp, 'agents.yaml'), { overlaysPath: path.join(tmp, 'agent-overlays.yaml'), validateMcpBindings })` where `validateMcpBindings` simulates pool rule: throw if binding server `'ctx7'` and `dataPolicy === 'local_only'`, and throw if server not in `['ctx7', 'local-rag']`. Tests:
1. `custom subagent and assistant defaults`: `upsertAgent({ id: 'audit_sub', role: 'coding/scout', chat_exposure: 'subagent', description: '审计子 Agent' })` → `getAgent('audit_sub')?.chat_exposure === 'subagent'`, `getEffectiveDelegationConfig(...)` → `{ enabled: false }`; custom assistant `helper_a` defaults `delegation_enabled` effective `true`. Local subagent can bind `mcp_tools: [{ server: 'ctx7', allow: ['*'] }]` with `data_policy: 'cloud_allowed'` even though `coding/scout` role `mcp_tools` is empty/different (proves `narrowRoleMcpTools` not applied).
2. `data_policy local_only blocks allow_egress MCP on save and survives roundtrip`: `assert.throws(() => registry.upsertAgent({ id: 'mcp_local', role: 'general/researcher', chat_exposure: 'assistant', mcp_tools: [{ server: 'ctx7', allow: ['*'] }], data_policy: 'local_only' }))`; with `data_policy: 'cloud_allowed'` save succeeds; `new AgentRegistry(freshRoles, samePath, sameRuntime)` reloads `mcp_local` without throwing and keeps `mcp_tools[0].server === 'ctx7'`. Also `data_policy: 'local_only'` with `network_scope: 'any'` throws.
3. `builtin overlay edit, persistence and tombstone delete/restore`:
   - `registry.upsertAgent({ id: 'builtin:coding/scout', description: '侦察改', soul: '你是定制侦察兵', chat_exposure: 'assistant' })` → entry description `'侦察改'`, `chat_exposure` stays `'subagent'`, `has_local_override === true`; `registry.getEffectiveAgentDefinition('builtin:coding/scout')?.definition.soul === '你是定制侦察兵'`.
   - Construct `registry2 = new AgentRegistry(...same paths...)` → entry still has `description === '侦察改'` (survives restart).
   - `registry.deleteAgent('builtin:coding/scout')` → `{ deleted: true, tombstoned: true }`, `getAgent('builtin:coding/scout')` undefined, `listAgents()` excludes it, `getTombstonedAgentIds()` includes `'builtin:coding/scout'`.
   - `registry2 = new AgentRegistry(...)` → still tombstoned (`getAgent` undefined, `tombstonedIds` contains it). Then `registry.resetAgentOverride('builtin:coding/scout')` → `getAgent('builtin:coding/scout')` restored with original `description` (`has_local_override === false`), `tombstonedIds` empty.
   - Non-existent `deleteAgent('builtin:no/such')` → `{ deleted: false }` and does NOT create tombstone.
4. `general-assistant editable and protected`: `upsertAgent({ id: 'general-assistant', soul: '总是用三字回复', mcp_tools: [{ server: 'local-rag', allow: ['*'] }] })` → `getAgent('general-assistant')` has `soul`/`chat_exposure === 'assistant'`; `assert.throws(() => registry.deleteAgent('general-assistant'), (e) => e.code === 'builtin_general_assistant_protected')`; `resetAgentOverride('general-assistant')` → `soul` undefined again. Also clear soul via `upsertAgent({ id: 'general-assistant', soul: '' })` → `getEffectiveAgentDefinition` soul undefined while Role `soulContent` unchanged.
5. `resolveSkillsIndependent and resolveEffectiveAgentRuntime`: pick a real skill ID from `roles.listSkills()[0].id` whose `required_tools` are outside `general/researcher` tools (or call `resolveSkillsIndependent(['read'], [skillId])` and assert returned `grantedTools` is superset of `role.tools` ∪ skill `required_tools`, and `skills` includes that skill ID). `resolveEffectiveAgentRuntime` for `general/researcher` with `independent: true, chatExposure: 'assistant'` returns `prePipeline: []`, `resultSchema: undefined`, `soulContent` equal custom `soul`; for `independent: false` keeps `role.pre_pipeline`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test dist/tests/unit/agent-overlay-and-hierarchy.test.js`
Expected: FAIL (schema strict rejects `soul`/`data_policy`, `upsertAgent` rejects `builtin:`, `resolveSkillsIndependent` not a function).

- [ ] **Step 3: Implement helper, schema fields, overlay store and validation unification**

Implement `agent-effective-config.ts` pure functions (import `narrowRoleMcpTools`, types from `./agent-registry.js` — beware circular runtime import: `agent-registry.ts` imports helper from `agent-effective-config.ts`, so `agent-effective-config.ts` must import `narrowRoleMcpTools` only if `narrowRoleMcpTools` lives in a module that does NOT import helper; **avoid circular import**: move or keep `narrowRoleMcpTools` in `agent-registry.ts` and pass `narrowMcp?: (roleMcp, agentMcp, label) => RoleMcpToolBinding[]` OR import `narrowRoleMcpTools` lazily — cleanest: keep `narrowRoleMcpTools` exported from `agent-registry.ts` and in `agent-effective-config.ts` implement narrow locally (15-line pure subset filter) or pass `narrowRoleMcp` function in `resolveEffectiveAgentRuntime` args so zero import cycle exists). Choose: export pure `narrowRoleMcpTools` unchanged from `agent-registry.ts` (re-export if needed) and have `agent-effective-config.ts` NOT import runtime values from `agent-registry.ts` (only `import type` + local subset filter for non-independent branch). Pass `roleRegistry` via `import type { RoleRegistry } from './registry.js'`.

In `registry.ts` add `RoleRegistry.resolveSkillsIndependent` next to `resolveSkillsForRole` reusing its YAML parse/budget logic (factor small private helper if convenient, or implement sibling method cleanly). In `agent-registry.ts`:
- Add schema fields; `AgentReleaseSchema` inherits them. Ensure `upsertAgent` release object writes `soul`, `delegation_enabled`, `allowed_subagents`, `data_policy` when non-null/defined and preserves explicit `[]` clearing by omitting empty optional arrays (`skills`, `allowed_workflows`) so old behavior stays clean.
- Implement overlay read/write (`readOverlays()` uses `OverridesOverlaySchema.safeParse`; on parse failure `console.warn` and return empty `{}` so a hand-corrupted file cannot brick startup; `writeOverlays` writes `version: 1` via atomic temp file + rename like `writeCatalogs`, `mkdirSync(..., { recursive: true })`, mode `0o600` where supported).
- Merge helper `mergeOverlayIntoDefinition(base: AgentDefinition, overlay: StoredOverlay): AgentDefinition`: `{ ...base, ...editableOverlayFields }` with `chat_exposure` forced by caller and `id`/`role` from base (overlay `role` never stored).
- In `reload()`, apply overlays per rules above and set `has_local_override` metadata in `buildEntry` (add optional `hasLocalOverride` to `buildEntry` metadata defaulting false and include `has_local_override` in returned object).
- Wire `registerAgent` validation through `resolveEffectiveAgentRuntime` with `independent: true` (`chatExposure: definition.chat_exposure ?? 'assistant'`) so local independent `mcp_tools`/`skills` pass register too, and `upsertAgent` local path uses the same validation. Keep `buildAgentProfileOverlayText` working unchanged (Task 5/6 will adjust prompt text if needed — verify `prefix.ts` uses `role.soulContent` and engine builds `effectiveExecRole.soulContent`).

- [ ] **Step 4: Run test and registry regression suites to verify GREEN**

Run: `npm run build && node --test dist/tests/unit/agent-overlay-and-hierarchy.test.js dist/tests/unit/agent-registry.test.js dist/tests/unit/daily-assistant-policy.test.js`
Expected: all PASS (if `agent-registry.test.js` fails on total role/agent count due to nothing new added — no new role added, `general-assistant` already counted — fix only real contract regressions, never weaken unrelated assertions silently).

- [ ] **Step 5: Add new test to security allowlist and commit**

Edit `scripts/run-tests.mjs` `SECURITY_TEST_FILES` to include `'tests/unit/agent-overlay-and-hierarchy.test.ts'`.

```bash
git add dispatcher/core/agent-effective-config.ts dispatcher/core/agent-registry.ts dispatcher/core/registry.ts tests/unit/agent-overlay-and-hierarchy.test.ts scripts/run-tests.mjs
git commit -m "feat(agents): add soul/data-policy/delegation fields and system agent overlay store"
```

---

### Task 2: Agent Operations View, Dispatcher Facades & Agent REST Routes

**Files:**
- Modify: `dispatcher/core/dispatcher/agent-operations-service.ts` (`AgentCatalogEntryView` interface — grep its declaration near top of file — and `listAgentCatalogView` `:217-310`, `registerAgent`/`upsertAgent`/`deleteAgent` `:515-530`)
- Modify: `dispatcher/core/dispatcher.ts` (`new AgentRegistry(...)` `:519-522` — inject `validateMcpBindings`; facade methods near `:1950-1975`: add `getAgentConfig(id)` and `restoreAgentDefault(id)`; `agentRegistry` is private — routes call dispatcher facades only)
- Modify: `dispatcher/web/routes/agents.ts` (`/api/agents/catalog` `:7-15`, add `POST /api/agents/:id/restore-default` before `agentItemMatch`, `agentItemMatch` `:232-369` GET branch + PUT/DELETE updates)
- Test: `tests/unit/agent-hierarchy-routes.test.ts` (create)
- Modify: `scripts/run-tests.mjs`

**Interfaces:**
- Produces:
  - `AgentRegistryRuntime.validateMcpBindings` injected in `dispatcher.ts` as `(subjectId, dataPolicy, bindings) => this.mcpPool.assertRoleBindingsAllowed({ id: subjectId, data_policy: dataPolicy, mcp_tools: bindings } as RoleDefinition)` (verify `this.mcpPool` field name in `Dispatcher` — `task-execution-engine` uses `mcpPool.assertRoleBindingsAllowed`, in `Dispatcher` field is `mcpPool` or similar; grep `private readonly mcpPool` in `dispatcher.ts` and use actual field).
  - `AgentCatalogEntryView` adds `has_local_override?: boolean` (always populated boolean), `has_custom_soul?: boolean` (populated boolean), `delegation_enabled?: boolean` (populated effective boolean from `getEffectiveDelegationConfig`), `allowed_subagents?: string[]` (spread copy when defined, including `[]`), `data_policy?: 'local_only' | 'cloud_allowed'` (populated effective `agent.data_policy ?? role?.data_policy`). Full `soul` NOT added to catalog view.
  - `AgentOperationsService.getAgentConfigView(id: string): Record<string, unknown> | null` → uses `agentRegistry.getEffectiveAgentDefinition(id)`; returns `{ agent: { ...viewOfDefinition, chat_exposure, source, has_local_override, effective_data_policy: definition.data_policy ?? role?.data_policy } }` or `null` when absent/tombstoned. `viewOfDefinition` includes `id, version, owner, role, enabled, description, soul (or omitted), persona_overlay, skills, mcp_tools, memory_namespace, reasoning_style, model_tier, focus_bias, preferred_worker, network_scope, data_policy, allowed_workflows, chat_exposure, delegation_enabled (effective bool), allowed_subagents`.
  - `AgentRegistry.listAgents()` (already exists — used at `agent-operations-service.ts:220`) returns entries. Add on `AgentOperationsService` `listTombstonedAgentIds(): string[]` delegating to `agentRegistry.getTombstonedAgentIds()`.
  - `Dispatcher` facades: `getAgentConfig(id: string)` → `getAgentOperationsService().getAgentConfigView(id)`; `restoreAgentDefault(id: string)` → calls `agentRegistry.resetAgentOverride(id)` and returns `{ reset, id, agent: this.getAgentConfig(id) }`; `getTombstonedAgentIds()` → `agentRegistry.getTombstonedAgentIds()`.
  - Routes in `routes/agents.ts`:
    - `GET /api/agents/catalog` `sendJson(res, 200, { agents, tombstoned_agent_ids: dispatcher.getTombstonedAgentIds(), generated_at: ... })`.
    - `POST /api/agents/:id/restore-default` (matched via `pathname.match(/^\/api\/agents\/([^/]+)\/restore-default$/)` placed before `agentItemMatch`): calls `dispatcher.restoreAgentDefault(id)` → 200; catch Error with code/message `general-assistant` invalid? `general-assistant` restore IS allowed (clears its overlay); local ID restore → `resetAgentOverride` throws `Error` (message includes `local`) → 400 `{ error: { code: 'invalid_agent', message } }`.
    - Inside `agentItemMatch`:
      - `GET`: `const view = dispatcher.getAgentConfig(agentId); if (!view) sendJson(res, 404, { error: { code: 'agent_not_found', message: ... } }) else sendJson(res, 200, view)`. Because `agentItemMatch` sits at line ~232 AFTER `/quality` (line 91) and `/runs` (line 32), `/api/agents/quality` still hits its own handler first.
      - `PUT`: parse new fields:
        - `soul`: `'soul' in body ? (typeof body['soul'] === 'string' ? body['soul'].trim() : null) : undefined` (empty string or null clears)
        - `data_policy`: `null` clears; `'local_only'`/`'cloud_allowed'` valid; anything else non-null → 400 `invalid_agent` immediately (like `chat_exposure` strict check).
        - `delegation_enabled`: `boolean` → value, `null` → null, absent → undefined.
        - `allowed_subagents`: `Array.isArray` → trimmed string array (preserving `[]`!), `null` → null, absent → undefined; non-array non-null → 400.
        - `chat_exposure` strict check unchanged.
        - For `isSystemOverlayAgentId(agentId)` (`general-assistant`, `builtin:*`, `role:*`): call `dispatcher.upsertAgent({ id: agentId, ...(only defined fields, omit role if body['role'] missing so `role: String(body['role'] ?? '')` never injects '') })` — `AgentRegistry.upsertAgent` delegates system IDs to `upsertAgentOverlay` which ignores `role`. Do not require `role` for system IDs. Respond `200 { agent: dispatcher.getAgentConfig(agentId).agent }` (full config including `has_local_override` so UI state updates cleanly; note response `agent` shape for system IDs is full config object — consistent enough for UI `loadAgentConfig` which reloads `GET /api/agents/:id` after save anyway).
        - For local IDs: pass `role` (string, may be omitted when editing existing — `upsertAgent` falls back to existing role; pass `String(body['role'] ?? '').trim()` and ensure `upsertAgent` treats empty `role` as fallback `activeExisting?.role`) plus all new fields and existing fields; respond `200 { agent }` (existing behavior returns `AgentRegistryEntry`).
      - `DELETE`: call `dispatcher.deleteAgent(agentId)`; on error with `code === 'builtin_general_assistant_protected'` → **409** `{ error: { code: 'builtin_general_assistant_protected', message } }`; other throws → 400 `{ error: { code: 'delete_agent_failed', message } }`; success `out.deleted ? 200 : 404` with `sendJson(res, status, { ...out, error: out.deleted ? undefined : { code: 'agent_not_found', message: 'Agent not found' } })` (or keep bare `out` on 404 if existing tests assert `body.deleted === false` — check existing tests via grep `deleteAgent` on 404; preserve bare `out` if unsure, UI checks HTTP status).
    - `POST /api/agents` (`registerAgent`) already passes `body` whole into `dispatcher.registerAgent(body)` — no change needed except confirming `AgentDefinitionSchema` accepts new fields (Task 1 did).

- [ ] **Step 1: Write the failing route test**

Create `tests/unit/agent-hierarchy-routes.test.ts` using a `routeContext` helper (copy pattern from `tests/unit/daily-assistant-policy.test.ts`: `Readable.from([JSON.stringify(body)])`, fake `res.writeHead`/`res.end`, `ctx` cast as `WebRouteContext`) and a real `AgentRegistry` backed by temp files wrapped in a minimal fake `dispatcher` object delegating to `registry` (`listAgentCatalogView`, `getAgentConfig`, `restoreAgentDefault`, `getTombstonedAgentIds`, `upsertAgent`, `deleteAgent`, `registerAgent` — small local fake object in test so routes are tested without booting full Dispatcher):
1. `PUT /api/agents/builtin%3Acoding%2Fscout` (`builtin:coding/scout` URI-encoded — verify `safeDecodePathSegment` decodes `%3A`! Existing UI encodes IDs; use `encodeURIComponent(id)` in test URL) with `{ description: '改后侦察', soul: 'Soul X', mcp_tools: [{ server: 'ctx7', allow: ['*'] }] }` → status 200, `registry.getAgent('builtin:coding/scout').description === '改后侦察'`, `has_local_override` true, `chat_exposure` `'subagent'`.
2. `GET /api/agents/builtin%3Acoding%2Fscout` → 200, body `agent.soul === 'Soul X'`; `GET /api/agents/missing_agent` → 404.
3. `DELETE /api/agents/builtin%3Acoding%2Fscout` → 200, `tombstoned: true`; `GET` → 404; catalog response `tombstoned_agent_ids` contains it; `POST /api/agents/builtin%3Acoding%2Fscout/restore-default` → 200; `GET` → 200 again.
4. `DELETE /api/agents/general-assistant` → 409 with `body.error.code === 'builtin_general_assistant_protected'`. `PUT /api/agents/general-assistant` `{ data_policy: 'cloud_allowed', allowed_subagents: [] }` → 200 and `GET` shows `data_policy === 'cloud_allowed'` and `allowed_subagents` deepEqual `[]` (empty array preserved!).
5. `PUT /api/agents/custom_daily_x` `{ role: 'general/researcher', chat_exposure: 'assistant', data_policy: 'cloud_allowed', soul: '自定义助手' }` → 200; then `PUT` `{ role: '', soul: '' }` → 200 and clears `soul` back to undefined without losing `role === 'general/researcher'`. Invalid `data_policy: 'public'` → 400.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test dist/tests/unit/agent-hierarchy-routes.test.js`
Expected: FAIL (`GET /api/agents/:id` returns false/404, system PUT returns 400 reserved namespace, restore-default route missing).

- [ ] **Step 3: Implement ops view, facades and routes**

Implement the view fields and facade methods described above. In `AgentRegistry.upsertAgent` local path also accept `role: ''` by using `input.role?.trim() || activeExisting?.role || ''` (adjust `AgentRegistry.upsertAgent` input type if `role` currently required `string` — keep `role: string` and allow `''` at runtime check) and include `soul`/`data_policy`/`delegation_enabled`/`allowed_subagents` in its input type and release spread. In `upsertAgent` do not drop `allowed_subagents: []` (`if (allowedSubagents !== undefined && allowedSubagents !== null) releaseObj['allowed_subagents'] = allowedSubagents`). Also make sure `upsertAgentOverlay` returns `getAgent(id)!` (the reloaded merged entry).

- [ ] **Step 4: Run tests GREEN + route regressions**

Run: `npm run build && node --test dist/tests/unit/agent-hierarchy-routes.test.js dist/tests/unit/agent-overlay-and-hierarchy.test.js dist/tests/unit/daily-assistant-policy.test.js`
Also run any existing web agent route test (grep `tests/unit` for `handleAgentsRoutes` and include that file).
Expected: all PASS.

- [ ] **Step 5: Add test to `SECURITY_TEST_FILES` and commit**

```bash
git add dispatcher/core/agent-registry.ts dispatcher/core/dispatcher/agent-operations-service.ts dispatcher/core/dispatcher.ts dispatcher/web/routes/agents.ts tests/unit/agent-hierarchy-routes.test.ts scripts/run-tests.mjs
git commit -m "feat(agents): expose full agent config endpoint, overlay PUT and tombstone DELETE/restore routes"
```

---

### Task 3: Role Blueprint CRUD, Tombstones, Reference Guard & Restore Routes

**Files:**
- Modify: `dispatcher/core/registry.ts` (`OverridesFileSchema` `:97-100`, Layer 3 override loop `:609-629`)
- Modify: `dispatcher/core/role-manager.ts` (`OverridesData` `:70-74`, `readOverrides`/`writeOverrides` `:124-139`, `createGroup` `:140-170`, `setGroupEnabled` `:172-180`, `deleteGroup` `:181-202`, `SaveRoleInput` `:30-68`, `saveRole` `:203-285`, `setRoleEnabled` `:325-343`, `deleteOrRevertRole` `:362-390`)
- Modify: `dispatcher/web/routes/roles-workers.ts` (`GET /api/groups` `:34-75`, Group routes `:144-194`, Role POST/PUT/PATCH/DELETE `:196-375`)
- Test: `tests/unit/role-blueprint-crud-and-tombstone.test.ts` (create)
- Modify: `scripts/run-tests.mjs`

**Interfaces:**
- Produces:
  - `OverrideFlagSchema = z.union([z.boolean(), z.object({ enabled: z.boolean().optional(), deleted: z.boolean().optional() }).strict()])`; `OverridesFileSchema = z.object({ groups: z.record(OverrideFlagSchema).default({}), roles: z.record(OverrideFlagSchema).default({}) })` (keep existing outer `.default({})` fields exactly as today).
  - Export pure `normalizeOverrideEntry(v: boolean | { enabled?: boolean; deleted?: boolean } | undefined): { enabled?: boolean; deleted?: boolean }` from `registry.ts` (boolean `b` → `{ enabled: b }`).
  - `RoleRegistry.load` Layer 3: parse via `OverridesFileSchema`; build `deletedGroups = new Set<string>()` where group override `deleted === true`; for groups with override not deleted apply `enabled` when boolean/defined; for roles: skip if role override `deleted === true` OR role's group is in `deletedGroups`; for remaining roles apply `enabled` when defined. When group is in `deletedGroups` remove it from `groups` map after role filtering (or delete immediately before role loop and skip roles with `deletedGroups.has(entry.group)` — also record tombstoned IDs cleanly via helper below).
  - `RoleManager.OverridesData` → `{ groups: Record<string, boolean | { enabled?: boolean; deleted?: boolean }>; roles: Record<string, boolean | { enabled?: boolean; deleted?: boolean }> }`; `readOverrides` parses safely with `OverridesFileSchema.safeParse` (fallback `{groups:{},roles:{}}` on malformed file so startup never crashes; export schema from `registry.ts` or import a shared `OverridesFileSchema` — export `OverridesFileSchema` from `registry.ts` and import into `role-manager.ts`); `writeOverrides` uses `fsp.mkdir` + temp-file atomic rename + `stringifyYaml`.
  - `RoleManager` public methods (all `async` unless noted):
    - `getTombstonedOverrides(): { groups: string[]; roles: string[] }` (sorted lists of IDs with `deleted === true`).
    - `setGroupEnabled(groupId, enabled)` → write `{ enabled, deleted: false }` (so re-enabling a tombstoned group restores it in UI list and group `getGroup` works after reload). If group tombstoned and `getGroup` returns undefined before write, still allow write then reload and return `refreshed.getGroup(groupId)!` (throw if still missing). Keep `readOverrides` allowing update of tombstoned entries.
    - `createGroup(input)` → after writing `group.yaml`, also clear `deleted` in `ov.groups[input.id]` (write `{ enabled: input.enabled ?? true, deleted: false }` or delete override key when `input.enabled === undefined`) so creating a group with a previously tombstoned ID revives it cleanly. Existing conflict behavior for existing live groups preserved.
    - `saveRole(input: SaveRoleInput)` → `SaveRoleInput` gains `allow_nested_subagents?: boolean`, `pre_pipeline` already present. Write `allow_nested_subagents: input.allow_nested_subagents ?? existingRole?.allow_nested_subagents ?? false` instead of hardcoded `false`. After writing role files, in `ov.roles`: if `canonicalId in ov.roles` OR override currently has `deleted === true`, set `ov.roles[canonicalId] = input.enabled !== undefined ? { enabled: input.enabled, deleted: false } : { deleted: false }` (or plain boolean `input.enabled` when enabled specified and group not tombstoned — object form `{ enabled, deleted: false }` is unambiguous and backward compatible with our reader). Also clear `ov.groups[input.group]` `deleted` if tombstoned (`saveRole` auto-creates group if missing — if group dir existed as built-in tombstoned group, `existingGroup` undefined triggers `createGroup` which writes user `group.yaml` override; that also works). Also fix `saveRole` `result_schema` update so editing an existing role's `result_schema` persists (check lines 280-290: `if (input.result_schema)` already writes it — fine).
    - `setRoleEnabled(idOrShortName, enabled)` → write `ov.roles[role.id] = { enabled, deleted: false }` (and clear group tombstone if group tombstoned? Keep group independent; return refreshed role).
    - `deleteOrRevertRole(groupId, roleName)`:
      - Validate slugs; `canonicalId = \`${groupId}/${roleName}\``; `hasBuiltin = exists(builtinRoleDir/role.yaml)`, `hasUser = exists(userRoleDir)`.
      - If `!hasUser && !hasBuiltin`: if currently tombstoned in `ov.roles` → idempotent `{ action: 'deleted', id: canonicalId, tombstoned: true }`; else throw coded `role_not_found` (`(err as any).code = 'role_not_found'`).
      - Pure user role (`!hasBuiltin && hasUser`): `rm(userRoleDir, { recursive: true, force: true })`, `delete ov.roles[canonicalId]`, write overrides → `{ action: 'deleted', id: canonicalId, tombstoned: false }`.
      - Built-in role (`hasBuiltin`): `rm(userRoleDir, { recursive: true, force: true })` (remove any override files so restore is clean factory), `ov.roles[canonicalId] = { enabled: false, deleted: true }`, write overrides → `{ action: 'deleted', id: canonicalId, tombstoned: true }`. Return type widened `{ action: 'deleted' | 'reverted'; id: string; tombstoned?: boolean }` (keep `'reverted'` out or in union — include `'reverted'` for TS compat with any typed callers, just return `'deleted'`).
    - `restoreDefaultRole(groupId, roleName)` → slugs, `hasBuiltin` check (if not built-in → throw coded `not_builtin_role`); `rm(userRoleDir, ...)`; `ov = readOverrides()`; `delete ov.roles[canonicalId]`; also if group `ov.groups[groupId]?.deleted` do NOT auto-clear group unless needed (leave group tombstone as user set — restoring a role inside a still-tombstoned group won't show until group restored; return `{ restored: true, id: canonicalId }` after `writeOverrides`). Reload check `this.loadRegistry().get(canonicalId)`; if missing because group tombstoned, that's fine and explicit (UI restores group too or message notes group disabled).
    - `deleteGroup(groupId)`:
      - `hasBuiltin = exists(builtinRolesDir/groupId)`. If built-in: tombstone `ov.groups[groupId] = { enabled: false, deleted: true }` and also tombstone? No — Layer 3 already hides member roles when group `deleted === true`, so member roles stay untouched underneath and reappear on group restore! Clean 1-to-many group restore. Remove user group override dir `userRolesDir/groupId`? If user has custom role override files inside group dir, deleting them on group tombstone loses user role edits — keep user dir on group tombstone so restore recovers them! Document and test that.
      - Pure user group: check `loadRegistry().listAll({ group: groupId }).length > 0` → if roles still inside throw coded `group_not_empty` (route → 409; UI tells user to delete roles in group first, or UI offers sequential delete). If empty: `rm(userDir, { recursive: true, force: true })`, clean `ov.groups[groupId]` → `{ removed: true, tombstoned: false }`.
    - `restoreDefaultGroup(groupId)` → clears `deleted` and `enabled` override for group in `ov.groups` (`delete ov.groups[groupId]`), `writeOverrides`, returns `{ restored: true, id: groupId }` (404/coded `group_not_found` if neither built-in nor user group exists).
    - `PATCH /api/groups/:id` and `PATCH /api/roles/:group/:name` in `roles-workers.ts`: already call `setGroupEnabled`/`setRoleEnabled` — verify they use those manager methods and work with new return types.
  - `GET /api/groups` response additions:
    - In role object map add `allow_nested_subagents: r.allow_nested_subagents`, `source: r.source` (already there — `r.source` exists on RoleDefinition? Earlier map has `source: r.source` — yes line 45).
    - Top-level `sendJson` add `tombstoned_role_ids: tomb.roles`, `tombstoned_group_ids: tomb.groups` from `await dispatcher.roleManager.getTombstonedOverrides()`.
  - Role DELETE route (`DELETE /api/roles/:group/:name` in `roles-workers.ts`):
    - Compute `canonicalId = \`${group}/${name}\`` (decode path segments with existing `safeDecodePathSegment`).
    - Reference guard: `const refs = dispatcher.listAgents({}).filter(a => a.role === canonicalId && a.id !== \`builtin:\${canonicalId}\` && a.id !== \`role:\${canonicalId}\` && a.id !== 'general-assistant').map(a => a.id)` (check `dispatcher.listAgents` returns array — yes `agent-operations-service.listAgents` returns entries). If `refs.length > 0` → `sendJson(res, 409, { error: { code: 'role_in_use', message: \`Role '\${canonicalId}' is referenced by Agents: \${refs.join(', ')}\`, references: refs } })` and do NOT delete. (`dispatcher.listAgents` options arg — verify signature in `agent-operations-service.ts` accepts `{ enabledOnly?, explicitOnly? }` or no arg; call `dispatcher.listAgents()` if no required arg).
    - Call `await roleManager.deleteOrRevertRole(...)` (verify `dispatcher.roleManager` public — confirmed at `roles-workers.ts:105`) then `dispatcher.reloadRegistry()` (reloads both RoleRegistry and AgentRegistry — already present in route); respond 200 with `{ action, id, tombstoned }`. Map `role_not_found` → 404.
  - New restore routes in `roles-workers.ts`:
    - `POST /api/roles/:group/:name/restore-default` → `await roleManager.restoreDefaultRole(...)`, `dispatcher.reloadRegistry()`, 200 `{ restored: true, id }`; catch coded `not_builtin_role` → 400.
    - `POST /api/groups/:id/restore-default` → `await roleManager.restoreDefaultGroup(id)`, `dispatcher.reloadRegistry()`, 200; `group_not_found` → 404.
  - Group `DELETE /api/groups/:id`: catch coded `group_not_empty` → 409 `{ error: { code: 'group_not_empty', message } }`, others existing 400/404 behavior (keep existing status codes for legacy compat unless coded).

- [ ] **Step 1: Write the failing test**

Create `tests/unit/role-blueprint-crud-and-tombstone.test.ts`. Use `loadConfig({ projectRoot: PROJECT_ROOT })` with temp `userRolesDir` (override config object copy `{ ...base, paths: { ...base.paths, userRolesDir: tmp } }`) passed to `new RoleManager(cfg)`. For routes, build minimal fake `dispatcher` `{ roleManager: mgr, registry: mgr.loadRegistry(), roleManager... , reloadRegistry: () => { fake.registry = mgr.loadRegistry(); reg = new AgentRegistry(fake.registry, tmpAgentsYaml); }, listAgents: () => agentRegistry.listAgents() }` — keep route tests focused by using a real `RoleManager` + real `AgentRegistry` refreshed in `reloadRegistry`.

Tests:
1. `saveRole overrides built-in SOUL and allow_nested_subagents`: `await mgr.saveRole({ group: 'coding', name: 'scout', adapter: 'generic_agent', capability: 'code_search', soulContent: 'CUSTOM BLUEPRINT SOUL', allow_nested_subagents: true, tools: ['read', 'grep'] })` → `mgr.loadRegistry().get('coding/scout')?.soulContent === 'CUSTOM BLUEPRINT SOUL'`, `allow_nested_subagents === true`, `source === 'user_override'` (verify RoleDefinition `source` values in registry.ts — earlier comment says source=`user_override`; assert `soulContent` and `allow_nested_subagents` primarily).
2. `built-in role tombstone delete persists and restore-default recovers factory`: `await mgr.deleteOrRevertRole('coding', 'scout')` (choose a role not referenced by local test agents — in isolated `mgr` with fresh temp userRolesDir only `refs` from fake `agentRegistry` matter, which we control to `[]`) → result `tombstoned: true`; fresh `mgr.loadRegistry().get('coding/scout')` undefined; `ov.roles['coding/scout'].deleted === true`; `getTombstonedOverrides().roles` contains `'coding/scout'`; `await mgr.restoreDefaultRole('coding', 'scout')` → fresh `loadRegistry().get('coding/scout')` defined and `soulContent` back to original non-custom content.
3. `role DELETE route blocks referenced role with 409 and allows after reference removed`: register a local agent with `role: 'coding/scout'` in fake `AgentRegistry` → call `handleRolesWorkersRoutes` DELETE `/api/roles/coding/scout` → 409 with `body.error.code === 'role_in_use'` and `body.error.references` contains agent id, and `mgr.loadRegistry().get('coding/scout')` still defined. Delete local agent → DELETE again → 200 `tombstoned: true`; `GET /api/groups` `tombstoned_role_ids` includes `'coding/scout'` and `groups` has no role `id === 'coding/scout'`; POST `/api/roles/coding/scout/restore-default` → 200 and role back in `GET /api/groups` and `GET /api/groups` `roles[].allow_nested_subagents` present.
4. `group tombstone and restore`: `await mgr.deleteGroup('copywriting')` (built-in group) → `mgr.loadRegistry().getGroup('copywriting')` undefined, `listAll({ group: 'copywriting' })` length 0; `restoreDefaultGroup('copywriting')` → group and its roles back in `loadRegistry()`. Non-empty user group `deleteGroup` throws code `group_not_empty` (create via `createGroup` + `saveRole` in new group first).

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test dist/tests/unit/role-blueprint-crud-and-tombstone.test.js`
Expected: FAIL (`allow_nested_subagents` forced false, built-in delete throws "Disable it instead", `restoreDefaultRole` missing).

- [ ] **Step 3: Implement overrides normalization, manager tombstones and routes**

Follow interfaces above. Check `registry.ts` `OverridesFileSchema` export and line 609-629 loop: ensure when applying `enabled` we only set when `typeof enabled === 'boolean'` and compute `groupEnabled` in existing propagation loop (`g ? g.enabled : true` — when group tombstoned and removed from `groups`, its roles are skipped earlier so never orphaned). Also `RoleRegistry.load` builds `roles` map before Layer 3 — removing tombstoned roles from `roles` map via `roles.delete(rid)` is cleanest (so `get`, `resolve`, `listAll`, `listIds` all exclude tombstoned roles automatically). Similarly `groups.delete(gid)` for tombstoned groups and skip/delete roles with `deletedGroups.has(r.group)`. Also update `RolesPanel` compatibility with legacy `RoleManager` tests: search `tests/` for `deleteOrRevertRole` and `Disable it` and update any assertions expecting old throw.

- [ ] **Step 4: Run tests GREEN and role regression suites**

Run: `npm run build && node --test dist/tests/unit/role-blueprint-crud-and-tombstone.test.js $(node -e "const fs=require('fs');for(const f of fs.readdirSync('dist/tests/unit'))if(/role|registry|workers|web/.test(f)&&f.endsWith('.test.js'))console.log('dist/tests/unit/'+f)" | tr '\n' ' ')` (if command line too long, run focused role/registry tests listed from grep). At minimum run tests matching `role` and `registry` and `dashboard-v3`.
Expected: all PASS (update legacy assertions that explicitly tested old "cannot delete built-in" contract).

- [ ] **Step 5: Add test to `SECURITY_TEST_FILES` and commit**

```bash
git add dispatcher/core/registry.ts dispatcher/core/role-manager.ts dispatcher/web/routes/roles-workers.ts tests/unit/role-blueprint-crud-and-tombstone.test.ts scripts/run-tests.mjs
git commit -m "feat(roles): support blueprint CRUD overrides, built-in tombstone delete and restore routes"
```

---

### Task 4: User Skill Write/Delete API

**Files:**
- Create: `dispatcher/core/user-skill-store.ts`
- Modify: `dispatcher/web/routes/roles-workers.ts` (skills section: `GET /api/skills` `:78-97`, `skillItemMatch` `:100-141`)
- Test: `tests/unit/skills-crud-api.test.ts` (create)
- Modify: `scripts/run-tests.mjs`

**Interfaces:**
- Produces in `dispatcher/core/user-skill-store.ts`:
  - `upsertUserSkill(args: { userSkillsDir: string; builtinSharedSkillsDir: string; domain: string; name: string; input: unknown; builtinSkillIds?: ReadonlySet<string> }): { id: string; path: string; overridden_builtin: boolean }`
    - Validate `domain` against `/^[a-z][a-z0-9_-]{0,47}$/` and `name` against `/^[a-z][a-z0-9_-]{0,63}$/` (matches `SKILL_ID_RE` in `skills.ts:9`); canonicalId = `${domain}/${name}`.
    - Parse `input` with strict zod schema: `{ description: string (min 1 max 400), body: string (min 1), displayName?: string (min 1 max 120), version?: semver (default '1.0.0'), required_tools?: string[] (default []), optional_mcp_servers?: string[] (default []), tags?: string[] (default []) }`.
    - Build frontmatter object `{ id: canonicalId, name: input.displayName ?? name, description, version, required_tools, optional_mcp_servers, tags }` → text = `---\n${stringifyYaml(frontmatter)}---\n\n${body.trim()}\n` (`stringifyYaml` from `'yaml'`).
    - Validate via existing `parseSkillMarkdown(text, { requireFrontmatter: true, expectedId: canonicalId, sourceLabel: canonicalId })` from `./skills.js` — this enforces `SkillFrontmatterSchema` AND `MAX_SINGLE_SKILL_BYTES` (16 KiB, error thrown at `skills.ts:105`) and returns validated body. Catch and rethrow Error with clear message (routes return 400).
    - Path safety: `dir = path.resolve(userSkillsDir, domain, name)`, `target = path.join(dir, 'SKILL.md')`; assert `dir.startsWith(path.resolve(userSkillsDir) + path.sep)` (or reuse `containsPath` from `../platforms/sandbox-paths.js` as `skills.ts` does); walk up existing ancestors from `dir` to `userSkillsDir` and reject any symlink (`lstatSync(p).isSymbolicLink()`) escaping root. `mkdirSync(dir, { recursive: true })`; atomic write temp file in same dir + `renameSync` to `target`, mode `0o600` or `0o644`.
    - `overridden_builtin`: `builtinSkillIds?.has(canonicalId) ?? false` — route supplies `builtinSkillIds` from `roleManager.listSkills().filter(s => s.source === 'builtin_shared').map(s => s.id)` so detection never guesses builtin folder depth.
  - `deleteUserSkill(args: { userSkillsDir: string; domain: string; name: string; builtinSkillIds?: ReadonlySet<string> }): { deleted: boolean; id: string; reverted_to_builtin: boolean; removed_path?: string }`
    - Validate slugs & path containment/symlink check as above. `userSkillDir = path.resolve(userSkillsDir, domain, name)`.
    - If `!fs.existsSync(path.join(userSkillDir, 'SKILL.md'))` → return `{ deleted: false, id: canonicalId, reverted_to_builtin: false }` (route decides 404 `user_skill_not_found`, so pure built-in skill is never deleted).
    - Remove only `<userSkillsDir>/<domain>/<name>` directory (`fs.rmSync(userSkillDir, { recursive: true, force: true })`), remove `<userSkillsDir>/<domain>` if empty (`readdirSync` length 0 → `rmdirSync`), never touch `userSkillsDir` itself. `reverted_to_builtin` = `builtinSkillIds?.has(canonicalId) ?? false`.
  - Routes in `roles-workers.ts` (place inside/around existing `skillItemMatch` block before `/api/groups`):
    - `PUT /api/skills/:domain/:name` (`method === 'PUT' && skillItemMatch?.[1] && skillItemMatch[2]`): decode segments (`safeDecodePathSegment`), call `upsertUserSkill({ userSkillsDir: dispatcher.roleManager.userSkillsDir, builtinSharedSkillsDir: dispatcher.roleManager.builtinSharedSkillsDir, domain, name, input: body, builtinSkillIds: new Set(...) })`, then `dispatcher.reloadRegistry()` (reloads `RoleRegistry` skillsCatalog + `AgentRegistry`). Respond 200 `{ skill: { id, path, overridden_builtin } }`; catch → 400 `{ error: { code: 'invalid_skill', message } }`.
    - `DELETE /api/skills/:domain/:name` (`method === 'DELETE' && skillItemMatch...`): compute `skillId = ${domain}/${name}`; reference check first ONLY if user skill exists on disk (`fs.existsSync(path.join(dispatcher.roleManager.userSkillsDir, domain, name, 'SKILL.md'))`): gather references from `dispatcher.roleManager.loadRegistry().listAll()` (roles whose `skills` array includes `skillId` → label `role:<id>`) and `dispatcher.listAgents()` (agents whose `skills` array includes `skillId` → label `agent:<id>`). If any references → `409 { error: { code: 'skill_in_use', message, references } }`. Else call `deleteUserSkill(...)`; if `!out.deleted` → `404 { error: { code: 'user_skill_not_found', message: 'No user skill found with this ID' } }`; else `dispatcher.reloadRegistry()` and 200 `{ ...out }`.
    - Ensure `dispatcher.listAgents` call matches its parameter optionality (check `agent-operations-service.ts` `listAgents` signature; call `dispatcher.listAgents({})` or `dispatcher.listAgents()` per signature).

- [ ] **Step 1: Write the failing test**

Create `tests/unit/skills-crud-api.test.ts` using temp `userSkillsDir` (and a temp or repo builtin skill list from `RoleRegistry`) plus route tests via `routeContext` against a small fake `dispatcher` (`roleManager: realRoleManagerWithTempUserSkillsDir`, `reloadRegistry` counter stub, `listAgents` stub returning `[]` or referencing agents). Also configure real `RoleManager` with isolated `userRolesDir` and `userSkillsDir` (`config.paths.userSkillsDir` — verify config path key is `userSkillsDir` as in `role-manager.ts:100` getter).

Tests:
1. `PUT /api/skills/office/custom_test_skill` with `{ description: '测试技能', body: '# 规则\n按步骤执行。', required_tools: ['read'], tags: ['test'] }` → 200, `fs.existsSync` file under temp `userSkillsDir/office/custom_test_skill/SKILL.md`, `parseSkillMarkdown` valid body contains `# 规则` and NOT `---` frontmatter; after `reloadRegistry`, `roleManager.listSkills()` includes `office/custom_test_skill` with `required_tools` `['read']`.
2. Validation & limits: `PUT` with `body: ''` → 400; `body` of 17 KiB → 400; domain `'../evil'` or `'Bad Domain'` → 400 (encoded `%2E%2E` → decoded `..` → 400); nothing written outside temp dir.
3. Override built-in skill then delete reveals built-in: pick `builtinSkillIds` first entry (from real `RoleRegistry` `listSkills()` with `source === 'builtin_shared'`) → `PUT` same canonical ID with custom description → `GET /api/skills/:domain/:name` returns custom body & `source` `'user_shared'`; `DELETE` → 200 with `reverted_to_builtin: true`, and after `reloadRegistry` `listSkills()` again shows `source === 'builtin_shared'`.
4. Delete guards: `DELETE` a pure built-in skill ID (never written to user dir) → 404 `user_skill_not_found` and built-in still in catalog; write a user skill and configure fake `listAgents` to return `[{ id: 'a1', skills: [skillId] }]` → `DELETE` returns 409 `skill_in_use` and file still exists; clear references → `DELETE` 200 and file gone.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test dist/tests/unit/skills-crud-api.test.js`
Expected: FAIL (`PUT /api/skills/...` returns false from handler, module missing).

- [ ] **Step 3: Implement `user-skill-store.ts` and routes**

Implement functions and wire routes into `handleRolesWorkersRoutes`. Keep `GET` handlers untouched. Add `builtinSkillIds` parameter cleanly so route computes the set from `dispatcher.roleManager.listSkills().filter(s => s.source === 'builtin_shared').map(s => s.id)` BEFORE reload (for `reverted_to_builtin` reporting).

- [ ] **Step 4: Run test GREEN and skill-related regressions**

Run: `npm run build && node --test dist/tests/unit/skills-crud-api.test.js $(node -e "const fs=require('fs');for(const f of fs.readdirSync('dist/tests'))if(f.endsWith('.test.js')){};for(const d of ['unit','integration'])for(const f of fs.readdirSync('dist/tests/'+d))if(/skill/.test(f))console.log('dist/tests/'+d+'/'+f)" | tr '\n' ' ')`
Expected: all PASS.

- [ ] **Step 5: Add test to `SECURITY_TEST_FILES` and commit**

```bash
git add dispatcher/core/user-skill-store.ts dispatcher/web/routes/roles-workers.ts tests/unit/skills-crud-api.test.ts scripts/run-tests.mjs
git commit -m "feat(skills): add user skill create/update/delete REST endpoints with reference guards"
```

---

### Task 5: Autonomous Subagent Delegation Pipeline (Chat, Whitelist, Core Fallback, pi Fallback)

**Files:**
- Modify: `dispatcher/core/types.ts` (execution context interface near `:1205-1208`)
- Modify: `dispatcher/core/dispatcher/task-execution-engine.ts` (`DispatchRuntimeOptions` `:198`, `TaskExecutionEngineDeps` `:467-490`, `execute` enqueue `:1698-1712`, effective role pre-check `:1484-1495`, `executeTaskLifecycle` params `:2082-2110` and `effectiveExecRole` `:2308-2345` and adapter ctx `:2384-2450, 2490-2516`)
- Modify: `dispatcher/core/dispatcher.ts` (engine deps `:425`, `resolveAgentTarget` closures `:664-678` and second closure — grep `resolveAgentTarget` in `dispatcher.ts` to find both)
- Modify: `dispatcher/core/agent-team-service.ts` (`AgentTeamServiceDeps` `:21-40`, `dispatchAndAwaitMember` `:140-190`, `sendChatMessage` `:760-845`)
- Modify: `dispatcher/adapters/generic-agent.ts` (`:273-294`, `:333`, `:663-688`)
- Modify: `dispatcher/adapters/pi-worker.ts` (`:425-440` fallback condition)
- Test: `tests/unit/assistant-subagent-delegation.test.ts` (create)
- Modify: `scripts/run-tests.mjs`

**Interfaces:**
- Produces:
  - `DispatchRuntimeOptions` adds `delegationAllowedSubagents?: string[]` and `delegationTargetMode?: 'subagents_only' | 'team_members'`. Propagate all three (`allowRuntimeDelegation`, `delegationAllowedSubagents`, `delegationTargetMode`) at enqueue `executeTaskLifecycle` call (~`:1710`) using `'key' in dispatchOpts` or `!== undefined` so explicit `[]` is preserved (`...(dispatchOpts.delegationAllowedSubagents !== undefined ? { delegationAllowedSubagents: [...dispatchOpts.delegationAllowedSubagents] } : {})`), add to `executeTaskLifecycle` param type and destructure.
  - `TaskExecutionEngineDeps` adds optional:
    `dispatchChildTaskFn?: (request: Record<string, unknown>, opts: DispatchRuntimeOptions) => Promise<{ run_id: string; status: string; summary?: string | null; result?: Record<string, unknown> | null }>` — store on private field like `delegateChildTaskFn` (`this.dispatchChildTaskFn = deps.dispatchChildTaskFn`). Wire in `dispatcher.ts` engine deps next to `delegateChildTask` (`:425`): `dispatchChildTaskFn: (request, opts) => this.dispatchTask(request, opts) as Promise<...>` (cast to satisfy return type if `dispatchTask` returns `Promise<TaskSummaryView>` — use `Parameters`/`ReturnType` compatible type so tsc passes cleanly).
  - Execution context interface in `types.ts` (the one declaring `delegation?: DelegationRuntimeHook` at `:1206`) adds:
    `delegationSubagentsOnly?: boolean;`
    `delegationCandidates?: ReadonlyArray<{ id: string; role: string; description: string }>;`
  - `resolveAgentTarget` in `dispatcher.ts` (chat closure `:664` and scheduler closure — grep both `resolveAgentTarget:` in `dispatcher.ts`): when registry `entry` exists also return `delegationEnabled: getEffectiveDelegationConfig(entry).enabled` and `...(cfg.allowedSubagents !== undefined ? { allowedSubagents: [...cfg.allowedSubagents] } : {})`. Extend `AgentTeamServiceDeps.resolveAgentTarget` return type accordingly (`delegationEnabled?: boolean; allowedSubagents?: string[]`). Also `memoryNamespace` unchanged.
  - `AgentTeamServiceDeps.dispatchTask` opts type and `dispatchAndAwaitMember` params type add `delegationAllowedSubagents?: string[]` and `delegationTargetMode?: 'subagents_only' | 'team_members'`; `dispatchAndAwaitMember` forwards them into `this.deps.dispatchTask(raw, opts)` alongside `allowRuntimeDelegation` (`dispatcher.ts` `:662` already forwards `(rawRequest, opts) => this.dispatchTask(rawRequest, opts)`).
  - `AgentTeamService.sendChatMessage`:
    - Existing `resolvedAgent.chatExposure === 'subagent'` guard stays before `appendChatMessage` untouched.
    - For `input.targetKind === 'agent'`: compute `delegationAllowed = resolved.chatExposure === 'assistant' && resolved.delegationEnabled !== false && (resolved.allowedSubagents === undefined || resolved.allowedSubagents.length > 0)`. Call `dispatchAndAwaitMember` with `allowRuntimeDelegation: delegationAllowed`, and when `delegationAllowed` also `delegationTargetMode: 'subagents_only'` and `...(resolved.allowedSubagents !== undefined ? { delegationAllowedSubagents: [...resolved.allowedSubagents] } : {})`. Note: previously `sendChatMessage` only passed `input.allowRuntimeDelegation === true` — for assistants replace with computed `delegationAllowed` (retroactive default on per spec decision 6); for non-registry/raw role targets (`resolved.chatExposure === undefined`) keep `input.allowRuntimeDelegation === true` with `'team_members'` behavior.
    - Return type of `sendChatMessage` adds `child_runs?: Array<{ run_id: string; role: string; agent_id: string | null; status: string; summary: string | null }>`. For `targetKind === 'agent'` after `task` resolves: read `children = this.deps.stateStore.listChildTasks(task.run_id)` (`TaskRecord[]` — fields `runId`, `role`, `status`, `summary`, `requestJson`); map safely: parse `agent_id` from `JSON.parse(c.requestJson)?.agent_id` inside try/catch (fallback `null`). Return `child_runs` alongside existing `{ threadId, userMessage, assistantMessage, task }`. For non-agent targets return `child_runs: []` (or omit — choose always include `child_runs` array default `[]` in success return so frontend type is stable; verify existing callers destructure fields so additive field is non-breaking).
    - Also update `routes/teams.ts` `POST /api/agent-chat/send` if it shapes response explicitly — check it forwards whole `result` object from `sendChatMessage` (it passes result fields; if explicit pick, add `child_runs: result.child_runs`). Also optional: persist nothing extra in chat message row.

- Engine `delegationHook` and `effectiveExecRole` implementation details:
  - In `executeTaskLifecycle` around `:2308-2340`: after resolving `execAgent`, compute `independentAgent = Boolean(execAgent && (execAgent.source === 'local_registry' || execAgent.chat_exposure === 'assistant' || execAgent.has_local_override))` (note: `general-assistant` has `chat_exposure === 'assistant'` so always independent — desired). Build `runtime = resolveEffectiveAgentRuntime({ role, agent: execAgent, chatExposure: execAgent.chat_exposure ?? 'subagent', independent: independentAgent, roleRegistry: this.getRegistry(), subjectId: execAgent.id, validateMcpBindings: ... })` — pass `validateMcpBindings` or rely on `this.mcpPool.assertRoleBindingsAllowed` right after: after building `effectiveExecRole` with `data_policy: runtime.dataPolicy`, `tools: runtime.tools`, `mcp_tools: runtime.mcpTools`, `pre_pipeline: runtime.prePipeline`, `result_schema: runtime.resultSchema`, `soulContent: runtime.soulContent`, `skills` & `skillContents` from `runtime.skills`, call `this.mcpPool.assertRoleBindingsAllowed(effectiveExecRole)`. Also ensure line ~1493 pre-queue `effectiveRole` validation uses `resolveEffectiveAgentRuntime` too (replace `narrowRoleMcpTools` there for independent agents and call `this.mcpPool.assertRoleBindingsAllowed(effectiveRole)` which route already calls on next line `:1495`). Also find `resultSchema` local variable passed to adapter ctx (`:2504` `resultSchema,`) and ensure independent assistant's `resultSchema` is `undefined` (`const effectiveResultSchema = execAgent ? effectiveExecRole.result_schema : resultSchema;` and pass `resultSchema: effectiveResultSchema` — verify what `resultSchema` variable holds earlier: it is compiled validator/schema object derived from `role.result_schema`; if so compute it from `effectiveExecRole.result_schema` instead — read surrounding lines ~2150-2200 or grep `const resultSchema` in engine and recompute from `effectiveExecRole.result_schema` via same helper so custom assistants aren't forced into researcher JSON schema).
  - Also at enqueue pre-check (`:1484-1495`) `preferred_worker` check: `workerRegistry.resolveWorkerForRole` accepts `agentPreferredWorker` — independent `preferred_worker` passed through as today (worker registry resolves best match).
  - Delegation block (`:2386` area):
    - Read `delegationAllowedSubagents` and `delegationTargetMode = params.delegationTargetMode ?? 'team_members'` (destructure at top of `executeTaskLifecycle`).
    - Build `subagentCandidates` when `delegationTargetMode === 'subagents_only'`: `this.agentRegistry.listAgents({ enabledOnly: true }).filter(e => e.chat_exposure === 'subagent' && e.effective_enabled && (delegationAllowedSubagents === undefined || delegationAllowedSubagents.includes(e.id)))` then filter data_policy escalation (`(e.data_policy ?? roleOf(e).data_policy) === 'local_only' || parentDataPolicy === 'cloud_allowed'`), slice(0, 50), map `{ id: e.id, role: e.role, description: (e.description || '').slice(0, 120) }`. Compute `parentDataPolicy = (execAgent?.data_policy ?? role.data_policy)`.
    - `enableDelegation = allowRuntimeDelegation === true && (delegationAllowedSubagents === undefined || delegationAllowedSubagents.length > 0) && (delegationTargetMode !== 'subagents_only' || subagentCandidates.length > 0) && Boolean(this.delegateChildTaskFn || this.dispatchChildTaskFn)`.
    - In `delegationHook.delegateSubtask` closure:
      - If `delegationTargetMode === 'subagents_only'`:
        1. Resolve `entry`: from `input.targetAgentId` via `this.agentRegistry.getAgent(id)`; else from `input.role` resolving canonical Role ID `rid = this.getRegistry().resolve(input.role)?.id ?? input.role` then checking `this.agentRegistry.getAgent(\`builtin:\${rid}\`) ?? this.agentRegistry.getAgent(\`role:\${rid}\`)`; else `undefined`. Never dispatch raw `role` when `entry` missing.
        2. If `!entry || entry.chat_exposure !== 'subagent' || !entry.effective_enabled || entry.compatible === false` → return `{ ok: false, decision: 'denied', errorCode: 'delegation_target_invalid', errorMessage: \`Target '\${input.targetAgentId ?? input.role}' is not an enabled Subagent\` }`.
        3. If `delegationAllowedSubagents !== undefined && !delegationAllowedSubagents.includes(entry.id)` → return `{ ok: false, decision: 'denied', errorCode: 'delegation_not_allowed', errorMessage: ... }`.
        4. If `execAgent && entry.id === execAgent.id` → return denied `delegation_self_forbidden`.
        5. Child effective data policy = `entry.data_policy ?? childRole?.data_policy`; if `parentDataPolicy === 'local_only' && childDataPolicy === 'cloud_allowed'` → return denied `delegation_policy_denied`.
        6. Budget pre-checks (apply in `subagents_only` mode): compute `depth` = number of ancestor hops above `runId` (`let d=0, cur=runId; while(true){ const p=this.stateStore.getTask(cur)?.auditContext?.parentRunId; if(!p) break; d++; cur=p; if(d>32) break; }`); if `d + 1 > 2` → return denied `delegation_depth_exceeded`; if `this.stateStore.listChildTasks(runId).length >= 6` → return denied `delegation_budget_exceeded`.
        7. Dispatch child to `entry.id`: `childRequestTarget = { targetAgentId: entry.id }`. Branch Pro if `this.delegateChildTaskFn && taskRecordForSession?.taskContract` → call `this.delegateChildTaskFn(runId, { targetAgentId: entry.id, task: input.task, ...(input.inputs ? { inputs: input.inputs } : {}), delegationAuthorized: true, policy: { maxDepth: 2, maxTotalChildren: 6, maxConcurrentChildren: 4 }, wait_seconds: waitSeconds }, { auditContext: taskRecordForSession?.auditContext ?? undefined })` and reuse existing result-mapping block below (factor mapping into small local function so Pro path code isn't duplicated). Else Core fallback via `this.dispatchChildTaskFn`: `const child = await this.dispatchChildTaskFn({ role: entry.role, agent_id: entry.id, task: input.task, ...(input.inputs ? { inputs: input.inputs } : {}), wait_seconds: waitSeconds }, { auditContext: { ...(taskRecordForSession?.auditContext ?? {}), parentRunId: runId, initiator: 'agent_delegation', initiatorId: execAgent?.id ?? 'assistant' } })`; return `{ ok: child.status === 'succeeded', decision: 'approved', runId: child.run_id, status: child.status, summary: child.summary ?? null }`.
      - Else (`team_members` mode — supervisor teams): keep existing `delegateChildTaskFn` call behavior unchanged (requires `this.delegateChildTaskFn` — include `this.delegateChildTaskFn` in `enableDelegation` for `team_members` so supervisor without `delegateChildTaskFn` doesn't advertise a broken tool).
    - At adapter ctx (`:2513` area) spread `...(delegationHook ? { delegation: delegationHook, ...(delegationTargetMode === 'subagents_only' ? { delegationSubagentsOnly: true, delegationCandidates: subagentCandidates } : {}) } : {})`.

- `generic-agent.ts`:
  - `if (ctx.delegation)` tool def: when `ctx.delegationSubagentsOnly` build `parameters` with `required: ['agent_id', 'task']`, `properties: { agent_id: { type: 'string', description: 'Target Subagent ID from the allowed candidates' }, task: {...same...}, inputs: {...same...}, wait_seconds: {...same...} }`, `additionalProperties: false`, and `description` containing `Available Subagent agent_id values:` followed by `(ctx.delegationCandidates ?? []).map(c => \`${c.id} [${c.role}]: ${c.description}\`).join(' | ')`. Non-`subagents_only` branch keeps exact existing schema/description.
  - `delegate_subtask` execution branch (`:663`): inside `else` after `MAX_DELEGATIONS_PER_RUN` check and BEFORE `delegationsUsedInRun += 1`: if `ctx.delegationSubagentsOnly` and (`typeof parsedArgs['agent_id'] !== 'string' || !parsedArgs['agent_id'].trim() || (ctx.delegationCandidates && !ctx.delegationCandidates.some(c => c.id === parsedArgs['agent_id']))`) → set `toolStatus = 'denied'` and `resultPayload = { ok: false, decision: 'denied', errorCode: 'delegation_not_allowed', errorMessage: 'agent_id must be one of the allowed Subagent candidates.' }` (wrap rest of branch in `else` so tool call does not invoke hook or increment budget).

- `pi-worker.ts` (`:425-440`):
  - Change condition `if (ctx.role.mcp_tools && ctx.role.mcp_tools.length > 0 && this.fallbackAdapter)` to `if (((ctx.role.mcp_tools && ctx.role.mcp_tools.length > 0) || ctx.delegation) && this.fallbackAdapter)` and inside compute `reason` = `ctx.delegation ? 'delegation_requires_generic_loop' : 'role_uses_mcp_tools'` (and `fallbackFrom` accordingly) — copy exact fallbackAdapter invocation lines below (`this.fallbackAdapter` call shape already in file, passes `ctx` through so `ctx.delegation` reaches `generic-agent`).

- [ ] **Step 1: Write the failing test**

Create `tests/unit/assistant-subagent-delegation.test.ts`. Test at four levels with fakes (no real LLM calls):

1. **`AgentTeamService.sendChatMessage` chat wiring + child_runs** (fake `stateStore` recording `appendChatMessage`, `listChildTasks: (runId) => [{ runId: 'child_1', role: 'coding/scout', status: 'succeeded', summary: 'found 3 files', requestJson: JSON.stringify({ agent_id: 'builtin:coding/scout' }) }]`, fake `resolveAgentTarget`):
   - Target `general-assistant` (`chatExposure: 'assistant'`, `delegationEnabled: true`) with fake `dispatchTask` asserting `opts.allowRuntimeDelegation === true`, `opts.delegationTargetMode === 'subagents_only'` → result `child_runs` length 1 with `{ run_id: 'child_1', agent_id: 'builtin:coding/scout', status: 'succeeded' }` (note DTO maps `TaskRecord.runId` → `run_id`).
   - Whitelist `allowedSubagents: []` → `opts.allowRuntimeDelegation` is falsy.
   - Target subagent (`chatExposure: 'subagent'`) → still rejects `agent_is_subagent_only`, zero `appendChatMessage`, zero `dispatchTask`.

2. **Engine `delegate_subtask` closure behavior**: extract delegation hook construction into an exported pure-ish helper for testability OR test via `TaskExecutionEngine` method — **recommend extracting a small exported factory function** in a new or existing module `dispatcher/core/dispatcher/delegation-runtime.ts` (create file) with signature:
   `createRuntimeDelegationHook(args: { runId: string; agentRegistry: Pick<AgentRegistry,'getAgent'|'listAgents'>; roleRegistry: Pick<RoleRegistry,'resolve'>; stateStore: Pick<StateStore,'getTask'|'listChildTasks'>; mode: 'subagents_only'|'team_members'; allowedSubagents?: string[]; parentDataPolicy: 'local_only'|'cloud_allowed'; selfAgentId?: string; auditContext?: Record<string, unknown>; parentTaskContract: unknown; delegateChildTaskFn?: (...a:any[])=>Promise<any>; dispatchChildTaskFn?: (...a:any[])=>Promise<any> }): { hook: DelegationRuntimeHook; candidates: Array<{id:string;role:string;description:string}>; enabled: boolean }`
   This keeps engine diff small (engine calls factory at `:2388` and spreads its result into adapter ctx) and makes exhaustive unit tests trivial without booting engine. Test with factory:
   - Whitelist `['builtin:coding/scout']`, subagents `builtin:coding/scout` (`chat_exposure: 'subagent'`) and `builtin:writing/writer` (`subagent`): calling `hook.delegateSubtask({ targetAgentId: 'builtin:writing/writer', task: 'x' })` → `ok: false`, `errorCode: 'delegation_not_allowed'`, `dispatchChildTaskFn` NOT called.
   - Targeting `general-assistant` (`chat_exposure: 'assistant'`) → `delegation_target_invalid`, no dispatch.
   - Tombstoned `builtin:coding/scout` (`getAgent` returns undefined for it) but `role: 'coding/scout'` passed → `delegation_target_invalid` (no raw role bypass), `dispatchChildTaskFn` not called.
   - Valid whitelisted `agent_id` (`builtin:coding/scout`) with NO `parentTaskContract` and NO `delegateChildTaskFn` (Core mode) → `dispatchChildTaskFn` called once with `role: 'coding/scout'`, `agent_id: 'builtin:coding/scout'`, `wait_seconds: 30`, and `opts.auditContext.parentRunId === 'run_parent'`, `tenantId` inherited; returns `ok: true`.
   - Depth/budget: parent `run_parent` whose `getTask(runId).auditContext.parentRunId` chain has 2 ancestors (`child -> p1 -> p2` means depth d=2 → next child depth 3) → `delegation_depth_exceeded`. And `listChildTasks` returning 6 items → `delegation_budget_exceeded`.
   - Data policy: `parentDataPolicy: 'local_only'`, child `data_policy: 'cloud_allowed'` → `delegation_policy_denied` and child excluded from `candidates`.
   - Pro path: with `parentTaskContract` truthy and `delegateChildTaskFn` spy → called with `targetAgentId` equal exact Subagent ID and `policy: { maxDepth: 2, maxTotalChildren: 6, maxConcurrentChildren: 4 }`.

3. **`generic-agent.ts` tool schema & local guard**: `generic-agent` adapter logic is large; test pure tool-definition builder OR run adapter with fake `ctx` and mocked chat client? Check how existing tests test `generic-agent` tools (grep `tests/unit` for `delegate_subtask` — reuse the exact existing test harness from P37 tests! Run `grep -rn "delegate_subtask" tests/` before writing this step and mirror that harness). Assert:
   - With `delegationSubagentsOnly: true` and 1 candidate, model emits tool call `delegate_subtask` with `{ role: 'coding/scout', task: 'x' }` (no `agent_id`) → tool result has `errorCode: 'delegation_not_allowed'` and `hook.delegateSubtask` spy NOT called; model then sends valid `{ agent_id: allowedId, task: 'x' }` → hook called and second assistant reply finishes.

4. **`pi-worker.ts` fallback**: existing `pi-worker` unit tests (grep `pi-worker` in `tests/unit`) construct adapter with `fallbackAdapter` spy — mirror that construction, pass `ctx` with `delegation` set and empty `role.mcp_tools` → `fallbackAdapter.execute` called and `piBinary` spawn NOT invoked, event includes `delegation_requires_generic_loop`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test dist/tests/unit/assistant-subagent-delegation.test.js`
Expected: FAIL (`delegation-runtime.ts` missing, chat `opts.delegationTargetMode` undefined, `pi-worker` ignores `ctx.delegation`).

- [ ] **Step 3: Implement delegation factory, engine/team wiring, tool schema and pi fallback**

Implement per details above (creating `dispatcher/core/dispatcher/delegation-runtime.ts` for the hook factory and budget/target logic). Verify `DispatchRequest` has `wait_seconds` and `agent_id` (we saw `task_contract`, `wait_seconds`, `agent_id` in `execution-fabric-service.ts:303-312` — yes). Check `child.summary` return field in Core branch against existing Pro return block (lines 2430-2450 of engine) and use the same summary/result mapping (`delRes.child_task` vs Core `childView` both come from `dispatchTask` summary views — Pro `delRes.child_task` has `run_id`, `status`, `summary`, `result` fields; mirror exact mapping).

- [ ] **Step 4: Run new test GREEN + existing team/delegation/pi regressions**

Run: `npm run build` then `node --test` on `dist/tests/unit/assistant-subagent-delegation.test.js`, `dist/tests/unit/daily-assistant-policy.test.js`, and grep-discovered suites referencing `delegate_subtask`, `p37`, `agent-team` / `p38-agent-teams`, `pi-worker`.
Expected: all PASS. Fix `task-execution-engine.ts` other call sites (~line 1493 `narrowRoleMcpTools` in pre-check) if any independent-MCP test there fails; run `tests/unit/agent-registry.test.js` too.

- [ ] **Step 5: Add new test(s) to `SECURITY_TEST_FILES` and commit**

```bash
git add dispatcher/core/types.ts dispatcher/core/dispatcher/delegation-runtime.ts dispatcher/core/dispatcher/task-execution-engine.ts dispatcher/core/dispatcher.ts dispatcher/core/agent-team-service.ts dispatcher/adapters/generic-agent.ts dispatcher/adapters/pi-worker.ts tests/unit/assistant-subagent-delegation.test.ts scripts/run-tests.mjs
git commit -m "feat(delegation): enable whitelisted subagent delegation in assistant chat with Core fallback"
```

---

### Task 6: Frontend Domain Policy, API Client & Shared Agent Config Components

**Files:**
- Modify: `web/src/lib/api.ts` (`AgentSummary`, `RoleGroupSummary`, `api` methods `:503-528` region)
- Modify: `web/src/lib/domain-normalizers.ts` (`isDailyChatAgent`, `chatAgentLabel` region `:120+` — keep existing exports)
- Modify: `web/src/features/agents/agent-lifecycle.ts` (policy)
- Create: `web/src/features/agents/AgentConfigForm.tsx`
- Create: `web/src/features/agents/SkillEditorModal.tsx`
- Create: `web/src/features/agents/McpServerFormModal.tsx`
- Create: `web/src/features/agents/MemoryPanel.tsx` (extract memory state/JSX logic from current `AgentsWorkbench.tsx` `:569-601` into self-contained component keyed by `namespace` prop; `onSaved` callback optional)
- Modify: `web/src/styles/shell.css` (minimal form/modal/pill styles reusing existing classes; check existing modal/drawer classes first with `grep -n "modal\|drawer" web/src/styles/shell.css | head` — reuse existing modal overlay classes if present before adding new CSS)
- Test: `tests/unit/agent-workbench-domain.test.ts` (create, pure VM loader pattern from `dashboard-v3-agent-lifecycle.test.ts`)
- Modify: `tests/unit/dashboard-v3-agent-lifecycle.test.ts` (update built-in policy expectations)
- Modify: `scripts/run-tests.mjs`

**Interfaces:**
- `api.ts` types & methods (`apiJson` helper exists in file — mirror existing `upsertAgent`/`putAgentMemory` wrappers):
  - Extend `AgentSummary` with optional: `soul?: string` (only from detail endpoint, harmless in summary), `has_custom_soul?: boolean`, `has_local_override?: boolean`, `delegation_enabled?: boolean`, `allowed_subagents?: string[]`, `data_policy?: 'local_only'|'cloud_allowed'`, `persona_overlay?: string`, `memory_namespace?: string`, `reasoning_style?: string`, `model_tier?: string`, `preferred_worker?: string`, `network_scope?: 'local_only'|'any'`, `allowed_workflows?: string[]`, `mcp_tools?: Array<{ server: string; allow: string[] }>` (check which already exist on `AgentSummary` first — merge, do not redeclare duplicate keys).
  - Extend `RoleGroupSummary` (`:117-130`): add optional `title?: string`, `enabled?: boolean`, `default_adapter?: string`, `default_sandbox_profile?: string`, and extend `roles` element type with `enabled?: boolean`, `groupEnabled?: boolean`, `effectiveEnabled?: boolean`, `source?: string`, `adapter?: string`, `worker_id?: string | null`, `allowed_workers?: string[] | null`, `default_worker?: string | null`, `data_policy?: string`, `permission_tier?: string`, `tools?: string[]`, `mcp_tools?: Array<{ server: string; allow: string[] }>`, `soulContent?: string`, `timeout_seconds?: number`, `max_turns?: number`, `allow_nested_subagents?: boolean`, `result_schema?: string`.
  - Add `AgentConfigDetail` interface (fields from `GET /api/agents/:id` `{ agent }`: all editable fields + `id`, `role`, `version`, `owner`, `source`, `chat_exposure`, `has_local_override`, `effective_data_policy`).
  - Add/extend `api` methods:
    - `getAgentsCatalog`: update return type to `apiJson<{ agents?: AgentSummary[]; tombstoned_agent_ids?: string[] }>('/api/agents/catalog')`.
    - `getAgentConfig: (id: string) => apiJson<{ agent: AgentConfigDetail }>(\`/api/agents/\${encodeURIComponent(id)}\`)`
    - `upsertAgent` (existing `:503`): extend body param type to include `soul?: string | null`, `data_policy?: 'local_only'|'cloud_allowed'|null`, `delegation_enabled?: boolean | null`, `allowed_subagents?: string[] | null`, `network_scope?: 'local_only'|'any'|null`, `preferred_worker?: string`, `enabled?: boolean`; check its HTTP method (existing uses PUT or POST — mirror existing implementation). Also add `createAgent: (body: Record<string, unknown>) => apiJson('/api/agents', { method: 'POST', body: JSON.stringify(body) })` — read existing `upsertAgent` body to copy exact headers/helper (`apiJson` signature in this file: check how `apiJson` is called for POST/PUT in `api.ts` and copy exact convention).
    - `restoreAgentDefault: (id: string) => apiJson(\`/api/agents/\${encodeURIComponent(id)}/restore-default\`, { method: 'POST' })` (use file's POST helper convention).
    - `createRole: (body: Record<string, unknown>) => apiJson('/api/roles', ...POST...)`
    - `saveRole: (group: string, name: string, body: Record<string, unknown>) => apiJson(\`/api/roles/\${encodeURIComponent(group)}/\${encodeURIComponent(name)}\`, ...PUT...)`
    - `patchRoleEnabled: (group: string, name: string, enabled: boolean) => apiJson(\`/api/roles/\${...}/\${...}\`, ...PATCH body { enabled }...)` — verify `PATCH /api/roles/:group/:name` body field name in `roles-workers.ts` (read lines 348-365 to check `body.enabled` vs `body.enable`).
    - `deleteRole: (group: string, name: string) => apiJson(..., DELETE)` — note `apiJson` must surface backend error message/code on non-2xx; check `apiJson` throws `Error` with server `error.message` (read `apiJson` implementation at top of `api.ts`; if it only throws generic `HTTP 409`, improve `apiJson` error extraction to include `body.error.message` and attach `(err as any).code = body.error.code`, `(err as any).references = body.error.references` — helps UI show `role_in_use` references and `data_policy_violation` server names!).
    - `restoreRole: (group: string, name: string) => apiJson(\`/api/roles/\${...}/\${...}/restore-default\`, POST)`
    - `createGroup`, `saveGroup`/`patchGroup` (`PATCH /api/groups/:id` with `{ enabled }` — check `roles-workers.ts:163-194` for PATCH body shape), `deleteGroup`, `restoreGroup` (`POST /api/groups/:id/restore-default`). Also add `updateGroup` via `PATCH` or `PUT` — verify Group PATCH supports `title`/`description` edit or only `enabled`: read `roles-workers.ts:163-194` in Step 3 and expose matching fields; if PATCH only supports `enabled`, Group edit form edits title/description via re-create? Do not break — Group form supports create + rename/edit description only if backend supports it; check and state supported fields in modal.
    - `saveSkill: (domain: string, name: string, body: Record<string, unknown>) => apiJson(\`/api/skills/\${encodeURIComponent(domain)}/\${encodeURIComponent(name)}\`, PUT)` and `getSkillDetail: (id: string) => apiJson(\`/api/skills/\${id.split('/').map(encodeURIComponent).join('/')}\`)` (returns `{ skill: { id, name, description, required_tools, optional_mcp_servers, tags, content, source } }`) and `deleteSkill: (domain: string, name: string)` (DELETE).
    - `saveMcpServer: (id: string, body: Record<string, unknown>) => PUT /api/mcp-servers/:id`, `updateMcpServer: (id, body) => PATCH /api/mcp-servers/:id`, `deleteMcpServer: (id) => DELETE`, `testMcpServer: (id) => POST /api/mcp-servers/:id/test` — verify exact route paths & body fields in `roles-workers.ts:849-961` (grep `mcp-servers` in that file for exact paths, e.g. `:id/test` vs `/test`).
  - Also add pure helper `partitionAgentsByExposure(agents: AgentSummary[]): { assistants: AgentSummary[]; subagents: AgentSummary[] }` in `domain-normalizers.ts` (assistants = `chat_exposure === 'assistant'` regardless of `effective_enabled` so disabled assistants still show in management tab; subagents = `chat_exposure !== 'assistant'` — i.e. `'subagent'` or legacy undefined non-assistant? Catalog always sets `chat_exposure`; use `a.chat_exposure === 'subagent'` for subagents so unexposed legacy undefined doesn't vanish silently — catalog guarantees `assistant` or `subagent`, so `partitionAgentsByExposure` split `a.chat_exposure === 'assistant'` vs else into subagents list is fine; pin: assistants = `chat_exposure === 'assistant'`, subagents = `chat_exposure !== 'assistant'`).

- `agent-lifecycle.ts` `getAgentActionPolicy(agent)` returns `{ canChat, canEdit, canSave, canDelete, canResetDefault, reason }` (add `canResetDefault` boolean):
  - `general-assistant` (`agent.id === 'general-assistant'`): `{ canChat: enabled, canEdit: true, canSave: true, canDelete: false, canResetDefault: true, reason: zh? reason string plain language (file uses plain string message — keep string) }`.
  - `chat_exposure === 'subagent'` OR system `builtin:`/`role:`: `{ canChat: false, canEdit: true, canSave: true, canDelete: true, canResetDefault: true, reason: '子 Agent 仅可被其他 Agent、团队或工作流调用，不可直接对话' }` (system `builtin:`/`role:` delete = tombstone, UI confirm text explains recoverable; all custom subagents also `canDelete: true`).
  - Local `assistant`: `{ canChat: enabled, canEdit: true, canSave: true, canDelete: true, canResetDefault: false, reason: ... }`.
  - Update `requestAgentDeletion` in `agent-lifecycle.ts` if it checks `canDelete` — it still works; verify `dashboard-v3-agent-lifecycle.test.ts` updated to assert `builtin:coding/scout` now `canEdit === true`, `canDelete === true`, `canChat === false`, and `general-assistant` `canDelete === false`, `canChat === true`.

- Shared components (all accept `lang` or `zh: boolean` prop matching Workbench convention — pass `zh: boolean` from panels):
  - `MemoryPanel({ namespace, zh, onNotice }: { namespace: string; zh: boolean; onNotice?: (tone: 'ok'|'err'|'accent', text: string) => void })` — internal `useEffect` loads `api.getAgentMemory(namespace)` when `namespace` non-empty (`kind` filter buttons all/episodic/semantic/cursor, list entries with key/kind/summary, add key + kind + value textarea calling `api.putAgentMemory`, delete key via `api.deleteAgentMemory`, clear-all via `api.clearAgentMemory` with `window.confirm` — check exact `api.ts` memory method names at `:513-528` and reuse them). When `namespace` empty render hint `未启用记忆命名空间（自动沉淀已关闭）`.
  - `SkillEditorModal({ zh, initialSkillId?, skills, onClose, onSaved }: ...)`:
    - Fields: domain select/input (default `custom`), name slug input (disabled when editing), displayName (`name` in frontmatter), description, body textarea (`content` body), `required_tools` comma-separated input, `tags` comma-separated input.
    - When `initialSkillId` provided: `useEffect` calls `api.getSkillDetail(initialSkillId)` to prefill `description`, `body` (`skill.content`), `required_tools` (`skill.required_tools.join(', ')`), `tags`, `displayName` (`skill.name`), and derive `domain`/`name` from split `/`.
    - Save calls `api.saveSkill(domain, name, { description, body, displayName, required_tools: csvToArray(requiredTools), tags: csvToArray(tags), optional_mcp_servers: ... })`; shows error message on failure; on success calls `onSaved()` and `onClose()`.
  - `McpServerFormModal({ zh, serverId?, mcpServers, onClose, onSaved })`:
    - Load existing server config if editing from `mcpServers` prop (`McpServerSummary` — check fields available in `api.ts` `McpServerSummary`; `GET /api/mcp-servers` list item includes transport/command/args/url/network_policy etc. per `mcp_servers.yaml`; if list omits env values, keep blank secret fields on edit and omit blank secret keys from payload so backend preserves existing — verify `PUT/PATCH /api/mcp-servers/:id` merge behavior in `roles-workers.ts:849-961` and use PATCH for partial edits of existing servers so omitted fields are preserved!). Fields: id (disabled on edit), transport (`stdio` | `streamable_http` — read exact `McpTransportType` enum values from `dispatcher/core/mcp-client-pool.ts` or `roles-workers.ts` import and use those exact enum strings!), command, args (space/newline separated → array), url, network_policy (`local_only` / `allow_egress`), enabled checkbox, timeout fields if simple. Buttons: `保存` (POST/PUT new or PATCH existing per route capability), `测试连接` (calls `api.testMcpServer(id)` after saving or on saved server; displays returned status/tools count), `删除` (when editing, confirm + `api.deleteMcpServer(id)`).
  - `AgentConfigForm.tsx` — controlled form component with props:
    ```ts
    export interface AgentFormSubmitValues {
      id: string; role: string; description: string; enabled: boolean;
      chat_exposure: 'assistant' | 'subagent';
      soul: string; persona_overlay: string;
      skills: string[]; mcp_tools: Array<{ server: string; allow: string[] }>;
      memory_namespace: string; reasoning_style: string; model_tier: string;
      focus_bias: string[]; preferred_worker: string;
      network_scope: 'local_only' | 'any' | '';
      data_policy: 'local_only' | 'cloud_allowed';
      allowed_workflows: string[];
      delegation_enabled: boolean;
      whitelistMode: 'all' | 'selected';
      allowed_subagents?: string[];
    }
    AgentConfigForm(props: {
      mode: 'assistant' | 'subagent'; // maps chat_exposure fixed
      initialId?: string;             // when set -> edit (ID input readonly); undefined -> create
      initial: Partial<AgentConfigDetail> | null;
      baselineSoulContent?: string;   // role soulContent for "从 Role SOUL 导入"
      roles: RoleGroupSummary[];      // flatten roles for role <select>
      skills: SharedSkillSummary[];
      mcpServers: McpServerSummary[];
      subagentOptions: Array<{ id: string; description?: string }>;
      workflows: WorkflowCatalogSummary[];
      zh: boolean;
      busy?: boolean;
      onCancel: () => void;
      onSubmit: (values: AgentFormSubmitValues) => void;
    })
    ```
    - Behavior details:
      - `id` input regex hint `小写字母开头，仅限 a-z 0-9 _ -` when creating; readOnly when editing or when `initialId` system.
      - `role` `<select>` from all roles across `roles` groups; for `mode === 'subagent'` label `绑定 Role 蓝图`; for `assistant` label `运行基线 / 模板来源` with help text `独立助手使用下方自有 Soul、Skill 与 MCP 配置；此处提供安全沙箱与默认 Worker 基线`. Changing `role` select updates `baselineSoulContent` locally (`roleOptions` lookup `soulContent`) and does NOT overwrite user's edited `soul` textarea automatically (only via explicit `从当前 Role SOUL 导入` button).
      - `soul` textarea (`rows={8}`, maxLength 12000) with char count + buttons `从当前 Role SOUL 导入` (sets `soul` to current role's `soulContent`) and `清空（回退 Role 默认 SOUL）` (sets `soul` to `''`). Placeholder `留空则继承所选 Role 的 SOUL.md；填写完整人格指令则替代 Role SOUL。`
      - `persona_overlay` small textarea (`附加微调（可选，≤2000 字）`).
      - `skills` multi-checkbox list (scrollable box) + `查看/新建 Skill` button opening `SkillEditorModal` (`onSaved` triggers `onRefreshCatalogs` or re-fetch skills via `api.getSkills()` inside component so newly created skill immediately appears and is checked — pass optional `onCatalogsChanged?: () => void` and also update local list or lift skill list state: simplest: `AgentConfigForm` receives `skills` prop and `onCatalogsChanged` callback that parent wires to refresh `api.getSkills()` state). Each skill row shows `id` + `name` + title tooltip of description.
      - `mcp_tools` bindings editor: list of current bindings with `server` label and editable `allow` text input (comma separated, `*` = all tools), remove button; add-server `<select>` of unbound global servers + `添加` button (default `allow: ['*']`); `新增 MCP Server` button opens `McpServerFormModal`; `管理 MCP` button for selected/editing server. Show warning inline when `data_policy === 'local_only'` and a selected server has `network_policy !== 'local_only'` (look up `network_policy` on `mcpServers` items — if field absent on summary type add optional `network_policy?: string` to `McpServerSummary` since backend returns it).
      - `data_policy` select (`local_only` / `cloud_allowed`) + `network_scope` select (`''` 默认 / `local_only` / `any` — when `data_policy === 'local_only'` disable `'any'` option or force `'local_only'`).
      - Memory section: `memory_namespace` input + `MemoryPanel` rendered when `editId` exists (so newly typed namespace can be loaded via a `加载/查看该空间记忆` button setting active memory ns state).
      - Delegation section rendered **only when `mode === 'assistant'`**:
        - `delegation_enabled` checkbox `允许在日常对话中调用子 Agent`.
        - When enabled: radio `全部可用子 Agent` (`whitelistMode: 'all'`) vs `指定白名单` (`whitelistMode: 'selected'`), and when `selected` render checkbox list from `subagentOptions` bound to `allowed_subagents` array (if user checks none in selected mode → submit `allowed_subagents: []` which backend treats as no delegation tool — show hint).
      - Advanced collapsible `<details>`: `preferred_worker`, `reasoning_style`, `model_tier`, `focus_bias` (comma separated), `allowed_workflows` checkboxes.
      - Buttons `保存` (calls `onSubmit` building `AgentFormSubmitValues` with `allowed_subagents: whitelistMode === 'all' ? undefined : allowed_subagents` — type `allowed_subagents?: string[]` in `AgentFormSubmitValues` so undefined = omit/all) and `取消`.

- [ ] **Step 1: Write failing pure domain/policy tests**

Create `tests/unit/agent-workbench-domain.test.ts` using the `loadPureTsModule` VM helper (for `domain-normalizers.ts`; for `agent-lifecycle.ts` which imports `./...` — check `agent-lifecycle.ts` imports first: if it imports from `../../lib/domain-normalizers`, VM `require` must return the loaded domain module — write a tiny VM loader `loadTsWithDeps(relPath, stubs)` supporting relative require via map, or extend existing pattern with `require` mapping `{ '../../lib/domain-normalizers': loadPureTsModule(...) }`).
Assertions:
- `partitionAgentsByExposure([assistant, subagent, builtinSub])` → `assistants` only `assistant`, `subagents` contains `subagent` and `builtinSub`.
- `getAgentActionPolicy` matrix:
  - `builtin:coding/scout` (`chat_exposure: 'subagent'`, `source: 'builtin_role'`, enabled) → `canChat false`, `canEdit true`, `canSave true`, `canDelete true`, `canResetDefault true`.
  - `general-assistant` (`chat_exposure: 'assistant'`) → `canChat true`, `canEdit true`, `canDelete false`, `canResetDefault true`.
  - custom local subagent (`id: 'audit_sub'`, `chat_exposure: 'subagent'`, `source: 'local_registry'`, enabled) → `canChat false`, `canDelete true`, `canEdit true`.
  - disabled custom assistant → `canChat false`, `canEdit true`, `canDelete true`.
- Update `tests/unit/dashboard-v3-agent-lifecycle.test.ts` to match new policy and add `csvToArray` / whitelist payload pure helper tests if exported from `domain-normalizers.ts` (export `buildAgentUpsertBody(values)` pure mapper from a pure TS module e.g. `web/src/features/agents/agent-form-payload.ts` with NO imports so VM test loads it cleanly! **Pin this**: create pure `web/src/features/agents/agent-form-payload.ts` exporting `agentDetailToFormValues(detail: Partial<AgentConfigDetail> & { id?: string; role?: string }, mode: 'assistant'|'subagent')` and `formValuesToUpsertBody(v: AgentFormSubmitValues, isEdit: boolean): Record<string, unknown>` — test it directly via VM loader with zero import stubs!).

`formValuesToUpsertBody` pinned rules (test these):
- `chat_exposure` = `mode`-derived value passed in `v.chat_exposure`.
- `soul`: `v.soul.trim() || null` when `isEdit`, else (`trim() || undefined` omitted on create).
- `mcp_tools`: always array (including `[]`) so clearing MCP on save disables MCP.
- `skills`: array (`[]` clears).
- `allowed_subagents`: `v.allowed_subagents` when array (including `[]`), `null` on edit when `undefined` (clears whitelist back to all on edit!), omitted on create when `undefined`.
- `memory_namespace`: `v.memory_namespace.trim() || null`? Backend route treats empty string as clear — `v.memory_namespace.trim()` is fine (route converts `''` to `''` → `upsertAgent` clears; ensure route handles `''` clear consistently — in Task 2 route `memory_namespace` passes `''` string and `upsertAgent` omits/clears it).
- `delegation_enabled`: boolean always.
- `data_policy`: `v.data_policy`.

- [ ] **Step 2: Run pure tests to verify RED**

Run: `npm run build && node --test dist/tests/unit/agent-workbench-domain.test.js`
Expected: FAIL (`agent-form-payload.ts` missing, policy `canEdit` still false).

- [ ] **Step 3: Implement pure mapper, API client, policy and shared components**

First read exact snippets needed so implementation matches real code (do not guess):
- `sed -n '1,60p' web/src/lib/api.ts` and `grep -n "upsertAgent\|deleteAgent\|putAgentMemory\|deleteAgentMemory\|clearAgentMemory" -A 12 web/src/lib/api.ts` → copy exact `apiJson` options style.
- `sed -n '144,196p;345,375p;845,965p' dispatcher/web/routes/roles-workers.ts` → exact Group PATCH/DELETE, Role PATCH, and MCP server route paths & body fields.
- `grep -n "McpTransportType\|transport:" dispatcher/core/mcp-client-pool.ts | head -10` → exact transport enum strings (`stdio` and what HTTP enum value is — use exact).
- Current `AgentsWorkbench.tsx` memory handlers (`grep -n "Mem\|memory" web/src/features/agents/AgentsWorkbench.tsx | head -30`) → move working calls into `MemoryPanel.tsx` using exact existing `api` method signatures.

Then implement files in Interfaces list. Ensure `AgentFormSubmitValues` and pure mapper are exported from pure `agent-form-payload.ts` (no Preact import in that pure file) while `AgentConfigForm.tsx` imports the type from it. `Shell.css` styles: add `.agent-form-grid`, `.skill-pick-list`, `.mcp-binding-row` simple rules consistent with existing tokens (CSS variables like `var(--border)` etc. — grep top of `shell.css` for variable names and use existing variables, plus dark-compatible colors).

- [ ] **Step 4: Run tests and web typecheck/build GREEN**

Run: `npm run typecheck:web && npm run build:web && npm run build && node --test dist/tests/unit/agent-workbench-domain.test.js dist/tests/unit/dashboard-v3-agent-lifecycle.test.js dist/tests/unit/daily-chat-domain.test.js`
Expected: all PASS.

- [ ] **Step 5: Add `agent-workbench-domain.test.ts` to `SECURITY_TEST_FILES` and commit**

```bash
git add web/src/lib/api.ts web/src/lib/domain-normalizers.ts web/src/features/agents/agent-lifecycle.ts web/src/features/agents/agent-form-payload.ts web/src/features/agents/AgentConfigForm.tsx web/src/features/agents/SkillEditorModal.tsx web/src/features/agents/McpServerFormModal.tsx web/src/features/agents/MemoryPanel.tsx web/src/styles/shell.css tests/unit/agent-workbench-domain.test.ts tests/unit/dashboard-v3-agent-lifecycle.test.ts scripts/run-tests.mjs
git commit -m "feat(dashboard): add agent config form, skill/mcp editors and updated agent action policy"
```

---

### Task 7: Workbench 5-Tab Rebuild & Chat Integration (`child_runs`, Empty Assistant Guard)

**Files:**
- Create: `web/src/features/agents/AssistantsPanel.tsx`
- Create: `web/src/features/agents/SubagentsPanel.tsx`
- Create: `web/src/features/agents/RolesPanel.tsx`
- Create: `web/src/features/agents/TeamsPanel.tsx`
- Create: `web/src/features/agents/SchedulesPanel.tsx`
- Modify (rewrite as thin shell): `web/src/features/agents/AgentsWorkbench.tsx`
- Modify: `web/src/App.tsx` (`handleOmniSubmit` `:285-336`, `<ConversationStage>` props `:605-625`, `<AgentsWorkbench>` `:647-666`)
- Modify: `web/src/components/ConversationStage.tsx` (`ConversationStageProps` `:22-46`, message bubble render — grep `msg-bubble` in `ConversationStage.tsx` to locate map loop)
- Modify: `web/src/features/chat/OmniComposer.tsx` (props, agent selector & submit disabled state)
- Modify: `web/src/lib/api.ts` (`ChatMessageItem` — find interface via grep `interface ChatMessageItem`; add `child_runs` field; `sendChatMessage` response type add `child_runs?: ChatMessageItem['child_runs']`)
- Modify: `web/src/lib/domain-normalizers.ts` (add `attachChildRunsToLastAssistant`)
- Modify: `web/src/styles/shell.css` (`.child-run-chip`, `.subagent-chip-list` styles if needed)
- Test: `tests/unit/agent-workbench-domain.test.ts` (append pure tests for `attachChildRunsToLastAssistant` and `partitionAgentsByExposure`)

**Interfaces:**
- `AgentsWorkbench` keeps the exact existing `AgentsWorkbenchProps` signature (`lang`, `agents`, `teams`, `workflows`, `roleGroups`, `skills`, `mcpServers`, `schedules`, `onChatWithAgent`, `onRefresh`) so `App.tsx` `<AgentsWorkbench>` call site needs no new props (optionally add `initialSubTab` only if needed — default omit).
- `AgentsSubTab = 'assistants' | 'subagents' | 'roles' | 'teams' | 'schedules'` with labels `日常 Agent` | `子 Agent` | `Role 蓝图` | `团队` | `定时任务` (bilingual via `zh`: `'Daily Agents'`, `'Subagents'`, `'Role Blueprints'`, `'Teams'`, `'Schedules'`). Default subTab `'assistants'`.
- Cross-panel action intent inside `AgentsWorkbench` shell: keep state `createDraft: { kind: 'subagent' | 'assistant'; role?: string; templateRoleId?: string } | null` (or pass a callback prop `onOpenCreate` down to `SubagentsPanel`/`RolesPanel` — simple callback props typed explicitly):
  - `RolesPanel` button `派生子 Agent` on a Role `r.id` → switches shell subTab to `'subagents'` and passes `prefillCreateRoleId` to `SubagentsPanel` (via shell state `subagentPrefillRoleId` + a counter key so clicking same role twice re-triggers form open).
  - `RolesPanel` button `作为模板新建助手` → switches shell subTab to `'assistants'` and passes `assistantTemplateRoleId` to `AssistantsPanel` opening `AgentConfigForm` mode `'assistant'` pre-filled from that Role template.

- Panel props and behavior details:
  - `AssistantsPanel(props: { zh: boolean; agents: AgentSummary[]; roleGroups: RoleGroupSummary[]; skills: SharedSkillSummary[]; mcpServers: McpServerSummary[]; workflows: WorkflowCatalogSummary[]; templateRoleId?: string; templateNonce?: number; onChatWithAgent: (id: string) => void; onRefresh: () => void })`:
    - Partition `agents` via `partitionAgentsByExposure`: assistants = `chat_exposure === 'assistant'`. Split display into system general assistant (`id === 'general-assistant'`) and custom assistants (rest).
    - Toolbar: `新建日常助手` (opens form mode `'assistant'` with defaults from `agentDetailToFormValues({ id: '', role: 'general/researcher', data_policy: 'cloud_allowed' }, 'assistant')` — ensure `memory_namespace` prefill on submit: in panel `onSubmit` if `values.memory_namespace` blank set to `agent:<id>` so memory works out of the box, and keep form showing `agent:<id>` suggestion when typing ID on create).
    - Card actions: `配置` (loads full config via `api.getAgentConfig(agent.id)` → `agentDetailToFormValues(detail, 'assistant')` into form state; show loading/error notice on failure), `去对话` (only when `getAgentActionPolicy(agent).canChat` → `onChatWithAgent(agent.id)`), `恢复默认` (only `getAgentActionPolicy(agent).canResetDefault` → confirm → `api.restoreAgentDefault(id)` → `onRefresh()`), `删除` (only `canDelete` → confirm `确定删除自定义助手 ${name}？历史聊天记录将保留。` → `api.deleteAgent(id)` → `onRefresh()`). Never render `去对话` for non-`canChat` items.
    - Saving form:
      - Create (`!editingId`): `body = formValuesToUpsertBody(values, false)`; ensure `memory_namespace` default `agent:${values.id}` if blank; call `api.upsertAgent({ ...body, id: values.id, role: values.role } as ...)` — verify `upsertAgent` endpoint supports create or use `api.createAgent` (`POST /api/agents`) for create and `api.upsertAgent` (`PUT /api/agents/:id`) for edit! **Pin**: use `api.createAgent` (POST `/api/agents`, expects `id`, `role`, `owner`? — `AgentDefinitionSchema` requires `owner` and `version` defaults? Check `AgentDefinitionSchema`: `version: z.string().regex(SEMVER_RE)` required, `owner` required! `POST /api/agents` calls `registerAgent(body)` which parses `AgentDefinitionSchema` strictly — so `api.createAgent` body MUST include `version: '1.0.0'`, `owner: 'local'`, `id`, `role`, plus fields! Check existing `AgentsWorkbench` create submit around `:250-330` — mirror how it currently creates Agents so `version`/`owner` are passed the exact same way!). Use that same creation helper in `AssistantsPanel`/`SubagentsPanel` so create contract matches existing working UI.
      - Edit (`editingId`): `api.upsertAgent({ ...formValuesToUpsertBody(values, true), id: editingId, role: values.role })` (`PUT /api/agents/:id` routes system IDs to overlay and local IDs to `upsertAgent`). On error show `err.message` in panel error banner and keep form open with user input intact.
      - After save: close form (or show success banner), call `onRefresh()` and also reload local lists if panel caches anything.
  - `SubagentsPanel(props: { zh: boolean; agents: AgentSummary[]; roleGroups: RoleGroupSummary[]; skills: SharedSkillSummary[]; mcpServers: McpServerSummary[]; workflows: WorkflowCatalogSummary[]; prefillRoleId?: string; prefillNonce?: number; onRefresh: () => void })`:
    - Info banner at top: `子 Agent 属于系统执行层，不可直接对话；可由日常助手、团队或工作流调用。` (EN equivalent).
    - List `subagents = partitionAgentsByExposure(agents).subagents`. Show `builtin:`/`role:` implicit (`来源：Role 默认派生`) vs `local_registry` (`来源：自定义实例`) vs `has_local_override` (`已定制覆盖` badge). Show bound Role `role`, `has_custom_soul ? '自定义 Soul' : 'Role SOUL'`, MCP count (`(a.mcp_tools ?? []).length`), skills count (`(a.skills ?? []).length`).
    - Actions per card: `配置` (`api.getAgentConfig(a.id)` → form mode `'subagent'`, `role` select disabled for system `builtin:`/`role:` items because overlay ignores `role` change — pass `lockRole` prop or set input `disabled` when `editingSystem`), `删除` (confirm text differs: local → `确定永久删除子 Agent ...？`, system → `确定移除内置子 Agent ...？移除后可在下方“已移除的内置项”中恢复。` → `api.deleteAgent` → `onRefresh()`). NO chat button.
    - Bottom `<details>` `已移除的内置子 Agent` fed by a new fetch `api.getAgentsCatalog()` inside `SubagentsPanel` (or App passes `tombstonedAgentIds` — simplest: `SubagentsPanel` fetches `api.getAgentsCatalog()` on mount and whenever `onRefresh` completes via a local effect keyed on `agents` to read `tombstoned_agent_ids`, rendering `恢复` button per ID calling `api.restoreAgentDefault(id)` then `onRefresh()`).
  - `RolesPanel(props: { zh: boolean; roleGroups: RoleGroupSummary[]; agents: AgentSummary[]; skills: SharedSkillSummary[]; mcpServers: McpServerSummary[]; on派生Subagent: (roleId: string) => void; onTemplateAssistant: (roleId: string) => void; onRefresh: () => void })` — name callback props ASCII: `onSpawnSubagent(roleId: string): void`, `onCreateAssistantFromRole(roleId: string): void`.
    - Also fetch `/api/groups` fresh via `api.getRoleGroups()` locally on mount + after any role mutation so Role edits see `soulContent`/`source` without relying on App prop staleness (use `api.getRoleGroups()` into local state `localGroups`, falling back to `roleGroups` prop on first render before effect resolves). Similarly fetch `api.getAgentsCatalog()` for `tombstoned_role_ids`/`tombstoned_group_ids` — update `api.getRoleGroups` return type to include optional `tombstoned_role_ids?: string[]; tombstoned_group_ids?: string[]`.
    - Group management bar: list groups (title/description, enabled badge, role count), `新建分组` modal/inline form (id, title, description → `api.createGroup`), per-group buttons: `启停` (`PATCH /api/groups/:id` `{ enabled: !g.enabled }` — use verified `api` group method from Task 6), `删除` (built-in tombstone / user empty hard delete; if error `group_not_empty` show message listing group roles count and instruct deleting roles first), `新建蓝图` (preselect group). Collapsed section for `tombstoned_group_ids` with `恢复分组` (`api.restoreGroup`).
    - Role cards (grouped under group headers): show id, description, adapter, `data_policy`, `write_access`, tools/skills count, enabled switch (`api.patchRoleEnabled(group, name, enabled)`), `编辑蓝图` inline/drawer Role editor form with fields: `description`, `adapter` (`pi_worker`, `cli_worker`, `generic_agent`, `tool_worker`, `hybrid_two_stage`), `capability` (text input — optional string or `''` → `null`? Check `SaveRoleInput.capability: string | null` and POST/PUT route handling in `roles-workers.ts:196-346` — mirror how route maps `capability`), `data_policy` (`local_only`/`cloud_allowed`), `worker_id`, `allowed_workers` (comma separated), `default_worker`, `tools` (comma separated), `skills` (comma separated canonical IDs), `mcp_tools` (server + allow rows, simple JSON or row editor — reuse simple server+allow rows), `sandbox_profile` (text/select from values present in groups), `write_access` (`none`/`artifacts_only`/`workspace_write` — grep `write_access` enum values in `registry.ts` and use exact values!), `permission_tier` (`read`/`write`? — grep exact `PermissionTier` enum in `registry.ts` and use exact values!), `timeout_seconds`, `max_turns`, `allow_nested_subagents` checkbox, `enabled` checkbox, and `SOUL.md` textarea (`soulContent` required non-empty).
    - Role save: create → `api.createRole(body)` (`POST /api/roles` body shape — read `roles-workers.ts:196-275` and send exact fields it expects: `group`, `name`, `adapter`, `capability`, `soulContent`, etc.); edit → `api.saveRole(group, name, body)` (`PUT /api/roles/:group/:name`). Reload local groups + `onRefresh()`.
    - Role delete: `api.deleteRole(group, name)` → on error with code `role_in_use` (or `err.message`/`err.references`) display `被以下 Agent 引用，无法删除：${references.join(', ')}` in panel banner; on success refresh. `恢复默认` button on built-in roles (`source === 'user_override'` or built-in with override — show on all built-in roles or when `source !== 'user_created'`; simpler show `恢复默认` on all roles, for pure user role `restore-default` returns 400 so hide `恢复默认` for pure user roles whose `source` indicates user-only; check `r.source` values in `registry.ts` (`'builtin' | 'user_override' | 'user_custom'`? — grep `source:` in `registry.ts` load layers and use exact values to decide: show `恢复默认` when `r.source !== <pure-user-source>` or when ID in `tombstoned_role_ids`).
    - Collapsed `已删除的内置 Role (可恢复)` from `tombstoned_role_ids` with `恢复` button calling `api.restoreRole(group, name)` (split ID on first `/`).

- `TeamsPanel` and `SchedulesPanel`:
  - Extract existing Teams (`teams` sub-tab, `:608-731`) and Schedules (`schedules` sub-tab, `:734-829`) JSX and their related state/handlers (`newTeamName`... `schedName`... `CRON_PRESETS`) from current `AgentsWorkbench.tsx` into these two files. Props each receives: `{ zh: boolean; agents: AgentSummary[]; teams: TeamSummary[]; onRefresh: () => void }` (`SchedulesPanel` also `workflows`? Check existing schedules form fields — pass whatever props existing code reads from `AgentsWorkbench` scope, typed explicitly from `AgentsWorkbenchProps`). Preserve `getAgentActionPolicy(a).canChat` / `isAgentOptionAvailable` filters currently used by team/schedule selectors so disabled agents stay excluded and subagents can still be team members per existing behavior (verify current team member filter — earlier BUG-034 fixed disabled filtering; keep exact filter predicate from current code!). Each panel maintains its own `busy` and `notice` state (render `<notice>` banner markup copied from shell).

- `AgentsWorkbench.tsx` rewrite:
  - Holds `subTab` (default `'assistants'`), `subagentPrefillRoleId`/`Nonce`, `assistantTemplateRoleId`/`Nonce`.
  - Renders horizontal sub-tab bar using existing tab button classes from current file (copy current sub-tab nav markup/classes), then active panel, passing `agents` (full unfiltered list from props — App passes `agents={agents}` full list, keep that at `App.tsx:649`).

- Chat integration (`App.tsx`, `ConversationStage.tsx`, `OmniComposer.tsx`, `api.ts`, `domain-normalizers.ts`):
  - `ChatMessageItem` in `api.ts` (find interface via grep): add `child_runs?: Array<{ run_id: string; role: string; agent_id: string | null; status: string; summary: string | null }>` and `sendChatMessage` response type add `child_runs?: ChatMessageItem['child_runs']`. Also in `normalizeChatMessages` (in `domain-normalizers.ts`) preserve `child_runs` if present on raw item.
  - Pure `attachChildRunsToLastAssistant(messages: ChatMessageItem[], childRuns: ChatMessageItem['child_runs']): ChatMessageItem[]` in `domain-normalizers.ts`: returns `messages` unchanged if `!childRuns || childRuns.length === 0`; else finds index of LAST message with `role === 'assistant'` from end and returns new array with that item `{ ...m, child_runs: childRuns }` (no mutation). If no assistant message found → return original array.
  - In `App.tsx` `handleOmniSubmit`:
    - Before `setSending(true)`: if `payload.mode === 'agent'` and `!chatAgents.some(a => a.id === payload.agentId)` → `setSendError(lang === 'zh' ? '当前选择的日常助手不可用，请重新选择或新建助手' : 'Selected daily assistant is unavailable; choose or create an assistant first'); return;` (`chatAgents` is already derived in `App.tsx` from Task previous work — verify variable name via grep `chatAgents` in `App.tsx`).
    - After `setMessages(normalizeChatMessages(reloaded.messages))` (and in `else if (res.reply)` branch): apply `attachChildRunsToLastAssistant(msgs, res.child_runs)` so badges show immediately.
  - `ConversationStage.tsx`: in assistant message bubble rendering, below message body render `{m.child_runs && m.child_runs.length > 0 && (<div class="child-run-chip-list">{m.child_runs.map(c => <span key={c.run_id} class="child-run-chip" title={c.summary || c.run_id}>子 Agent · {c.role} · {c.status === 'succeeded' ? '✓' : c.status}</span>)}</div>)}` (only for assistant bubbles, not user bubbles — check JSX branch).
  - `OmniComposer.tsx`: when `mode === 'agent'` (default target kind) and `agents.length === 0`: render an inline notice banner inside composer `当前没有启用的日常助手` with a button `前往日常 Agent 管理` calling a new optional prop `onOpenAgentsManage?: () => void` (wired in `ConversationStage` via its existing `onSwitchWorkbench('agents')` prop) and disable text input send action (and disable submit button when `agents.length === 0` for agent mode — find `disabled` expression on send button in `OmniComposer.tsx` and add `|| (targetMode === 'agent' && agents.length === 0)` using actual variable name). `ConversationStage` already receives `onSwitchWorkbench: (wb: 'workflows' | 'agents' | 'fleet') => void` and renders `OmniComposer` — pass `onOpenAgentsManage={() => onSwitchWorkbench('agents')}`.

- [ ] **Step 1: Write failing pure tests for new helpers and append to workbench domain test**

Append to `tests/unit/agent-workbench-domain.test.ts` (loader for `domain-normalizers.ts` already present):
- `attachChildRunsToLastAssistant`: given `[{ role: 'user', ... }, { role: 'assistant', content: 'a' }]` and 1 child run → returned array new reference, index 1 has `child_runs` length 1, index 0 has NO `child_runs`, input array unmodified. Empty `childRuns: []` returns same reference.
- `normalizeChatMessages` preserves `child_runs` when raw message object has it (assert length 1 on normalized output).
- `canSubmitDailyAgentChat` (export tiny pure helper in `domain-normalizers.ts` `canSubmitDailyAgentChat(agentId: string, chatAgents: AgentSummary[]): boolean` → `chatAgents.some(a => a.id === agentId)`) → true for selected daily assistant ID, false for subagent ID or unknown/deleted assistant ID.

- [ ] **Step 2: Run pure tests RED**

Run: `npm run build && node --test dist/tests/unit/agent-workbench-domain.test.js`
Expected: FAIL (`attachChildRunsToLastAssistant` / `canSubmitDailyAgentChat` not exported).

- [ ] **Step 3: Extract Teams/Schedules panels, build Assistants/Subagents/Roles panels, wire chat**

Before coding read exact snippets:
- `grep -n "owner\|version\|registerAgent\|upsertAgent" web/src/features/agents/AgentsWorkbench.tsx | head -20` → exact create body fields used by current working Workbench.
- `sed -n '200,345p' dispatcher/web/routes/roles-workers.ts` → exact `POST /api/roles` and `PUT /api/roles/:group/:name` body fields & required fields.
- `grep -n "write_access\|permission_tier" dispatcher/core/registry.ts | head -8` and `sed -n '1,55p' dispatcher/core/registry.ts` → exact enum string values.
- `sed -n '1,60p' web/src/features/agents/agent-lifecycle.ts` and check imports in `domain-normalizers.ts` (must keep `domain-normalizers.ts` free of runtime imports so VM pure tests continue to load with zero `require` stubs — `ChatMessageItem` imported via `import type` only).

Extract Teams/Schedules logic preserving every existing handler and payload normalizer (`buildCreateTeamPayload`, `domain-normalizers` helpers). Build `AssistantsPanel`, `SubagentsPanel`, `RolesPanel` using Task 6 `AgentConfigForm` and modals. Wire `api.ts` `ChatMessageItem` & `getAgentsCatalog`/`getRoleGroups` types. Update `App.tsx`, `ConversationStage.tsx`, `OmniComposer.tsx`.

- [ ] **Step 4: Run web typecheck, build, and pure tests GREEN**

Run: `npm run typecheck && npm run build:web && npm run build && node --test dist/tests/unit/agent-workbench-domain.test.js dist/tests/unit/daily-chat-domain.test.js dist/tests/unit/chat-working-status.test.js dist/tests/unit/dashboard-v3-agent-lifecycle.test.js`
Expected: all PASS (typecheck zero errors, Vite build succeeds).

- [ ] **Step 5: Commit Task 7**

```bash
git add web/src/features/agents/ web/src/App.tsx web/src/components/ConversationStage.tsx web/src/features/chat/OmniComposer.tsx web/src/lib/api.ts web/src/lib/domain-normalizers.ts web/src/styles/shell.css tests/unit/agent-workbench-domain.test.ts
git commit -m "feat(dashboard): rebuild agents workbench into five layered tabs and show subagent run badges"
```

---

### Task 8: Full Regression Sweep, Docs, Local Deployment & Real Chrome Acceptance

**Files:**
- Modify: any remaining backend/frontend tests broken by intentional contract changes (grep targets listed in Step 1).
- Modify: `docs/dev/bug-tracker.md`, `docs/dev/roadmap.md`
- Verify: `scripts/run-tests.mjs` `SECURITY_TEST_FILES` contains all 6 new unit suites from Tasks 1–6 (`agent-overlay-and-hierarchy`, `agent-hierarchy-routes`, `role-blueprint-crud-and-tombstone`, `skills-crud-api`, `assistant-subagent-delegation`, `agent-workbench-domain`) — `agent-workbench-domain.test.ts` already added in Task 6.

- [ ] **Step 1: Run full automated suites and repair intentional-contract test fallout**

Run `npm run typecheck`, `npm run build`, `npm test` (full). For failures caused by the deliberate contract changes listed in spec §11, update tests to assert the new intended contract (do NOT change new implementation back to old behavior):
- Grep `tests/` for: `reserved namespace`, `Cannot delete built-in`, `Disable it instead`, `narrowRoleMcpTools` / MCP outside role error, `persona_overlay` / `mcp_tools` validation expecting old role cap on local `chat_exposure: 'assistant'` agents, `canDelete === false` / `canEdit === false` on built-ins.
- Note P36.1 / P39.1 tests testing **implicit** `builtin:<role>` un-overridden behavior must still pass (implicit entries keep `independent: false` — verify tests use implicit entries or `registerAgent` local path with fields exceeding Role cap: local `registerAgent`/`upsertAgent` intentionally allows independent MCP/skills now; only implicit un-overridden subagents stay narrowed).
- Run `npm run test:security` after `npm test` is green.

- [ ] **Step 2: Verify `git diff --check`, security allowlist completeness and service state**

Run:
```bash
git diff --check
for f in agent-overlay-and-hierarchy agent-hierarchy-routes role-blueprint-crud-and-tombstone skills-crud-api assistant-subagent-delegation agent-workbench-domain; do grep -q "$f" scripts/run-tests.mjs || echo "MISSING $f"; done
```
Expected: no `MISSING` output; diff check exit 0.

- [ ] **Step 3: Update bug tracker and roadmap change log**

In `docs/dev/bug-tracker.md`:
- Add overview row + detail section `BUG-037` (P1, `Fixed`): Role 蓝图在新 Dashboard 只读、内置子 Agent 不可增删改、自定义助手 Soul/MCP/Skill 受 Role 上限约束且 `general-assistant` 不可配置，日常聊天无法自主委派子 Agent。Record fix summary + files (`agent-registry.ts`, `agent-overlays.yaml` overlay store, `role-manager.ts`, `user-skill-store.ts`, `delegation-runtime.ts`, `AgentsWorkbench.tsx` 5-tab panels).
- Add verification row at top of Section 3 with real final `npm test` / `npm run test:security` pass/fail/skip counts and Computer Use evidence.

In `docs/dev/roadmap.md` Change log (top row under table header): add `2026-12-27` entry `Two-Layer Agent Hierarchy, Role/Subagent CRUD & Daily Subagent Delegation — Complete (BUG-037)` summarizing changes and real test counts; Deferred column lists only remaining minor non-blockers (if any found during review).

- [ ] **Step 4: Deploy build to local mac-m5 and restart KDK/Web services**

- Run `npm run build` on main working tree (after merging or applying feature branch — follow same merge flow approved at closeout; ensure `dist/web` contains the latest Vite bundle).
- Restart local services using project's established method on this machine (check how running services were started: `ps aux | grep -E "kdk|vite" | grep -v grep` and inspect `scripts/` launchd/service helpers — previously restarted via project's `kdk serve` / web server launch method; verify after restart):
  - `curl -sf http://127.0.0.1:8790/health` returns `"ok": true`
  - `curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:8787/` returns `200` and serves the newly hashed `assets/app-*.js` (compare filename with `dist/web/index.html`).
- Before mutating real user data, record baseline via read-only GETs: current `general-assistant` config (`GET /api/agents/general-assistant`), current `builtin:coding/scout` config (`GET /api/agents/builtin%3Acoding%2Fscout`), baseline threads/teams/schedules counts.

- [ ] **Step 5: Real Chrome Computer Use end-to-end acceptance (`mcp__kimi-cu__js` on `http://127.0.0.1:8787/`)**

Use Computer Use to drive real Chrome on the live Dashboard and verify each item (take DOM snapshots / `evaluate` to assert exact text & states):

1. **5 tabs present**: 智能体与团队 page shows sub-tabs `日常 Agent`, `子 Agent`, `Role 蓝图`, `团队`, `定时任务`. `日常 Agent` tab shows `general-assistant` card and NO `builtin:` cards; team and schedules tabs render existing data without errors.
2. **`general-assistant` Soul edit + reset**: open `general-assistant` 配置, verify `GET` prefill loaded, set Soul to `你是测试通用助手。无论用户问什么都只回复“三字真言”。` and save. Go to 日常 chat (`chat` workbench), verify selector shows `通用助手（日常对话）` and does NOT list any `builtin:` or `role:` options; send a message and confirm reply contains `三字真言` (or Soul rule is obeyed). Then restore default via `恢复默认` and confirm `soul` cleared back to Role default (`GET /api/agents/general-assistant` has no custom `soul`).
3. **Custom assistant full config**: create custom assistant `e2e_daily_helper` (`我的验收助手`) from blank/default with Soul `你是验收助手。需要探查代码时调用子 Agent。`, `data_policy: cloud_allowed` (or `local_only` matching model backend availability on mac-m5 — on mac-m5 local model backend `omlx` is available so either works; choose working backend/model tier used by `general-assistant`), `memory_namespace` prefilled `agent:e2e_daily_helper`, add a memory entry `偏好颜色: 珊瑚橙`, whitelist `指定白名单` containing only one fast Subagent (e.g. `builtin:coding/scout` or a newly created fast subagent). Save → appears in 日常 Agent cards AND in daily chat selector. Verify another unselected subagent is NOT in its `allowed_subagents`.
4. **Subagent layer CRUD & tombstone**:
   - In `子 Agent` tab create custom Subagent `e2e_code_sub` bound to a Role with custom Soul override (`soul` set), `memory_namespace` `agent:e2e_code_sub`; verify it appears in `子 Agent` list and NOT in daily chat selector; direct `POST /api/agent-chat/send` (`target_kind: 'agent'`, `target_id: 'e2e_code_sub'`) via page `fetch` returns HTTP 403 and `error.code === 'agent_is_subagent_only'`, and threads count unchanged.
   - Edit a `builtin:` subagent description via UI `配置` → saved (`has_local_override` badge appears).
   - Delete that `builtin:` subagent via UI → disappears from active cards, appears in `已移除的内置子 Agent` list; click `恢复` → back in active cards. Clean restore its description via `恢复默认` so `has_local_override` false.
5. **Role blueprint CRUD & tombstone**:
   - In `Role 蓝图` tab create a test group `e2e_grp` and Role `e2e_role` with custom SOUL.md (`e2e soul v1`) and `allow_nested_subagents` false. Edit Role → change SOUL.md to `e2e soul v2`, save → re-open shows `e2e soul v2` and API `GET /api/groups` reflects it.
   - Click `派生子 Agent` on `e2e_role` → lands on `子 Agent` create form with Role preselected; save as `e2e_role_sub` → appears in 子 Agent list.
   - Attempt to delete Role `e2e_role` while `e2e_role_sub` references it → UI shows 409 `role_in_use` error listing `e2e_role_sub` and Role remains. Delete `e2e_role_sub` first (then delete `e2e_role` → gone from active Roles; also test a built-in Role tombstone on a non-critical unused built-in Role? Safer: tombstone test role covers flow; for built-in Role tombstone verify API directly on `coding/tester` only if not referenced, then immediately `restore-default` — use API `DELETE /api/roles/coding/tester` + `POST /api/roles/coding/tester/restore-default` via page `fetch` after confirming zero `listAgents` references to `coding/tester`, or skip live built-in Role tombstone if referenced and rely on automated tests). Prefer live test on built-in group/role only when 0 references confirmed via `GET /api/agents/catalog`.
6. **Live subagent delegation in daily chat**:
   - Chat with `e2e_daily_helper` (or `general-assistant` with whitelist set to a single subagent, then reset `general-assistant` afterwards): send a prompt explicitly requesting delegation, e.g. `请使用子 Agent 工具调用我授权的子 Agent 检查当前目录包含哪些顶级文件，并把结果总结给我。`
   - Verify: assistant reply eventually returns (timeout allowance up to 3 minutes for local model tool loop); `child_runs` badges render under assistant bubble (`.child-run-chip-list` / `.child-run-chip` present); backend check confirms child task row with `audit_context.parentRunId` and `agent_id` matching the whitelisted Subagent (query via `GET /api/agents/runs?...` or task detail API / `stateStore` read script — read-only).
   - Also verify out-of-whitelist safety: configure `allowed_subagents` to ONLY a subagent that is NOT triggered for an unrelated query or test via API unit-proven whitelist already covered in Task 5.
7. **MCP and Skill CRUD in UI**:
   - Open Skill manager modal in Agent config form → create user Skill `custom/e2e_skill` with `required_tools: read` → appears in skill checkboxes and `GET /api/skills` → delete it via API after removing from form (or Skill manager delete button) and verify gone.
   - Open `McpServerFormModal` from `AgentConfigForm` → create a local stdio MCP server entry pointing to `node` with harmless args (or `npx -y @modelcontextprotocol/server-everything` only if already cached; do NOT trigger 5-minute downloads — use a tiny local mock stdio MCP script written to `/tmp/kdk-e2e-mcp.mjs` implementing JSON-RPC `initialize` and `tools/list` returning one dummy tool if testing connection, OR create without auto-test and verify saved in list, then delete via UI modal `删除`). Keep network/time bounded.
8. **Cleanup to baseline & verify zero leftovers**:
   - Delete `e2e_daily_helper`, `e2e_code_sub`, `e2e_role_sub`, `e2e_role`, group `e2e_grp`, user skill `custom/e2e_skill`, test MCP server entry; clear test memory namespaces (`agent:e2e_daily_helper`, `agent:e2e_code_sub`); restore `general-assistant` default (`POST /api/agents/general-assistant/restore-default`); reset any touched `builtin:` overlay to default; delete all test chat threads created during acceptance via existing thread DELETE API (and any generated files cleanup supported by that endpoint).
   - Read-only verification after cleanup: `GET /api/agent-chat/threads` count back to baseline (or 0 if baseline 0), `GET /api/teams` unchanged, catalog has no `e2e_` IDs, `GET /api/agents/general-assistant` `has_local_override === false` and `soul` absent, `tombstoned_agent_ids` empty, `tombstoned_role_ids` empty, custom test Skills/MCP entries absent. Close Computer Use test tab.

- [ ] **Step 6: Final commit of regression/docs changes and report for merge/push decision**

Run full `npm test` and `npm run test:security` one final time after all test-file updates, plus `git diff --check`. Commit remaining changes on feature branch (not pushed to GitHub without explicit permission). Report to user with merge-to-main and push options.
