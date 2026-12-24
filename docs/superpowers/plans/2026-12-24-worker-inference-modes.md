# Explicit Worker Inference Modes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Distinguish KDK-managed, direct local-Backend, and self-managed cloud CLI inference so readiness, routing, federation, and Dashboard configuration reflect the actual model dependency.

**Architecture:** Add an optional version-compatible Worker inference profile and derive per-Worker dependencies in the existing P27/P29 health and placement pipeline. Keep Role policy authoritative, use existing Backend/model probes, and require L3 or passive real execution before calling an external CLI verified.

**Tech Stack:** TypeScript, Node.js `node:test`, Zod, YAML, existing zero-dependency Web Dashboard

**Spec:** `docs/superpowers/specs/2026-12-24-worker-inference-modes-design.md`

## Global Constraints

- Preserve existing REST/YAML clients that omit `inference_mode`; never invent a Backend/model association for an ambiguous legacy local CLI.
- Keep Role `allowed_workers`, `default_worker`, `data_policy`, explicit pins, trust, sandbox, and Workflow degradation gates tighten-only and fail closed.
- L1/L2 checks produce at most `reachable_unverified`; only successful L3 or real external-CLI execution produces `verified`.
- Do not run scheduled L3 inference probes or paid live calls. External execution evidence defaults to five minutes and may be configured up to fifteen minutes.
- Keep the existing `model` scheduler queue as the general reasoning concurrency budget; do not add queue classes or per-Worker cloud quotas in this increment.
- Do not add dependencies, rewrite existing Worker YAML files, or change release/deployment behavior.
- Use real behavior assertions in tests; no source-text-only UI assertions and no live node configuration in deterministic tests.

## Review Focus

- A proxy-free `local_only` legacy CLI has no model association: retain compatibility but show `unclassified_legacy`; test in Task 1.
- A direct local CLI whose declared Backend is healthy but whose CLI has only passed L2 must remain unverified: test in Task 2.
- A node with only L2-ready external CLIs must report Worker-layer `reachable_unverified` without losing execution capacity: test in Task 2.
- An explicit model requirement with degradation disallowed must execute neither another model nor `tool_runner`: test in Task 4.
- A failed L3/auth/quota result must revoke verification immediately, while an ordinary task-specific error must not: test in Task 2.
- A legacy peer omitting all new fields must remain routable under compatibility rules: test in Tasks 3 and 4.

---

### Task 1: Worker Inference Configuration and Compatibility

**Files:**
- Create: `dispatcher/core/worker-inference.ts`
- Modify: `dispatcher/core/types.ts`, `dispatcher/core/worker-registry.ts`
- Test: `tests/unit/worker-inference-modes.test.ts`

**Interfaces:**
- Produces `ExternalWorkerInferenceMode = 'kdk_backend' | 'local_backend' | 'self_managed_cloud'` and `EffectiveExternalWorkerInferenceMode = ExternalWorkerInferenceMode | 'unclassified_legacy'`.
- Produces `ExternalWorkerInferenceProfile { mode, backend: string | null, model_id: string | null, requires_backend: boolean }`.
- Produces `resolveExternalWorkerInference(worker, roleBinding?)` for health/API/placement consumers.
- Extends `ExternalWorkerConfig` and `SaveWorkerInput` with optional `inference_mode`, `backend`, and `model_id`.

- [ ] **Step 1: Write failing configuration tests**

Cover all three explicit modes; proxy-true legacy projection; proxy-free egress compatibility; proxy-free `local_only` yielding `unclassified_legacy`; required local Backend/model fields; mode/network consistency; and YAML round-trip without auto-migration. Existing/non-local Backend validation is exercised at the Dispatcher boundary in Task 5.

- [ ] **Step 2: Run the new test and confirm RED**

Run: `npm run build && node --test dist/tests/unit/worker-inference-modes.test.js`
Expected: failure because the types/helper and persisted fields do not exist.

- [ ] **Step 3: Implement the configuration contract**

Add the types and pure resolver in `worker-inference.ts`. `kdk_backend` reads the resolved Role binding and requires the proxy for external CLI execution; `local_backend` reads Worker-level `backend`/`model_id` and always requires a Backend; `self_managed_cloud` has no Backend dependency. Extend the Zod schema and registry save/list projections while leaving absent fields absent on disk.

- [ ] **Step 4: Run focused configuration tests**

Run: `npm run build && node --test dist/tests/unit/worker-inference-modes.test.js dist/tests/integration/external-workers.test.js`
Expected: all pass, including unchanged legacy callers.

- [ ] **Step 5: Commit**

```bash
git add docs/superpowers/specs/2026-12-24-worker-inference-modes-design.md docs/superpowers/plans/2026-12-24-worker-inference-modes.md dispatcher/core/worker-inference.ts dispatcher/core/types.ts dispatcher/core/worker-registry.ts tests/unit/worker-inference-modes.test.ts
git commit -m "feat: add explicit worker inference configuration"
```

### Task 2: Per-Worker Model Dependencies and Execution Verification

**Files:**
- Modify: `dispatcher/core/worker-registry.ts`, `dispatcher/core/worker-health.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/adapters/cli-worker.ts`
- Test: `tests/unit/worker-inference-modes.test.ts`, `tests/unit/worker-health.test.ts`, `tests/integration/p25-cli-worker-circuit-breaker.test.ts`

**Interfaces:**
- Consumes `resolveExternalWorkerInference()` from Task 1.
- Extends `WorkerHealthExternalWorkerInput` with inference profile fields and `execution_verified_at`, `execution_verification_source`.
- Produces registry methods `recordExecutionVerification(workerId, source, options?)` and `getExecutionVerification(workerId, nowMs?)`.
- Existing `recordRuntimeSuccess()` records passive verification; auth/quota circuit trips and failed L3 revoke it.

- [ ] **Step 1: Write failing readiness tests**

Assert direct `local_backend` fails when its Backend/model is down even with proxy disabled; self-managed cloud remains ready during unrelated Backend outage; L1/L2 gives `reachable_unverified`; L3/passive success gives `verified`; failed L3/auth/quota revokes immediately; ordinary task errors do not; and the external-only node Worker layer becomes `reachable_unverified` while retaining execution capacity.

- [ ] **Step 2: Run tests and confirm RED**

Run: `npm run build && node --test dist/tests/unit/worker-inference-modes.test.js dist/tests/unit/worker-health.test.js dist/tests/integration/p25-cli-worker-circuit-breaker.test.js`
Expected: new dependency and verification assertions fail.

- [ ] **Step 3: Implement evidence and dependency wiring**

Store bounded timestamp/source evidence in `WorkerRegistry`, clear it on relevant saves and circuit/L3 failures, and populate it from successful L3 and existing CLI/ACP `recordRuntimeSuccess()` paths. In both Dispatcher health call sites, resolve each external Worker's effective profile. In `buildNodeWorkerHealthProfile()`, select Role-bound or Worker-bound model evidence per mode, keep self-managed cloud Backend-independent, and compute node Worker-layer summaries from actual evidence.

- [ ] **Step 4: Run readiness regressions**

Run: `npm run build && node --test dist/tests/unit/worker-inference-modes.test.js dist/tests/unit/worker-health.test.js dist/tests/unit/p25-worker-readiness-and-auth.test.js dist/tests/integration/p25-cli-worker-circuit-breaker.test.js`
Expected: all pass; no scheduled live probes are introduced.

- [ ] **Step 5: Commit**

```bash
git add dispatcher/core/worker-registry.ts dispatcher/core/worker-health.ts dispatcher/core/dispatcher.ts dispatcher/adapters/cli-worker.ts tests/unit/worker-inference-modes.test.ts tests/unit/worker-health.test.ts tests/integration/p25-cli-worker-circuit-breaker.test.ts
git commit -m "fix: separate CLI readiness from inference verification"
```

### Task 3: Federation and Capability Evidence

**Files:**
- Modify: `dispatcher/core/types.ts`, `dispatcher/core/node-federation.ts`, `dispatcher/core/node-capability-sources.ts`
- Test: `tests/unit/worker-inference-modes.test.ts`, `tests/unit/p29-layered-readiness.test.ts`

**Interfaces:**
- Consumes the additive health fields from Task 2.
- Produces sanitized `external_workers[].inference_mode`, `backend`, `model_id`, and execution verification metadata, plus matching namespaced capability facts.

- [ ] **Step 1: Write failing federation tests**

Verify bounded mode/Backend/model/evidence round-trip, secret redaction, rejection of malformed values, legacy-peer omission, and no exposure of CLI environment, credentials, endpoint URLs, or auth payloads.

- [ ] **Step 2: Run federation tests and confirm RED**

Run: `npm run build && node --test dist/tests/unit/worker-inference-modes.test.js dist/tests/unit/p29-layered-readiness.test.js`
Expected: new sanitized fields/facts are absent.

- [ ] **Step 3: Implement whitelist-only federation projection**

Extend `NodeWorkerHealthProfile` and the sanitizer with the exact additive fields. Emit `worker.external.<id>.inference_mode`, effective model availability/verification facts where supported, and execution verification state with existing freshness/evidence semantics. Preserve older peers by omission rather than fabricated defaults.

- [ ] **Step 4: Run federation and readiness regressions**

Run: `npm run build && node --test dist/tests/unit/worker-inference-modes.test.js dist/tests/unit/p29-layered-readiness.test.js dist/tests/integration/remote-federation.test.js`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add dispatcher/core/types.ts dispatcher/core/node-federation.ts dispatcher/core/node-capability-sources.ts tests/unit/worker-inference-modes.test.ts tests/unit/p29-layered-readiness.test.ts
git commit -m "feat: federate worker inference evidence"
```

### Task 4: Explicit Model Placement and Tool-Runner Boundary

**Files:**
- Modify: `dispatcher/core/agent-routing.ts`, `dispatcher/core/worker-candidates.ts`, `dispatcher/core/node-federation.ts`, `dispatcher/core/dispatcher.ts`
- Test: `tests/unit/p27-worker-candidates.test.ts`, `tests/unit/resource-aware-scheduling.test.ts`, `tests/integration/worker-inference-modes.test.ts`

**Interfaces:**
- Adds optional `required_backend` and `required_model_id` to `AgentRoutePlan` when explicitly supplied.
- Extends `RoleWorkerRoutePreference` with `requiredBackend?: string` and `requiredModelId?: string`.
- `evaluateRoleWorkerCandidate()` rejects mismatches with `explicit_backend_mismatch` or `explicit_model_mismatch`.
- Existing `agentRoutePlan.allow_partial` remains the degradation permission; no new public override is added.

- [ ] **Step 1: Write failing placement and fallback tests**

Cover matching KDK/local-Backend success; self-managed/unclassified rejection under explicit model requirements; no change for an ordinary Role default binding; fail-closed explicit Worker pins; allowed degraded `tool_runner` producing only `partial`/`context_only`; and disallowed degradation performing zero tool invocations.

- [ ] **Step 2: Run placement tests and confirm RED**

Run: `npm run build && node --test dist/tests/unit/p27-worker-candidates.test.js dist/tests/unit/resource-aware-scheduling.test.js dist/tests/integration/worker-inference-modes.test.js`
Expected: explicit model constraints are not yet enforced at Worker selection.

- [ ] **Step 3: Implement requirement propagation and fallback gating**

Carry validated `agent_requirements.backend`/`model_id` through the route plan into the existing `(node, worker)` planner. Filter primary reasoning candidates using their effective binding before scoring. On exhausted primary candidates, reuse the existing Role fallback plan only when `allow_partial` and Workflow policy permit it; persist the unsatisfied model reason and non-complete fulfillment. Do not relax strict Worker pins or non-idempotent guards.

- [ ] **Step 4: Run routing and degradation regressions**

Run: `npm run build && node --test dist/tests/unit/p27-worker-candidates.test.js dist/tests/unit/resource-aware-scheduling.test.js dist/tests/integration/worker-inference-modes.test.js dist/tests/integration/p27-worker-aware-routing.test.js dist/tests/integration/p27-degradation.test.js`
Expected: all pass, including exact execution counts for forbidden fallback.

- [ ] **Step 5: Commit**

```bash
git add dispatcher/core/agent-routing.ts dispatcher/core/worker-candidates.ts dispatcher/core/node-federation.ts dispatcher/core/dispatcher.ts tests/unit/p27-worker-candidates.test.ts tests/unit/resource-aware-scheduling.test.ts tests/integration/worker-inference-modes.test.ts
git commit -m "feat: enforce model requirements in worker placement"
```

### Task 5: CLI, REST, and Dashboard Mode Configuration

**Files:**
- Modify: `dispatcher/core/dispatcher.ts`, `dispatcher/cli/index.ts`, `dispatcher/web/server.ts`, `dispatcher/web/ui.ts`
- Test: `tests/integration/worker-inference-modes.test.ts`, `tests/unit/worker-inference-modes.test.ts`

**Interfaces:**
- Adds `Dispatcher.saveWorker(input)` for static validation against configured Backends/models before delegating to `WorkerRegistry.saveWorker()`.
- Adds CLI flags `--inference-mode`, `--backend`, and `--model-id`.
- Extends `PUT /api/workers/:id` and `GET /api/workers` with Task 1 fields and effective readiness evidence; uses existing `GET /api/backends` for Dashboard selectors.

- [ ] **Step 1: Write failing API and CLI tests**

Exercise save/list for each mode, invalid combinations, legacy omission, cache invalidation, and CLI round-trip. Assert that Dashboard creation requires an explicit mode while REST/YAML omission remains compatible.

- [ ] **Step 2: Run API tests and confirm RED**

Run: `npm run build && node --test dist/tests/integration/worker-inference-modes.test.js dist/tests/unit/worker-inference-modes.test.js`
Expected: new fields and validation are unavailable.

- [ ] **Step 3: Implement guided Worker configuration**

Route CLI/Web saves through `Dispatcher.saveWorker()`. Add a Dashboard mode selector with conditional Backend/model, proxy, network, and auth controls; display `KDK 托管模型`, `本地 Backend`, `自有云端账号`, or `未分类兼容配置`, plus separate CLI/model/execution verification badges. Explain built-in Pi's local/cloud behavior through its resolved Role Backend. Keep L3 buttons on-demand.

- [ ] **Step 4: Run API, CLI, and Web regressions**

Run: `npm run build && node --test dist/tests/integration/worker-inference-modes.test.js dist/tests/unit/worker-inference-modes.test.js dist/tests/integration/web.test.js`
Expected: all pass without adding a browser/DOM dependency.

- [ ] **Step 5: Commit**

```bash
git add dispatcher/core/dispatcher.ts dispatcher/cli/index.ts dispatcher/web/server.ts dispatcher/web/ui.ts tests/integration/worker-inference-modes.test.ts tests/unit/worker-inference-modes.test.ts
git commit -m "feat: configure inference modes in worker dashboard"
```

### Task 6: Security Registration, Documentation, and Full Verification

**Files:**
- Modify: `scripts/run-tests.mjs`, `docs/KDK_DEVELOPMENT_ROADMAP.md`, `docs/CONFIGURATION.md`, `docs/CONFIGURATION.zh-CN.md`
- Test: `scripts/run-tests.test.mjs`, all project tests

**Interfaces:**
- Registers `unit/worker-inference-modes.test.js` and `integration/worker-inference-modes.test.js` in `SECURITY_TEST_FILES`.
- Records the approved schema, verification, routing, degradation, and Dashboard behavior without claiming unexecuted live validation.

- [ ] **Step 1: Add failing test-runner membership assertions**

Require each new compiled suite exactly once in the canonical security allowlist and verify missing compiled files still fail closed.

- [ ] **Step 2: Run runner tests and confirm RED**

Run: `node --test scripts/run-tests.test.mjs`
Expected: membership assertion fails for the two new suites.

- [ ] **Step 3: Register suites and update documentation**

Document mode values, legacy behavior, verification TTL defaults, model hard constraints, `allow_partial` interaction, and Dashboard configuration. Update Roadmap status only for evidence actually obtained.

- [ ] **Step 4: Run the complete deterministic gate**

Run, in order:

```bash
npm run typecheck
npm run build
npm run test:runner
npm run deploy:test
npm run test:security
npm test
git diff --check
```

Expected: every command exits 0; record file counts and platform skips.

- [ ] **Step 5: Perform only explicitly authorized isolated acceptance**

Use temporary configuration and harmless fake/local executables for proxied, direct local-Backend, and self-managed cloud cases. Validate the Dashboard flow in a real browser. Do not invoke a paid/subscription L3 test or alter existing node configuration without separate approval. Save redacted evidence under `outputs/` and keep it uncommitted.

- [ ] **Step 6: Commit**

```bash
git add scripts/run-tests.mjs scripts/run-tests.test.mjs docs/KDK_DEVELOPMENT_ROADMAP.md docs/CONFIGURATION.md docs/CONFIGURATION.zh-CN.md
git commit -m "test: secure worker inference mode routing"
```
