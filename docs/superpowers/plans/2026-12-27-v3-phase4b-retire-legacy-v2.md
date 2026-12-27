# Phase 4B (P4-D): Retire Legacy v2 Dashboard Code, Routes and Tests — Implementation Plan

**Spec**: `docs/superpowers/specs/2026-12-27-v3-full-parity-replace-v2-design.md` (§4 P4-D, §3 items 1–2, §6.1, G5)
**Operator sign-off**: Operator reviewed Phase 4A in browser (iterated pagination default 10, workflow tabs, project tabs) and explicitly instructed `继续phase4后续阶段开发`.
**Branch**: `phase4b-retire-v2` from local `main` (`960a28a`), merged back to local `main` after full verification. Never `git push` unless explicitly requested.

## Global Constraints

- `/legacy` and `/legacy/` (`GET`/`HEAD`) return `302` `Location: /` (bookmark redirect, never legacy HTML).
- `/` and `/index.html` serve compiled Vite `dist/web` (`web/index.html` root `<div id="root">`); when Vite dist is missing they return `503` with plain message `Dashboard v3 assets not built. Run npm run build.` (`HEAD` body empty). `/v3` and `/v3/` → `302` `/`; `/v3/*` static serving preserved.
- `KESTRELDOCK_FAVICON_SVG` exported from `dispatcher/web/static-assets.ts`; `server.ts` never imports `./ui.js`.
- `dispatcher/web/ui.ts` and `dispatcher/web/ui/` deleted; no compiled `dist/dispatcher/web/ui*` after clean build; no backend imports from `dispatcher/web/ui*`.
- `web/src` contains zero `/legacy` hrefs/references and zero legacy i18n keys (`legacyLink`, `phasePreviewNote`, `openLegacyWorkbench`); Settings has only `models | workers | mcp` tabs (no `projects` tab, no `/legacy#nodes` link); Fleet has no legacy link; topbar has no legacy link; fleet nav label aligned to spec `节点与运维`.
- Do not delete valuable non-UI domain/service test coverage: for mixed test files remove only legacy HTML/JS string assertions/VM client-script blocks and preserve API/domain assertions. Never touch live user data (no real threads/workflows/keys modified).
- TDD on every production behavior change: write/change test first, run and watch it fail for expected assertion reason (avoid TS type errors blocking RED by casting new options until implemented), implement minimal code, run and watch pass, then run task test command.

### Task 1: Retire `/legacy` HTML serving, add 503 missing-assets response, relocate favicon, delete `dispatcher/web/ui*`, and mechanically decouple legacy tests

**Why coupled**: `tsconfig.json` compiles `dispatcher` and `tests` together; deleting `dispatcher/web/ui*` before removing test imports breaks `tsc` and prevents building `dist/web`. Therefore mechanical test decoupling belongs in the same task/commit as deleting `ui*`.

**Files**:
- Modify: `dispatcher/web/server.ts`, `dispatcher/web/static-assets.ts`, `scripts/run-tests.mjs`
- Delete: `dispatcher/web/ui.ts`, `dispatcher/web/ui/**`, `tests/unit/web-ui-modularization.test.ts` (pure legacy shell string tests — verify/remove from `SECURITY_TEST_FILES` if listed)
- Tests to edit (remove legacy `ui*` imports, legacy HTML/script-only `it`/`test`/`describe` blocks and fake-DOM legacy script blocks; replace `/legacy` fetches with `/legacy` 302 or `GET /` v3 HTML / REST API assertions while KEEPING all non-UI backend domain/API tests in those files):
  - Unit: `tests/unit/p0-review-hardening.test.ts`, `p28-role-first-and-fallback.test.ts`, `p29-layered-readiness.test.ts`, `p35-agent-scheduler.test.ts`, `p37-blackboard-and-delegation.test.ts`, `p38-agent-teams-and-arena.test.ts`, `p39-agent-full-customization.test.ts`, `p40-agent-workflow-synergy.test.ts`, `p40-review-bugfixes.test.ts`, `dashboard-v3-phase4a-work-fleet.test.ts`
  - Integration: `tests/integration/external-workers.test.ts`, `mcp-pool.test.ts`, `p16-v4-three-gate-workflow.test.ts`, `p20-fleet-and-bulk-bind.test.ts`, `p22-probing-and-pi-proxy.test.ts`, `p27-observability.test.ts`, `projects.test.ts`, `release-updater.test.ts`, `p17-hub-node-switcher-and-fleet.test.ts`, `web.test.ts`, `p25-cli-worker-circuit-breaker.test.ts`, `p24-workflow-fleet-sync-api.test.ts`, `p14-agent-ops-ui.test.ts`, `p18-dashboard-control-plane-v2.test.ts`
  - Leave unrelated matches untouched: `tests/unit/deployment-profile.test.ts` (`/legacy SSH/SCP`), `tests/unit/role-skills.test.ts` (`legacy_role`).
- Test files for this task: `tests/integration/p41-dashboard-v3.test.ts`, `tests/unit/dashboard-v3-retire-legacy.test.ts` (new, added to `SECURITY_TEST_FILES`)

**Steps**:
1. Write RED tests in `p41-dashboard-v3.test.ts` (already done and verified failing: `/legacy` 200 !== 302; `ui.ts` exists true !== false):
   - `/legacy` and `/legacy/` `{ redirect: 'manual' }` → 302 `location: '/'`, body lacks `openDashboardV3Link`.
   - `/` HTML has `<div id="root">` and lacks `openDashboardV3Link`.
   - `/favicon.svg` 200 `image/svg+xml` starting `<svg`.
   - Second server with `{ dashboardDistDir: missingPath } as WebServerOptions` → `GET /` and `GET /index.html` 503 matching `Dashboard v3 assets not built. Run npm run build.`; `HEAD /` 503 empty body; `/legacy` 302 `/`; `/v3` 302 `/`.
   - New `dashboard-v3-retire-legacy.test.ts` asserts `ui.ts`/`ui/` absent, `server.ts` has no `./ui.js`/`renderDashboardHtml`, `static-assets.ts` exports `KESTRELDOCK_FAVICON_SVG`, and no `dispatcher/**/*.ts` imports legacy ui modules. Added `'unit/dashboard-v3-retire-legacy.test.js'` to `SECURITY_TEST_FILES`.
2. Mechanical test decoupling (before building):
   - For every listed test file, inspect usages around `render*` imports / `fetch(.../legacy)`. Remove `web/ui` imports and delete ONLY pure legacy HTML/JS string `test`/`it` blocks or legacy script VM helpers that are no longer referenced (remove unused helper functions/imports so `tsc` has zero unused locals if enabled — check tsconfig `noUnusedLocals`).
   - For integration tests fetching `/legacy` to get `<script>` or markup but also running backend API assertions in the same `it`: replace legacy fetch with `GET /` asserting `<div id="root">` (or `/legacy` 302) and drop the inline-script regex/syntax blocks, keeping all HTTP API assertions and server assertions intact.
   - In `dashboard-v3-phase4a-work-fleet.test.ts` replace `fs.readFileSync('dispatcher/web/ui/views/workflows.ts')` v2 parity assertion with v3-only assertion on `web/src` workflow API usage (and `ui/views` absent).
   - Delete `tests/unit/web-ui-modularization.test.ts`; remove `'unit/web-ui-modularization.test.js'` from `scripts/run-tests.mjs` if present.
3. Implement server GREEN (already scripted in implementation steps):
   - Move `KESTRELDOCK_FAVICON_SVG` verbatim into `static-assets.ts` and export; `server.ts` imports `DASHBOARD_V3_CSP, KESTRELDOCK_FAVICON_SVG, resolveWebDistDir, serveDashboardV3Static` from `./static-assets.js`, drops `./ui.js`.
   - `WebServerOptions.dashboardDistDir?: string` stored on instance; `/legacy` + `/legacy/` GET/HEAD → 302 `Location: /` empty body; missing Vite dist for `/` or `/index.html` → 503 HTML with `Dashboard v3 assets not built. Run npm run build.` (`Content-Security-Policy: DASHBOARD_V3_CSP`, empty body on HEAD); `/v3` redirect and `/v3/*` static unchanged.
   - Delete `dispatcher/web/ui.ts` and `dispatcher/web/ui/`. Run `npm run clean && npm run build` and `npm run typecheck`.
4. Run targeted verification: `node --test` on `p41-dashboard-v3`, `dashboard-v3-retire-legacy`, and every modified legacy-coupled test file (all must pass; record summary). Commit Task 1 changes + plan amendment.

Expected: clean build succeeds without `ui*`, `dist/dispatcher/web/ui*` absent, targeted tests pass. Commit: `refactor(web): retire legacy v2 UI shell routes and decouple tests`.

### Task 2: Remove frontend `/legacy` links, Settings `projects` tab, unused legacy i18n, and legacy copy

**Files**:
- Modify: `web/src/App.tsx`, `web/src/features/settings/SettingsWorkbench.tsx`, `web/src/features/fleet/FleetWorkbench.tsx`, `web/src/lib/i18n.ts`, `web/src/features/chat/OmniComposer.tsx`, `web/src/features/workflows/WorkflowsWorkbench.tsx`, `web/src/features/workflows/WorkflowRunConsole.tsx`

**Steps**:
1. Append frontend assertions to `tests/unit/dashboard-v3-retire-legacy.test.ts` in a second `test(...)` block: every `web/src/**/*.{ts,tsx}` file contains zero `/legacy`, zero `legacyLink`, zero `phasePreviewNote`, zero `openLegacyWorkbench`, and no `<a` legacy links; `SettingsWorkbench.tsx` `SettingsTab` union is `'models' | 'workers' | 'mcp'` with no `['projects',` tab entry; `i18n.ts` `wbFleet` zh value is `'节点与运维'`. Rebuild and run `node --test dist/tests/unit/dashboard-v3-retire-legacy.test.js` — watch the new block fail while Task 1 block still passes (RED).
2. Edit frontend:
   - `App.tsx`: remove `<a class="pill-btn" href="/legacy">` line; remove `projects={projects}` prop on `<SettingsWorkbench>`.
   - `SettingsWorkbench.tsx`: remove `projects: ProjectSummary[]` prop and `ProjectSummary` import; `SettingsTab = 'models' | 'workers' | 'mcp'`; remove `projects` entry in tab list and `{tab === 'projects' && ...}` block (including `/legacy#nodes` link); remove now-unused `gateway`, `newProjId`, `newProjPath` state, `handleAddProject`, `getGateway()` from `loadSettingsData`, and topbar `高级编辑 (旧版) ↗` `<a href="/legacy#backends">` link.
   - `FleetWorkbench.tsx`: remove `旧版运维页 ↗` `<a href="/legacy#nodes">`.
   - `i18n.ts`: remove `legacyLink`, `phasePreviewNote`, `openLegacyWorkbench` from zh and en dictionaries; change zh `wbFleet` from `'算力集群'` to `'节点与运维'` (spec §1 6-workbench naming). Check no remaining usages via `npm run typecheck`.
   - Clean user-visible copy pointing users to legacy: `OmniComposer` arena hint → `'请先在「智能体与团队 → 团队」创建至少 2 个团队'`; `WorkflowsWorkbench` subtitle → `'完成工作流编辑、版本发布/回滚/删除、运行审批与导入导出'`; `WorkflowRunConsole` legacy agentId hint → `'该版本绑定了非子 Agent 的兼容 agentId（仍可运行）；重新编辑发布时请改用子 Agent 或 Role。'`.
3. Run `npm run typecheck` and rebuild tests (`npm run build`) then `node --test dist/tests/unit/dashboard-v3-retire-legacy.test.js` and also remove/verify the other frontend `/legacy` UI assertions in Task 3.

Expected: typecheck + retire-legacy unit test pass. Commit: `feat(web): remove all legacy links, settings projects tab, and legacy i18n`.

### Task 3: Audit migrated test diffs for preserved domain coverage, security allowlist integrity, and full-suite gate

**Files**: tests migrated in Task 1, `scripts/run-tests.mjs` (`SECURITY_TEST_FILES`), `tests/unit/module-boundaries.test.ts` (verify no `web/ui` rules — already checked clean).

**Steps**:
1. Review `git show --stat HEAD~1` and diffs of each migrated test file from Task 1: verify NO valuable backend domain/service/API assertions were deleted only because they sat near a legacy HTML assertion. If any domain check was dropped and lacks equivalent coverage elsewhere, restore it as a direct REST/core API test (RED: temporarily break target behavior mentally? Use genuine assertion against live server — run and verify pass on real backend). Also verify `web-ui-modularization.test.ts` removal is listed in ledger as intentional pure-legacy-shell removal.
2. Verify `SECURITY_TEST_FILES` integrity: run `node -e` script asserting every entry in `SECURITY_TEST_FILES` maps to an existing file under `dist/tests/` after `npm run build`, and that `scripts/run-tests.mjs` no longer lists `web-ui-modularization`. Check `tests/unit/scripts/run-tests` (`scripts/run-tests.test.mjs`) passes (`node --test scripts/run-tests.test.mjs`).
3. Run full `npm test` (on branch BEFORE Task 4 docs? Task 2 not merged yet if doing Task 3 after Task 2 — order Tasks 1 → 2 → 3 so frontend `/legacy` test expectations also pass in full suite). Expected: `npm test` all pass with expected skips. Run `npm run test:security` — all pass.

Expected: `npm test` and `npm run test:security` both exit 0. Commit any audit fixes: `test: verify legacy test migration coverage and security gate`.

### Task 4: Update user/dev docs for 6 v3 workbenches and close v3-replace-v2 roadmap

**Files**:
- `docs/user/dashboard-guide.md`, `docs/user/dashboard-guide.zh-CN.md` (check exact filenames via `ls docs/user/`)
- `docs/dev/roadmap.md`, `docs/dev/bug-tracker.md`, `docs/dev/V3_V2_PARITY_CHECKLIST.md`
- `README.md`, `README.zh-CN.md`, `docs/ARCHITECTURE.md` and any other operational docs referencing `/legacy` or `dispatcher/web/ui` (leave `docs/superpowers/` specs/plans and historical release changelogs intact as historical records).

**Steps**:
1. Grep `README.md README.zh-CN.md docs/user docs/ARCHITECTURE.md docs/dev` for `/legacy`, `renderDashboardHtml`, `dispatcher/web/ui`, `旧版 v2` — list operational vs historical hits.
2. Rewrite/update operational docs:
   - Dashboard guide (zh + en): describe the 6 top-level workbenches (`对话`, `任务与工作`, `工作流`, `智能体与团队`, `模型与设置`, `节点与运维`) and their tabs/subfeatures including agent layers (日常助手/子 Agent/Role 蓝图/团队/定时/运行与质量), workflow tabs + Studio + versions + runs + templates + fleet, task/session table lists with pagination (default 10) and project tabs, model/worker/MCP editors, fleet 4 tabs, pagination default 10, and note v2 retired (`/legacy` is a bookmark 302 redirect to `/`; if Vite dist not built `/` returns 503 instructing `npm run build`). No `/legacy` how-to instructions.
   - `roadmap.md`: add completed entry for Dashboard v3 full parity & v2 retirement (Phases 1, 2, 3, 4A, 4B) with commit SHAs (check `git log --oneline` for actual SHAs).
   - `bug-tracker.md`: check whether Role `mcp_tools` widening, MCP `cwd` wipe, fake L3 label are already logged; if not, add entries under next available BUG-0xx numbers following existing format.
   - `V3_V2_PARITY_CHECKLIST.md`: update top status banner to P4-Checkpoint passed and P4B completed (note recent UX changes: tasks/sessions paginated tables default 10, workflows selector as tabs, projects selector as tabs, Settings reduced to 3 tabs).
   - `README*` and `ARCHITECTURE.md`: replace old dashboard `/legacy` or `web/ui` operational references with v3 architecture (`web/` Vite+Preact source → `dist/web/` bundle served at `/`, `/v3` redirect).
3. Grep operational docs again to confirm zero active instructions to open `/legacy`.

Expected: operational docs accurate, no legacy instructions. Commit: `docs: update dashboard guide, roadmap, and architecture for v3-only dashboard`.

### Task 5: Full clean rebuild, test suites, security gate, local merge to `main`, service restart and 6-workbench browser E2E

**Steps**:
1. On branch `phase4b-retire-v2`: `npm run clean && npm run build` and `npm run typecheck`.
2. Run `npm test` and `npm run test:security` — all groups pass (record pass counts and expected skips). Verify `dist/dispatcher/web/ui*` absent (`test ! -e dist/dispatcher/web/ui.js && test ! -d dist/dispatcher/web/ui`).
3. Commit any remaining fixes on branch, merge into local `main` (`git checkout main && git merge --no-ff phase4b-retire-v2` — verify no conflicts; working tree must not include `outputs/`). Delete feature branch after merge (`git branch -d phase4b-retire-v2`). Run `npm run clean && npm run build` on merged `main` so `dist` matches `main` cleanly.
4. Restart local `kdk web` on port 8787 using safe listener PID only (do not touch `kdk serve` on 8790): verify `GET /` 200 with no `legacyLink` in bundle and serves v3 HTML, `GET /legacy` returns `302` `Location: /`, `GET /v3` `302` `/`, `GET /favicon.svg` `200`.
5. Real Chrome CDP E2E across all 6 workbenches (`对话`, `任务与工作`, `工作流`, `智能体与团队`, `模型与设置`, `节点与运维`): click each rail button, verify workbench container renders and 0 JS exceptions, verify topbar has no `/legacy` link (`document.querySelector('a[href*="/legacy"]') === null`), Settings has exactly 3 tabs (`模型池`, `外部 Worker`, `MCP`), and opening `/legacy` navigates to `/` and renders v3. Do NOT push to GitHub.

## Review Focus

- Fallback safety: missing Vite dist can never fall back to legacy HTML or leak legacy inline-script CSP; `/legacy` 302 never serves HTML; `/assets` traversal/symlink protections still intact.
- Domain test coverage preservation: in Task 3, ensure non-UI domain/API assertions in mixed test files were NOT accidentally deleted along with legacy HTML string assertions; check diff for suspiciously large deletions of non-UI test cases and verify any dropped domain coverage has equivalent API/model tests.
- Security gate integrity: `SECURITY_TEST_FILES` entries must all exist after build; no security assertions (key preservation, secret masking, role mcp_tools whitelist) lost silently.
- Settings cleanup: removing `projects` tab must not break `requestedTab` navigation from Role capability binding jump (`tab: 'models'`) or `App.tsx` props/types.
- User data safety: live verification must not delete user sessions/projects/workflows/threads; any temp E2E fixtures cleaned up.
