# P27.7 Deterministic Security Acceptance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the deterministic P27.7 security gates with one canonical security runner, explicit mixed-fleet/network/replay regressions, and evidence clearly separated from later authorized live acceptance.

**Architecture:** Extend existing P27 health/scheduling/integration suites rather than creating parallel fixtures. Promote seven existing compiled test files into the canonical `run-tests.mjs` allowlist and make the legacy security script delegate to that gate. Production routing changes are not expected; any defect exposed by the new tests follows the design's bounded-fix stop rule.

**Tech Stack:** TypeScript, Node.js >=22.5, `node:test`, existing KDK Dispatcher/Federation fixtures, JavaScript `.mjs` test-runner scripts; no new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-23-p27-security-acceptance-design.md`

## Global Constraints

- Do not upgrade, restart, reconfigure, or dispatch to live nodes in this plan.
- Do not weaken explicit pins, `local_only`, Role allowlists, trust zones, sandboxing, idempotency, approvals, or fail-closed evidence rules.
- Use temporary configuration, workspaces, executables, and SQLite stores; never read or modify live node configuration.
- Tests assert observable selection, rejection, execution count, side-effect absence, fulfillment, and events rather than source strings.
- Keep P27.7 unchecked until separately authorized live acceptance passes; deterministic evidence alone does not complete P27.7.
- If a defect needs routing redesign, policy weakening, or live-node mutation, stop and report the reproduced blocker instead of expanding scope.

## Review Focus

- Fresh heartbeat combined with stale Worker capability evidence must not make a pair eligible; Task 2 pins this at the Federation selection boundary.
- An egress CLI must produce no marker even when the task later returns a degraded successful result; Task 3 asserts the marker's absence.
- A dispatched non-idempotent Worker must execute exactly once on failure; Task 3 asserts one marker write and `worker_fallback_skipped`.
- Running the legacy `run-security-tests.mjs` path must execute a P27-only sentinel; Task 1 proves delegation through the real child-process entry point.
- Duplicate or omitted security-list entries must be visible before the long gate runs; Task 1 asserts all seven paths and global uniqueness.

---

### Task 1: Canonical Security Gate and Seven-File Promotion

**Files:**
- Modify: `scripts/run-tests.mjs`
- Modify: `scripts/run-security-tests.mjs`
- Test: `scripts/run-tests.test.mjs`

**Interfaces:**
- Produces: exported `SECURITY_TEST_FILES: readonly string[]` from `run-tests.mjs`.
- Preserves: `selectTestFiles({ securityMode: true, distTestsRoot })` as fail-closed selection and `node scripts/run-security-tests.mjs` as a usable process entry point.
- Later tasks rely on the seven promoted files running in every security gate.

- [ ] **Step 1: Write the failing allowlist membership test**

In `scripts/run-tests.test.mjs`, import the module namespace as `securityRunner` and define the exact expected additions:

```js
const P27_SECURITY_FILES = [
  'unit/worker-health.test.js',
  'unit/resource-aware-scheduling.test.js',
  'unit/p27-role-fallback-plans.test.js',
  'unit/p27-worker-candidates.test.js',
  'integration/p27-worker-aware-routing.test.js',
  'integration/p27-degradation.test.js',
  'integration/p27-observability.test.js',
];
```

Add `security allowlist includes every P27 routing/degradation suite exactly once`; assert each relative path is included and `new Set(securityRunner.SECURITY_TEST_FILES).size === securityRunner.SECURITY_TEST_FILES.length`.

- [ ] **Step 2: Run the test and verify RED**

Run: `node --test scripts/run-tests.test.mjs`
Expected: the new test fails because `SECURITY_TEST_FILES` is not exported; existing tests are unaffected.

- [ ] **Step 3: Export and extend the canonical frozen list**

Change the existing declaration to `export const SECURITY_TEST_FILES = Object.freeze([...])` and add exactly the seven paths above. Do not alter selection, per-file environment isolation, or serial execution.

Run: `node --test scripts/run-tests.test.mjs`
Expected: all runner tests pass.

- [ ] **Step 4: Write the failing legacy-entry delegation test**

Add a child-process test that creates a temporary `dist/tests` tree containing an empty passing JavaScript test for every exported canonical path. Replace `integration/p27-observability.test.js` with a failing `node:test` sentinel. Invoke the real absolute `scripts/run-security-tests.mjs` path with the temporary tree as `cwd`; assert a non-zero exit status. Clean the temporary tree in `finally`.

- [ ] **Step 5: Run only the delegation test and verify RED**

Run: `node --test --test-name-pattern="legacy security" scripts/run-tests.test.mjs`
Expected: FAIL because the legacy 26-file list ignores the P27 sentinel and exits zero.

- [ ] **Step 6: Replace legacy duplicate machinery with canonical delegation**

Reduce `run-security-tests.mjs` to a process wrapper that spawn-syncs `process.execPath` with `[absoluteRunTestsPath, '--security']`, `stdio: 'inherit'`, and the current environment. Forward a spawn error or non-zero/null status through `process.exitCode`; do not retain a second test list or isolation root.

Run: `node --test scripts/run-tests.test.mjs`
Expected: all runner tests pass, including the legacy-entry P27 sentinel.

- [ ] **Step 7: Commit**

```bash
git add scripts/run-tests.mjs scripts/run-security-tests.mjs scripts/run-tests.test.mjs
git commit -m "test: canonicalize P27 security gates"
```

### Task 2: Mixed-Fleet and Stale-Evidence Routing Matrix

**Files:**
- Modify: `tests/unit/resource-aware-scheduling.test.ts`

**Interfaces:**
- Consumes: existing `scoringManager()`, `localModelWorker`, `independentCliWorker`, `role`, `baseLocalStats`, and `NodeFederationManager.prototype.selectBestNodeForRole.call(...)` fixtures.
- Produces: no production interface; security-listed behavioral evidence for Task 4.

- [ ] **Step 1: Add the mixed backend-only/CLI-only decision test**

Add `P27.7 explicit model and CLI pins select only their eligible execution plane` using `scoringManager()` and a model-capable Role. Call the selector with an explicit non-substitutable `builtin:generic_agent` preference and assert `target === 'model-node'`, selected Worker `builtin:generic_agent`, and the CLI-only candidate rejected. Repeat with `local_cli`; assert `target === 'cli-node'`, selected Worker `local_cli`, and the model-only candidate rejected. Include `workerPreference.networkScope` explicitly and inspect both candidate evidence entries.

- [ ] **Step 2: Add the stale-Worker evidence test**

Add `P27.7 stale worker health cannot win a model or CLI route`. Clone a normally winning peer fixture, keep its node heartbeat online/fresh, and make its Worker-health/capability observation stale using the existing Federation health/freshness fields. Assert `decision.target === null` when it is the only candidate, its candidate `eligible === false`, and `evidenceState === 'stale'` with a stable rejection reason. Do not merely reuse the existing stale-heartbeat test.

- [ ] **Step 3: Run the routing suite and classify the result**

Run:

```bash
export KESTRELDOCK_BACKENDS_FILE="$PWD/.worktrees/no-user-backends.yaml"
npm run build && node --test dist/tests/unit/resource-aware-scheduling.test.js
```

Expected: PASS if the current implementation already satisfies the characterized contracts. If either new test fails, use systematic debugging and the design's bounded-fix rule; do not change expected selection to match a defective result.

- [ ] **Step 4: Run adjacent capability/health regressions**

Run: `node --test dist/tests/unit/worker-health.test.js dist/tests/unit/p27-worker-candidates.test.js dist/tests/unit/node-capability-matching.test.js`
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add tests/unit/resource-aware-scheduling.test.ts
# Include the smallest policy-preserving production fix only if Step 3 exposed one.
git commit -m "test: cover mixed fleet routing security"
```

### Task 3: Network-Isolation and Mutation-Replay Integration Evidence

**Files:**
- Modify: `tests/integration/p27-worker-aware-routing.test.ts`

**Interfaces:**
- Consumes: existing isolated `setup()`, offline backend, temporary `workers.yaml`/Role registry, real CLI adapter, Dispatcher event journal, and `tmpDir` cleanup.
- Produces: no production interface; security-listed proof that no alternate Worker executes after policy/replay rejection.

- [ ] **Step 1: Add the no-egress integration fixture and test**

Register an `allow_egress` CLI whose harmless fixture appends to a temporary marker before emitting a valid response. Register a `cloud_allowed` Role authorizing the unavailable built-in and this egress CLI. Dispatch with `constraints.network_scope: 'local_only'` and an omitted target. Assert the egress marker does not exist, the resolved Worker is not the egress CLI, and the task reaches an eligible local Worker or a declared degraded result with `fulfillment` equal to `partial` or `context_only`. Assert route/fallback events contain no invocation of the egress Worker.

- [ ] **Step 2: Add the non-idempotent single-execution test**

Register a failing CLI that appends to a temporary invocation marker and a non-idempotent Role with retries and Worker runtime fallback enabled. Dispatch once and assert terminal failure, exactly one marker line, one Worker execution attempt, no successful alternate Worker, and a persisted `worker_fallback_skipped` event with `reason === 'non_idempotent_role'`. Keep the fixture entirely under `tmpDir`.

- [ ] **Step 3: Run the integration test and classify the result**

Run:

```bash
export KESTRELDOCK_BACKENDS_FILE="$PWD/.worktrees/no-user-backends.yaml"
npm run build && node --test dist/tests/integration/p27-worker-aware-routing.test.js
```

Expected: PASS if current behavior already satisfies the contracts. A marker showing egress execution or more than one non-idempotent invocation is a reproduced defect; follow the design stop/fix rule rather than deleting the assertion.

- [ ] **Step 4: Run established network/replay regressions**

Run: `node --test dist/tests/integration/p20-role-multi-worker.test.js dist/tests/integration/external-workers.test.js dist/tests/integration/retry-affinity.test.js dist/tests/integration/p25-cli-worker-circuit-breaker.test.js`
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add tests/integration/p27-worker-aware-routing.test.ts
# Include the smallest policy-preserving production fix only if Step 3 exposed one.
git commit -m "test: guard routing isolation and replay"
```

### Task 4: Full Deterministic Gates and Roadmap Evidence

**Files:**
- Modify: `docs/KDK_DEVELOPMENT_ROADMAP.md`
- Modify: `docs/superpowers/plans/2026-12-23-p27-security-acceptance.md` only if a checked implementation step needs reconciliation

**Interfaces:**
- Consumes: all tests and the canonical security list from Tasks 1–3.
- Produces: deterministic completion evidence with live acceptance still explicitly pending.

- [ ] **Step 1: Run every deterministic gate on the final code**

Run in order:

```bash
export KESTRELDOCK_BACKENDS_FILE="$PWD/.worktrees/no-user-backends.yaml"
npm run typecheck
npm run build
npm run test:runner
npm run deploy:test
npm run test:security
npm test
git diff --check
```

Expected: every command exits zero. Record the actual security-file count from `[security] Running N allowlisted security regression files`, all failures/skips, and any production fix from Tasks 2–3. A red gate blocks completion; do not update completion evidence.

- [ ] **Step 2: Update P27.7 evidence without claiming live completion**

In the Roadmap P27 section, record the seven promoted files, canonical legacy delegation, new mixed-fleet/stale/no-egress/replay coverage, actual security count, and successful commands. Keep P27.7 unchecked and its status `In progress`; change the next action to authorized live `mac-m5` and model-less/tool-only peer acceptance. Update status/inventory/change-log entries consistently and distinguish deterministic evidence from live evidence.

- [ ] **Step 3: Re-run documentation validation and commit**

Run: `git diff --check`
Expected: exit zero.

```bash
git add docs/KDK_DEVELOPMENT_ROADMAP.md docs/superpowers/plans/2026-12-23-p27-security-acceptance.md
git commit -m "docs: record P27 deterministic security evidence"
```

- [ ] **Step 4: Whole-branch review and finish**

Review base `f5a4ac4` through final HEAD against the design and all three implementation tasks. Critical/Important findings require RED→GREEN fixes and a fresh full gate run. After a clean review, offer local merge, PR, or branch retention. Do not execute the live runbook or mark P27.7 complete during this handoff.
