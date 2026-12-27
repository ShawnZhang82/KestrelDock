# Dashboard Agent, Team, and Workflow E2E Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix every defect and usability gap confirmed by the Computer Use end-to-end test without changing public REST contracts.

**Architecture:** Consume `assembledContextText` inside `PiWorkerAdapter` and use pure frontend normalizers plus workflow lifecycle helpers shared by Preact components. Test pure code and fake-pi execution first, then run full suites and real Kimi Computer Use acceptance.

**Tech Stack:** TypeScript, Node test runner, Preact, Vite, Chrome/KimiCU.

**Spec:** `docs/superpowers/specs/2026-12-27-dashboard-agent-workflow-e2e-fixes-design.md`

## Global Constraints

- No new backend field and no public REST shape change.
- Context text must not be duplicated in `generic_agent`; `pi_worker` primary and graceful-synthesis prompts both include it when present.
- Publish never calls publish without a successful validate for that version.
- Custom display name persists through `description`; user/assistant labels come from message data.
- No Git commit/push unless requested; leave `outputs/` and unrelated worktrees untouched.

## Review Focus

- Team records lacking optional fields: canonicalizers must never emit `undefined` IDs; pinned by Task 2 tests.
- Switching from a loaded thread to another Agent chat: old thread ID and messages must clear; pinned by Task 2 reset helper test and Chrome test.
- Publish retry on an existing draft versus a validated/published version: PUT only for drafts, collision before writes for non-drafts; pinned by Task 3 tests.
- Validation failure and bundle wrapper input: never publish, preserve backend issue text, accept raw and wrapped bundle; pinned by Task 3 tests.
- Missing schedule run timestamps: display `-` rather than fabricated dates; pinned by Task 4 formatter test and Chrome.

---

### Task 1: Pass Agent Context to `pi_worker` Once

**Files:**
- Modify: `dispatcher/adapters/pi-worker.ts:443-526, 750-773`
- Test: `tests/unit/pi-worker-synthesis-and-loop.test.ts`
- Modify: `scripts/run-tests.mjs` (security allowlist if this suite is not already listed)

**Interfaces:**
- Consumes: `WorkerExecutionContext.assembledContextText` and existing `buildFrozenPrefixPrompt(...)`.
- Produces: `pi_userPrompt` helper or inline concatenation `frozen.userPrompt` + `\n\n` + context used in primary `-p` and synthesis `user.content`.

- [ ] **Step 1: Add failing fake-pi prompt tests**

Use the file's fake `pi` executable approach to capture `-p` argv. Pass `assembledContextText: 'PERSONA_MEMORY_MARKER_Lagoon42'`. Assert it appears exactly once in the primary prompt. Add a graceful-stop synthesis test (or direct synthesis-message helper test) asserting the synthesis user message also contains the marker once.

- [ ] **Step 2: Run and verify RED**

Run: `npm run build && node --test dist/tests/unit/pi-worker-synthesis-and-loop.test.js`
Expected: new tests fail because the marker is absent.

- [ ] **Step 3: Implement context consumption**

Compute `const piUserPrompt = ctx.assembledContextText ? `${frozen.userPrompt}\n\n${ctx.assembledContextText}` : frozen.userPrompt;` for `-p`. Append `ctx.assembledContextText` to the synthesis user content when present. Do not change `GenericAgentAdapter` (it already appends context).

- [ ] **Step 4: Verify GREEN and generic regression**

Run the pi-worker test plus `dist/tests/unit/pi-worker*.test.js` and `dist/tests/integration/reviewer-hardening.test.js` if relevant.
Expected: all pass, context marker not duplicated.

### Task 2: Normalize Chat, Agent Display, and Team Data

**Files:**
- Create: `web/src/lib/domain-normalizers.ts`
- Modify: `web/src/lib/api.ts`
- Modify: `web/src/App.tsx`
- Modify: `web/src/components/ConversationStage.tsx`
- Modify: `web/src/features/agents/AgentsWorkbench.tsx`
- Create: `tests/unit/dashboard-e2e-domain.test.ts`
- Modify: `scripts/run-tests.mjs` (add new test files to `SECURITY_TEST_FILES`)

**Interfaces:**
- Produces: `normalizeChatMessages(input: unknown): ChatMessageItem[]`, `normalizeTeamSummaries(input: unknown): TeamSummary[]`, `resolveThreadTargetAgent(thread: ChatThreadSummary): string | null`, `resetForAgentChat(): { activeThreadId: null; messages: [] }`, `agentDisplayName(agent: AgentSummary): string`.
- Consumes: existing App state and Agent form fields.

- [ ] **Step 1: Write failing normalizer/state tests**

Use the real wire messages (`senderRole`, `senderLabel`, numeric `id`) and Team (`teamId`, `coordinationMode`, `roleId`). Assert normalized `role`, numeric/string `id` compatibility, `senderLabel`, `targetId`, canonical `team.id/mode/members.role`. Assert `resetForAgentChat` clears a non-null old thread and messages, and `agentDisplayName` prefers `description` then `name` then `id`.

- [ ] **Step 2: Run and verify RED**

Run: `npm run build && node --test dist/tests/unit/dashboard-e2e-domain.test.js`
Expected: module-not-found failure.

- [ ] **Step 3: Implement canonicalizers and wire App/components**

- Extend `ChatMessageItem` with `senderRole`, `senderLabel`, `targetId`, numeric-compatible `id`; `TeamSummary` consumption uses normalized fields.
- `App` uses `normalizeChatMessages` after `sendChatMessage` and in `selectThread`, sets `selectedAgentId` from `resolveThreadTargetAgent`, and uses canonical teams via `normalizeTeamSummaries` (both initial load and refresh).
- `selectThread` resolves target from the current `threads` list.
- `onChatWithAgent` sets `...resetForAgentChat()` and `selectedAgentId`, then `setWorkbench('chat')`.
- `ConversationStage` renders class `m.role` and label `m.role === 'user' ? 'You' : (m.senderLabel ?? m.targetId ?? selectedAgentId)`.
- `AgentsWorkbench` maps `editName` from `ag.description ?? ag.name ?? ''`, submits `description: editName.trim()` (no `name` field), and renders `agentDisplayName` in the list and card header.

- [ ] **Step 4: Verify focused tests and web typecheck**

Run build, the domain test, existing `dashboard-v3-*` tests, and `npm run typecheck:web`.
Expected: all pass.

### Task 3: Repair Workflow Validation, Publishing, Version Choice, Bundles, and Inbox

**Files:**
- Create: `web/src/features/workflows/workflow-actions.ts`
- Modify: `web/src/lib/api.ts`
- Modify: `web/src/features/workflows/WorkflowsWorkbench.tsx`
- Modify: `web/src/App.tsx`
- Modify: `web/src/components/InspectorDrawer.tsx` (only if needed for run version display)
- Create: `tests/unit/dashboard-e2e-workflow.test.ts`

**Interfaces:**
- Produces:
  - `unwrapWorkflowValidation(res: unknown): { ok: boolean; issues: Array<{ path?: string; message: string }> }`
  - `resolveWorkflowRunVersion(wf: WorkflowCatalogSummary): string`
  - `saveAndPublishWorkflowDraft(api: WorkflowPublishApi, workflowId: string, version: string, doc: WorkflowDefinitionDoc): Promise<void>`
  - `unwrapBundleInput(text: string): unknown`
  - `resolveWorkflowPinnedVersion(run: WorkflowRunSummary): string`
- `WorkflowPublishApi` methods: `getWorkflowVersions`, `createWorkflowDraft`, `updateWorkflowDraft`, `validateWorkflowVersion`, `publishWorkflowVersion`.

- [ ] **Step 1: Write failing lifecycle tests**

Test:
1. `{validation:{ok:true,issues:[]}}` unwraps to `ok:true`; `{validation:{ok:false,issues:[...]}}` keeps message.
2. `resolveWorkflowRunVersion({activeVersion:'1.0.0',latestVersion:'1.0.1',states:{'1.0.0':'published','1.0.1':'draft'}})` returns `'1.0.0'`; draft-only workflow returns latest draft for Studio display, and run start only allows `states[version] === 'published'`.
3. New draft call order `list → create → validate → publish`.
4. Existing `draft` call order `list → update(PUT) → validate → publish`.
5. Existing `validated` resumes at `publish` without writes; `published` collision throws before writes and never calls publish.
6. Validation `ok:false` stops before publish and includes issue message.
7. `unwrapBundleInput` unwraps `parsed.bundle` from wrapper JSON and leaves inner bundle unchanged.
8. `resolveWorkflowPinnedVersion({runId:'x',pinnedVersion:'1.0.0'})` returns `'1.0.0'`.

- [ ] **Step 2: Run and verify RED**

Run: `npm run build && node --test dist/tests/unit/dashboard-e2e-workflow.test.js`
Expected: module-not-found failure.

- [ ] **Step 3: Implement API methods and pure helpers**

Add API methods using real REST routes: `getWorkflowVersions` (`GET /api/workflows/:id/versions`), `updateWorkflowDraft` (`PUT /api/workflows/:id/versions/:ver`, body `{definition}`), `validateWorkflowVersion` (`POST .../validate`, body `{}`). Fix `apiJson` error handling to include `issues[].message` when `error.message` is absent. Extend `WorkflowRunSummary` with `pinnedVersion` and `WorkflowCatalogSummary` with `activeVersion`/`states`.

- [ ] **Step 4: Wire components**

- `handleValidateDraft` uses `unwrapWorkflowValidation`.
- `handleSaveAndPublish` delegates to `saveAndPublishWorkflowDraft`, sets notices, and only refreshes on success.
- `activeVersion` uses `resolveWorkflowRunVersion(activeWf)`; `handleStartRun` refuses non-published selected versions with an actionable notice.
- Export link uses `${base}/bundle?download=1`.
- Import/inspect use `unwrapBundleInput`.
- `App` renders `InspectorDrawer` with an inbox payload rebuilt from current `pendingApprovals`, `pendingWriterTasks`, and `openIncidents` when `drawer.kind === 'inbox'`.
- Run detail label uses `resolveWorkflowPinnedVersion(run)` or equivalent in `InspectorDrawer`.

- [ ] **Step 5: Verify focused tests and typecheck**

Run build, both new test files, existing `dashboard-v3-*` tests, and `npm run typecheck:web`.
Expected: all pass.

### Task 4: Close From-Scratch Creation and Remaining UI Gaps

**Files:**
- Modify: `web/src/features/workflows/WorkflowsWorkbench.tsx`
- Modify: `web/src/features/agents/AgentsWorkbench.tsx`
- Modify: `web/src/App.tsx`
- Test: `tests/unit/dashboard-e2e-domain.test.ts` (pure `buildNewWorkflowDefinition` and `isAgentOptionAvailable` functions in `domain-normalizers.ts`)

**Interfaces:**
- Produces: `buildNewWorkflowDefinition(workflowId: string, name: string): WorkflowDefinitionDoc` and `isAgentOptionAvailable(agent: AgentSummary): boolean` (`effective_enabled !== false`).

- [ ] **Step 1: Add failing tests**

Assert `buildNewWorkflowDefinition('kdk.demo','Demo')` produces a valid `schemaVersion:1` draft with `coding/scout` single Agent stage and required `brief` input; `isAgentOptionAvailable` is false only for `effective_enabled === false`.

- [ ] **Step 2: Run and verify RED, then implement**

Implement pure functions first and run focused test to GREEN.
Then:
- Add `+ 新建工作流` button and inline form in Workflows Workbench. `handleCreateNewWorkflow` creates draft `1.0.0`, refreshes, selects the new `workflowId`, and opens Studio after definition load. Handle `workflow_version_exists` by showing the version-conflict message without overwriting.
- `handleStartRun` only starts `states[activeVersion] === 'published'`.
- Disable/filter `effective_enabled === false` in Team member chips and Schedule target combobox. In `handleCreateTeam`, filter selected member IDs to enabled Agents and require at least one valid member.
- Schedule cards render `cronExpr`, enabled/paused state, `nextRunAt`, and `lastStatus` (`-` when null).

- [ ] **Step 3: Run focused tests and typecheck**

Run build, all three new test files, existing Dashboard tests, and web typecheck.
Expected: all pass.

### Task 5: Full Verification, Docs, Review, Deployment, and KimiCU E2E

**Files:**
- Modify: `docs/dev/bug-tracker.md`, `docs/dev/roadmap.md`, `scripts/run-tests.mjs` (ensure all new regression files in allowlist).

- [ ] **Step 1: Register fixes and run full suites**

Add BUG-029 onward for grouped root causes with honest verification status. Run `npm test && npm run test:security && git diff --check` in a short-path worktree and update records to actual counts.

- [ ] **Step 2: Independent review**

Review the complete diff for context duplication, Team ID handling, draft update flow, and delete lifecycle. Fix Critical/Important findings with RED→GREEN tests.

- [ ] **Step 3: Deploy and run real Kimi Computer Use acceptance**

Apply deliverables to `main`, run standard full suites there, restart KDK/Web, then use KimiCU `mcp__kimi-cu__js` on `http://127.0.0.1:8787/`:
1. Scout two-turn memory and reload: user bubble has user style and label `You`, assistant uses original sender; reopen thread labels unchanged.
2. New custom Agent `custom_kdk_ui_regression` with display name and `coding/scout` (`pi_worker`): display name persists; memory entry `Lagoon-42` is recalled in chat (proves pi context).
3. Workbench `发起对话` from a loaded thread shows empty new chat and posts into a new `threadId`.
4. Create a Team, verify combobox option value equals `teamId`, run Team chat, delete Team.
5. Create new Workflow from scratch, Studio validate passes, publish succeeds, active version published, run from UI, Action Inbox approval then card disappears dynamically, run detail shows `pinnedVersion` and artifact preview.
6. Bundle raw export download roundtrip precheck passes. Schedule card shows Cron/status/next run; disabled options absent/disabled.
7. Custom Agent delete confirm cancellation and acceptance.

- [ ] **Step 4: Cleanup and final state**

Execute the documented REST cleanup plus backup/transaction cleanup for any remaining active test workflow IDs, verify API counts zero, delete temporary files, close the KimiCU test tab, and verify `git status` contains only intended changes and pre-existing `outputs/`.
