# P27 Worker-Aware Routing Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make automatic dispatch select an eligible `(node, worker)` pair from per-Worker readiness, so healthy deterministic or external CLI capacity remains usable when an unrelated inference backend is offline.

**Architecture:** Extend the existing P25 `NodeWorkerHealthProfile` additively with bounded per-Role/per-Worker readiness. A pure candidate evaluator applies task/Agent/Role worker preference and legacy fallback rules; `NodeFederationManager` returns the selected Worker with its node decision, and Dispatcher pins that choice through local execution or federated dispatch. P13.7 Workflow placement consumes the aggregate Role readiness without changing its authorization model.

**Tech Stack:** TypeScript, Node.js >=22.5, `node:test`, existing KDK Core/Pro modules; no new dependencies.

**Spec:** `docs/KDK_DEVELOPMENT_ROADMAP.md` Section 11i, P27.1–P27.4 and the core routing/security scenarios of P27.7. P27.5–P27.6 and live acceptance are subsequent plans.

## Global Constraints

- Preserve P20 Role/Group `allowed_workers`, tighten-only `network_scope`, and `local_only` data boundaries.
- Explicit task and Agent Worker pins fail closed; only an unavailable Role default may fall back to another ready allowed Worker.
- Additive telemetry only: peers without per-Worker records retain current Role/backend readiness behavior.
- External CLI Workers using `use_node_backend_proxy` still require their bound backend; independent CLI Workers do not.
- Do not expose credentials, backend URLs, prompts, tool arguments, or model lists in federation telemetry.
- Keep changes inside existing Core/Pro dependency boundaries and use no new package dependency.

## Review Focus

- An explicit unavailable `constraints.worker` must not silently select a different Worker; pin this in Task 2 and Task 3 tests.
- A backend-offline node with a healthy independent CLI must remain eligible, while a proxy-backed CLI remains ineligible; pin both in Task 1 and Task 3 tests.
- A `local_only` Role must never fall back to `allow_egress`; retain the P20 regression and add candidate-level coverage in Task 2.
- Legacy peers with no `workers` array must retain current ready/not-ready/unknown behavior; pin this in Task 2.
- A healthy backend that does not advertise the Role binding's model must not make a model-bound Worker ready; pin this in Task 4.

---

### Task 1: Per-Worker Readiness and Federation Schema

**Files:**
- Modify: `dispatcher/core/types.ts:815-866`
- Modify: `dispatcher/core/worker-health.ts`
- Modify: `dispatcher/core/dispatcher.ts:3785-3825,6074-6114`
- Modify: `dispatcher/core/node-federation.ts:117-141,173-227`
- Test: `tests/unit/worker-health.test.ts`
- Test: `tests/unit/p25-worker-readiness-and-auth.test.ts`

**Interfaces:**
- Consumes: existing `BackendHealth`, Role `allowed_workers` / `default_worker`, P25 built-in and external readiness.
- Produces:
  - `NodeRoleWorkerReadiness` with snake-case persisted fields `worker_ref`, `adapter`, `worker_id`, `state`, `reason_code`, `backend`, `model_id`, `effective_network_policy`, `requires_backend`.
  - Optional `role_readiness[].workers: NodeRoleWorkerReadiness[]` in deterministic Role allowlist order.
  - `WorkerHealthExternalWorkerInput.use_node_backend_proxy?: boolean` and matching federated external-Worker metadata.
  - Aggregate Role state `ready` when at least one authorized primary Worker is ready; node state `degraded` rather than globally unusable when tool/CLI execution capacity remains ready during backend outage.

- [ ] **Step 1: Write failing readiness tests**

Add cases proving: backend-offline + independent ready CLI yields a ready CLI worker and ready aggregate Role; proxy-backed CLI reports `bound_backend_unavailable`; `tool_worker` stays ready without backend; missing/auth-failed CLI stays unavailable; `hybrid_two_stage` retains deterministic-stage readiness with an explicit degraded-model reason; legacy backend-only Role behavior remains compatible; ready tool/CLI capacity prevents `all_backends_unavailable` from making the whole execution profile unavailable. Add sanitizer coverage for bounded Worker entries and `use_node_backend_proxy`, including rejection of malformed entries and secret redaction.

- [ ] **Step 2: Run tests and confirm the new assertions fail**

Run: `npm run build && node --test dist/tests/unit/worker-health.test.js dist/tests/unit/p25-worker-readiness-and-auth.test.js`
Expected: FAIL because `workers`, independent CLI aggregation, and proxy metadata are not implemented.

- [ ] **Step 3: Implement additive per-Worker readiness**

Evaluate each allowed Worker independently. Add `data_policy` to `WorkerHealthRoleInput` and mark `allow_egress` entries ineligible for `local_only` Roles before aggregation. `tool_worker` needs tool capacity; external CLI needs enabled/executable/auth/circuit readiness and only declares a backend dependency when configured; `pi_worker` also observes native/fallback adapter state; model-bound built-ins need their bound backend. Preserve deterministic allowlist ordering, existing backend summaries, disabled/busy/unknown semantics, and secret-free telemetry. Populate both Dispatcher health call sites with Role data policy, `use_node_backend_proxy`, binding model ID, and backend locality without adding model lists.

- [ ] **Step 4: Run focused tests and typecheck**

Run: `npm run typecheck && npm run build && node --test dist/tests/unit/worker-health.test.js dist/tests/unit/p25-worker-readiness-and-auth.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add dispatcher/core/types.ts dispatcher/core/worker-health.ts dispatcher/core/dispatcher.ts dispatcher/core/node-federation.ts tests/unit/worker-health.test.ts tests/unit/p25-worker-readiness-and-auth.test.ts
git commit -m "feat: report per-worker role readiness"
```

### Task 2: Deterministic Role-Worker Candidate Evaluation

**Files:**
- Create: `dispatcher/core/worker-candidates.ts`
- Modify: `dispatcher/core/node-federation.ts:618-628,1670-1807`
- Create: `tests/unit/p27-worker-candidates.test.ts`
- Modify: `tests/unit/resource-aware-scheduling.test.ts`

**Interfaces:**
- Consumes: Task 1 `NodeRoleWorkerReadiness[]` and existing node health/resource inputs.
- Produces:
  - `RoleWorkerRoutePreference { workerRef?: string; selectionReason: WorkerSelectionReason; allowAlternative: boolean; networkScope: WorkerNetworkScope }`.
  - `SelectedRoleWorker { workerRef: string; selectionReason: WorkerSelectionReason }`.
  - `evaluateRoleWorkerCandidate(options): { state: 'ready' | 'not_ready' | 'unknown'; selectedWorker?: SelectedRoleWorker; reasonCode: string }`.
  - `WorkerSelectionReason` gains `role_available_fallback`.
  - `selectBestNodeForRole()` accepts optional `workerPreference` and returns optional `selectedWorker` alongside `target`, `reason`, and `reasonCode`.

- [ ] **Step 1: Write failing pure candidate tests**

Cover explicit task/Agent pin ready and unavailable; Role default ready; Role default unavailable with deterministic fallback to the first ready allowed Worker; no ready Worker; egress Worker excluded for effective `local_only`; proxy CLI excluded on backend outage; malformed/missing readiness; and legacy profiles without `workers`. Verify input order cannot change equal-score selection.

- [ ] **Step 2: Run the new test and confirm failure**

Run: `npm run build && node --test dist/tests/unit/p27-worker-candidates.test.js`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the pure evaluator and pair-returning node selection**

Use per-Worker entries when present. Explicit pins never fall back; Role defaults may use `role_available_fallback`. Preserve current legacy Role readiness and `backends_ok` fallback when per-Worker evidence is absent. Include the selected Worker in local/remote reasons, retain all resource/storage/trust/pressure filters and scores, and keep lexical node tie-breaking.

- [ ] **Step 4: Run candidate and scheduling regressions**

Run: `npm run typecheck && npm run build && node --test dist/tests/unit/p27-worker-candidates.test.js dist/tests/unit/resource-aware-scheduling.test.js dist/tests/unit/node-federation-health.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add dispatcher/core/worker-candidates.ts dispatcher/core/node-federation.ts dispatcher/core/types.ts tests/unit/p27-worker-candidates.test.ts tests/unit/resource-aware-scheduling.test.ts
git commit -m "feat: select eligible node worker pairs"
```

### Task 3: Dispatcher Execution-Pair Binding

**Files:**
- Modify: `dispatcher/core/dispatcher.ts:312-340,3444-3496,3691-4000`
- Modify: `dispatcher/core/worker-registry.ts:1187-1280`
- Create: `tests/integration/p27-worker-aware-routing.test.ts`

**Interfaces:**
- Consumes: Task 2 `RoleWorkerRoutePreference`, `SelectedRoleWorker`, and node decision `selectedWorker`.
- Produces:
  - `WorkerRegistry.resolveWorkerForRole()` optional `plannedWorker?: SelectedRoleWorker`, validated against the same Role/network allowlist.
  - Local planned dispatch carries the selected Worker and selection reason into the existing pinned `ResolvedWorkerSelection`.
  - Automatic remote dispatch pins `constraints.worker` to the selected allowed Worker so the peer executes the pair chosen by the Hub.
  - `route_worker_selected` audit events contain node, Worker, reason, and fallback flag without secrets.

- [ ] **Step 1: Write failing local and automatic-routing integration tests**

Create a `cloud_allowed` multi-Worker Role whose default built-in model Worker has an offline backend and whose alternate local CLI executes a mock script. Dispatch with omitted `target_node` and with `target_node: 'auto'`; assert the CLI output and `resolvedWorkerRef` prove execution through that Worker. Add an explicit unavailable Worker + `auto` case asserting no alternate execution, and retain P20 network-scope tests.

- [ ] **Step 2: Run the integration test and confirm failure**

Run: `npm run build && node --test dist/tests/integration/p27-worker-aware-routing.test.js`
Expected: FAIL because current planning either excludes the Role or resolves only the original default Worker.

- [ ] **Step 3: Bind the planned Worker through local and remote dispatch**

Derive preference precedence as task constraint → Agent preference → Role default. Pass it to automatic node selection, carry the result in `PlannedLocalDispatchItem`, and revalidate through `resolveWorkerForRole()` before queueing. For remote automatic dispatch, set only the canonical allowed `constraints.worker`; preserve explicit-node behavior, batch virtual load, idempotency snapshots, and existing adapter/runtime fallback guards.

- [ ] **Step 4: Run focused integration and P20/security policy regressions**

Run: `npm run typecheck && npm run build && node --test dist/tests/integration/p27-worker-aware-routing.test.js dist/tests/integration/p20-role-multi-worker.test.js dist/tests/integration/remote-federation.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add dispatcher/core/dispatcher.ts dispatcher/core/worker-registry.ts tests/integration/p27-worker-aware-routing.test.ts
git commit -m "feat: bind automatic dispatch to selected workers"
```

### Task 4: Model-Binding Eligibility and Core Acceptance

**Files:**
- Modify: `dispatcher/core/worker-health.ts`
- Modify: `dispatcher/core/dispatcher.ts` health binding projections
- Modify: `tests/unit/worker-health.test.ts`
- Modify: `tests/integration/p27-worker-aware-routing.test.ts`
- Modify: `tests/unit/p27-worker-candidates.test.ts`
- Modify: `docs/KDK_DEVELOPMENT_ROADMAP.md:1820-1823,1925`

**Interfaces:**
- Consumes: existing `BackendHealth.models`, capability binding `model_id`, and P11 Agent backend/model/context filtering.
- Produces: model-bound Worker readiness rejects a backend that does not advertise its bound model or explicitly reports `supports_tools=false` for a tool-using Role, without federating the model list; Workflow Role-readiness snapshots inherit the resulting aggregate eligibility. Existing P11 backend/model/min-context checks remain authoritative for Agent routing.

- [ ] **Step 1: Write failing model and Workflow acceptance tests**

Assert a healthy backend advertising only `other-model` makes a `required-model` built-in Worker unavailable with `bound_model_unavailable`, while an independent CLI remains eligible. Add explicit `supports_tools=false` rejection for a tool-using model Role and preserve unknown support for legacy/unprobed models. Add a Workflow placement case proving aggregate Role readiness from an alternate Worker is sufficient, and a model-pinned case proving an incapable model node is rejected. Verify no model list or credential appears in sanitized telemetry.

- [ ] **Step 2: Run tests and confirm the new model assertions fail**

Run: `npm run build && node --test dist/tests/unit/worker-health.test.js dist/tests/unit/p27-worker-candidates.test.js dist/tests/integration/p27-worker-aware-routing.test.js`
Expected: FAIL on bound-model eligibility.

- [ ] **Step 3: Implement model-ID filtering and update Roadmap status**

Use bounded model membership evidence only at the producing node; expose `model_id` on the Worker entry but never the backend model catalog. Project P22 `supports_tools` into the health input and reject explicit `false` only for tool-using model Roles; retain eligibility for unknown/unprobed support and for backends that omit model evidence. Preserve existing P11 min-context filtering. Mark P27.1–P27.4 complete only after all core acceptance tests pass; leave P27.5–P27.7 unchecked.

- [ ] **Step 4: Run complete core verification**

Run: `npm run typecheck && npm run build && npm run test:runner && npm test && git diff --check`
Expected: all commands exit 0; platform-specific live tests may retain their existing documented skips.

- [ ] **Step 5: Commit**

```bash
git add dispatcher/core/worker-health.ts dispatcher/core/dispatcher.ts tests/unit/worker-health.test.ts tests/unit/p27-worker-candidates.test.ts tests/integration/p27-worker-aware-routing.test.ts docs/KDK_DEVELOPMENT_ROADMAP.md
git commit -m "feat: enforce model-aware worker placement"
```
