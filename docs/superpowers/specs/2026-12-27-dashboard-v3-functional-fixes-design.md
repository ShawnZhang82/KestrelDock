# Dashboard v3 Functional Fixes Design

Date: 2026-12-27
Baseline: `main@ab5a1ca`, Dashboard `v0.11.0`

## Intent

Fix the five browser-confirmed Dashboard v3 defects while preserving all existing REST contracts and the legacy Dashboard.

## Scope

- Normalize local/remote node identity, readiness, scheduler, and storage data for the new frontend.
- Respect Agent immutability and effective enablement in Agents Workbench and agent-chat entry points.
- Require explicit confirmation before deleting a custom Agent.
- Add automated regressions and repeat the real-Chrome checks.

No backend API shape changes, workflow execution redesign, or unrelated Dashboard work.

## Approaches

### Chosen: frontend normalization and lifecycle guards

Normalize API responses at the frontend boundary, using the actual wire names and retaining remote-node compatibility. Extend UI types to include `source`, `effective_enabled`, and readiness data. Render built-in Agent configuration as read-only and disable unavailable Agent chat actions. Confirm custom-Agent deletion with the exact Agent ID.

This fixes the UI without affecting legacy clients.

### Rejected: change backend response shapes

Changing `/api/nodes`, `/api/status`, `/api/storage/status`, or Agent responses to match the new UI would break existing REST consumers and the legacy Dashboard.

## Implementation

- Add a frontend API normalization module with typed wire contracts for local nodes, scheduler/readiness, and storage. `App.refreshAll` consumes canonical `NodeSummary`/`StatusSnapshot` values; Fleet storage consumes canonical storage values.
- Canonical node ID uses `node_id` when `id` is absent. Canonical readiness uses `state`; local readiness comes from `status.worker_health.readiness_layers`. Canonical scheduler fields map `activeModel`, `activeTool`, and `activeToolLimit` without dropping existing camelCase variants.
- Canonical storage maps `filesystem.usedPercent/freeBytes`, `filesystem.level`, and sums the three `roots.*.bytes` values for run data.
- Agent cards distinguish built-in/custom and enabled/disabled states. Built-in Agent fields and save/delete controls are read-only or hidden; unavailable Agents cannot start chat. Custom Agent deletion uses a confirmation dialog containing the exact ID before one API call.
- Preserve ordinary custom-Agent editing and deletion after confirmation.

## Tests and Acceptance

- Unit-test normalization with the exact payloads observed on mac-m5, including `node_id: mac-m5`, tool limit `6`, readiness `state`, storage `47.2%`, and nonzero run-data bytes.
- Component/source-level tests must execute behavior where practical: local probe calls `/api/nodes/mac-m5/test`, never `/api/nodes/undefined/test`; built-in save/delete/chat is blocked; disabled Agent chat is blocked; custom delete sends no request before confirmation and exactly one after acceptance.
- Run typecheck, frontend build, focused Dashboard tests, full `npm test`, and `npm run test:security`.
- Deploy to mac-m5 and use isolated Chrome to verify the local node name/version, probe success, `0/6` tool slots, storage numbers, and Agent lifecycle controls. Do not execute message sending, deletion, fleet upgrade, or paid L3 inference during acceptance.

## Constraints

- No REST changes and no weakening of backend immutability or Role policy.
- No commits/push unless separately requested.
- Leave untracked `outputs/` untouched.
