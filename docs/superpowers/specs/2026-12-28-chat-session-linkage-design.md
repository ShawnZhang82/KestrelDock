# P43 Chat Thread ↔ Execution Session Linkage (Plan B) Design

- **Date:** 2026-12-28
- **Status:** Approved by operator ("按照方案B进行")
- **Goal:** Give sidebar chat threads and `任务与工作 → 会话管理` execution sessions a safe 1:1 linkage: new chat tasks land in a dedicated bound Execution Session instead of shared `auto_day` buckets; rename, archive, and project association stay in sync in both directions; deletion offers explicit, safe modes that reuse `SessionDeletionService` quarantine without ever touching other chats' tasks.

## 1. Non-negotiable Invariants

1. **Never delete or rebind another chat's tasks.** Cleanup/all modes operate only after attaching **exact `json_extract(audit_context_json, '$.chatThreadId') = ?` tasks** into the thread's dedicated session. Shared `auto_day` sessions for other chats are left untouched (tasks belonging to this chat are moved out of `auto_day`, and then only the dedicated session is passed to `SessionDeletionService`).
2. **Never resurrect a deleted thread from late background writes.** `agent_chat_thread_meta.deleted_at` tombstone is permanent once set. `appendChatMessage` on a tombstoned thread returns a synthetic non-persisted record without inserting rows. `sendChatMessage` rejects explicit sends into tombstoned threads (`PolicyViolationError('chat_thread_deleted')`).
3. **No sync recursion.** Bidirectional sync runs only at service/wrapper entry points: thread→session writes `stateStore.updateSession`; session→thread (`onSessionUpdated`) writes `stateStore.upsertChatThreadMeta` directly and never calls `dispatcher.updateSession`.
4. **Deletion safety.** `cleanup`/`all` modes refuse (`409 session_has_blockers`) while attributable tasks are non-terminal (`active_task`) or `pending_approval`, or bound remote default node (`remote_node`). `all` additionally requires exact case-sensitive match `confirm_title === thread.title` (`400 confirm_title_mismatch`). Only `chat_only` best-effort cancels non-terminal chat tasks on delete (so they stop burning tokens).
5. **Tenant isolation.** Thread reads/writes verify message tenant scope (`getChatThread(threadId, tenantId)`); cross-tenant operations return 404. Session operations pass `tenantId` through.

## 2. Schema Changes (`agent_chat_thread_meta`, idempotent migration via `PRAGMA table_info`)

- `session_id TEXT` (nullable; dedicated bound `sessions.session_id`; index `idx_chat_thread_meta_session`).
- `deleted_at TEXT` (nullable; tombstone marker).
- `TeamRepository.deleteChatThread` changes from deleting the meta row to setting `deleted_at = now, archived = 1` (upserting tombstone row if none existed), while deleting message rows as before and cascades deleting proposals/instances (kept in `AgentTeamService.deleteChatThread` and mirrored in `ChatSessionSyncService`).

## 3. Dedicated Session Binding & Task Assignment

- Deterministic dedicated session ID: `deriveChatBoundSessionId(threadId)` → `'cht_' + sha256(threadId).slice(0, 24)` (matches `^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$`).
- `ensureBoundSession(threadId, tenantId)`:
  - Returns `null` if thread tombstoned or has no messages and no existing meta binding.
  - Creates session row if missing (`client_id: 'web_chat'`, `tags: ['chat_thread']`, `title` from thread, `work_mode`/`project_id` from thread link, `archived` from thread) and persists `meta.session_id`.
  - Rebinds existing tasks whose `audit_context_json.chatThreadId` equals `threadId` (`rebindChatThreadTasks`) into `session_id` (this safely rehomes P42+ tasks from shared `auto_day` buckets because `chatThreadId` is exact), then prunes **empty** `auto_%` session shells that now have zero tasks (`pruneEmptyAutoSessions`).
- Central task hook in `TaskExecutionEngine` right before `ensureAutoSessionForTask`: if `!dispatchOpts.sessionId` and `auditContext.chatThreadId` is non-empty, call injected `ensureChatThreadSession(chatThreadId, tenantId)` → attach task to returned dedicated `session_id` (fallback to `ensureAutoSessionForTask` only if binding returned null). Covers main chat runs, model-driven child delegations, proposal child runs, and synthesis runs because all carry `chatThreadId`. Tasks without `chatThreadId` (CLI/MCP/schedules/workflows) keep existing `auto_day`/`auto_proj` behavior unchanged.
- Historical tasks from **before P42** without `chatThreadId` cannot be attributed unambiguously: they are never auto-moved or auto-cleaned; the UI labels this honestly in the delete preview (`attributable_task_count`).

## 4. Synchronization Rules

- `ChatSessionSyncService.updateThread({ threadId, title?, archived?, projectId? }, tenantId)`:
  - Calls `stateStore.upsertChatThreadMeta` (preserving `session_id` unless passed, never clearing `deleted_at`), then if bound session exists calls `stateStore.updateSession(meta.sessionId, { title: updated.title, archived: updated.archived, projectId: updated.projectId, workMode: updated.projectId ? 'project' : 'session' }, tenantId)`.
  - Does **not** create a new session just to rename/archive an unbound legacy chat.
- `onSessionUpdated(sessionId, tenantId)` (called from `Dispatcher.updateSession` wrapper and `promote` route):
  - Looks up non-tombstoned thread meta by `session_id` via `getChatThreadMetaBySessionId`; writes back `title`, `archived`, `projectId` to thread meta via `stateStore.upsertChatThreadMeta` directly (no recursion).

## 5. Deletion Modes & API

### Left sidebar (`/api/agent-chat/threads`)
- `GET /api/agent-chat/threads/:id/deletion-preview?mode=cleanup|all`:
  - Read-only. Returns `{ thread, attributable_task_count, bound_session_id, bound: boolean, blockers: Array<{code, runId?}>, blockers_count, message }` computed from exact `chatThreadId` task rows (non-terminal → `active_task`, `pending_approval` → `pending_approval`).
- `POST /api/agent-chat/threads/:id/cancel-tasks`:
  - Best-effort cancels non-terminal tasks with this `chatThreadId` via `cancelTask` dep; returns `{ cancelled }`. Only valid for owned thread.
- `DELETE /api/agent-chat/threads/:id?mode=chat_only|cleanup|all&confirm_title=...`:
  - Default when `mode` omitted = `chat_only` (compatible response `{ deleted: true, threadId }` plus `mode`).
  - `chat_only`: best-effort `cancelThreadTasks` (stops running child agents), tombstone meta, delete messages + proposals + instances; keep session/tasks/files.
  - `cleanup`/`all`:
    - Validate `confirm_title` for `all`.
    - `ensureBoundSession` (binds & moves exact `chatThreadId` tasks into dedicated session), `SessionDeletionService.preview` then `.delete(dedicatedSessionId, mode, tenantId)`.
    - On success: tombstone meta (`session_id` cleared, `deleted_at` set) + delete thread chat records (`deleteChatThread` + proposal/instance cleanup).
    - On blockers: `SessionDeletionService.delete` throws `SessionDeletionError('session_has_blockers')` → route returns `409` with `preview`; nothing is quarantined or deleted (`SessionDeletionService` checks blockers before quarantine — verified at lines 91-95!).

### Execution sessions (`/api/sessions`)
- `GET /api/sessions/:id/deletion-preview`: response includes `linked_chat_thread_id` (`null` if session not bound to a live thread).
- `DELETE /api/sessions/:id?mode=cleanup|all&include_chat=1` (and `mode` omitted path with `include_chat=1`):
  - Capture bound live `threadId` before session deletion. After session delete succeeds, `purgeChatRecordsOnly(threadId, tenantId)` tombstones & deletes chat messages/proposals/instances without re-running task cleanup. Adds `linked_chat_deleted: true` in response.

## 6. Frontend UX

- **Left sidebar delete modal** (`App.tsx`): loads `getChatThreadDeletionPreview(threadId, 'cleanup')` on open. Radio options:
  1. `chat_only` — `仅删除聊天记录（保留运行记录与本地文件）` (default).
  2. `cleanup` — `删除聊天并清理运行产物（移入隔离区，可恢复）` — disabled if `blockers.length > 0`; shows blocker count and `先取消后台任务` button calling `cancelChatThreadTasks` then refreshes preview.
  3. `all` — `永久删除聊天与全部运行数据（不可恢复）` — same blocker disable + requires typed `confirm_title` equal to thread title to enable red confirm button.
  - Shows `attributable_task_count` and binding status; explains pre-P42 tasks without thread marker are not auto-cleaned.
- **Session detail delete modal** (`SessionDetailPanel.tsx`): when `preview.linked_chat_thread_id` exists, shows unchecked checkbox `同时删除左侧栏关联的聊天记录`; confirm calls `api.deleteSessionData(id, mode, includeLinkedChat)`. `sessionDeletePath` gains `includeChat` param.

## 7. Testing Plan

- Backend integration (`tests/integration/chat-session-link.test.ts`): schema migration, tombstone blocks late `appendChatMessage` (`id: 0` non-persisted), `sendChatMessage` rejects tombstoned thread, 1:1 session binding + exact rebind away from shared `auto_day`, bidirectional rename/archive/project sync without recursion, `chat_only` leaves tasks/files and stops tasks, `cleanup` with two chats sharing one `auto_day` session moves and quarantines ONLY target chat's run files and keeps task rows, `all` requires exact title and deletes task rows, cross-tenant isolation, real `KestrelDockDispatcher` task assignment placing parent + child chat tasks in one dedicated `cht_` session.
- Route-level integration via `handleTeamsRoutes` and `handleGatewayProjectsSessionsRoutes` for preview/cancel/delete/include_chat/deletion-preview linked id.
- Pure VM tests for `canConfirmChatThreadDeletion` and `sessionDeletePath(..., includeChat)` + menu structure additions if any.
- Full `npm test`, `npm run test:security`, real Chrome E2E on local 8787 verifying sync and graded delete flows end-to-end.
