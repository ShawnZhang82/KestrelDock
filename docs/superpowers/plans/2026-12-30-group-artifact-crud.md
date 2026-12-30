# 群聊版本化产出物 + 多轮 CRUD Implementation Plan

**Spec:** `docs/superpowers/specs/2026-12-30-group-artifact-crud-design.md`

**Goal:** Make every `all_discuss` summary attach a versioned artifact file card, run follow-up discussion/CRUD on the current artifact's full text, and deliver HTML directly from the spec file without re-discussing.

### Task 1: `group-artifact-store.ts` + thread meta persistence
- Files: Create `dispatcher/core/group-artifact-store.ts`; modify `dispatcher/core/store/schema.ts`, `dispatcher/core/store/team-repository.ts`, `dispatcher/core/state-store.ts`; test `tests/unit/group-artifact-store.test.ts` (new).
- Steps:
  - [ ] Write failing tests for `classifyGroupArtifactIntent`, `writeSpecVersion` (canonical + `versions/plan-vN.md`), `snapshotTargetVersion` (immutable snapshots), `buildArtifactFileAttachment` (thread artifact URL with inline preview for html/md), and store `getThreadArtifact`/`setThreadArtifact` preserving `policy` and `discussion_rounds`.
  - [ ] Run to verify fail; implement module, schema columns/migrations, repository & StateStore methods; run to verify pass.

### Task 2: Thread artifact download route
- Files: Modify `dispatcher/web/routes/teams.ts`; test route inside `tests/unit/group-artifact-store.test.ts` using `handleTeamsRoutes` with fake req/res ctx.
- Steps:
  - [ ] Write failing route tests: 200 for recorded `versions/plan-v1.md` snapshot with markdown content and inline header; 404/400 for `../../etc/passwd` or unlisted arbitrary path outside versions/active.
  - [ ] Implement `GET /api/agent-chat/threads/:threadId/artifact-file` before generic `/threads/:id` match in `teams.ts`; verify pass.

### Task 3: Orchestrator intent-driven artifact flow
- Files: Create `dispatcher/core/group-artifact-flow.ts`; modify `dispatcher/core/group-chat-orchestrator.ts` (delegate `all_discuss` branch, `RunGroupTurnOptions.artifactWorkspaceDir`, pass closure helpers); modify `dispatcher/core/agent-team-service.ts` (deps `resolveArtifactWorkspaceDir`, `startGroupTurn` passes `artifactWorkspaceDir`, `getGroupConfig` returns `activeArtifact`) and `dispatcher/core/dispatcher.ts` (wire workspace dir resolver).
- Steps:
  - [ ] Write failing tests in `tests/unit/group-artifact-flow.test.ts` using real `StateStore` and temp `artifactWorkspaceDir`:
    1. Fresh discussion (2 rounds) produces `plan.md` v1 + `versions/plan-v1.md` and summary bubble with card + `artifactVersion: 1` + `artifactStage: 'discussion'`, `purpose: 'execute'` never called.
    2. Direct deliver with existing `plan.md` v1 (contains unique clause after char 600): ZERO `discussion` purpose calls, `execute` prompt contains full spec unique tail clause, executor writes `tetris.html` in workspace -> snapshot `versions/tetris-v2.html`, thread artifact updated to `tetris.html` stage `delivery` v2, summary bubble has card that route serves 200.
    3. Spec CRUD modify on `plan.md`: prompt injects full spec text, produces v2 preserving unchanged clause, summary card is `plan-v2.md` and v1 snapshot unchanged.
    4. Target CRUD modify on `tetris.html`: no `discussion` calls, executor edits `tetris.html` in workspace -> v3 snapshot created, v2 snapshot unchanged, summary card opens v3 bytes.
    5. `artifact_query` returns answer without version bump and summary still carries current artifact card.
  - [ ] Implement `group-artifact-flow.ts` and wire into orchestrator replacing old inline `all_discuss` block (keeping `parsePlanAssignments`/`topoBatches` passed or imported type-safely). Verify old multi-round tests (`group-chat-orchestrator.test.ts`, `group-live-progress.test.ts`) still pass (adjust only expectations that intentionally changed from text-only summary to summary+spec-file, e.g. pure-discussion final step still uses `purpose: 'plan'` directReply so content assertions hold).

### Task 4: Frontend active artifact chip + full checks + live E2E
- [ ] Add `activeArtifact` to `GroupConfigView` and small chip in `GroupChatBar`; run `npm run typecheck` and UI model tests.
- [ ] Run full `npm test` (expect exit 0, fail 0).
- [ ] Restart local `serve` and `web` services; run real multi-step live test in「测试团队」group thread (or a fresh test group thread to avoid cluttering): (a) fresh discussion -> `plan-v1.md` card on summary; (b)「基于方案生成可执行 HTML」-> skip discussion, generates HTML from spec file full text with spec card/snapshot; (c)「把标准档 DAS 改成 115ms」-> modifies current HTML new version card; verify each card's preview/download URL returns HTTP 200 and report results.
