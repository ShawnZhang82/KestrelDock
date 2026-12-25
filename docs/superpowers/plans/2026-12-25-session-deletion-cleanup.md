# Session Deletion With Managed Asset Cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Dashboard deletion modes that either quarantine all session-owned files while preserving detached task audit records or permanently delete session-owned database records as well.

**Architecture:** Keep legacy index-only deletion for API callers that omit `mode`. Add a focused `SessionDeletionService` that preflights the complete session, collects run-owned files and sharing evidence, invokes a targeted `LifecycleManager` quarantine operation, then calls a transaction primitive that rechecks the exact task set before committing.

**Tech Stack:** TypeScript, Node.js 22+, `node:sqlite`, `node:fs/promises`, Node test runner, existing zero-dependency Dashboard JavaScript.

**Spec:** `docs/superpowers/specs/2026-12-25-session-deletion-cleanup-design.md`

## Global Constraints

- Preserve omitted-mode `DELETE /api/sessions/:id` as index-only deletion.
- Dashboard calls always use an explicit `mode=cleanup` or `mode=all`.
- Never delete project sources, arbitrary workspace paths, workflow catalogs, or externally referenced artifacts.
- Reject active, pending-approval, and remote-pinned session cleanup before moving files.
- Move files only inside configured `runs`, `outputs`, and `conversations` roots; reject symlinks and real-path escapes.
- Permanent mode deletes SQLite records at commit; only quarantined files remain restorable.
- Add no dependencies and preserve the existing Core/Pro module boundary.

## Review Focus

- A session with more than 100 tasks must be deleted completely; Task 1 and Task 3 add a 101-task regression.
- A task attached after preflight must abort the transaction and restore moved files; Task 3 adds the concurrency regression.
- A workflow reference to a session artifact must keep that physical artifact available; Task 3 adds the sharing regression.
- A symlink or real-path escape must stop cleanup without deleting the target; Task 2 adds the adversarial filesystem regression.
- A session pinned to another node must return 409 for both new modes without moving local files; Task 4 adds the API regression.

---

### Task 1: Session-owned database primitives

**Files:**
- Modify: `dispatcher/core/store/session-repository.ts:273`
- Modify: `dispatcher/core/store/workflow-repository.ts:475`
- Modify: `dispatcher/core/state-store.ts:500`
- Test: `tests/unit/session-deletion-repository.test.ts`

**Interfaces:**
- Produces:
  - `SessionRepository.listAllTasksForSession(sessionId: string, tenantId?: string): TaskRecord[]`
  - `SessionRepository.deleteSessionOwnedData(sessionId: string, mode: 'cleanup' | 'all', tenantId: string | undefined, expectedRunIds: string[]): { deleted: boolean; sessionId: string; taskCount: number }`
  - `WorkflowRepository.listWorkflowArtifactReferences(): Array<{ artifactId: string; runId: string; uri: string; tenantId: string }>`
  - Matching additive `StateStore` facade methods with `Parameters<...>`/`ReturnType<...>` delegation.
- `deleteSessionOwnedData` compares sorted current run IDs with sorted `expectedRunIds` inside `BEGIN IMMEDIATE`; a mismatch throws `Error('session_changed')` and rolls back.
- `cleanup` sets `session_id=''` and deletes only `sessions`; `all` additionally deletes run-scoped `agent_context_entries`, `metric_samples` with `subject_kind='task'`, and `tasks`, relying on the existing `task_events ON DELETE CASCADE`.

- [ ] **Step 1: Write failing repository tests**

Create tests named:
- `cleanup detaches every task and preserves tasks and events`
- `permanent mode deletes session-owned rows and cascades events`
- `permanent mode removes task metrics and run-scoped agent context`
- `tenant mismatch returns deleted=false without changing rows`
- `101 tasks are all loaded and detached`
- `session_changed rolls back when expected run IDs differ`
- `legacy deleteSession remains index-only`

Seed sessions, tasks, `task_events`, `agent_context_entries`, and `metric_samples`; assert exact row counts and sentinel `session_id=''`. Seed a workflow URI `kdk://tasks/run_1/artifacts/report.txt` and assert the reference projection contains its artifact ID, workflow run ID, URI, and tenant.

- [ ] **Step 2: Run the tests and verify RED**

Run: `npm run build && node --test dist/tests/unit/session-deletion-repository.test.js`
Expected: compilation fails because the new methods are absent, or the tests fail with `TypeError`; no test may pass accidentally.

- [ ] **Step 3: Implement the repository and facade methods**

Reuse `mapTaskRow` for complete task loading. Keep `deleteSession()` unchanged and implement the new transaction separately. Use dynamic placeholders or bounded batches for run-ID deletes; the 101-task test must pass without the timeline's display limit. `listWorkflowArtifactReferences()` selects only `artifact_id`, `run_id`, `uri`, and `tenant_id`, ordered deterministically.

- [ ] **Step 4: Run focused tests and verify GREEN**

Run: `npm run build && node --test dist/tests/unit/session-deletion-repository.test.js dist/tests/unit/state-store-repositories.test.js`
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add dispatcher/core/store/session-repository.ts dispatcher/core/store/workflow-repository.ts dispatcher/core/state-store.ts tests/unit/session-deletion-repository.test.ts
git commit -m "feat: add session-owned deletion transactions"
```

### Task 2: Targeted Lifecycle quarantine

**Files:**
- Modify: `dispatcher/core/lifecycle-manager.ts:11-127`
- Modify: `dispatcher/core/lifecycle-manager.ts:778`
- Test: `tests/unit/lifecycle-manager.test.ts`

**Interfaces:**
- Produces:
  - `ManagedFileKind = 'worker_log' | 'event_log' | 'output_mirror' | 'conversation' | 'request_file' | 'result_file' | 'artifact'`
  - `SessionQuarantineFile { rootKind: 'runs'|'outputs'|'conversations'; relativePath: string; runId: string; kind: ManagedFileKind; sizeBytes: number; mtimeMs: number }`
  - `LifecycleManager.quarantineSessionFiles(sessionId: string, files: SessionQuarantineFile[]): Promise<{ jobId: string | null; movedCount: number; movedBytes: number; quarantineUntil: string | null; failures: Array<{ path: string; error: string }> }>`
  - `LifecycleManager.recordSessionDeletion(event: { sessionId: string; mode: 'cleanup'|'all'; taskCount: number; jobId: string | null; quarantinedFileCount: number; quarantinedBytes: number }): Promise<void>`
- Empty input returns `jobId=null` and zero counts without creating a quarantine directory.
- Existing `restore(jobId)` and `purge({apply:true})` must accept the expanded entry kinds.
- `recordSessionDeletion()` appends only the supplied metadata to `lifecycle-audit.jsonl` through the existing guarded audit writer.

- [ ] **Step 1: Write failing targeted-quarantine tests**

Add tests that create nested run artifacts, request/result files, output mirrors, and conversations; call `quarantineSessionFiles`; assert source paths are absent, manifest SHA-256 and source paths are present, `restore(jobId)` restores every byte, and the normal global `plan()` does not select unrelated early files merely because the new kinds exist.

Add adversarial cases:
- a symlink file and a run-directory symlink are rejected without following or deleting their targets;
- a file whose size/mtime changes after preflight produces a failure;
- empty input returns no job;
- two files from different sessions have independent job manifests.

- [ ] **Step 2: Run the tests and verify RED**

Run: `npm run build && node --test dist/tests/unit/lifecycle-manager.test.js`
Expected: the new tests fail because `quarantineSessionFiles` is absent.

- [ ] **Step 3: Implement targeted quarantine without changing retention policy**

Extract the existing safe move/hash/manifest logic into a shared private helper used by `run()` and `quarantineSessionFiles()`. Revalidate configured roots, regular-file status, size/mtime/inode, SHA-256, and destination containment for every entry. Widen manifest validation and purge handling to `ManagedFileKind`; leave existing retention candidate generation unchanged. Return partial failures to the caller rather than reporting success.

- [ ] **Step 4: Run focused tests and verify GREEN**

Run: `npm run build && node --test dist/tests/unit/lifecycle-manager.test.js dist/tests/unit/lifecycle-policy.test.js dist/tests/unit/lifecycle-fleet-manager.test.js`
Expected: all tests pass, including existing restore/purge cases.

- [ ] **Step 5: Commit**

```bash
git add dispatcher/core/lifecycle-manager.ts tests/unit/lifecycle-manager.test.ts
git commit -m "feat: add targeted session asset quarantine"
```

### Task 3: Session deletion preflight and orchestration

**Files:**
- Create: `dispatcher/core/session-deletion-service.ts`
- Test: `tests/unit/session-deletion-service.test.ts`
- Modify: `scripts/run-tests.mjs` to add the new suite to `SECURITY_TEST_FILES`

**Interfaces:**
- Consumes: all Task 1 methods and `LifecycleManager.quarantineSessionFiles()`/`restore()` from Task 2.
- Produces:
  - `SessionDeletionMode = 'cleanup' | 'all'`
  - `SessionDeletionPreview { sessionId: string; mode: SessionDeletionMode; taskCount: number; fileCount: number; totalBytes: number; deletable: boolean; blockers: Array<{ code: 'active_task'|'pending_approval'|'remote_node'; runId?: string }>; skippedSharedAssets: Array<{ runId: string; uri: string; artifactId: string }> }`
  - `SessionDeletionResult { deleted: true; sessionId: string; mode: SessionDeletionMode; taskCount: number; quarantineJobId: string | null; quarantinedFileCount: number; quarantinedBytes: number; skippedSharedAssets: SessionDeletionPreview['skippedSharedAssets'] }`
  - `SessionDeletionError extends Error` with `code: 'session_not_found'|'session_has_blockers'|'session_changed'|'quarantine_failed'`, optional `jobId`, and secret-redacted messages.
  - `SessionDeletionService.preview(sessionId: string, mode: SessionDeletionMode, tenantId?: string): SessionDeletionPreview | null`
  - `SessionDeletionService.delete(sessionId: string, mode: SessionDeletionMode, tenantId?: string): Promise<SessionDeletionResult>`
- Constructor accepts `{ config: LoadedConfig; stateStore: StateStore; projectManager?: ProjectManager; localNodeId: string; lifecycleManager?: Pick<LifecycleManager, 'quarantineSessionFiles'|'restore'|'recordSessionDeletion'> }`; the optional manager supports deterministic failure injection.

- [ ] **Step 1: Write failing service tests**

Create tests named:
- `preview reports complete files and byte counts`
- `cleanup quarantines run files, mirrors, and transcripts while preserving detached audit rows`
- `empty sessions delete without a quarantine job`
- `101 tasks are fully preflighted and cleaned`
- `active and pending-approval tasks block before quarantine`
- `remote-pinned sessions block both modes`
- `workflow-referenced artifacts are skipped and remain downloadable`
- `missing files are tolerated and counted as absent`
- `a task attached during quarantine causes session_changed and restores moved files`
- `quarantine failure restores partial moves and leaves the session intact`
- `database failure restores moved files and rethrows session_changed`

Use real temporary directories for normal cases and an injected Lifecycle stub for ordered failure cases. Assert that project/workspace files outside the three managed roots remain untouched.

- [ ] **Step 2: Run the service suite and verify RED**

Run: `npm run build && node --test dist/tests/unit/session-deletion-service.test.js`
Expected: RED because the service does not exist.

- [ ] **Step 3: Implement the focused service**

`preview()` loads `listAllTasksForSession`, rejects non-terminal statuses using `TERMINAL_TASK_STATUSES`, adds `pending_approval`, and reports `remote_node` when `defaultNodeId` is neither empty nor `localNodeId`. Enumerate each complete run directory recursively, add `getExportedOutputFiles(task)` and `getConversationLogPath(task.runId, task.createdAt)`, deduplicate canonical paths, and never enumerate `sourceWorkspace`.

For each registered artifact, map workflow URIs of the form `kdk://tasks/<runId>/artifacts/<name>` through `listWorkflowArtifactReferences()`. Exclude matching files from the quarantine set and return their sharing metadata. Build `SessionQuarantineFile` values from regular-file `lstat` results; path safety is checked again by Lifecycle.

`delete()` obtains a fresh preview, throws on blockers, calls targeted quarantine, restores partial moves on any failure, then calls `deleteSessionOwnedData()` with the exact expected run IDs. On database failure, attempt `restore(jobId)` before throwing. Emit only minimal session ID/mode/count/job metadata through Lifecycle's audit path; do not log prompts or file contents.

- [ ] **Step 4: Run the service and neighboring suites and verify GREEN**

Run: `npm run build && node --test dist/tests/unit/session-deletion-service.test.js dist/tests/unit/session-deletion-repository.test.js dist/tests/unit/lifecycle-manager.test.js`
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add dispatcher/core/session-deletion-service.ts tests/unit/session-deletion-service.test.ts scripts/run-tests.mjs
git commit -m "feat: orchestrate safe session data deletion"
```

### Task 4: Dispatcher and REST contracts

**Files:**
- Modify: `dispatcher/core/dispatcher.ts:940-1008`
- Modify: `dispatcher/web/routes/gateway-projects-sessions.ts:282-383`
- Test: `tests/integration/p18-dashboard-control-plane-v2.test.ts:209-327`

**Interfaces:**
- Produces:
  - `Dispatcher.previewSessionDeletion(sessionId: string, mode: 'cleanup'|'all', tenantId?: string): SessionDeletionPreview | null`
  - `Dispatcher.deleteSessionData(sessionId: string, mode: 'cleanup'|'all', tenantId?: string): Promise<SessionDeletionResult>`
  - `GET /api/sessions/:id/deletion-preview?mode=cleanup|all`
  - `DELETE /api/sessions/:id?mode=cleanup|all`
- Existing `Dispatcher.deleteSession()` and omitted-mode DELETE remain synchronous index-only operations.

- [ ] **Step 1: Write failing API tests**

Extend P18 coverage to assert:
- omitted mode retains the task and files;
- invalid and missing preview modes return 400;
- cleanup preview returns task/file/byte counts and cleanup DELETE returns a quarantine job ID;
- cleanup removes files but retains detached tasks/events;
- permanent DELETE removes task/events and session-owned files;
- active and pending-approval deletion returns 409 before file moves;
- remote-pinned cleanup/permanent deletion returns 409 while legacy deletion still succeeds;
- cross-tenant preview and both deletion modes return 404 with unchanged files;
- empty sessions return `quarantineJobId=null`.

- [ ] **Step 2: Run the integration suite and verify RED**

Run: `npm run build && node --test dist/tests/integration/p18-dashboard-control-plane-v2.test.js`
Expected: new assertions fail with 400/404 or missing response fields.

- [ ] **Step 3: Implement Dispatcher facades and routes**

Construct `SessionDeletionService` with the current config, state store, project manager, and `nodeFederation.localNodeId`. Register the preview route before the generic `/api/sessions/:id` match. Derive tenant scope exactly as the existing session GET/DELETE routes do. Parse only `cleanup` and `all`; map not-found to 404, invalid mode to 400, blockers/remote/changed-session to 409, and quarantine failure to 500 with a redacted error plus recovery `jobId` when available.

- [ ] **Step 4: Run API and authorization tests and verify GREEN**

Run: `npm run build && node --test dist/tests/integration/p18-dashboard-control-plane-v2.test.js dist/tests/unit/web-auth-and-http.test.js`
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add dispatcher/core/dispatcher.ts dispatcher/web/routes/gateway-projects-sessions.ts tests/integration/p18-dashboard-control-plane-v2.test.ts
git commit -m "feat: expose session cleanup and permanent deletion"
```

### Task 5: Dashboard two-mode deletion UX

**Files:**
- Modify: `dispatcher/web/ui/views/sessions.ts:311-325`
- Test: `tests/unit/web-ui-modularization.test.ts`
- Test: `tests/integration/p18-dashboard-control-plane-v2.test.ts`

**Interfaces:**
- Consumes: Task 4 preview and DELETE endpoints.
- Produces two buttons with stable IDs for browser acceptance: `sessionCleanupDeleteBtn` and `sessionPermanentDeleteBtn`.

- [ ] **Step 1: Write failing UI contract tests**

Assert the rendered sessions module contains both stable IDs, explicit `mode=cleanup` and `mode=all` requests, preview calls, quarantine job/result count rendering, and permanent-delete copy stating that database records cannot be restored. Assert the old copy `Task audit history is preserved` is not attached to permanent deletion. Compile every inline script with the existing `vm.Script` harness.

- [ ] **Step 2: Run UI tests and verify RED**

Run: `npm run build && node --test dist/tests/unit/web-ui-modularization.test.js`
Expected: the new markers are absent and the test fails.

- [ ] **Step 3: Implement the two Dashboard actions**

Replace the current single delete handler. Each action first loads its preview and displays task/file/byte counts and blockers. Cleanup requires one confirmation explaining that detached task/event records remain. Permanent deletion requires a second confirmation containing the session title and the explicit database irreversibility warning. Send the selected mode, show server errors without clearing the selected session, and on success clear selection and render the returned counts and quarantine job ID. Use `kdkEl`/`textContent`; do not interpolate session data into HTML.

- [ ] **Step 4: Run UI and Dashboard integration tests and verify GREEN**

Run: `npm run build && node --test dist/tests/unit/web-ui-modularization.test.js dist/tests/integration/p18-dashboard-control-plane-v2.test.js`
Expected: all tests pass and all inline scripts compile.

- [ ] **Step 5: Commit**

```bash
git add dispatcher/web/ui/views/sessions.ts tests/unit/web-ui-modularization.test.ts tests/integration/p18-dashboard-control-plane-v2.test.ts
git commit -m "feat: add two-mode session deletion UI"
```

### Task 6: Full verification and disposable live acceptance

**Files:**
- Modify only if behavior changed: `docs/user/dashboard-guide.md`, `docs/user/dashboard-guide.zh-CN.md`, and `docs/dev/roadmap.md`
- Evidence: a disposable temporary KDK data directory; no production session data

- [ ] **Step 1: Run all deterministic gates**

```bash
npm run typecheck
npm test
npm run test:security
npm run deploy:test
git diff --check
```

Expected: every command exits 0; test summaries report 0 failures, with only existing platform-specific skips.

- [ ] **Step 2: Perform real loopback Dashboard acceptance**

Start an isolated built dispatcher/Web server with temporary `runs`, `outputs`, `conversations`, and SQLite paths. Create disposable sessions with completed tasks and generated artifacts. Through real HTTP requests, verify legacy deletion, cleanup mode, permanent mode, active-task 409, cross-tenant 404, quarantine restore, and final purge. Confirm no project/workspace file is removed and no production `~/.kestreldock` data is used.

- [ ] **Step 3: Update user and development records**

Document the two modes, irreversibility boundary, quarantine recovery, active/remote-node restrictions, and verification evidence. Mark plan checkboxes according to actual completed steps only.

- [ ] **Step 4: Inspect the final diff and repository status**

Run: `git status --short && git diff --check`
Expected: only intended source, tests, design/plan, and documentation changes are staged/committed; no temporary runtime data is included.
