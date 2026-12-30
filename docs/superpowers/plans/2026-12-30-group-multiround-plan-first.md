# 群聊多轮互评收敛 + 先方案后交付 Implementation Plan

**Goal:** Make `all_discuss` run configurable 1–3 discussion-only rounds (default 2) with coordinator consensus checks and plan-confirmed on-demand deliverables.

**Spec:** `docs/superpowers/specs/2026-12-30-group-multiround-plan-first-design.md`

## Global Constraints

- Discussion rounds must use `purpose: 'discussion'` and carry explicit prompt ban on producing files/code; local members use `completeText` no-tool path.
- Consensus checks use `purpose: 'consensus'` (`completeText` for local members) returning strict JSON `{ consensusReached, openIssues, convergedPlan }`.
- Default `discussionRounds` is `2`, valid range integer `1..3`; thread-scoped only.
- No `git commit` / `git push`.

### Task 1: Storage + service + HTTP routes for `discussionRounds`
- Files: `dispatcher/core/store/schema.ts`, `dispatcher/core/store/team-repository.ts`, `dispatcher/core/state-store.ts`, `dispatcher/core/agent-team-service.ts`, `dispatcher/web/routes/teams.ts`.
- Steps:
  - [ ] Add failing store/service assertions in `tests/unit/group-chat-store.test.ts` (default 2, persist 3, invalid 0/4/1.5 rejected, policy preserved).
  - [ ] Add `discussion_rounds INTEGER` DDL + PRAGMA migration in `schema.ts`; repository `getDiscussionRounds`/`setDiscussionRounds` + `getGroupConfig`/`replaceGroupMembers` support; `StateStore` delegates.
  - [ ] `saveGroupConfig` + `startGroupTurn` `discussionRounds` validation/persistence; routes accept `discussion_rounds` (validate integer 1..3).
  - [ ] Build & run `group-chat-store.test.js` + `review-v014-p46-hardening.test.js` PASS.

### Task 2: Orchestrator multi-round plan-first flow + pure-text purpose routing
- Files: `dispatcher/core/group-chat-orchestrator.ts`, `dispatcher/core/agent-team-service.ts` (`GroupRunPurpose` list and `'discussion'` fallback).
- Steps:
  - [ ] Add failing tests in `tests/unit/group-chat-orchestrator.test.ts` covering: default 2 rounds no-execute pure discussion with early consensus after round 2; consensus after round 1 skips round 2; `delegate` action triggers execute tasks only after discussion; `discussionRounds: 1` runs one proposal + direct summary. Update `group-live-progress.test.ts` to pass `discussionRounds: 1`.
  - [ ] Implement `'discussion' | 'consensus'` purposes and `all_discuss` loop per spec, `RunGroupTurnOptions.discussionRounds`, bubble metadata `discussRound`, summary metadata `discussionRoundsRequested`/`discussionRoundsCompleted`/`consensusReached`, stage labels `'discussing'`.
  - [ ] Build & run orchestrator + group live progress tests PASS.

### Task 3: Frontend round selector, badges, and stage labels
- Files: `web/src/lib/api.ts`, `web/src/features/chat/group-chat-model.ts`, `web/src/features/chat/use-group-chat-controller.ts`, `web/src/features/chat/GroupMembersModal.tsx`, `web/src/features/chat/GroupChatBar.tsx`, `web/src/components/ConversationStage.tsx`.
- Steps:
  - [ ] Add UI model test for `groupStageBadgeLabel` with `discussRound` and `groupTurnStageLabel('discussing')` in `tests/unit/group-chat-ui-model.test.ts`; run to see fail.
  - [ ] Implement model/types/controller/modal/bar/stage-label wiring; `GroupChatBar` shows compact `讨论 N 轮` quick select when `group.policy === 'all_discuss'` calling `onApplyConfig(group.members, group.policy, { syncToTeam: false, discussionRounds: n })`.
  - [ ] Run `npm run typecheck` and UI model tests PASS.

### Task 4: Full test, local restart, and live multi-round verification
- [ ] Run full `npm test` (expect exit 0).
- [ ] Restart local `serve` and `web` services.
- [ ] Run real multi-round test in「测试团队」(`all_discuss`, `discussion_rounds: 2`) asking design discussion of a great Tetris game; verify round-1 proposal bubbles, round-2 peer-review bubbles (or early consensus after round 1 if genuinely converged), zero deliverable file generation during discussion rounds, and final `summary` bubble with定稿方案. Capture message/turn evidence and summarize effect to user.
