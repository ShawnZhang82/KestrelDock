# P27.7 Security Regression and Live Acceptance Design

**Date:** 2026-12-23
**Status:** Proposed
**Spec:** `docs/KDK_DEVELOPMENT_ROADMAP.md` Section 11i, P27.7

## Intent

Close P27 with reproducible evidence that capability-first `(node, worker)` allocation remains safe under mixed execution planes, unavailable model backends, stale telemetry, network restrictions, degradation, and execution failure. Keep deterministic CI/security evidence separate from authorized live-node evidence so one cannot be mistaken for the other.

## Goals

- Promote every focused P27 routing/degradation suite and the two existing suites containing P27 health/scheduling coverage into `SECURITY_TEST_FILES`.
- Add focused regressions for mixed backend-only, CLI-only, and tool-only capacity; stale Worker evidence; tighten-only network isolation; and non-idempotent mutation replay prevention.
- Verify the security selector itself includes the promoted files and continues to fail closed on missing compiled tests.
- Run focused P27 tests, test-runner tests, deployment tests, the full security gate, the full default suite, typecheck, build, and whitespace validation.
- Define a bounded live acceptance runbook for `mac-m5` and a model-less/tool-only peer. Execute it only after separate explicit operator authorization.

## Non-goals and anti-goals

- Do not redesign routing, fallback fulfillment, Workflow, or UI behavior as part of the test-promotion work.
- Do not weaken an explicit pin, `local_only`, Role allowlist, trust-zone, sandbox, idempotency, approval, or fail-closed evidence rule to make a test pass.
- Do not upgrade, restart, reconfigure, or dispatch to live nodes during the deterministic phase.
- Do not mark P27.7 complete using CI evidence alone.
- Do not expand into dependency upgrades or unrelated audit remediation.

## Current coverage and gaps

Existing tests already cover independent tool/CLI readiness during backend outage, healthy alternate CLI execution with omitted and explicit `auto` targets, explicit Worker pins, model ID/tool gates, local-model ranking, candidate bounds, Workflow execution pairs and degradation gates, fulfillment persistence, redaction, and Dashboard/MCP diagnostics. Mutation safeguards also exist in `external-workers`, `retry-affinity`, and P14 replay suites, all already security-listed or reachable through the default suite.

The focused P27 files are absent from `SECURITY_TEST_FILES`. In addition, `unit/worker-health.test.ts` and `unit/resource-aware-scheduling.test.ts` contain P27 acceptance coverage but are also absent. Mixed-fleet eligibility, stale Worker evidence at the routing boundary, an integration-level no-egress assertion, and a P27-specific single-execution mutation assertion need explicit coverage rather than reliance on nearby tests.

## Approaches considered

1. **Promote existing tests only.** Lowest effort, but leaves the mixed-fleet and replay boundaries implicit. Rejected.
2. **Risk-based gap closure, then security promotion.** Add only missing boundary cases, promote seven existing suites, run all deterministic gates, and keep live acceptance separately authorized. Selected by the operator.
3. **Combine implementation and live fleet validation in one phase.** Produces faster end-to-end evidence but couples recoverable local development to external node side effects. Rejected for this phase.

## Deterministic design

### Coverage matrix

| Scenario | Existing evidence | P27.7 action |
|---|---|---|
| Tool-only/model-less capacity | `p27-degradation` executes deterministic `tool_runner` with an offline backend; artifact-stream covers a model-less Lite Worker | Promote P27 files and assert tool execution does not require model health |
| Backend outage with healthy CLI | `worker-health` and `p27-worker-aware-routing` prove readiness and actual alternate CLI execution | Promote both files; retain omitted/`auto` coverage |
| Backend-only and CLI-only fleet members | `resource-aware-scheduling` has local-model and independent-CLI fixtures | Add one mixed-fleet decision matrix proving model pins select model capacity, CLI pins select CLI capacity, and unavailable dependencies reject only the affected pair |
| Explicit pins and deterministic ties | `p27-worker-candidates`, `resource-aware-scheduling`, and Workflow tests cover fail-closed pins and deterministic selection | Promote and preserve exact selected-pair/reason assertions |
| Stale evidence | Heartbeat staleness is covered; capability freshness primitives are covered separately | Add a routing-boundary case where stale Worker health cannot win even if its backend/model appears otherwise eligible |
| Network isolation | Unit and P20 integration tests reject egress under `local_only` | Add a P27 integration case proving an egress CLI is never invoked and the result is an eligible local Worker or declared degraded fulfillment |
| Degradation and Workflow gates | `p27-role-fallback-plans`, `p27-degradation`, `p27-observability`, and P15 cover fulfillment, redaction, acceptance, and propagation | Promote all focused P27 files; retain P15 in the security gate |
| Mutation replay prevention | `external-workers`, `retry-affinity`, and P14 block unsafe retries/fallbacks | Add a P27 integration case counting one non-idempotent CLI invocation and asserting no alternate execution after failure |

Tests must assert consumer-visible outcomes: selected pair, rejection reason, execution count, absence of an egress marker, fulfillment, and persisted events. They must not assert source text or only HTML markers. Fixtures use temporary configuration, workspaces, executables, and state stores; no test reads or modifies live node configuration.

### Security gate promotion

The new mixed-fleet and stale-evidence cases live in `unit/resource-aware-scheduling.test.ts`; the new no-egress and non-idempotent execution cases live in `integration/p27-worker-aware-routing.test.ts`. No new test file is introduced, so every new P27 regression is covered by the seven-file promotion below.

Add these compiled files to `SECURITY_TEST_FILES`:

- `unit/worker-health.test.js`
- `unit/resource-aware-scheduling.test.js`
- `unit/p27-role-fallback-plans.test.js`
- `unit/p27-worker-candidates.test.js`
- `integration/p27-worker-aware-routing.test.js`
- `integration/p27-degradation.test.js`
- `integration/p27-observability.test.js`

Expose the frozen list through the existing test-runner module so `scripts/run-tests.test.mjs` can assert membership and uniqueness, while `selectTestFiles({ securityMode: true })` remains the fail-closed enforcement boundary. No new dependency is required.

`scripts/run-security-tests.mjs` currently contains an unused 26-file duplicate list and a second isolation implementation. As a design decision, preserve that path as a compatibility entry point but replace its duplicate machinery with delegation to `scripts/run-tests.mjs --security`. Add a focused regression proving the wrapper selects the canonical gate. This keeps manual and npm/CI invocations on one reviewed list rather than leaving a stale narrower security signal.

### Defect handling

The expected production-code change is limited to the canonical test-runner export/allowlist and the legacy security-script delegation. If a new regression exposes a real routing or replay defect, reproduce it RED, identify the producer/consumer boundary, apply the smallest policy-preserving fix, and run the complete gates again. Any such behavior change must be called out in the completion evidence.

If the defect requires routing/fallback redesign, weakens a policy boundary, needs live-node mutation, or otherwise exceeds that bounded fix, stop the deterministic completion path and report the reproduced defect and failing test as a P27.7 blocker. Do not claim completion, silently remove the case, or expand scope without operator approval.

## Verification gates

The deterministic phase is complete only when all of these pass on the final branch:

1. Focused Worker health, scheduling, P27 unit/integration, P15 Workflow, P20/P25 network/CLI, and replay-related tests.
2. `npm run typecheck`
3. `npm run build`
4. `npm run test:runner`
5. `npm run deploy:test`
6. `npm run test:security`
7. `npm test`
8. `git diff --check`

Record the number of security files selected and any platform-specific skips. Dependency audit output from installation is baseline information and does not count as P27 routing evidence.

## Live acceptance runbook — separately authorized

Live execution is a later operator decision. Before starting, confirm the Hub, exact `mac-m5` node ID, exact model-less/tool-only peer ID, and which read-only/model-invoking tasks are permitted. Do not upgrade unrelated fleet nodes.

Use existing released/configured services where possible. If isolation is needed, use a temporary KDK configuration and workspace rather than changing production configuration. Capture redacted command output, task run IDs, selected node/Worker, fulfillment, and relevant events under a timestamped `outputs/` acceptance directory; live evidence remains uncommitted.

Minimum scenarios:

1. `mac-m5` direct deterministic task and an authorized local/model-pinned task; verify the selected model-bound pair and requirement snapshot.
2. Model-less peer direct `tool_runner` task; verify successful deterministic execution without a backend.
3. Healthy authorized CLI on a backend-offline node, if already configured or explicitly approved for isolated setup; verify execution and no backend-first rejection.
4. `local_only` task with an egress-only alternative; verify no egress execution and a local/degraded result with accurate fulfillment.
5. Explicit unavailable Worker pin; verify fail-closed rejection without substitution.
6. Non-idempotent failing Worker, using only an isolated harmless marker fixture; verify exactly one invocation and no automatic alternate execution.
7. Workflow degraded stage; verify default rejection or explicit acceptance according to the published contract.

P27.7 may be checked complete only after the deterministic gates and authorized live scenarios pass, or after the operator explicitly accepts a smaller documented scope. Until then the Roadmap remains in progress and distinguishes deterministic completion from live acceptance.

## Builder decisions

The builder may choose fixture helper placement and the smallest test setup consistent with existing test idioms. The builder may not add live calls, broaden runtime behavior, change public contracts, or mark P27.7 complete without the conditions above.
