# V3 Phase 1: Data-Safety Fixes & 智能体与团队 Parity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the v3 settings/role silent data-loss bugs and bring v3「智能体与团队」(Agents, Roles, Teams/Arena, Chat extras, Schedules) up to full functional parity with v2 for those areas.

**Architecture:** Add zero-runtime-import pure TypeScript model/normalizer modules (`*-model.ts` and extensions in `web/src/lib/domain-normalizers.ts`) for form state ↔ API payload mapping and wire-shape normalization; consume them from native Preact components. Keep REST contracts unchanged — all needed backend endpoints already exist. Unit tests load pure modules via `typescript.transpileModule` + `node:vm` (with throwing `require`) and are registered in the security allowlist. Legacy `/legacy` links and routes stay untouched in Phase 1.

**Tech Stack:** TypeScript (Node `tsc` + Preact `web/tsconfig.json`), Preact hooks (`preact/hooks`), Node built-in `node:test` / `node:assert/strict` / `node:vm` / `node:fs`, Vite for web bundle.

**Spec:** `docs/superpowers/specs/2026-12-27-v3-full-parity-replace-v2-design.md` (sections §3, §4 Phase 1, §6; spec §6.3 and §6.7 updated on 2026-12-27 to match comma-separated MCP args and `max_concurrent_tasks` null-roundtrip).

## Global Constraints

- Branch from local `main` as `feat/v3-phase1-agents-parity`; merge to local `main` after verification. **Never `git push` to GitHub.**
- Never touch untracked `outputs/` (`git add` explicit file paths only). Never commit or modify unrelated files.
- Pure model modules (`role-form-model.ts`, `mcp-server-form-model.ts`, `team-form-model.ts`, `schedule-form-model.ts`, additions in `agent-form-payload.ts`, `domain-normalizers.ts`) MUST have **zero runtime imports** (`import type` only) so unit test `vm` loader's throwing `require` never fires.
- New unit test file `tests/unit/dashboard-v3-phase1-models.test.ts` MUST be added to `SECURITY_TEST_FILES` in `scripts/run-tests.mjs` (entries are relative paths without `tests/` prefix and end in `.test.js`, e.g. `'unit/dashboard-v3-phase1-models.test.js'`) so both `npm test` and `npm run test:security` execute it. `scripts/run-security-tests.mjs` simply spawns `run-tests.mjs --security` — no separate list to edit.
- Test command convention: run `npm run build` once before `node --test` runs (compiles TS tests into `dist/tests/unit/` and bundles web). Targeted run example: `npm run build && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js`. Also run `npm run typecheck` (checks both `tsconfig.json` and `web/tsconfig.json`).
- Pre-commit hook runs `typecheck` and `build` automatically on every `git commit`.
- UI styling: reuse existing global classes (`inline-card`, `field-stack`, `field-group`, `field-label`, `field-input`, `field-select`, `field-textarea`, `mono`, `pill-btn primary`, `status-chip ok|err|accent|warn`, `agent-form-grid`, `mcp-binding-row`, `skill-pick-list`, `skill-pick-row`, `inline-card-head`, `kdk-modal-backdrop`, `kdk-modal-card`, `entity-card`, `grid-cards`). No new dependencies, no CSS framework, no iframe.
- Keep all existing v3 behavior working (Skill editor modal, MemoryPanel, Soul import/clear, MCP allow text editor in `AgentConfigForm`, Role tombstones/restore, existing Inbox & `InspectorDrawer` approvals, `App.tsx` working-bubble indicator).
- Backend field facts verified from code (do not re-guess):
  - `GET /api/groups` returns `groups` (each with full `roles` including `queue_priority` and `max_concurrent_tasks`) plus `capabilities` (array of capability names) and `tombstoned_role_ids`/`tombstoned_group_ids`. Roles for dropdowns come from `roleGroups` — there is NO `GET /api/roles` list route.
  - `GET /api/backends` returns `{ ...snapshot, pool_health, trust_mode, builtin_roles, available_drivers }`; `snapshot` has `backends`, `capability_bindings` (snake_case, `Record<string, { backend: string; model_id?: string; model?: string; reasoning_mode?: string; fallbacks?: unknown[] }>`) and `allow_cloud_for_builtin_roles`.
  - `PUT /api/mcp-servers/:id` body `max_concurrency` / `tool_timeout_seconds` / `idle_ttl_seconds` fall back to `existing` if non-number, while `cwd` does NOT fall back — so `cwd` must always be sent on save for stdio servers that have a cwd.
  - `POST /api/workers/:id/test`: `{ live: true }` runs L3 `liveSmokeTestWorker` (HTTP 400 when `result.ok === false`); otherwise runs `testWorker` (L1/L2). `api.testWorker(id, { live: true })` must send `{ live: true }`.
  - `POST/PUT /api/roles` `mcp_tools` passes through `parseMcpToolsField` (`roles-workers.ts:14-30`) which **drops entries with empty `allow` arrays**. `worker_id` is persisted by `roleManager.saveRole` only when `adapter === 'cli_worker'`.
  - `PUT /api/teams/:id` accepts partial body with camelCase or snake_case (`name`, `description`, `coordination_mode`/`coordinationMode`, `lead_agent_id`/`leadAgentId`, `lead_role_id`/`leadRoleId`, `members`, `shared_instructions`/`sharedInstructions`). Sending both `lead_agent_id` and `lead_role_id` keys (one `null`) reliably clears the other.
  - Team members go through `normalizeMembers` (`team-repository.ts:128-175`): accepts `memberId`/`member_id`, `agentId`/`agent_id`, `roleId`/`role_id` (defaults to `'general/researcher'` when blank), `label`, `responsibility`, `personaHint`/`persona_hint`. At execution, members with `agentId` resolve their role from the agent (`resolveMemberTarget` in `agent-team-service.ts`), so `roleId` on an agent member is just a placeholder; role-only members use `roleId`.
  - `GET /api/teams` returns raw `AgentTeamRecord[]` (`teamId`, `coordinationMode`, `leadAgentId`, `leadRoleId`, `sharedInstructions`, `description`, `members` with `memberId`, `agentId`, `roleId`, `label`, `responsibility`, `personaHint`) — `App.tsx` normalizes via `normalizeTeamSummaries` before passing to `TeamsPanel`.
  - `GET /api/team-runs` returns `{ runs }` of raw `AgentTeamRunRecord` (`teamRunId`, `mode: 'single_team'|'arena'`, `status`, `prompt`, `teamIds`, `rubric`, `results` = **object keyed by `teamId`** of `{ teamId, teamName, status, finalSummary, finalOutput, durationMs, memberResults: [{ memberId, label, agentId, roleId, responsibility, taskRunId, status, summary, durationMs }] }`, `judgeVerdict: { winnerTeamId, winnerTeamName, rationale, scoresByTeamId: Record<string, number>, judgedBy, decidedAt } | null`, `humanWinnerTeamId`, `humanWinnerNote`, `createdAt`, `updatedAt`). `GET /api/team-runs/:id` returns `{ teamRun }` of the same raw record. **Current `TeamsPanel` expects `tr.runId` and `tr.results` array — that mismatch breaks list keys and hides results columns; this plan normalizes at the API client boundary and fixes the panel.**
  - Chat message wire records have `senderRole` and `metadata` (with `metadata.teamRunId` for team/arena replies, `metadata.linkedWorkflows` and/or top-level `linkedWorkflows` array of `{ runId, workflowId, status, awaitingApprovalStage }`). `api.approveWorkflowStage(runId, stageId, status: 'approved' | 'rejected', note: string)` already exists and calls `POST /api/workflow-runs/:runId/stages/:stageId/approve`.
  - `POST /api/agent-chat/send` reads `allow_runtime_delegation` or `allowRuntimeDelegation` (`routes/teams.ts:291`).
  - Schedules routes accept snake_case or camelCase fields on both `POST /api/schedules` and `PATCH /api/schedules/:id`. `GET /api/schedules/:id` returns `{ schedule, runs }` (`schedule` uses camelCase fields like `cronExpr`, `intervalSeconds`, `targetKind`, `memoryNamespace`, `overlapPolicy`, `misfirePolicy`, `maxDailyRuns`, `dailyTokenBudget`, `maxConsecutiveFailures`, `preflightTool`, `preflightArgs`, `inputs`, `eventType`, `targetVersion`). `POST /api/schedules/validate-cron` body `{ cron_expr, timezone }` returns `{ valid: true, nextRunAt }` (200) or `{ valid: false, error }` (400 → `apiJson` rejects; catch and show `err.message`). `POST /api/schedules/events` body `{ event_type, payload }` returns `{ triggeredCount, runs }`. `POST /api/schedules/:id/reset-circuit` exists (paired with `/trigger` at `schedules.ts:184`).
  - `POST /api/schedules/:id/trigger` and `/reset-circuit` exist — verify in `routes/schedules.ts:184-224` whether `reset-circuit` action param is the second segment of `^/api/schedules/([^/]+)/(trigger|reset-circuit)$` (it is — regex line 184).
  - System overlay agent IDs (`general-assistant`, `builtin:*`, `role:*`) ignore `version`/`owner`/`compatibility`/`role`/`chat_exposure` on `PUT /api/agents/:id` (`upsertAgent` overlay branch). `PUT` for custom agents overwrites `version` (default active_version), sets it active, and clears rollout.

## Review Focus

The five input classes / failure modes most likely to bite users that no single happy-path UI test covers (each pinned to a unit test in the owning task):

1. **Role with per-tool `allow: ['tool_a']` (and one binding temporarily set to `allow: []`) saved without touching MCP controls** → non-`*` allow lists preserved verbatim, empty-allow bindings omitted rather than widened to `['*']` (Task 2 test).
2. **MCP stdio server with `cwd: '/path/with space'`, non-default `max_concurrency: 8`, `tool_timeout_seconds: 30`, `idle_ttl_seconds: 45`, and an arg containing spaces** → user clicks Test or Save in modal → all five values roundtrip intact (`buildMcpServerSaveBody` keeps `cwd`, numeric fields, and space-containing arg) (Task 2 test).
3. **Backend `queue_priority = -5` and `max_concurrent_tasks = 3` on an existing Role edited for `description` only** → both survive roundtrip; setting `max_concurrent_tasks` input to `''` sends `null` rather than dropping to default/uncontrolled (`role-manager.ts:305` treats `undefined` as keep-existing, `null` as clear) (Task 2 test).
4. **Team run from backend with `teamRunId` and `results` as a dictionary keyed by teamId, plus judge score map and human pick override** → `normalizeTeamRunSummary` produces a non-empty `runId`, array `results` (so `.map` never throws and columns render), and `winnerTeamId` prefers `humanWinnerTeamId` over `judgeVerdict.winnerTeamId` (Task 1 test).
5. **Schedule with `trigger_kind = 'interval'` or `'event'`, non-UTC timezone, and malformed JSON typed into `inputs` or `preflight_args`** → valid interval/event payload contains the right keys (no stale cron-only assumptions), and malformed JSON throws a readable validation error **before** any network call instead of sending `{}` (Task 6 test).

---

### Task 1: API client types/methods and wire normalizers (Team & TeamRun & shared types)

**Files:**
- Modify: `web/src/lib/api.ts` (interfaces at lines 73–95, 126–186, 229–264, 318–324; `api` methods at 672–795, 878–895, 911–931)
- Modify: `web/src/lib/domain-normalizers.ts` (line 1 type imports; `normalizeTeamSummaries` at 38–56; append `normalizeTeamRunSummary` and `normalizeTeamRunSummaries`)
- Test: `tests/unit/dashboard-v3-phase1-models.test.ts` (create)
- Modify: `scripts/run-tests.mjs` (`SECURITY_TEST_FILES` array near line 17)

**Interfaces:**
- Consumes: existing `apiJson` helper and `domain-normalizers.ts` local helpers `record(value: unknown): Record<string, unknown>` and `text(value: unknown): string | undefined` (check `domain-normalizers.ts` helper names at lines 9–17 — `record` and `text` are used in `normalizeTeamSummaries`; reuse them).
- Produces (used by later tasks and UI components):
  - `RoleSummaryInGroup` adds `queue_priority?: number; max_concurrent_tasks?: number | null;`
  - `McpServerSummary` adds `cwd?: string; max_concurrency?: number; tool_timeout_seconds?: number; idle_ttl_seconds?: number; cached_tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;` (note: `listServers()` returns config objects with `cached_tools`; keep existing `tools?: string[]` untouched)
  - `WorkerSummary` adds `title?: string; auth_hint?: string; circuit_expires_at?: string | null;`
  - `BackendSummary` unchanged; `api.getBackends` return type becomes `apiJson<{ backends?: BackendSummary[]; capability_bindings?: Record<string, { backend: string; model_id?: string; model?: string; reasoning_mode?: string; fallbacks?: Array<{ backend: string; model_id?: string }> }>; allow_cloud_for_builtin_roles?: boolean; available_drivers?: string[] }>` (verify `model_id` vs `model` key in `capability_bindings` values when reading `backend-store.ts` `CapabilityBinding` interface — type `model_id?: string` and handle `model` fallback in RolesPanel display helper).
  - `AgentConfigDetail` adds `compatibility?: { platforms?: string[]; architectures?: string[] };`
  - `TeamSummary`:
    ```ts
    export interface TeamSummary {
      id: string;
      name: string;
      description?: string;
      mode: string;
      leadAgentId?: string | null;
      leadRoleId?: string | null;
      sharedInstructions?: string | null;
      members?: Array<{
        memberId?: string;
        agentId?: string | null;
        role?: string;
        roleId?: string;
        label?: string | null;
        responsibility?: string | null;
        personaHint?: string | null;
      }>;
    }
    ```
  - `TeamRunMemberResultView` and `TeamRunOutcomeView` (exported from `api.ts`):
    ```ts
    export interface TeamRunMemberResultView {
      memberId: string;
      label?: string | null;
      agentId?: string | null;
      roleId?: string;
      status?: string;
      summary?: string;
      durationMs?: number;
      taskRunId?: string | null;
    }
    export interface TeamRunOutcomeView {
      teamId: string;
      teamName?: string;
      status?: string;
      summary: string;
      finalOutput?: Record<string, unknown> | null;
      score?: number;
      durationMs?: number;
      memberResults?: TeamRunMemberResultView[];
    }
    ```
  - `TeamRunSummary` (redefined to normalized UI shape — only `TeamsPanel.tsx` consumes `TeamRunSummary` today):
    ```ts
    export interface TeamRunSummary {
      runId: string;
      mode?: string;
      kind?: string;
      status: string;
      prompt?: string;
      teamId?: string;
      teamIds?: string[];
      rubric?: string[];
      winnerTeamId?: string | null;
      humanWinnerTeamId?: string | null;
      humanWinnerNote?: string | null;
      judgeVerdict?: {
        winnerTeamId?: string | null;
        winnerTeamName?: string | null;
        rationale?: string;
        scoresByTeamId?: Record<string, number>;
        judgedBy?: string;
      } | null;
      createdAt?: string;
      updatedAt?: string;
      results?: TeamRunOutcomeView[];
    }
    ```
  - `ScheduleSummary` adds: `targetVersion?: string | null; inputs?: Record<string, unknown>; eventType?: string | null; overlapPolicy?: 'skip' | 'allow' | 'cancel_previous'; misfirePolicy?: 'skip_stale' | 'run_once'; maxDailyRuns?: number; dailyTokenBudget?: number | null; maxConsecutiveFailures?: number; memoryNamespace?: string | null; preflightTool?: string | null; preflightArgs?: Record<string, unknown>;`
  - `normalizeTeamSummaries(input: unknown): TeamSummary[]` — preserves existing `id`, `name`, `mode`, `description` and additionally maps `leadAgentId` (or `lead_agent_id`), `leadRoleId` (or `lead_role_id`), `sharedInstructions` (or `shared_instructions`), and per-member `memberId`, `agentId` (`string | null` — keep `''` as `null`), `role` and `roleId` (from `role` or `roleId`), `label`, `responsibility`, `personaHint` (from `personaHint` or `persona_hint`). Existing fields asserted in `tests/unit/dashboard-e2e-domain.test.ts:44-58` stay populated identically.
  - `normalizeTeamRunSummary(input: unknown): TeamRunSummary` (pure in `domain-normalizers.ts`):
    - `runId` = `text(source['runId']) ?? text(source['teamRunId']) ?? ''`; copy `status` (`text(...) ?? 'running'` fallback `'unknown'` fine — keep string), `prompt`, `mode` (also mirror into `kind: mode`), `teamIds` (array of strings when array), `rubric` (array of strings when array), `humanWinnerTeamId` (`string | null`), `humanWinnerNote` (`string | null`), `judgeVerdict` (when object: copy `winnerTeamId`, `winnerTeamName`, `rationale`, `scoresByTeamId` (object of numbers), `judgedBy`; else `null` or omit), `createdAt`, `updatedAt`.
    - `winnerTeamId` = `text(source['humanWinnerTeamId']) ?? text(source['judgeVerdict'] && record(source['judgeVerdict'])['winnerTeamId']) ?? text(source['winnerTeamId']) ?? null`.
    - `results`: if `source['results']` is a non-null non-array object → map `Object.entries` to `TeamRunOutcomeView` using record key as `teamId` fallback, `finalSummary` (or `summary` or `output` string) as `summary`, `score` from `scoresByTeamId[teamId]` when finite number, plus `status`, `finalOutput`, `durationMs`, `memberResults`; if `source['results']` is an Array (legacy tests) → normalize each element with `teamId` and `summary` (`summary ?? output`). Filter out items with empty `teamId`.
  - `normalizeTeamRunSummaries(input: unknown): TeamRunSummary[]` = array guard + `.map(normalizeTeamRunSummary).filter(r => r.runId.length > 0)`.
  - `api` method additions/changes (all thin wrappers around `apiJson` using `encodeURIComponent` for path segments; methods in `api` object literal):
    - `getTeamRuns: () => apiJson<{ runs?: unknown[] }>('/api/team-runs?limit=40').then((res) => ({ runs: normalizeTeamRunSummaries(res.runs) }))` returning `Promise<{ runs: TeamRunSummary[] }>`; `getTeamRun: (runId: string) => apiJson<{ teamRun: unknown }>(`/api/team-runs/${encodeURIComponent(runId)}`).then((res) => ({ teamRun: normalizeTeamRunSummary(res.teamRun) }))` returning `Promise<{ teamRun: TeamRunSummary }>`. Both normalize **inside `api.ts`** at the API boundary. Safe to `import { normalizeTeamRunSummaries, normalizeTeamRunSummary } from './domain-normalizers'` in `api.ts`: `api.ts` already has a runtime import from feature code at line 1 (`buildBundleImportBody`), and `domain-normalizers.ts` imports from `./api` with `import type` only (erased at compile time — zero runtime cycle). Only `TeamsPanel` consumes `TeamRunSummary`/`getTeamRuns` today (verified by grep), so this signature change touches only `TeamsPanel`.
    - `createTeam: (body: Record<string, unknown>) => apiJson<{ team: unknown }>('/api/teams', { method: 'POST', body: JSON.stringify(body) })` (widen signature from narrow literal to `Record<string, unknown>` — existing caller in `TeamsPanel` passes compatible object)
    - `updateTeam: (teamId: string, body: Record<string, unknown>) => apiJson<{ team: unknown }>(`/api/teams/${encodeURIComponent(teamId)}`, { method: 'PUT', body: JSON.stringify(body) })`
    - `getTeam: (teamId: string) => apiJson<{ team: unknown }>(`/api/teams/${encodeURIComponent(teamId)}`)`
    - `runTeam` keep existing (`(teamId: string, prompt: string)` → `apiJson<{ teamRun?: unknown } & Record<string, unknown>>(...)` — widen return type to `apiJson<{ teamRun?: unknown; run?: unknown }>` if needed so caller can extract `teamRun.teamRunId`)
    - `runArena: (teamIds: string[], prompt: string, options?: { rubric?: string[]; judge_agent_id?: string; judge_role_id?: string })` → body `{ team_ids: teamIds, prompt, ...(options?.rubric?.length ? { rubric: options.rubric } : {}), ...(options?.judge_agent_id ? { judge_agent_id: options.judge_agent_id } : {}), ...(options?.judge_role_id ? { judge_role_id: options.judge_role_id } : {}) }`, return type `apiJson<{ teamRun?: unknown }>`
    - `pickArenaWinner: (runId: string, winnerTeamId: string, note?: string)` → body `{ winner_team_id: winnerTeamId, ...(note?.trim() ? { note: note.trim() } : {}) }`
    - `getSchedule: (scheduleId: string) => apiJson<{ schedule?: ScheduleSummary; runs?: Array<Record<string, unknown>> }>(`/api/schedules/${encodeURIComponent(scheduleId)}`)`
    - `resetScheduleCircuit: (scheduleId: string) => apiJson<Record<string, unknown>>(`/api/schedules/${encodeURIComponent(scheduleId)}/reset-circuit`, { method: 'POST', body: JSON.stringify({}) })`
    - `validateScheduleCron: (cronExpr: string, timezone?: string) => apiJson<{ valid: boolean; nextRunAt?: string; error?: string }>('/api/schedules/validate-cron', { method: 'POST', body: JSON.stringify({ cron_expr: cronExpr, timezone: timezone || 'UTC' }) })`
    - `emitScheduleEvent: (eventType: string, payload?: Record<string, unknown>) => apiJson<{ triggeredCount?: number }>('/api/schedules/events', { method: 'POST', body: JSON.stringify({ event_type: eventType, payload: payload ?? {} }) })`
    - `testWorker: (id: string, options?: { live?: boolean })` → body `options?.live ? { live: true } : {}` (still returns `apiJson<Record<string, unknown>>`)
    - `sendChatMessage` payload type add `allow_runtime_delegation?: boolean;`

- [ ] **Step 1: Write the failing normalizer tests**

Create `tests/unit/dashboard-v3-phase1-models.test.ts` with the standard pure-module loader (same pattern as `tests/unit/agent-workbench-domain.test.ts:8-25` — `ts.transpileModule` CommonJS ES2023, `vm.createContext({ module, exports: module.exports, require: (id) => { throw new Error('Unexpected runtime import: ' + id); } })` — note `domain-normalizers.ts` only has `import type`, which transpiles away).

Test cases to write (assertions with exact expected values):
```ts
test('normalizeTeamSummaries preserves lead, shared instructions and member metadata', () => {
  const { normalizeTeamSummaries } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const teams = normalizeTeamSummaries([{
    teamId: 'team_1', name: 'R', coordinationMode: 'supervisor',
    description: 'desc', leadAgentId: 'lead_a', leadRoleId: null, sharedInstructions: 'rule',
    members: [{ memberId: 'm1', agentId: 'custom_a', roleId: 'general/researcher', label: 'A', responsibility: 'res', personaHint: 'hint' },
              { memberId: 'm2', agentId: null, roleId: 'coding/reviewer', label: 'Rev' }],
  }]);
  assert.equal(teams[0].leadAgentId, 'lead_a');
  assert.equal(teams[0].sharedInstructions, 'rule');
  assert.equal(teams[0].members.length, 2);
  assert.equal(teams[0].members[0].label, 'A');
  assert.equal(teams[0].members[0].responsibility, 'res');
  assert.equal(teams[0].members[1].agentId, null);
  assert.equal(teams[0].members[1].role, 'coding/reviewer');
});

test('normalizeTeamRunSummary converts results dict to array, runId and winner precedence', () => {
  const { normalizeTeamRunSummary, normalizeTeamRunSummaries } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const raw = {
    teamRunId: 'trun_42', mode: 'arena', status: 'succeeded', prompt: 'P', teamIds: ['t1', 't2'], rubric: ['speed'],
    results: {
      t1: { teamId: 't1', teamName: 'Alpha', status: 'succeeded', finalSummary: 'S1', durationMs: 120, memberResults: [{ memberId: 'm1', summary: 'ok', status: 'succeeded', roleId: 'general/researcher' }] },
      t2: { teamId: 't2', teamName: 'Beta', status: 'succeeded', finalSummary: 'S2' },
    },
    judgeVerdict: { winnerTeamId: 't2', winnerTeamName: 'Beta', rationale: 'better', scoresByTeamId: { t1: 7, t2: 9 }, judgedBy: 'judge_agent' },
    humanWinnerTeamId: 't1', humanWinnerNote: 'human prefers t1', createdAt: '2026-12-27T00:00:00Z',
  };
  const n = normalizeTeamRunSummary(raw);
  assert.equal(n.runId, 'trun_42');
  assert.equal(n.results.length, 2);
  assert.equal(n.results[0].summary, 'S1');
  assert.equal(n.results[0].score, 7);
  assert.equal(n.results[1].score, 9);
  assert.equal(n.results[0].memberResults[0].summary, 'ok');
  assert.equal(n.winnerTeamId, 't1'); // human pick overrides judge
  assert.equal(normalizeTeamRunSummaries([raw, { status: 'broken' }]).length, 1); // drops records with no id
  const judgedOnly = normalizeTeamRunSummary({ ...raw, humanWinnerTeamId: null });
  assert.equal(judgedOnly.winnerTeamId, 't2');
});

test('agentDetailToFormValues and formValuesToUpsertBody roundtrip owner, version, compatibility', () => {
  const { agentDetailToFormValues, formValuesToUpsertBody } = loadPureTsModule('web/src/features/agents/agent-form-payload.ts');
  const f = agentDetailToFormValues({
    id: 'my_a', version: '1.2.3', owner: 'team-x', role: 'coding/scout',
    compatibility: { platforms: ['darwin', 'linux'], architectures: ['arm64'] },
  }, 'subagent');
  assert.equal(f.version, '1.2.3');
  assert.equal(f.owner, 'team-x');
  assert.deepEqual(Array.from(f.compatibility_platforms), ['darwin', 'linux']);
  assert.equal(f.compatibility_architectures, 'arm64');
  const body = formValuesToUpsertBody(f, true);
  assert.equal(body.version, '1.2.3');
  assert.equal(body.owner, 'team-x');
  assert.deepEqual(Array.from(body.compatibility.platforms), ['darwin', 'linux']);
  assert.deepEqual(Array.from(body.compatibility.architectures), ['arm64']);
  const dflt = agentDetailToFormValues({ id: 'new_a' }, 'assistant');
  assert.equal(dflt.version, '1.0.0');
  assert.equal(dflt.owner, 'local');
});
```

Also add `'unit/dashboard-v3-phase1-models.test.js',` right after `'unit/workflow-v3-model.test.js',` in `scripts/run-tests.mjs` `SECURITY_TEST_FILES`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js`
Expected: FAIL (`agentDetailToFormValues` new fields undefined; `normalizeTeamRunSummary` is not a function).

- [ ] **Step 3: Implement `api.ts` interface/method updates, `domain-normalizers.ts` updates, and `agent-form-payload.ts` extensions**

Implement ALL `api` method changes/additions listed in Task 1 Produces in `api.ts` (including `getTeamRuns` + `getTeamRun` normalizers, `createTeam` widened signature, `updateTeam`, `getTeam`, `runTeam` return type, `runArena` options, `pickArenaWinner` note, `getSchedule`, `resetScheduleCircuit`, `validateScheduleCron`, `emitScheduleEvent`, `testWorker(id, options)` sending `{ live: true }` when `options?.live` else `{}`, `sendChatMessage` payload type `allow_runtime_delegation`, and `getBackends` return type `capability_bindings` etc.).

For `agent-form-payload.ts` (zero runtime imports — only `import type`):
- Extend `AgentFormSubmitValues` with `version: string; owner: string; compatibility_platforms: string[]; compatibility_architectures: string;`
- In `agentDetailToFormValues`: `version: detail.version || '1.0.0'`, `owner: detail.owner || 'local'`, `compatibility_platforms: Array.isArray(detail.compatibility?.platforms) ? [...detail.compatibility!.platforms!] : []`, `compatibility_architectures: (detail.compatibility?.architectures ?? []).join(', ')`.
- In `formValuesToUpsertBody`: always include `version: v.version.trim() || '1.0.0'` and `owner: v.owner.trim() || 'local'`. Build `architectures` array from `v.compatibility_architectures.split(',').map(s => s.trim()).filter(Boolean)` deduped; set `body['compatibility'] = { ...(v.compatibility_platforms.length ? { platforms: v.compatibility_platforms } : {}), ...(architectures.length ? { architectures } : {}) }` (always set `compatibility` so clearing platforms/archs works).
- Note: existing `tests/unit/agent-workbench-domain.test.ts` spreads `blank`/`selected` (results of `agentDetailToFormValues`), so new required fields are present automatically — verify that test still passes.

- [ ] **Step 4: Run targeted tests and typecheck to verify pass**

Run: `npm run typecheck && npm run build && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js dist/tests/unit/agent-workbench-domain.test.js dist/tests/unit/dashboard-e2e-domain.test.js && node --test scripts/run-tests.test.mjs`
Expected: all PASS (`run-tests.test.mjs` checks security allowlist integrity — if it asserts list length, read its expectation and update only the exact count expectation for the single added file).

- [ ] **Step 5: Commit**

```bash
git add web/src/lib/api.ts web/src/lib/domain-normalizers.ts web/src/features/agents/agent-form-payload.ts tests/unit/dashboard-v3-phase1-models.test.ts scripts/run-tests.mjs
git commit -m "feat(web): extend v3 api types and add team/agent normalizers for phase 1"
```
(Use clean explicit `git add` of only files actually modified; check `git status` before commit — never stage `outputs/`.)

---

### Task 2: MCP full form model/modal (fix `cwd` wipe) and Role `mcp_tools` non-widening + Role scheduling/concurrency fields

**Files:**
- Create: `web/src/features/agents/mcp-server-form-model.ts` (pure)
- Create: `web/src/features/agents/role-form-model.ts` (pure)
- Modify: `web/src/features/agents/McpServerFormModal.tsx`
- Modify: `web/src/features/agents/RolesPanel.tsx`
- Modify: `web/src/features/settings/SettingsWorkbench.tsx` (worker test handler & buttons only; leave rest of settings for Phase 2)
- Test: `tests/unit/dashboard-v3-phase1-models.test.ts` (append tests)

**Interfaces:**
- Consumes: `McpServerSummary`, `RoleSummaryInGroup` from `../../lib/api` (`import type` only in pure models); `api.testWorker` updated in Task 1; `api.getWorkers`, `api.getBackends` existing.
- Produces:
  - `mcp-server-form-model.ts` exports:
    - `interface McpServerFormState { id: string; transport: 'stdio' | 'streamable_http'; command: string; argsText: string; cwd: string; url: string; networkPolicy: 'local_only' | 'allow_egress'; description: string; enabled: boolean; envText: string; headersText: string; maxConcurrency: number; toolTimeoutSeconds: number; idleTtlSeconds: number; }`
    - `mcpServerToFormState(existing?: Partial<McpServerSummary> | null): McpServerFormState` — defaults `maxConcurrency: 2`, `toolTimeoutSeconds: 180`, `idleTtlSeconds: 600`, `networkPolicy: 'local_only'` (unless `existing.network_policy === 'allow_egress'`), `argsText: (existing?.args ?? []).join(', ')`, `cwd: existing?.cwd ?? ''`.
    - `parseArgsText(text: string): string[]` — `.split(',').map(s => s.trim()).filter(Boolean)` (comma-separated per v2; preserves spaces inside each arg).
    - `buildMcpServerSaveBody(s: McpServerFormState): Record<string, unknown>` — returns `{ enabled, transport, description: s.description.trim(), command: transport === 'stdio' ? s.command.trim() : undefined, args: transport === 'stdio' ? parseArgsText(s.argsText) : undefined, cwd: transport === 'stdio' ? s.cwd.trim() : undefined, env: transport === 'stdio' ? kv(s.envText) : undefined, url: transport === 'streamable_http' ? s.url.trim() : undefined, headers: transport === 'streamable_http' ? kv(s.headersText) : undefined, network_policy: s.networkPolicy, max_concurrency: Math.max(1, Math.round(Number(s.maxConcurrency) || 2)), tool_timeout_seconds: Math.max(1, Math.round(Number(s.toolTimeoutSeconds) || 180)), idle_ttl_seconds: Math.max(0, Math.round(Number(s.idleTtlSeconds) || 0)) }` (note `idle_ttl_seconds`: `Number('0') || 0` → 0, fine; for undefined default 600 handled in state init). `kv(text)` parses non-comment lines `KEY=VALUE` into record or `undefined` when empty (matches current `kvToObj` in modal — move helpers into pure model so testable).
  - `role-form-model.ts` exports:
    - `interface RoleMcpDraft { server: string; allow: string[]; }`
    - `interface RoleFormState { group: string; name: string; description: string; adapter: string; capability: string; data_policy: string; worker_id: string; allowed_workers: string; default_worker: string; tools: string; skills: string[]; mcp_tools: RoleMcpDraft[]; queue_priority: number; max_concurrent_tasks: string; sandbox_profile: string; write_access: string; permission_tier: string; timeout_seconds: number; max_turns: number; allow_nested_subagents: boolean; enabled: boolean; soulContent: string; }` (replaces local `RoleFormState` in `RolesPanel.tsx` — export from model and import into `RolesPanel`).
    - `roleToFormState(groupId: string, name: string, r: Partial<RoleSummaryInGroup> & { queue_priority?: number; max_concurrent_tasks?: number | null }): RoleFormState` — `mcp_tools: Array.isArray(r.mcp_tools) ? r.mcp_tools.map(m => ({ server: m.server, allow: Array.isArray(m.allow) ? [...m.allow] : [] })) : []`, `skills: [...(r.skills ?? [])]`, `queue_priority: typeof r.queue_priority === 'number' ? r.queue_priority : 0`, `max_concurrent_tasks: r.max_concurrent_tasks != null ? String(r.max_concurrent_tasks) : ''`.
    - `buildRoleSaveBody(s: RoleFormState): Record<string, unknown>` — exact keys sent today PLUS fixes:
      - `mcp_tools: s.mcp_tools.map(m => ({ server: m.server.trim(), allow: Array.from(new Set(m.allow.map(a => a.trim()).filter(Boolean))) })).filter(m => m.server && m.allow.length > 0)` — **never fabricate `['*']` for an existing narrow allow list**; callers only put `'*'` in state when user explicitly picks 全部工具 or adds a brand-new server with 全部工具 default.
      - `skills: Array.from(new Set(s.skills.map(x => x.trim()).filter(Boolean)))`
      - `worker_id: s.worker_id.trim() || undefined` (backend only persists for `cli_worker`)
      - `queue_priority: Math.max(-10, Math.min(10, Math.round(Number.isFinite(Number(s.queue_priority)) ? Number(s.queue_priority) : 0)))`
      - `max_concurrent_tasks: s.max_concurrent_tasks.trim() === '' ? null : (Number.isFinite(Number(s.max_concurrent_tasks)) && Number(s.max_concurrent_tasks) > 0 ? Math.max(1, Math.round(Number(s.max_concurrent_tasks))) : null)`
      - all other fields same values as current `RolesPanel.tsx:117-138` (`tools: csv(s.tools)`, `capability: s.capability.trim() || null`, etc.).

- [ ] **Step 1: Write failing pure model tests (Review Focus #1, #2, #3)**

Append to `tests/unit/dashboard-v3-phase1-models.test.ts`:
```ts
test('role mcp_tools and scheduling fields never silently widen or drop on save', () => {
  const { roleToFormState, buildRoleSaveBody } = loadPureTsModule('web/src/features/agents/role-form-model.ts');
  const f = roleToFormState('coding', 'scout', {
    adapter: 'generic_agent', soulContent: 'SOUL',
    mcp_tools: [{ server: 'ctx7', allow: ['resolve-library-id', 'query-docs'] }],
    queue_priority: -5, max_concurrent_tasks: 3,
  } as any);
  f.description = 'only desc changed';
  f.mcp_tools.push({ server: 'empty_srv', allow: [] }); // user unchecked last tool
  const body = buildRoleSaveBody(f);
  assert.deepEqual(JSON.parse(JSON.stringify(body.mcp_tools)), [{ server: 'ctx7', allow: ['resolve-library-id', 'query-docs'] }]);
  assert.equal(body.queue_priority, -5);
  assert.equal(body.max_concurrent_tasks, 3);
  f.max_concurrent_tasks = '';
  assert.equal(buildRoleSaveBody(f).max_concurrent_tasks, null);
  f.max_concurrent_tasks = '2.6';
  assert.equal(buildRoleSaveBody(f).max_concurrent_tasks, 3);
});

test('MCP form roundtrips cwd, concurrency/timeouts and args containing spaces', () => {
  const { mcpServerToFormState, buildMcpServerSaveBody } = loadPureTsModule('web/src/features/agents/mcp-server-form-model.ts');
  const st = mcpServerToFormState({
    id: 'fs_srv', transport: 'stdio', command: 'node', args: ['--config', '/my dir/cfg.json'],
    cwd: '/my work/dir', max_concurrency: 8, tool_timeout_seconds: 30, idle_ttl_seconds: 45,
    network_policy: 'local_only', enabled: true,
  } as any);
  const body = buildMcpServerSaveBody(st);
  assert.equal(body.cwd, '/my work/dir');
  assert.equal(body.max_concurrency, 8);
  assert.equal(body.tool_timeout_seconds, 30);
  assert.equal(body.idle_ttl_seconds, 45);
  assert.deepEqual(Array.from(body.args), ['--config', '/my dir/cfg.json']);
  const fresh = buildMcpServerSaveBody(mcpServerToFormState({ id: 'n', transport: 'streamable_http', url: 'https://x.test/mcp' } as any));
  assert.equal(fresh.max_concurrency, 2);
  assert.equal(fresh.tool_timeout_seconds, 180);
  assert.equal(fresh.idle_ttl_seconds, 600);
  assert.equal(fresh.cwd, undefined);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js`
Expected: FAIL — modules `role-form-model.ts` and `mcp-server-form-model.ts` not found.

- [ ] **Step 3: Implement pure models, update `McpServerFormModal`, update Role form MCP/scheduling/worker fields, fix Settings worker tests**

1. Implement `mcp-server-form-model.ts` and `role-form-model.ts` with signatures above (only `import type` imports).
2. Rewrite state in `McpServerFormModal.tsx` to use a single `const [form, setForm] = useState<McpServerFormState>(() => mcpServerToFormState(existing))` (or keep individual `useState` initialized from `mcpServerToFormState(existing)` — single `form` object with `patch` helper is cleaner and avoids 15 separate states):
   - Replace `persist()` body with `await api.saveMcpServer(id.trim(), buildMcpServerSaveBody({ ...form, id: id.trim() }))`.
   - Stdio section: keep `Command`; replace Args input label with `Args（逗号分隔，参数内的空格会保留）` and input value `form.argsText` (add `readOnly={false}` normal input; `placeholder="-y, my-mcp-package"`); add `cwd` input (`工作目录 cwd（可选，绝对路径）`); add 3-column `agent-form-grid` (or flex row) with number inputs `max_concurrency` (min 1), `tool_timeout_seconds` (min 1), `idle_ttl_seconds` (min 0). Streamable HTTP section also shows the 3 concurrency/timeout inputs below `headers` (they apply to both transports in `saveServer`).
   - Keep `runTest` calling `persist()` then `api.testMcpServer(id.trim())` — now safe because `persist()` preserves `cwd` and timeouts. Also after successful `runTest`, refresh `onSaved()` (already called) and optionally update `mcpServers` parent state — `AgentConfigForm` currently keeps `localMcp` state initialized from prop `mcpServers`; check `AgentConfigForm.tsx` `onSaved` of `McpServerFormModal` (lines 422–435) — read it during implementation and make sure it re-fetches `api.getMcpServers()` into `localMcp` so newly added/edited servers appear immediately in the form (check current behavior first; fix if it only appends without updating `localMcp`).
3. In `RolesPanel.tsx` (this task modifies MCP bindings + `queue_priority` + `max_concurrent_tasks` + `worker_id` dropdown; Task 3 adds skills picker + capability suffix):
   - Import `RoleFormState`, `roleToFormState`, `buildRoleSaveBody` from `./role-form-model` and delete local `RoleFormState`/`roleToForm` definitions (update `roleToForm` call sites at lines 210, 380, 433 to `roleToFormState`).
   - Load workers & backend config for dropdown/display in `RolesPanel` via `useEffect` on mount: `api.getWorkers()` → `const [workers, setWorkers] = useState<Array<{ id: string; title?: string; name?: string }>>([])`; `api.getBackends()` → `const [capBindings, setCapBindings] = useState<Record<string, { backend?: string; model_id?: string; model?: string }>>({})` and store `const [capabilities, setCapabilities] = useState<string[]>([])` from `api.getRoleGroups()` response `capabilities` (`reloadGroups` can also read `res.capabilities` — widen `api.getRoleGroups` return type in `api.ts` with `capabilities?: string[]`).
   - Replace `mcp_servers` input block (lines 310–313) with structured MCP bindings editor inside `roleForm`:
     - Header `MCP 工具绑定（按 server 配置 allow 工具白名单；清空工具列表将移除该绑定）`.
     - For each `b` in `roleForm.state.mcp_tools`: row container `.inline-card` (or bordered div) with header `b.server` + `删除绑定` button (filters out row) + mode toggle buttons/radio: `全部工具 (*)` active when `b.allow.includes('*')`, `指定工具` active otherwise.
       - Clicking `全部工具 (*)` sets `b.allow = ['*']` (explicit user action).
       - Clicking `指定工具` sets `b.allow` to current non-`*` tools or `[]` (if previously `['*']`, preselect first 0 or all discovered tools? Choose: switch to discovered tools minus nothing — prefill with `[]` so user checks specific tools, and show hint if `b.allow.length === 0` that binding will be omitted on save).
       - When not `*`-only: render checkboxes for `mcpServers.find(s => s.id === b.server)?.cached_tools` items (checked if `b.allow.includes(tool.name)`), plus render existing `b.allow` entries that are NOT in `cached_tools` as removable checked custom chips (so manual/custom tools never disappear). Toggle adds/removes tool name in `b.allow` (if array previously contained `'*'`, remove `'*'` when user switches to specific tools).
       - Manual add tool row: text input + `添加工具` button adding trimmed name to `b.allow` (dedup; also allows `*` if typed manually).
     - Add-server row: `<select>` of `mcpServers` (show `id` + `(egress)` suffix when `network_policy !== 'local_only'`) not already in `mcp_tools` + `绑定` button (default new binding `allow: ['*']` — explicit user click on Bind with default option label `默认全部工具 (*)` or offer default mode select `默认: 全部工具 / 默认: 无（自选）` — simplest: new binding defaults to `allow: ['*']` and user immediately sees `全部工具 (*)` selected and can click `指定工具`). Also allow manual unknown server ID via a small input next to select (`手动输入 server ID` optional input — if non-empty use it).
     - Policy warning when `roleForm.state.data_policy === 'local_only'` and any bound server in `mcpServers` has `network_policy && network_policy !== 'local_only'`: render `.status-chip` warning text like `AgentConfigForm` does.
   - Replace `worker_id` free-text input (line 291) with `<select class="field-select">` when `roleForm.state.adapter === 'cli_worker'` (options `''` = 默认 + `workers.map(w => w.id)` plus current `s.worker_id` if not in list); keep `<input>` for non-cli adapters or show it only for `cli_worker` — render select for `cli_worker` and keep text input for others (backend ignores it anyway).
   - Add number inputs next to `timeout_seconds` / `max_turns` row: `queue_priority` (`-10` to `10`, step 1) and `max_concurrent_tasks` (text/number input with `placeholder="留空 = 不限/默认"`, value `s.max_concurrent_tasks`, onInput stores string value directly).
   - Update `saveRoleForm` to build `const body = buildRoleSaveBody(s);` (keep SOUL empty check before building).
4. In `SettingsWorkbench.tsx` (lines 78–91 and Workers JSX around lines 188–215 — read exact JSX lines during implementation):
   - Change `handleTestWorker(id: string, live: boolean)` calling `api.testWorker(id, { live })` and notice text using `live ? 'L3 真实冒烟' : 'L1/L2 配置检查'`. Display returned result detail when HTTP 200: `api.testWorker` returns record; include short status summary (e.g. `JSON.stringify(res).slice(0, 200)` is ugly — just show `检查通过` + `durationMs`/`command` if present; on 400 `apiJson` throws `Error` with message — also read `apiJson` error format in `api.ts:1-40` to see if response body fields like `error` are attached or surfaced in `err.message`, surface `err.message` cleanly).
   - Replace the single misleading `L3` button in Workers cards with two buttons: `L1/L2 检查` (`live=false`) and `L3 真实冒烟` (`live=true`), both disabled while `busyKey === 'wk:' + id`, with distinct `busyKey` values `wk-l12:${id}` and `wk-l3:${id}`.

- [ ] **Step 4: Run targeted tests and typecheck**

Run: `npm run typecheck && npm run build && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js`
Expected: all PASS; `tsc` for both backend and web exits 0.

- [ ] **Step 5: Commit**

```bash
git add web/src/features/agents/mcp-server-form-model.ts web/src/features/agents/role-form-model.ts web/src/features/agents/McpServerFormModal.tsx web/src/features/agents/RolesPanel.tsx web/src/features/settings/SettingsWorkbench.tsx web/src/lib/api.ts tests/unit/dashboard-v3-phase1-models.test.ts
git commit -m "fix(web): preserve role mcp allowlists and MCP cwd, add role scheduling fields and real worker L3 test"
```
(Only include `web/src/lib/api.ts` if widened `getRoleGroups` return type in this task; check `git status` and add exactly the files changed.)

---

### Task 3: Role skills picker + SKILL.md preview and capability binding suffix / jump

**Files:**
- Create: `web/src/components/SkillPreviewModal.tsx`
- Modify: `web/src/features/agents/RolesPanel.tsx` (props + skills field + capability field)
- Modify: `web/src/features/agents/AgentsWorkbench.tsx` (pass `onOpenCapabilityBinding` prop through to `RolesPanel`)
- Modify: `web/src/App.tsx` (pass `onOpenCapabilityBinding` to `AgentsWorkbench`; `SettingsWorkbench` gets `requestedTab` prop)
- Modify: `web/src/features/settings/SettingsWorkbench.tsx` (accept optional `requestedTab?: { tab: SettingsTab; nonce: number }`)

**Interfaces:**
- Consumes: `api.getSkillDetail(skillId)` → `{ skill: { id, name?, description?, content?, required_tools?, tags? } }`; `api.getBackends()` `capability_bindings` already loaded in `RolesPanel` from Task 2.
- Produces:
  - `SkillPreviewModal` props: `{ zh: boolean; skillId: string; onClose: () => void }` — loads `api.getSkillDetail(skillId)` in `useEffect` keyed on `skillId`, shows skill id, description, `required_tools` chips, and `<pre class="mono">` (or `.field-textarea` readOnly rows=14 — `<pre>` with `whiteSpace: 'pre-wrap'` and `maxHeight: '50vh', overflow: 'auto'` inside `.inline-card`) displaying `skill.content ?? ''`. Renders with `kdk-modal-backdrop` and `kdk-modal-card` (backdrop click / `✕` closes — stop propagation not needed since card onClick only checks `e.target === e.currentTarget` on backdrop as `McpServerFormModal` does).
  - `RolesPanel` new optional prop: `onOpenCapabilityBinding?: (capability: string) => void`.
  - `AgentsWorkbench` new optional prop `onOpenCapabilityBinding?: (capability: string) => void` passed to `<RolesPanel ... onOpenCapabilityBinding={...} />`.
  - `SettingsWorkbench` new optional prop `requestedTab?: { tab: SettingsTab; nonce: number }` and `useEffect(() => { if (requestedTab) setTab(requestedTab.tab); }, [requestedTab?.nonce])` (export `type SettingsTab = 'models' | 'workers' | 'mcp' | 'projects'` from `SettingsWorkbench.tsx`).
  - `App.tsx`: add state `const [settingsTabRequest, setSettingsTabRequest] = useState<{ tab: SettingsTab; nonce: number } | undefined>(undefined);` (import type `SettingsTab`), pass `requestedTab={settingsTabRequest}` to `<SettingsWorkbench ... />` and pass to `<AgentsWorkbench ...>`:
    `onOpenCapabilityBinding={() => { setSettingsTabRequest((prev) => ({ tab: 'models', nonce: (prev?.nonce ?? 0) + 1 })); setWorkbench('settings'); }}`

- [ ] **Step 1: Update pure Role helper for `skills` and add unit test (if not already array-based)**

`RoleFormState.skills` is already `string[]` and `buildRoleSaveBody` emits `skills` array from Task 2 — add a small pure helper `formatCapabilityBindingLabel(binding: unknown): string` in `role-form-model.ts`:
- Returns `''` when binding missing/empty; otherwise extracts `backend` (string) and `modelId` (`model_id` or `model` string) and returns `modelId ? `${backend} :: ${modelId}` : backend`. Also include `reasoning_mode` suffix ` (${reasoning_mode})` when present and non-empty.
- Write unit test in `dashboard-v3-phase1-models.test.ts` asserting `formatCapabilityBindingLabel({ backend: 'omlx', model_id: 'qwen3' })` → `'omlx :: qwen3'`, `{ backend: 'b1', model: 'm2', reasoning_mode: 'high' }` → `'b1 :: m2 (high)'`, `undefined` → `''`. Run to see fail, implement, run to see pass.

- [ ] **Step 2: Implement `SkillPreviewModal` and wire Role form skills picker & capability row**

1. Create `SkillPreviewModal.tsx` per interface above (reuse modal classes; handle loading and error states with `localNotice` text inside modal).
2. In `RolesPanel.tsx`:
   - Props destructure add `onOpenCapabilityBinding`.
   - Load `capBindings` in existing mount `useEffect` (Task 2 already set up `api.getBackends()` state — if Task 2 stored `capBindings`, reuse it).
   - Replace `skills` CSV text input block (lines 306–309) with chip picker (mirrors `AgentConfigForm` skill list styling):
     - Label `Skills（点击勾选，可预览 SKILL.md）`; container `.skill-pick-list` (max height ~240px scroll via inline `style={{ maxHeight: '260px', overflowY: 'auto' }}`).
     - For each `s` in `skills` prop (`SharedSkillSummary`): `.skill-pick-row` with checkbox `checked={roleForm.state.skills.includes(s.id)}` toggling `skills` array in state (no 12-skill cap on Roles — cap is only on Agent form), `<span class="mono">{s.id}</span>`, description ellipsis, and button `预览` calling `setPreviewSkillId(s.id)`.
     - Show any selected skill IDs not present in `skills` prop as removable chips below (so existing custom refs aren't hidden).
     - Keep a compact manual add input (`输入自定义 skill ID 后回车添加`) only if simple — optional, keep simple text input + `添加` button so v2 manual capability isn't lost.
     - Render `{previewSkillId && <SkillPreviewModal zh={zh} skillId={previewSkillId} onClose={() => setPreviewSkillId(null)} />}` inside `RolesPanel` root.
   - Capability row: keep `capability` input, and below it show current binding label from `formatCapabilityBindingLabel(capBindings[s.capability.trim()])` (or `未绑定` when empty) and button `前往模型设置配置绑定` → `onOpenCapabilityBinding?.(s.capability.trim())` (disabled/hidden when callback not passed).

- [ ] **Step 3: Verify typecheck, build and tests**

Run: `npm run typecheck && npm run build && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js`
Expected: PASS, typecheck clean.

- [ ] **Step 4: Commit**

```bash
git add web/src/components/SkillPreviewModal.tsx web/src/features/agents/RolesPanel.tsx web/src/features/agents/AgentsWorkbench.tsx web/src/features/agents/role-form-model.ts web/src/features/settings/SettingsWorkbench.tsx web/src/App.tsx tests/unit/dashboard-v3-phase1-models.test.ts
git commit -m "feat(web): add role skill picker preview and capability binding display/jump"
```

---

### Task 4: Agent form `owner` / `version` / `compatibility` inputs and `chat_exposure` switching

**Files:**
- Modify: `web/src/features/agents/AgentConfigForm.tsx`
- Modify: `web/src/features/agents/AssistantsPanel.tsx`
- Modify: `web/src/features/agents/SubagentsPanel.tsx`
- Test: `tests/unit/dashboard-v3-phase1-models.test.ts` (add system-overlay safety assertion if pure helper added)

**Interfaces:**
- Consumes: `AgentFormSubmitValues` (`version`, `owner`, `compatibility_platforms`, `compatibility_architectures` added in Task 1; `formValuesToUpsertBody` already emits them).
- Produces:
  - Pure helper in `agent-form-payload.ts` (or inline constant in `AgentConfigForm` — pure helper is unit-testable): `isSystemOverlayAgentId(id: string): boolean` — returns `id === 'general-assistant' || id.startsWith('builtin:') || id.startsWith('role:')`. Add to `agent-form-payload.ts` and export (backend has same rule in `dispatcher/core/agent-effective-config.ts:5-7`; duplicating 1-line predicate in web pure payload module keeps web bundle independent of backend core code).
  - `AgentConfigForm` behavior:
    - Compute `const effectiveExposure = v.chat_exposure;` (from state, initialized to `mode` or `initial.chat_exposure` — update `agentDetailToFormValues` in `agent-form-payload.ts` so `chat_exposure` uses `detail.chat_exposure ?? mode` instead of always `mode`! Check `agentDetailToFormValues` line 42 currently `chat_exposure: mode` — change to `detail.chat_exposure ?? mode` and assert in unit test: editing a subagent opened from assistant panel shows its stored exposure, default create still gets `mode`).
    - System overlay check uses `const sysOverlay = isSystemOverlayAgentId(initialId ?? v.id);`.
    - Add fields in identity section below `ID / 描述` grid:
      - When `!sysOverlay`: `owner` text input (editable also on create; note text `跨版本不可变：注册新版本时沿用首个版本的 owner`) and `version` input (`disabled={Boolean(initialId)}` for existing custom agents so normal Save updates current active version without jumping to an arbitrary unregistered version — label `版本 version（{initialId ? '保存更新当前激活版本' : '初始版本 SemVer'}）`, placeholder `1.0.0`). For `sysOverlay`: render small muted text `系统内建/覆盖 Agent：版本与 owner 由系统管理`.
      - `chat_exposure` selector when `!sysOverlay`: label `使用层级（chat_exposure）`, `<select class="field-select" value={v.chat_exposure}>` options `assistant`（日常助手：可直接对话）and `subagent`（子 Agent：供其他 Agent / 团队调用，不直接出现在日常对话列表）. Show hint when switching (`切换层级并保存后，该 Agent 会出现在对应页签；被工作流引用的子 Agent 改成日常助手后需在工作流校验/发布前修正绑定` — simple one-line muted note).
      - Add a hint when `!sysOverlay && initialId`: `提示：保存会直接更新并激活版本 ${v.version}，并清空该 Agent 的灰度 rollout 策略。`
      - In Advanced `<details>` block add `compatibility`: platforms checkboxes `linux`, `darwin`, `win32` toggling `compatibility_platforms` array; architectures text input `compatibility_architectures` (`arm64, x64` placeholder).
      - Header chip (line 110–112) uses `v.chat_exposure === 'assistant'` so it reflects live selector state instead of static prop `mode`. Subagent delegation fieldset visibility: show when `v.chat_exposure === 'assistant'` (if user switches exposure mid-edit, delegation controls follow new layer; `formValuesToUpsertBody` already sends `delegation_enabled` and `allowed_subagents` — when `chat_exposure === 'subagent'` `upsertAgent` stores them harmlessly, effective runtime only applies to assistant).
  - Panel `handleSubmit` changes:
    - `AssistantsPanel.tsx` `handleSubmit`: `const origExposure = editing?.initial?.chat_exposure ?? 'assistant';` if `isEdit && values.chat_exposure !== origExposure` → `if (!window.confirm(zh ? '确定将该 Agent 切换到「' + (values.chat_exposure === 'assistant' ? '日常助手' : '子 Agent') + '」层级吗？' : 'Switch chat_exposure layer?')) return;` before `setBusy(true)`. Body from `formValuesToUpsertBody(values, isEdit)` (already contains `chat_exposure: v.chat_exposure`); success notice uses `values.chat_exposure === 'assistant' ? '已保存日常助手' : '已保存子 Agent（已移入子 Agent 页签）'`.
    - `SubagentsPanel.tsx` `handleSubmit`: remove line 83 `body['chat_exposure'] = 'subagent';` override so `values.chat_exposure` from form wins (for create from SubagentsPanel `agentDetailToFormValues` initializes `chat_exposure` to `'subagent'`, so default stays subagent). Same `window.confirm` guard with `origExposure = editing?.initial?.chat_exposure ?? 'subagent'`, and notice label based on `values.chat_exposure`.
    - Verify `AgentConfigForm` `onSubmit` button disable condition (`!initialId && idInvalid || !v.role.trim()`) — for non-system custom agents `v.role` defaults `'general/researcher'`, keep. Note operator precedence: `busy || !initialId && idInvalid || !v.role.trim()` is fine as-is.

- [ ] **Step 1: Add failing tests for `chat_exposure` init rule and `isSystemOverlayAgentId`**

Append to `dashboard-v3-phase1-models.test.ts`:
```ts
test('chat_exposure defaults to mode on create and honors stored exposure on edit; overlay ids recognized', () => {
  const { agentDetailToFormValues, isSystemOverlayAgentId } = loadPureTsModule('web/src/features/agents/agent-form-payload.ts');
  assert.equal(agentDetailToFormValues({}, 'subagent').chat_exposure, 'subagent');
  assert.equal(agentDetailToFormValues({ chat_exposure: 'assistant' }, 'subagent').chat_exposure, 'assistant');
  assert.equal(isSystemOverlayAgentId('general-assistant'), true);
  assert.equal(isSystemOverlayAgentId('builtin:x'), true);
  assert.equal(isSystemOverlayAgentId('role:a/b'), true);
  assert.equal(isSystemOverlayAgentId('my_custom'), false);
});
```
(Also check existing `agent-workbench-domain.test.ts` test at line 72: `agentDetailToFormValues({ id: 'audit_sub', role: 'coding/scout', chat_exposure: 'subagent' }, 'subagent')` — no `detail.chat_exposure !== mode` case there, so still passes.)

- [ ] **Step 2: Run test to verify fail, implement model + UI changes, run to verify pass**

Run failing check: `npm run build && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js` → expect `isSystemOverlayAgentId is not a function` and first assertion failing. Then implement changes in `agent-form-payload.ts`, `AgentConfigForm.tsx`, `AssistantsPanel.tsx`, `SubagentsPanel.tsx`. Re-run with `npm run typecheck` and also run `dist/tests/unit/agent-workbench-domain.test.js`.

- [ ] **Step 3: Commit**

```bash
git add web/src/features/agents/agent-form-payload.ts web/src/features/agents/AgentConfigForm.tsx web/src/features/agents/AssistantsPanel.tsx web/src/features/agents/SubagentsPanel.tsx tests/unit/dashboard-v3-phase1-models.test.ts
git commit -m "feat(web): expose agent version/owner/compatibility and chat_exposure switching"
```

---

### Task 5: Team full editor (create + PUT edit), Arena judge/rubric, Team Run / Arena detail modal, and run-list wire fix

**Files:**
- Create: `web/src/features/agents/team-form-model.ts` (pure)
- Create: `web/src/components/ArenaRunDetailModal.tsx`
- Modify: `web/src/features/agents/TeamsPanel.tsx` (rewrite to use full form + normalized runs)
- Modify: `web/src/features/agents/AgentsWorkbench.tsx` (pass `roleGroups` to `TeamsPanel` — `AgentsWorkbench` already receives `roleGroups` prop)
- Test: `tests/unit/dashboard-v3-phase1-models.test.ts` (append)

**Interfaces:**
- Consumes: `api.createTeam(body: Record<string, unknown>)`, `api.updateTeam(teamId, body)`, `api.getTeamRun(runId)` → `{ teamRun: unknown }`, `api.runTeam(teamId, prompt)`, `api.runArena(teamIds, prompt, options)`, `api.pickArenaWinner(runId, winnerTeamId, note?)`, `normalizeTeamRunSummary` (Task 1), `isAgentOptionAvailable` from `../../lib/domain-normalizers` (pure runtime helper — `TeamsPanel` imports it in `.tsx`, pure model does NOT import it).
- Produces (`team-form-model.ts`, zero runtime imports — `import type` from `../../lib/api` allowed):
  - `interface TeamMemberDraft { memberId?: string; kind: 'agent' | 'role'; refId: string; label: string; responsibility: string; personaHint: string; }`
  - `interface TeamFormState { teamId: string; name: string; description: string; coordinationMode: 'collaborative' | 'pipeline' | 'debate' | 'supervisor'; leadKind: 'none' | 'agent' | 'role'; leadRefId: string; sharedInstructions: string; members: TeamMemberDraft[]; }`
  - `emptyTeamFormState(): TeamFormState` → `{ teamId: '', name: '', description: '', coordinationMode: 'collaborative', leadKind: 'none', leadRefId: '', sharedInstructions: '', members: [] }`
  - `teamSummaryToFormState(t: TeamSummary): TeamFormState` — maps `members` (`m.agentId` truthy → `kind: 'agent', refId: m.agentId`; else `kind: 'role', refId: m.roleId || m.role || ''`), `leadKind` from `leadAgentId` (`'agent'`) else `leadRoleId` (`'role'`) else `'none'`.
  - `buildTeamSaveBody(s: TeamFormState): Record<string, unknown>` — returns:
    `{ ...(s.teamId.trim() ? { team_id: s.teamId.trim() } : {}), name: s.name.trim(), description: s.description.trim() || null, coordination_mode: s.coordinationMode, lead_agent_id: s.leadKind === 'agent' && s.leadRefId.trim() ? s.leadRefId.trim() : null, lead_role_id: s.leadKind === 'role' && s.leadRefId.trim() ? s.leadRefId.trim() : null, shared_instructions: s.sharedInstructions.trim() || null, members: s.members.filter(m => m.refId.trim()).map((m, i) => ({ ...(m.memberId ? { memberId: m.memberId } : {}), memberId: m.memberId || `m${i + 1}`, ...(m.kind === 'agent' ? { agentId: m.refId.trim() } : { roleId: m.refId.trim() }), label: m.label.trim() || null, responsibility: m.responsibility.trim() || null, personaHint: m.personaHint.trim() || null })) }`
    (deduplicate `memberId` construction: compute `memberId: m.memberId?.trim() || `m${i+1}`` cleanly; ensure non-empty `memberId` and unique within array using suffix if needed — simple `m1..mN` fallback plus collision-safe suffix `_i` if custom memberId repeated, or just preserve `m.memberId` when unique else `m${i+1}`; keep simple deterministic rule: `memberId: m.memberId?.trim() || `m${i+1}`` and since backend `normalizeMembers` dedupes collisions by appending `_i`, this is safe).
    For role-only member `roleId` must be set; for agent member omitting `roleId` makes backend `normalizeMembers` fill `'general/researcher'` placeholder while execution resolves agent's real role — clean. Unit test asserts role member body has `roleId` and no `agentId`, agent member has `agentId`.
  - `validateTeamForm(s: TeamFormState): string | null` — returns Chinese error string when `!s.name.trim()` (`请填写团队名称`), `s.members.filter(m => m.refId.trim()).length === 0` (`请至少添加 1 名成员（Agent 或 Role）`), or any member `refId` blank after filter? Filter drops blanks so also check `s.members.some(m => !m.refId.trim())` → `成员列表中存在未选择目标的空行，请补全或删除`; else `null`.
  - `ArenaRunDetailModal` props: `{ zh: boolean; runId: string; onClose: () => void; onChanged?: () => void }` — internally fetches `api.getTeamRun(runId)` and uses `res.teamRun` (already `TeamRunSummary` normalized by Task 1); state `{ loading: boolean; run: TeamRunSummary | null; error: string | null; pickNote: string; busy: boolean }`. Renders in `kdk-modal-backdrop` → `kdk-modal-card` (`style={{ maxWidth: '960px', width: '95vw', maxHeight: '88vh', overflowY: 'auto' }}`):
    - Header: `运行详情` + `runId` mono + close `✕` button.
    - Status chip, `mode`, prompt block, rubric chips/list (`r.rubric?.map`).
    - Judge verdict card when `run.judgeVerdict`: winner name/id, rationale (`whiteSpace: 'pre-wrap'`), scores per team (`teamId: score`), `judgedBy`. Human winner banner when `humanWinnerTeamId` (`人工选定优胜：...` + `humanWinnerNote`).
    - Per-team result columns (`run.results ?? []`): card per `TeamRunOutcomeView` with team name/id, `status`, score badge (`r.score !== undefined ? `得分 ${r.score}` : ''`), `summary` (`whiteSpace: 'pre-wrap'`), `<details>` for `成员执行轨迹` listing `memberResults` (label/memberId, agentId/roleId, status, durationMs ms, summary), `<details>` for原始输出 JSON (`JSON.stringify(r.finalOutput, null, 2)` when `finalOutput` non-null), and `选为优胜` button (`disabled={busy}`) that calls `api.pickArenaWinner(run.runId, r.teamId, pickNote)` then reloads detail via `api.getTeamRun` and calls `onChanged?.()`.
    - Pick note `<input class="field-input" placeholder="人工选优胜备注（可选）" value={pickNote} onChange... />` above result cards.

- [ ] **Step 1: Write failing tests for `team-form-model.ts`**

Append to `dashboard-v3-phase1-models.test.ts`:
```ts
test('team form builds create/update bodies with mixed members and mutually exclusive leads', () => {
  const { emptyTeamFormState, teamSummaryToFormState, buildTeamSaveBody, validateTeamForm } = loadPureTsModule('web/src/features/agents/team-form-model.ts');
  const s = emptyTeamFormState();
  assert.ok(validateTeamForm(s)); // missing name + members
  s.name = ' 红队 '; s.leadKind = 'role'; s.leadRefId = 'coding/lead'; s.sharedInstructions = '共享纪律';
  s.members = [
    { kind: 'agent', refId: 'custom_a', label: '审查A', responsibility: '找漏洞', personaHint: '' },
    { memberId: 'custom_m', kind: 'role', refId: 'coding/reviewer', label: '', responsibility: '', personaHint: '严格' },
  ];
  assert.equal(validateTeamForm(s), null);
  const b = buildTeamSaveBody(s) as any;
  assert.equal(b.team_id, undefined);
  assert.equal(b.name, '红队');
  assert.equal(b.lead_role_id, 'coding/lead');
  assert.equal(b.lead_agent_id, null);
  assert.equal(b.shared_instructions, '共享纪律');
  assert.equal(b.members[0].agentId, 'custom_a');
  assert.equal(b.members[1].roleId, 'coding/reviewer');
  assert.equal(b.members[1].memberId, 'custom_m');
  // switch lead to agent -> role lead cleared
  s.leadKind = 'agent'; s.leadRefId = 'lead_agent_x';
  const b2 = buildTeamSaveBody(s) as any;
  assert.equal(b2.lead_agent_id, 'lead_agent_x');
  assert.equal(b2.lead_role_id, null);

  const back = teamSummaryToFormState({
    id: 't1', name: 'T', mode: 'pipeline', leadRoleId: 'coding/reviewer', sharedInstructions: 'si',
    members: [{ memberId: 'm1', agentId: null, role: 'coding/reviewer', roleId: 'coding/reviewer', label: 'L', personaHint: 'P' }],
  });
  assert.equal(back.coordinationMode, 'pipeline');
  assert.equal(back.leadKind, 'role');
  assert.equal(back.members[0].kind, 'role');
  assert.equal(back.members[0].refId, 'coding/reviewer');
  assert.equal(back.members[0].personaHint, 'P');
});
```

- [ ] **Step 2: Run test to verify fail**

Run: `npm run build && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js`
Expected: FAIL (`team-form-model.ts` not found).

- [ ] **Step 3: Implement model, `ArenaRunDetailModal`, and rewrite `TeamsPanel`**

1. Implement `team-form-model.ts` and `ArenaRunDetailModal.tsx` per interfaces above.
2. Rewrite `web/src/features/agents/TeamsPanel.tsx`:
   - Props: `{ zh: boolean; agents: AgentSummary[]; roleGroups: RoleGroupSummary[]; teams: TeamSummary[]; onRefresh: () => void }` — update `AgentsWorkbench.tsx` `<TeamsPanel ... roleGroups={roleGroups} />`.
   - Local state: `teamForm: { edit: boolean; state: TeamFormState } | null`, `runs: TeamRunSummary[]`, `detailRunId: string | null`, `runTeamPrompt: { team: TeamSummary; prompt: string } | null`, `arenaPrompt`, `arenaRubricText` (default `''`), `judgeKind` (`'none' | 'agent' | 'role'`), `judgeRefId` (`''`), `arenaSelectedTeams` (keep), `busy`, `notice`.
   - `loadRuns` function: `api.getTeamRuns().then(res => setRuns(res.runs ?? [])).catch(() => setRuns([]))` (`api.getTeamRuns` already normalizes from Task 1). Call on mount and when `teams.length` changes. Auto-refresh polling: `useEffect` with `const hasRunning = runs.some(r => r.status === 'running'); if (!hasRunning) return; const t = window.setTimeout(() => { void loadRuns(); }, 5000); return () => window.clearTimeout(t);` keyed on `runs` — simple timeout chain (cleaned up on unmount) while any run is `'running'`.
   - Compute `roleOptions` via `useMemo` flattening `roleGroups.flatMap(g => (g.enabled !== false ? (g.roles ?? []).filter(r => (r.enabled ?? true) && (r.groupEnabled ?? true)) : []))` mapping `{ id: r.id, description: r.description }` sorted by id.
   - `TeamForm` inline-card (rendered when `teamForm` non-null, data attribute `data-team-form="1"`):
     - Fields: `name` input, `teamId` input only when `!teamForm.edit` (label `团队 ID（可选，留空自动生成；字母数字开头含 _.-，2-80 位）`, hint regex `TEAM_ID_RE` in `team-repository.ts:11` requires 2–80 chars `[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}`), `description` input, `coordinationMode` select (`collaborative` | `pipeline` | `debate` | `supervisor`).
     - `sharedInstructions` textarea rows=2 (`共享团队纪律 / sharedInstructions`).
     - Lead row: `leadKind` select (`none` 无指定组长 / `agent` Agent 组长 / `role` Role 组长); when not `none`, target `<select>` from `agents.filter(isAgentOptionAvailable)` (label `agentDisplayName(a) (${a.id})`) or `roleOptions` depending on `leadKind`.
     - Members editor: rows `.inline-card` per member with `kind` select (`agent` / `role`), `refId` select (for `agent`: all `agents.filter(isAgentOptionAvailable)` plus include current `refId` as option if not in list so existing disabled/custom member shows its id instead of blanking on render; for `role`: `roleOptions` plus current `refId` if missing), `上移` / `下移` buttons (swap indices in array), `删除` button; below selects show compact text inputs for `label`（角色标签）, `responsibility`（职责分工）, `personaHint`（人格提示）. `+ 添加 Agent 成员` and `+ 添加 Role 成员` buttons append `{ kind: 'agent'|'role', refId: defaultFirstOrEmpty, label: '', responsibility: '', personaHint: '' }` (leave `refId: ''` so user consciously selects, or preselect first option — preselect first available option avoids blank select mismatch in HTML select display! Use first option id as initial `refId` so select UI matches state; for role default `'general/researcher'` or first role id).
     - Save button: validate with `validateTeamForm` (set `notice` err and return if non-null), call `api.updateTeam(s.teamIdOrId, body)` when `edit` else `api.createTeam(body)`. NOTE: `TeamFormState` needs the existing team `id` on edit! `teamId` holds it — in `teamSummaryToFormState` set `teamId: t.id`, and in `buildTeamSaveBody` `team_id` is fine on PUT too (route PUT ignores `team_id` extra key — it only picks known fields). For edit call `api.updateTeam(state.teamId, body)`. On success close form, `await loadRuns()`, `onRefresh()`, show ok notice.
   - Team cards: show `tm.name`, mode chip, description, lead info (`组长: ...` when `leadAgentId` or `leadRoleId`), member chips/labels (display `label || agentId || roleId || role`), buttons: `编辑` (`setTeamForm({ edit: true, state: teamSummaryToFormState(tm) })`), `+ Arena` chip (existing selection toggle), `运行` (toggles inline prompt input row for that team with `发送` → `api.runTeam(tm.id, prompt)` → response `{ teamRun }` extract `(res.teamRun as { teamRunId?: string })?.teamRunId` and if present `setDetailRunId(id)`, `loadRuns()`, `onRefresh()`), `删除` (add `window.confirm` before `api.deleteTeam` — current line 145 deletes without confirm!).
   - Arena launch card: keep selected teams chips display, prompt input → `<textarea rows={2}>` ok or keep input, add `rubric` `<textarea rows={2} placeholder="评分维度（每行一条，可选）">`, judge selector row: `judgeKind` select (`none` 默认裁判 / `agent` Agent 裁判 / `role` Role 裁判) + target dropdown when not none; Launch button builds `options` `{ ...(rubricLines.length ? { rubric: rubricLines } : {}), ...(judgeKind === 'agent' && judgeRefId ? { judge_agent_id: judgeRefId } : {}), ...(judgeKind === 'role' && judgeRefId ? { judge_role_id: judgeRefId } : {}) }` and calls `const res = await api.runArena(arenaSelectedTeams, arenaPrompt.trim(), options)`. Note `runArena` awaits full arena completion on backend (`runTeamArena` runs teams + judge synchronously before returning — can take minutes!). Check: `routes/teams.ts:191` `await dispatcher.agentTeams.runTeamArena(...)` — synchronous HTTP await. So button stays `busy` with clear text `擂台赛进行中（多团队执行与裁判评分可能需要数分钟）…` while awaiting, then opens `setDetailRunId` from returned `res.teamRun?.teamRunId` and refreshes runs. Also add `刷新列表` button so user can manually reload if navigating away.
   - Runs list section (`最近团队 / 擂台运行`): map `runs` (limit slice(0, 10)) rendering `r.runId`, `r.status` chip, mode/kind label (`r.mode === 'arena' ? '擂台' : '团队任务'`), `r.winnerTeamId` chip when present, prompt snippet, and `查看详情` button → `setDetailRunId(r.runId)`; if `r.results && r.results.length > 0` also render compact outcome chips (`r.teamName` + score) using the **normalized array** (never call `.map` on raw dict).
   - Render `{detailRunId && <ArenaRunDetailModal zh={zh} runId={detailRunId} onClose={() => setDetailRunId(null)} onChanged={() => { void loadRuns(); onRefresh(); }} />}`.

- [ ] **Step 4: Verify typecheck, targeted tests, and existing domain tests**

Run: `npm run typecheck && npm run build && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js dist/tests/unit/agent-workbench-domain.test.js dist/tests/unit/dashboard-e2e-domain.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/src/features/agents/team-form-model.ts web/src/components/ArenaRunDetailModal.tsx web/src/features/agents/TeamsPanel.tsx web/src/features/agents/AgentsWorkbench.tsx tests/unit/dashboard-v3-phase1-models.test.ts
git commit -m "feat(web): full team editor, arena judge/rubric, and team run detail modal"
```

---

### Task 6: Schedules full create/edit modal, reset-circuit, interval/event triggers, runs & memory viewer

**Files:**
- Create: `web/src/features/agents/schedule-form-model.ts` (pure)
- Modify: `web/src/features/agents/SchedulesPanel.tsx` (rewrite)
- Test: `tests/unit/dashboard-v3-phase1-models.test.ts` (append)

**Interfaces:**
- Consumes: `api.createSchedule(body)`, `api.updateSchedule(id, patch)`, `api.getSchedule(id)` (Task 1), `api.triggerSchedule`, `api.resetScheduleCircuit`, `api.deleteSchedule`, `api.validateScheduleCron`, `api.emitScheduleEvent` (Task 1), existing `MemoryPanel` (`web/src/features/agents/MemoryPanel.tsx` — props `{ namespace: string; zh: boolean; onNotice?: (tone: 'ok'|'err'|'accent', text: string) => void }` — verify `MemoryPanel` prop signature by reading its top 30 lines during implementation and pass matching props).
- Produces (`schedule-form-model.ts`, pure — `import type` only from `../../lib/api`):
  - `interface ScheduleFormValues { name: string; description: string; enabled: boolean; targetKind: 'agent' | 'workflow'; targetId: string; targetVersion: string; taskPrompt: string; inputsText: string; triggerKind: 'cron' | 'interval' | 'event'; cronExpr: string; intervalSeconds: string; eventType: string; timezone: string; overlapPolicy: 'skip' | 'allow' | 'cancel_previous'; misfirePolicy: 'skip_stale' | 'run_once'; maxDailyRuns: string; dailyTokenBudget: string; maxConsecutiveFailures: string; memoryNamespace: string; preflightTool: string; preflightArgsText: string; }`
  - `emptyScheduleFormValues(): ScheduleFormValues` → defaults: `name: ''`, `description: ''`, `enabled: true`, `targetKind: 'agent'`, `targetId: ''`, `targetVersion: ''`, `taskPrompt: ''`, `inputsText: '{}'`, `triggerKind: 'cron'`, `cronExpr: '0 9 * * *'`, `intervalSeconds: '3600'`, `eventType: ''`, `timezone: 'UTC'`, `overlapPolicy: 'skip'`, `misfirePolicy: 'skip_stale'`, `maxDailyRuns: ''`, `dailyTokenBudget: ''`, `maxConsecutiveFailures: ''`, `memoryNamespace: ''`, `preflightTool: ''`, `preflightArgsText: '{}'`.
  - `scheduleToFormValues(s: ScheduleSummary | Partial<ScheduleSummary> & Record<string, unknown>): ScheduleFormValues` — maps camelCase fields (`s.cronExpr`, `s.intervalSeconds != null ? String(s.intervalSeconds) : ''`, `s.eventType`, `s.overlapPolicy`, `s.misfirePolicy`, `s.maxDailyRuns`, `s.dailyTokenBudget`, `s.maxConsecutiveFailures`, `s.memoryNamespace`, `s.preflightTool`) and JSON-stringifies `s.inputs` (`JSON.stringify(s.inputs ?? {}, null, 2)` if non-empty object else `'{}'`) and `s.preflightArgs` similarly.
  - `buildScheduleBody(v: ScheduleFormValues): Record<string, unknown>` — parses `inputsText` and `preflightArgsText` via internal `parseJsonRecord(text, label)`:
    - trim; if `''` → `{}`; `JSON.parse` in try/catch — throw `new Error(`${label} 不是合法 JSON`)` on parse error; check parsed is non-null object and not Array (`Array.isArray(parsed)` or `typeof !== 'object'` → throw `Error(`${label} 必须是 JSON 对象`)`).
    - validate `v.triggerKind === 'interval'`: `intervalSeconds` trimmed non-empty and finite positive number → else throw `Error('间隔触发必须填写正整数秒数')`; compute `intervalNum = Math.max(1, Math.round(Number(v.intervalSeconds)))`. For non-interval triggers when `v.intervalSeconds.trim()` is non-empty and finite, also compute `intervalNum` (`Math.max(1, Math.round(Number(v.intervalSeconds)))`), otherwise `intervalNum = undefined`.
    - validate `v.triggerKind === 'event'`: `eventType.trim()` non-empty → else throw `Error('事件触发必须填写 event_type')`.
    - validate `v.triggerKind === 'cron'`: `cronExpr.trim()` non-empty → else throw `Error('Cron 表达式不能为空')`.
    - optional budget fields `max_daily_runs` (1..1000), `daily_token_budget` (≥100), `max_consecutive_failures` (1..20) — **verified backend behavior**: route's `numField` (`routes/schedules.ts:37-44`) returns `undefined` for `null`/non-numeric and `schedule-repository.ts:533-544` skips `patch.x === undefined`, so blank cannot clear an already-set budget on PATCH. Rule: helper `optPosInt(text)` returns `undefined` when blank, throws `Error('预算数值必须为正数')` when non-blank and not finite positive number, else `Math.max(1, Math.round(Number(text)))`. Compute `maxDaily = optPosInt(v.maxDailyRuns)`, `dailyBudget = optPosInt(v.dailyTokenBudget)`, `maxFail = optPosInt(v.maxConsecutiveFailures)` and only include keys when value is `!== undefined`.
    - returns `{ name: v.name.trim(), description: v.description.trim() || null, enabled: v.enabled, target_kind: v.targetKind, target_id: v.targetId.trim(), ...(v.targetVersion.trim() ? { target_version: v.targetVersion.trim() } : {}), task_prompt: v.taskPrompt.trim() || null, inputs, trigger_kind: v.triggerKind, ...(v.cronExpr.trim() ? { cron_expr: v.cronExpr.trim() } : {}), ...(intervalNum !== undefined ? { interval_seconds: intervalNum } : {}), event_type: v.eventType.trim() || null, timezone: v.timezone.trim() || 'UTC', overlap_policy: v.overlapPolicy, misfire_policy: v.misfirePolicy, ...(maxDaily !== undefined ? { max_daily_runs: maxDaily } : {}), ...(dailyBudget !== undefined ? { daily_token_budget: dailyBudget } : {}), ...(maxFail !== undefined ? { max_consecutive_failures: maxFail } : {}), memory_namespace: v.memoryNamespace.trim() || null, preflight_tool: v.preflightTool.trim() || null, preflight_args: preflightArgs }`.
      (UI hint under budgets & memory namespace: `预算数值与记忆空间留空表示不修改原值（后端 PATCH 限制）`.)

- [ ] **Step 1: Write failing tests for `schedule-form-model.ts` (Review Focus #5)**

Append to `dashboard-v3-phase1-models.test.ts`:
```ts
test('schedule model builds cron/interval/event payloads and rejects bad JSON before request', () => {
  const { emptyScheduleFormValues, buildScheduleBody, scheduleToFormValues } = loadPureTsModule('web/src/features/agents/schedule-form-model.ts');
  const v = { ...emptyScheduleFormValues(), name: 'S', targetId: 'a1', triggerKind: 'interval', intervalSeconds: '120', timezone: 'Asia/Shanghai' };
  const b = buildScheduleBody(v);
  assert.equal(b.trigger_kind, 'interval');
  assert.equal(b.interval_seconds, 120);
  assert.equal(b.timezone, 'Asia/Shanghai');
  v.triggerKind = 'event'; v.eventType = 'git_commit';
  assert.equal(buildScheduleBody(v).event_type, 'git_commit');
  assert.throws(() => buildScheduleBody({ ...v, inputsText: '{bad json' }), /JSON/);
  assert.throws(() => buildScheduleBody({ ...v, inputsText: '[1,2]' }), /JSON/);
  const vIntBad = { ...emptyScheduleFormValues(), name: 'I', targetId: 'a1', triggerKind: 'interval', intervalSeconds: '0' };
  assert.throws(() => buildScheduleBody(vIntBad), /间隔/);
  const back = scheduleToFormValues({ scheduleId: 'sc1', name: 'X', enabled: true, targetKind: 'workflow', targetId: 'wf1', triggerKind: 'event', eventType: 'deploy_done', memoryNamespace: 'ns_sched', inputs: { a: 1 } } as any);
  assert.equal(back.triggerKind, 'event');
  assert.equal(back.eventType, 'deploy_done');
  assert.equal(back.memoryNamespace, 'ns_sched');
  assert.ok(back.inputsText.includes('"a"'));
});
```

- [ ] **Step 2: Run test to verify fail, then implement model & `SchedulesPanel` rewrite, then run pass**

1. Implement `schedule-form-model.ts` (verify `numField` behavior in `dispatcher/web/routes/schedules.ts` first and document in code line what blank optional budgets send).
2. Rewrite `SchedulesPanel.tsx`:
   - Props unchanged (`zh, agents, workflows, schedules, onRefresh`).
   - State: `form: { editId?: string; values: ScheduleFormValues } | null`, `detail: { schedule: ScheduleSummary; runs: Array<Record<string, unknown>>; showMemory: boolean } | null`, `cronCheck: { ok: boolean; text: string } | null`, `eventInput: { event_type: string; payloadText: string }` (for emitting manual events inside detail panel, prefilled `event_type` from `detail.schedule.eventType`), `busy`, `notice`.
   - Top toolbar button `+ 新建定时任务` → `setForm({ values: { ...emptyScheduleFormValues(), targetId: defaultAvailableAgentId } })` (remove old always-visible inline create card and replace with this toggleable form card — form card supports BOTH create and edit cleanly).
   - Form card fields (rendered in `.inline-card` with `data-schedule-form="1"`, `.agent-form-grid` groups):
     - `name`, `description`, `enabled` checkbox, `targetKind` select (`agent`/`workflow` — on change reset `targetId` to first option of new kind if current not in list), `targetId` select (agents from `agents` with `isAgentOptionAvailable` disabled flags as current UI — for edit include current `targetId` option if disabled/missing so it displays; workflows from `workflows.map(w => w.workflowId)`), `targetVersion` input (when workflow).
     - `triggerKind` select (`cron` / `interval` / `event`); conditional field: `cronExpr` input + `CRON_PRESETS` chips + `校验 Cron` button (calls `api.validateScheduleCron(v.cronExpr, v.timezone)` → `setCronCheck({ ok: true, text: `Cron 合法 · 下次触发 ${res.nextRunAt ?? ''}` })` or catch `(err) => setCronCheck({ ok: false, text: err.message })`); `intervalSeconds` number input when `interval`; `eventType` input when `event`.
     - `timezone` input (`UTC` or `Asia/Shanghai`), `taskPrompt` textarea rows=2, `inputsText` textarea rows=3 mono label `inputs（JSON 对象）`.
     - `overlapPolicy` select (`skip`/`allow`/`cancel_previous`), `misfirePolicy` select (`skip_stale`/`run_once`), `memoryNamespace` input (`记忆命名空间（可选）`), `maxDailyRuns` / `dailyTokenBudget` / `maxConsecutiveFailures` inputs (numbers or blank), collapsible `<details>` `前置检查工具 (preflight)` with `preflightTool` + `preflightArgsText` inputs.
     - Footer buttons: `取消` (`setForm(null)`), `保存定时任务` (try `const body = buildScheduleBody(form.values)` catch `err` → `setNotice(err.message)` and return BEFORE setting busy/calling API; then `api.updateSchedule(editId, body)` or `api.createSchedule(body)`; `onRefresh()`; `setForm(null)`; ok notice).
   - Each schedule row: keep dot, name, target chip, schedule summary text — for trigger display use `sc.triggerKind === 'event' ? `event:${sc.eventType ?? ''}` : sc.cronExpr || `${sc.intervalSeconds}s`` (update `ScheduleSummary` already has `eventType` from Task 1). Add buttons:
     - `编辑`: `api.getSchedule(sc.scheduleId)` → `setForm({ editId: sc.scheduleId, values: scheduleToFormValues(res.schedule ?? sc) })` (fallback to `sc` on error with notice).
     - `详情`: `api.getSchedule(sc.scheduleId)` → `setDetail({ schedule: res.schedule ?? sc, runs: res.runs ?? [], showMemory: false })`; toggles an inline detail card below list showing runs table/list (each run show `status`, `startedAt`/`createdAt` or stringified summary keys — inspect run object fields defensively: `const r = run as Record<string, unknown>` display `String(r['status'] ?? '-')` and `String(r['startedAt'] ?? r['started_at'] ?? r['createdAt'] ?? '')` and error summary if `r['error']`/`errorMessage`), plus `记忆` toggle button (if `detail.schedule.memoryNamespace` non-empty render `<MemoryPanel namespace={detail.schedule.memoryNamespace} zh={zh} onNotice={(tone, text) => setNotice({ tone: tone === 'err' ? 'err' : 'ok', text })} />` — check `MemoryPanel` `onNotice` signature and adapt; if `memoryNamespace` empty show muted text `未配置 memory_namespace`), plus for event schedules a manual `发送事件` box (`event_type` input prefilled with `detail.schedule.eventType`, payload JSON textarea default `'{}'`, button calling `api.emitScheduleEvent` with JSON.parse in try/catch → notice with `触发 ${res.triggeredCount ?? 0} 个任务` and refresh detail runs).
     - `▶ 立即执行` (existing `api.triggerSchedule`), `重置熔断` (`api.resetScheduleCircuit` with try/catch notice), `暂停/启用` (`api.updateSchedule` `{ enabled: !sc.enabled }`), `删除` (wrap with `window.confirm`).

- [ ] **Step 3: Verify typecheck and tests pass**

Run: `npm run typecheck && npm run build && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add web/src/features/agents/schedule-form-model.ts web/src/features/agents/SchedulesPanel.tsx tests/unit/dashboard-v3-phase1-models.test.ts
git commit -m "feat(web): full schedule editor with triggers, circuit reset, runs and memory"
```

---

### Task 7: Chat `allow_runtime_delegation` toggle, inline workflow approval actions, inline Arena cards & shared modal wiring

**Files:**
- Modify: `web/src/features/chat/OmniComposer.tsx`
- Create: `web/src/features/chat/InlineChatCards.tsx`
- Modify: `web/src/components/ConversationStage.tsx`
- Modify: `web/src/App.tsx`

**Interfaces:**
- Consumes: `api.approveWorkflowStage(runId, stageId, status: 'approved' | 'rejected', note: string)` (exists, `api.ts:830`), `api.getTeamRun` + `normalizeTeamRunSummary` (Task 1), `ArenaRunDetailModal` (Task 5), `ChatMessageItem` (`linkedWorkflows?: LinkedWorkflowRef[]`, `metadata?: { linkedWorkflows?: LinkedWorkflowRef[]; teamRunId?: string }` — widen `ChatMessageItem['metadata']` type in `api.ts` if TS complains about extra keys: `metadata?: { linkedWorkflows?: LinkedWorkflowRef[]; teamRunId?: string; [key: string]: unknown }`).
- Produces:
  - `OmniSubmitPayload` in `OmniComposer.tsx` adds `allowRuntimeDelegation: boolean` (check `App.tsx` `handleOmniSubmit` parameter type — it imports `OmniSubmitPayload` or inline type; update all references so `npm run typecheck:web` passes; `App.tsx` `handleOmniSubmit` handles `payload.mode === 'workflow'` branch before chat send so ignore flag there).
  - `InlineChatCards.tsx` exports:
    - `InlineWorkflowLinkedCard(props: { lang: 'zh' | 'en' | string; runId: string; workflowId: string; status: string; awaitingApprovalStage?: string | null; onOpenDrawer: () => void; onDecision: (runId: string, stageId: string, decision: 'approved' | 'rejected', note: string) => Promise<void>; }): JSX.Element`
      - Renders existing card layout from `ConversationStage.tsx:161-175` (workflow id, runId, status chip, `在抽屉中打开` button via `onOpenDrawer`).
      - When `awaitingApprovalStage` truthy: adds optional note `<input class="field-input" placeholder="审批备注（可选）" />` (local `useState`) and two buttons `批准` (`class="pill-btn primary"`, disabled while local `busy`) and `拒绝` (`class="pill-btn"`, style color err) calling `await onDecision(runId, awaitingApprovalStage, 'approved' | 'rejected', note)` with local `busy`/`errMsg` state catching errors and showing `err.message` inside card.
    - `InlineArenaChatCard(props: { zh: boolean; teamRunId: string; onOpenDetail: (runId: string) => void }): JSX.Element`
      - `useEffect` on `[teamRunId]` fetches `api.getTeamRun(teamRunId)` → `normalizeTeamRunSummary(res.teamRun)` into local state (guard with `let alive = true` cleanup flag so unmounted component doesn't setState).
      - Renders compact `.inline-card` with header `⚔ 多团队竞技场 · {status}` + winner chip (`winnerTeamId` if present) + `查看对比详情` button (`onClick={() => onOpenDetail(teamRunId)}`), body lists up to 3 `results` rows (`teamName || teamId` + `score !== undefined ? ` · ${score}分` : ''` + one-line truncated summary max 90 chars). On fetch error renders compact muted line with `重试` button (re-trigger via local nonce state) — never throws during render.
  - `ConversationStage` new props (all optional so existing callers/tests compile without change, wire from `App.tsx`):
    - `onWorkflowStageDecision?: (runId: string, stageId: string, decision: 'approved' | 'rejected', note: string) => Promise<void>`
    - `onOpenTeamRun?: (teamRunId: string) => void`
    - In message bubble loop (`ConversationStage.tsx:137-176`):
      - Replace inline linked-card JSX with `<InlineWorkflowLinkedCard lang={lang} runId={lw.runId} workflowId={lw.workflowId} status={lw.status} awaitingApprovalStage={lw.awaitingApprovalStage} onOpenDrawer={() => onInspectRunById(lw.runId)} onDecision={(r, s, d, n) => onWorkflowStageDecision ? onWorkflowStageDecision(r, s, d, n) : Promise.resolve()} />` (keep `onInspectRunById` button working even if optional handler omitted).
      - Below linked workflows inside non-user bubble: compute `const teamRunId = typeof m.metadata?.teamRunId === 'string' && m.metadata.teamRunId ? m.metadata.teamRunId : null;` — if `teamRunId` render `<InlineArenaChatCard zh={lang === 'zh'} teamRunId={teamRunId} onOpenDetail={(id) => onOpenTeamRun?.(id)} />` (pass `onOpenDetail` fallback that is a no-op only if undefined — always pass from App so button works).
  - `App.tsx` changes:
    - State `const [activeTeamRunId, setActiveTeamRunId] = useState<string | null>(null);`
    - `handleOmniSubmit` chat branch: add `...(payload.allowRuntimeDelegation ? { allow_runtime_delegation: true } : {})` to `api.sendChatMessage` call (line ~316). Also handle arena judge/rubric? Only `allow_runtime_delegation` is in scope for chat composer per spec P1-D.
    - Add callback `handleChatStageDecision = useCallback(async (runId: string, stageId: string, decision: 'approved' | 'rejected', note: string) => { await api.approveWorkflowStage(runId, stageId, decision, note); if (activeThreadId) { const reloaded = await api.getChatMessages(activeThreadId); if (reloaded.messages) setMessages(normalizeChatMessages(reloaded.messages)); } void refreshAll(); }, [activeThreadId, refreshAll])` — check `normalizeChatMessages` is already imported in `App.tsx` (it is used at line 322 `normalizeChatMessages(reloaded.messages)`, yes) and check `refreshAll` is stable `useCallback` (read `App.tsx` around `refreshAll` definition — if not `useCallback`, define handler as plain async function `async function handleChatStageDecision(...)` inside `App` body to avoid hook dep lint/type issues).
      - Note: `setMessages(normalizeChatMessages(...))` vs `attachChildRunsToLastAssistant` — keep existing pattern `attachChildRunsToLastAssistant(normalizeChatMessages(...))` without child_runs (or reuse `reloaded.messages` normalization as line 322 does with `attachChildRunsToLastAssistant(normalizeChatMessages(reloaded.messages), undefined)` — check signature of `attachChildRunsToLastAssistant` at `domain-normalizers.ts` before calling; simplest mirror existing line 322 only if second arg optional, otherwise call `normalizeChatMessages(reloaded.messages)` — line 19 function returns `ChatMessageItem[]`; child_runs badges only matter right after send, after approval reload plain `normalizeChatMessages` is fine or preserve previous child_runs if desired — plain is fine).
    - Pass `onWorkflowStageDecision={handleChatStageDecision}` and `onOpenTeamRun={(id) => setActiveTeamRunId(id)}` to `<ConversationStage ... />` (around line 604).
    - Render `{activeTeamRunId && <ArenaRunDetailModal zh={lang === 'zh'} runId={activeTeamRunId} onClose={() => setActiveTeamRunId(null)} onChanged={() => { void refreshAll(); }} />}` near where other root modals (`WorkflowRunDetailModal` / `activeWorkflowRunDetailId`) are rendered at bottom of App JSX (read bottom of `App.tsx` lines 690–730 to place adjacent to `activeWorkflowRunDetailId` modal).

- [ ] **Step 1: Write a small pure helper test for extracting teamRunId / approval target from chat message metadata**

Add pure helper in `domain-normalizers.ts` (pure, zero runtime imports): `extractChatTeamRunId(m: { metadata?: unknown; targetKind?: string } | unknown): string | null` — reads `record(record(m)['metadata'])['teamRunId']` string non-empty or returns `null`. Add `listPendingChatApprovalStages(m: unknown): Array<{ runId: string; stageId: string }>`? Not needed — `ConversationStage` already gets `linked` from `m.linkedWorkflows ?? m.metadata?.linkedWorkflows`. Keep just `extractChatTeamRunId` (handles nested metadata robustly and is unit-testable).
- Add unit test in `dashboard-v3-phase1-models.test.ts`: `extractChatTeamRunId({ metadata: { teamRunId: 'tr_1' } })` → `'tr_1'`, `extractChatTeamRunId({ metadata: {} })` → `null`, `extractChatTeamRunId({})` → `null`, `extractChatTeamRunId({ metadata: { teamRunId: '' } })` → `null`.

- [ ] **Step 2: Run failing test, implement changes, run passing tests and typecheck**

1. Run `npm run build && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js` → fail on `extractChatTeamRunId`.
2. Implement `extractChatTeamRunId`, `OmniComposer` checkbox + payload field, `InlineChatCards.tsx`, `ConversationStage.tsx` and `App.tsx` edits.
3. Run: `npm run typecheck && npm run build && node --test dist/tests/unit/dashboard-v3-phase1-models.test.js dist/tests/unit/agent-workbench-domain.test.js dist/tests/unit/dashboard-e2e-domain.test.js dist/tests/unit/dashboard-v3-data-contracts.test.js`
Expected: all PASS, both `tsc` typechecks pass.

- [ ] **Step 3: Commit**

```bash
git add web/src/features/chat/OmniComposer.tsx web/src/features/chat/InlineChatCards.tsx web/src/components/ConversationStage.tsx web/src/lib/domain-normalizers.ts web/src/lib/api.ts web/src/App.tsx tests/unit/dashboard-v3-phase1-models.test.ts
git commit -m "feat(web): chat runtime delegation toggle and inline workflow/arena cards"
```
(Check `git status` so only files actually modified in this task are added.)

---

### Task 8: Phase 1 full regression, browser E2E verification on real machine, and merge to local `main`

**Files:**
- Docs only if `docs/dev/roadmap.md` or `docs/dev/bug-tracker.md` entry convention applies per phase — Phase 1 docs (BUG entries for the 3+1 fixed UI bugs) recorded in `docs/dev/bug-tracker.md`:
  - Modify: `docs/dev/bug-tracker.md` (add entries following exact existing entry format in that file — read the top/BUG-038 format first; next BUG number after latest)
  - Bugs to log as fixed by Phase 1:
    - Role `mcp_tools` per-tool `allow` silently widened to `['*']` on v3 save (fixed).
    - MCP stdio `cwd` wiped on v3 modal save/test (fixed).
    - Settings Worker button labeled L3 posted `{}` running L1/L2 (fixed by separate L1/L2 and `{live:true}` L3 actions).
    - TeamsPanel read `runId`/`results` array on raw `AgentTeamRunRecord` (`teamRunId` / `results` dict) breaking run keys, winner actions and hiding result columns (fixed by `normalizeTeamRunSummary` + detail modal).
- Create (temporary, outside repo or in `/tmp`, NOT committed): browser E2E script `/tmp/kdk-p1-e2e.mjs`.

**Interfaces:**
- Consumes (verified available on this machine, zero new npm packages):
  - Local `kdk web` on `http://127.0.0.1:8787` — loopback `GET /api/status` returns HTTP 200 without auth (`curl` verified). Uses repo `dist/` and `dist/web/`; restart web process from this repo before E2E (serve on 8790 does not host these web routes and is not touched).
  - Google Chrome binary at `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` and **Node 26 global `WebSocket`** (`typeof WebSocket === 'function'` verified) + global `fetch` — drive Chrome DevTools Protocol directly from a plain Node `.mjs` script with NO Playwright/Puppeteer dependency:
    - Launch detached Chrome with `--remote-debugging-port=9333 --user-data-dir=/tmp/kdk-p1-chrome-profile --no-first-run --no-default-browser-check http://127.0.0.1:8787/` (separate temp profile so user's normal Chrome windows are untouched; kill this Chrome PID and `rm -rf /tmp/kdk-p1-chrome-profile` at cleanup).
    - Poll `http://127.0.0.1:9333/json/list` until a target with `type === 'page'` and URL containing `127.0.0.1:8787` has `webSocketDebuggerUrl`.
    - Connect `new WebSocket(wsUrl)`; implement tiny `send(method, params)` promise wrapper with incrementing `id` and pending-map response matching. Enable `Page.enable` and `Runtime.enable`, call `await send('Page.navigate', { url: 'http://127.0.0.1:8787/' })` once and sleep ~1.5s for bundle load (or poll `Runtime.evaluate` for `document.querySelector('.rail-nav-item') !== null`).
    - Write helper `evaluate(expression)` calling `Runtime.evaluate` with `{ expression, returnByValue: true, awaitPromise: true }` — throw if `exceptionDetails` present, else return `result.value`. Drive UI by evaluating self-contained JS expressions inside the page (find buttons by `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim().includes(...))`, click them, set input/textarea values via native value setter + dispatching `new Event('input', { bubbles: true })` / `change` so Preact `onInput`/`onChange` fires). Override `window.confirm = () => true` for dialogs; for network-body assertions wrap `window.fetch` in page JS to record `body` of matching POST URLs and return mocked `new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })` (restore original `window.fetch` afterward).
    - Screenshots: `send('Page.captureScreenshot', { format: 'png' })` → write base64 to `/tmp/kdk-p1-shots/<name>.png` and view each screenshot with `ReadMediaFile` to verify actual rendering.

- [ ] **Step 1: Update `docs/dev/bug-tracker.md`**

Read `docs/dev/bug-tracker.md` header and latest BUG entry (e.g. BUG-038) to match status/severity/root cause/fix/verification fields. Add the four fixed bugs with status `已修复` (or exact vocabulary used in file, e.g. `Fixed`/`closed` — match existing) and reference commit hashes after committing code tasks.

- [ ] **Step 2: Run full test suites on Phase 1 branch**

Run:
```bash
npm run typecheck && npm test && npm run test:security
```
Expected: all pass (note existing baseline from `main` before Phase 1 was 1145 pass / 0 fail / 6 expected skip on `npm test` and 884 pass / 0 fail / 5 expected skip on `test:security`; Phase 1 adds ≥10 new passing tests, so pass count must increase and fail count remain 0). Confirm no new untracked files appear inside repo except `outputs/` (`git status --short`).

- [ ] **Step 3: Merge to local `main`, rebuild and restart local `kdk web`**

1. `git checkout main && git merge --no-ff feat/v3-phase1-agents-parity -m "Merge Phase 1 v3 agent safety and parity fixes"` (if fast-forward preferred match recent repo merges — BUG-038 used merge commit or fast-forward? Earlier log showed `Updating 46b714d..db3426c Fast-forward`, so `git merge --ff-only` if branch based directly on main without extra commits is cleanest — either FF or `--no-ff` acceptable, keep history clean with FF when linear).
2. `npm run build` on `main`.
3. Restart only the local `kdk web` process serving port 8787 (find PID with `lsof -ti tcp:8787`, confirm its command/cwd points to this repo's `kdk web` before stopping it, then start `node /Users/zhangxiaotian/Workspace/CodeWorks/KestrelDock/dist/dispatcher/cli/index.js web` detached with same args/env and log to `/tmp/kdk-web-p1.log`). Do NOT kill or restart `kdk serve` on port 8790 unless necessary (Phase 1 is Web UI only; web API runs inside web process on 8787). Wait for `curl -s http://127.0.0.1:8787/api/status` or `/` to return 200 (if auth required, reuse auth cookie/token the running instance uses — check how local browser accesses it).

- [ ] **Step 4: Real-browser E2E against `http://127.0.0.1:8787/` (with disposable fixtures only)**

Before testing, record baseline via API or browser:
- `GET /api/agent-chat/threads` count and IDs of pre-existing threads (must be unchanged at end — never delete pre-existing threads).
- `GET /api/workflows` catalog — user's `kdk.test` workflow must not be modified/deleted.

Execute browser flow (take screenshots to `/tmp/kdk-p1-shots/` and inspect them with `ReadMediaFile` to verify visual rendering, not just DOM existence):
1. Open `/` → switch to `智能体与团队` workbench → `Role 蓝图` tab.
   - Pick an existing built-in Role that already has restricted `mcp_tools` if any (or create disposable Role `e2e_v3_p1_role` in group `custom` with `mcp_tools: [{ server: '<existing-mcp-id>', allow: ['tool_a'] }]` via API first so backend state has restricted allow; then open it in v3 `编辑` form, change `description`, click `保存蓝图`). Re-read role via API (`GET /api/groups`) and assert `mcp_tools` still has `allow: ['tool_a']` (NOT `['*']`) and `description` updated. Clean up: `DELETE /api/roles/custom/e2e_v3_p1_role` via UI `删除` + confirm dialog (`page.on('dialog', d => d.accept())`).
   - In Role form verify skill preview button opens `SkillPreviewModal` with non-empty content and closes; `queue_priority` and `max_concurrent_tasks` inputs visible; capability binding label displays.
2. MCP modal check:
   - Via API create disposable stdio MCP server `e2e_v3_p1_mcp` with `command: 'node'`, `args: ['-e', 'console.log(1)']`, `cwd: '/tmp'`, `max_concurrency: 5`, `tool_timeout_seconds: 22`, `idle_ttl_seconds: 33` (`PUT /api/mcp-servers/e2e_v3_p1_mcp` with JSON body).
   - Open v3 Role form → MCP section click `Server配置` (or open Agent edit form → `Server配置` for `e2e_v3_p1_mcp`) — note `McpServerFormModal` is opened from `AgentConfigForm` in Phase 1. Open `日常 Agent` edit on disposable or general-assistant (open edit on `general-assistant` without saving; click `Server配置` on `e2e_v3_p1_mcp` after binding or manage from dropdown — simpler: in `AgentConfigForm` click `+ 新增 / 管理 MCP Server` opens new-server modal; to edit existing `e2e_v3_p1_mcp`, bind it temporarily on disposable role or open edit modal of any existing agent and add `e2e_v3_p1_mcp` to mcpDraft then click `Server配置` without saving agent form).
   - Verify modal shows `cwd` value `/tmp` and `max_concurrency` 5; click `保存` (or `取消` after checking field values and click `测试连接` — click `保存` to test persistence). Then `GET /api/mcp-servers` and assert `cwd === '/tmp'`, `max_concurrency === 5`, `tool_timeout_seconds === 22`, `idle_ttl_seconds === 33` (unchanged, not wiped!). Clean up via `api.deleteMcpServer` / UI delete confirm. Cancel agent form without saving so real agent config untouched.
3. Worker test buttons: open `模型与设置` → `Worker` tab → assert both `L1/L2 检查` and `L3 真实冒烟` buttons exist on cards. Verify network bodies with zero side effects on real workers by wrapping `window.fetch` in page JS via `evaluate`: record `{ url, body }` for any `/api/workers/*/test` POST and return mocked `Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })`; click `L1/L2 检查` and `L3 真实冒烟` on first worker card via `evaluate`, wait 300ms, assert recorded bodies are `{}` (or no `live:true`) for L1/L2 and `{"live":true}` for L3; restore `window.fetch` after.
4. Agent `chat_exposure` & owner/version/compatibility:
   - In `子 Agent` tab click `+ 新建` → fill id `e2e_v3_p1_sub`, owner `local`, platforms `darwin` checked → submit → verify appears in subagent list via API.
   - Open its `编辑` → switch `chat_exposure` to `assistant` → accept confirm dialog → save → assert via `/api/agents` (or `/api/agents/catalog`) entry now has `chat_exposure === 'assistant'`. Then delete it via UI (`删除` with dialog accept) and assert gone.
5. Teams & Arena UI:
   - In `团队` tab click `+ 新建团队` → name `e2e_v3_p1_team`, add 1 agent member and 1 role member, set `sharedInstructions` and `label`/`responsibility`, save → verify card renders and `GET /api/teams` record has `lead`/`members` fields and `sharedInstructions`.
   - Click `编辑` on it → change `description` → save via PUT → verify updated. Click `删除` on the team → confirm → assert deleted from `/api/teams`.
   - Verify run list no longer throws and cards show runId (non-`undefined`) if any runs exist.
6. Schedules UI:
   - In `定时任务` tab click `+ 新建定时任务` → name `e2e_v3_p1_sched`, target agent default, switch `triggerKind` to `interval`, `intervalSeconds` `300` → save → assert appears in `/api/schedules` with `triggerKind === 'interval'` and `intervalSeconds === 300`.
   - Click `编辑` → change name to `e2e_v3_p1_sched_v2` → save → assert updated via API. Click `重置熔断` (stub or real — backend reset-circuit is safe local state reset on this disposable schedule) and `详情` to verify detail card renders. Click `删除` + confirm → assert deleted from `/api/schedules`.
7. Chat UI:
   - Go to `对话` workbench → verify `allow_runtime_delegation` checkbox exists and toggles without error. Do NOT send a real chat message on the user's existing thread. To verify payload delivery with zero server mutation, wrap `window.fetch` in page JS via `evaluate` to intercept `/api/agent-chat/send` (record `body`, return mocked JSON `{ thread_id: 'mock_thread_e2e', reply: { id: 99999, role: 'assistant', content: 'E2E mock reply', createdAt: new Date().toISOString() } }` with status 200) and intercept `/api/agent-chat/threads/mock_thread_e2e` GET to return `{ threadId: 'mock_thread_e2e', messages: [...] }` if UI reloads messages for new threadId (also check UI behavior when `getChatMessages` returns 404/401 on mock thread — safer: mock `GET /api/agent-chat/threads` list or choose `thread_id` omitted? Cleanest: in `window.fetch` wrapper also pass through or mock `GET /api/agent-chat/threads/mock_thread_e2e` to `{ messages: [] }` so reload succeeds). Click send with delegation checkbox checked, assert recorded request body has `allow_runtime_delegation: true`, restore `window.fetch`, then `Page.reload` and re-verify real thread list still intact.
8. Post-E2E data integrity assertion: fetch `/api/agent-chat/threads` and `/api/workflows` and compare pre-existing thread IDs and `kdk.test` presence against baseline — must be identical (except zero leftover `e2e_v3_p1_*` roles, MCP servers, agents, teams, schedules — assert none of `e2e_v3_p1_` remain in respective GET endpoints; clean any leftover via API if assertion fails, then investigate).

- [ ] **Step 5: Commit docs and finish Phase 1 branch merge**

If `docs/dev/bug-tracker.md` was updated after Step 2 merge, commit it on `main` (or before merge and fast-forward):
```bash
git add docs/dev/bug-tracker.md
git commit -m "docs: record phase 1 v3 data-loss and teams panel bug fixes"
```
Verify `git status --short` shows only `?? outputs/`. Confirm `/legacy` and topbar `旧版 v2` link are STILL present (expected until Phase 4B — assert they were not accidentally removed in Phase 1).

- [ ] **Step 6: Clean up temporary E2E artifacts and report**

Remove `/tmp/kdk-p1-e2e.mjs` or leave screenshots in `/tmp` (outside repo — fine to leave or delete, report paths). Report Phase 1 summary, test pass counts, screenshots inspected, and local `main` HEAD commit hash.
