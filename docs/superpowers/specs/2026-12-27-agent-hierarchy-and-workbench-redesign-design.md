# Agent Two-Layer Hierarchy & Dashboard Workbench Redesign — Design

Date: 2026-12-27
Baseline: local `main` `77f41a3` (KDK `v0.11.0`, Dashboard v3 Preact app in `web/`)
Status: Draft — pending builder check and operator approval

---

## 1. Intent and Why

The Dashboard **智能体与团队** workbench currently mixes three different concepts on one list:

1. **Role blueprints** (`roles/<group>/<name>/role.yaml` + `SOUL.md`): capability/tool/permission templates. In the new Dashboard they are read-only (`AgentsWorkbench.tsx` `roles` tab), even though full backend CRUD routes already exist.
2. **Built-in / role-derived subagents** (`builtin:<role>`, `role:<role>`): currently auto-derived 1:1 from every Role, read-only, hard-blocked from `registerAgent`/`upsertAgent`/`deleteAgent` by the `builtin:`/`role:` prefix guard.
3. **Daily-chat agents**: built-in general assistant (`general-assistant`, hardcoded and non-editable today) and user custom Agents (`local_registry`, stored in `~/.kestreldock/agents.yaml`). Custom Agents only have `persona_overlay` (≤2000 chars layered on Role SOUL) and can only *narrow* Role `mcp_tools` and Role `tools` — they cannot have an independent Soul or bind arbitrary global MCP servers / Skills beyond the Role cap.

The operator's product model has two clean layers:

- **Internal system layer — Role blueprints + Subagents (`chat_exposure: 'subagent'`)**
  - Role blueprints and Subagent instances are separated **1:N**: one Role can spawn zero or many Subagent instances.
  - Users can **display, create, configure, modify, enable/disable, and delete** both Roles and Subagent instances in the Dashboard.
  - Subagents **cannot be directly chatted with by users** (already enforced by HTTP 403 `agent_is_subagent_only` for direct `target_kind: 'agent'` chat).
  - Subagents **are callable by General/Custom agents** (autonomous delegation), as well as by Teams and Workflows (existing behavior preserved).
- **Upper user-facing layer — General Assistants (`chat_exposure: 'assistant'`)**
  - System ships one **General Assistant** (`general-assistant`), which the user can configure (Soul, Skills, MCP, Memory, etc.) and reset to factory defaults.
  - Users can create as many **custom assistants** as needed. Custom assistants have **independent configuration**: their own full **Soul**, free choice of global **Skills**, global **MCP servers** (with tool allow lists), **Memory namespace + entries**, worker/model preferences, and an **allowlist of subagents** they may delegate to. A Role is only an **optional creation template** (or a baseline runtime envelope), not a hard cap on Soul/Skill/MCP.
  - During daily chat, General/Custom assistants **autonomously delegate subtasks to subagents** within their allowlist and return a consolidated answer.

---

## 2. Decisions Confirmed by Operator

1. **Upper-layer independence**: General/Custom assistants carry independent Soul, Skills, MCP, and Memory configuration. Role is used as an optional creation template and runtime baseline, not as a Soul/MCP/Skill ceiling.
2. **1:N separation in internal layer**: Role blueprints and built-in Subagent instances are separate lists. Subagents bind a Role and have instance-level config; all Subagents are `chat_exposure: 'subagent'`.
3. **Autonomous delegation with configurable allowlist**: General/Custom assistants get the `delegate_subtask` capability by default in daily chat. Each assistant can toggle delegation and narrow the callable subagent whitelist (default = all enabled Subagents). When external `pi_worker` is selected, runs requiring delegation or MCP fall back to the built-in `generic_agent` loop (same existing pattern used for `mcp_tools`).
4. **Implementation route**: **Unified `AgentRegistry` + `chat_exposure` layering + field/overlay extension** (Approach A below). Rejected separate physical registries and frontend-only reskin.
5. **Agent-level `data_policy` control for independent assistants**: `AgentDefinition` gains optional `data_policy` (`local_only` | `cloud_allowed`). Effective `data_policy` = `agent.data_policy ?? role.data_policy`. Binding `allow_egress` (cloud/network) MCP servers is allowed iff effective `data_policy === 'cloud_allowed'`; enforced both at save time and at runtime via `McpClientPool.assertRoleBindingsAllowed` on the effective role. New from-blank custom assistants in the UI default `data_policy` to `'cloud_allowed'` (explicitly saved on the Agent), while template import pre-fills from the template Role's `data_policy` and `general-assistant` without overlay inherits `general/researcher` (`local_only`, privacy-safe default; user can switch to `cloud_allowed` in its config).
6. **Retroactive delegation default**: all assistants — including `general-assistant` and pre-existing custom assistants — default to `delegation_enabled: true` in daily chat with `allowed_subagents: undefined` (all enabled Subagents). Users can turn delegation off or narrow the whitelist per Agent. Subagents default `delegation_enabled: false`.

### Builder-chosen defaults (operator can override at approval)

- **Built-in item deletion semantics**:
  - Pure user-created items (local Agents/Subagents in `agents.yaml`, user Roles in `~/.kestreldock/roles`) are **hard-deleted**.
  - System-shipped built-in Roles, implicit `builtin:<role>` / `role:<role>` Subagents are removed via a **persistent tombstone** (hidden from registry and UI, survives restart, excluded from direct dispatch and delegation). UI provides **Restore default** per item (and roles/groups clear tombstone cleanly). This satisfies "用户可以删除" while allowing recovery from accidental deletion.
  - `general-assistant` is **configurable and resettable**, but **not deletable** (HTTP 409 `builtin_general_assistant_protected` on `DELETE`) so the daily chat landing target always exists. If a user disables it (`enabled: false`), daily selector falls back to another enabled assistant.
- **Delegation target restriction**: an assistant's `delegate_subtask` may only target enabled registry Agents whose effective `chat_exposure === 'subagent'` (never another `assistant`, never `general-assistant`, never raw unregistered Roles). This prevents assistant-to-assistant recursion and enforces the product boundary structurally.
- **`allowed_subagents` tri-state**: `undefined` (field omitted) = all enabled Subagents; explicit list = only those Subagent registry IDs (e.g. `builtin:coding/scout` or custom `code_audit_helper`); explicit `[]` = none (delegation tool not injected).
- **Unified delegation budgets across Pro and Core**: daily-chat delegation enforces depth ≤ 2, total child tasks per parent run ≤ 6 (counting `listChildTasks(parentRunId)` total length, checked in the shared closure before branching to Pro or Core), maxConcurrentChildren = 4, and explicit Pro `policy: { maxDepth: 2, maxTotalChildren: 6, maxConcurrentChildren: 4 }`.
- **Baseline Role for from-blank assistants**: defaults to `general/researcher` (editable `role` selector on local assistants; template import sets `role` to template's ID). For independent **`assistant`** definitions (`local_registry` or overlay), Role is a security/worker baseline only: `pre_pipeline` is forced to `[]` and `result_schema` to `undefined` at runtime so a custom assistant never inherits the researcher's forced `local_rag_retrieve` step or structured-report schema. Custom **Subagents** keep their bound Role's `pre_pipeline` and `result_schema` (they execute role-bound tasks/workflows).
- **`general-assistant` disabled / zero enabled assistants**: `pickDefaultChatAgentId` keeps `general-assistant` when enabled, otherwise picks the first enabled `assistant` in deterministic catalog order. If **zero** enabled assistants exist, chat composer and send button are disabled and show an empty-state banner (`当前没有启用的日常助手`) with a button navigating to the **日常 Agent** tab to enable or create one (never silently falls back to a subagent or raw Role).
- **Custom assistant deletion does not cascade-delete chat history**: `chat_threads` / `chat_messages` rows are untouched. Thread list renders threads whose target Agent no longer exists using their stored `senderLabel` plus a `（已删除）` marker. Submitting while viewing a thread whose target differs from (or is no longer) the current daily assistant creates a new thread via existing `resolveAppendableThreadId` (never dispatches into a deleted agent's target).

---

## 3. Goals, Non-Goals, Anti-Goals

### Goals

- G1. Two-layer Dashboard workbench with 5 clear tabs: **日常 Agent** | **子 Agent** | **Role 蓝图** | **团队** | **定时任务**. Teams/Arena and Schedules keep their existing working behavior (extracted unchanged into child components).
- G2. Full Role and Group CRUD + enable/disable + SOUL.md full-text editing in the new Preact Dashboard, backed by existing `/api/roles` and `/api/groups` routes (with built-in delete tombstone support added).
- G3. Full Subagent CRUD: create Subagent instance bound to any Role (`chat_exposure: 'subagent'` fixed), edit built-in Subagent via local overlay, delete local Subagent (hard) or built-in Subagent (tombstone), restore built-in Subagent default.
- G4. Full Assistant configuration and CRUD: `general-assistant` editable via overlay + resettable; custom assistants created from blank (default baseline) or from any Role template; full Soul text, global Skills (including inline create/edit/delete user Skills), global MCP bindings (server + tool allow list + inline create/edit/test server), Memory namespace and entry CRUD, `preferred_worker`, `network_scope` (tighten-only), `reasoning_style`, `model_tier`, `focus_bias`, `allowed_workflows`, and subagent delegation settings.
- G5. Working autonomous subagent delegation during daily chat for assistants, enforced server-side (subagent-only target check, whitelist, per-run call budget, depth ≤ 2, parent/child `data_policy` non-escalation), with Core (non-Pro) bounded fallback so non-Pro editions do not fail with `pro_feature_required`. Assistant replies surface lightweight child-run badges (`child_runs`) so users can see subagents were invoked.
- G6. Keep backend `chat_exposure: 'subagent'` direct-chat guard (403 `agent_is_subagent_only` before writing messages) and UI daily selector filtering (`isDailyChatAgent`) intact.

### Non-Goals

- Dashboard login/auth redesign (previously deferred by operator).
- Native tool-loop support inside the external `pi` binary (`pi` runs with `--no-mcp` for sandbox isolation). Delegation/MCP runs use `generic_agent` loop by adapter fallback instead.
- Changing Team/Arena coordination modes or Workflow DAG engine semantics.
- Multi-tenant admin/RBAC governance beyond existing tenant isolation checks.

### Anti-Goals

- Breaking existing Team / Workflow / Arena references to `builtin:<role>` (implicit `builtin:<role>` entries still exist by default unless explicitly tombstoned).
- Allowing a deleted (`enabled: false` or tombstoned) or `subagent` Agent to bypass permission checks through delegation.
- Persisting configuration that `AgentRegistry.reload()` rejects on restart (validation and runtime must use one shared effective-config resolver).

---

## 4. Approaches Considered

### Approach A — Unified `AgentRegistry` + `chat_exposure` + Overlay Store (Chosen)

Extend `AgentDefinitionSchema` with `soul`, `delegation_enabled`, `allowed_subagents`; add a small local **Agent Overlay Store** (`~/.kestreldock/agent-overlays.yaml`) for system entries (`builtin:*`, `role:*`, `general-assistant`) holding field overrides and `hidden` tombstones; introduce one `resolveEffectiveAgentRuntime` helper used by validation, catalog reload, and `task-execution-engine`. Reuse `delegate_subtask` and wire chat `allowRuntimeDelegation` + whitelist enforcement + Core fallback.

- **Pros**: preserves single source of truth for agent lookup (`getAgent`, `resolveAgentForDispatch`); zero breakage for existing `builtin:<role>` references in teams/workflows/MCP; legacy `/legacy` UI and REST clients continue to work; tombstones and overrides are cleanly separated from versioned `agents.yaml` catalog releases.
- **Cons**: overlay merge rules must be centralized so catalog listing, single-agent view, and dispatch all see the same effective entry (mitigated by applying overlays inside `AgentRegistry.reload()` so `entries` already contains the effective merged entry).

### Approach B — Three physically separate registries (Rejected)

Separate YAML stores for roles, subagents, and assistants. Hard boundaries but breaks every cross-reference by ID and forces migration of existing `builtin:` references across dispatcher, MCP, teams, workflows.

### Approach C — Frontend-only regrouping (Rejected)

Rearrange tabs without new fields or backend changes. Fails confirmed requirements (full Soul, independent MCP/skills, built-in deletion, daily-chat delegation).

---

## 5. Domain Model and Registry Changes

### 5.1 `AgentDefinitionSchema` / `AgentReleaseSchema` (`dispatcher/core/agent-registry.ts`)

Add three optional fields (persisted in `agents.yaml` releases for `local_registry` entries and in `agent-overlays.yaml` overrides for system entries; never required in old YAML):

```ts
soul: z.string().trim().min(1).max(12000).optional(),
delegation_enabled: z.boolean().optional(),
allowed_subagents: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
data_policy: z.enum(['local_only', 'cloud_allowed']).optional(),
```

- `soul`: full agent Soul (persona/system instructions). When non-empty, replaces Role `soulContent` in prompt assembly. When omitted, falls back to Role `soulContent` (+ `persona_overlay` if present). `persona_overlay` remains supported as an optional extra instruction block appended after Soul.
- Effective `delegation_enabled`: explicit value wins; default `true` for `chat_exposure === 'assistant'`, `false` for `subagent`.
- `allowed_subagents`: effective values `string[] | undefined` (`undefined` = all enabled Subagents; `[]` = none). Stored in normalized form in runtime entry (`effectiveAllowedSubagents`) while schema field stays optional.
- `data_policy`: optional Agent-level data policy override (`'local_only' | 'cloud_allowed'`). Effective value is `agent.data_policy ?? role.data_policy`. `AgentReleaseSchema` extends `AgentDefinitionSchema` (`agent-registry.ts:189`), so adding fields to `AgentDefinitionSchema` automatically includes them in persisted local releases.

Also on `AgentCatalogEntryView`: `data_policy` (effective `entry.data_policy ?? role.data_policy`), `has_custom_soul?: boolean` (true when non-empty `soul` configured). Catalog list view intentionally omits full `soul` text to keep `refreshAll` payloads small; editor fetches full config from `GET /api/agents/:id`.

Also add to `AgentRegistryEntry` and `AgentCatalogEntryView` / single-agent API payload:
- `soul?: string` (effective override Soul or local definition Soul)
- `delegation_enabled?: boolean` (effective boolean in catalog view; keep optional in TS for test fixtures, always populated by `buildEntry`)
- `allowed_subagents?: string[]` (raw optional; plus effective semantics documented)
- `has_local_override?: boolean` (`true` when entry is system-derived and an overlay record exists in `agent-overlays.yaml`)
- `override_kind?: 'local_catalog' | 'overlay'` (UI hint: local agents save to `agents.yaml`; system entries save overlays)
- `source` remains `'builtin_role' | 'role_alias' | 'local_registry'`. `general-assistant` keeps `source: 'builtin_role'`, `chat_exposure: 'assistant'`, `role: 'general/researcher'`.

### 5.2 Local Agent Overlay Store (`agent-overlays.yaml`)

Path: `path.join(configDir, 'agent-overlays.yaml')` (same directory as `agents.yaml`, resolved from existing AgentRegistry storage path or passed explicitly by `dispatcher.ts`). Atomic write (write temp + rename, mode `0600`).

Schema (`zod`, version `1`):

```yaml
version: 1
overlays:
  builtin:coding/scout:
    hidden: false            # optional; true = tombstoned/deleted
    description: ...         # any subset of editable definition fields
    soul: ...
    mcp_tools: [...]
    skills: [...]
    enabled: true
  general-assistant:
    hidden: false            # forced false / rejected if true
    soul: "..."
    mcp_tools: [...]
    ...
```

Overlay schema: strict object allowing `hidden?: boolean` plus the editable subset of `AgentDefinitionSchema` fields EXCEPT `id`, `role`, and `chat_exposure` (`chat_exposure` is forced to the entry's natural exposure: `general-assistant` always `'assistant'`; `builtin:*`/`role:*` always `'subagent'`). Overlay merge supports clearing `soul` back to Role default by sending `soul: null` (or empty string) which deletes the `soul` key from stored overlay; likewise `mcp_tools: null` / `skills: null` removes override and returns to base inheritance. Version `version` field of agent releases not applicable to overlays.

Overlay rules in `AgentRegistry.reload()` (applied after implicit `builtin:`/`role:` entries and `general-assistant` are built, after `readLocalCatalogs()` for non-conflicting IDs):

1. `general-assistant`:
   - Merge overlay fields onto `general-assistant` definition before `buildEntry`.
   - Force `chat_exposure: 'assistant'`, `hidden` ignored/forced `false`, `id` fixed.
   - `general-assistant` overlay cannot override `role` or `chat_exposure`. If `general/researcher` Role is missing or tombstoned, `reload()` falls back to the first enabled Role in group `general` (sorted by ID, e.g. `general/tool_runner`), else the first enabled Role overall, so `general-assistant` still constructs and loads; its user-configured `soul` (when set) keeps its behavior independent of which baseline Role is bound.
2. Implicit `builtin:<role>` and `role:<role>` entries:
   - If overlay `hidden === true`: do not add entry to `this.entries` (tombstoned). `getAgent()` returns `undefined`; direct dispatch by `agent_id` and delegation resolution fail closed. Role itself still exists (and still appears in Role tab).
   - Otherwise merge overlay fields onto derived definition and `buildEntry` with `chat_exposure: 'subagent'`.
3. Local catalog entries (`agents.yaml`): never receive overlays (they store full definitions directly). Overlay records whose target ID matches a `local_registry` ID are ignored and pruned on next write.
4. `has_local_override: true` on merged entries (including tombstoned entries? Tombstoned entries are not in catalog; UI knows built-in items exist by comparing against `roles` list or a `tombstoned_agent_ids: string[]` field on catalog response so UI can show "已隐藏的内置子 Agent (N) · 一键恢复" section). **Decision**: `GET /api/agents/catalog` response also includes top-level `tombstoned_agent_ids: string[]` (and `tombstoned_role_ids`, `tombstoned_group_ids` from roles endpoints) so the UI can render a collapsed "已移除的内置项（可恢复）" restore bar. Default existing response shape (`{ agents, ... }`) is additive-only.

Public methods on `AgentRegistry`:
- `upsertAgentOverlay(id: string, patch: unknown): AgentRegistryEntry` — parses overlay schema; rejects `general-assistant` `hidden: true`; validates merged definition via shared effective-config validator; persists overlay file; `reload()`; returns entry. If an overlay only toggles `enabled` or fields, merge with existing overlay (PATCH-like merge; explicit `undefined`/null handling: route converts empty strings/nulls to field removal so user can clear `soul` back to Role default — define: `soul: ""` or `null` in PUT body deletes `soul` override).
- `resetAgentOverride(id: string): { reset: boolean; id: string }` — removes overlay record for `id` (clears tombstone and field overrides), persists, `reload()`. If ID is a local `agents.yaml` agent → throw error directing to `DELETE /api/agents/:id` (or no-op `{ reset: false }`).

### 5.3 Direct Agent REST routes (`dispatcher/web/routes/agents.ts`, `agent-operations-service.ts`, `dispatcher.ts`)

| Method & Path | Behavior after change |
| :--- | :--- |
| `GET /api/agents/catalog` | Currently returns `{ agents, generated_at }` (`routes/agents.ts:9-12`). Keep those keys and add `tombstoned_agent_ids: string[]`. Entries include `has_custom_soul`, effective `data_policy`, `delegation_enabled`, `allowed_subagents`, `has_local_override` (full `soul` omitted). |
| `GET /api/agents/:id` (**new**; currently not present — `routes/agents.ts` only has `/api/agents` list, `/quality`, `/runs`, `/:id/versions`, `/:id/version-events`, `/:id/capability`) | Returns full effective config `{ agent: { id, version, owner, role, enabled, description, soul, persona_overlay, skills, mcp_tools, memory_namespace, reasoning_style, model_tier, focus_bias, preferred_worker, network_scope, data_policy, allowed_workflows, chat_exposure, delegation_enabled, allowed_subagents, source, has_local_override } }`. Place this single-segment route **after** `/api/agents/quality` and other single-segment literal GET routes so `/api/agents/quality` never matches it. Returns 404 `agent_not_found` if not found or tombstoned. |
| `POST /api/agents` (or existing create path `PUT /api/agents/:id` when new) | Creates `local_registry` entry. ID must match existing custom regex `^[a-z][a-z0-9_-]{0,47}$` (no `builtin:`/`role:` prefixes). `chat_exposure` defaults `'assistant'`; if `'subagent'` passed, entry is created as Subagent. Validates via shared `validateAgentDefinitionAgainstRuntime` (Section 5.4). |
| `PUT /api/agents/:id` | If `id` is `general-assistant` or starts with `builtin:`/`role:`: write via `upsertAgentOverlay` (supports partial body: merge over existing overlay; never change `chat_exposure`). Otherwise existing `upsertAgent` local path with new fields forwarded (`soul`, `delegation_enabled`, `allowed_subagents`) and relaxed validation (Section 5.4). Validate `chat_exposure` strictly (400 on invalid value, keep prior behavior). |
| `DELETE /api/agents/:id` | `general-assistant` → **409** `{ code: 'builtin_general_assistant_protected' }`. `builtin:*`/`role:*` → write overlay `{ ...existingOverlay, hidden: true }` and return `{ deleted: true, tombstoned: true, id }`. Local ID → existing hard delete `{ deleted: true, id }`. |
| `POST /api/agents/:id/restore-default` | System IDs (`general-assistant`, `builtin:*`, `role:*`) → `resetAgentOverride(id)`; returns restored entry. Local IDs → 400. |
| `POST /api/agent-chat/send` | Unchanged `subagent` 403 guard (`agent_is_subagent_only`). For `assistant` targets, wires delegation (Section 7). Returns optional `child_runs` summary array in response JSON. |

Also verify: `routes/agents.ts` PUT currently forwards specific fields — must add `soul`, `delegation_enabled`, `allowed_subagents`, `preferred_worker`, `network_scope`, `enabled`, `focus_bias` passthrough (UI will send complete form state). And `dispatcher.upsertAgent` (`dispatcher.ts`) must route system IDs to `agentRegistry.upsertAgentOverlay` and local IDs to `agentRegistry.upsertAgent`.

### 5.4 Unified Effective Runtime Config & Validation (`dispatcher/core/agent-effective-config.ts` — new)

Today Role narrowing appears in 4 places: `agent-registry.ts` `validateCatalog` (~line 360), `registerAgent` (~620), `upsertAgent` (~739), and `task-execution-engine.ts` (~838, ~1493, ~2315). They must all use one shared module so saved definitions never fail on `reload()`.

Exports:
- `getEffectiveDelegationConfig(agent: Pick<AgentDefinition, 'chat_exposure'|'delegation_enabled'|'allowed_subagents'>)` → `{ enabled: boolean; allowedSubagents: string[] | undefined }` (default enabled iff `chat_exposure === 'assistant'`; `allowedSubagents` undefined unless array provided).
- `validateAgentDefinitionConfig(args: { definition; role: RoleDefinition; chatExposure: 'assistant'|'subagent'; isLocalOrOverlay: boolean; skillCatalog?: ...; validateSkills: (role, skills, opts) => ...; mcpServerExists?: (serverId) => boolean })`:
  - **MCP**: when `isLocalOrOverlay === true` (explicit local catalog Agents or overlays on system Subagents) OR `chatExposure === 'assistant'` → allow any registered global MCP server binding; **do not** call `narrowRoleMcpTools` cap. `mcp_tools: []` means no MCP. Implicit un-overridden `builtin:<role>` entries use Role `mcp_tools` directly (`isLocalOrOverlay` false → unchanged).
    - MCP server existence, enabled state, and `network_policy` vs `data_policy` checks use ONE injected validator callback on `AgentRegistry`: `validateMcpBindings?: (subjectId: string, dataPolicy: 'local_only'|'cloud_allowed', bindings: Array<{ server: string; allow: string[] }>) => void`. In `dispatcher.ts` it delegates to `McpClientPool.assertRoleBindingsAllowed({ id: subjectId, data_policy: dataPolicy, mcp_tools: bindings } as RoleDefinition)` (which already enforces `mcp_server_not_found`, `mcp_server_disabled`, and `local_only` → `network_policy === 'local_only'` rejection with `data_policy_violation`). When hook is absent (unit tests constructing bare `AgentRegistry`), skip MCP server pool validation — keeps existing unit tests working. Production `dispatcher.ts` always injects it.
    - Effective `data_policy` for independent bindings = `agent.data_policy ?? role.data_policy`. For `network_scope`: if effective `data_policy === 'local_only'` (or role is `local_only` for implicit agents), `network_scope` cannot be `'any'` (tighten-only; reject with 400 at save time). Runtime `effectiveRole.network_scope` / `data_policy` passed to execution reflect the same effective values.
  - **Skills**: for `isLocalOrOverlay` / `assistant` agents, validate skills via new `RoleRegistry.resolveSkillsIndependent(baseTools: readonly string[], skillIds: readonly string[])` which checks canonical skill ID existence in shared skill catalog and size budget (`MAX_ROLE_SKILLS_TOTAL_BYTES`), **without** requiring `required_tools ⊆ role.tools`; it returns `{ skills: RoleSkillContent[]; grantedTools: string[] }` where `grantedTools = unique([...baseTools, ...selectedSkill.required_tools])`. Implicit entries without extra `skills` keep `resolveSkillsForRole` behavior. Local/overlay entries' extra `skills` also use `grantedTools` for runtime `role.tools` (Section 5.5), bounded by platform tool-permission and sandbox checks.
  - **`preferred_worker`**: for local/overlay entries, allow any Worker ID passing `AGENT_WORKER_REF_RE` (existence/enabled check done at execution placement as today; dispatcher route optionally checks WorkerRegistry). Existing `preferred_worker` role allowlist restriction, if any in dispatch, must be relaxed for local/overlay agents or validated against worker registry instead. (`network_scope` remains tighten-only vs `role.data_policy`: `local_only` role cannot be loosened to `network_scope: 'any'`.)
  - **`data_policy` / `sandbox_profile` / `write_access` / `permission_tier` / `tool_permissions`** remain hard security boundaries — custom Soul and added Skills/MCP **never** bypass sandbox write denial or data_policy network filtering.

`resolveEffectiveAgentRuntime(args: { role: RoleDefinition; agent: AgentDefinition | AgentRegistryEntry; source?: string; isOverlayApplied?: boolean })` returns:
- `dataPolicy: 'local_only' | 'cloud_allowed'` → `agent.data_policy ?? role.data_policy` for local/overlay; `role.data_policy` for implicit un-overridden entries (implicit entries never carry `data_policy` overlay override? **Allow overlay `data_policy` too** — overlays are explicit user config, so `isLocalOrOverlay` is true for ANY applied overlay as well. Define `hasIndependentConfig = isLocalOrOverlay || overlayApplied || chatExposure === 'assistant'` — note: `general-assistant` always has `chatExposure === 'assistant'` and should get independent config; implicit `builtin:` subagents without overlay get `isLocalOrOverlay = false` and keep exact legacy Role narrowing.)
- `soulContent: string` → `agent.soul?.trim() ? agent.soul : role.soulContent`
- `mcpTools` → effective `mcp_tools` (explicit `[]` → `[]`; undefined → `role.mcp_tools`; independent for local/overlay/assistant, narrowed for implicit non-overridden `builtin:`/`role:`)
- `skills` → merged skill contents (role skillContents + agent skills for independent agents via `resolveSkillsIndependent`, else `resolveSkillsForRole`) plus `grantedTools`
- `tools` → `hasIndependentConfig ? unique([...role.tools, ...skillGrantedTools]) : role.tools`
- `prePipeline` / `resultSchema` → for local/overlay/assistant **independent assistants** (`chat_exposure === 'assistant'`) force `prePipeline: []` and `resultSchema: undefined`; otherwise keep `role.pre_pipeline` and `role.result_schema` (so local custom Subagents retain role task schemas)
- `profileOverlayText` → built from `buildAgentProfileOverlayText` (persona_overlay, reasoning_style, focus_bias, model_tier, memory entries) and appended after Soul without the misleading "never exceed bound Role tools" line when independent tools are granted (adjust invariant text to reference platform sandbox/data_policy invariants accurately).

`task-execution-engine.ts` call sites (~line 831-845 effective role context construction, ~1493 and ~2315-2340 execution role override + `mcp_tools` + `skills` + `profileBlock`) use this single helper to build `effectiveExecRole` (`{ ...role, data_policy: runtime.dataPolicy, tools: runtime.tools, mcp_tools: runtime.mcpTools, pre_pipeline: runtime.prePipeline, result_schema: runtime.resultSchema, soulContent: runtime.soulContent, skillContents: runtime.skills }`) and run `validateMcpBindings(effectiveExecRole.id, runtime.dataPolicy, runtime.mcpTools)` (also invoked by existing pool assert path — ensure no duplicate narrowing via `narrowRoleMcpTools` remains at line ~1493/2315 for independent agents) so `generic-agent.ts` and worker resolution receive consistent values.

### 5.5 `AgentRegistry` load/save validation details

- Update `AgentReleaseSchema` (and `validateCatalog` around line 360) to include `soul`, `delegation_enabled`, `allowed_subagents` and apply `validateAgentDefinitionConfig` with the same `isLocalOrOverlay` rule so restart/reload never rejects previously saved valid local Agents.
- `registerAgent` and `upsertAgent` continue rejecting `builtin:` and `role:` prefixes (overlays handle those), and now accept `chat_exposure: 'subagent'` for normal custom IDs. Fix `upsertAgent` field drop bug risk: it currently constructs explicit fields and omits keys when falsy (e.g. `skills: []` or `allowed_workflows: []` or `mcp_tools: []` — `mcpTools !== undefined` already handled for mcp, but `skills && skills.length > 0` drops explicit empty `skills: []`!). Update `upsertAgent` to preserve explicit empty arrays (`skills !== undefined ? skills : existing?.skills` — and distinguish omitted vs explicit clear via route passing merged base; for overlays merge explicitly removes key when `null`/`""` sent for clearable fields).

---

## 6. Role Blueprint CRUD, Tombstones & Groups

Backend files: `dispatcher/core/role-manager.ts`, `dispatcher/core/registry.ts` (`OverridesFileSchema`, `RoleRegistry.load`), `dispatcher/web/routes/roles-workers.ts`.

### 6.1 `overrides.yaml` extension (backward compatible)

`OverridesFileSchema` today is `{ groups: Record<string, boolean>, roles: Record<string, boolean> }` (defaults empty). Extend to:

```ts
groups: z.record(z.union([z.boolean(), z.object({ enabled: z.boolean().optional(), deleted: z.boolean().optional() }).strict()])).default({}),
roles: z.record(z.union([z.boolean(), z.object({ enabled: z.boolean().optional(), deleted: z.boolean().optional() }).strict()])).default({}),
```

Normalization helper reads boolean `b` as `{ enabled: b }` and object entries as-is (existing `enabled` boolean semantics unchanged). In `RoleRegistry.load` Layer 3:
- If `deleted === true` for role/group → skip/remove from loaded `roles`/`groups` map (role `get()`/`requireEnabled()` and group lookup treat as nonexistent). Also remove group-skipped roles when group is tombstoned (`groupEnabled` false AND group absent).
- `RoleRegistry` must still expose raw tombstone info (read overrides helper in `role-manager.ts` writes atomically).

### 6.2 `RoleManager` changes (`role-manager.ts`)

- `saveRole`: stop hardcoding `allow_nested_subagents: false` — accept `allow_nested_subagents` from input (default `false` or preserve existing override value on update). Ensure all other fields (`soul`, `soulContent` written to `SOUL.md`, `mcp_tools`, `skills`, `tools`, `adapter`, `worker_id`, `allowed_workers`, `default_worker`, `capability`, `data_policy`, `write_access`, `sandbox_profile`, `permission_tier`, `timeout_seconds`, `max_turns`, `max_retries`, `idempotent`, `enabled`) save cleanly to userRolesDir `role.yaml` + `SOUL.md`.
- `deleteOrRevertRole(group, name, options?: { hardBuiltin?: boolean })` or revised semantics used by `DELETE /api/roles/:group/:name`:
  - Pure user Role (no built-in origin): existing hard delete of user directory; also clean `overrides.roles[id]` entry.
  - Built-in Role WITH user override (`user_override` source): **new behavior** — operator clicking Delete expects it gone, so write tombstone (`overrides.roles[id] = { enabled: false, deleted: true }`) and keep user override files on disk (or remove? Keeping user files makes restore able to either restore factory or last override — **Decision**: `DELETE` tombstones and removes the user override directory too so Restore cleanly restores factory built-in; keep simple and predictable: tombstone + remove user override files). Return `{ deleted: true, tombstoned: true }`.
  - Built-in Role WITHOUT user override: write `overrides.roles[id] = { enabled: false, deleted: true }` instead of throwing "Disable it instead".
  - Reference guard before delete: check `AgentRegistry` for non-implicit Agents referencing `roleId` (any `local_registry` entry or non-implicit Subagent instance with `role === canonicalRoleId`, and `general-assistant` only if its role is `general/researcher` — special case: `general-assistant` can use fallback role or block deleting `general/researcher` while `general-assistant` relies on it unless `force`; simpler: block if any `local_registry` agent (excluding self implicit `builtin:<role>`/`role:<role>` which are derived and vanish automatically) references this role). On block, route returns **409** `{ code: 'role_in_use', references: string[] }` with message listing referencing Agent IDs. Teams/workflows referencing `builtin:<role>` are not checked in DB (documented as operator responsibility; tombstoned `builtin:<role>` will fail closed on run).
- `restoreDefaultRole(group, name)`: clear `overrides.roles[id]` and delete user override directory for that role → built-in original Role becomes active again. (If role is a pure user role, 400.)
- `PATCH /api/roles/:group/:name`: writes `overrides.roles[id] = { enabled: flag, deleted: false }` (or plain boolean when un-deleting false — always preserve object form or boolean consistently via manager helper so it never wipes `deleted` accidentally). Re-enable on tombstoned role also restores visibility (`enabled: true, deleted: false`) and works in UI as "恢复".
- `POST /api/roles/:group/:name/restore-default` (new route in `roles-workers.ts`) → calls `roleManager.restoreDefaultRole` and reloads registries.
- Groups: `POST /api/groups`, `PATCH/DELETE /api/groups/:id` exist. Built-in group delete: apply same `deleted: true` tombstone in `overrides.groups[id]` (and hide member roles while group tombstoned); `restore` clears group tombstone. Pure user group with no roles → real delete directory; non-empty user group delete returns 409 unless member roles deleted or moved (safe, avoids orphan roles).
- Reload propagation: role routes already call registry reload via dispatcher helpers — verify every create/update/delete/restore/patch triggers both `RoleRegistry` reload and `AgentRegistry.reload()` so derived `builtin:` entries and tombstones reflect immediately. Also refresh skills catalog when skills change.

---

## 7. Autonomous Subagent Delegation in Daily Chat

### 7.1 Target metadata plumbing

- `resolveAgentTarget` in `dispatcher.ts` (both chat and scheduler closures) currently returns `{ roleId, agentId, chatExposure, ... }`. Add `delegationEnabled?: boolean` and `allowedSubagents?: string[]` from `getEffectiveDelegationConfig(entry)`.
- `AgentTeamService.sendChatMessage` (`agent-team-service.ts` ~795-881):
  - Keep `chatExposure === 'subagent'` → `PolicyViolationError('agent_is_subagent_only')` BEFORE `appendChatMessage`.
  - For `targetKind === 'agent'` and `resolved.chatExposure === 'assistant'` and `resolved.delegationEnabled !== false`: pass `allowRuntimeDelegation: true`, `delegationTargetMode: 'subagents_only'`, and `delegationAllowedSubagents: resolved.allowedSubagents` (new optional dispatch fields, normalized to undefined when omitted). If `allowedSubagents` is an empty array `[]`, pass `allowRuntimeDelegation: false` (tool not injected at all). Also thread `delegationTargetMode` through engine options alongside `allowRuntimeDelegation` (persisted/propagated on dispatch opts or task audit metadata so both fresh runs and retried sessions evaluate the same mode).
  - Team supervisor path continues passing `allowDelegation` as today (and additionally applies `chat_exposure === 'subagent'` target check in shared delegation guard? **Careful**: Team supervisor today may delegate to members by role/agent. Do NOT tighten Team supervisor member delegation to `subagent`-only in a way that breaks supervisor teams with custom `assistant` members — apply the `subagent`-only target check ONLY to runtime `delegate_subtask` tool calls (P37 path), or to chat-originated delegations via a flag `delegationSubagentsOnly: true` passed for assistant runtime delegation while Team `allowDelegation` also uses `delegate_subtask` tool... Actually Team supervisor's tool IS `delegate_subtask` (`generic-agent.ts`), and supervisor delegates to member Agents. So target rule: allow target if `entry.chat_exposure === 'subagent'` OR (caller's delegation context explicitly allows team member `assistant` agents — keep simple: `delegate_subtask` allows any enabled registered non-self target EXCEPT `assistant`-to-`assistant` default? Let's define cleanly: **for `allowRuntimeDelegation` calls originating from daily chat**, enforce target `chat_exposure === 'subagent'`; **for existing supervisor `allowDelegation` team runs**, keep existing behavior unchanged so existing tests (`p37`/team supervisor tests) don't break. Pass `delegationTargetMode: 'subagents_only'` for chat-initiated runtime delegation and `'team_members'` (existing default) for supervisor team lead).
- Non-chat task dispatch (`POST /api/dispatch` / `dispatchTask`) can also opt into `allowRuntimeDelegation: true` + `delegationAllowedSubagents` (schema/route pass-through in `dispatch-request` types with strict validation) — useful for Workflow/API callers, default remains false to preserve current contract.

### 7.2 Engine gate and Core non-Pro fallback (`task-execution-engine.ts`, `execution-fabric-service.ts`)

Currently `enableDelegation` requires `this.delegateChildTaskFn && taskRecordForSession?.taskContract && allowRuntimeDelegation === true`.

Change to:

```ts
const delegationAllowedSubagents = dispatchOpts.delegationAllowedSubagents; // string[] | undefined
const enableDelegation = allowRuntimeDelegation === true && (
  (delegationAllowedSubagents === undefined || delegationAllowedSubagents.length > 0)
) && Boolean(this.delegateChildTaskFn || this.dispatchTaskFn); // Core fallback uses dispatchTaskFn
```

`delegationHook.delegateSubtask` closure enforces hard checks BEFORE invoking Pro or Core child dispatch:

1. Resolve target Subagent entry:
   - If `targetAgentId` given: `entry = agentRegistry.getAgent(targetAgentId)` (with rollout resolution via `resolveAgentForDispatch` if needed — `getAgent` returns active version, fine).
   - Else if `role` given: resolve canonical Role; find target entry preferring `builtin:${roleId}` (or `role:${roleId}` for user roles) via `agentRegistry.getAgent`, and if `delegationTargetMode === 'subagents_only'` that entry must exist and be `chat_exposure === 'subagent'`. Do NOT allow raw unregistered role fallback in `subagents_only` mode (prevents bypassing tombstoned subagents via `role` parameter!). Also filter `role` shortcut in `generic-agent.ts` tool schema/description when `delegationTargetMode === 'subagents_only'`: prefer documenting `agent_id` from candidate list and validate any `role` maps to an enabled `builtin:`/`role:` subagent entry that is not tombstoned.
   - Target entry must exist, `entry.effective_enabled === true`, `entry.compatible !== false`, Role `enabled`.
   - Prevent self-delegation (`targetEntry.id !== execAgent?.id` and `targetEntry.id !== taskAgentId`).
2. **Whitelist check**: if `delegationAllowedSubagents !== undefined`, target `entry.id` MUST be in `delegationAllowedSubagents` (exact string match; reject otherwise with `delegation_not_allowed` + clear message listing allowed subagent IDs).
3. **Target exposure check**: when `delegationTargetMode === 'subagents_only'` (daily chat assistants), require `entry.chat_exposure === 'subagent'`.
4. **Data policy non-escalation**: child effective `data_policy` = `targetEntry.data_policy ?? childRole.data_policy`; parent effective `data_policy` = `execAgent?.data_policy ?? effectiveParentRole.data_policy`. If parent effective `data_policy === 'local_only'` and child effective `data_policy === 'cloud_allowed'` → reject `delegation_policy_denied` (enforced in shared closure before Pro or Core dispatch). Also filter the candidate list shown in the `delegate_subtask` tool description to exclude subagents whose effective `data_policy` would violate this parent policy, so the model is not tempted to call forbidden targets.
5. Dispatch to Pro or Core:
   - **Shared budget pre-checks (BOTH Pro and Core, before branching)**: walk `stateStore.getTask(cursor)?.auditContext?.parentRunId` chain to compute `depth` (reject `depth + 1 > 2` with `delegation_depth_exceeded`); check `stateStore.listChildTasks(runId).length >= 6` → reject `delegation_budget_exceeded`. This makes total child count and max depth identical on Pro and Core.
   - **Pro path** (when `this.delegateChildTaskFn` exists AND `taskRecordForSession?.taskContract` exists): call `delegateChildTaskFn` passing concrete `targetAgentId: targetEntry.id` (never bare `role`), `delegationAuthorized: true`, and explicit `policy: { maxDepth: 2, maxTotalChildren: 6, maxConcurrentChildren: 4 }` (verified: `ExecutionFabricService.delegateChildTask` already forwards `agent_id` to child dispatch at `execution-fabric-service.ts:306` and `ProAgentExecutionFabric` enforces child contract data-policy at `dispatcher/pro/agent-execution-fabric.ts:828`).
   - **Core fallback path** (non-Pro `executionFabric` absent or no `taskContract`): perform bounded checks locally without `ProAgentExecutionFabric`:
     - Compute `depth` by walking `stateStore.getTask(cursor)?.auditContext?.parentRunId` chain from `runId` (max 32 walk, reject if `depth + 1 > 2`).
     - `existingChildren = stateStore.listChildTasks(runId)` (method confirmed used in `execution-fabric-service.ts:183`); reject if `existingChildren.length >= 6`.
     - Call `this.dispatchTaskFn` (or engine's internal task submission used by delegateChildTask — check what `dispatchTaskFn` signature `ExecutionFabricService` uses: it calls `this.dispatchTaskFn(request, opts)` returning task summary/run_id) with `{ role: targetEntry.role, agent_id: targetEntry.id, task/input..., }` and `auditContext: { ...parentAuditContext, parentRunId: runId, rootRunId: parentRootRunId ?? runId }` and tenant inheritance. Ensure `task-execution-engine` does NOT strip `parentRunId` or `agent_id` (line ~1491 already persists `auditContext.parentRunId`).
     - Wait up to `waitSeconds` (clamped 1..120s, default 30s) for child task completion using existing task-status polling helper (reuse the same wait helper `ExecutionFabricService` uses, extracted to a small shared function `waitForChildTerminal` so both Pro and Core paths share timeout-on-timeout semantics: return `{ ok: false, status: 'running', run_id, errorCode: 'wait_timeout', ... }` while child continues, or match existing Pro timeout return shape). Let's check `ExecutionFabricService` return fields and mirror `{ ok, decision: 'approved', runId, status, summary, errorCode?, errorMessage? }`.
6. Child execution uses the resolved Subagent's full effective config (`soul`, `mcp_tools`, `skills`, `memory_namespace`, `persona_overlay`): verified `ExecutionFabricService.delegateChildTask` passes `agent_id` at `execution-fabric-service.ts:306`; for the Core fallback path also pass `agent_id: targetEntry.id` in the child `DispatchRequest`. In `task-execution-engine.ts` child runs (`execAgent` selected by `resolveAgentForDispatch`) apply `resolveEffectiveAgentRuntime` to that `execAgent` (Section 5.4), so custom Subagent Soul/Skills/MCP/memory are used rather than bare Role defaults. Ensure `chat_exposure === 'subagent'` Subagent execution itself does NOT get `allowRuntimeDelegation` by default (unless explicitly `delegation_enabled: true` on that Subagent AND bounded depth ≤ 2 still applies via `parentRunId` chain).

### 7.3 `generic-agent.ts` tool description & candidates

Extend adapter delegation context (`ctx.delegation`) with optional:
- `allowedSubagentIds?: string[]` (whitelist)
- `candidates?: Array<{ id: string; role: string; description: string }>` (pre-resolved in engine from `agentRegistry.listCatalog()` filtered to enabled `chat_exposure === 'subagent'` + whitelist, capped at 50 entries to keep prompt bounded, each description truncated to 120 chars).

Tool definition changes when `ctx.delegation` present:
- `description` lists available subagents concisely (or instruction to pick `agent_id` from the listed IDs): e.g. `Available subagent agent_id values: builtin:coding/scout (代码侦查...), ...`. Include `agent_id` in `parameters.required` when `candidates` is provided in `subagents_only` mode? Better: keep `agent_id` optional in JSON schema for backward compatibility with supervisor mode, but in `subagents_only` mode set `required: ['agent_id', 'task']` and omit `role` property (or describe `agent_id` as required) — cleanest and prevents the model from calling raw `role` bypassing whitelist. In supervisor mode keep existing schema.
- Execution handler in `generic-agent.ts` (~line 663-700): before calling `ctx.delegation.delegateSubtask`, if `ctx.delegation.allowedSubagentIds` is an array, reject tool call locally (returns tool error JSON to model, no run created) when `args.agent_id` is missing or not in the array. Existing `MAX_DELEGATIONS_PER_RUN = 6` stays.

### 7.4 `pi_worker` fallback for delegation

In `dispatcher/adapters/pi-worker.ts` (~line 425-440, alongside existing `mcp_tools` fallback to `this.fallbackAdapter`):
- Also fall back to `this.fallbackAdapter` (`generic_agent`) when `ctx.delegation` is present (runtime delegation enabled) OR `ctx.workflowInvocation?.allowedWorkflows?.length` is present (already? check if workflow invocation needs fallback — out of scope unless trivial, include only `ctx.delegation` for this change to stay scoped). Emit audit event `reason: 'delegation_requires_generic_loop'`, `fallbackFrom: 'pi_worker_delegation'`.
- Ensure `task-execution-engine.ts` passes `ctx.delegation` into adapter context even when selected adapter is `pi_worker` (verify context assembly around line 2388 is adapter-agnostic — it is in `generic-agent` ctx builder; confirm shared execution ctx carries `delegation` so fallback adapter receives it!).

### 7.5 Child-run visibility in chat UI

- `AgentTeamService.sendChatMessage` after assistant reply completes: collect `stateStore.listChildTasks(runId)` (runId from dispatch result; trace parent run if dispatch returns wrapper — verify `dispatchTask` return `run_id` in chat path matches task whose `listChildTasks` are recorded) and map to small DTOs `{ run_id, agent_id, role, status, summary }`.
- Include `child_runs` in `sendChatMessage` result JSON (additive field). Frontend `App.tsx` attaches `child_runs` to the optimistic/returned assistant message bubble model (and on thread reload optionally omits or fetches — in-session display is sufficient and non-breaking); `ConversationStage.tsx` renders compact chips below the assistant bubble when `child_runs.length > 0` (e.g. `子 Agent · coding/scout ✓ 已完成`).

---

## 8. Skills CRUD & MCP Management

### 8.1 User Skills write API (`dispatcher/core/skills.ts`, `dispatcher/web/routes/roles-workers.ts`)

Existing: `GET /api/skills` (catalog), `GET /api/skills/:domain/:name` (with `content`).

Add:
- `PUT /api/skills/:domain/:name` — upsert **user** skill in `userSkillsDir` (`~/.kestreldock/skills/<domain>/<name>/SKILL.md`).
  - Validate `domain`, `name` against `^[a-z0-9][a-z0-9_-]{0,47}$`; resolve real target path and assert inside `userSkillsDir` (no symlink traversal).
  - Accept `{ description, content, required_tools?, optional_mcp_servers?, tags?, version? }` OR raw full `content` markdown containing YAML frontmatter. Normalize to a canonical `SKILL.md` with frontmatter `id: <domain>/<name>`, `name`, `description`, `version` (default `1.0.0`), `required_tools` (array of strings from allowed workspace tool names), `optional_mcp_servers`, `tags`, and body text. Validate with `SkillFrontmatterSchema` + size ≤ 16 KiB (`MAX_SKILL_BYTES`).
- If a **built-in** skill has the same canonical ID → writing user skill overrides built-in in user skills dir (verified `skills.ts:312` merge rule: user-layer skills override built-in skills with the same canonical ID). UI labels this `用户覆盖内置 Skill`; `DELETE` on such an overridden ID removes only the user copy and reveals the built-in skill again (`{ deleted: true, reverted_to_builtin: true }`); `DELETE` on a pure built-in skill with no user copy returns 404 `user_skill_not_found`.
- After write/delete: call `dispatcher.reloadRegistry()` (existing method used by role routes at `roles-workers.ts:153,173,185,...`) so `RoleRegistry.load` rebuilds `skillsCatalog` (`registry.ts:664`) AND `AgentRegistry.reload()` re-reads definitions against the updated catalog.
- `DELETE /api/skills/:domain/:name` — delete user skill directory `<domain>/<name>` under `userSkillsDir`. Refuse (`404`) if only built-in exists (built-in skills cannot be deleted; user can omit from selection). Check references in RoleRegistry roles and AgentRegistry definitions → if referenced, return **409** `{ code: 'skill_in_use', references }` (UI offers "从所有引用中移除" confirm or user removes from forms first — default safe 409).

### 8.2 MCP server CRUD in UI

Backend already provides (`roles-workers.ts:849-961`): `GET /api/mcp-servers`, `PUT /api/mcp-servers/:id`, `PATCH /api/mcp-servers/:id`, `DELETE /api/mcp-servers/:id`, `POST /api/mcp-servers/:id/test`.
- Work: add frontend client functions in `web/src/lib/api.ts` (`saveMcpServer`, `updateMcpServer`, `deleteMcpServer`, `testMcpServer`) and an inline MCP Server edit modal in the workbench (`McpServerFormModal.tsx`) mirroring Legacy `dispatcher/web/ui/views/mcp.ts` fields (id, transport stdio/streamable-http, command, args, url, env/header key-value pairs, `network_policy`, timeouts) with secrets-safe handling (existing GET masks secrets — on edit only send changed secret fields or pass `${ENV}` placeholders; follow Legacy `mcp.ts` convention).

### 8.3 Memory UI

Extract existing Workbench memory UI into reusable `MemoryPanel.tsx` using existing `api.ts` memory methods (`GET /api/agent-memory/:ns`, `PUT/DELETE /api/agent-memory/:ns/:key`, `DELETE /api/agent-memory/:ns`). **Verified backend behavior**: `consolidateAgentMemoryEntry` (`agent-memory-consolidator.ts:31-32`) is a **no-op when `memory_namespace` is empty** — automatic chat memory consolidation only happens for a non-empty namespace. Therefore the create/edit form always pre-fills a default `memory_namespace` of `agent:<id>` (editable, `AGENT_MEMORY_NAMESPACE_RE` compliant) so memory works out of the box, and shows a helper hint that clearing it disables automatic memory consolidation. `MemoryPanel` edits the exact namespace string in `memory_namespace` (no mismatched fallback namespace — `buildAgentProfileOverlayText` reads `agent.memory_namespace ?? agent.id`, so explicit `agent:<id>` keeps prompt injection and consolidation on the same namespace). Support filter by kind (`episodic`/`semantic`/`cursor`), add/edit text or JSON value, delete key, clear namespace with `window.confirm`.

---

## 9. Frontend Architecture (`web/`)

### 9.1 Navigation & Tab structure

Keep top-level rail item `'agents'` label `智能体与团队` (or `智能体与团队` unchanged). Inside `AgentsWorkbench.tsx`, sub-tabs become 5 tabs (`AgentsSubTab = 'assistants' | 'subagents' | 'roles' | 'teams' | 'schedules'`; map old `'agents'` value → `'assistants'` if persisted anywhere).

Sub-tab labels:
1. `日常 Agent` — assistants (`chat_exposure === 'assistant'`)
2. `子 Agent` — subagents (`chat_exposure === 'subagent'`, all sources: `builtin_role` implicit/overlay and `local_registry` custom subagents)
3. `Role 蓝图` — full Role + Group management (`getRoleGroups` data from `/api/groups` which includes roles with full fields + `soulContent`, or `GET /api/groups`)
4. `团队` — existing Teams + Arena JSX extracted to `TeamsPanel.tsx`
5. `定时任务` — existing Schedules JSX extracted to `SchedulesPanel.tsx`

### 9.2 Component breakdown (keep files maintainable; `AgentsWorkbench.tsx` becomes thin tab shell + shared data state)

New directory `web/src/features/agents/` additions:
- `AgentsWorkbench.tsx` — holds sub-tab state, loads catalog/roles/skills/mcp/workers via props or hooks, passes down; retains existing props interface from `App.tsx` as much as possible (avoid breaking `App.tsx` callers; extend props cleanly).
- `AssistantsPanel.tsx`:
  - Section A: 系统通用助手 card(s) (`id === 'general-assistant'`), shows Soul summary, skills/MCP counts, memory namespace, "修改配置", "恢复默认", "去对话".
  - Section B: 自定义日常助手 list (`chat_exposure === 'assistant'` excluding `general-assistant`). New assistant button opens `AgentConfigForm` with mode `'assistant'`. Cards show badges (`日常助手`, disabled state, `自定义覆盖` if `has_local_override`), buttons: `配置` / `去对话` / `删除` (custom only, confirm).
- `SubagentsPanel.tsx`:
  - Header note: `子 Agent 仅由通用助手、自定义助手、团队或工作流调用，不可直接对话。`
  - Toolbar: `新建子 Agent` (form mode `'subagent'`, Role selector required), `从 Role 蓝图派生` dropdown shortcut.
  - Cards for every catalog entry with `chat_exposure === 'subagent'`: shows Role binding, Soul source (`自定义 Soul` vs `Role SOUL`), MCP/Skills counts, `has_local_override` badge. Buttons: `配置` (overlay/local edit), `删除` (confirm; local → hard delete, builtin → confirm text explains tombstone removal and restorability), `去对话` **never rendered** (`canChat` false).
  - Collapsed bottom section: `已移除的内置子 Agent (N)` driven by catalog `tombstoned_agent_ids` with `恢复` button per ID calling `POST /api/agents/:id/restore-default`.
- `RolesPanel.tsx`:
  - Groups list/tree with Group create/edit/enable-disable/delete/restore (`overrides` tombstone). Group form modal (`groupId`, title, description, enabled, default_adapter, etc.).
  - Roles cards grouped by group; each shows adapter, data_policy, write_access, tools/skills/mcp counts, enabled status. Actions: `编辑蓝图` (full form including `SOUL.md` editor textarea loading `soulContent`, `tools` multi-input, `skills` multi-select, `mcp_tools` editor, `adapter` select `pi_worker|cli_worker|generic_agent|tool_worker|hybrid_two_stage`, `worker_id`/`allowed_workers`/`default_worker`, `data_policy`, `network` constraints, `sandbox_profile`, `permission_tier`, `timeout_seconds`, `max_turns`, `allow_nested_subagents` checkbox), `新建蓝图` (group choice or new group), `启停` toggle (`PATCH`), `删除` (confirm; 409 `role_in_use` displays referencing Agent list), `恢复默认` (when user override or tombstone exists), `派生子 Agent` (jumps to `SubagentsPanel` create form prefilled with Role + default subagent name), `作为模板新建助手` (jumps to `AssistantsPanel` create form prefilled from Role: `soul` = `soulContent`, `skills` = Role skills, `mcp_tools` = Role mcp_tools, `role` = Role id).
- `AgentConfigForm.tsx` (shared by Assistants & Subagents; props `mode: 'assistant' | 'subagent'`, `initial`, `roles`, `skills`, `mcpServers`, `subagentCandidates`, `onSubmit`, `onCancel`):
  - **Basic**: `id` (disabled on edit), `description` (display name for custom/assistant; label explains it is shown in chat selector), `enabled` checkbox, `role` selector (for `assistant` shown under "运行基线 / 模板来源（仅提供默认安全边界）"; for `subagent` required "绑定 Role 蓝图" — disabled on edit of overlay system subagent since overlay doesn't change role).
  - **Soul**: large textarea (`soul`, up to 12,000 chars, char counter) with buttons `从 Role SOUL 导入` and `清空（回退 Role SOUL）`. Also optional `persona_overlay` (advanced, ≤2000 chars, labeled 附加语气/视角微调).
  - **Skills**: `SkillPicker` multi-select from global skills catalog (up to 12) with skill detail preview (`GET /api/skills/:domain/:name`) + `新建 Skill` inline modal (`SkillEditorModal.tsx` calling `PUT /api/skills/:domain/:name`, with frontmatter fields + body textarea). Note user skills they create can be deleted via Skill management small popover (or from a compact `Skill 库管理` modal on RolesPanel/AssistantsPanel toolbar calling `DELETE /api/skills/:domain/:name` for user skills).
  - **MCP**: `McpBindingEditor` — list of bound servers `{ server, allow: string[] }`; add server dropdown from global MCP servers (`allow` default `['*']` or checkbox list after fetch/test tool list); remove binding; edit `allow` comma-separated tool filter; `新增/编辑 MCP Server` modal + `测试` button.
  - **Memory**: `memory_namespace` input (placeholder default) + inline `MemoryPanel` (visible on edit when namespace known or derived).
  - **Subagent delegation (`mode === 'assistant'` only)**:
    - `delegation_enabled` checkbox (default true)
    - Whitelist mode radio: `全部子 Agent` (`allowed_subagents` undefined) vs `指定子 Agent 白名单` (checkbox list of all current `chat_exposure === 'subagent'` enabled entries → array of IDs; explicit `[]` allowed = none, with hint that selecting none disables delegation).
  - **Advanced / Execution**: `preferred_worker` (dropdown from workers API or text with datalist), `network_scope` (`local_only` / `any` with hint that `any` is blocked on `local_only` Role), `reasoning_style`, `model_tier`, `focus_bias` tags, `allowed_workflows` multi-select (from existing workflows prop/api), `chat_exposure` read-only badge (set by mode).
- `TeamsPanel.tsx`, `SchedulesPanel.tsx` — move existing tested JSX/logic verbatim from `AgentsWorkbench.tsx` (including recent BUG-029–BUG-036 fixes: `teamId`/`coordinationMode` normalizers, disabled-agent filtering, schedule next-run/status info). Do not regress those fixes!

### 9.3 `agent-lifecycle.ts` policy updates

Update `getAgentActionPolicy` and its unit tests (`dashboard-v3-agent-lifecycle.test.ts` etc.):
- `general-assistant`: `canChat: enabled`, `canEdit: true`, `canDelete: false`, `canResetDefault: true`, `canViewMemory: true`.
- `builtin:*` / `role:*` / other `chat_exposure === 'subagent'` system-derived: `canChat: false`, `canEdit: true` (overlay), `canDelete: true` (tombstone), `canResetDefault: has_local_override || true` (restore-default safe even when no override — idempotent).
- `local_registry` agents: `canEdit: true`, `canDelete: true`; `canChat = enabled && chat_exposure !== 'subagent'`.
- Update `web/src/lib/domain-normalizers.ts` `AgentSummary` with the catalog view fields (`delegation_enabled`, `allowed_subagents`, `has_local_override`, `has_custom_soul`, `data_policy`, etc.). Editor prefill uses `getAgentConfig(id)` (`GET /api/agents/:id`) returning full effective config including full `soul` text, `mcp_tools`, `skills`, `memory_namespace`, `persona_overlay`, `preferred_worker`, `network_scope`, etc.; catalog list intentionally omits full `soul` to avoid 40 × multi-KB payloads on every `refreshAll`.
- **Agent `data_policy` field in `AgentConfigForm`** (`mode === 'assistant'` or also subagent basic advanced): select `local_only` (`仅本地模型/本地 MCP，隐私优先`) / `cloud_allowed` (`允许云端模型与外网 MCP`). For mode `assistant`, changing `data_policy` to `local_only` when current MCP selection contains an `allow_egress` server immediately warns inline in the form (and backend still validates strictly on save returning 400 with server name). New-from-blank assistant form defaults `data_policy: 'cloud_allowed'` and `role: 'general/researcher'`; template import pre-fills `data_policy` from template Role; `general-assistant` edit form pre-fills effective `data_policy` from `GET /api/agents/general-assistant` (defaults `local_only` inherited from `general/researcher`).

Update `api.ts` client: `getAgentConfig(id)` (`GET /api/agents/:id`), `upsertAgent` extended body fields (and handles overlay PUT transparently), `deleteAgent`, `restoreAgentDefault(id)`, `saveSkill`, `deleteSkill`, `saveMcpServer`, `deleteMcpServer`, `testMcpServer`, Role/Group CRUD helpers (`saveGroup`, `updateGroup`, `deleteGroup`, `createRole`, `saveRole`, `patchRole`, `deleteRole`, `restoreRole`).

### 9.4 i18n

Dashboard `web/` uses bilingual `lang: 'zh' | 'en'` in some components and hardcoded Chinese in `AgentsWorkbench.tsx` (check file convention). Match surrounding convention: use existing language prop/dictionary pattern in `web/src` for new labels where a `lang` prop is passed, else consistent Chinese labels like current `AgentsWorkbench`. Keep EN support for new keys if `AgentsWorkbench` already uses `t(...)` — builder checks file and follows its local pattern.

---

## 10. Security & Boundary Invariants (must be verified by tests)

1. Direct user chat to any Subagent (`chat_exposure === 'subagent'`, including custom-ID Subagents and tombstone-restored ones) still throws `agent_is_subagent_only` before `appendChatMessage` (403 via HTTP route).
2. Hidden/tombstoned built-in Subagents or deleted local Agents cannot be dispatched by `agent_id` or targeted by `delegate_subtask` (even by passing their `role` string — closure resolves concrete registered subagent entry and fails if tombstoned).
3. Delegation from daily chat can ONLY target `chat_exposure === 'subagent'` entries and MUST respect `allowed_subagents` whitelist (test exact match: `builtin:coding/scout` allowed while `builtin:writing/writer` denied with `delegation_not_allowed`; assistant target `general-assistant` or another custom assistant ID denied).
4. Child `data_policy` never escalates above parent's (`local_only` parent cannot delegate to `cloud_allowed` subagent; child `network_scope` tighten-only; inherited tenantId preserved).
5. Independent MCP/Skill/Soul on an assistant never loosens `sandbox_profile` write protection, `permission_tier`, or Role `data_policy` (`network_scope` tighten-only check preserved).
6. Overlay YAML and `overrides.yaml` parsing validate with zod and fall back safely on malformed user edits (log warning and skip invalid overlay entries rather than crashing `AgentRegistry`/`RoleRegistry` startup — use `.safeParse` per overlay entry in `reload()` and skip invalid ones with `console.warn`, while route writes validate strictly and reject 400 before persisting!).
7. `PUT /api/skills/:domain/:name` and `DELETE` prevent path traversal (`..`, slashes, symlink escapes) and enforce size limits; MCP env/api keys remain masked in GET responses (existing masking preserved).
8. Tombstone/overlay persistence is atomic and survives `AgentRegistry` full `reload()` and `RoleRegistry.load()`.

---

## 11. Existing Contracts Intentionally Changed (update tests explicitly)

1. `AgentRegistry.upsertAgent`/`deleteAgent` on `builtin:*`/`role:*`:
   - Previously threw error for direct registry `upsertAgent`/`deleteAgent` — keep `AgentRegistry.upsertAgent`/`deleteAgent` low-level reserved-prefix rejection OR route overlay at registry method level? **Decision**: implement overlay handling inside `AgentRegistry.upsertAgent` and `AgentRegistry.deleteAgent` themselves (so both `Dispatcher` facade and routes and tests calling registry methods get consistent behavior — no divergent facades!). For `deleteAgent('general-assistant')` throw a typed error with code `builtin_general_assistant_protected` mapped by route to 409. `resetAgentOverride` exposed on registry. Update tests that expected `deleteAgent('builtin:...')` to throw "Cannot delete" — now they assert tombstone behavior + `resetAgentOverride` restores.
2. `PUT /api/agents/:id` for `builtin:`/`general-assistant` previously might have rejected or been blocked in UI — now writes overlay. `enabled`, `chat_exposure` rules: overlay forces entry's fixed `chat_exposure`.
3. `RoleManager.deleteOrRevertRole` for built-in Role previously threw "Disable it instead" when no user override — now writes tombstone `deleted: true` unless `role_in_use` (409).
4. Local custom `assistant` Agents' `mcp_tools` and `skills` previously failed validation if outside Role's `mcp_tools`/`tools` cap — now accepted (validated against global MCP server pool & skill catalog) and applied at runtime. Subagent local Agents (`chat_exposure: 'subagent'`) also use independent config validation (`isLocalOrOverlay` true) since users configure them as instances; safety envelope (`data_policy`, sandbox) still holds.
5. `RoleManager.saveRole` previously forced `allow_nested_subagents: false` — now honors input or existing value.

Search and update affected existing suites: `agent-registry.test.ts`, `dashboard-v3-agent-lifecycle.test.ts`, `p39-agent-full-customization*` / P36.1 persona overlay tests (keep tightening for implicit non-overridden agents and supervisor contracts), `p36`/MCP narrowing tests, RoleManager tests, web routes tests. Run full `npm test` and `npm run test:security` and promote all new test files into `scripts/run-tests.mjs` `SECURITY_TEST_FILES`.

---

## 12. Verification Plan

### Automated unit/integration tests (new files)

1. `tests/unit/agent-overlay-and-hierarchy.test.ts`:
   - Create local subagent (`chat_exposure: 'subagent'`, normal ID) → `getAgent` present with `subagent`, `chat` guard rejects direct chat; local assistant has default `delegation_enabled === true`, local subagent default `false`.
   - Overlay on `builtin:coding/scout` (`description`, `soul`, extra MCP binding beyond role `mcp_tools` when `mcpServerExists` stub returns true, skills beyond role tools via union) → effective entry + `resolveEffectiveAgentRuntime` reflect changes, persisted across fresh `AgentRegistry` instance pointing at same temp files.
   - Tombstone `deleteAgent('builtin:coding/scout')` → absent from `entries` and catalog, in `tombstoned_agent_ids`, `getAgent` undefined; `resetAgentOverride` restores original.
   - `general-assistant` overlay edit Soul/MCP/skills works, `chat_exposure` stays `assistant`, `deleteAgent('general-assistant')` rejects `builtin_general_assistant_protected`, `resetAgentOverride` reverts.
   - Route tests: `PUT /api/agents/builtin:...` 200 overlay; `DELETE` 200 tombstone; `DELETE /api/agents/general-assistant` 409; `POST /api/agents/:id/restore-default` 200; invalid `chat_exposure` 400 still.
2. `tests/unit/role-blueprint-crud-and-tombstone.test.ts`:
   - Built-in role `PUT` writes user override `SOUL.md` + fields (`allow_nested_subagents` honored), `GET /api/groups` reflects `soulContent`.
   - `DELETE` on built-in role without user override tombstones it (`RoleRegistry.get` undefined, `overrides.yaml` `deleted: true`); `restore-default` brings back factory role.
   - `DELETE` on role referenced by a `local_registry` agent returns 409 `role_in_use` and does not delete; after reassigning/deleting referencing agent, delete succeeds.
   - Group CRUD and built-in group tombstone/restore.
3. `tests/unit/assistant-subagent-delegation.test.ts`:
   - Direct chat to assistant passes `allowRuntimeDelegation: true` + `delegationAllowedSubagents` to dispatch; subagent target still 403 with zero message writes.
   - `allowed_subagents: []` → `allowRuntimeDelegation: false` (no delegation ctx in adapter).
   - `delegate_subtask` closure with `delegationTargetMode: 'subagents_only'` and whitelist: allows whitelisted `subagent` entry (returns child summary); rejects non-whitelisted subagent (`delegation_not_allowed`), rejects `assistant` target, rejects tombstoned `role` shortcut (`role: 'coding/scout'` when `builtin:coding/scout` is tombstoned must fail, not dispatch raw role).
   - Core fallback (engine with `executionFabric` undefined / `delegateChildTaskFn` undefined): creates child task with `parentRunId`, `agent_id`, inherited `tenantId`, respects depth > 2 denial and max children 6 denial and `data_policy` escalation denial.
   - `pi-worker.ts` fallback: when `ctx.delegation` present, calls `fallbackAdapter` (`generic_agent`) with reason `delegation_requires_generic_loop`.
   - `generic-agent.ts` tool schema in `subagents_only` mode requires `agent_id` and lists allowed candidates in description; local tool guard rejects out-of-whitelist `agent_id`.
4. `tests/unit/skills-crud-api.test.ts`:
   - `PUT /api/skills/:domain/:name` writes valid user `SKILL.md` (with `required_tools`) visible in `GET /api/skills`; size > 16 KiB rejected; `../` domain/name rejected; `DELETE` removes user skill; referenced skill `DELETE` returns 409; built-in-only `DELETE` returns 404/403 and built-in remains.
5. Extend `web` pure tests (`tests/unit/daily-chat-domain.test.ts` or new `agent-workbench-domain.test.ts`): `isDailyChatAgent` still excludes subagents; workbench tab partition helpers (`partitionAgentsByExposure`, `canDeleteAgentPolicy`) behave as expected.

### Full gates & Live verification

- `npm run typecheck` (node + web), `npm run build`, `npm test`, `npm run test:security`, `git diff --check`.
- Build and restart local KDK + Web services on mac-m5.
- Computer Use real Chrome acceptance on `http://127.0.0.1:8787/`:
  1. 日常 Agent tab: only `general-assistant` + custom assistants; `general-assistant` opens config, set a distinctive Soul rule, save, verify catalog shows it and chat obeys Soul; 恢复默认 works.
  2. Create custom assistant from Role template with custom Soul, an extra global Skill, a configured MCP server (or test create a local stdio mock MCP server config via UI modal), memory namespace + add a memory entry, and subagent whitelist containing only one subagent. Verify it appears in daily chat selector; subagent `builtin:` agents do NOT appear in daily selector.
  3. 子 Agent tab: verify `builtin:coding/scout` etc. present with no `去对话` button; create a new custom Subagent (`subagent_demo`) bound to a Role; edit a `builtin:` subagent description via overlay; delete `builtin:` subagent (tombstone) → disappears, restore-default → reappears. Direct `POST /api/agent-chat/send` to custom Subagent returns 403.
  4. Role 蓝图 tab: create a test Group + test Role with custom `SOUL.md`, edit Role, disable/enable, create Role → derived/parent behaviors correct; delete user Role works; delete a non-referenced built-in Role (tombstone) → gone from `GET /api/groups` active roles and from `builtin:<role>` catalog, restore-default → restored. Attempt delete of a Role referenced by custom assistant returns 409 with reference list.
  5. Delegation live test: configure custom assistant whitelist to include a fast subagent, send a chat prompt asking it to delegate a small subtask to that subagent; verify assistant response arrives, subagent child run executed with `parentRunId` and `agent_id` of subagent (verify via `/api/agents/runs` or state store/API), `child_runs` badges shown under assistant bubble. Also verify direct user chat to that subagent remains 403.
  6. Cleanup all test Assistants, Subagents, Roles, Groups, Skills, MCP servers, memories, threads; restore all built-in overrides/tombstones to clean baseline; verify via read-only API checks.

---

## 13. Left to the Builder (Implementation Details)

- Exact internal helper names/file organization (`agent-effective-config.ts` etc.) and extracting `TeamsPanel`/`SchedulesPanel` cleanly without changing their props behavior.
- Reusing existing task wait/poll helper for Core delegation timeout behavior (must mirror existing Pro `delegateChildTask` return fields).
- Modal vs inline drawer styling consistent with existing `web/src/styles/shell.css` classes (reuse modal/drawer/card/form classes already in the stylesheet; add minimal scoped CSS only where needed).
- Exact restore bar placement inside Subagents/Roles panels (collapsed `<details>` block using existing styles).
- Keeping legacy `/legacy` routes working (additive API changes only; no removal of existing response keys).
