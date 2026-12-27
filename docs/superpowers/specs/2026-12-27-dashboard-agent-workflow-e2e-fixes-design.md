# Dashboard Agent, Team, and Workflow E2E Fixes Design

Date: 2026-12-27
Baseline: `main@335d096`, Dashboard v0.11.0

## Intent

Fix all functional defects and usability gaps confirmed by the Computer Use end-to-end test, and prove the repaired flows in the real browser through Kimi Computer Use.

## Scope

### Execution context

`pi_worker` must receive the same `assembledContextText` containing Agent cognitive overlay and persistent memory that `generic_agent` already receives, in both its primary CLI prompt and its graceful-stop synthesis prompt, without changing task history or duplicating text in adapters that already consume it.

### Conversation and Agent editing

- Normalize backend `senderRole`, `senderLabel`, `targetId`, and numeric `id` into canonical frontend messages. User bubbles use user style and label `You`; assistant bubbles use `senderLabel` and never the currently selected Agent as a substitute.
- Selecting a thread sets its target Agent when `targetKind === 'agent'` and `targetId` is present.
- Starting chat from Agents Workbench always starts a new thread: clear `activeThreadId` and `messages`.
- Map the form's display name to backend `description`, and render `description || name || id` in the Agent list. Do not add a new backend field.

### Teams and member lifecycle

- Normalize Team API records to canonical `{ id: teamId, mode: coordinationMode, members: [{ agentId, role: roleId }] }`.
- Team send, delete, and Arena use canonical IDs. Team creation and Schedule target lists disable `effective_enabled === false` options, and team creation refuses disabled member IDs.

### Workflow lifecycle and bundles

- Unwrap validation responses from `res.validation?.ok` with legacy `res.ok` compatibility; render detailed `issues`.
- `Publish` first reads versions. For a new version it creates the draft; for an existing `draft` version it updates it via `PUT /versions/:version`; for an existing `validated` version (for example after a transient publish failure) it resumes directly at publish without rewriting; for `published`/`deprecated`/`archived` versions it fails with a clear version-collision message before any write. For new/updated drafts it then calls `POST /versions/:version/validate` and publishes only when validation succeeds. It never publishes an unvalidated draft and supports both re-editing a draft and retrying a validated version.
- Version selection prefers `activeVersion` when its state in `states` is `published`, otherwise a version in `states` marked `published`, and never prefers an unpublished draft over a published version.
- The export link uses `/bundle?download=1`, which the server implements as raw `WorkflowBundleArchiveV1`. Imported bundles also defensively accept the API inspection/download JSON wrapper (`parsed.bundle ?? parsed`). API errors include backend `issues` details when `error.message` is absent.
- Action Inbox derives approvals, writer tasks, and incidents from current state on every render so resolved cards disappear.
- Run detail displays `pinnedVersion ?? workflowVersion` instead of `latest`.
- Add `+ 新建工作流` inline form (`workflowId`, display name, default single Agent stage) that creates a draft, selects it, and lets the user open Studio to validate/publish. This is the only new UI flow beyond defect fixes and directly closes the from-scratch gap confirmed in the browser.

### Schedule visibility

Schedule cards show `cronExpr`, `enabled`/paused status, `nextRunAt`, and `lastStatus`, in addition to existing controls.

## Approaches

### Chosen: explicit adapter context + typed frontend normalizers

Apply context consumption inside `PiWorkerAdapter`, where user prompt text is constructed. Normalize API responses in `dashboard-data.ts` and `agent-team-api.ts` (or one shared `api-normalizers.ts`) and derive drawer data from current state. Use existing lifecycle endpoints rather than changing server state machines.

This preserves all existing REST contracts and worker selection semantics.

### Rejected alternatives

- **Force custom Agents to generic_agent:** changes Role worker behavior and defeats explicit worker routing.
- **Backend publish auto-validates without a prior validation call:** bypasses the explicit lifecycle state machine; the client should follow `draft → validated → published`.

## Test and Acceptance Plan

Use TDD with RED→GREEN proof for:

1. Pi worker prompt includes memory and `persona_overlay` exactly once, while `generic_agent` does not duplicate context. Use a deterministic worker-level test rather than paid external inference.
2. Canonical chat messages render user/assistant labels correctly, thread selection syncs Agent, and cross-Agent chat reset helper clears thread state. Pure normalization/state helpers are unit-tested; real browser confirms DOM.
3. Display name persists in `description` and renders in the list; verified through API and Chrome.
4. Team canonicalization, ID-based send/delete, disabled option filtering, and custom deletion confirmation.
5. Workflow validator unwrapping, new-draft call order (`create draft`, `validate`, `publish`), existing-draft update order (`update`, `validate`, `publish`), non-draft collision and failed validation never calling publish, active published version selection, bundle wrapper unwrap, `pinnedVersion` label, and Action Inbox derivation.
6. New workflow draft creation and real Chrome flow: new → Studio validate → publish → run → approve → dynamic Inbox removal → run detail version and artifact preview.
7. Full `npm test`, `npm run test:security`, `git diff --check`, typecheck/build, and real Kimi Computer Use in the user's Chrome against `http://127.0.0.1:8787/` in local unauthenticated mode (no AuthGate token step). Cleanup procedure: delete schedules/threads/memory/teams/custom Agents through their REST endpoints; archive non-active test workflow versions via lifecycle endpoints; for the final active test workflow, make a byte-level SQLite backup under `/tmp`, run a single `BEGIN IMMEDIATE` transaction deleting rows with the two exact test `workflow_id` values from only tables containing a `workflow_id` column, verify `PRAGMA foreign_key_check` is empty and the API returns zero matching workflows, then delete the backup only after all checks pass.

## Constraints

- No new backend field or public REST shape change.
- No paid external CLI L3 inference or fleet upgrade during acceptance.
- No Git commit or push unless requested.
- Leave pre-existing `outputs/` and unrelated worktrees untouched.
