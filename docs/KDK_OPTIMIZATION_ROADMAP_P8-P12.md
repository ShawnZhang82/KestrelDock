# KestrelDock Optimization Roadmap — P8.2 to P12

> Status: Active
> Baseline: v0.3.5 / `6ba5df3e171e0dc6de5823bcaa6b1cd339cbe754`
> Last updated: 2026-12-17

## Execution protocol

1. Execute one numbered item at a time, in order. Do not start the next item until implementation, focused tests, full test suite, and review for the current item are complete.
2. After **each item**, update its checkbox/status, implementation notes, changed files, verification commands/results, and deferred issues in the Change log below. This document is the source of truth.
3. Prefer additive, backward-compatible changes. Keep current CLI, HTTP, and MCP contracts working.
4. Storage inventory, analytics, trends, forecasts, and dashboards are read-only. No deleting, moving, rewriting, deduplication, garbage collection, or live data migration in this roadmap.
5. Do not weaken sandbox rules, protected paths, trust zones, permission checks, or credential handling to make tests pass.
6. Production deployment, release publication, credential rotation, destructive actions, or changes to live service configuration require separate explicit approval.
7. Missing/offline/stale telemetry is **unknown**, never zero. Every federated record must identify its source node and observation time.
8. Each item must pass `npm run typecheck`, relevant focused tests, `npm test`, and a diff/security review before it is marked complete.
9. Keep Linux/macOS behavior compatible. Add platform-specific tests wherever behavior differs.
10. If an item is blocked by unavailable nodes/backends or missing test infrastructure, record the blocker; do not mark it complete or skip it silently.

## Baseline already completed

| Work | Status | Baseline |
|---|---|---|
| P6 unified asset index | Complete | `docs/DATA_ASSETS.md`, asset registry |
| P6.2 duplicate audit and CoW mirror optimization | Complete | Existing asset duplicate audit and CoW mirror path |
| P7 CoW and disk monitoring foundation | Complete | Existing disk/storage monitoring |
| P8.1 daily snapshots, local growth API, Dashboard | Complete | `dispatcher/core/storage-snapshot.ts` and current storage interfaces |
| v0.3.5 Writer sandbox TMPDIR fix and test-cleanup resilience | Released | Git baseline `v0.3.5` |

## P8 — Capacity management and storage-aware scheduling

Goal: provide fleet-wide storage visibility and capacity-aware placement without automatically changing or deleting user data.

### P8.2 — Fleet-wide storage trend aggregation <small>Complete</small>
- [x] Inspect existing snapshot, node federation, and storage API contracts.
- [x] Define a versioned per-node/fleet response containing node ID, observed time, local date, managed-root bytes/files, filesystem total/used/free/available values, freshness, and per-node error state.
- [x] Aggregate local and online peer trends with bounded concurrency and per-node timeout isolation.
- [x] Represent offline, stale, unsupported, or malformed peers as unavailable/unknown; never count them as zero.
- [x] Preserve existing local trend API behavior; add or extend a read-only fleet endpoint.
- [x] Test all-online, partial failure, offline, stale, malformed, empty, and duplicate-node cases.
- Acceptance: **Complete.** Fleet reads are read-only; partial/offline/stale/malformed peers remain explicitly unavailable and never contribute zero-valued fabricated measurements.

### P8.3 — Capacity-aware task scheduling <small>Complete</small>
- [x] Map task scratch/output needs and scheduler decision points.
  - Initial inspection: automatic placement is performed by `NodeFederationManager.selectBestNodeForRole`; current inputs include role capability, worker headroom, queue depth, pressure, backend readiness, and trust-zone checks, but no disk headroom.
  - Existing peer `/federation/info` responses do not yet expose filesystem capacity. `LifecycleManager.status()` already derives filesystem free/available bytes with `statfs`, but also walks managed roots, so task placement should use a lightweight capacity probe rather than invoking the full inventory scan.
  - Compatibility rule: old peers with no capacity fields must remain `unknown`; they must not be treated as having zero space. When a task declares a minimum/estimated storage requirement, unknown capacity must not be considered eligible.
- [x] Add configurable free-space safety thresholds and optional task storage estimates. Uses existing configured warning/cleanup/emergency percentage thresholds; optional `inputs.storage_requirements` supports `scratch_bytes`, `output_bytes`, and `minimum_free_bytes` (the first two sum; the latter is an independent floor).
- [x] Penalize or exclude nodes that cannot safely satisfy known storage requirements. Warning/cleanup pressure reduces score; emergency pressure or insufficient fresh free space excludes a node.
- [x] Define conservative fallback behavior when capacity is unknown. Samples older than 60 seconds, invalid samples, unavailable probes, and legacy peers are unknown; tasks with explicit estimates cannot be placed on unknown-capacity nodes. Explicit `target_node` remains an operator override.
- [x] Test threshold boundaries, unknown values, reserve-space behavior, and no-eligible-node outcomes. Added selector, filesystem capacity, and federation-info integration coverage.
- Acceptance: **Complete.** Placement decisions include storage reason text, remain backward-compatible for legacy peers when no estimate is requested, and never treat unknown values as zero.

### P8.4 — Storage/scheduling Dashboard <small>Complete</small>
- [x] Display per-node managed bytes, filesystem capacity, free/available space, observed time, and freshness.
- [x] Show scheduling eligibility and reason codes.
- [x] Add loading, empty, stale, offline, partial-error, and unsupported states.
- [x] Avoid displaying secrets or unnecessary absolute paths.
- Acceptance: **Complete.** The existing Storage & Retention Dashboard now displays local and peer capacity, freshness, health state, scheduling eligibility and reason codes. Missing/legacy telemetry is unknown; absolute filesystem paths are not shown.

### P8.5 — Capacity forecasting <small>Complete</small>
- [x] Query bounded daily history. Reuse the versioned Fleet Growth report with a maximum history window of 365 days; the API supports a configurable `horizonDays` from 1 to 365.
- [x] Compute observed daily/weekly growth using only real samples. Use Theil–Sen median pairwise slope over actual elapsed days to tolerate irregular sample spacing and outliers.
- [x] Add forecast horizon and data-quality/confidence indicators. Report sample count, quality tier, trend, robust MAD dispersion band, and estimate horizon; clearly label the band as non-probabilistic.
- [x] Handle missing days, clock skew, volume changes, and negative deltas. Missing days are not synthesized; stale/partial nodes are excluded; filesystem capacity changes reset the baseline; contraction is allowed but projected managed bytes cannot fall below zero.
- Acceptance: **Complete.** Fewer than three complete fleet-day samples produce insufficient data. Forecasts apply to KestrelDock-managed data rather than total filesystem usage, and never fabricate measurements.

### P8.6 — Capacity alert policies <small>Complete</small>
- [x] Add configurable warning/critical thresholds and hysteresis. Reuses `disk.warning_percent` and `disk.emergency_percent`, plus configurable `lifecycle.alerts.hysteresis_percent`.
- [x] Detect sustained low-space conditions and anomalous growth. Requires distinct valid samples; fleet growth detection uses complete daily buckets and minimum baseline history.
- [x] Deduplicate/rate-limit repeated alerts and expose recovery/resolution. Supports sustained samples, sample cooldown, hysteresis, event deduplication, severity escalation/downgrade, and recovery transitions.
- [x] Integrate with existing event/notification surfaces. Exposes alert status and event history through `POST /api/storage/fleet/alerts` and the Storage Dashboard. External push/email notifications are deferred because no notification provider/channel is currently configured.
- Acceptance: **Complete.** Repeated identical samples do not create alert storms; offline/stale telemetry never falsely resolves an active alert; recovery is visible. The alert state file stores only alert metadata/history. No automatic cleanup, migration, or data deletion.

## P9 — Worker health and resilient scheduling

### P9.1 — Worker resource profiles <small>Complete</small>
- [x] Standardize CPU, memory, disk, GPU/backend, platform, and concurrency telemetry. CPU load averages are labelled as load averages (not utilization); GPU detection/backend readiness are present while runtime VRAM/utilization remain explicitly unavailable.
- [x] Include source, timestamp, and confidence/availability. Added a versioned `resource_profile` with sample timestamp, freshness TTL, and per-domain confidence.
- [x] Distinguish unknown from zero. Unsupported Windows load averages and absent/invalid memory, disk, GPU runtime metrics are null/unavailable; worker counters are sanitized.
- Acceptance: **Complete.** Local status and remote `/federation/info` expose the same optional versioned profile; older peers may omit it without breaking compatibility.

### P9.2 — Dynamic task scheduling <small>Complete</small>
- [x] Use capability, backend readiness, CPU/memory/GPU resource eligibility, pressure, queue depth, storage eligibility, and trust-zone constraints. Reused the optional schema-v1 `resource_profile`; stale/unknown measurements fail closed only when a task declares the corresponding resource requirement.
- [x] Define deterministic scoring and tie-breaking. Resource pressure and storage headroom adjust candidate scores; exact-score ties resolve by lexical node ID.
- [x] Preserve explicit target-node overrides. Explicit `target_node` routing remains authoritative; opportunistic auto-offload falls back locally when no peer is eligible and no resource/storage constraint was declared.
- [x] Emit machine-readable placement reason codes and validate `inputs.resource_requirements` (`minimum_free_memory_bytes`, `minimum_cpu_cores`, `maximum_load_per_core`, `maximum_memory_used_percent`, `requires_gpu`). Internal hints are stripped before local Worker execution and retained for remote-side evaluation.
- Acceptance: **Complete.** Tests cover resource pressure, stale/unknown telemetry, CPU/memory/GPU requirements, healthy-node selection, legacy peers, deterministic tie-breaking, and fail-closed constrained placement. Existing storage-aware and integration routing behavior remains intact; explicit `auto` and declared constraints fail closed when no eligible node exists.

### P9.3 — Worker health monitoring <small>Complete</small>
- [x] Standardize heartbeat, process, backend readiness, and slot health. Added versioned `worker_health` with process PID/uptime, per-backend readiness, model/tool/queue slot counters, safe backend summary, and per-role dependency readiness.
- [x] Distinguish node-online from backend-ready and role-ready. HTTP reachability and public `/health` remain liveness signals; authenticated `/federation/info` and local status expose a separately sampled health profile. Role readiness follows the role's exact capability-to-backend binding; tool-only roles may be ready with no model backend configured.
- [x] Add stale-heartbeat and health-transition events. Health observations distinguish ready/degraded/unavailable/unknown/stale/offline/disabled; freshness threshold is 30 seconds with 5-minute future-clock tolerance. Preserve last-seen time and report state transitions across consecutive probes and across Fleet manager instances in-process.
- Acceptance: **Complete.** Remote worker-health is schema-validated and whitelisted (no backend URLs, model lists, keys, or raw errors). Malformed/legacy health telemetry remains unknown without converting an HTTP-reachable node to offline; stale/invalid health is excluded from automatic placement. Dashboard and Fleet status API show liveness, health, heartbeat, last transition, backend summary, ready-role count and slot usage. Tests cover healthy/degraded/all-down/no-backend, role-specific readiness, capacity saturation, stale/malformed/legacy telemetry, transitions, remote federation and Web UI.

### P9.4 — Task failure recovery <small>Complete</small>
- [x] Classify retryable vs non-retryable failures. Added a pure classifier with an explicit allowlist (`worker_error`, `execution_timeout`); cancellation, policy violations, unknown codes, shutdown, non-idempotent roles, disabled retry budgets and exhaustion are non-retryable.
- [x] Add bounded retries/backoff and explicit idempotency rules. Retry decisions use the persisted task `maxRetries`; exponential backoff is bounded by five minutes; timeout retries retain a `timed_out` terminal classification when exhausted.
- [x] Persist recovery decisions and prevent duplicate side effects. Added durable classification/scheduled/attempt-started/exhausted/enqueue failure/superseded events; de-duplicated retry timers and queue admissions; guarded enqueue re-checks persisted task state after asynchronous sampling and before launch; active same-run attempts cannot overlap.
- [x] Reconcile queued/running tasks safely after Hub/Worker restart. Startup records `fail_closed_no_replay` for queued, retry-wait and active tasks, stops recorded orphan process groups, cleans stale worktrees, and marks tasks with status-specific recovery codes. Queued and retry-wait work is not replayed automatically because its side-effect boundary cannot be proven after restart.
- Acceptance: **Complete.** Tests cover idempotent retry, retry budget exhaustion, non-idempotent rejection, cancellation during retry wait, bounded backoff, task-state classifier outcomes, duplicate active delivery, guarded re-enqueue races, and queued/retry-wait/active crash reconciliation. No automatic retry occurs for policy violations, cancellations, unknown failures, non-idempotent roles, or interrupted post-restart tasks.

### P9.5 — Priority and fair queues <small>Complete</small>
- [x] Add trusted role priority and per-role/per-node concurrency limits. Role configuration supports `queue_priority` (-10..10, default 0) and `max_concurrent_tasks` (1..64, null means uncapped); task callers cannot set or override priority. The active role count is enforced independently on each node.
- [x] Define starvation prevention/fairness. Scheduler selects highest priority first, round-robins equal-priority roles, preserves FIFO within a role (with model affinity preference when not starved), and promotes any eligible task beyond `maxStarvationMs` into a starved pool independent of priority.
- [x] Keep admission bounded and queue state observable. Queue admission validates priority and concurrency bounds; role queue metrics expose active/queued/limit/priority and the fairness policy through `/api/status`; Tasks Monitor displays policy, starvation threshold and per-role counts.
- [x] Expose trusted controls through Role Editor and role APIs. GET `/api/groups`, POST/PUT `/api/roles`, and Role Editor read/write both fields; Zod validates boundaries and RoleManager persists them to role YAML.
- Acceptance: **Complete.** Tests cover priority ordering, round-robin role fairness, starvation escape, per-role concurrency with other roles still progressing, queue telemetry, invalid bounds, and role API create/update persistence. Queue fairness is advisory to scheduling order only; no task request may elevate priority, and role concurrency is enforced per node.

### P9.6 — Worker scaling recommendations <small>Complete</small>
- [x] Derive recommendations from sustained queue depth, pressure, and missing capabilities. Added a bounded in-memory fleet observation manager (24 samples/node, 30-minute retention, one sample per 30 seconds); persistent queue recommendations require at least 3 observations spanning 120 seconds. Missing, stale, legacy, disabled, or offline telemetry is not treated as healthy capacity.
- [x] Include evidence and expected impact. Recommendations classify sustained worker capacity backlog, resource pressure, role concurrency caps, persistent backend outage, and explicit capability gaps. Each includes sample counts/window and supporting values, expected impact, recommended manual action, severity and category. Backend outages and resource pressure suppress inappropriate “add more workers/nodes” suggestions.
- [x] Keep provisioning/deprovisioning manual unless separately approved. Added read-only `GET /api/scaling/recommendations` and Tasks Monitor advisory panel; no node creation/removal, worker count change, or persistent user-data writes are performed.
- Acceptance: **Complete.** Sustained signals require adequate fresh evidence; insufficient/partial coverage is explicitly reported and does not generate queue-pressure recommendations. Legacy/unknown peers prevent unsupported capability-gap conclusions. Every recommendation is `manual_only`, and the response policy requires manual provisioning; tests cover insufficient evidence, sustained queue pressure, resource pressure, role caps, backend blockers, capability gaps, bounded history and Dashboard/API behavior.

## P10 — Security and reliability

### P10.1 — Cross-platform sandbox standardization <small>In progress</small>
- [x] Add shared canonical mount-path validation for Linux Bubblewrap, macOS Seatbelt and Docker: both roots must exist as directories, final components cannot be symlinks, paths are realpathed, and identical/nested roots are rejected. Added unit coverage for missing/non-directory paths, final-component symlinks and overlap.
- [x] Standardize worker temporary directories: Linux Bubblewrap gets namespace-private `/tmp` tmpfs with mode `1777`; Docker gets `/tmp` tmpfs (`rw,nosuid,nodev,size=256m,mode=1777`) plus container-only `TMPDIR/TMP/TEMP=/tmp`; macOS gets a per-command `0700` directory under `os.tmpdir()` with all three variables set and cleanup on profile-write failure.
- [x] Add shared `withSandboxCleanup` lifecycle handling to Pi Worker, Hybrid Stage 1 and PostPipeline. CLI Worker cleanup now covers event/log initialization through child exit; macOS removes both private temp directories and Seatbelt profile files. Combined operation/cleanup failures preserve both errors.
- [x] Make effective network boundaries visible in sandbox metadata: Linux Bubblewrap uses `network_none` for `worktree_rw_no_net` and `workspace_test_no_net`, and `host_network` for `readonly_local_only` while the local-inference broker remains pending; macOS Seatbelt is `loopback_only`; Docker is `network_none`; generic/Windows fallback remains `sandboxed: false` unless Docker is explicitly configured.
- [x] Validate macOS Seatbelt read-only isolation on mac-m5. The OS-kernel sandbox integration test passed on Darwin; the optional live oMLX/Pi smoke remains opt-in via `KESTRELDOCK_LIVE=1`.
- [x] Validate Docker isolation on kdk-hub using the repository's `buildDockerArgs()` and an existing local image: `/tmp` and `runDir` writable, workspace read-only, container rootfs read-only, and outbound network blocked. The runtime probe passed after adding Docker `--read-only`, host UID:GID mapping, and tmpfs `mode=1777`.
- [x] Run a real Bubblewrap kernel probe on kdk-hub as root using the repository's `buildBwrapArgs()`: private `/tmp` and writable runDir worked; workspace and rootfs were read-only; PID/IPC/UTS namespaces were isolated; `readonly_local_only` retains host networking pending local-inference isolation.
- [ ] Make Linux Bubblewrap usable by the unprivileged KDK `ubuntu` service account. The kernel probe succeeds under root, but the outer container denies the user's `uid_map` write even though Ubuntu user-namespace sysctls are enabled; `LinuxBwrapSandboxProvider.isAvailable()` now performs a real probe and correctly returns `false` for this account. Docker socket access is also unavailable without sudo. Do not run KDK as root or grant Docker socket privileges without an explicit security decision.
- [x] Enforce the explicit Linux no-network profiles: `worktree_rw_no_net` and `workspace_test_no_net` now add `--unshare-net`; the provider capability probe includes the network namespace; sandbox metadata reports `linux_bwrap_network_none`. A privileged kdk-hub kernel smoke test confirmed the sandbox cannot connect to a host `127.0.0.1` listener.
- [deferred] Windows runtime validation: no Windows sandbox test node/environment is currently available in the KestrelDock fleet. Record as a follow-up item and validate on a Windows host when one is added; this does not block the current Linux/macOS development sequence.
- [ ] Add a constrained local-inference broker for Linux `readonly_local_only`. Until that broker is implemented and validated, this profile retains host networking and therefore does not restrict outbound egress; do not claim otherwise. macOS permits loopback/Unix sockets; Docker disables container networking.
- Acceptance: **In progress.** macOS Seatbelt and Docker runtime checks pass; privileged Linux Bubblewrap verifies filesystem/process namespaces and the two explicit `*_no_net` profiles block host loopback. The KDK `ubuntu` service account remains blocked by the outer AppArmor user-namespace restriction, and `readonly_local_only` still retains host networking until a constrained local-inference broker is implemented. Windows validation is explicitly deferred because no Windows sandbox environment is available. Latest kdk-hub full suite: 223 tests, 221 passed, 2 skipped, 0 failed; `npm run typecheck`, build, focused sandbox tests (17/17), and `git diff --check` passed.

### P10.2 — Permission tiers <small>Complete</small>
- [x] Define ordered permission levels `read < write < execute < deploy < admin`; roles without an explicit grant default to least-privilege `read` for backward compatibility.
- [x] Assign minimum levels to every built-in deterministic tool and enforce them at both dispatch admission and the `runDeterministicTool` execution boundary; unknown/unregistered tools fail closed.
- [x] Add command-level escalation for common deployment and host-administration signatures: publish/deploy/cluster changes require `deploy`; sudo, service/package/user/network administration and SSH/SCP require `admin`. Ordinary shell commands remain at `execute`; `git push` is not treated as an application deployment.
- [x] Expose `permission_tier` through role YAML/schema, RoleManager, POST/PUT role APIs, `/api/groups` role summaries, and the bilingual Role Editor. Older role configs default to `read`; older PUT clients that omit the field preserve the existing grant.
- [x] Preserve workspace path confinement and read-only endpoint restrictions independently of the tier system; filesystem path escapes remain blocked even for `admin` roles, and document-creation tools remain blocked on read-only endpoints.
- [x] Test escalation and denial at admission/execution, deploy/admin command patterns, unknown tools, path escape, read-only endpoint blocking, and legacy role/API compatibility.
- Acceptance: **Complete.** Permission decisions fail closed for unknown tools and insufficient grants at both admission and execution; errors identify required/granted tiers and stage. Common shell deployment/admin command signatures are covered. Opaque user-defined script contents are not semantically inspected, so roles that can run arbitrary scripts must be granted the appropriate `deploy`/`admin` tier based on their trusted script inventory.

### P10.3 — Credential hygiene <small>In progress</small>
- [ ] Inventory secret sources and environment forwarding.
- [ ] Standardize redaction and least-privilege propagation.
- [ ] Prevent secrets from entering logs/artifacts or unapproved peers.
- Acceptance: tests cover representative secret patterns and redaction.

### P10.4 — Task audit trail
- [ ] Record initiator, role, node, policy decisions, tool actions, and outcome.
- [ ] Propagate correlation IDs across Hub/Worker.
- [ ] Keep routine audit writes append-only.
- Acceptance: task lifecycle is reconstructable without exposing secret values.

### P10.5 — Fault recovery
- [ ] Exercise Hub/Worker restarts, network partitions, and partial filesystem failures.
- [ ] Define invariants for queued, active, cancelled, and terminal tasks.
- [ ] Make recovery idempotent and observable.
- Acceptance: tests show no silent task loss or duplicate completion.

### P10.6 — Security regression suite
- [ ] Maintain tests for traversal, symlink escape, protected config, environment leakage, and sandbox temp paths.
- [ ] Run security checks in CI.
- Acceptance: security invariant failure blocks the release pipeline.

## P11 — Agent registry and collaboration

### P11.1 — Agent registry
- [ ] Define Agent ID, version, owner, role, enabled state, and compatibility metadata.
- [ ] Validate registration; self-declared capabilities cannot grant privileges.
- Acceptance: registry metadata is queryable and schema-validated.

### P11.2 — Agent capability profiles
- [ ] Standardize tools, backend needs, context limits, data access, and task classes.
- [ ] Separate declared from verified capabilities.
- Acceptance: routing uses verified capabilities and explains missing requirements.

### P11.3 — Agent task routing
- [ ] Match task requirements with verified capability profiles.
- [ ] Add explainable routing and controlled fallback.
- Acceptance: exact, partial, unavailable, and incompatible matches are tested.

### P11.4 — Multi-Agent orchestration
- [ ] Add bounded task decomposition, dependency graph, and child-task fan-out.
- [ ] Define context/artifact handoff contracts.
- [ ] Prevent recursive dispatch loops and circular waits.
- Acceptance: parent/child workflows support success, failure, cancellation, and recovery with traceability.

### P11.5 — Agent quality metrics
- [ ] Track success, test pass rate, latency, resource/cost use, and review results.
- [ ] Account for task category/difficulty and minimum sample sizes.
- Acceptance: reports include evidence and avoid unsupported rankings.

### P11.6 — Agent versioning
- [ ] Define compatibility, pinning, staged rollout, rollback, and deprecation.
- [ ] Pin in-flight tasks to the Agent version used at dispatch.
- Acceptance: upgrades do not mutate active tasks; rollback is auditable.

## P12 — Observability and operations automation

### P12.1 — Centralized logs
- [ ] Standardize structured fields and correlation IDs.
- [ ] Collect Hub/Worker/Agent logs with node identity.
- [ ] Bound buffering and define network-outage behavior.
- Acceptance: cross-node task logs can be correlated from a single view.

### P12.2 — Log lifecycle
- [ ] Define retention, rotation, compression, and disk budgets by log class.
- [ ] Protect active logs and audit records.
- [ ] Provide retention dry-run/reporting before deletion features.
- Acceptance: log growth is bounded by policy; deletion remains separately approved and auditable.

### P12.3 — End-to-end task tracing
- [ ] Propagate trace IDs from submission through scheduling, tools, artifacts, retries, and completion.
- [ ] Represent parent/child Agent tasks.
- Acceptance: complete task timeline can be reconstructed.

### P12.4 — Unified metrics
- [ ] Standardize task, node, queue, storage, backend, and Agent metrics.
- [ ] Define cardinality, sampling, and retention controls.
- Acceptance: APIs and Dashboard share consistent metric names/units.

### P12.5 — Operations event center
- [ ] Normalize alerts, failures, recoveries, releases, and policy denials.
- [ ] Group duplicates and expose incident lifecycle.
- Acceptance: active incidents and recovery history are visible.

### P12.6 — Guarded operations automation
- [ ] Generate diagnostic bundles and evidence-backed recommendations.
- [ ] Add runbooks for reversible, low-risk actions.
- [ ] Require explicit approval for destructive or production-impacting actions.
- Acceptance: diagnostics are reproducible and remediation respects permissions.

## Cross-phase quality gate

- [ ] `npm run typecheck`
- [ ] Focused tests for the current item, including failure/offline/stale paths.
- [ ] `npm test`
- [ ] Review the complete diff for scope, safety, data integrity, and cross-platform regressions.
- [ ] Update this plan and change log before proceeding to the next item.
- [ ] Track release/deployment separately; source completion does not imply rollout.

## Change log

| Date | Item | Status | Summary, changed files, verification |
|---|---|---|---|
| 2026-12-17 | Roadmap | Created | Initial P8.2–P12.6 plan against v0.3.5 baseline. |
| 2026-12-17 | P8.2 | Complete | Added `storage_growth` read-only MCP tool, `StorageFleetGrowthManager`, and `GET /api/storage/fleet/growth`. Added bounded peer fan-out, per-node freshness/error states, strict payload validation, UTC daily aggregation with explicit coverage, unit and Web API tests. Changed: `dispatcher/core/storage-fleet-growth.ts`, `dispatcher/core/mcp-server.ts`, `dispatcher/web/server.ts`, `tests/unit/storage-fleet-growth.test.ts`, `tests/integration/web.test.ts`, `tests/integration/role-groups.test.ts`. Verification: `npm run typecheck` passed; `npm test` passed (133 tests, 131 passed, 2 skipped, 0 failed); `git diff --check` passed. Source only; remote nodes are not deployed by this change. |
| 2026-12-17 | P8.3 | Complete | Added lightweight read-only `statfs` capacity sampling, optional version-compatible `storage_capacity` federation metadata, freshness validation (60 seconds; 5-minute future-clock tolerance), capacity-aware selector scoring/exclusion, and optional per-task `inputs.storage_requirements`. `scratch_bytes` + `output_bytes` are combined; `minimum_free_bytes` is an independent minimum floor. Unknown/stale/legacy capacity is ineligible for estimated-storage tasks; warning/cleanup pressure is penalized and emergency pressure excluded. Explicit node targeting remains an override. Changed: `dispatcher/core/types.ts`, `dispatcher/core/lifecycle-manager.ts`, `dispatcher/core/remote-server.ts`, `dispatcher/core/node-federation.ts`, `dispatcher/core/dispatcher.ts`, `tests/unit/storage-aware-scheduling.test.ts`, `tests/unit/lifecycle-manager.test.ts`, `tests/integration/remote-federation.test.ts`. Verification: `npm run typecheck` passed; `npm test` passed (140 tests, 138 passed, 2 skipped, 0 failed); `git diff --check` passed. Source only; no release or remote deployment. |
| 2026-12-17 | P8.4 | Complete | Added filesystem sampling timestamps and Fleet scheduling status (`eligible/limited/blocked/unknown`) for local and remote nodes; extended the existing Storage & Retention Dashboard with bilingual per-node managed usage, used/free capacity, freshness, health, scheduling status and reason codes; responsive horizontal scrolling for narrow screens; explicit unknown/offline/stale/error handling; no sensitive absolute paths. Changed: `dispatcher/core/lifecycle-manager.ts`, `dispatcher/core/lifecycle-fleet-manager.ts`, `dispatcher/web/ui.ts`, `tests/unit/storage-snapshot.test.ts`, `tests/integration/web.test.ts`. Verification: `npm run typecheck` passed; `npm test` passed (140 tests, 138 passed, 2 skipped, 0 failed); Web integration passed (3/3); `git diff --check` passed. Source only; no release or remote deployment. |
| 2026-12-17 | P8.5 | Complete | Added a pure Theil–Sen/MAD forecasting module and extended Fleet Growth API with validated `horizonDays` (1–365, default 30). Uses complete UTC-day fleet buckets only, actual elapsed days, robust median pairwise slopes, sample count and low/medium/high data quality; requires at least three complete days; does not synthesize gaps; resets baseline after filesystem capacity changes; reports unknown continuity when capacity samples are incomplete; supports contraction and clamps projected managed bytes at zero. Dashboard displays estimated daily change, projected managed-data bytes, robust dispersion range, quality and partial coverage warnings; clarifies it is not total filesystem use or a probabilistic confidence interval. Changed: `dispatcher/core/storage-forecast.ts`, `dispatcher/core/storage-fleet-growth.ts`, `dispatcher/web/server.ts`, `dispatcher/web/ui.ts`, `tests/unit/storage-forecast.test.ts`, `tests/unit/storage-fleet-growth.test.ts`, `tests/integration/web.test.ts`. Verification: `npm run typecheck` passed; focused forecast/Fleet/Web tests passed (15/15); full `npm test` passed (147 tests, 145 passed, 2 skipped, 0 failed); `git diff --check` passed. Source only; no release or remote deployment. |
| 2026-12-17 | P8.6 | Complete | Added configurable `lifecycle.alerts` policy defaults, durable versioned `storage-alert-state.json`, warning/critical disk alerts, growth-anomaly detection, distinct-sample sustained triggers, sample cooldown, hysteresis, severity transitions, event dedupe, and sustained recovery. Added `POST /api/storage/fleet/alerts`; Dashboard displays current alert state and recent transitions. Normal telemetry does not create/write state; stale/offline telemetry cannot clear an active alert; corrupt state fails closed; persisted state is atomic and symlink-checked. External notifications deferred until a provider/channel is configured. Changed: `dispatcher/core/config.ts`, `dispatcher/core/storage-alert-manager.ts`, `dispatcher/web/server.ts`, `dispatcher/web/ui.ts`, lifecycle test fixtures, `tests/unit/storage-alert-manager.test.ts`, `tests/integration/web.test.ts`. Verification: `npm run typecheck` passed; focused tests passed (11/11); full `npm test` passed (155 tests, 153 passed, 2 skipped, 0 failed); `git diff --check` passed. Source only; no release or deployment. |
| 2026-12-17 | P9.1 | Complete | Added `NodeResourceProfile` schema v1 and normalized collector; local `Dispatcher.getStatus()` and remote `/federation/info` now expose the profile. Includes OS/release/architecture/hostname, CPU model/core count/load averages/per-core load, memory total/free/used, filesystem capacity, GPU hint/detection/backend readiness, worker concurrency/queue counters, sample timestamp, 30s TTL, and per-domain confidence. Unsupported/invalid metrics remain null/unavailable; Windows load averages are explicitly null; GPU VRAM/utilization are explicitly unavailable pending backend-specific probes. Optional federation field preserves old-peer compatibility. Changed: `dispatcher/core/types.ts`, `dispatcher/core/resource-profile.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/remote-server.ts`, `tests/unit/resource-profile.test.ts`, `tests/integration/remote-federation.test.ts`. Verification: `npm run typecheck` passed; focused profile/federation tests passed (10/10); full `npm test` passed (159 tests, 157 passed, 2 skipped, 0 failed). No release/deployment. |
| 2026-12-17 | P9.2 | In progress | Begin using versioned worker profiles in placement. Inspect current selector scoring, node health/capability requirements and task input handling; add fresh-profile CPU/memory pressure signals, optional minimum-resource constraints, deterministic tie-breaking and machine-readable reason codes while preserving explicit target node overrides and legacy-peer fallback. |
| 2026-12-17 | P9.2 | Complete | Added resource-profile-aware automatic placement using CPU/memory/load/GPU-backend requirements, resource pressure scoring, deterministic lexical tie-breaking, and reason codes; validates task `inputs.resource_requirements`, preserves explicit target overrides, and retains local fallback when opportunistic offload has no eligible peer and no explicit constraints. Fixed fallback and diagnostic regressions found in integration tests. Changed: `dispatcher/core/node-federation.ts`, `dispatcher/core/dispatcher.ts`, `tests/unit/resource-aware-scheduling.test.ts`. Verification: `npm run typecheck` passed; `npm test` passed (168 tests, 166 passed, 2 skipped, 0 failed); `git diff --check` passed. Source only; no commit, release, or deployment. |
| 2026-12-17 | P9.3 | Complete | Added `worker_health` schema-v1 snapshots to local status and authenticated federation info; separates HTTP liveness from per-backend and role readiness; reports process, backend summary, model/tool/queue slots, heartbeat freshness and transitions. Remote profiles are schema-validated and whitelisted; malformed/legacy telemetry remains unknown and cannot become a scheduling candidate. Fleet API and bilingual Dashboard expose health, heartbeat and last transition. Changed: `dispatcher/core/worker-health.ts`, `dispatcher/core/types.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/remote-server.ts`, `dispatcher/core/node-federation.ts`, `dispatcher/core/lifecycle-fleet-manager.ts`, `dispatcher/web/server.ts`, `dispatcher/web/ui.ts`, `tests/unit/worker-health.test.ts`, `tests/unit/node-federation-health.test.ts`, `tests/unit/lifecycle-fleet-manager.test.ts`, `tests/unit/resource-aware-scheduling.test.ts`, `tests/integration/remote-federation.test.ts`, `tests/integration/web.test.ts`. Verification: `npm run typecheck` passed; `npm test` passed (184 tests, 182 passed, 2 skipped, 0 failed); P9.3 focused unit tests passed (29/29); remote federation + Web integration passed (10/10); `git diff --check` passed. Automated model reviewer was unavailable due local backend outage; performed deterministic source/diff checks. Source only; no commit, release, or deployment. |
| 2026-12-17 | P9.4 | Complete | Added a pure failure classifier and five-minute-capped exponential backoff; retries are restricted to allowlisted transient errors on idempotent tasks using persisted `maxRetries`. Persisted failure/retry/recovery events; guarded timer and scheduler admission; de-duplicated run IDs and prevented same-run concurrent retry execution; made restart recovery reconcile queued/retry_wait/active tasks fail-closed without automatic replay, while stopping orphan process groups and cleaning stale worktrees. Changed: `dispatcher/core/task-recovery.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/core/scheduler.ts`, `dispatcher/core/state-store.ts`, `tests/unit/task-recovery.test.ts`, `tests/unit/scheduler-recovery.test.ts`, `tests/integration/retry-affinity.test.ts`, `tests/integration/state-store.test.ts`. Verification: `npm run typecheck` passed; `npm test` passed (194 tests, 192 passed, 2 skipped, 0 failed); P9.4 focused unit/integration set passed (17/17); `git diff --check` passed. Source only; no commit, release, or deployment. |

| 2026-12-17 | P9.5 | Complete | Added trusted role-only `queue_priority` (-10..10, default 0) and `max_concurrent_tasks` (1..64/null uncapped), persisted them with role YAML and exposed them through GET/POST/PUT role APIs and Role Editor. Scheduler now prioritizes higher-priority jobs, round-robins same-priority roles, preserves within-role FIFO/affinity, bypasses priority after `maxStarvationMs` to prevent starvation, and enforces role active caps per node. `/api/status` exposes `fairnessPolicy`, starvation threshold and per-role active/queued/limit data; Tasks Monitor renders queue fairness metrics. Changed: `dispatcher/core/registry.ts`, `dispatcher/core/types.ts`, `dispatcher/core/role-manager.ts`, `dispatcher/core/scheduler.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/web/server.ts`, `dispatcher/web/ui.ts`, `tests/unit/scheduler-fairness.test.ts`, `tests/unit/role-queue-policy.test.ts`, `tests/integration/web.test.ts`. Verification: `npm run typecheck` passed; `npm test` passed (202 tests, 200 passed, 2 skipped, 0 failed); scheduler/role policy/Web focused tests passed (11/11); `git diff --check` passed. Source only; no commit, release, or deployment. |

| 2026-12-17 | P9.6 | Complete | Added `ScalingRecommendationManager` with bounded in-memory per-node history (24 samples/node, 30-minute retention, 30-second sample interval) and queue-pressure evidence threshold (3 samples across 120 seconds). Added recommendations for sustained worker capacity backlog, resource pressure, role concurrency caps, backend outage and capability gaps; stale/unknown/legacy/partial telemetry is handled conservatively, backend outages and resource pressure suppress inappropriate capacity suggestions. Added read-only `GET /api/scaling/recommendations` and bilingual Tasks Monitor advisory panel with coverage/evidence/expected impact/manual actions. No provisioning, deprovisioning, worker-limit changes or persistent user-data writes. Changed: `dispatcher/core/scaling-recommendations.ts`, `dispatcher/web/server.ts`, `dispatcher/web/ui.ts`, `tests/unit/scaling-recommendations.test.ts`, `tests/integration/web.test.ts`. Verification: `npm run typecheck` passed; `npm test` passed (211 tests, 209 passed, 2 skipped, 0 failed); P9.6 scaling engine + Web integration focused set passed (12/12); `git diff --check` passed. Source only; no commit, release, or deployment. |

| 2026-12-17 | P10.1 | In progress | | 2026-12-17 | P10.1 | In progress | Added shared canonicalizeSandboxPaths for Linux Bubblewrap, macOS Seatbelt and Docker; it requires existing directories, rejects final-component symlinks and identical/nested roots, and mounts canonical real paths. Added private temporary storage conventions: Bubblewrap namespace tmpfs /tmp with mode 1777; Docker tmpfs /tmp with rw,nosuid,nodev,size=256m and container-scoped TMPDIR/TMP/TEMP; macOS per-command 0700 temp directory with cleanup if Seatbelt profile creation fails. Added withSandboxCleanup to Pi Worker, Hybrid Stage 1 and PostPipeline; CLI Worker retains its existing finally cleanup. Sandbox metadata now distinguishes Linux host_network, macOS loopback_only, Docker network_none; generic/Windows Noop remains explicitly unsandboxed unless Docker is configured. Added sandbox path/cleanup unit tests and updated Phase 4 provider fixtures to use real directories. Changed: dispatcher/platforms/sandbox-paths.ts, dispatcher/platforms/sandbox-cleanup.ts, dispatcher/platforms/linux.ts, dispatcher/platforms/macos.ts, dispatcher/platforms/docker.ts, dispatcher/adapters/pi-worker.ts, dispatcher/adapters/hybrid-two-stage.ts, dispatcher/core/post-pipeline.ts, tests/unit/sandbox-paths.test.ts, tests/unit/sandbox-cleanup.test.ts, tests/unit/sandbox-tempdir.test.ts, tests/integration/phase4-cross-platform.test.ts. Verification: typecheck/build passed; focused Phase 4 + sandbox tests passed; full npm test passed (222 tests, 220 passed, 2 skipped, 0 failed); git diff --check passed. Limitation: no Bubblewrap binary on this Linux host, so kernel runtime behavior was not exercised; Bubblewrap intentionally retains host networking for local inference and is not outbound-network-isolated. macOS and Windows runtime validation remains pending. No commit/push/release/deployment for P10.1. |

| 2026-12-17 | P10.1 | In progress | Follow-up hardening: macOS cleanup now removes both the private temp directory and seatbelt.sb profile after child exit, and removes partial artifacts if profile writing fails. CLI Worker now enters its try/finally immediately after sandbox creation, so event/log initialization failures also release provider resources. Added an integration regression proving a symlink inside an allowed workspace cannot point outside the whitelist. Verification after follow-up: npm run typecheck passed; focused CLI/Phase4/remote-federation/sandbox tests passed; full npm test passed (222 tests, 220 passed, 2 skipped, 0 failed); git diff --check passed. Still in progress: Linux Bubblewrap retains host networking for local inference and this host has no Bubblewrap binary; macOS/Windows runtime verification remains outstanding. No commit/push/release/deployment for P10.1. |

| 2026-12-17 | P10.1 | In progress | mac-m5 pushed `4e6577d` (cross-platform sandbox path/temp/cleanup hardening) and `6045e0b` (Docker runtime fix) to GitHub `main`; kdk-hub fast-forwarded to `6045e0b` and retained its duplicate pre-sync work in a named stash. Linux full verification on kdk-hub passed: typecheck, build, 222 tests (220 passed, 2 skipped, 0 failed), diff check. Real Docker runtime probe using `buildDockerArgs()` and existing `gozargah/marzban:latest` passed: `/tmp` writable, `runDir` writable, workspace read-only, container rootfs read-only, outbound network blocked. The probe exposed and drove fixes for rootfs `--read-only`, host UID:GID mapping, and tmpfs mode `1777`. mac-m5 full suite passed (222 tests, 221 passed, 1 skipped, 0 failed); macOS Seatbelt kernel-isolation integration test passed. Remaining: kdk-hub has no `bwrap` binary and user namespaces unavailable; `linux-nvidia-vllm` profile selects `linux_bwrap`, while current `cross-platform-llamacpp` profile selects `none`; Docker socket is not accessible to the KDK ubuntu process without sudo. Windows runtime and a final Linux Bubblewrap/network-boundary decision remain outstanding. P10.1 stays In progress; no release or deployment. |

| 2026-12-17 | P10.1 | In progress | Linux follow-up on kdk-hub: confirmed Bubblewrap 0.9.0 is installed and Ubuntu user-namespace sysctls are enabled, but the outer container blocks unprivileged `uid_map` writes. Updated `LinuxBwrapSandboxProvider.isAvailable()` to execute a bounded real namespace/mount probe instead of checking `--version`; as the KDK `ubuntu` user it now correctly returns false and fails closed. Added Linux-only fake-binary regression coverage for version-success/probe-failure and probe-success cases. Ran a real root-level Bubblewrap probe with project `buildBwrapArgs()`: `/tmp` and runDir writable; workspace and rootfs read-only; PID/IPC/UTS namespaces isolated; network namespace retained. Full kdk-hub suite after commit `6b62ac6`: 223 tests, 221 passed, 2 skipped, 0 failed; typecheck/build/diff check passed. P10.1 remains In progress because the KDK service account cannot use Bubblewrap without host-level namespace support; Docker socket is also inaccessible without sudo; Windows and network-broker decisions remain open. No system permissions changed, no release/deployment. |
| 2026-12-17 | P10.1 | In progress | 在 kdk-hub 上完成 Linux no-network profile 修正：`worktree_rw_no_net` 与 `workspace_test_no_net` 加入 `--unshare-net`，`LinuxBwrapSandboxProvider.isAvailable()` 探针同步验证 network namespace，sandbox metadata 报告 `linux_bwrap_network_none`。使用项目 `buildBwrapArgs()` 做 root-level kernel smoke，确认沙箱无法连接宿主 `127.0.0.1` listener；保留 `readonly_local_only` 的 `host_network` 标识，不虚称无外网。新增/更新参数与 capability-probe 测试。Changed: `dispatcher/platforms/linux.ts`, `tests/integration/phase4-cross-platform.test.ts`, `tests/unit/sandbox-tempdir.test.ts`, `docs/KDK_OPTIMIZATION_ROADMAP_P8-P12.md`. Verification: `npm run typecheck`、build 通过；focused sandbox tests 17/17；full suite 223 tests, 221 passed, 2 skipped, 0 failed；`git diff --check` 通过。Remaining: 当前 KDK `ubuntu` 服务用户受外层 AppArmor userns 限制，普通权限 bwrap probe 失败；`readonly_local_only` 的受限本地推理 broker 和 Windows runtime validation 未完成。没有修改内核/网络/权限配置，没有 release/deploy。 |\n
| 2026-12-17 | P10.1 | In progress | Final validation on GitHub commit `c31b472` at kdk-hub: `npm run typecheck`, `npm run build`, `npm test`, and `git diff --check` passed; TAP totals 223 tests, 221 passed, 2 skipped, 0 failed. Repeated the host-loopback comparison with a temporary TCP listener on `127.0.0.1`: `readonly_local_only` connected and retained the host network namespace; `worktree_rw_no_net` could not connect and used a distinct network namespace. The root-level Bubblewrap runtime probe passed; the KDK `ubuntu` account still fails the real capability probe due to outer-container uid_map restrictions, so no privilege escalation was made. kdk-hub is synchronized to GitHub `c31b472`; prior local P10.1 stash remains preserved. P10.1 remains In progress pending user-level Bubblewrap execution, Windows runtime, and local-inference egress broker. |
| 2026-12-17 | P10.2 | Complete | Added the ordered `read/write/execute/deploy/admin` role permission tier (legacy default `read`) across role schema, registry, RoleManager YAML persistence, role APIs, `/api/groups` summaries and bilingual Role Editor. Added a built-in deterministic-tool permission matrix with fail-closed unknown-tool handling; validates grants at dispatch admission and again inside `runDeterministicTool`; common deploy/publish/cluster command signatures require `deploy`, host/service/package/SSH administration requires `admin`. Preserved workspace path confinement and read-only endpoint restrictions independently; older PUT requests that omit `permission_tier` preserve the existing grant. Windows sandbox runtime validation is explicitly deferred because no Windows test environment is currently available; it will be added when a Windows node is provisioned and does not block this sequence. Changed: `dispatcher/core/types.ts`, `dispatcher/core/registry.ts`, `dispatcher/core/policy.ts`, `dispatcher/core/role-manager.ts`, `dispatcher/core/dispatcher.ts`, `dispatcher/adapters/tool-worker.ts`, `dispatcher/web/server.ts`, `dispatcher/web/ui.ts`, `roles/general/tool_runner/role.yaml`, `tests/unit/tool-permissions.test.ts`, `tests/integration/web.test.ts`, `docs/KDK_OPTIMIZATION_ROADMAP_P8-P12.md`. Verification: `npm run typecheck` and build passed; full `npm test` passed (234 tests, 232 passed, 2 skipped, 0 failed); focused permission/role-policy/Web tests passed (20/20); `git diff --check` passed. Caveat: shell command escalation recognizes common deploy/admin signatures; opaque user-defined script contents are not semantically inspected, so roles permitted to execute arbitrary scripts must receive appropriate trusted tiers. No release/deployment. |\n