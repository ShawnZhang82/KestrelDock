# P43 Chat Thread ↔ Execution Session Linkage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Implement 方案 B (1:1 bound execution sessions for chat threads with bidirectional rename/archive/project sync and safe graded deletion reusing `SessionDeletionService`).

**Architecture:** Dedicated `cht_<sha256[:24]>` execution sessions bound via `agent_chat_thread_meta.session_id`; central task assignment via `TaskExecutionEngine.ensureChatThreadSession` keyed by `auditContext.chatThreadId`; permanent `deleted_at` tombstone blocking late message inserts; graded deletion reassigns exact `chatThreadId` tasks into the dedicated session before delegating to existing `SessionDeletionService` so other chats sharing `auto_day` are never touched.

**Tech Stack:** TypeScript ESM, `node:sqlite` (`DatabaseSync`), Preact, Zod-free lightweight validation matching routes, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-28-chat-session-linkage-design.md`

## Global Constraints
- Never push to GitHub unless asked; merge to local `main` after all tests green and E2E pass; never touch `outputs/`.
- `web/src` never uses `dangerouslySetInnerHTML` or `.innerHTML =`.
- Register all new test files once in `SECURITY_TEST_FILES` in `scripts/run-tests.mjs`.
- TDD: RED first, verify failing assertion, then GREEN, then run focused + full suites.
- Pure model tests load zero-runtime-import TS via `ts.transpileModule` + `vm`.

### Task 1: Meta Columns, Tombstone Safety & Task Attribution Queries
- **Files:** `dispatcher/core/store/schema.ts`, `team-repository.ts`, `state-store.ts`, `session-repository.ts`, `tests/integration/chat-session-link.test.ts`
- **Produces:** `getChatThreadMeta`, `setChatThreadSessionId`, `getChatThreadMetaBySessionId`, `isChatThreadDeleted`, `markChatThreadDeleted(threadId, clearSessionId?)`, `upsertChatThreadMeta` `sessionId` passthrough; `deleteChatThread` upserts `deleted_at` tombstone instead of deleting meta row; `appendChatMessage` returns non-persisted `id: 0` record on tombstoned thread; `listTasksByChatThreadId(threadId)` returning `{ runId, status, approvalStatus, sessionId }[]`, `rebindChatThreadTasks(threadId, sessionId)` → count, `pruneEmptyAutoSessions()` → count.
- [ ] RED test → GREEN → commit `feat(p43): add thread session link metadata and tombstone guard`.

### Task 2: `ChatSessionSyncService` & Graded Delete Reusing SessionDeletionService
- **Files:** Create `dispatcher/core/chat-session-sync.ts`, `tests/integration/chat-session-link-service.test.ts` (or extend `chat-session-link.test.ts`)
- **Produces:** `deriveChatBoundSessionId`, `ChatSessionSyncService` with `ensureBoundSession`, `syncThreadToSession`, `onSessionUpdated`, `updateThread`, `previewThreadDelete`, `cancelThreadTasks`, `deleteThread`, `purgeChatRecordsOnly`, `getLinkedThreadIdForSession`; pure `canConfirmChatThreadDeletion` in `web/src/lib/chat-thread-menu.ts` + VM test `tests/unit/chat-link-view-model.test.ts`.
- [ ] RED tests (1:1 rebind, bidirectional sync, shared `auto_day` isolation on cleanup/all, tombstone non-resurrection, title confirm, blockers, cross-tenant) → GREEN → commit.

### Task 3: Task Assignment Hook, Dispatcher Wiring & Session Routes Linkage
- **Files:** `task-execution-engine.ts` (dep `ensureChatThreadSession` used before `ensureAutoSessionForTask`), `dispatcher.ts` (`public readonly chatSessionSync` instantiated after `stateStore`/`projectManager`, engine dep callback, `updateSession` wrapper calls `onSessionUpdated`, `AgentTeamService.sendChatMessage` rejects `chat_thread_deleted`), `teams.ts` (preview/cancel routes, PATCH via `chatSessionSync.updateThread`, DELETE `mode` via `chatSessionSync.deleteThread`), `gateway-projects-sessions.ts` (`deletion-preview` `linked_chat_thread_id`, `DELETE` `include_chat` → `purgeChatRecordsOnly`, `promote` route `onSessionUpdated`), `scripts/run-tests.mjs`.
- [ ] RED integration test using real `KestrelDockDispatcher` with mock model (parent + subagent share one `cht_` session) and route calls → GREEN → commit.

### Task 4: Dashboard Three-Mode Delete Dialog & SessionDetail Linked-Chat Checkbox
- **Files:** `web/src/lib/api.ts`, `work-models.ts` (`sessionDeletePath` `includeChat`), `App.tsx` (delete modal with radio modes, preview fetch, blockers warning + cancel-tasks button, `all` title confirmation), `SessionDetailPanel.tsx` (linked checkbox & `includeChat` param), `tests/unit/chat-link-view-model.test.ts` additions.
- [ ] Tests + typecheck/build + commit.

### Task 5: Full Regression, Merge, Deploy & Live Browser E2E
- Run `npm run typecheck`, `npm test`, `npm run test:security`; merge to local `main` (`--no-ff`); restart local 8787/8790; verify with real Chrome CDP against live service (rename/archive sync both ways, graded `cleanup` delete only target chat's run files while sibling chat in shared `auto_day` untouched, `all` title confirmation, `会话管理` include-chat checkbox); clean test data; update roadmap P43 `Complete`.
