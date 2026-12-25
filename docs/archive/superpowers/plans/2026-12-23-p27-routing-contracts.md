# P27 Routing Contracts Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Complete the remaining P27.2–P27.4 contracts with bounded candidate/freshness evidence, Workflow execution-pair/requirement snapshots, explicit context/output/vision gates, and policy-safe positive local-model ranking.

**Architecture:** Extend the existing candidate evaluator and P13.7 snapshot keys additively. Automatic dispatch returns bounded sanitized candidate evidence with its requirement snapshot; Workflow placement resolves a ready Worker from per-Role facts and persists/pins it in stage assignments; Agent routing and capability bindings declare hard output/vision requirements, while node scoring applies a bounded local-model bonus only after eligibility.

**Tech Stack:** TypeScript, Node.js >=22.5, `node:test`, existing KDK Core/Pro/P13.7/P20/P22 modules; no new dependencies.

**Spec:** `docs/KDK_DEVELOPMENT_ROADMAP.md` Section 11i, especially remaining P27.2–P27.4 notes. P27.5–P27.7 are subsequent work.

## Global Constraints

- Explicit node/Worker/model/backend pins and `local_only` remain fail-closed; ranking never overrides eligibility.
- Candidate and Workflow evidence is bounded, deterministic, secret-free, and additive to existing schemas.
- Legacy peers without ready-Worker facts keep current node-only Workflow placement and peer-side default Worker selection.
- Unknown hard model evidence fails closed only for an explicit hard requirement; legacy unprobed model/tool behavior remains compatible.
- Stage reassignment must never retain a Worker pin from the previous node.

## Review Focus

- The selected candidate must remain present when diagnostic evidence exceeds its bound; Task 1 tests this.
- Stale/missing hard evidence must not become eligible merely because a score is high; Task 1 and Task 3 tests cover it.
- Workflow reassignment must clear the old Worker pair and requirement-specific execution pin; Task 2 tests this.
- Explicit `requires_vision` with unknown/false support must fail closed without breaking legacy vision Roles; Task 3 tests both.
- Local-model bonus must not override explicit pins, trust zones, network scope, or resource eligibility; Task 3 tests these boundaries.

---

### Task 1: Bounded Candidate Evidence and Requirement Snapshots

**Files:**
- Modify: `dispatcher/core/worker-candidates.ts`
- Modify: `dispatcher/core/node-federation.ts`
- Modify: `dispatcher/core/dispatcher.ts`
- Modify: `tests/unit/p27-worker-candidates.test.ts`
- Modify: `tests/unit/resource-aware-scheduling.test.ts`
- Modify: `tests/integration/p27-worker-aware-routing.test.ts`

**Interfaces:**
- Produces `compileRoleWorkerRequirements(role, preference): NodeCapabilityRequirementSetV1` using Role readiness plus explicit external or `pi_worker` evidence; other built-ins retain the aggregate Role requirement.
- Produces bounded `NodeWorkerRouteCandidateEvidence { nodeId, eligible, reasonCodes, selectedWorker?, score?, evidenceState, observedAt }` with at most 100 entries and deterministic ordering.
- `selectBestNodeForRole()` additionally returns `requirements` and `candidates`; selection scores and tie-breaking remain unchanged.
- Local `route_worker_selected` events include the requirement snapshot and bounded candidate evidence; no URL, credential, prompt, or tool argument is emitted.

- [ ] **Step 1: Write failing evidence tests** covering hard Role/Worker requirement compilation, stale/missing/offline rejection reasons, deterministic candidate ordering, the 100-entry bound with selected-candidate retention, and secret-free local event payloads.
- [ ] **Step 2: Run** `npm run build && node --test dist/tests/unit/p27-worker-candidates.test.js dist/tests/unit/resource-aware-scheduling.test.js dist/tests/integration/p27-worker-aware-routing.test.js` and confirm failure on missing `requirements` / `candidates`.
- [ ] **Step 3: Implement additive evidence collection** while evaluating every candidate for selection; derive evidence freshness from existing heartbeat/sample timestamps and cap only the returned diagnostics, preserving the winner.
- [ ] **Step 4: Run** `npm run typecheck && npm run build && node --test dist/tests/unit/p27-worker-candidates.test.js dist/tests/unit/resource-aware-scheduling.test.js dist/tests/unit/node-federation-health.test.js dist/tests/integration/p27-worker-aware-routing.test.js` and confirm PASS.
- [ ] **Step 5: Commit** `feat: expose bounded worker route evidence`.

### Task 2: Workflow Execution-Pair and Requirement Snapshots

**Files:**
- Modify: `dispatcher/core/node-capabilities.ts`
- Modify: `dispatcher/core/node-capability-sources.ts`
- Modify: `dispatcher/pro/workflow-definition.ts`
- Modify: `dispatcher/pro/workflow-versioning.ts`
- Modify: `dispatcher/core/workflow-coordinator.ts`
- Modify: `tests/unit/p27-worker-candidates.test.ts`
- Modify: `tests/integration/p15-workflow-platform.test.ts`

**Interfaces:**
- Adds dynamic P13.7 `worker.role.<role>.ready_workers` string-list facts in Role allowlist order.
- `WorkflowStagePlacementEvidenceV1` gains optional `selectedWorker` and `requirementSnapshot`.
- `WorkflowStageAssignmentV1` / persisted records gain optional `assignedWorkerRef`, `workerSelectionReason`, and `requirementSnapshot`.
- Initial stage dispatch adds the assigned Worker as an authorized task constraint; legacy node-only assignments omit it. Reassignment clears old Worker fields before new placement.

- [ ] **Step 1: Write failing Workflow tests** proving ready-worker fact emission, default selection and deterministic fallback, persisted pair/requirement snapshots, actual stage dispatch pinning, legacy omission, and reassignment clearing stale Worker data.
- [ ] **Step 2: Run the focused Workflow tests** and confirm failure on missing ready-Worker facts and assignment fields.
- [ ] **Step 3: Implement additive fact projection and Workflow pinning**, reusing `effectiveReqs` as the immutable requirement snapshot and preserving single-node/per-stage behavior and snapshot hashing.
- [ ] **Step 4: Run typecheck, build, P27 candidate tests, P15/P24 Workflow suites, and confirm PASS.**
- [ ] **Step 5: Commit** `feat: pin workflow stage execution pairs`.

### Task 3: Context/Output/Vision Gates and Local-Model Ranking

**Files:**
- Modify: `dispatcher/core/types.ts`
- Modify: `dispatcher/core/config.ts`
- Modify: `dispatcher/core/backend-store.ts`
- Modify: `dispatcher/core/agent-capability-profile.ts`
- Modify: `dispatcher/core/agent-routing.ts`
- Modify: `dispatcher/core/node-federation.ts`
- Modify: `dispatcher/core/dispatcher.ts` health projections as needed
- Modify: `tests/unit/agent-routing.test.ts`
- Modify: `tests/unit/p27-worker-candidates.test.ts`
- Modify: `tests/unit/resource-aware-scheduling.test.ts`
- Modify: `tests/integration/dispatcher.test.ts`
- Modify: `docs/KDK_DEVELOPMENT_ROADMAP.md`

**Interfaces:**
- Adds optional `CapabilityBinding.supports_vision?: boolean`, preserved by profile and user-backend merge schemas.
- Adds Agent requirements `min_output_tokens?: number` and `requires_vision?: boolean`; output below the declared limit is unavailable, and vision requires explicit true support plus verified backend/model availability.
- Adds bounded `LOCAL_MODEL_WORKER_SCORE_BONUS = 20` for an eligible selected Worker with `requires_backend=true` and `effective_network_policy='local_only'`; it applies after all hard filters and cannot create eligibility.

- [ ] **Step 1: Write failing tests** for binding schema round-trip, min-output rejection, explicit vision true/false/unknown behavior, legacy Role compatibility, local-model-versus-CLI node ranking, and explicit-pin/local_only/resource overrides.
- [ ] **Step 2: Run focused P11/P27/scheduling tests** and confirm failure on missing schema fields, requirements, and score adjustment.
- [ ] **Step 3: Implement additive declarations, hard matching, and ranking**, then update Roadmap P27.2–P27.4 checkboxes only after their full acceptance evidence is present.
- [ ] **Step 4: Run** `npm run typecheck && npm run build && npm run test:runner && npm test && git diff --check`; all exit 0 with only documented platform skips.
- [ ] **Step 5: Commit** `feat: complete worker routing capability contracts`.
