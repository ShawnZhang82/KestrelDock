# General-Assistant Capability Enhancement & Web Search — Implementation Plan

**Context**: Operator chose `代码增强+本机配置（推荐）` to make default `general-assistant` genuinely capable (strong general reasoning, web search via MCP, extra workspace tools, higher turn budget, per-agent model override, optional subagent delegation) without staying trapped by `general/researcher` overrides.

## Global Constraints

- `general-assistant` cannot be deleted or hidden; `chat_exposure` stays `assistant`; `role` stays base role (we do NOT add a new Role file to avoid changing 18-role / subagent catalog counts).
- Preserve `agent-overlay-and-hierarchy.test.ts` contract: clearing overlay `soul` yields `definition.soul === undefined`. Therefore default strong general Soul is a **runtime fallback** in `resolveEffectiveAgentRuntime` (`subjectId === 'general-assistant'` only), never written into `definition.soul`.
- `AgentDefinitionSchema` remains `z.object(...).strict()` with ONLY optional new fields so `AgentReleaseSchema` (`.extend().strict()`) and existing stored catalogs parse unchanged. Do NOT add `.refine` to `AgentDefinitionSchema` (`getEffectiveAgentDefinition` calls `.strip()`).
- New optional Agent fields (all four optional on `AgentDefinitionSchema` / `AgentOverlayEntrySchema`):
  - `model_backend?: string` (trim 1..128) and `model_id?: string` (trim 1..256): must be set together or both omitted (pair check inside `mergeOverlayFields` and local `upsertAgent` path; cleared via `null` in `AgentOverlayPatchSchema` via existing `v === null` delete rule). Direct backend routing + `assertDataPolicyCompliance` — `local_only` agent binding non-local backend MUST fail closed with `PolicyViolationError` / `data_policy_violation`.
  - `extra_tools?: Array<'read'|'ls'|'find'|'grep'|'write'|'edit'|'office_read'|'office_create_docx'|'office_create_xlsx'|'office_create_pptx'>` (max 10, union into `tools` ONLY when `independent`; `write`/`edit` still gated by Role `write_access` in `buildWorkspaceToolDefinitions`).
  - `max_turns?: number` (`int().min(1).max(40)`): override `max_turns` ONLY when `independent` (`runtime.maxTurns` applied onto `effectiveExecRole.max_turns`).
- `general-assistant` base defaults (`computeBaseSystemDefinition`): `max_turns: 20` and `extra_tools: ['office_read', 'office_create_docx', 'office_create_xlsx', 'office_create_pptx']`. Non-system agents default `max_turns` = role.max_turns and no `extra_tools`.
- Default `general-assistant` Soul (`GENERAL_ASSISTANT_DEFAULT_SOUL` exported from `dispatcher/core/agent-effective-config.ts`): general-purpose expert, uses own knowledge for general questions, proactively calls authorized web search tools for time-sensitive/factual gaps and cites source URLs, uses `delegate_subtask` for shell/code/file execution instead of pretending to execute, natural Markdown (no forced research 4-section/path:line template). No safety/policy rule loosening.
- MCP presets (`MCP_SERVER_PRESETS` in `mcp-client-pool.ts`, category `'general'`, `network_policy: 'allow_egress'`, `tool_timeout_seconds: 120`):
  - `duckduckgo` → `uvx` `['duckduckgo-mcp-server']` (verified real MCP tools `search`, `fetch_content`, `expand_link`, zero API key required; note envHints optional). `McpServerConfigSchema` id regex `^[a-z][a-z0-9_-]{0,47}$` accepts `duckduckgo`, `tavily_search`, `brave_search`.
  - `tavily_search` → `npx` `['-y', 'tavily-mcp@latest']`, `envHints` for `TAVILY_API_KEY`.
  - `brave_search` → `npx` `['-y', '@brave/brave-search-mcp-server@latest']`, `envHints` for `BRAVE_API_KEY`.
- Branch `feat/general-assistant-capabilities` from local `main` (`198eb11`), merged to local `main` after verification. Do NOT `git push` unless user explicitly asks. Untouched untracked `outputs/`.

### Task 1: Pure schemas, runtime defaults (Soul/tools/max_turns/extra_tools) and MCP search presets

**Files**:
- Modify: `dispatcher/core/agent-registry.ts` (schemas, `mergeOverlayFields` pair check, `computeBaseSystemDefinition` base defaults), `dispatcher/core/agent-effective-config.ts` (`GENERAL_ASSISTANT_DEFAULT_SOUL`, `EffectiveAgentRuntimeConfig.maxTurns`, `agent` Pick union, tools & soul & maxTurns computation), `dispatcher/core/mcp-client-pool.ts` (`MCP_SERVER_PRESETS` +3 entries)
- Test: `tests/unit/general-assistant-enhancement.test.ts` (new; add `'unit/general-assistant-enhancement.test.js'` to `SECURITY_TEST_FILES` in `scripts/run-tests.mjs`)

**Steps**:
1. Write failing tests covering:
   - Schema accepts optional `model_backend`/`model_id`/`extra_tools`/`max_turns`; rejects invalid `extra_tools` name or `max_turns` `0`/`41`/`1.5`; unknown keys still rejected.
   - `resolveEffectiveAgentRuntime` for `general-assistant` (`independent: true`, `chatExposure: 'assistant'`, no `soul`) returns `GENERAL_ASSISTANT_DEFAULT_SOUL` (not containing `'Strict Grounding'`), and merges `extra_tools` into `tools` (dedup) and `maxTurns` (`20` default via base, or `30` explicit override); for `independent: false` tools remain `[...role.tools]` and `maxTurns` stays `role.max_turns`. Non-GA agent without soul still gets `role.soulContent`.
   - Real `AgentRegistry` (or temporary registry via `AgentRegistry` constructor used in `agent-overlay-and-hierarchy.test.ts` — read its setup helper) `general-assistant` entry defaults `max_turns: 20` and office `extra_tools`; `upsertAgentOverlay` `max_turns`/`extra_tools`/`model_backend`+`model_id` roundtrip; pair mismatch (`model_backend` alone, `model_id` alone, or setting one to `null` while other remains) throws; clearing both with `null` removes both; clearing `soul: null` leaves `definition.soul === undefined` while runtime `soulContent` is default GA Soul; `max_turns: null` resets to base `20`.
   - `MCP_SERVER_PRESETS` includes `duckduckgo`, `tavily_search`, `brave_search`, each parses via `McpServerConfigSchema` and has `network_policy: 'allow_egress'`, `tool_timeout_seconds: 120`; `duckduckgo` has `command: 'uvx'`, `args: ['duckduckgo-mcp-server']`.
2. Run `npm run build` — confirm test compiles without TS errors? New module exports (`GENERAL_ASSISTANT_DEFAULT_SOUL`) don't exist yet so importing them causes TS compile error before RED! To keep RED as clean runtime assertion failures (per TDD), import module namespace `import * as rt from '../../dispatcher/core/agent-effective-config.js'` and read `(rt as any).GENERAL_ASSISTANT_DEFAULT_SOUL` so TS compiles before implementation, then run `node --test dist/tests/unit/general-assistant-enhancement.test.js` and verify expected assertion failures (not import error).
3. Implement minimal code in the 3 backend files. Run `npm run build` and target tests + `dist/tests/unit/agent-overlay-and-hierarchy.test.js` — all pass.

Expected: new tests + existing overlay tests pass. Commit: `feat(core): add general-assistant runtime defaults, agent overrides, and search MCP presets`.

### Task 2: Execution-engine model override with data-policy guard and runtime maxTurns wiring

**Files**:
- Modify: `dispatcher/core/agent-effective-config.ts` (pure `applyAgentModelOverride` helper — takes `{ baseCapability?: CapabilityBinding, baseBackend?: InferenceBackend, agent: { model_backend?: string; model_id?: string }, role: RoleDefinition & { data_policy: DataPolicy }, resolveBackend: (name: string) => InferenceBackend | undefined }` returning `{ capability?: CapabilityBinding; backend?: InferenceBackend }` and throwing `PolicyViolationError` on missing backend or data_policy violation), `dispatcher/core/dispatcher/task-execution-engine.ts` (pre-queue override + `max_turns: runtime.maxTurns` and `result_schema: runtime.resultSchema`? — **Decision**: keep `result_schema` unchanged to avoid unintended chat output changes, only add `max_turns: runtime.maxTurns` and model override block)
- Test: extend `tests/unit/general-assistant-enhancement.test.ts`

**Steps**:
1. Append tests for `applyAgentModelOverride` (via namespace access cast for RED):
   - No override fields → returns original `baseCapability`/`baseBackend` unchanged.
   - Override with unknown backend name → throws `PolicyViolationError`.
   - Override with non-local backend while role `data_policy: 'local_only'` → throws `PolicyViolationError` (`code === 'data_policy_violation'`).
   - Valid override (`data_policy: 'cloud_allowed'`) → `capability.model_id` is override model, `capability.backend` is override backend, `backend` is override backend instance, and original `baseCapability` object is NOT mutated (other fields like `reasoning_mode`/`max_output_tokens` inherited from base when present or sensible defaults when base undefined).
2. Run target test to watch new assertions fail (RED: `applyAgentModelOverride` is not a function / undefined). Implement helper and wire into `task-execution-engine.ts`:
   - Pre-queue lines ~1490–1508: compute `let capability` / `let backend` from `resolveCapability` (handle role without binding gracefully if override present — wrap `resolveCapability` in try or compute base binding directly: use `const baseCap = this.config.capabilityBindings[role.capability ?? '']` then `resolveCapability` only when no override OR catch missing-slot when override provided? Simpler: keep `resolveCapability` result; for `general-assistant` base slot exists; for roles without capability binding `resolveCapability` returns `{}` already when `!role.capability` — it only throws when `role.capability` set but unbound, which is normal). After `selectedAgent` and `effectiveRole` are computed and BEFORE `workerRegistry.resolveWorkerForRole` (which consumes `backend?.isLocal`), call `applyAgentModelOverride({ baseCapability: capability, baseBackend: backend, agent: selectedAgent ?? {}, role: effectiveRole, resolveBackend: (n) => this.getBackends().get(n) })` and assign both `capability` and `backend`. Ensure `assertDataPolicyCompliance` passed `effectiveRole` (agent's effective data_policy).
   - In execution `effectiveExecRole` (`task-execution-engine.ts` line ~2342 object spread): add `max_turns: runtime.maxTurns`.
3. Run `npm run build` and `node --test dist/tests/unit/general-assistant-enhancement.test.js` + related task-execution tests → GREEN.

Expected: target tests pass. Commit: `feat(core): wire agent model override and per-agent max_turns into execution engine`.

### Task 3: HTTP route/view roundtrip, form model & Dashboard controls, MCP preset envHints

**Files**:
- Modify: `dispatcher/core/dispatcher/agent-operations-service.ts` (`getAgentConfigView` returns `model_backend`, `model_id`, `extra_tools`, `max_turns`, `effective_soul`), `dispatcher/web/routes/agents.ts` (PUT body mapping + basic validation for `model_backend`, `model_id`, `extra_tools`, `max_turns`; POST uses `AgentDefinitionSchema.parse` via `registerAgent` — pair check add in `registerAgent` too), `dispatcher/core/agent-registry.ts` (`upsertAgent` input type + system key loop + non-overlay local merge & pair check; `registerAgent` pair check)
- Modify: `web/src/lib/api.ts` (`AgentConfigDetail` optional fields), `web/src/features/agents/agent-form-payload.ts` (form values & submit body + pair validation throw + GA `soul` prefill from `effective_soul` when `detail.soul` undefined), `web/src/features/agents/AgentConfigForm.tsx` (backend select loaded via `api.getBackends()`, model input with datalist of `backend.models` ids, clear model override button, `max_turns` number input, `extra_tools` checkboxes), `web/src/features/agents/mcp-server-form-model.ts` (`McpPresetLike.envHints?: string[]`), `web/src/features/agents/McpServerFormModal.tsx` (display `preset.envHints` hint block when preset passed)
- Test: `tests/unit/agent-hierarchy-routes.test.ts` (route PUT/GET roundtrip + pair 400) and `tests/unit/dashboard-v3-phase1-models.test.ts` (`agent-form-payload` pure VM tests; file already in `SECURITY_TEST_FILES` — check `agent-form-payload.ts` imported via VM helper there first, or add to our `general-assistant-enhancement` test using `ts.transpileModule` VM loader like `dashboard-v3-phase4a-work-fleet.test.ts` — putting pure form payload tests in `general-assistant-enhancement.test.ts` via local VM helper keeps allowlist clean!).

**Steps**:
1. Write RED tests for route PUT/GET and pure form payload (VM loader, import no runtime deps since `agent-form-payload.ts` only has `import type` — verify no runtime imports). Run build + tests, watch fail on missing returned fields.
2. Implement backend + frontend changes. Run `npm run typecheck` (backend + `web/tsconfig.json`), `npm run build`, and targeted tests GREEN.

Expected: typecheck + route/form tests pass. Commit: `feat(web): expose per-agent model/tool/turn overrides and search presets in form`.

### Task 4: Full verification, independent review, local merge, live config and real web-search chat verification

**Steps**:
1. On branch: `npm run clean && npm run build`, `npm run typecheck`, full `npm test`, `npm run test:security` (all green; record counts). Dispatch fresh-context read-only reviewer subagent on `merge-base..HEAD`; fix any Critical/Important findings via TDD (one pass).
2. Commit fixes, merge branch into local `main` (`--no-ff`), delete feature branch, `npm run clean && npm run build` on `main`. Restart local `kdk web` on 8787 safely (kill only LISTEN PID; do not touch `kdk serve` 8790).
3. Live config on local machine (preserving user data):
   - Snapshot pre-change `general-assistant` config (`GET /api/agents/general-assistant`) for reference/rollback record.
   - Create MCP server `duckduckgo` from preset (`uvx` `['duckduckgo-mcp-server']`, `allow_egress`, `tool_timeout_seconds: 120`), run `POST /api/mcp-servers/duckduckgo/test` (or actual route — check `api.ts` `testMcpServer` method/path) and verify `cached_tools` includes `search`, `fetch_content`, `expand_link`.
   - `PUT /api/agents/general-assistant` setting `mcp_tools` to `[{ server: 'duckduckgo', allow: ['search', 'fetch_content', 'expand_link'] }]` (explicit tool allowlist) and `data_policy: 'cloud_allowed'` (do not touch other user fields).
   - Send disposable real chat via `POST /api/agent-chat/send` (`targetKind: 'agent'`, `targetId: 'general-assistant'`, message asking for a current fact requiring search, e.g. latest PyPI version of `duckduckgo-mcp-server` with source link; title prefix `e2e_ga_web_search_`). Verify assistant reply cites current version (`0.8.0` or newer real result) and URL, and task events confirm MCP search tool call occurred. Then `DELETE /api/agent-chat/threads/<threadId>` to clean up disposable test thread, and verify pre-existing thread count unchanged.
   - Real Chrome CDP check: open `general-assistant` Configure modal in Dashboard, verify new fields (model override select/input, extra_tools checkboxes, max_turns input) render and prefilled values correct; open Settings → MCP `+ 新增 MCP Server` preset buttons include new search presets; zero JS exceptions; screenshot.
4. Docs: update `docs/user/dashboard-guide.md` and `.zh-CN.md` sections on `general-assistant` (new default Soul/tools/20 turns, per-agent model override, extra_tools, max_turns, search MCP presets), add roadmap Change log entry with commit SHAs and test counts. Commit docs on `main` (or before merge so `main` merge includes them — do docs commit BEFORE merge and include SHAs of Tasks 1–3).
5. Report final summary (not pushing to GitHub unless user asks).

## Review Focus

- Policy safety: per-agent `model_backend` override must never let a `local_only` role/agent route to a non-local backend (`assertDataPolicyCompliance` on effective agent data_policy); `extra_tools` never grants `shell_exec`/`bash` and `write`/`edit` still require `write_access` via `buildWorkspaceToolDefinitions`; non-independent subagent `tools` and `max_turns` unchanged.
- Overlay persistence & compatibility: old `agent-overlays.yaml` and `agents.yaml` catalogs load unchanged (all new fields optional); pair validation cannot corrupt existing overlays on `reload()` (bad half-pair in file logged & skipped, not crash startup); `soul: null` still clears overlay and `definition.soul` stays undefined while runtime uses GA default Soul.
- UI form behavior: editing another unrelated field on `general-assistant` must not accidentally wipe existing `model_backend`/`model_id` or `max_turns` overrides (roundtrip through `agentDetailToFormValues` → `formValuesToUpsertBody` preserves them); switching `model_backend` select to blank clears both fields on edit.
- Live user data: only add MCP server `duckduckgo` (new id, verify it did not pre-exist — if it exists, use distinct `duckduckgo_web`) and update `general-assistant` `mcp_tools`/`data_policy` (user explicitly requested configuring general assistant for web search). Clean up disposable chat thread.
