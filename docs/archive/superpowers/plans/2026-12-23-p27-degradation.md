# P27.5 Universal Degradation and Fulfillment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make every automatic zero-model degradation produce an explicit versioned fallback plan and `complete | partial | context_only` fulfillment, persist it in task audit/views, and prevent Workflow stages from silently accepting degraded results.

**Architecture:** Reuse `RunAuditRecord` / `audit_json` for additive persistence and legacy-compatible task views. A small pure Role fallback-plan resolver classifies existing zero-model behavior; the existing fallback engine emits its metadata. Workflow applies a single fulfillment policy to real and overridden stage results, with an opt-in node contract for accepting degradation.

**Tech Stack:** TypeScript, Node.js >=22.5, `node:test`, existing Dispatcher/StateStore/Workflow modules; no new dependencies or SQLite migration.

**Spec:** `docs/KDK_DEVELOPMENT_ROADMAP.md` Section 11i P27.5 and degradation semantics.

## Global Constraints

- Existing primary executions and historical task records default to `complete` / `primary`.
- `status=succeeded` may describe a successfully executed fallback, but `partial` / `context_only` must remain visible in task result views and events.
- Writer fallback may emit context or an exact deterministic result only; it must not claim unperformed edits/tests or bypass isolated-worktree approval.
- Workflow rejects degraded stage fulfillment by default; only a published node with `acceptDegradedFulfillment: true` accepts it.
- No fallback may widen Role allowlists, workspace, network, data-policy, retry/idempotency, or approval boundaries.

## Review Focus

- Historical tasks without new audit fields must retain compatible `complete` / `primary` views.
- Writer fallback with zero changed files must be `context_only`, never a false completed patch.
- Structured Office input can be complete, while generated template content is partial.
- Both real and test-overridden Workflow results must pass through the same fulfillment gate.
- Explicitly accepted degraded Workflow output must retain fulfillment for downstream stages and quality gates.

---

### Task 1: Fulfillment Contract and Audit Persistence

**Files:**
- Modify: `dispatcher/core/types.ts`
- Modify: `dispatcher/core/dispatcher.ts` `TaskSummaryView`, `formatTaskView`, RunAudit construction
- Modify: `dispatcher/core/workflow-coordinator.ts` runtime result metadata types only
- Test: `tests/integration/p27-degradation.test.ts`

**Interfaces:**
- Adds `TaskFulfillment = 'complete' | 'partial' | 'context_only'` and `TaskExecutionMode = 'primary' | 'degraded'`.
- `WorkerExecutionOutput` gains optional `fulfillment`, `degradationReason`, `fallbackPlanId`.
- `RunAuditRecord` persists optional `fulfillment`, `executionMode`, `degradationReason`, `fallbackPlanId`.
- `TaskSummaryView` exposes `fulfillment`, `execution_mode`, `degradation_reason`, `fallback_plan_id`; legacy absence maps to `complete` / `primary` with null degradation metadata.

- [ ] **Step 1: Write failing view/audit tests** proving legacy defaults, primary completion, and round-trip of degraded fulfillment through StateStore `audit_json` and `formatTaskView` without a schema migration.
- [ ] **Step 2: Run the focused test and confirm failure on missing fields.**
- [ ] **Step 3: Implement additive types and audit/view mapping**, emitting `worker_fulfillment` events with bounded metadata.
- [ ] **Step 4: Run typecheck, build, focused test, and StateStore/Dispatcher regressions.**
- [ ] **Step 5: Commit** `feat: persist task fulfillment metadata`.

### Task 2: Versioned Role Fallback Plans

**Files:**
- Create: `dispatcher/core/role-fallback-plans.ts`
- Modify: `dispatcher/core/zero-model-fallback.ts`
- Modify: `dispatcher/core/dispatcher.ts` fallback eligibility guards
- Test: `tests/unit/p27-role-fallback-plans.test.ts`
- Test: `tests/integration/p27-degradation.test.ts`
- Modify: `tests/integration/remote-federation.test.ts` only where existing zero-model assertions need fulfillment evidence

**Interfaces:**
- `resolveRoleFallbackPlan(input): { id: string; fulfillment: TaskFulfillment }` selects bounded versioned IDs for structured Office, template Office, verification partial results, Writer context, and generic local context.
- `runZeroModelFallback()` returns the selected plan metadata; structured caller-provided Office sections/slides/sheets are complete, generated templates partial, analysis/Writer context context_only.
- Backend-unreachable fallback is available to isolated-worktree Writer while preserving post-pipeline and approval checks.

- [ ] **Step 1: Write failing pure and end-to-end tests** for every plan class, Office complete-vs-template behavior, Scout context, Writer zero-change context, Tester partial diagnosis, and legacy primary behavior.
- [ ] **Step 2: Run tests and confirm failure on missing plan metadata and Writer exclusion.**
- [ ] **Step 3: Implement plan resolution and fallback integration**, including a schema-valid Writer result and removal of only the worktree fallback exclusion; preserve all workspace/approval guards.
- [ ] **Step 4: Run typecheck, build, P27/P25/remote-federation/Writer regressions and confirm PASS.**
- [ ] **Step 5: Commit** `feat: add versioned role fallback plans`.

### Task 3: Workflow Fulfillment Gate and Downstream Propagation

**Files:**
- Modify: `dispatcher/pro/workflow-definition.ts`
- Modify: `dispatcher/core/workflow-platform-hook.ts`
- Modify: `dispatcher/core/workflow-coordinator.ts`
- Modify: `tests/integration/p15-workflow-platform.test.ts`
- Modify: `tests/integration/p27-degradation.test.ts`
- Modify: `docs/KDK_DEVELOPMENT_ROADMAP.md`

**Interfaces:**
- Workflow nodes gain optional `acceptDegradedFulfillment?: boolean`, validated as boolean when present.
- Stage runtime results carry fulfillment/degradation metadata and outputs retain it for downstream input mappings and quality gates.
- One policy function handles real and overridden results: non-complete fulfillment fails with `degraded_fulfillment_unaccepted` unless explicitly accepted; accepted results emit `workflow_stage_degraded` and retain fulfillment.

- [ ] **Step 1: Write failing Workflow tests** for default rejection, explicit acceptance, output propagation, real dispatch and override paths, and invalid non-boolean contract input.
- [ ] **Step 2: Run focused P15/P27 tests and confirm failure on missing acceptance behavior.**
- [ ] **Step 3: Implement additive node contract and uniform gate**, preserving retries/failover and never replaying unknown outcomes.
- [ ] **Step 4: Run** `npm run typecheck && npm run build && npm run test:runner && npm test && git diff --check`; update Roadmap P27.5 only after all evidence passes.
- [ ] **Step 5: Commit** `feat: gate degraded workflow fulfillment`.
