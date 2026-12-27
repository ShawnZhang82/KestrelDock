# Session deletion with managed asset cleanup

Date: 2026-12-25
Status: Approved by user on 2026-12-25

## Intent

The Dashboard currently deletes only the session index. Users need an explicit choice between deleting the session together with its generated files and permanently deleting all session-owned execution data.

## Current behavior

`DELETE /api/sessions/:id` calls `SessionRepository.deleteSession()`, which sets `tasks.session_id = ''` and deletes the `sessions` row. Tasks, events, run directories, output mirrors, and conversation transcripts remain.

Run assets are already mapped by `RunAssetRegistry`: run request/result/event/worker files, `runs/<run_id>/artifacts/*`, output mirrors, and `conversations/<run_id>.md`. `LifecycleManager` already provides managed-root checks, quarantine manifests, restore, and delayed purge, but its retention scan does not cover every run-owned artifact and request/result file.

## Goals

- Offer two Dashboard actions: **Delete session and clean files** and **Permanently delete session data**.
- Use synchronous, two-stage execution: preflight and targeted quarantine first, then one SQLite transaction.
- Return the cleanup job ID, task/file/byte counts, and any skipped shared assets.
- Preserve tenant authorization, managed-root confinement, symlink rejection, and audit evidence.
- Keep the existing index-only API behavior for callers that omit the new mode parameter.

## Non-goals

- Do not delete project source files, user workspace files, workflow catalog definitions, or unrelated sessions.
- Do not automatically cancel active work to make deletion succeed.
- Do not add asynchronous cleanup progress or cross-node orchestration in this change. Sessions pinned to another node may still use legacy index-only deletion; `cleanup` and `all` return 409 instead of claiming that remote files were removed.
- Do not make database records restorable after the permanent mode commits.

## Approaches considered

1. **Targeted two-stage quarantine and database transaction — selected.** Reuse Lifecycle safety and recovery while adding session-scoped asset selection. This provides bounded, auditable deletion with a moderate implementation size.
2. **Immediate recursive deletion — rejected.** It is simpler, but irreversible file deletion and partial failures would leave poor recovery behavior.
3. **Asynchronous deletion jobs — deferred.** Background progress and retries would help very large or cross-node sessions, but require a new job lifecycle and UI state.

## API and UI contract

### API

Extend the existing endpoint with an explicit query parameter:

- Omitted `mode`: preserve legacy index-only deletion for API compatibility.
- `mode=cleanup`: delete the session, quarantine all session-owned files, and detach tasks with the empty-string sentinel so automatic session synchronization cannot recreate the deleted session.
- `mode=all`: perform cleanup, then permanently delete session-owned database records.

Successful responses include `deleted`, `sessionId`, `mode`, `taskCount`, `quarantineJobId`, `quarantinedFileCount`, `quarantinedBytes`, and `skippedSharedAssets`. Missing sessions return 404; invalid modes return 400; active sessions return 409; cleanup or authorization failures do not report success.

### Dashboard

Replace the current single confirmation with two actions:

- **Delete and clean files** states that task and event records remain available after detachment.
- **Permanently delete** states that tasks, events, and session-owned execution records cannot be restored; require a second confirmation naming the session. Both confirmations show task count and the preflight file/byte estimate.

The result banner shows the cleanup job ID and counts. No separate index-only button is added to the Dashboard.

## Deletion scope

For every task linked to the session, select only files owned by that run under configured `runs`, `outputs`, and `conversations` roots:

- The complete run directory, including request/result files, event mirrors, worker logs, and registered artifacts.
- Output mirrors derived from that run.
- The run's Markdown conversation transcript.

`cleanup` preserves `tasks` and `task_events`; their detached audit records remain queryable even though their files show as missing or cleaned.

`all` deletes the session, selected `tasks`, cascading `task_events`, run-scoped `agent_context_entries`, and run-scoped metric samples. Shared platform security/deletion receipts remain, but contain only minimal metadata rather than session content. Workflow catalogs and project records remain intact.

Before moving a file, check references from tasks and workflow artifact records outside the deletion set. Retain and report externally referenced/shared content instead of breaking those consumers. Physical deletion is limited to regular files whose configured and real paths remain inside managed roots; symlinks and path escapes fail closed.

## Execution and failure semantics

1. Authorize the session in the caller's tenant scope and load every linked task without the timeline's 100-task display limit.
2. Reject deletion when any task is queued, preparing, running, validating, retry-waiting, or pending approval. The user must cancel or resolve it first.
3. Build a stable manifest of run IDs, files, sizes, identities, and sharing decisions.
4. Move targeted files into a session-specific Lifecycle quarantine job, recording SHA-256 and source paths. Extend the existing quarantine entry types without changing global retention scans.
5. If any required move fails, roll back files moved by this request where possible, leave the session and database records intact, and return the failure plus recovery job ID.
6. After file quarantine succeeds, commit the mode-specific SQLite changes in one `BEGIN IMMEDIATE` transaction. If the transaction fails, roll back SQLite and attempt to restore the files.
7. Emit a minimal deletion audit receipt containing timestamp, tenant, operator, session ID, mode, counts, and quarantine job ID. Existing Lifecycle restore/purge operations handle file restoration and final expiry.

A process crash before the database commit may leave the session present with its files safely quarantined; the manifest and existing restore operation provide recovery. A committed permanent deletion is final for database records even though quarantined files remain restorable until purge.

## Implementation boundaries

- `SessionRepository`: add complete task-ID loading and mode-specific transaction primitives; retain the legacy method contract through delegation.
- `LifecycleManager`: expose a targeted quarantine primitive for an explicit validated asset manifest; do not run the global cleanup plan for a session deletion.
- `RunAssetRegistry` or a focused session-deletion service: collect the complete run-owned file set and external-reference evidence.
- `Dispatcher`: orchestrate authorization-compatible preflight, quarantine, transaction, compensation, and audit.
- `gateway-projects-sessions.ts`: parse the mode and await the asynchronous result.
- `sessions.ts`: add the two actions, explicit risk text, preflight estimates, and result reporting.

## Verification

Add regression coverage for:

- Legacy omitted-mode behavior and both new modes.
- Tenant isolation and cross-tenant 404 behavior.
- Active/pending-approval task rejection before any file move.
- Complete deletion of nested artifacts, mirrors, conversations, logs, and request/result files.
- Preservation of detached tasks/events in cleanup mode and exact record removal in permanent mode.
- Empty sessions and sessions with more than 100 tasks.
- Shared/external artifact references, missing files, symlinks, and managed-root escapes.
- File-move failure and SQLite failure compensation.
- Dashboard script syntax and both confirmation/result flows.

Run focused repository/Lifecycle/Web integration tests, `npm run typecheck`, `npm test`, `npm run test:security`, and `git diff --check`. Perform a real loopback Dashboard deletion using disposable sessions and verify quarantine restore and purge before release.
