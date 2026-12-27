# Workflow v3 Full Parity, True Delete & New Agent Binding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Dashboard v3 Workflows fully self-sufficient with all legacy v2 viewing/editing/publishing/bundle/run/fleet capabilities, true catalog delete endpoints with run/reference guards, and strict Role/Subagent-only executor binding preflight at validate/publish — eliminating the need to switch to `/legacy`.

**Architecture:** Backend adds `WorkflowRepository` + `StateStore` + `WorkflowCoordinator` + `KestrelDockDispatcher` + `routes/workflows.ts` hard-delete methods and a coordinator-level binding preflight (`workflow-binding-preflight.ts`) shared by HTTP, MCP and CLI paths. Frontend adds a pure `workflow-model.ts` domain layer, `api.ts` route fixes & new methods, and native Preact modules (`WorkflowDag`, `WorkflowStudio`, `WorkflowRunDetailModal`, `WorkflowRunConsole`, `WorkflowTemplatesPanel`, `WorkflowFleetPanel`) assembled into a 4-tab `WorkflowsWorkbench` wired to `App` and `InspectorDrawer`.

**Tech Stack:** TypeScript (ESM, zod, `node:sqlite` `DatabaseSync`), Node built-in test runner, Preact + Vite (`web/`).

**Spec:** `docs/superpowers/specs/2026-12-27-workflow-v3-parity-and-delete-design.md`

## Global Constraints

- No `git push` without explicit user instruction. Leave untracked `outputs/` in main repo untouched; work in isolated worktree on branch from local `main` (`46b714d`).
- Commit per task on feature branch. Pre-commit hook runs typecheck + build — staged changes must compile cleanly at every commit (both `tsc -p tsconfig.json` and `web/tsconfig.json`).
- **Delete semantics**: version delete blocks `active === 1` (`workflow_version_active` 409), non-terminal runs pinning that version (`workflow_version_in_use_by_run` 409 with `runIds`), and inbound `subworkflow` references (`workflow_version_in_use_by_workflow` 409 with `references`). Whole-workflow delete blocks non-terminal statuses `queued`/`running`/`awaiting_approval`/`partial` (`workflow_runs_active` 409 with `runIds`) and inbound `subworkflow` references (`workflow_referenced_by_subworkflow` 409 with `references`). Never delete `workflow_runs` / `workflow_run_events` / `workflow_artifacts` on catalog delete. NEVER delete `workflow_catalog_events`; append `version_deleted` events (`fromState` old state, `toState: 'deleted'`, `action: 'version_deleted'`, `reason: 'hard_delete'`).
- **Tenant scoping on DELETE & preflight**: `tenantId = apiPrincipal?.platformWide ? undefined : apiPrincipal?.tenantId`; records with mismatched `rec.tenantId` treated as not found (404). No extra `platform_operator_required` gate on workflow DELETE (matches draft/publish).
- **Draft saves stay unblocked**: `createWorkflowDraft` and `updateWorkflowDraft` must NOT call binding preflight (`PUT` only allowed for `state === 'draft'`, `validated` handled per existing flow). Only `validate` and `publish` (plus defense-in-depth publish check) enforce binding preflight. Already-published legacy workflows can still run via `POST .../runs`.
- **Binding boundary**: workflow node selectors write `roleId` (Role blueprints) or `agentId` (`chat_exposure === 'subagent'` ONLY). `general-assistant` and all `assistant` agents never appear as normal options in executor `<select>` (an already-bound legacy non-subagent `agentId` appears ONLY as a single explicit warning `<option>` prefixed `⚠` so user can switch it). Preflight enforces `agentId` exists, `effective_enabled`, `chat_exposure === 'subagent'`; `roleId` exists & enabled; `subworkflowId` exists (and version if specified); `compete` candidate `agentId`/`roleId` and `judgeAgentId`/`judgeRoleId` same rules. `team` stages stay validated by existing `assertWorkflowTeamStagesValid` — do not duplicate.
- **API bug fixes pinned**: `publishWorkflowVersion` default `allowBreakingUpgrade = false` (never silently `true`); `importWorkflowBundle` HTTP body uses `install_tools` (NOT `confirm_install_tools`) while still accepting legacy boolean 2nd arg.
- `SECURITY_TEST_FILES` in `scripts/run-tests.mjs` uses dist-relative `.js` paths (`'unit/....test.js'`, `'integration/....test.js'`). Add each new test file in its owning task. `workflow-model.ts`, `workflow-actions.ts` and `api-error.ts` used by VM tests must NOT gain runtime imports (`import type` only).

## Review Focus

1. **Orphaned/dangling run after hard delete**: deleting a non-active version or whole workflow must never break historical `GET /api/workflow-runs/:id` snapshot or artifact listing, and must refuse deleting anything a paused (`partial`/`awaiting_approval`) run needs → Task 1 integration tests assert historical run & snapshot remain readable and paused run blocks whole-workflow delete.
2. **Subworkflow reference dangling**: deleting a target version/workflow referenced by another workflow's `subworkflow` node must be refused with referencing IDs → Task 1 tests cover version and whole-workflow 409 `references`.
3. **Preflight bypass via pre-validated state or MCP/CLI path**: rows already in `validated` state (or published via direct dispatcher/coordinator method without HTTP route) must still be blocked at `publishWorkflowVersion` coordinator level → Task 2 test directly mutates a `validated` row's definition in `stateStore` to `agentId: 'general-assistant'` then calls `dispatcher.publishWorkflowVersion` and asserts rejection `workflow_agent_binding_invalid` and `active` unchanged; also draft PUT allowed.
4. **JSON textarea controlled-value reset**: typing intermediate invalid JSON must not lose characters or revert cursor; switching stage must load the new stage's value → Task 4 `JsonTextField` uses local text state reset only by `resetKey` (`useEffect([resetKey])`) and commits on valid parse; unit-test pure `parseJsonText` and reducer/save-decision helpers.
5. **Regressions in BUG-029–BUG-036 workflows fixes**: `resolveWorkflowRunVersion` pin logic, `saveAndPublishWorkflowDraft` draft PUT vs POST logic, `unwrapBundleInput` unwrap, bundle `?download=1` export, and Inbox one-click Approve/Reject cards must keep passing existing tests → Task 3 and Task 7 run all existing workflow/domain suites and keep existing handlers.

---

## File Structure

Backend:
- Modify `dispatcher/core/store/workflow-repository.ts`: `deleteWorkflowCatalogVersion`, `deleteAllWorkflowCatalogVersions`.
- Modify `dispatcher/core/state-store.ts` (~`:530` next to other `workflowRepo` delegates): two delegate methods.
- Create `dispatcher/core/workflow-binding-preflight.ts`: pure `collectWorkflowBindingIssues(definition, deps)`.
- Modify `dispatcher/core/workflow-coordinator.ts`: `deleteWorkflowVersion`, `deleteWorkflow`, `validateDefinitionWithBindings`, wired into `validateWorkflowDefinition`, `validateWorkflowVersion`, `publishWorkflowVersion`; options `tenantId` on `validateWorkflowDefinition`.
- Modify `dispatcher/core/dispatcher.ts` (~`:1233` workflow methods): `deleteWorkflowVersion`, `deleteWorkflow` facades; `validateWorkflowDefinition` options pass-through (it uses `Parameters<...>[1]` so type auto-updates).
- Modify `dispatcher/web/routes/workflows.ts`: DELETE routes, `tenantId` on `/api/workflows/validate`, `issues` in error bodies, `workflow_agent_binding_invalid` 422 mapping.

Frontend:
- Modify `web/src/lib/api.ts`: types + methods.
- Modify `web/src/lib/api-error.ts`: extract `error.issues` / top-level `issues` messages into Error message.
- Modify `web/src/features/workflows/workflow-actions.ts`: `WorkflowPublishApi` optional arg, `saveAndPublishWorkflowDraft` last optional `allowBreakingUpgrade`.
- Create `web/src/features/workflows/workflow-model.ts`: pure model helpers (zero runtime imports).
- Create `web/src/features/workflows/WorkflowDag.tsx`: SVG DAG (layout from current `computeDagLayout` + `statusById` + conditional edges + click).
- Create `web/src/features/workflows/WorkflowStudio.tsx`: full-screen Studio (visual + raw JSON + metadata/schema/all kinds).
- Create `web/src/features/workflows/WorkflowRunDetailModal.tsx`: exports `WorkflowRunDetailModal` and `StageApprovalForm`.
- Create `web/src/features/workflows/WorkflowRunConsole.tsx`: run launcher, filters, runs list, opens detail modal.
- Create `web/src/features/workflows/WorkflowTemplatesPanel.tsx`: templates gallery, JSON import/export, 3-step bundle wizard.
- Create `web/src/features/workflows/WorkflowFleetPanel.tsx`: readiness structured view, dry-run sync, tool pull.
- Rewrite `web/src/features/workflows/WorkflowsWorkbench.tsx`: 4-tab shell + catalog/versions panel + Studio overlay state.
- Modify `web/src/App.tsx`: pass `agents` and `onOpenWorkflowRunDetail` to `WorkflowsWorkbench`; render root `<WorkflowRunDetailModal>` for `activeWorkflowRunDetailId`; pass `onOpenWorkflowRunDetail` to `InspectorDrawer`.
- Modify `web/src/components/InspectorDrawer.tsx`: optional `onOpenWorkflowRunDetail` prop + buttons on `workflow_run` and awaiting-approval Inbox items (existing buttons untouched).
- Modify `web/src/styles/shell.css`: wide modal (`.kdk-modal-wide`), studio grid/section spacing, stage card compact styles if needed.

Tests:
- `tests/integration/workflow-hard-delete.test.ts` (Task 1)
- `tests/unit/workflow-binding-preflight.test.ts` (Task 2 pure preflight) and `tests/integration/workflow-binding-preflight-api.test.ts` (Task 2 coordinator/HTTP enforcement)
- `tests/unit/workflow-v3-model.test.ts` (Task 3 pure model + `workflow-actions` + `buildBundleImportBody` + `buildApiError` issues extraction via VM/imports)

---

### Task 1: Backend Hard Delete (Repository → StateStore → Coordinator → Dispatcher → REST)

**Files:**
- Modify: `dispatcher/core/store/workflow-repository.ts` (near `:84-150` catalog methods)
- Modify: `dispatcher/core/state-store.ts` (near `:518-545` workflowRepo delegates)
- Modify: `dispatcher/core/workflow-coordinator.ts` (after `getWorkflowCatalogEvents` ~line 1004)
- Modify: `dispatcher/core/dispatcher.ts` (near `updateWorkflowDraft` facade ~line 1233 — grep `public updateWorkflowDraft` to find exact spot)
- Modify: `dispatcher/web/routes/workflows.ts` (`wfVersionItemMatch` `:583-615`, add single-segment `DELETE` route near `:440` before `wfDraftsMatch` or at end before artifact lineage — single-segment regex `^/api/workflows/([^/]+)$` with `method === 'DELETE'` never collides with GET/POST literals; place right before `wfDraftsMatch`)
- Test: `tests/integration/workflow-hard-delete.test.ts` (create)
- Modify: `scripts/run-tests.mjs` (add `'integration/workflow-hard-delete.test.js'` to `SECURITY_TEST_FILES`)

**Interfaces:**
- Produces:
  - `WorkflowRepository.deleteWorkflowCatalogVersion(workflowId: string, version: string, tenantId?: string): { deleted: boolean; record: PersistedWorkflowVersionRecord | null; reason?: 'not_found' | 'active' }`
  - `WorkflowRepository.deleteAllWorkflowCatalogVersions(workflowId: string, tenantId?: string): { deleted: boolean; removedVersions: number; removed: PersistedWorkflowVersionRecord[] }`
  - `StateStore` delegates with identical signatures (using `Parameters<...>`/`ReturnType<...>` wrapper pattern like neighbors).
  - `WorkflowCoordinator.deleteWorkflowVersion(workflowId: string, version: string, options?: { tenantId?: string; actor?: string }): { deleted: boolean; workflowId: string; version: string }` (sync — `stateStore` catalog calls are sync)
  - `WorkflowCoordinator.deleteWorkflow(workflowId: string, options?: { tenantId?: string; actor?: string }): { deleted: boolean; workflowId: string; removedVersions: number }`
  - `KestrelDockDispatcher.deleteWorkflowVersion(workflowId: string, version: string, opts?: { tenantId?: string; actor?: string })` and `deleteWorkflow(workflowId: string, opts?: { tenantId?: string; actor?: string })` delegating to `this.workflowCoordinator` (check how existing facades access coordinator — `private workflowCoordinator` field or getter — read lines around 1215 in `dispatcher.ts` and mirror `updateWorkflowDraft` body exactly).
  - REST:
    - `DELETE /api/workflows/:id/versions/:ver` → `200 { deleted: true, workflowId, version }`; 404 `workflow_version_not_found`; 409 `workflow_version_active` / `workflow_version_in_use_by_run` / `workflow_version_in_use_by_workflow` (error JSON includes `runIds`/`references` arrays when present, both inside `error` object and top-level `runIds`/`references` for easy client access — pin top-level `runIds`/`references` + `error.message` so `apiJson` Error gets message and UI can also read `body` — simplest: `buildApiError` attaches `runIds`/`references` later, and route puts `runIds`/`references` inside `error` object).
    - `DELETE /api/workflows/:id` → `200 { deleted: true, workflowId, removedVersions }`; 404 `workflow_not_found`; 409 `workflow_runs_active` / `workflow_referenced_by_subworkflow` (with `runIds`/`references` inside `error`); 400 otherwise.

Implementation details (pinned):
- Repository `deleteWorkflowCatalogVersion`: `rec = this.getWorkflowCatalogVersion(workflowId, version)`; `!rec` or (`tenantId !== undefined && rec.tenantId !== tenantId`) → `{ deleted: false, record: null, reason: 'not_found' }`; `rec.active` → `{ deleted: false, record: rec, reason: 'active' }`; run `DELETE FROM workflow_catalog_versions WHERE workflow_id = ? AND version = ? AND active = 0`; if changes 0 → `{ deleted: false, record: rec, reason: 'active' }`; return `{ deleted: true, record: rec }`.
- Repository `deleteAllWorkflowCatalogVersions`: `rows = this.listWorkflowCatalogVersions(workflowId, tenantId)`; if `!rows.length` return `{ deleted: false, removedVersions: 0, removed: [] }`; `this.db.exec('BEGIN IMMEDIATE')`; try `{ const stmt = this.db.prepare('DELETE FROM workflow_catalog_versions WHERE workflow_id = ? AND version = ?'); for (const r of rows) stmt.run(workflowId, r.version); this.db.exec('COMMIT'); } catch (e) { try { this.db.exec('ROLLBACK'); } catch {} throw e; }` — also filter each row by `tenantId === undefined || r.tenantId === tenantId` (already filtered by `listWorkflowCatalogVersions(workflowId, tenantId)` — verify `listWorkflowCatalogVersions` applies tenant filter in SQL or JS by reading lines 111-130 of `workflow-repository.ts`!). Return `{ deleted: true, removedVersions: rows.length, removed: rows }`.
- Coordinator `NON_TERMINAL` set: `new Set(['queued', 'running', 'awaiting_approval', 'partial'])`. Attach extra arrays on `PolicyViolationError` instance via helper `withExtra(err, { runIds })` (`Object.assign(err, extra)`).
- `listWorkflowRuns` call: `this.deps.stateStore.listWorkflowRuns({ workflowId, limit: 500 })` — read `listWorkflowRuns` signature in `workflow-repository.ts:428` to check whether tenant filtering option is `tenantId` and apply JS tenant filter `tenantId === undefined || r.tenantId === tenantId` on returned `PersistedWorkflowRunRecord[]` (`r.tenantId` field verified on interface at `workflow-platform-hook.ts:467`). Pinned version of run is `r.pinnedVersion` (verified `workflow-platform-hook.ts:466`).
- `subworkflow` reference scan helper inside coordinator: for candidate `v` of `this.deps.stateStore.listAllWorkflowCatalogVersions(options.tenantId)` where `v.state !== 'archived'` (and `v.workflowId !== targetId` for whole-delete / `!(v.workflowId === targetId && v.version === version)` for version-delete): iterate `v.definition.nodes ?? []` for `n.kind === 'subworkflow' && n.subworkflowId === targetWorkflowId` and for version-delete check `(!n.subworkflowVersion || n.subworkflowVersion === targetVersion)`; collect strings `` `${v.workflowId}@${v.version}` `` (also skip exact self-reference? A subworkflow self-loop is blocked by schema cycle checks; still exclude self version to be safe).
- Append `version_deleted` audit event via `this.deps.stateStore.appendWorkflowCatalogEvent({ workflowId, version, action: 'version_deleted', fromState: rec.state, toState: 'deleted', actor: options.actor ?? 'local', reason: 'hard_delete', recordedAt: new Date().toISOString() })` AFTER successful delete (do NOT delete event rows).

- [ ] **Step 1: Write the failing integration test**

Create `tests/integration/workflow-hard-delete.test.ts`. Use real isolated `KestrelDockDispatcher` harness — read `tests/integration/p18-dashboard-control-plane-v2.test.ts` lines 1-80 to copy exact `createIsolated` setup (temp dirs for `userDataDir`/sqlite/runs/userRolesDir/userSkillsDir + fake/simple tool executor or real `dispatcher` with no model needed for publish/delete tests). Start server via dispatcher HTTP server helper used in `p18` (or call `handleWorkflowsRoutes` via `routeContext` with fake `apiPrincipal` — **simpler & faster**: call `handleWorkflowsRoutes(ctx)` directly with real `dispatcher` and `apiPrincipal: { platformWide: true, tenantId: null, clientId: 'tester' }`, plus direct `dispatcher` calls for `apiPrincipal` tenant override). Using direct `handleWorkflowsRoutes` avoids starting HTTP listen ports and still tests real route handler + real SQL!

Test helper `callApi(dispatcher, method, path, body?, principal?)` running `handleWorkflowsRoutes` with `Readable.from` body and fake `res` (same `routeContext` pattern used in `daily-assistant-policy.test.ts` / `agent-hierarchy-routes.test.ts` — check `readJsonBody(req)` works with `Readable.from` async iterator: yes, used in existing route tests).

Write a small workflow JSON helper `wfDef(workflowId, version, taskPrompt='hi')` producing a VALID minimal schema-passing `worker_tool` workflow (no LLM needed!) modeled on `ops.workspace_check` template in `routes/workflows.ts:113`:
```ts
{
  schemaVersion: 1, workflowId, name: workflowId, owner: 'local', description: 'delete test', tags: [],
  inputSchema: { fields: {} }, outputSchema: { fields: {} },
  permissionRequirements: { maxTier: 'execute', allowedTools: ['shell_exec'] },
  compatibility: { minKdkVersion: '0.11.0' },
  placement: { scope: 'fleet_portable', strategy: 'per_stage' }, maxParallel: 1, failurePolicy: 'stop',
  nodes: [{ id: 's1', kind: 'worker_tool', dependsOn: [], toolName: 'shell_exec', toolArgs: { command: 'true' } }], edges: [],
}
```
(Note: `permissionRequirements.allowedTools` vs `toolName` — check `routes/workflows.ts` template `ops.workspace_check` exact def which is known to pass validation/publish: copy its shape exactly with `workflowId` parameterized so validate/publish pass offline without executing! Publishing does NOT run the workflow — only starting a run executes. To create an `awaiting_approval` run for the delete-guard test, create a workflow with `approval` stage or run `ops.workspace_check`? Running `shell_exec pwd` tool_worker might execute quickly without approval; instead create a workflow with first node `{ id: 'ap', kind: 'approval', dependsOn: [], approverPolicy: 'any' }` (verify approval node required fields in `workflow-definition.ts` — `approverPolicy` string) so `POST /api/workflows/:id/runs` (`startWorkflowRun` with `wait_seconds` default — `startWorkflowRun` returns run quickly when approval pauses; route body `{ inputs: {} }` returns 202 `{ run }` async — poll `dispatcher.getWorkflowRun(run.runId)` up to 5s until status `awaiting_approval`!). Then `cancel` via `dispatcher.cancelWorkflowRun(runId, ...)` — grep dispatcher/coordinator `cancelWorkflowRun` signature for exact method name and params.)

Assertions:
1. Publish `e2e.del_v` at `0.1.0` (create draft → `POST .../versions/0.1.0/validate` → `publish` with `allow_breaking_upgrade: true`) and also draft `0.2.0` (`POST /api/workflows/e2e.del_v/drafts` with `{ version: '0.2.0', definition }`). `DELETE` active `0.1.0` → **409** `workflow_version_active`. `DELETE` draft `0.2.0` → **200** `deleted: true`; `getWorkflowVersion` returns null; `getWorkflowCatalogEvents('e2e.del_v')` contains an event with `action === 'version_deleted'` and `version === '0.2.0'`. Repeat `DELETE` `0.2.0` → **404**.
2. Subworkflow inbound guard: workflow `e2e.sub_parent` draft with a `subworkflow` node `{ id: 'sub1', kind: 'subworkflow', dependsOn: [], subworkflowId: 'e2e.del_v', subworkflowVersion: '0.1.0', approvedSubworkflow: true }` (plus valid fields) saved via `POST .../drafts`. `DELETE` `0.1.0` (non-active after rollback or create v`0.3.0` publish active while `0.1.0` non-active) → 409 `workflow_version_in_use_by_workflow` with `references` containing `e2e.sub_parent@...`; whole `DELETE /api/workflows/e2e.del_v` → 409 `workflow_referenced_by_subworkflow` with `references`. Delete `e2e.sub_parent` whole (it has only a draft version and no runs) → **200** (proves whole delete removes multi-version catalogs cleanly), then delete `e2e.del_v` still blocked by active version? No — whole delete ignores active version unless runs active: **whole workflow delete succeeds even when active version exists as long as no non-terminal runs** (pin that: whole delete removes all versions including active). Assert whole delete `e2e.del_v` after removing `e2e.sub_parent` → **200**, `listWorkflowCatalog` excludes it.
3. Non-terminal run guard & historical run preservation: create & publish `e2e.ap_wf` with an `approval` node (`approverPolicy: 'any'`, `permissionRequirements` etc. valid per schema — copy pattern from built-in `office.approval_pipeline` template in `routes/workflows.ts` around line 175 so approval node shape is guaranteed valid!). Start run via `POST /api/workflows/e2e.ap_wf/runs` body `{ inputs: {} }` → get `run.runId`; poll until status is non-terminal (`awaiting_approval` or `queued`/`running`) with timeout 5s. `DELETE /api/workflows/e2e.ap_wf` → **409** `workflow_runs_active` and `body.error.runIds` includes `runId`, catalog still has workflow. Cancel run via dispatcher's `cancelWorkflowRun` method (check exact method signature via grep). Also assert a completed historical run `runId` (if we cancel it, status `cancelled` which IS terminal — cancelled run remains in DB and must still be readable after workflow delete!) → `DELETE /api/workflows/e2e.ap_wf` → **200**; `GET /api/workflow-runs/:runId` via dispatcher `getWorkflowRun(runId)` still non-null with `snapshot.definition.workflowId === 'e2e.ap_wf'`; `GET /api/workflows` no longer contains `e2e.ap_wf`.
4. Tenant isolation: seed a version record directly via `dispatcher` internal stateStore? Use `dispatcher` facade `createWorkflowDraft` with options `{ tenantId: 'tenant_b', actor: 't' }` (check `dispatcher.createWorkflowDraft` options field `tenantId` — route passes `{ tenantId, actor }` — yes). Then call `DELETE` with `apiPrincipal = { platformWide: false, tenantId: 'tenant_a', clientId: 'ta' }` → **404** and version still present; with `apiPrincipal` `tenantId: 'tenant_b'` → **200**.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run build && node --test dist/tests/integration/workflow-hard-delete.test.js`
Expected: FAIL (DELETE routes return false / 400 not handled, coordinator delete methods missing → TS compile fails on facades — run `npm run build` and capture failure).

- [ ] **Step 3: Implement repository, delegates, coordinator, facades and routes**

Implement per interfaces above. Grep first for exact `cancelWorkflowRun` method name/signature and `createWorkflowDraft` facade arg order (`grep -n "cancelWorkflowRun\|createWorkflowDraft" dispatcher/core/dispatcher.ts | head`). Match existing `PolicyViolationError` usage (`import { PolicyViolationError } from '../policy.js'` or relative path already imported in `workflow-coordinator.ts` — yes it throws `PolicyViolationError` already).

- [ ] **Step 4: Run test GREEN and workflow backend regressions**

Run: `npm run build && node --test dist/tests/integration/workflow-hard-delete.test.js` plus all existing `*workflow*.test.js` files under `dist/tests/unit` and `dist/tests/integration` and `dist/tests/integration/p18-dashboard-control-plane-v2.test.js` (enumerate via `node -e` `fs.readdirSync` so no unmatched shell glob fails).
Expected: all PASS (list exact globbed workflow tests via `ls` so no missing-file glob failure; run `scripts/run-tests.mjs --file`? Just list matching existing files with shell glob for existing patterns).

- [ ] **Step 5: Add to `SECURITY_TEST_FILES` and commit**

Add `'integration/workflow-hard-delete.test.js'` to `scripts/run-tests.mjs`.

```bash
git add dispatcher/core/store/workflow-repository.ts dispatcher/core/state-store.ts dispatcher/core/workflow-coordinator.ts dispatcher/core/dispatcher.ts dispatcher/web/routes/workflows.ts tests/integration/workflow-hard-delete.test.ts scripts/run-tests.mjs
git commit -m "feat(workflows): add hard delete endpoints with active, run and subworkflow guards"
```

---

### Task 2: Coordinator Binding Preflight (Role/Subagent/Subworkflow) & Error Issue Surfacing

**Files:**
- Create: `dispatcher/core/workflow-binding-preflight.ts`
- Modify: `dispatcher/core/workflow-coordinator.ts` (`validateDefinitionWithBindings`, `validateWorkflowDefinition` `:408` add `tenantId` option, `validateWorkflowVersion` `:732`, `publishWorkflowVersion` `:788`)
- Modify: `dispatcher/web/routes/workflows.ts` (`/api/workflows/validate` `:421-438` pass `tenantId`, `wfVersionActionMatch` catch `:563` add `issues` and 422 for `workflow_agent_binding_invalid`)
- Modify: `web/src/lib/api-error.ts` (`buildApiError` read `errObj.issues` / `body.issues`)
- Test: `tests/unit/workflow-binding-preflight.test.ts` (create pure unit test), `tests/integration/workflow-binding-preflight-api.test.ts` (create integration test)
- Modify: `scripts/run-tests.mjs` (both `.js` paths in `SECURITY_TEST_FILES`)

**Interfaces:**
- Produces:
  - `collectWorkflowBindingIssues(
      definition: { nodes?: Array<Record<string, unknown>> } | null | undefined,
      deps: {
        getAgent: (id: string) => { id: string; chat_exposure?: 'assistant' | 'subagent'; effective_enabled: boolean } | undefined;
        getRole: (id: string) => { id: string; enabled: boolean; groupEnabled?: boolean } | undefined;
        hasWorkflowVersion: (workflowId: string, version?: string) => boolean;
      },
    ): Array<{ code: string; path: string; message: string }>`
    - Issue codes pinned:
      - `workflow_agent_not_found` (`path: nodes.${i}.agentId`), `workflow_agent_disabled` (same path), `workflow_agent_not_subagent` (same path — `entry.chat_exposure !== 'subagent'`, including `'assistant'`).
      - `workflow_role_not_found` (`nodes.${i}.roleId`), `workflow_role_disabled` (same path, `!(r.enabled && (r.groupEnabled ?? true))`).
      - `compete` candidates (`n.kind === 'compete'`, `cc = n.competeConfig`): each candidate `agentId` checked with path `nodes.${i}.competeConfig.candidates.${j}.agentId` and `roleId` with `...candidates.${j}.roleId`; `judgeAgentId` path `nodes.${i}.competeConfig.judgeAgentId` (must be `subagent`); `judgeRoleId` path `nodes.${i}.competeConfig.judgeRoleId`.
      - `subworkflow`: `subworkflowId` non-empty and `!deps.hasWorkflowVersion(subId, subVerOrUndefined)` → `workflow_subworkflow_not_found`, path `nodes.${i}.subworkflowId`.
  - `WorkflowCoordinator` internal private helper `validateDefinitionWithBindings(rawDef: unknown, tenantId?: string): WorkflowValidationOutcome` — runs `platform.validateDefinition(rawDef)`, merges binding issues (`ok: base.ok && bindingIssues.length === 0`, `issues: [...base.issues, ...bindingIssues]`).
  - Coordinator behavior:
    - `validateWorkflowDefinition` options adds optional `tenantId?: string` — returns `validation` merged with binding issues (`validation.ok === false` possible, still returns `{ validation, placement? }` object, does NOT throw for binding issues; if `validation.ok` false skip placement resolution and return `{ validation }` — existing code already does `if (!validation.ok || !options.resolvePlacement) return { validation }`!).
    - `validateWorkflowVersion`: uses `validateDefinitionWithBindings` — if `!validation.ok` throws `PolicyViolationError('workflow_validation_failed', ...)` with `Object.assign(err, { issues: validation.issues })` BEFORE `upsertWorkflowCatalogVersion` (state stays `'draft'`).
    - `publishWorkflowVersion`: right before `assertWorkflowTeamStagesValid` run `collectWorkflowBindingIssues` — if non-empty throw `PolicyViolationError('workflow_agent_binding_invalid', ...)` with `{ issues: bindingIssues }` attached on error.
  - Route `/api/workflows/validate`: pass `tenantId` into `dispatcher.validateWorkflowDefinition(def, { resolvePlacement: ..., tenantId })` (add `tenantId` to coordinator option type and `dispatcher.validateWorkflowDefinition` uses `Parameters` so types propagate automatically — verify dispatcher facade passes options through unchanged; it does).
  - Route `wfVersionActionMatch` catch:
    - statusCode: `workflow_not_found` → 404; `workflow_agent_binding_invalid` → **422**; else existing `409`.
    - body: `{ error: { code, message, ...(issues ? { issues } : {}) }, ...(issues ? { issues } : {}) }` where `issues = Array.isArray((err as any).issues) ? (err as any).issues : undefined` (and for `workflow_validation_failed` also extract message details — issues attached on error cover both).
  - `buildApiError` in `web/src/lib/api-error.ts`: read `errObj?.issues` or `body.issues` (arrays of strings or `{ message?: string; code?: string }`); format up to first 8 items as `` code ? `${code}: ${message}` : message ``; append to base message (`${base} — ${joined}`) so `err.message` contains `workflow_agent_not_subagent` while `err.code` remains `'workflow_agent_binding_invalid'`.

- [ ] **Step 1: Write failing pure unit test and integration test**

Pure unit test `tests/unit/workflow-binding-preflight.test.ts` (direct import from `../../dispatcher/core/workflow-binding-preflight.js` and `vm` load or import `web/src/lib/api-error.ts`? `api-error.ts` pure TS compiled to `dist/web`? No — `tsconfig.json` root compiles `dispatcher` and `tests` to `dist/`, NOT `web/` (`web` built by Vite, and `web/src/lib/api-error.ts` compiled into bundle only!). So test `api-error.ts` via `ts.transpileModule` VM loader pattern like `agent-workbench-domain.test.ts` — `api-error.ts` has zero imports so VM load works cleanly).
Tests:
- `agentId: 'general-assistant'` (`assistant` exposure in fake `getAgent`) → code `workflow_agent_not_subagent`; missing `agentId` → `workflow_agent_not_found`; `effective_enabled: false` → `workflow_agent_disabled`; `chat_exposure: 'subagent'` & enabled → no issues; custom subagent ID `my_sub` with `chat_exposure: 'subagent'` → no issues.
- `roleId` missing → `workflow_role_not_found`; role `enabled: false` or `groupEnabled: false` → `workflow_role_disabled`; valid role → pass.
- `compete` candidate `agentId: 'general-assistant'` and `judgeRoleId: 'missing/r'` → issues at exact `competeConfig` paths.
- `subworkflow` `subworkflowId: 'missing.wf'` → `workflow_subworkflow_not_found`; `hasWorkflowVersion` true → pass; `subworkflowVersion: '9.9.9'` passed to `hasWorkflowVersion` second arg (spy asserts called with `('target.wf', '9.9.9')`).
- `buildApiError` VM test: input `{ error: { code: 'workflow_agent_binding_invalid', message: 'bad binding', issues: [{ code: 'workflow_agent_not_subagent', path: 'nodes.0.agentId', message: 'assistant not allowed' }] } }` status 422 → `err.code === 'workflow_agent_binding_invalid'`, `err.message` includes `'bad binding'` and `'workflow_agent_not_subagent'` and `'assistant not allowed'`; also top-level `issues` array case.

Integration test `tests/integration/workflow-binding-preflight-api.test.ts` (reuse isolated real dispatcher harness from Task 1 — factor a tiny shared helper inside test file or copy setup):
- Draft `e2e.bind_wf` with `agent` node `agentId: 'general-assistant'` (valid per schema — `agent` node with `agentId` passes `invalid_agent_node_selector` since single selector) → `POST /api/agent...` no, `PUT /api/workflows/e2e.bind_wf/versions/0.1.0` or `POST /api/workflows/e2e.bind_wf/drafts` → **201/200 draft save succeeds** (draft unblocked).
- `POST /api/workflows/validate` body `{ definition }` → HTTP **200**, `body.validation.ok === false`, `body.validation.issues` contains `workflow_agent_not_subagent`.
- `POST .../versions/0.1.0/validate` → **409** `workflow_validation_failed` with `error.issues` (or top-level `issues`) containing `workflow_agent_not_subagent`; version state still `'draft'`.
- Change draft via PUT `0.1.0` to `agentId: 'builtin:coding/scout'` (`subagent` exposure — verify `builtin:coding/scout` enabled on isolated registry; yes) → `POST .../versions/0.1.0/validate` → **200** → `POST .../versions/0.1.0/publish` `{ allow_breaking_upgrade: false }` → **200** and `activeVersion` `'0.1.0'`.
- Defense-in-depth on `publishWorkflowVersion` for already-`validated` rows: create draft `0.2.0` with valid subagent → validate (`validated` state) → directly overwrite stored definition in DB via dispatcher's stateStore (`dispatcher` private stateStore? Access via `(dispatcher as any).stateStore.upsertWorkflowCatalogVersion({ ...rec, definition: modifiedDefWithGeneralAssistant })` — `stateStore` on Dispatcher is private in TS so cast `(dispatcher as any).stateStore` in test) → call `dispatcher.publishWorkflowVersion('e2e.bind_wf', '0.2.0', { allowBreakingUpgrade: false })` directly (coordinator facade, no HTTP) → assert rejects/throws `PolicyViolationError` with `code === 'workflow_agent_binding_invalid'` (or HTTP POST publish → 422 `workflow_agent_binding_invalid` — test HTTP POST returns 422 AND direct coordinator throws, both covered in one loop).
- `roleId` and tombstoned `builtin:` coverage: draft with `roleId: 'coding/no_such'` → validate HTTP 200 `ok: false` with `workflow_role_not_found`; tombstone an unused enabled subagent via `dispatcher.agentRegistry` (use `(dispatcher as any).agentRegistry.deleteAgent('builtin:coding/tester')` then restore after with `resetAgentOverride` in `finally`) → validate draft with `agentId: 'builtin:coding/tester'` → `workflow_agent_not_found`.

- [ ] **Step 2: Run tests RED**

Run: `npm run build` (note `api-error.ts` web test via VM compiles independently — backend `tsc` must pass; if pure test imports missing module, run `npx tsc -p tsconfig.json` then `node --test dist/tests/unit/workflow-binding-preflight.test.js dist/tests/integration/workflow-binding-preflight-api.test.js`) → both fail because module/preflight missing.

- [ ] **Step 3: Implement preflight module, coordinator wiring, route mappings and `api-error.ts`**

Keep `workflow-binding-preflight.ts` pure (no imports from coordinator — only plain types/interfaces). In coordinator build the `deps` object once in a small private method `bindingPreflightDeps(tenantId?: string)` reusing `getAgent`/`getRole`/`hasWorkflowVersion` closures. Ensure `publishWorkflowVersion` preflight runs even when `existing.state === 'validated'` before publish. Ensure `validateWorkflowDefinition` returns `validation` with merged issues before the `if (!validation.ok ...)` early return so placement isn't attempted on invalid bindings.

- [ ] **Step 4: Run tests GREEN + workflow validation regressions**

Run: `npm run build && node --test dist/tests/unit/workflow-binding-preflight.test.js dist/tests/integration/workflow-binding-preflight-api.test.js dist/tests/integration/workflow-hard-delete.test.js` plus existing workflow definition/publish tests (grep `ls dist/tests/unit/*workflow*.test.js dist/tests/integration/*workflow*.test.js` — run them all).
Expected: all PASS. Note: existing tests may publish workflows binding `agentId` of custom local Agents with `chat_exposure: 'assistant'` (P21/P39 tests) — if any existing test now fails publish preflight because it bound a local Agent whose default exposure is `assistant`, inspect the test: spec intentional rule says Workflows bind Subagents or Roles. For such tests either set `chat_exposure: 'subagent'` on the agent definition in that test (if testing workflow subagent execution) OR verify rule wasn't over-broad. Do NOT weaken preflight to bypass intentional rule; update test fixture's agent exposure where test intent is subagent workflow binding and note in ledger.

- [ ] **Step 5: Add tests to `SECURITY_TEST_FILES` and commit**

```bash
git add dispatcher/core/workflow-binding-preflight.ts dispatcher/core/workflow-coordinator.ts dispatcher/web/routes/workflows.ts web/src/lib/api-error.ts tests/unit/workflow-binding-preflight.test.ts tests/integration/workflow-binding-preflight-api.test.ts scripts/run-tests.mjs
git commit -m "feat(workflows): enforce subagent/role executor preflight at validate and publish"
```

---

### Task 3: Frontend API Client/Types Fixes, `workflow-actions` & Pure `workflow-model.ts`

**Files:**
- Modify: `web/src/lib/api.ts` (`WorkflowNodeDef` `:265-275`, `WorkflowDefinitionDoc` `:276-290`, `WorkflowRunSummary` `:371-380` add optional `snapshot?: { definition?: WorkflowDefinitionDoc; placementSnapshot?: { stageAssignments?: Record<string, unknown> } }`, workflow methods `:526-580` and `:712-745`)
- Modify: `web/src/features/workflows/workflow-actions.ts` (`WorkflowPublishApi` `:16`, `saveAndPublishWorkflowDraft` `:53-80`)
- Modify: `web/src/lib/api-error.ts` (attach `runIds`/`references` onto Error in `buildApiError`)
- Create: `web/src/features/workflows/workflow-model.ts` (pure — `import type` ONLY from `../../lib/api`)
- Test: `tests/unit/workflow-v3-model.test.ts` (create — VM loader for pure frontend modules)
- Modify: `scripts/run-tests.mjs` (`'unit/workflow-v3-model.test.js'` in `SECURITY_TEST_FILES`)

**Interfaces:**
- `api.ts` type updates:
  - `WorkflowNodeDef.kind`: `'agent' | 'worker_tool' | 'team' | 'compete' | 'quality_gate' | 'approval' | 'artifact' | 'subworkflow' | 'condition'`; add optional fields: `description?`, `failurePolicy?: string`, `requiredPermissionTier?: string`, `inputMappings?: Record<string, string>`, `outputFields?: string[]`, `agentRequirements?: Record<string, unknown>`, `maxTurns?: number`, `mcpTools?: Array<{ server: string; allow: string[] }>`, `acceptDegradedFulfillment?: boolean`, `toolArgs?: Record<string, unknown>`, `runtimeDependencies?: Record<string, unknown>`, `competeConfig?: Record<string, unknown>`, `blackboardWriteNamespaces?: string[]`, `conditionExpression?: string`, `qualityGateValidatorIds?: string[]`, `qualityGatePolicy?: Record<string, unknown>`, `artifactName?: string`, `subworkflowId?: string`, `subworkflowVersion?: string`, `approvedSubworkflow?: boolean` (and type `teamConfig?: { teamId: string; modeOverride?: string; targetNode?: string }`).
  - `WorkflowDefinitionDoc`: make `owner`, `description`, `tags`, `maxParallel`, `failurePolicy`, `inputSchema`, `outputSchema`, `permissionRequirements`, `compatibility`, `placement` present-or-optional cleanly WITHOUT breaking existing `domain-normalizers.ts` `buildNewWorkflowDefinition` — extend optional fields (`owner?: string` already optional; add `outputSchema?: { fields?: Record<string, { type?: string; required?: boolean; description?: string }> }`, `permissionRequirements?: { maxTier?: string; allowedTools?: string[]; requireHumanApprovalForWrites?: boolean }`, `compatibility?: { minKdkVersion?: string; [k: string]: unknown }`, `placement?: { scope?: string; strategy?: string; roleReadinessPolicy?: string; allowedNodes?: string[]; [k: string]: unknown }`, `runtimeDependencies?: Record<string, unknown>`; `edges?: Array<{ from: string; to: string; condition?: string }>`). Note `inputSchema` `fields` type remove `default` if present? Existing `domain-normalizers.ts` `buildNewWorkflowDefinition` uses only `{ type: 'string', required: true }` — widening type with optional keys never breaks callers: keep `inputSchema?: { fields?: Record<string, { type?: string; required?: boolean; description?: string }> }` (compatible with existing).
  - `getWorkflowVersions` return item type `{ version?: string; state?: string; active?: boolean; definition?: WorkflowDefinitionDoc }` (backend returns full `PersistedWorkflowVersionRecord` per item — also `active` flag). Also add top-level `events?: Array<{ id: number; action: string; version: string; fromState?: string | null; toState?: string; actor?: string; reason?: string | null; recordedAt?: string }>` to `getWorkflowVersions` response type!
  - `getWorkflowVersion` response type add `state?: string` inside `version` object.
  - `WorkflowRunSummary`: `stages?: Record<string, { nodeId?: string; status: string; kind?: string; taskRunId?: string | null; summary?: string | null; assignedNodeId?: string | null; errorMessage?: string | null }>` — widen existing `WorkflowStageRecord` or add optional fields to `WorkflowStageRecord` (check `WorkflowStageRecord` definition via grep and extend it, don't replace `stages` with incompatible type so `WorkflowStepperCard` still compiles). Also optional `snapshot?: { definition?: WorkflowDefinitionDoc; pinnedVersion?: string; placementSnapshot?: { stageAssignments?: Record<string, { nodeId?: string; workerRef?: string; [k: string]: unknown }> } }`, `inputs?: Record<string, unknown>`, `createdAt?: string`, `updatedAt?: string`, `errorMessage?: string | null`, `outputs?: Record<string, unknown> | null`.
- `api.ts` method changes/additions (all use existing `apiJson` pattern):
  - `validateWorkflowDefinition(definition: WorkflowDefinitionDoc, resolvePlacement = false)` → body `{ definition, resolve_placement: resolvePlacement }` (and URL `?resolve_placement=true` when true — backend reads either).
  - `publishWorkflowVersion(workflowId: string, version: string, allowBreakingUpgrade = false)` → body `{ allow_breaking_upgrade: allowBreakingUpgrade }`.
  - `importWorkflowBundle(bundle: unknown, optionsOrConfirm?: boolean | { install_tools?: boolean; conflict_policy?: 'fail' | 'rename_id' | 'bump_version' | 'skip'; override_workflow_id?: string; dry_run?: boolean })` → `body: buildBundleImportBody(bundle, optionsOrConfirm)` (import pure helper from `./...` — path from `web/src/lib/api.ts` to `workflow-model.ts` is `../features/workflows/workflow-model` — check no circular import: `workflow-model.ts` imports only `import type` from `../../lib/api` so runtime cycle does NOT exist! Verify with `npx vite build`).
  - `syncWorkflowTools(workflowId: string, options?: { version?: string; dry_run?: boolean; overwrite?: boolean })` → POST body `{ ...(options ?? {}) }` (existing call `syncWorkflowTools(id)` still works with `{}`).
  - `getWorkflowRuns(limit = 25, status?: string, workflowId?: string)` → URL `/api/workflow-runs?limit=${limit}${status && status !== 'all' ? '&status=' + encodeURIComponent(status) : ''}${workflowId ? '&workflow_id=' + encodeURIComponent(workflowId) : ''}` (backend route `:617` reads `workflow_id` and `status` query params — verified in explore report).
  - `approveWorkflowStage` `options` add `decisions?: Record<string, unknown>` and include `...(options?.decisions ? { decisions: options.decisions } : {})` in body (also preserve `redo_stages` and `input_overrides`).
  - New methods:
    - `getWorkflowTemplates: () => apiJson<{ templates?: Array<{ id?: string; title?: string; name?: string; description?: string; version?: string; definition?: WorkflowDefinitionDoc }> }>('/api/workflows/templates')`
    - `getWorkflowEvents: (runId: string, limit = 100) => apiJson<{ events?: Array<{ id?: number; eventType?: string; ts?: string; payload?: Record<string, unknown> }> }>(\`/api/workflow-runs/\${encodeURIComponent(runId)}/events?limit=\${limit}\`)` (event fields verified `eventType`, `ts`, `payload`).
    - `getWorkflowApprovalContext: (runId: string, stageId: string) => apiJson<{ approval?: Record<string, unknown> }>(\`/api/workflow-runs/\${encodeURIComponent(runId)}/stages/\${encodeURIComponent(stageId)}/approval-context\`)`
    - `resumeWorkflowRun: (runId: string) => apiJson<{ run: WorkflowRunSummary }>(\`/api/workflow-runs/\${encodeURIComponent(runId)}/resume\`, { method: 'POST', body: '{}' })`
    - `cancelWorkflowRun: (runId: string) => apiJson<{ run: WorkflowRunSummary }>(\`/api/workflow-runs/\${encodeURIComponent(runId)}/cancel\`, { method: 'POST', body: '{}' })`
    - `getWorkflowRunCollaboration: (runId: string) => apiJson<{ blackboard?: unknown; competitions?: unknown; delegations?: unknown }>(\`/api/workflow-runs/\${encodeURIComponent(runId)}/collaboration\`)`
    - `getWorkflowArtifactLineage: (artifactId: string) => apiJson<{ lineage?: unknown }>(\`/api/workflow-artifacts/\${encodeURIComponent(artifactId)}/lineage\`)`
    - `pullWorkflowTool: (body: Record<string, unknown>) => apiJson<Record<string, unknown>>('/api/workflows/tools/pull', { method: 'POST', body: JSON.stringify(body) })`
    - `deprecateWorkflowVersion: (id: string, ver: string, reason: string) => POST .../deprecate` body `{ reason }`
    - `archiveWorkflowVersion: (id: string, ver: string) => POST .../archive` body `{}`
    - `rollbackWorkflowVersion: (id: string, version: string, reason: string) => POST /api/workflows/:id/rollback` body `{ version, reason }` (verified route `:470`).
    - `deleteWorkflowVersion: (id: string, ver: string) => DELETE /api/workflows/:id/versions/:ver`
    - `deleteWorkflow: (id: string) => DELETE /api/workflows/:id`
  - Also in `web/src/lib/api-error.ts`: extend `buildApiError` to attach `runIds?: string[]` and `references?: string[]` onto Error instance from `errObj?.runIds ?? body.runIds` and `errObj?.references ?? body.references` (in addition to `code`/`references` it already attaches from Task 2 — Task 2 already updates issues; keep compatible).

- `workflow-actions.ts`:
  - `WorkflowPublishApi.publishWorkflowVersion: (workflowId: string, version: string, allowBreakingUpgrade?: boolean) => Promise<unknown>` (optional 3rd param keeps fake API objects with 2-arg functions type-compatible).
  - `saveAndPublishWorkflowDraft(api, workflowId, version, doc, publish = true, allowBreakingUpgrade = false)` — pass `allowBreakingUpgrade` into both `api.publishWorkflowVersion(workflowId, version, allowBreakingUpgrade)` calls (line 67 and line 80).

- `workflow-model.ts` pure exports (all `WorkflowDefinitionDoc` mutators return NEW `WorkflowDefinitionDoc` without mutating input; zero runtime imports):
  - `WORKFLOW_STAGE_KINDS = ['agent', 'worker_tool', 'compete', 'team', 'condition', 'quality_gate', 'approval', 'artifact', 'subworkflow'] as const` and `export type WorkflowStageKind = (typeof WORKFLOW_STAGE_KINDS)[number]`.
  - `WORKFLOW_FIELD_TYPES = ['string', 'number', 'boolean', 'object', 'array', 'artifact_ref'] as const`.
  - `bumpPatchSemver(version: string): string` — match `/^(\d+)\.(\d+)\.(\d+)(.*)$/` → patch+1 keeping suffix `''` (drop prerelease suffix on bump); non-match → `'0.1.0'`.
  - `nextDraftVersionFor(versions: Array<{ version?: string; state?: string }>, baseVersion: string): string` — candidate = `bumpPatchSemver(baseVersion)` (or `bumpPatchSemver` of highest existing semver if base empty — simple: start from `bumpPatchSemver(baseVersion)` and while candidate in existing version set loop `bumpPatchSemver(candidate)`; guard max 1000 loops).
  - `makeEmptyWorkflowDoc(workflowId = 'custom.pipeline_demo', version = '0.1.0'): WorkflowDefinitionDoc` — clone structure of built-in `ops.workspace_check` template (`inputSchema: { fields: { target: { type: 'string', required: false } } }`, `permissionRequirements: { maxTier: 'execute', allowedTools: ['shell_exec', 'fs_read'] }`, `compatibility: { minKdkVersion: '0.11.0' }`, `placement: { scope: 'fleet_portable', strategy: 'per_stage' }`, single `worker_tool` node `inspect_workspace` `shell_exec` `{ command: 'pwd' }`, `edges: []`).
  - `createDefaultStage(kind: WorkflowStageKind, existingIds: string[], defaultRoleId = 'general/researcher'): WorkflowNodeDef` — unique id (`stage_${kind}` then `stage_${kind}_2`, etc. not in `existingIds`); common `dependsOn: []`, `description: ''`, `timeoutSeconds: 300`; kind fields:
    - `agent`: `roleId: defaultRoleId`, `taskPrompt: '请完成指定任务。'`
    - `worker_tool`: `toolName: 'fs_read'`, `toolArgs: {}` (or `shell_exec` `{ command: 'pwd' }` — use `shell_exec`/`pwd` so no arg required; `toolArgs: { command: 'pwd' }`)
    - `team`: `teamConfig: { teamId: '' }`, `taskPrompt: '请完成团队任务。'`
    - `compete`: `competeConfig: { candidates: [{ id: 'c1', roleId: defaultRoleId }, { id: 'c2', roleId: defaultRoleId }], selectionStrategy: 'first_verified' }`
    - `condition`: `conditionExpression: 'true'`
    - `quality_gate`: `qualityGateValidatorIds: []`, `qualityGatePolicy: {}`
    - `approval`: `approverPolicy: 'any'`
    - `artifact`: `artifactName: 'output.md'`
    - `subworkflow`: `subworkflowId: 'custom.sub'`, `approvedSubworkflow: false`
  - `renameWorkflowStage(def: WorkflowDefinitionDoc, oldId: string, newId: string): WorkflowDefinitionDoc` — trim `newId`; if empty or `newId === oldId` return def; if another node has `newId` return def unchanged; update node `id`, other nodes' `dependsOn`, `edges` `from`/`to` (guard `Array.isArray(def.edges)`), and replace token occurrences of `oldId` in `taskPrompt` strings and `inputMappings` values via regex `new RegExp('(?<![A-Za-z0-9_-])' + oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z0-9_-])', 'g')` — pin exact lookaround logic.
  - `setStageDependsOn(def: WorkflowDefinitionDoc, stageId: string, dependsOn: string[]): WorkflowDefinitionDoc` — dedupe & filter `dependsOn` to existing node IDs `!== stageId`; update target node `dependsOn`; update `edges`: start from `Array.isArray(def.edges) ? def.edges : def.nodes.flatMap(n => (n.dependsOn ?? []).map(d => ({ from: d, to: n.id })))` (use pre-update node `dependsOn` snapshot for edges derivation!), drop unconditional edges into `stageId`, keep conditional edges, add `{ from: d, to: stageId }` for any `d` not already connected to `stageId` by an edge.
  - `updateStageKind(def: WorkflowDefinitionDoc, stageId: string, kind: WorkflowStageKind): WorkflowDefinitionDoc` — preserve common keys `id, description, dependsOn, timeoutSeconds, failurePolicy, requiredPermissionTier, inputMappings, outputFields, runtimeDependencies, taskPrompt` merged over `createDefaultStage(kind, ids)` defaults with `kind` set to new kind (strip old kind-specific keys like stale `agentId`/`toolName`).
  - `moveStage(def: WorkflowDefinitionDoc, index: number, delta: number): WorkflowDefinitionDoc` — swap position if target index within bounds; return def unchanged otherwise (returns def reference on no-op is fine — pin tests check array order when moved).
  - `duplicateStage(def: WorkflowDefinitionDoc, stageId: string): WorkflowDefinitionDoc` — clone found node (`JSON.parse(JSON.stringify(n))`), give unique id `${stageId}_copy` (`_copy2` etc. while collision), insert immediately after original index; other nodes unchanged. If not found return def.
  - `deleteStage(def: WorkflowDefinitionDoc, stageId: string): WorkflowDefinitionDoc` — remove node, strip `stageId` from every `dependsOn`, filter `edges` removing `from === stageId || to === stageId`.
  - `buildRunInputsFromForm(values: Record<string, unknown>, fields?: Record<string, { type?: string; required?: boolean }>): { ok: boolean; inputs: Record<string, unknown>; error?: string }` — iterate `Object.keys(fields ?? {})` (plus explicit non-empty values): required missing → `{ ok: false, inputs: {}, error: ... }`; `number` → if `''`/undefined omit (or required error) else `Number(v)` (if `Number.isNaN` return `{ ok: false, error }`); `boolean` → `Boolean(v === true || v === 'true')`; `object`/`array` → if string non-empty `JSON.parse` inside try/catch (on error `{ ok: false, error }`), if already object pass through; else string `String(v ?? '')` for present values. Omit optional keys whose value is `''` or `undefined`.
  - `parseJsonText<T = unknown>(text: string): { ok: true; value: T | undefined } | { ok: false; error: string }` — `text.trim() === ''` → `{ ok: true, value: undefined }`; else `JSON.parse` try/catch returning `{ ok: false, error: message }`.
  - `buildWorkflowExecutorOptions(agents: AgentSummary[], roleGroups: RoleGroupSummary[]): { subagents: Array<{ value: string; label: string }>; roles: Array<{ value: string; label: string }> }` — `subagents` only `a.chat_exposure === 'subagent'`, sorted by `id`, `{ value: a.id, label: ... }`; `roles` canonical IDs from groups (`r.id.includes('/') ? r.id : `${g.id}/${r.name}``), sorted, deduped by value.
  - `getNodeExecutorSelection(node: WorkflowNodeDef): { mode: 'subagent' | 'role' | 'requirements'; value: string }` and `applyNodeExecutorSelection(node: WorkflowNodeDef, mode: 'subagent' | 'role' | 'requirements', value: string): WorkflowNodeDef` — exact mutually-exclusive selector keys (`agentId` XOR `roleId`, `agentRequirements` removed on subagent/role).
  - `resolveDraftSaveMode(versions: Array<{ version?: string; state?: string }>, version: string): { action: 'update' | 'create' | 'validated_only' | 'blocked' }` — rules: no existing → `'create'`; `state === 'draft'` → `'update'`; `state === 'validated'` → `'validated_only'` (backend PUT rejects non-draft); else `'blocked'`.
  - `buildBundleImportBody(bundle: unknown, optionsOrConfirm?: boolean | { install_tools?: boolean; conflict_policy?: 'fail' | 'rename_id' | 'bump_version' | 'skip'; override_workflow_id?: string; dry_run?: boolean }): Record<string, unknown>` — `install_tools`: if boolean arg → that boolean (default `false` when omitted to preserve old default? Spec says UI checkbox default checked sends `true` explicitly; for bare `importWorkflowBundle(bundle)` with no 2nd arg default `install_tools: true` per backend default — pin `install_tools` default `true` when omitted and explicit boolean respected when passed). Include `conflict_policy`, `override_workflow_id` (trimmed non-empty), `dry_run` (boolean) when provided in object; NEVER include `confirm_install_tools`.
  - `extractStageStatusMap(stages?: Record<string, { nodeId?: string; status?: string } | undefined>): Record<string, string>` — map `st?.nodeId || key` → `st?.status || 'pending'`.
  - `workflowDefinitionFromVersionRes(res: unknown): WorkflowDefinitionDoc | null` — unwrap `res.version.definition` if present else `res.definition` if object else null (pure — also place in `workflow-actions.ts` or here and use in Studio/workbench).

- [ ] **Step 1: Write failing VM unit tests**

Create `tests/unit/workflow-v3-model.test.ts` using `loadPureTsModule` (from `dashboard-v3-agent-lifecycle.test.ts`) for:
- `web/src/features/workflows/workflow-model.ts` — test every helper above:
  - `nextDraftVersionFor([{version:'1.0.1'},{version:'1.0.2'}], '1.0.1')` → `'1.0.3'`; `bumpPatchSemver('1.2.3-beta')` → `'1.2.4'`.
  - `makeEmptyWorkflowDoc('custom.x','0.1.0')` has all required `WorkflowDefinitionDoc` keys and `nodes.length >= 1`.
  - `createDefaultStage('compete', [])` `competeConfig.selectionStrategy === 'first_verified'` and 2 unique candidate IDs; `createDefaultStage('agent', [])` has `roleId` and NO `agentId`.
  - `renameWorkflowStage` with nodes `s1` (`id: 'a1'`) and `a10`: renaming `'a1'` → `'b1'` updates `a10.dependsOn` from `['a1']` to `['b1']` and `edges`, rewrites `inputMappings: { x: 'a1.out' }` → `'b1.out'`, and does NOT corrupt sibling `'a10'` in string `'see a10'` (verifies lookaround boundary not plain split/join!). Rename collision to `'a10'` returns unchanged def. Input object NOT mutated.
  - `setStageDependsOn` adds unconditional edges, preserves conditional edge `{ from: 'a', to: 't', condition: 'x' }` when `a` still in dependsOn (no duplicate edge for `a`), drops removed dep edge.
  - `updateStageKind` from `agent` to `worker_tool` drops `roleId`/`agentId` and sets `toolName`, preserves `id` and `taskPrompt`.
  - `moveStage`, `duplicateStage` (new id unique and inserted after original), `deleteStage` (cleans dependsOn & edges) behave.
  - `buildRunInputsFromForm({ topic: 'hi', n: '3', b: true, obj: '{"a":1}' }, { topic:{type:'string',required:true}, n:{type:'number'}, b:{type:'boolean'}, obj:{type:'object'} })` → `ok: true`, `inputs.n === 3`, `obj.a === 1`; invalid JSON `obj: '{'` → `ok: false` with `error`; missing required `topic` → `ok: false`.
  - `parseJsonText('')` → `{ ok: true, value: undefined }`; `parseJsonText('{')` → `ok: false`.
  - `buildWorkflowExecutorOptions` with `[general-assistant (assistant), custom_a (assistant, local_registry), builtin:coding/scout (subagent), custom_sub (subagent)]` → `subagents` values ONLY `['builtin:coding/scout', 'custom_sub']` (no `assistant` entries), `roles` canonical IDs.
  - `applyNodeExecutorSelection` switching `role` → `subagent` leaves `roleId === undefined` (key absent) and `agentId === value`; switching back to `role` removes `agentId` key. `getNodeExecutorSelection` on `{ agentId: 'general-assistant' }` returns `mode: 'subagent'` preserving legacy value.
  - `resolveDraftSaveMode` returns `'create'` for new version, `'update'` for `draft`, `'validated_only'` for `validated`, `'blocked'` for `published`.
  - `buildBundleImportBody(bundle, true)` has `install_tools === true` and `'confirm_install_tools' in body === false`; `buildBundleImportBody(bundle, { install_tools: false, conflict_policy: 'bump_version', override_workflow_id: 'x.y' })` has `install_tools: false`, `conflict_policy: 'bump_version'`, `override_workflow_id: 'x.y'`.
  - `extractStageStatusMap({ a: { nodeId: 's1', status: 'succeeded' }, b: { status: 'running' } })` → `{ s1: 'succeeded', b: 'running' }`.
- `web/src/features/workflows/workflow-actions.ts` — it imports ONLY `import type` from `../../lib/api` (verify — yes line 1 `import type`), so VM-loadable directly! Test with fake `api` spy (`getWorkflowVersions` returning `{ versions: [] }`, `createWorkflowDraft`, `validateWorkflowVersion` returning `{ validation: { ok: true, issues: [] } }`, `publishWorkflowVersion` recording 3rd arg): `saveAndPublishWorkflowDraft(fakeApi, 'a.b', '0.1.0', doc, true, false)` calls publish with `false`; with 6th arg `true` calls publish with `true`.
- `web/src/lib/api-error.ts` — `buildApiError` with `error: { code: 'workflow_runs_active', message: 'busy', runIds: ['r1'] }` status 409 → `err.runIds` deepEqual `['r1']` (and existing issue extraction tests still pass — also run `agent-workbench-domain.test.js`).

- [ ] **Step 2: Run RED**

Run: `npm run build` (or `npx tsc -p tsconfig.json` if type errors on missing module) then `node --test dist/tests/unit/workflow-v3-model.test.js dist/tests/unit/agent-workbench-domain.test.js` → new file fails (module missing / fields mismatch / hardcoded `true`).

- [ ] **Step 3: Implement `api.ts` types/methods, `workflow-actions.ts` and `workflow-model.ts`**

Implement per exact Interfaces above. Verify `WorkflowStageRecord` extension doesn't break `InlineCards.tsx` (`npm run typecheck:web`). Note `api.ts` imports `buildBundleImportBody` — use explicit relative path `../features/workflows/workflow-model` (check tsconfig/web bundler moduleResolution extensionless imports in `web/src/lib/api.ts` — `api.ts` currently imports `./api-error` extensionless — match `./` style: `import { buildBundleImportBody } from '../features/workflows/workflow-model';`).

- [ ] **Step 4: Run tests and web typecheck GREEN**

Run: `npm run typecheck:web && npm run build && node --test dist/tests/unit/workflow-v3-model.test.js dist/tests/unit/agent-workbench-domain.test.js $(ls dist/tests/unit/*workflow*.test.js dist/tests/integration/*workflow*.test.js 2>/dev/null | tr '\n' ' ')` (filter existing workflow suites; also include `p21` bundle suites if not matching `workflow` name: grep `confirm_install_tools` in `tests/` earlier found 0 direct matches — run `grep -rn "importWorkflowBundle\|saveAndPublishWorkflowDraft" tests/` to include those suites explicitly).
Expected: all PASS.

- [ ] **Step 5: Add `unit/workflow-v3-model.test.js` to `SECURITY_TEST_FILES` and commit**

```bash
git add web/src/lib/api.ts web/src/lib/api-error.ts web/src/features/workflows/workflow-actions.ts web/src/features/workflows/workflow-model.ts tests/unit/workflow-v3-model.test.ts scripts/run-tests.mjs
git commit -m "feat(workflows): extend v3 workflow API client and pure workflow model helpers"
```

---

### Task 4: `WorkflowDag` & Full-Feature `WorkflowStudio.tsx`

**Files:**
- Create: `web/src/features/workflows/WorkflowDag.tsx` (move `computeDagLayout` + SVG rendering logic from current `WorkflowsWorkbench.tsx` `:39-180` — read full existing SVG block before editing)
- Create: `web/src/features/workflows/WorkflowStudio.tsx`
- Test: `tests/unit/workflow-v3-model.test.ts` (append pure tests for `studioDraftToJson` / `parseStudioJson` pure helpers placed in `workflow-model.ts` so they're VM-testable without JSX)
- Modify: `web/src/styles/shell.css` (`.studio-meta-grid`, `.schema-field-row`, `.kind-btn-bar` small rules reusing existing tokens)

**Interfaces:**
- `WorkflowDag(props: { nodes: WorkflowNodeDef[]; edges?: Array<{ from: string; to: string; condition?: string }>; statusById?: Record<string, string>; selectedNodeId?: string | null; onSelectNode?: (id: string) => void; compact?: boolean })`:
  - Reuse exact `computeDagLayout` from current file (supports `condition` kind in `KIND_COLORS` too — add `condition` color entry).
  - Edge lines derived from `edges` when non-empty else from `n.dependsOn`; edges with `condition` non-empty rendered dashed amber (`strokeDasharray: '5 4'`, stroke `'#d97706'`).
  - Node fill/stroke uses status colors when `statusById` provided and status present (`succeeded` green, `failed`/`timed_out` red, `running` accent blue, `awaiting_approval` orange, else kind colors); kind badge label shown; `selectedNodeId === n.id` gets thicker stroke (3px); `onSelectNode` onClick handler on `<g>` with `style={{ cursor: onSelectNode ? 'pointer' : 'default' }}`; width from layout (`Math.max(...)` — export layout size from `computeDagLayout` or compute as current SVG code does — copy exact width/height calculation from current `WorkflowsWorkbench.tsx` SVG block).
- Pure helpers appended to `workflow-model.ts` (tested via VM in `workflow-v3-model.test.ts`):
  - `studioJsonParse(text: string): { ok: true; doc: WorkflowDefinitionDoc } | { ok: false; error: string }` — `parseJsonText` then validate `value` is object and `Array.isArray(value.nodes)` → normalize minimally via `{ ...makeEmptyWorkflowDoc(), ...value, inputSchema: { fields: {}, ...(value.inputSchema ?? {}) } }` so Visual mode never crashes on missing `inputSchema`/`tags`/`dependsOn` (normalize each node `{ dependsOn: [], ...n }`) while preserving all fields.
  - `studioJsonSerialize(doc: WorkflowDefinitionDoc): string` — `JSON.stringify(doc, null, 2)`.
  - `uniqueStageIds(doc: WorkflowDefinitionDoc): string[]` — simple ids list (convenience if needed; optional skip if YAGNI).
- `WorkflowStudio.tsx` props (controlled by parent `WorkflowsWorkbench` shell — parent owns open/close and refresh callbacks so Studio can be opened from Catalog tab, Templates tab, or +New Draft):
  ```ts
  export interface WorkflowStudioProps {
    zh: boolean;
    initialVersion: string;
    initialDoc: WorkflowDefinitionDoc;
    initialVersions: Array<{ version?: string; state?: string; active?: boolean }>;
    openMode: 'edit_draft' | 'new_draft'; // edit_draft for existing draft; new_draft otherwise (used for initial notice/save hint only; actual save decides via resolveDraftSaveMode on fresh version list)
    agents: AgentSummary[];
    roleGroups: RoleGroupSummary[];
    teams?: TeamSummary[];
    onClose: () => void;
    onSaved: (saved: { workflowId: string; version: string; published: boolean }) => void; // parent refreshes catalog & can update open Studio context
  }
  ```
  - Render INLINE full-frame view (same pattern as current Studio in `WorkflowsWorkbench.tsx:388-405`): `<div class="workbench-frame" style={{ maxInlineSize: '1400px' }}>` containing header bar with `← 返回` button (`class="pill-btn"` calling `onClose` with dirty-confirm guard), title `可视化工作流 Studio` and mode chip. Do NOT wrap Studio in `.kdk-modal-backdrop`.
  - Internal state:
    - `wfId` (`useState(initialDoc.workflowId)`), `ver` (`useState(initialVersion)`), `doc` (`useState(() => JSON.parse(JSON.stringify(initialDoc)) as WorkflowDefinitionDoc)` clone so prop mutations never leak), `versions` (`initialVersions`), `viewMode: 'visual' | 'json'` (`'visual'`), `jsonText` (`studioJsonSerialize(initialDoc)`), `jsonError: string | null`, `selectedStageId` (first node id or null), `allowBreaking` (`false`), `busy` (`false`), `notice` (`{ tone: 'ok'|'err'|'accent', text: string } | null`), `validation` (`{ ok: boolean; issues: Array<{ path?: string; message: string; code?: string }> } | null`), `showRawValidation` (`boolean`), `expandedSections` (or native `<details open>` for metadata/schema — native `<details>` needs no state).
  - **Header bar**:
    - Editable `workflowId` (`input.field-input mono` — value `wfId`, `onInput` updates `wfId` and `dirty` — on save if `doc.workflowId` differs from initial `workflowId` version list check uses fresh `api.getWorkflowVersions(doc.workflowId)` which 404s if new workflow ID has zero versions! **Pin important**: `GET /api/workflows/:id/versions` returns **404 if zero versions** (`routes/workflows.ts` `:521`) — so Studio Save Draft must catch `getWorkflowVersions` 404 and treat as `[]` (helper `safeListVersions(api, id)` catches error and returns `[]` ONLY on 404/not found, rethrows other errors? Distinguish via `err.status === 404` which our `buildApiError` sets — yes `err.status` set in `api-error.ts`! Catch `if ((e as any)?.status === 404) return []` else fallback try/catch returning `[]` on message `not found` — clean). Similarly `createWorkflowDraft` works for brand-new `workflowId` (`POST /api/workflows/:id/drafts` creates catalog for new ID — verified existing New Workflow flow uses it!).
    - Editable `version` input (`field-input mono` width ~110px) with hint when `resolveDraftSaveMode` says `'blocked'`/`'validated_only'` + inline button `自动分配新版本号` setting `ver` to `nextDraftVersionFor(versions, ver)` and input `value={ver}` with `onInput` updating `ver`.
    - Buttons: `Visual 视图` / `JSON 源码` toggle (`mode-tab` buttons): switching Visual→JSON sets `jsonText = studioJsonSerialize(doc)` and `jsonError = null`; switching JSON→Visual runs `studioJsonParse(jsonText)` — if `!ok` set `jsonError` and STAY in JSON mode (never lose text); if ok set `doc = parsed.doc`, update `versions` untouched, `viewMode = 'visual'`.
    - Action buttons right: `校验` (runs `api.validateWorkflowDefinition(currentDocFromMode(), true)` — helper `currentDoc()` returns `viewMode === 'json' ? (parsed ok ? parsed.doc : null) : doc` so validating in JSON mode validates parsed JSON or shows JSON syntax error without switching view), `保存草稿` (`handleSave(false)`), `保存并发布` (`handleSave(true)`), `关闭` (`onClose` — if dirty maybe `window.confirm` optional — simple close with `window.confirm` only if dirty flag set to true by edits and saved=false; pin: track `dirty` state and confirm on close so accidental edits aren't lost!).
  - **`JsonTextField` component** (export from `WorkflowStudio.tsx` or define inside file and export for reuse by RunDetailModal approvals! **Export `JsonTextField` from `WorkflowStudio.tsx`** OR put in small shared file `web/src/features/workflows/JsonTextField.tsx` so `WorkflowRunDetailModal.tsx` can import it cleanly without circular import — **create `web/src/features/workflows/JsonTextField.tsx` shared file** and list it in Task 4 Files):
    - Props `{ value: string; onChange: (text: string) => void; rows?: number; placeholder?: string; label?: string; onValidJson?: (v: unknown) => void }` — controlled TEXT buffer (parent keeps `text` string per JSON field! Simplest: parent stores raw text strings for each JSON field in a record `jsonTexts: Record<string, string>` keyed by `${stageId}:toolArgs` etc., synced when selected stage or node changes via `useEffect` initializing from selected stage fields!). Let's simplify: in Studio maintain `jsonFields` state `Record<string, string>` built from stage fields when selection/doc changes? If effect depends on whole `doc` it would overwrite typing on unrelated updates — key ONLY on `selectedStageId` + external reset counter! Pin pattern:
      - `StageInspector` inner component keyed by `selectedStageId` (`<StageInspector key={selectedNode.id} ... />` — React/Preact remounts `StageInspector` when stage ID changes!). Inside `StageInspector`, `useState(() => JSON.stringify(n.toolArgs ?? {}, null, 2))` for each JSON textarea — local text state lives for lifetime of selected stage, updates to parent `doc` ONLY when `parseJsonText` returns ok (and for `toolArgs` etc. `value === undefined` → delete/omit field or set `{}` per field). Switching stage remounts with new stage's JSON text automatically, and typing invalid intermediate text never resets local buffer. **Pin `<StageInspector key={selectedNode.id}>` pattern and export reusable `JsonField` subcomponent from `JsonTextField.tsx`**:
        `JsonField(props: { label: string; value: string; onTextChange: (text: string) => void; onParsed?: (v: unknown | undefined) => void; rows?: number; placeholder?: string })` — pure controlled TEXT `value` + `onTextChange(text)` from parent `StageInspector` state, calls `onParsed` when `parseJsonText(text)` ok, shows red error text when `!parsed.ok`. No internal text state at all — parent `StageInspector` holds each JSON field's text in `useState` initialized once on mount (`key={selectedNode.id}` handles reset!). Cleanest controlled text approach, zero effect loops. Test `JsonField` logic via `parseJsonText` pure tests (already covered).
  - **Visual mode layout**:
    - Collapsible `<details open>` **基本与权限配置** (`field-group` inputs): `name`, `owner`, `description`, `tags` (CSV), `maxParallel` (number 1–16), `failurePolicy` select (`stop`, `continue`, `fallback`), `permissionRequirements.maxTier` select (`read`, `write`, `execute`, `deploy`, `admin`), `permissionRequirements.allowedTools` CSV, `permissionRequirements.requireHumanApprovalForWrites` checkbox, `placement.scope` select (`fleet_portable`, `pool_restricted`, `node_restricted`), `placement.strategy` select (`per_stage`, `single_node`, `multi_node`), `placement.roleReadinessPolicy` select (`auto`, `required`, `off`), `compatibility.minKdkVersion` text input.
    - Collapsible `<details>` **输入与输出 Schema**: two blocks (`inputSchema` and `outputSchema`), each rendering rows from `Object.entries(doc.inputSchema?.fields ?? {})`: field name input (renames key in `fields` record immutably — helper `renameSchemaField(fields, oldKey, newKey)` in `workflow-model.ts`? Add small inline rename function or add pure `upsertSchemaField`/`renameSchemaField` to `workflow-model.ts` and unit test — add `renameSchemaField(fields: Record<string, { type?: string; required?: boolean; description?: string }>, oldName: string, newName: string)` pure to `workflow-model.ts` with test), type `<select>` from `WORKFLOW_FIELD_TYPES`, required checkbox, description input (optional small), delete button; `+ 添加字段` button appending unique `field_<n>` default `{ type: 'string', required: false }`.
    - Main two-column Studio body (`wb-split` style or CSS grid 320px sidebar + main):
      - Left column: `DAG 预览` `<WorkflowDag nodes={doc.nodes} edges={doc.edges} selectedNodeId={selectedNodeId} onSelectNode={(id) => setSelectedStageId(id)} />` + stage list (`<div class="field-stack">` rows per stage `n.id` + kind chip + buttons `↑` `↓` `复制` `删除` + click row selects stage) + Add-stage bar with all 9 kinds buttons (`WORKFLOW_STAGE_KINDS.map` → label `+ agent`, `+ worker_tool`, etc.) calling `doc = appendStage(doc, kind)` where `appendStage` pure in `workflow-model.ts` (add & unit test: `{ ...def, nodes: [...def.nodes, createDefaultStage(kind, def.nodes.map(n=>n.id), defaultRoleId)] }`).
      - Right column: `<StageInspector key={selectedNode.id} node={selectedNode} allNodes={doc.nodes} inputFields={Object.keys(doc.inputSchema?.fields ?? {})} executorOptions={buildWorkflowExecutorOptions(agents, roleGroups)} zh={zh} onChange={(updater) => setDoc(prev => updateStageById(prev, selectedNode.id, updater))} onRenameStage={(newId) => { setDoc(prev => renameWorkflowStage(prev, selectedNode.id, newId)); setSelectedStageId(newId); }} />` where `updateStageById` small local function maps `nodes` array replacing target node with `updater(n)`.
      - `StageInspector` fields:
        - Common: `id` text input (applies rename on blur OR via `重命名` button to avoid remounting mid-keystroke! **Pin**: `id` input local text state `idDraft` + `应用 ID` button or `onBlur` commits rename via `onRenameStage(idDraft)` — never rename on every keystroke because `key={selectedNode.id}` remounts input after first character! Important UX detail — call out explicitly!), kind `<select>` from `WORKFLOW_STAGE_KINDS` (`onChange` `updateStageKind`), `description`, `timeoutSeconds` number, `requiredPermissionTier` select (`''` inherit + 5 tiers), `dependsOn` checkbox list of `allNodes.filter(x => x.id !== node.id)` (checked `node.dependsOn.includes(x.id)` → `setStageDependsOn` via callback `onSetDeps(next)` — parent uses `setStageDependsOn`), `inputMappings` `JsonField` (object → updates `inputMappings` or `{}` when undefined), `outputFields` CSV input, conditional edges quick editor: `<details>` list of existing `edges` touching this stage or all `edges` with `from`/`to`/`condition` — provide simple global edges table in left column or stage inspector common: keep `edges` editing minimal: conditional edges JSON `JsonField` for whole `doc.edges` placed in a collapsible `边与条件 (edges)` section at bottom of left column (cleanest — full `edges` array editable as JSON with parsed validation + automatic dependsOn sync already handled by setStageDependsOn!). That's complete and simple.
        - Kind-specific (per spec §7.4 list):
          - `agent`: executor `<select>` with two `<optgroup label="子 Agent">` (`executorOptions.subagents`) and `<optgroup label="Role 蓝图">` (`executorOptions.roles`), plus if current selection `mode !== 'requirements'` and `value` not in corresponding options list OR legacy `agentId` not in `subagents` list → prepend `<option value="__current_legacy__">`? Use direct option value = legacy id in a `<optgroup label="当前绑定（需修改）">` `<option value={value}>⚠ {value}（非子 Agent 或不存在）</option>`; `onChange` handles special `'__mode_sub__'`? Simpler: two controls: `<select value={sel.mode === 'requirements' ? 'requirements' : (sel.value in subagentSet ? 'sub:' + sel.value : sel.value in roleSet ? 'role:' + sel.value : 'legacy:' + sel.value)}>` with option values encoded `sub:<id>`, `role:<id>`, `legacy:<id>` (and `<option value="requirements">按 agentRequirements 路由（兼容旧配置）</option>` only shown when current mode is `'requirements'` — default new agents choose sub/role). Parse prefix `sub:` → `applyNodeExecutorSelection(node, 'subagent', value.slice(4))`, `role:` → `'role'`, `legacy:` → keep current node unchanged (just display warning), `requirements` → `applyNodeExecutorSelection(node, 'requirements', '')`. Encode avoids ambiguity when IDs contain `:` (subagent IDs `builtin:coding/scout` contain `:` — `slice(4)` after `'sub:'` keeps full `builtin:coding/scout` intact! Test pure `parseExecutorSelectValue(v)` helper in `workflow-model.ts` with `'sub:builtin:coding/scout'` → `{ mode: 'subagent', value: 'builtin:coding/scout' }` so colon IDs never truncated!). Good catch — pin pure helper `formatExecutorSelectValue(mode, value)` / `parseExecutorSelectValue(v)` in `workflow-model.ts` with unit tests for `builtin:` IDs!
          - `taskPrompt` textarea + clickable chips `Object.keys(inputFields).map(k => <button type="button" class="pill-btn" onClick={appendVar('{{' + k + '}}')}>{'{{' + k + '}}'}</button>)` appending ` {{k}}` to prompt; `maxTurns` number input; `mcpTools` `JsonField` (array of `{server, allow}`); `acceptDegradedFulfillment` checkbox; `blackboardWriteNamespaces` CSV input.
          - `worker_tool`: `toolName` input with `<datalist id="wf-tool-names">` options `shell_exec`, `fs_read`, `fs_search`, `git_diff`, `custom_tool_run`; `toolArgs` `JsonField` (object); `runtimeDependencies` `JsonField` (object).
          - `team`: `teamConfig.teamId` input (datalist from `teams` prop ids when provided); `modeOverride` select (`''` default + `collaborative`, `pipeline`, `debate`, `supervisor`); `taskPrompt`.
          - `compete`: `competeConfig` `JsonField` (object) + button `填入示例候选` setting two starter candidates with first two subagent/role IDs from `executorOptions` (or defaults) and `selectionStrategy: 'first_verified'`.
          - `quality_gate`: `qualityGateValidatorIds` CSV + `qualityGatePolicy` `JsonField` (object).
          - `approval`: `approverPolicy` text input.
          - `condition`: `conditionExpression` text input.
          - `artifact`: `artifactName` text input.
          - `subworkflow`: `subworkflowId` input, `subworkflowVersion` input, `approvedSubworkflow` checkbox with warning hint `必须勾选确认子工作流才能通过校验`.
  - **Validate / Save / Publish handlers**:
    - `handleValidate()`: get `d = currentDoc()` (in JSON mode parse first — error banner if invalid JSON and abort); set `busy` true; call `api.validateWorkflowDefinition(d, true)`; `const v = unwrapWorkflowValidation(res)` (existing `unwrapWorkflowValidation` in `workflow-actions.ts` handles `{ validation: { ok, issues } }` — use it! Note `unwrapWorkflowValidation` issues map keeps `path` & `message` only — also include `code` by extending `unwrapWorkflowValidation` in `workflow-actions.ts` to pass through `code?: string` when string — backward-compatible optional field addition, test in `workflow-actions` unit test); set `validation({ ok: v.ok, issues: v.issues })`; store raw `res` for `<details>` JSON preview.
    - `handleSave(publish: boolean)`:
      - `d = currentDoc()` (validate `workflowId` regex `/^[a-z][a-z0-9._:-]{0,63}$/` and `version` semver `/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/` — note workflowId regex from coordinator `:580` allows `.` `:` `-` `_` — pin this exact regex in error hint).
      - Ensure `d.workflowId` and `d.version` (does `WorkflowDefinitionDoc` have `version` field? Schema `WorkflowDefinitionV1` interface lines 220-238 does NOT list `version`! Version is in catalog record `version` param — check coordinator `createWorkflowDraft` sets `version` on record, definition may or may not include `version` — do NOT inject `version` into definition body unless existing defs have it; keep `version` in Studio `version` input state separate from `doc` (`const [version, setVersion] = useState(initialVersion)`) — **pin: Studio holds `workflowId` and `version` in separate state `wfId` and `ver`, syncing `doc.workflowId = wfId` when sending to API so header edits always respected without polluting unknown schema fields!** Check if `WorkflowDefinitionV1` allows extra `version` key — safer omit `version` from definition body and pass `version` param to `createWorkflowDraft`/`updateWorkflowDraft`. On save build `payloadDoc = { ...d, workflowId: wfId.trim() }` and strip `version` key if present unless original had it — keep `payloadDoc` clean of `version`.)
      - Fetch fresh versions for `wfId`: `let versions: ...; try { const r = await api.getWorkflowVersions(wfId.trim()); versions = r.versions ?? []; } catch { versions = []; }`; `const mode = resolveDraftSaveMode(versions, ver.trim())`:
        - `'update'` → `api.updateWorkflowDraft(wfId, ver, payloadDoc)` → if `publish` run `api.validateWorkflowVersion` (`unwrapWorkflowValidation` check `ok` — if false throw Error with issue messages) then `api.publishWorkflowVersion(wfId, ver, allowBreaking)`.
        - `'create'` → `api.createWorkflowDraft(wfId, ver, payloadDoc)` → same validate + publish when `publish` true.
        - `'validated_only'` → do NOT PUT draft; when `publish` true call `api.validateWorkflowVersion`? Already `validated` — call `api.publishWorkflowVersion(wfId, ver, allowBreaking)` directly (or if user clicks 保存草稿 on `validated_only`, inform user: `该版本已校验为 validated 状态不可覆盖，请点“自动分配新版本号”另存草稿，或点“保存并发布”直接发布该版本` — clean and accurate!). When `publish === false` and `'validated_only'` → show notice explaining `validated` immutable, offer auto-bump button (don't overwrite).
        - `'blocked'` → show error `版本 ${ver} 已存在且非草稿（不可覆盖），请点击“自动分配新版本号”或手动修改版本号` — do NOT call API.
      - On success: set `dirty(false)`, refresh local `versions` via `api.getWorkflowVersions` (catch fallback append), set notice ok (`已保存草稿 ...` or `已发布 ...`), call `onSaved({ workflowId: wfId, version: ver, published: !!publish })`. On error: set notice `err` with `err.message` (which now includes `issues` messages from Task 2 `buildApiError`!) and keep Studio open with all inputs intact.

- [ ] **Step 1: Write pure helper tests RED**

Append to `tests/unit/workflow-v3-model.test.ts` (VM tests on `workflow-model.ts`):
- `renameSchemaField(fields, 'old_f', 'new_f')` renames key preserving position/value and does nothing on collision or empty newName.
- `appendStage(doc, 'approval')` appends a unique-ID stage and original `doc` unchanged.
- `formatExecutorSelectValue('subagent', 'builtin:coding/scout')` → `'sub:builtin:coding/scout'` and `parseExecutorSelectValue('sub:builtin:coding/scout')` → `{ mode: 'subagent', value: 'builtin:coding/scout' }`; `'role:coding/scout'` → `{ mode: 'role', value: 'coding/scout' }`; `parseExecutorSelectValue('legacy:general-assistant')` → `{ mode: 'legacy', value: 'general-assistant' }`.
- `studioJsonParse('{"workflowId":"a.b","nodes":[{"id":"n1"}]}')` → `ok: true` with `inputSchema.fields` defaulted and node `dependsOn` `[]`; `studioJsonParse('{"nodes":"bad"}')` → `ok: false`; `studioJsonParse('{bad')` → `ok: false`.
- `unwrapWorkflowValidation` (in `workflow-actions.ts`) preserves `code` on issues when present (`{ validation: { ok: false, issues: [{ code: 'x', message: 'm' }] } }` → issues[0].code === 'x').

Run RED via `npx tsc -p tsconfig.json; node --test dist/tests/unit/workflow-v3-model.test.js` (helpers missing → fail).

- [ ] **Step 2: Implement helpers, `WorkflowDag.tsx`, `JsonTextField.tsx` and `WorkflowStudio.tsx`**

Read current `WorkflowsWorkbench.tsx:380-641` Studio JSX and `:30-180` DAG SVG code first — port SVG layout classes and overlay classes faithfully. Write `JsonTextField.tsx` exporting `JsonField` (props `{ label: string; text: string; onText: (t: string) => void; onParsed?: (v: unknown | undefined) => void; rows?: number }` — controlled text with `parseJsonText` error indicator). Implement `WorkflowStudio.tsx` with `StageInspector` child component defined in same file (`key` by stage id from parent). Update `unwrapWorkflowValidation` in `workflow-actions.ts` to include `code?: string` in `WorkflowValidationIssue` and mapping.

- [ ] **Step 3: Run pure tests and web typecheck/build GREEN**

Run: `npm run typecheck:web && npm run build:web && npm run build && node --test dist/tests/unit/workflow-v3-model.test.js`
Expected: all PASS.

- [ ] **Step 4: Commit Task 4**

```bash
git add web/src/features/workflows/WorkflowDag.tsx web/src/features/workflows/WorkflowStudio.tsx web/src/features/workflows/JsonTextField.tsx web/src/features/workflows/workflow-model.ts web/src/features/workflows/workflow-actions.ts web/src/styles/shell.css tests/unit/workflow-v3-model.test.ts
git commit -m "feat(dashboard): build full v3 workflow studio with DAG, schema and raw JSON editing"
```

---

### Task 5: Run Detail Modal (`WorkflowRunDetailModal`) & Shared Stage Approval Form

**Files:**
- Create: `web/src/features/workflows/WorkflowRunDetailModal.tsx` (exports both `WorkflowRunDetailModal` and `StageApprovalForm`)
- Modify: `web/src/styles/shell.css` (`.kdk-modal-wide` width min(1100px, 96vw), `.run-stage-grid`, `.approval-grid` minimal rules)
- Test: `tests/unit/workflow-v3-model.test.ts` (append pure tests for stage/approval helpers in `workflow-model.ts`: `buildStageApprovalPayload` and `stageEntries`)

**Interfaces:**
- Pure helpers in `workflow-model.ts` (append & test):
  - `stageEntries(run: { stages?: Record<string, { nodeId?: string; status: string; [k: string]: unknown }> } | null | undefined): Array<{ stageId: string; nodeId: string; status: string; data: Record<string, unknown> }>` — iterates `Object.entries(run?.stages ?? {})`, `nodeId = (typeof st.nodeId === 'string' && st.nodeId) || key`, `stageId` — **verify key in `run.stages` IS node stage ID**: `PersistedWorkflowRunRecord.stages` keyed by stage id and `st.nodeId` equals node stage id — use `const id = st.nodeId || key` for BOTH `stageId` and `nodeId` so DAG lookup (`statusById` keys = `node.id`) matches reliably! Pin `id = st.nodeId ?? key` for both. Order by `snapshot.definition.nodes` order if provided? Keep `Object.entries` insertion order or sort by definition node order when `definition` passed optional 2nd arg `nodeOrder?: string[]` — add optional `nodeOrder?: string[]` so stages display in topological/array definition order. Simple & deterministic: `stageEntries(run, def?.nodes?.map(n => n.id))` sorts entries by index in `nodeOrder` (unknown IDs appended at end).
  - `buildStageApprovalPayload(input: { status: 'approved' | 'rejected'; note: string; decisionsText: string; inputOverridesText: string; redoStages: string[] }): { ok: true; status: 'approved' | 'rejected'; note: string; decisions?: Record<string, unknown>; inputOverrides?: Record<string, unknown>; redoStages?: string[] } | { ok: false; error: string }` — parse `decisionsText` via `parseJsonText` (must be plain object if non-empty — array or primitive rejected with clear error `'decisions 必须是 JSON 对象'`), same for `inputOverridesText`; `redoStages` filtered non-empty dedup, include only when length > 0; on any parse error return `{ ok: false, error }` without throwing. Test all branches including array rejection and valid pass-through.
- `StageApprovalForm(props: { runId: string; stageId: string; redoCandidates: string[]; zh: boolean; onDone: () => void })`:
  - On mount fetch `api.getWorkflowApprovalContext(runId, stageId)` → `ctx` state; render loading indicator then context summary compactly: if `ctx?.approval` render `<details><summary>审批上下文</summary><pre>...JSON.stringify(approval, null, 2).slice(0, 4000)...</pre></details>` plus explicit `summary`/`description` fields when strings at top level (`record.summary || record.description || record.reviewSummary`). Show errors fetching context non-fatally (form still usable if context endpoint 404 — show warning chip `审批上下文不可用，可直接提交决定` and still allow Approve/Reject — defensive so approval never blocked by context fetch failure!).
  - Fields: `note` textarea (`field-textarea`), `decisions` `JsonField` (from `JsonTextField.tsx` — pass `text`/`onText` local state `decText` `''`, track `decErr` via `buildStageApprovalPayload` on submit OR `JsonField` error display), `redo_stages` checkboxes from `redoCandidates` (filter `c !== stageId`), `input_overrides` `JsonField` (`inText` state). Note: to show inline JSON errors immediately pass `JsonField` from `JsonTextField.tsx` which already renders parse error indicator on text.
  - Buttons `批准` (`primary`) and `拒绝` (`style color var(--err)`): call `buildStageApprovalPayload` first — if `!ok` set local error text and do NOT call API; else set `busy` true and call `api.approveWorkflowStage(runId, stageId, status, note, { redoStages: p.redoStages, inputOverrides: p.inputOverrides, decisions: p.decisions })` → on success call `onDone()` (parent reloads run & calls global `onRefresh`); on catch set error message (`err.message` includes `issues` if any); `finally` clear busy. Disable both buttons while `busy`.
- `WorkflowRunDetailModal(props: { runId: string; zh: boolean; onClose: () => void; onChanged?: () => void; onPreviewArtifact?: (target: { taskRunId: string; name: string; mimeType?: string; stageId?: string }) => void; onOpenSubRun?: (runId: string) => void })`:
  - Uses wide modal markup `<div class="kdk-modal-backdrop" onClick={e => { if (e.target === e.currentTarget) onClose(); }}><div class="kdk-modal-card kdk-modal-wide">...</div></div>` (backdrop click only closes when clicking exact backdrop, NOT inside content — so JSON textareas never lose clicks; also explicit `关闭` button top right).
  - Load state: `run` (`WorkflowRunSummary` extended from Task 3), `events` (`Array<Record<string, unknown>>`), `artifacts` (`WorkflowArtifactRecord[]`), `collab` (`Record<string, unknown> | null`), `loading`, `error` (`string | null`), `busy` (`boolean`), `lineageById` (`Record<string, string>` map for expanded lineage text — store raw object in ref/state `lineageById: Record<string, unknown>` and render `JSON.stringify` in `<pre>`), `showEvents`/`showCollab` via native `<details>` (events fetch on mount is fine — only ~100 rows; render `<details onToggle>` lazy load events & collaboration on first expand OR load both in initial `Promise.allSettled` — `Promise.allSettled` avoids one failing optional endpoint (like collaboration on Lite edition) breaking whole modal! **Pin `Promise.allSettled` or `.catch(() => fallback)` per sub-request** so non-Pro collaboration failure never blocks run view).
  - Load function `loadAll()` with `aliveRef` (`useRef(true)` cleanup on unmount): `api.getWorkflowRun(runId)` (required — on error set `error`), then parallel `api.getWorkflowRunArtifacts(runId).catch(() => ({ artifacts: [] }))`, `api.getWorkflowEvents(runId, 100).catch(() => ({ events: [] }))`, `api.getWorkflowRunCollaboration(runId).catch(() => null)`.
  - Auto-refresh polling: `useEffect` — when `run?.status` is `'queued'` or `'running'` set `setInterval(() => void loadAll(true), 3000)` (silent param `quiet` so `loading` spinner doesn't flash on polls) and clear interval on unmount or status change (do NOT poll when `awaiting_approval` so user typing approval JSON never has form state overwritten — `StageApprovalForm` has its own local state and `key={stageId}` so remount doesn't happen anyway, still stop polling on `awaiting_approval` to avoid network churn).
  - Header section: workflowId `@pinnedVersion` (`run.pinnedVersion ?? run.workflowVersion ?? ''`), `runId` mono, status chip, `创建时间` (`run.createdAt || run.startedAt`), error message banner if `run.errorMessage` or `error`.
  - Control buttons:
    - `恢复运行 (Resume)` — disabled unless `['partial', 'awaiting_approval'].includes(run.status)` (backend `resumeWorkflowRun` only allows those two statuses — pin exact disabled logic with tooltip `仅 partial / awaiting_approval 状态可恢复`); calls `api.resumeWorkflowRun(runId)` → `loadAll(true)` + `onChanged?.()`, catch sets error banner (`err.message` — e.g. 409 `workflow_not_resumable`).
    - `取消运行 (Cancel)` — disabled when `['succeeded', 'failed', 'cancelled'].includes(run.status)` (terminal check); `window.confirm` then `api.cancelWorkflowRun(runId)` → `loadAll(true)` + `onChanged?.()`.
    - `刷新` button always enabled.
  - `DAG` section: `const def = run.snapshot?.definition;` — render `<WorkflowDag nodes={def?.nodes ?? []} edges={def?.edges} statusById={extractStageStatusMap(run.stages)} />` inside horizontal-scroll container (`overflow-x: auto`). If `!def` render muted note `运行快照定义不可用`.
  - `阶段详情` section: `stageEntries(run, def?.nodes?.map(n => n.id)).map(st => ...)` card per stage:
    - stageId + kind (`st.data.kind`), status chip, `assignedNodeId` / placement assignment info: find `assignment = run.snapshot?.placementSnapshot?.stageAssignments?.[st.stageId]` (or `st.data.assignedNodeId`) rendered as small mono line `执行位置/Worker: ...` when present, `summary` text (`st.data.summary`), `errorMessage` when present.
    - When `st.status === 'awaiting_approval'` render `<StageApprovalForm key={`${runId}_${st.stageId}`} runId={runId} stageId={st.stageId} redoCandidates={allStageIdsExceptSelf} zh={zh} onDone={async () => { await loadAll(true); onChanged?.(); }} />`.
  - `产物 Artifacts` section: `artifacts` map rows showing `stageId`, `uri` (or `artifactId`), buttons:
    - `预览` — compute `parsed = parseArtifactUri(a.uri)` (import `parseArtifactUri` from `../../lib/api` — exported at `api.ts` verified earlier!) and `taskRunId = parsed?.taskRunId || String(stData?.taskRunId ?? '')` and `name = parsed?.name || a.artifactId` — if `taskRunId` non-empty and `onPreviewArtifact` prop provided call `onPreviewArtifact({ taskRunId, name, mimeType: a.mimeType, stageId: a.stageId })`; else show lineage only (graceful). Note when `onPreviewArtifact` opens global App `drawer` (`kind: 'artifact'`), modal backdrop z-index (80) might sit above or below App drawer — pass callback from App that closes modal or opens preview on top: simplest pin in App `onPreviewArtifact` wrapper: open App artifact drawer (drawer z-index check — or in `WorkflowRunDetailModal` preview button call `onPreviewArtifact` and keep modal open underneath; App `InspectorDrawer` renders in `.drawer` layout column, might be partially covered by fixed modal backdrop. To avoid overlap confusion, pin `App.tsx` `onPreviewArtifact` passed to `WorkflowRunDetailModal` closes modal (`setActiveWorkflowRunDetailId(null)`) and opens `setDrawer({ kind: 'artifact', artifact })` — user returns via run list. Clean and predictable).
    - `血缘` toggle button → `api.getWorkflowArtifactLineage(a.artifactId)` → store in `lineageMap` → render `<pre>` under row when loaded (click again toggles hide).
  - `事件时间线` `<details>`: list `events` (newest or oldest — show chronological as returned or reverse latest last — display last 50 reversed with `id` and `ts` so latest first, label `最新在前`), each row `#{id} · {eventType} · {ts}` with `<details>` `<pre>` `JSON.stringify(payload, null, 2).slice(0, 3000)`.
  - `协作与 Blackboard` `<details>`: when `collab` loaded render three subsections (`Blackboard`, `Competitions`, `Delegations`) using helper `renderJsonBlock` `<pre>` bounded `slice(0, 6000)` each (structured enough with clear headers, never crashes on shape); if `collab` null show muted note.
  - `输入与输出` `<details>`: `<pre>` `JSON.stringify({ inputs: run.inputs, outputs: run.outputs }, null, 2).slice(0, 4000)` so full run inputs/outputs inspectable like v2/v1.

- [ ] **Step 1: Write pure tests RED for `stageEntries` and `buildStageApprovalPayload`**

Append to `tests/unit/workflow-v3-model.test.ts` via VM loader:
- `stageEntries({ stages: { k1: { nodeId: 'b', status: 'failed' }, k2: { nodeId: 'a', status: 'succeeded' } } }, ['a', 'b'])` → order `['a', 'b']`, each `stageId` equals `'a'`/`'b'`, `status` mapped correctly.
- `buildStageApprovalPayload({ status: 'approved', note: 'ok', decisionsText: '{"verdict":"pass"}', inputOverridesText: '', redoStages: ['s1', 's1'] })` → `ok: true`, `decisions.verdict === 'pass'`, `redoStages` dedup `['s1']`, `inputOverrides` undefined when empty text. `decisionsText: '[1,2]'` → `ok: false` (array rejected). `inputOverridesText: '{bad'` → `ok: false` with error. Reject with empty text fields → `ok: true` minimal fields.

Run RED with `npx tsc -p tsconfig.json && node --test dist/tests/unit/workflow-v3-model.test.js` (tsc emits despite missing exports or check exit).

- [ ] **Step 2: Implement helpers, CSS and `WorkflowRunDetailModal.tsx`**

Implement pure helpers first (run pure tests GREEN for helpers), then TSX component using `WorkflowDag` (Task 4) and `JsonField` from `JsonTextField.tsx` (Task 4). Add `runIds`/`references` passthrough to `api-error.ts` if not done in Task 3 — do it here if not yet present (check file first so no duplicate).

- [ ] **Step 3: Typecheck, build and tests GREEN**

Run: `npm run typecheck:web && npm run build:web && npm run build && node --test dist/tests/unit/workflow-v3-model.test.js`
Expected: all PASS.

- [ ] **Step 4: Commit Task 5**

```bash
git add web/src/features/workflows/WorkflowRunDetailModal.tsx web/src/features/workflows/workflow-model.ts web/src/styles/shell.css tests/unit/workflow-v3-model.test.ts
git commit -m "feat(dashboard): add full workflow run detail console and rich stage approval form"
```

---

### Task 6: `WorkflowRunConsole`, `WorkflowTemplatesPanel` & `WorkflowFleetPanel`

**Files:**
- Create: `web/src/features/workflows/WorkflowRunConsole.tsx`
- Create: `web/src/features/workflows/WorkflowTemplatesPanel.tsx`
- Create: `web/src/features/workflows/WorkflowFleetPanel.tsx`

**Interfaces:**
- `WorkflowRunConsole(props: { zh: boolean; workflows: WorkflowCatalogSummary[]; runs: WorkflowRunSummary[]; initialWorkflowId?: string; initialRunId?: string; agents?: AgentSummary[]; onOpenRunDetail: (runId: string) => void; onRefresh: () => void })`:
  - Run launcher card (placed top):
    - Workflow `<select>` value `launchWfId` (default `initialWorkflowId` or `workflows[0]?.workflowId`), options show `${wf.name || wf.workflowId} (${wf.workflowId})`. On change also load versions via `api.getWorkflowVersions(wfId)` (catch → `[]` on 404) into `wfVersions` and set `launchVer` via `resolveWorkflowRunVersion(wf)` (`workflow-actions.ts` helper — keep using it so BUG-032 pin behavior preserved when defaulting).
    - Version `<select>` value `launchVer` listing `wfVersions` entries (`${v.version} (${v.state})`), default `resolveWorkflowRunVersion(wf)`; also allow starting a selected draft version explicitly (show hint `将按所选版本号启动；生产建议使用已发布版本`). Load definition for schema via `api.getWorkflowVersion(wfId, launchVer)` → `workflowDefinitionFromVersionRes(res)` into `launchDef` (use `.catch` set null; show manual JSON input fallback when schema fields empty).
    - Warning banner if `launchDef` has any `agent` node whose `agentId` is NOT in `agents` `chat_exposure === 'subagent'` set (when `agents` provided): `提示：该版本包含非子 Agent 绑定（旧版兼容保留可运行），新发布工作流请改用子 Agent 或 Role。`
    - Input mode toggle (`表单` / `JSON`): `inputFields` rows with label `key (type)${required ? ' *' : ''}` and `<input>` (checkbox for boolean type or select true/false — simple text input `true`/`false` handled by `buildRunInputsFromForm` coercion; render checkbox for boolean for cleaner UX: store `inputValues` `Record<string, unknown>` where boolean checkbox sets boolean directly and `buildRunInputsFromForm` handles boolean boolean directly — extend pure `buildRunInputsFromForm` in Task 3 already handles `v === true || v === 'true'` so both boolean & string work!). For `object`/`array` inputs placeholder JSON example. `JSON` mode textarea `rawInputs` (default `'{}'`).
    - Submit `启动运行` button: build inputs via `buildRunInputsFromForm(inputValues, schemaFields)` when form mode (if `!ok` show `error` in notice and abort) else `JSON.parse(rawInputs || '{}')` in try/catch; require `launchWfId` non-empty; call `api.startWorkflowRun(launchWfId, inputs, launchVer || undefined)` → notice ok `已启动运行：${run.runId}` → `onOpenRunDetail(res.run.runId)` + `onRefresh()`. On error show `err.message` in notice.
  - Runs list & filters card:
    - Local state `runsData` initialized from `runs` prop, `statusFilter` (`'all'` default), `wfFilter` (`''` = all workflows, or dropdown of known workflow IDs), `limit` (`25`/`50`/`100`, default `25` or `50`), `autoRefresh` checkbox (`true` default? Simple manual `刷新列表` button + automatic 4s interval when any `runsData` row status in `queued`/`running` — clean up interval on unmount).
    - `loadRuns()` calls `api.getWorkflowRuns(limit, statusFilter === 'all' ? undefined : statusFilter, wfFilter || undefined)` → `setRunsData(res.runs ?? [])`; `useEffect` on `[statusFilter, wfFilter, limit]` calls `loadRuns`; also sync from `runs` prop when `runs` reference changes and filters untouched — simpler: always derive from `runsData` refreshed via effect on filters and after launch (`loadRuns()`), plus `useEffect` interval 4s while non-terminal rows exist. Avoid sync loops by never `setRunsData` in effect depending on `runs` (only initial `useState(runs)` + `loadRuns` calls).
    - Render rows (`node-health-row` or `.entity-card` compact rows) with `workflowId @pinnedVersion`, status chip (`status` class via existing `status-chip ok/warn` or plain), `runId` mono short, `createdAt`/`startedAt` formatted when present, `查看详情` button calling `onOpenRunDetail(r.runId)`. Show total count `共 N 条`. `initialRunId` not needed if opening via callback — drop `initialRunId` from props (YAGNI — remove from signature above: props `{ zh, workflows, runs, initialWorkflowId?, agents?, onOpenRunDetail, onRefresh }`).

- `WorkflowTemplatesPanel(props: { zh: boolean; onLoadInStudio: (doc: WorkflowDefinitionDoc, openMode: 'new_draft') => void; onOpenCatalogWorkflow: (workflowId: string) => void; onRefresh: () => void })`:
  - **模板库 section**: `useEffect` on mount loads `api.getWorkflowTemplates()` → `templates` state; cards (`grid-cards` of `entity-card`) showing `title ?? name ?? id`, `description`, version badge, mini `<WorkflowDag nodes={t.definition?.nodes ?? []} compact />` (import `WorkflowDag` from `./WorkflowDag` — note DAG nodes typed `WorkflowNodeDef[]` — `t.definition?.nodes` compatible), button `载入模板到 Studio` → deep clone `t.definition` via `JSON.parse(JSON.stringify(...))` and call `onLoadInStudio(clone, 'new_draft')` (parent opens Studio with doc; Studio header shows notice if `workflowId` already exists in catalog so user can change `workflowId` or version before saving — parent passes existing `workflows` IDs into Studio for warning banner `目录已存在 workflowId ${id}，保存为同名新版本草稿或修改 workflowId`). Never auto-publish template!
  - **Import / Export JSON section**: card with `<input type="file" accept=".json,application/json,.kdkwf">` (`onChange` reads `file.text()` into `jsonText` textarea state), `<textarea>` JSON text, buttons:
    - `导入到 Studio` → `parseJsonText` then unwrap `value.definition` if object wrapper `{ definition }` else `value` → ensure object with `Array.isArray(nodes)` (`studioJsonParse(JSON.stringify(candidate))` normalizes!) → `onLoadInStudio(normalizedDoc, 'new_draft')`; on parse error show inline error text, do not close/clear textarea.
    - `导出当前示例 JSON` (or from Studio export — provide `下载输入框 JSON` blob download button generating a Blob `application/json` and `<a download="workflow-export.json">` clicked programmatically — clean browser download).
  - **Bundle 导入 3-步向导 card**:
    - State `step` (`1 | 2 | 3`, numeric state or derived from presence of `inspectRes`/`importRes` — explicit `bStep` state simpler), `bundleText`, `inspectData` (`Record<string, unknown> | null`), `importResult` (`Record<string, unknown> | null`), `conflictPolicy` (`'fail'` default — options `fail`, `rename_id`, `bump_version`, `skip`), `installTools` (`true` default checkbox), `overrideId` (`''` default), `busy`, `error`.
    - Step 1: file picker `.json,.kdkwf,.kdkwf.json` reading text into `bundleText` + `<textarea>` paste area; button `检查 Bundle` → `unwrapBundleInput(bundleText)` (existing `workflow-actions.ts` helper unwraps `{ bundle }` wrapper — try/catch JSON error message inline) → `api.inspectWorkflowBundle(bundleObj)` → `setInspectData(res); setBundleObjState(parsedObj); setBStep(2)`. Note backend `inspect` can return HTTP 422 with inspect issues body (`routes/workflows.ts` sends 422 `{ ok, issues, ... }` when issues severe — `apiJson` throws on 422; catch shows `err.message` and ALSO store any parsed body if available — `buildApiError` includes issues in message so user sees issues text; optionally in Step 1 on error show error text and allow retrying/adjusting JSON — safe). Keep `parsedBundle` stored in state so import uses exact same object inspected.
    - Step 2: display `inspectData` summary: `manifest` (`JSON.stringify` small `<pre>` or key fields `workflowId`/`version` if present), `bundledTools` list chips (or count + names), `networkEgressHosts` warning chip list (amber/red warning if non-empty length: `包含外网访问主机：...`), `issues` list (`code`/`severity`/`message` if array), placement summary `<details>` raw JSON. Options controls: `conflict_policy` `<select>` (`fail`/`rename_id`/`bump_version`/`skip` with Chinese labels 冲突报错/重命名 ID/递增版本/跳过), `install_tools` checkbox label `安装/同步 Bundle 内自定义工具（install_tools）`, `override_workflow_id` optional text input; buttons `上一步` (`setBStep(1)`) and `执行导入` → `api.importWorkflowBundle(parsedBundle, { install_tools: installTools, conflict_policy: conflictPolicy, ...(overrideId.trim() ? { override_workflow_id: overrideId.trim() } : {}) })` → `setImportResult(res); setBStep(3)` + `onRefresh()`. Catch sets error with full `err.message` (includes issues via `buildApiError`) and stays on Step 2.
    - Step 3: result view `<pre>` `JSON.stringify(importResult, null, 2)` plus human summary line (extract `workflowId`/`version`/`ok` if present); buttons `打开该工作流` (if `workflowId` in result call `onOpenCatalogWorkflow(wfId)`) and `继续导入其他 Bundle` (`reset wizard to Step 1, clear text`).

- `WorkflowFleetPanel(props: { zh: boolean; workflows: WorkflowCatalogSummary[] })`:
  - Workflow `<select>` (`wfId` default `workflows[0]?.workflowId`) + version `<select>` or text input (`version` optional — load `getWorkflowVersions` into select like RunConsole, default `resolveWorkflowRunVersion(wf)`), `查询 Fleet Readiness` button → `api.getWorkflowFleetReadiness(wfId, ver || undefined)` into `readiness` state.
  - Readiness rendering helper (local pure-ish function in file): if `readiness` null → hint; else render:
    - Scalar/string/boolean summary fields of top-level `readiness` object as `status-chip`/key-value rows (skip big arrays/objects — list their keys with counts).
    - For each array-of-objects value in `readiness` (`Object.entries(readiness).filter(([, v]) => Array.isArray(v) && v.some(x => typeof x === 'object'))`) render a titled table for that key (columns from union of first 5 items' primitive keys — format primitive values as string, nested objects/arrays as compact JSON sliced 120 chars). Also handle nested `stages`/`nodes`/`placement` object-of-arrays via fallback `<pre>` block.
    - Always include `<details><summary>原始 JSON</summary><pre>{JSON.stringify(readiness, null, 2).slice(0, 12000)}</pre></details>` so every detail remains inspectable while primary view is structured tables (satisfies design "structured table + collapsible raw JSON" without guessing exact field names).
  - `工具同步（Hub → 节点）` card: `dryRun` checkbox (`true` default, label `先预览（dry_run，不实际写入）`), `version` optional text/select synced from selector above, `执行同步` button: if `!dryRun && !window.confirm(...)` return; call `api.syncWorkflowTools(wfId, { version: ver || undefined, dry_run: dryRun })` → show structured result table/`status-chip` summary + `<pre>` JSON below; catch shows error message (including 422 issues via `buildApiError`).
  - `跨节点工具拉取（Node → Hub）` card: fields `source_node_id` text input (with `<datalist>` of node IDs — fetch via `api.getStatus?.()` or simple text input + hint `如 kdk-hub / allen-laptop` to avoid guessing nonexistent api method — check `api.ts` for existing node list method `getNodes` via grep; if `api.getFleetContext` or similar exists use its node IDs in datalist, otherwise plain input is fine and functional), `tool_name` text input, `overwrite_local` checkbox (false default), `dry_run` checkbox (`true` default), `attach` checkbox (`挂载到工作流` false default) revealing fields `attach_workflow_id` (defaults `wfId`), `base_version` (defaults `wf.latestVersion` or input), `next_version` (defaults bumped patch via `bumpPatchSemver`), `publish` checkbox (false default), `pin_sha256` checkbox (`true` default). Submit `拉取工具` builds HTTP body matching `routes/workflows.ts:372` field names — **read lines 372-420 of `routes/workflows.ts` before coding and send exact snake_case keys route reads** (`source_node_id`, `tool_name`, `overwrite_local`, `dry_run`, `attach_to_workflow: { workflow_id, base_version, next_version, pin_sha256, publish, allow_breaking_upgrade }` — verify keys against route source and use exact). Result JSON + message shown below.

- [ ] **Step 1: Implement panels and run typecheck/build**

These three panels are UI composition over already-unit-tested pure helpers (`workflow-model.ts`, `workflow-actions.ts`, `api.ts`). No new pure functions requiring TDD (readiness table summarization helper `summarizeReadinessRows` — make it pure and export from `workflow-model.ts` ONLY if non-trivial: create small pure `collectRecordTables(data: unknown): Array<{ title: string; rows: Array<Record<string, string>> }>` in `workflow-model.ts` returning one table entry per array-of-objects key in top-level object and test 2 cases in `workflow-v3-model.test.ts` RED→GREEN first — gives real testable coverage on readiness structured rendering!). Write that pure test first (`collectRecordTables({ ready: 2, stages: [{ stageId: 's1', status: 'ready', note: {a:1} }] })` → 1 table titled `'stages'`, row `stageId: 's1'`, `status: 'ready'`, `note` JSON string; non-array/object input → `[]`), run RED, add to `workflow-model.ts`, verify GREEN.

Then create the 3 TSX components. Check `api.ts` for existing node-list method (`grep -n "getFleet\|getStatus\|nodes" web/src/lib/api.ts | head -10`) for optional node datalist.

- [ ] **Step 2: Run web typecheck & build GREEN**

Run: `npm run typecheck:web && npm run build:web && npm run build && node --test dist/tests/unit/workflow-v3-model.test.js`
Expected: all PASS.

- [ ] **Step 3: Commit Task 6**

```bash
git add web/src/features/workflows/WorkflowRunConsole.tsx web/src/features/workflows/WorkflowTemplatesPanel.tsx web/src/features/workflows/WorkflowFleetPanel.tsx web/src/features/workflows/workflow-model.ts tests/unit/workflow-v3-model.test.ts
git commit -m "feat(dashboard): add v3 run launcher console, templates/bundle wizard and fleet tools panels"
```

---

### Task 7: Integrate 4-Tab `WorkflowsWorkbench`, Catalog Versions Panel, `App.tsx` & `InspectorDrawer`

**Files:**
- Modify (rewrite as shell + catalog/version manager): `web/src/features/workflows/WorkflowsWorkbench.tsx`
- Modify: `web/src/App.tsx` (`<WorkflowsWorkbench>` `:630-640`, `<InspectorDrawer>` `:684-696`, state near top + root render before closing shell)
- Modify: `web/src/components/InspectorDrawer.tsx` (`InspectorDrawerProps` `:28-35`, Inbox map `:205-265`, `workflow_run` block `:422-440`)

**Interfaces:**
- `WorkflowsWorkbenchProps` — extend (all existing props kept with identical types so App call compiles; add 3 required or optional props passed by App):
  ```ts
  interface WorkflowsWorkbenchProps {
    lang: Lang;
    workflows: WorkflowCatalogSummary[];
    runs: WorkflowRunSummary[];
    teams: TeamSummary[];
    roleGroups: RoleGroupSummary[];
    agents: AgentSummary[];                 // new (App has `agents` state)
    onInspectRun: (run: WorkflowRunSummary) => void;
    onPreviewArtifact: (art: ArtifactPreviewTarget) => void;
    onOpenRunDetail: (runId: string) => void; // new — opens App-level WorkflowRunDetailModal
    onRefresh: () => void;
  }
  ```
- `WorkflowsWorkbench` state & layout:
  - `subTab: 'catalog' | 'runs' | 'templates' | 'fleet'` (default `'catalog'`). Header title `工作流运行与编排` + subtitle explaining v3 完整能力无需切换旧版. **NO `/legacy#workflows` link anywhere** (grep check before commit: `grep -n "legacy" web/src/features/workflows/WorkflowsWorkbench.tsx` → zero matches).
  - Sub-tab nav `<div class="mode-tabs" role="tablist">` with labels `目录与编辑` (`Catalog`), `运行与审批` (`Runs`), `模板与导入导出` (`Templates`), `集群与工具` (`Fleet`).
  - Studio overlay state `studio: { doc: WorkflowDefinitionDoc; initialVersion: string; versions: Array<{ version?: string; state?: string; active?: boolean }>; openMode: 'edit_draft' | 'new_draft' } | null`:
    - When `studio` non-null render `<WorkflowStudio initialVersion={studio.initialVersion} ... />` INSTEAD of the 4-tab content (`if (studio) return <WorkflowStudio zh={zh} initialDoc={studio.doc} initialVersions={studio.versions} openMode={studio.openMode} agents={agents} roleGroups={roleGroups} teams={teams} onClose={() => setStudio(null)} onSaved={() => { onRefresh(); }} />`) — matches existing full-frame Studio pattern (`onSaved` also refreshes versions inside Studio; parent `onRefresh()` updates catalog prop).
    - Helper `openStudioWithDoc(doc, mode)`:
      - Fetch existing versions for `doc.workflowId` safely (`try { api.getWorkflowVersions(doc.workflowId).then(...) } catch → []` — handle inside async helper `openStudioWithDoc`): `const vers = await safeVersions(doc.workflowId)` (catches 404/any error to `[]` for new ID); clone doc; if `mode === 'new_draft'`: determine `v = vers.some(x => x.version === clone.version) ? nextDraftVersionFor(vers, String(clone.version || '0.1.0')) : (typeof clone.version === 'string' && clone.version ? clone.version : '0.1.0')` — note `clone.version` isn't on `WorkflowDefinitionDoc` — version comes from version record or default `'1.0.0'`/`'0.1.0'`: `openVersionInStudio(record: { version?: string; state?: string; definition?: WorkflowDefinitionDoc }, forceNewDraft: boolean)`:
        - `baseVer = record.version || '1.0.0'`; if `!forceNewDraft && (record.state === 'draft')` → Studio `version` must be passed — Studio gets `version` via `initialVersion` prop! Studio receives `initialVersion` prop (defined in Task 4 and initializes `ver` state from it). Compute in shell:
          - `edit_draft` (`forceNewDraft=false` and `record.state === 'draft'`): `initialVersion = baseVer`, `openMode = 'edit_draft'`, `initialDoc = record.definition` (if definition missing on summary item fetch `api.getWorkflowVersion(workflowId, baseVer)` first — catalog `versions` items from `/versions` include `definition` because `listWorkflowVersions` returns full `PersistedWorkflowVersionRecord[]` — use item.definition if present else fetch).
          - `new_draft`: `initialVersion = nextDraftVersionFor(vers, baseVer)`, `openMode = 'new_draft'`, `initialDoc = record.definition` cloned.
    - `新建工作流` button on Catalog toolbar: opens small inline form (like existing `newWorkflowOpen` form — preserve `handleCreateNewWorkflow` behavior or directly open Studio with `makeEmptyWorkflowDoc(id, version)`! User wants editing/creation smooth: use existing inline form (`Workflow ID` + `名称`) and on submit call `openStudioWithDoc` with `makeEmptyWorkflowDoc(id, '1.0.0')` and `openMode: 'new_draft'` `initialVersion: '1.0.0'` WITHOUT pre-creating a draft row first — user edits freely and clicks `保存草稿` to persist (avoids creating unwanted empty draft rows on cancel!). Update from old flow that auto-created draft — cleaner UX, and `shouldOpenStudioAfterCreate` no longer needed in Workbench (keep export in `domain-normalizers.ts` untouched so other imports/tests don't break).
  - **Catalog tab layout**:
    - Toolbar: search input (`query` — preserve existing search filter `workflowId name description`), state filter `<select>` (`all` 全部 / `published` 仅已发布 / `draft` 仅草稿或未发布 active / `deprecated` 含已弃用), `+ 新建工作流` button, `查看已选版本列表` hint. Selected workflow header card shows `name`, `workflowId` mono, `activeVersion` chip (`v...` or `未发布`), buttons: `在 Studio 编辑当前版本` (loads activeVersion or latestVersion via `openVersionInStudio`), `删除工作流` (danger button).
    - Main split (`wb-split`): left catalog list (filtered rows clickable selecting `selectedWfId` — default select first filtered or keep valid selection via `useEffect` like current), right versions detail panel:
      - Fetch versions & events for `selectedWfId` via `api.getWorkflowVersions(selectedWfId)` in `useEffect` on `[selectedWfId, workflowsVersionStamp]` — after any mutation increment local `verStamp` + call `onRefresh()` so both panel and App catalog refresh. Also `<details>` or always visible `允许破坏性升级 (allow_breaking_upgrade)` checkbox at top of versions panel (`allowBreaking` state default `false` passed to publish action & Studio? Studio has its own checkbox initialized `false` — versions panel checkbox controls version row Publish buttons).
      - Each version row/card (`entity-card` or `inline-card` compact): shows `v.version` mono bold, `v.state` chip (`published` ok / `draft` accent / `deprecated` warn), `active` badge when `v.active` (or `activeVersion === v.version` — backend `active` boolean verified on record), `updatedAt` if present. Buttons:
        - `编辑/查看` (`openVersionInStudio(v, false)` — if published/non-draft Studio opens as `new_draft` mode via `openVersionInStudio` rule above and Studio shows badge `基于 vX 新建草稿`).
        - `+ 新草稿` (`openVersionInStudio(v, true)`).
        - `校验` (if `v.state === 'draft'`) → `api.validateWorkflowVersion` → notice ok + reload versions; catch show `err.message` (contains validation issue codes/messages from Task 2 `buildApiError`).
        - `发布` (when `v.state === 'draft' || v.state === 'validated'`) → if `v.state === 'draft'` first `api.validateWorkflowVersion` then `api.publishWorkflowVersion(id, ver, allowBreaking)`; if `validated` directly `api.publishWorkflowVersion(id, ver, allowBreaking)` → reload + notice; catch error message shown.
        - `回滚` (when `v.state === 'published' || v.state === 'deprecated'`, disabled if `v.active`) → opens inline reason modal (small local state `promptModal: { kind: 'rollback' | 'deprecate'; version: string; reason: string } | null` rendered as `.inline-card` bar or small modal — simple inline bar inside versions panel with `原因` input and `确认` button — avoids `window.prompt()` and keeps tests deterministic): calls `api.rollbackWorkflowVersion(id, version, reason)` (or `api.deprecateWorkflowVersion(id, ver, reason)`) → reload.
        - `弃用` (`v.state === 'published'` and `!v.active`) → opens same reason inline bar → `api.deprecateWorkflowVersion`.
        - `归档` (`!v.active && (v.state === 'published' || v.state === 'deprecated' || v.state === 'validated' || v.state === 'draft')` — check `archiveWorkflowVersion` coordinator rule: refuses active versions; may require deprecated first per explore note "requires published→deprecated first" — only render `归档` for `state === 'deprecated'` so click never fails on wrong state! Pin: show `归档` button only when `v.state === 'deprecated'` and `!v.active`).
        - `导出` (`<a class="pill-btn" href={...} download>` or button `window.open`/`fetch` download) — use `<a class="pill-btn" href={`/api/workflows/${encodeURIComponent(id)}/versions/${encodeURIComponent(v.version)}/bundle?sanitize=${sanitizeExport ? 'true' : 'false'}&download=1`} download>` — verified `download=1` sets Content-Disposition from Task A exploration (`routes/workflows.ts:197` supports `download=1`) — plain anchor click downloads cleanly without Blob code! Place `脱敏导出` checkbox near versions header (`sanitizeExport` default `true`).
        - `删除` (`api.deleteWorkflowVersion`) — `disabled={!!v.active}` with `title={v.active ? '请先回滚或切换 active 版本' : ''}` and `window.confirm` text explaining non-active only; on success reload versions + `onRefresh()`; on error show `err.message` plus if `(err as any).references?.length` append `引用方: ${err.references.join(', ')}` (note `buildApiError` attaches `references` per Task 3 — and Task 2/3 ensure `references` array extracted).
      - Bottom `<details>` `目录审计事件 (events)` listing `events` (action, version, fromState→toState, actor, reason, recordedAt) — also shows `version_deleted` events if fetched via `/versions`? `/versions` 404s when 0 versions; for non-deleted workflows shows last 100 events including deletions of sibling versions. Note when `versions.length === 0` (workflow just deleted last version) clear `selectedWfId` to `''` so panel resets to empty selection cleanly.
  - `runs` tab: render `<WorkflowRunConsole zh={zh} workflows={workflows} runs={runs} initialWorkflowId={selectedWfId} agents={agents} onOpenRunDetail={onOpenRunDetail} onRefresh={onRefresh} />`.
  - `templates` tab: render `<WorkflowTemplatesPanel zh={zh} onLoadInStudio={(doc) => void openStudioWithDoc(doc, 'new_draft')} onOpenCatalogWorkflow={(wfId) => { setSelectedWfId(wfId); setSubTab('catalog'); }} onRefresh={onRefresh} />`.
  - `fleet` tab: render `<WorkflowFleetPanel zh={zh} workflows={workflows} />`.

- `App.tsx` changes:
  - Import `WorkflowRunDetailModal` from `./features/workflows/WorkflowRunDetailModal`.
  - State `const [activeWorkflowRunDetailId, setActiveWorkflowRunDetailId] = useState<string | null>(null);` (place near `drawer` state).
  - Pass new props to `<WorkflowsWorkbench>`: `agents={agents}` (App `agents` catalog state — verified exists at `App.tsx`), `onOpenRunDetail={(runId) => { setDrawer(null); setActiveWorkflowRunDetailId(runId); }}`.
  - Pass to `<InspectorDrawer>`: `onOpenWorkflowRunDetail={(runId) => { setDrawer(null); setActiveWorkflowRunDetailId(runId); }}`.
  - Render near root end (after `InspectorDrawer` / alongside `ArtifactPreviewDrawer` — read `App.tsx` around `:695-730` to place sibling at shell root level so fixed modal displays above layout cleanly): `{activeWorkflowRunDetailId && (<WorkflowRunDetailModal runId={activeWorkflowRunDetailId} zh={lang === 'zh'} onClose={() => setActiveWorkflowRunDetailId(null)} onChanged={() => void refreshAll()} onPreviewArtifact={(art) => { setActiveWorkflowRunDetailId(null); setDrawer({ kind: 'artifact', artifact: art }); }} />)}`.
  - Check z-index/overlay rendering: `.kdk-modal-backdrop` has `position: fixed; inset: 0; z-index: 80;` — `InspectorDrawer` is closed when opening modal from drawer so no overlap. Opening from Workflows tab has no drawer open.

- `InspectorDrawer.tsx` changes:
  - Add optional prop `onOpenWorkflowRunDetail?: (runId: string) => void` to `InspectorDrawerProps` and destructure in function params.
  - In `workflow_run` section (line ~422 header area): when `onOpenWorkflowRunDetail` provided render `<button type="button" class="pill-btn" onClick={() => onOpenWorkflowRunDetail(payload.run.runId)}>{lang === 'zh' ? '在运行控制台打开' : 'Open in Run Console'}</button>` — inspect header JSX around `:422-435` and place cleanly inside an action row without removing existing buttons (`onInspectRun` etc.).
  - In Inbox `payload.workflowApprovals.map` (line ~205–265): inside each approval card action row (where existing Approve / Redo / Reject buttons render — read exact lines `230-285` first) when `onOpenWorkflowRunDetail` provided render a small `<button type="button" class="pill-btn" ...>` `详情/控制台` calling `onOpenWorkflowRunDetail(item.runId)`. Do NOT alter existing approval buttons, their state, `decisions` logic or disabled conditions.

- [ ] **Step 1: Implement `WorkflowsWorkbench.tsx`, `App.tsx`, `InspectorDrawer.tsx` and verify**

Also grep `tests/` for `/legacy#workflows` or `旧版工作流页` or `WorkflowsWorkbench` pure/render tests and update any assertion expecting legacy link (`grep -rn "legacy#workflows\|旧版工作流页" tests/`).

Run:
- `npm run typecheck && npm run build`
- Targeted unit tests: `node --test dist/tests/unit/workflow-v3-model.test.js dist/tests/unit/dashboard-v3*.test.js dist/tests/unit/workflow*.test.js` (use shell existing globs)
- Full `npm test` and `npm run test:security` (or defer full run to Task 8 — run full `npm test` here too to catch UI regression early before review; ~40s).

Expected: typecheck & build 0 errors, targeted tests PASS, full suites 0 fail.

- [ ] **Step 2: Commit Task 7**

```bash
git add web/src/features/workflows/WorkflowsWorkbench.tsx web/src/App.tsx web/src/components/InspectorDrawer.tsx tests/
git commit -m "feat(dashboard): integrate four-tab v3 workflow workbench, version manager and run console links"
```

---

### Task 8: Full Regression, Independent Review, Docs, Deployment & Live Chrome Acceptance

**Files:**
- Modify: `docs/dev/bug-tracker.md` (register `BUG-038` overview + detail `Fixed` and verification record row), `docs/dev/roadmap.md` (Change log top row).
- Any test files fixed by intentional review fallout (none expected after full suites green).

- [ ] **Step 1: Full automated gates on final branch**

Run in worktree: `npm run typecheck`, `npm run build`, `npm test`, `npm run test:security`, `git diff --check`. Record exact `pass`/`fail`/`skipped` totals (sum `^ℹ pass` lines as done in previous plan). Verify all 4 new test files (`integration/workflow-hard-delete.test.js`, `unit/workflow-binding-preflight.test.js`, `integration/workflow-binding-preflight-api.test.js`, `unit/workflow-v3-model.test.js`) are listed in `scripts/run-tests.mjs`.

- [ ] **Step 2: Independent fresh-context whole-branch review (subagent)**

Run `review-package` script from `subagent-driven-development/scripts` for merge-base `main`..`HEAD`; dispatch fresh reviewer (`Agent` `subagent_type: "coder"`, model `kimi-code/kimi-for-coding`) using `code-reviewer.md` template with package path, spec & plan paths, Review Focus verbatim, and instruction for read-only review. Re-grade findings:
- Critical/Important → ONE fix pass with TDD (RED first, then fix, then run full `npm test` & `npm run test:security`), ledger `Final: fixed ...` lines; commit fixes.
- Minor → ledger `Final: minor (deferred): ...` lines for final message (never fix in pass); reviewer Declined-to-judge items get `Final: Ruling:` ledger entries.

- [ ] **Step 3: Docs update & commit**

Add `BUG-038` to `docs/dev/bug-tracker.md`: v3 工作流页缺少完整编辑/版本管理/删除接口、运行控制台与 v2 能力不完整且绑定未兼容新子 Agent 结构 → `Fixed` with files & root cause; verification row with final real test counts + live Chrome evidence. Add `2026-12-27` row to `docs/dev/roadmap.md` Change log. Commit docs on branch.

- [ ] **Step 4: Deploy branch build to local mac-m5 without merging source**

- Back up nothing in `~/.kestreldock` needed if we clean test runs & catalog carefully — still back up `workflow_catalog_versions` rows count via API (`GET /api/workflows` baseline list of workflowIds, baseline `GET /api/workflow-runs?limit=100` runIds and status, baseline threads/teams/schedules counts) to JSON file in `/tmp/kdk-wf-live-backup-<ts>/` for comparison.
- Copy worktree `dist/` to main repo gitignored `dist/` (saving old `dist` to `/tmp` backup), restart both services:
  - `pkill -f "kdk serve --host 0.0.0.0 --port 8790"` and `pkill -f "kdk web"`; start with exact original args & env PATH (`kdk serve` cwd `/Volumes/Data/Workspace`, `kdk web` cwd main repo — same commands used in previous deployment).
  - Verify Web root HTTP 200 serving new hashed `assets/app-*.js` and `GET /api/workflows` 200.

- [ ] **Step 5: Real Chrome Computer Use acceptance (`mcp__kimi-cu__js`, `tab.evaluate({ code })`, real `locator.click` for modal buttons, `window.confirm = () => true` stubbed for confirm dialogs)**

Open fresh Chrome tab `http://127.0.0.1:8787/`, click rail `工作流` button:

1. **Layout & legacy removal**: sub-tabs `目录与编辑`、`运行与审批`、`模板与导入导出`、`集群与工具` all visible; workbench contains ZERO links with `href` containing `/legacy`. Existing catalog workflows list loads (compare count with baseline API `GET /api/workflows`).
2. **New workflow full Studio create & publish**:
   - Click `新建工作流` → enter `e2e_wf_parity` name `验收工作流` → Studio opens inline (`返回` button present, no modal).
   - Edit `description` via label input, `tags` = `e2e,test`, `maxParallel` = `2`, `placement.scope` = `fleet_portable`; in `输入与输出 Schema` add a field `topic` type `string` required checked (or edit default `target` field to name `topic` via rename input — easier set existing `target` required checkbox on or add new `topic`).
   - Stage list: find first `worker_tool` stage or add `agent` stage via `+ agent` button → select stage in list → inspector `执行器/绑定` `<select>`: assert DOM `<optgroup label="子 Agent">` exists and `optgroup label="Role 蓝图"` exists, and `general-assistant` value NOT present as normal option. Choose `sub:builtin:coding/scout` via select setter + `change` event; verify model node now has `agentId === 'builtin:coding/scout'` and `roleId` absent (`JSON` mode toggle shows `"agentId": "builtin:coding/scout"` in textarea — switch JSON and back to Visual to prove Visual↔JSON roundtrip works and preserves data!).
   - Switch back to JSON mode briefly to test invalid binding save-then-publish-block: in JSON textarea set first `agent` node's `agentId` to `"general-assistant"`, switch back to Visual (parses OK — verify executor `<select>` displays warning legacy option `⚠ general-assistant`), click `保存草稿` → succeeds (notice shows 已保存草稿, version list has draft). Click `发布` on that draft version row (or `保存并发布` in Studio) → verify error notice contains `workflow_agent_not_subagent` and version `state` is still `draft` (NOT published!). Then use dropdown to select `sub:builtin:coding/scout` (or Role `role:general/researcher`), click `校验` (shows `validation.ok` pass / no binding issues) then `保存并发布` → success and version `state === 'published'`, `activeVersion` set. Leave Studio via `返回`.
3. **Version history, draft bump, rollback & non-active version delete**:
   - On catalog selected `e2e_wf_parity` versions list: find active published version row → click `编辑/查看` or `载入` → Studio opens with `version` bumped (not equal to published version, e.g. `1.0.1` if published `1.0.0`) → edit `description` → `保存草稿` → new draft appears in version list, original published version still unchanged. Close Studio.
   - Publish the new draft via row `发布` button → becomes active. Click `回滚` on previous published version → inline reason input fill `回归回滚` → confirm → active version back to previous version.
   - Click `删除` on non-active draft/deprecated version (create an extra `0.1.1` draft first if needed to have a clean non-active draft to delete without touching rollback target) → disappears from version list, and API `GET /api/workflows/e2e_wf_parity/versions` versions no longer includes it; active version `删除` button is `disabled`.
4. **Run launcher & rich Run Detail console + full approval**:
   - Create & publish a simple approval-gate workflow `e2e_wf_ap` via Studio or UI (fastest via Studio: `新建工作流` → delete default stage or keep + add `approval` stage with `approverPolicy` `any` and `dependsOn` empty → `保存并发布`; or import JSON template via `模板与导入导出` JSON textarea with `approval` node and `worker_tool` deterministic node then publish). Using `模板与导入导出` JSON import ALSO tests Import JSON feature: paste valid JSON for `e2e_wf_ap` with `approval` node `approverPolicy: 'any'` (copy shape from `office.approval_pipeline` template fetched via `GET /api/workflows/templates` in page fetch to guarantee valid schema!) → `导入到 Studio` → Studio opens with `workflowId` `e2e_wf_ap` → `保存并发布` → published. Confirm Templates gallery also rendered cards (switch tab check cards count > 0 and mini DAG present) before importing.
   - Go to `运行与审批` tab: select `e2e_wf_ap` in launcher, click `启动运行` → Run Detail modal opens automatically (`onOpenRunDetail` on start) OR click `查看详情` on newest run row.
   - In modal: verify `WorkflowDag` SVG nodes present, stage card shows `awaiting_approval` status chip, `StageApprovalForm` rendered. Fill `note` (`批准测试说明`), `decisions` JSON field (`{"review":"ok"}`), leave input_overrides empty → click `批准` → wait/reload until stage approved and run moves forward (either next stage runs or run finishes/awaits next — verify via API `GET /api/workflow-runs/:id` status changed from `awaiting_approval` and `approvalDecision.status === 'approved'` or run status succeeded/failed/running — assert approval took effect). Also test `取消运行` on a second started run if still non-terminal; verify `恢复运行` button disabled/enabled state matches status rules. Expand `事件时间线` `<details>` and `协作与 Blackboard` `<details>` → text non-empty; click `血缘` on an artifact if present.
   - From Inbox or run drawer: click `在运行控制台打开` (via opening drawer from chat or clicking workflow stepper if present, or check button exists in DOM via App drawer — open via rail `新建对话` then recent runs? Simpler: verify `InspectorDrawer` prop button by opening existing workflow_run drawer via `onInspectRun`? Only if convenient — main Inbox flow covered by unit/typecheck and prior Inbox tests; optionally open Inbox `📥 待我审批` rail button while a second run awaits approval → click `详情/控制台` button → verify modal opens with `runId` → cancel run from modal `取消运行` button!).
5. **Fleet & Bundle wizard**:
   - `集群与工具` tab: select `ops.workspace_check` (or any existing catalog workflow with readiness report) → click `查询 Fleet Readiness` → verify structured table/summary rows rendered (not only raw `<pre>`) and `原始 JSON` details present. Check `先预览（dry_run）` checkbox checked and click sync preview → result shown without writing.
   - `模板与导入导出` tab Bundle wizard: fetch an exported bundle JSON via page `fetch('/api/workflows/<existingId>/versions/<ver>/bundle?sanitize=true')` in page, stringify into Step 1 textarea → `检查 Bundle` → Step 2 shows manifest/issues and `conflict_policy` dropdown + `install_tools` checkbox → choose `bump_version` (or `rename_id` with unique override ID `e2e_wf_bundle_copy` via `override_workflow_id` input to avoid mutating existing workflow — use `override_workflow_id: 'e2e_wf_bundle_copy'` AND `conflict_policy: 'bump_version'`) → `执行导入` → Step 3 result shown and new `e2e_wf_bundle_copy` present in `GET /api/workflows` catalog. Clean it with `DELETE /api/workflows/e2e_wf_bundle_copy` after verifying no active runs.
6. **Delete whole workflow 409 guard then clean hard delete**:
   - Start another run of `e2e_wf_ap` that pauses at `awaiting_approval` (poll API until status `awaiting_approval`).
   - In `目录与编辑` select `e2e_wf_ap`, click `删除工作流` → verify error notice includes `workflow_runs_active` (or message about active runs) and run ID, and workflow still in catalog.
   - Cancel that run via `POST /api/workflow-runs/:id/cancel` (page fetch or modal Cancel button) → click `删除工作流` again → confirm → workflow gone from catalog list and `GET /api/workflows` no longer contains `e2e_wf_ap`; `GET /api/workflow-runs/:id` via page fetch still returns 200 with run snapshot! (Proves historical run preserved while catalog entry hard-deleted.)
7. **Cleanup to exact baseline**:
   - Delete remaining `e2e_` catalog workflows (`e2e_wf_parity`, `e2e_wf_bundle_copy`, any leftovers) via `DELETE /api/workflows/:id` (cancel any non-terminal runs of them first if 409).
   - Historical `workflow_runs` rows created by our `e2e_` test workflows remain in run history per product design — clean those test run rows so Runs list returns to baseline count WITHOUT violating product semantics (direct test cleanup only): stop `kdk web` and `kdk serve` briefly, run a Node script with `node:sqlite` opening `~/.kestreldock/state.sqlite` (verify actual sqlite path from `GET /api/groups` `user_roles_dir` parent + filename — find exact `sqliteDb` path via process or `config.ts` default `~/.kestreldock/state.sqlite` — check `ls ~/.kestreldock/*.sqlite*`) deleting from `workflow_run_events` and `workflow_artifacts` and `workflow_runs` ONLY rows where `run_id IN (SELECT run_id FROM workflow_runs WHERE workflow_id LIKE 'e2e_%')` — and delete `workflow_catalog_events` rows? Keep `version_deleted` audit events OR delete `workflow_catalog_events WHERE workflow_id LIKE 'e2e_%'` for clean test hygiene (test-only direct cleanup is fine); delete any workflow artifacts on disk under `~/.kestreldock/outputs/` ONLY for those specific test runIds if folder per run exists (check directory layout before removing anything — only remove exact run-id-named subdirectories verified to belong to those test runs; never bulk-delete `outputs/`!). Restart both services, verify `GET /api/workflow-runs?limit=100` `runs.length` and IDs equal baseline runIds set (no new leftover runs), `GET /api/workflows` IDs equal baseline workflowIds set, catalog versions events for existing workflows unchanged (note: we only added/removed `e2e_` workflows so existing catalogs untouched), Web HTTP 200. Close test tab via `tab.close()`.

- [ ] **Step 6: Final suites & ledger closeout, then branch finish choice**

Re-run `npm test` and `npm run test:security` after any final changes; `git diff --check`; run `task-done` for Task 8; invoke `superpowers:finishing-a-development-branch` and present 3 options (merge local main / push PR / keep branch) per skill. Note user previously asked to push after verification — still confirm merge/push choice at finish if not explicitly instructed for this branch (present 3 options with recommended local merge).
