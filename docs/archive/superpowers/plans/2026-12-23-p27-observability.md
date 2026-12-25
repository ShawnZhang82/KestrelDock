# P27.6 Routing and Degradation Observability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose selected execution pairs, bounded route diagnostics, fallback plans, and fulfillment consistently through compact MCP, CLI, Fleet Readiness, and Dashboard while applying standard secret redaction to degradation reasons.

**Architecture:** Reuse existing task/audit/event and Workflow placement contracts. Fill serializer/UI presentation gaps rather than adding a parallel diagnostics API. Dashboard derives route summaries from `route_worker_selected` events and fulfillment from TaskSummary; Fleet Readiness continues to expose placement pair/requirement snapshots.

**Tech Stack:** TypeScript, Node.js >=22.5, `node:test`, existing CLI/MCP/Web UI modules; no new dependencies.

**Spec:** `docs/KDK_DEVELOPMENT_ROADMAP.md` Section 11i P27.6.

## Global Constraints

- Do not expose backend URLs, credentials, prompts, tool arguments, or unbounded candidate lists.
- Compact responses remain small; full candidate evidence stays in task events and verbose APIs.
- Legacy tasks without route/degradation metadata render as primary/complete with no synthetic warning.
- UI strings use existing safe DOM helpers and bilingual translation tables.

## Review Focus

- Compact MCP must retain fulfillment and selected worker without copying full audit/candidate payloads.
- Degradation reasons must pass through the same secret redaction before logs, audit, and Workflow events.
- Dashboard route summaries must handle missing events and legacy tasks.
- Fleet Readiness pair snapshots must remain available without duplicating sensitive evidence.

---

### Task 1: Compact API, CLI, and Redaction

**Files:**
- Modify: `dispatcher/core/mcp-server.ts` `compactTaskView`
- Modify: `dispatcher/cli/index.ts` task list
- Modify: `dispatcher/core/dispatcher.ts` degradationReason audit mapping
- Modify: `dispatcher/core/zero-model-fallback.ts` fallback event reason
- Modify: `dispatcher/core/workflow-coordinator.ts` degraded event reason
- Test: `tests/integration/p27-observability.test.ts`
- Modify: `tests/integration/p27-degradation.test.ts`

**Interfaces:**
- Compact MCP retains `fulfillment`, `execution_mode`, `degradation_reason`, `fallback_plan_id`, and a small `worker` object from audit (`workerRef`, `workerId`, `selectionReason`).
- CLI task list adds a bounded fulfillment column; JSON output remains unchanged.
- All persisted/displayed degradation reasons use `redactSensitiveText(...).slice(0,300)` before events/audit.

- [ ] **Step 1: Write failing tests** for compact field selection, absence of full candidates/audit, CLI bounded output, legacy defaults, and secret-bearing degradation reason redaction across task/Workflow events.
- [ ] **Step 2: Run focused tests and confirm failure on missing compact fields and raw reasons.**
- [ ] **Step 3: Implement serializers and uniform redaction** without changing primary execution behavior.
- [ ] **Step 4: Run typecheck, build, P27/CLI/MCP/P15/P25 regressions and confirm PASS.**
- [ ] **Step 5: Commit** `feat: expose compact fulfillment diagnostics`.

### Task 2: Dashboard and Fleet Readiness Presentation

**Files:**
- Modify: `dispatcher/web/ui.ts` task list/detail and translations
- Modify: `dispatcher/web/ui/views/workflows.ts` placement/run detail if needed
- Test: `tests/integration/web.test.ts`
- Test: `tests/integration/p24-workflow-fleet-sync-api.test.ts`
- Test: `tests/integration/p27-observability.test.ts`
- Modify: `docs/KDK_DEVELOPMENT_ROADMAP.md`

**Interfaces:**
- Task list shows non-complete fulfillment badges; legacy complete tasks add no badge.
- Task overview shows fulfillment/execution mode, selected worker/reason, fallback plan, and a bounded first-five candidate rejection summary derived from `route_worker_selected`.
- Workflow/Fleet Readiness views expose selected node/worker and requirement snapshot using existing placement data; no raw payload expansion.

- [ ] **Step 1: Write failing UI/API tests** for bilingual labels, non-complete badge logic, legacy absence, safe candidate summary rendering, and Fleet Readiness selectedWorker/requirementSnapshot exposure.
- [ ] **Step 2: Run focused Web/P24 tests and confirm failure on missing presentation markers.**
- [ ] **Step 3: Implement safe bilingual presentation** using `el()` text nodes and existing bounded data.
- [ ] **Step 4: Run** `npm run typecheck && npm run build && npm run test:runner && npm test && git diff --check`; update Roadmap P27.6 after all checks pass.
- [ ] **Step 5: Commit** `feat: show routing and degradation diagnostics`.
